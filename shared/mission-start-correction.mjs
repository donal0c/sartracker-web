import { indexSelectionMembership, resolveParticipantBackfillScope } from './participant-backfill-completeness.mjs'
import { readLegacyRosterAttestation } from './legacy-roster-attestation.mjs'

/** Audit event written when a coordinator corrects times recorded by a fast laptop clock. */
export const MISSION_START_CORRECTED_EVENT = 'mission_start_corrected'
/** Audit event written the first time the laptop clock is found behind times already saved. */
export const MISSION_CLOCK_MOVED_BACK_EVENT = 'mission_clock_moved_back'

/** Audits whose times decide mission state, trail breaks or group rosters. */
export const CLOCK_ALIGNED_EVENT_TYPES = Object.freeze([
  'mission_created', 'mission_paused', 'mission_resumed', 'participants_selected', 'participant_added',
  'group_membership_changed', 'participant_roster_attested',
])

/** Same limit as choosing an earlier time at Start. */
const MAX_START_AGE_MS = 48 * 60 * 60 * 1000
/** Routine automatic clock adjustments of a second or two are not a fault. */
export const CLOCK_TOLERANCE_MS = 5_000
/** Why a mission cannot finish while its times are uncorrected; a finished mission can no longer be repaired. */
export const CLOCK_UNSETTLED_FINISH_REFUSAL =
  "Can't finish yet. This laptop's clock moved back after times were saved in this mission, so positions may be missing. Keep the mission running, or resume it, then open Tracking and correct the time."

/** Opens the refusal that asks whether times saved before the affected one were wrong as well. */
export const EARLIER_TIMES_QUESTION = 'Earlier times in this mission would have to move too'

/**
 * Describes saved times that are later than the laptop clock and so keep
 * positions out of the record, or null when there are none.
 *
 * Nothing can be saved with a future time, so such a time proves the clock moved
 * back. The result also lists every row written before that happened: once the
 * clock passes those times again, only this list can tell the two eras apart.
 * All inputs are in the order they were written.
 */
export function describeClockMovedBack(input) {
  const ahead = isAheadOf(input.now)
  const affected = findTimesAheadOfClock(input)
  if (affected === null) return null
  const throughLast = (rows, isAhead) => rows.slice(0, rows.findLastIndex(isAhead) + 1)
  const members = throughLast(input.membershipEvents.toSorted((a, b) => a.sequence - b.sequence),
    (row) => ahead(row.observed_at) || ahead(row.recorded_at))
  const eventIsAhead = (row) => ahead(row.recorded_at ?? row.timestamp)
  // Only the audits show whether someone whose own time is not ahead was added before or after the clock moved.
  const addedLater = new Set(input.events.slice(input.events.findLastIndex(eventIsAhead) + 1)
    .filter((row) => ['participants_selected', 'participant_added', 'participant_removed'].includes(row.event_type)).map((row) => row.timestamp))
  const lastAhead = input.participants.findLastIndex(
    (row) => ahead(row.effective_from) || ahead(row.added_at) || ahead(row.removed_at))
  return {
    detected_at: input.now,
    ...affected,
    participants: input.participants.filter((row, index) => index <= lastAhead || !addedLater.has(row.added_at))
      // A removal after the clock moved back is a right time, so it is left out.
      .map((row) => ({ participant_id: row.id, effective_from: row.effective_from, added_at: row.added_at,
        removed_at: row.removed_at !== null && addedLater.has(row.removed_at) ? null : row.removed_at })),
    last_membership_sequence: members.at(-1)?.sequence ?? 0,
    event_ids: throughLast(input.events, eventIsAhead)
      .filter((row) => CLOCK_ALIGNED_EVENT_TYPES.includes(row.event_type)).map((row) => row.id),
  }
}

/**
 * Stands in for a kept clock problem that can no longer be read. The clock did
 * move back, but nothing shows which times were wrong, so only the start the
 * coordinator gives can move, with the event that Start itself saved. Everyone's
 * history is then fetched again (`windowsWithoutEvidence`).
 */
export function describeUnreadableClockProblem(input) {
  const created = startWasTyped(input) ? [] : input.events.filter((row) => row.event_type === 'mission_created').map((row) => row.id)
  return { detected_at: input.now, affected: 'start', first_time: input.missionStart, participant_id: null, traccar_device_id: null,
    participants: [], last_membership_sequence: 0, event_ids: created, evidence_unreadable: true }
}

/** Tells whether a saved time is later than the laptop clock by more than a routine adjustment. */
function isAheadOf(now) {
  const nowMs = parse(now, 'Current time')
  return (value) => typeof value === 'string' && Date.parse(value) > nowMs + CLOCK_TOLERANCE_MS
}

/**
 * Finds the earliest start or addition saved later than the laptop clock. People
 * added "from the start" count too: their first positions are kept, but later
 * changes to who is taking part would be read in the wrong order.
 */
export function findTimesAheadOfClock(input) {
  const ahead = isAheadOf(input.now)
  if (ahead(input.missionStart)) return { affected: 'start', first_time: input.missionStart, participant_id: null, traccar_device_id: null }
  const people = input.participants.filter((row) => ahead(row.added_at)).map((row) => ({
    affected: 'people', first_time: row.added_at, participant_id: row.id, traccar_device_id: row.traccar_device_id ?? null,
  }))
  // Members present at selection are covered by their history window; only a later join is lost.
  const joined = input.membershipEvents.filter((event) => event.change === 'member' && ahead(event.observed_at) &&
    input.participants.some((row) => row.mission_team_id === event.mission_team_id && row.added_at < event.observed_at))
    .map((event) => ({ affected: 'people', first_time: event.observed_at, participant_id: null, traccar_device_id: event.traccar_device_id }))
  return [...people, ...joined].sort((a, b) => a.first_time.localeCompare(b.first_time))[0] ?? null
}

/** Reads the clock problem still waiting for a correction from audits in append order. */
export function readOpenClockMovedBack(audits) {
  const latest = audits.findLast((audit) =>
    audit.event_type === MISSION_CLOCK_MOVED_BACK_EVENT || audit.event_type === MISSION_START_CORRECTED_EVENT)
  return latest?.event_type === MISSION_CLOCK_MOVED_BACK_EVENT ? JSON.parse(latest.details_json) : null
}

/**
 * Plans the audited repair of times saved by a laptop clock that was ahead.
 *
 * `clock` is the saved description of the clock moving back. The coordinator
 * gives the real time for its first affected moment: the mission start, or when
 * the first affected person was added. Every time written before the clock moved
 * back, and at or after the earliest one proven fast, moves by the same amount.
 * A time is proven fast when it was later than the clock at detection, or when
 * leaving it alone would put it after something that was written later. The
 * second proof holds only if the coordinator's time is right, so those times move
 * only once the coordinator has said that they were wrong too.
 *
 * Giving the recorded time itself, once the clock has passed it, confirms that it
 * was right and that the clock was only wrong for a while afterwards. Either way
 * the history of everyone whose time was affected is fetched again up to now, and
 * Finish waits for it.
 */
export function planMissionStartCorrection(input) {
  const nowMs = parse(input.now, 'Current time')
  const startMs = parse(input.missionStart, 'Recorded mission start')
  const correctedMs = parse(input.correctedStart, 'Corrected time')
  if (input.missionStatus === 'paused') {
    throw new Error('Resume the mission before correcting its start time.')
  }
  if (input.missionStatus !== 'active') {
    throw new Error('Only a running mission can have its start time corrected.')
  }
  const { clock } = input
  if (clock === null) {
    throw new Error('This laptop\'s clock is not behind any saved mission time, so there is nothing to correct.')
  }
  const people = clock.affected === 'people'
  const anchorMs = parse(clock.first_time, 'Recorded time')
  const detectedMs = parse(clock.detected_at, 'Clock check time')
  const confirmed = correctedMs === anchorMs && nowMs >= anchorMs
  if (correctedMs >= anchorMs && !confirmed) {
    throw new Error(`The corrected ${people ? 'time' : 'start'} must be earlier than the recorded ${people ? 'time' : 'start'}.`)
  }
  // Measured from the recorded time when that is the earlier: a damaged note can be found days into a mission.
  if (Math.min(detectedMs, anchorMs) - correctedMs > MAX_START_AGE_MS) {
    throw new Error(detectedMs <= anchorMs ? 'The corrected start cannot be more than 48 hours in the past.'
      : 'The corrected start cannot be more than 48 hours before the recorded start.')
  }

  const addedBefore = input.participants.find((row) => Date.parse(row.added_at) < Date.parse(row.effective_from))
  if (confirmed && addedBefore !== undefined) {
    throw new Error(`Someone chosen after the start was added at ${addedBefore.added_at}, so the recorded time cannot be confirmed. Enter the real start instead.`)
  }

  const offsetMs = anchorMs - correctedMs
  const snapshots = new Map(clock.participants.map((row) => [row.participant_id, row]))
  const eventIds = new Set(clock.event_ids)
  const written = (row, field) => row[field] !== null && snapshots.get(row.id)?.[field] === row[field]
  const participantTimes = (row, fields) => fields.map((field) => ({ value: row[field], early: written(row, field) }))
  // Laptop clock readings, marked early when written before the clock moved back.
  const readings = [
    ...input.participants.flatMap((row) => participantTimes(row, ['added_at', 'removed_at'])),
    ...input.membershipEvents.flatMap((row) => [row.observed_at, row.recorded_at]
      .map((value) => ({ value, early: row.sequence <= clock.last_membership_sequence }))),
    ...input.events.filter((row) => CLOCK_ALIGNED_EVENT_TYPES.includes(row.event_type))
      .map((row) => ({ value: row.recorded_at ?? row.timestamp, early: eventIds.has(row.id) })),
  ].filter(({ value }) => value !== null && value !== undefined).map(({ value, early }) => ({ ms: Date.parse(value), early }))
  const startIsReading = !people || !startWasTyped(input)
  if (startIsReading) readings.push({ ms: startMs, early: true })

  const certain = [...readings, ...input.participants.flatMap((row) => participantTimes(row, ['effective_from']))
    .map(({ value, early }) => ({ ms: Date.parse(value), early }))]
    .filter(({ ms, early }) => early && ms > detectedMs).map(({ ms }) => ms)
  const provenMs = Math.min(anchorMs, ...certain)
  let fromMs = provenMs
  if (people && !confirmed) {
    for (const { ms } of readings.filter((reading) => reading.early && reading.ms < fromMs).toSorted((a, b) => b.ms - a.ms)) {
      if (ms <= fromMs - offsetMs) break
      fromMs = ms
    }
    const latestEarlierMs = readings.filter((reading) => reading.early && reading.ms < provenMs)
      .reduce((latest, { ms }) => Math.max(latest, ms), Number.NEGATIVE_INFINITY)
    if (!startIsReading && fromMs - offsetMs < startMs) {
      throw new Error(`That is before the mission start, ${new Date(startMs).toISOString()}. Enter a later time.`)
    }
    if (fromMs < provenMs && input.earlierTimesWrong !== true) {
      throw new Error(`${EARLIER_TIMES_QUESTION}, back to one saved at ${new Date(fromMs).toISOString()}. If the clock was wrong then as well, press Move earlier times too. If not, enter a time after ${new Date(latestEarlierMs + anchorMs - provenMs).toISOString()}.`)
    }
  }
  const lastFastMs = readings.filter(({ ms, early }) => early && ms >= fromMs).reduce((last, { ms }) => Math.max(last, ms), anchorMs)
  // The clock went back after the last fast time and before the first later write.
  const firstLaterMs = readings.filter(({ ms, early }) => !early || (!people && ms < fromMs)).reduce((first, { ms }) => Math.min(first, ms), detectedMs)
  const latestAllowedMs = firstLaterMs - (lastFastMs - anchorMs)
  if (!confirmed && correctedMs > latestAllowedMs) {
    const limit = new Date(latestAllowedMs).toISOString()
    throw new Error(people ? `This had already happened by then. The real time must be ${limit} or earlier.`
      : `The mission had already started by then. The corrected start must be ${limit} or earlier.`)
  }

  const shift = (value) => Date.parse(value) >= fromMs ? new Date(Date.parse(value) - offsetMs).toISOString() : value
  const correctedStart = startIsReading ? shift(input.missionStart) : input.missionStart
  // History windows, teams and later "from the start" choices reuse these exact times.
  const moved = new Map([[input.missionStart, correctedStart]])
  const participants = input.participants.flatMap((row) => {
    const move = (field) => written(row, field) ? shift(row[field]) : row[field]
    const next = { ...row, effective_from: written(row, 'effective_from') ? shift(row.effective_from)
      : row.effective_from === input.missionStart ? correctedStart : row.effective_from,
    added_at: move('added_at'), removed_at: move('removed_at') }
    next.effective_from = notAfterAdded(row.effective_from, next, correctedStart, offsetMs)
    if (written(row, 'added_at')) {
      moved.set(row.effective_from, next.effective_from)
      moved.set(row.added_at, next.added_at)
      if (row.removed_at !== null) moved.set(lastMomentBefore(row.removed_at), lastMomentBefore(next.removed_at))
    }
    return ['effective_from', 'added_at', 'removed_at'].some((field) => next[field] !== row[field]) ? [next] : []
  })
  const membershipEvents = confirmed ? [] : input.membershipEvents
    .filter((row) => row.sequence <= clock.last_membership_sequence && Date.parse(row.observed_at) >= fromMs)
    .map((row) => ({ ...row, observed_at: shift(row.observed_at),
      ...(typeof row.recorded_at === 'string' ? { recorded_at: shift(row.recorded_at) } : {}) }))
  for (const row of membershipEvents) {
    const { observed_at: observedAt } = input.membershipEvents.find((event) => event.sequence === row.sequence)
    moved.set(observedAt, row.observed_at)
    moved.set(lastMomentBefore(observedAt), lastMomentBefore(row.observed_at))
  }
  const move = (value) => moved.get(value) ?? value
  // The window saved with someone's selection follows that person: another person can have the same time from the right clock.
  const selections = new Map(input.participants.map((row) => [JSON.stringify([row.effective_from, row.added_at]),
    { fast: written(row, 'added_at'), next: participants.find((next) => next.id === row.id) ?? row }]))
  const checkpoints = input.checkpoints.map((row) => {
    const selection = selections.get(JSON.stringify([row.window_from, row.window_to]))
    const windowFrom = selection?.next.effective_from ?? move(row.window_from)
    const ended = Date.parse(row.window_to) > detectedMs && selection?.fast !== false
    const movedTo = selection?.next.added_at ?? moved.get(row.window_to) ?? (ended ? shift(row.window_to) : row.window_to)
    const windowTo = movedTo < windowFrom ? windowFrom : movedTo
    // A window that ended after the clock had asked the server for times that had not happened, so it proves nothing.
    return windowFrom === row.window_from && windowTo === row.window_to && !ended ? row
      : { ...row, window_from: windowFrom, window_to: windowTo, reconciled_until: windowFrom,
        completed: windowFrom === windowTo ? 1 : 0, updated_at: input.now }
  })
  const affectedParticipants = new Set(input.participants.filter((row) =>
    (written(row, 'added_at') && Date.parse(row.added_at) >= fromMs) ||
    participants.some((next) => next.id === row.id && next.effective_from !== row.effective_from)).map((row) => row.id))
  const affectedJoins = new Set(input.membershipEvents.filter((row) =>
    row.sequence <= clock.last_membership_sequence && Date.parse(row.observed_at) >= fromMs).map((row) => row.sequence))
  const nextParticipants = input.participants.map((row) => participants.find((next) => next.id === row.id) ?? row)
  const nextMembership = input.membershipEvents.map((row) => membershipEvents.find((next) => next.sequence === row.sequence) ?? row)
  /** What the correction audit must hold for `alignAuditsToCorrectedStart`. */
  const audit = {
    previous_start_time: input.missionStart,
    start_time: correctedStart,
    affected: clock.affected,
    previous_first_time: clock.first_time,
    first_time: new Date(correctedMs).toISOString(),
    offset_ms: offsetMs,
    moved_from: new Date(fromMs).toISOString(),
    event_ids: clock.event_ids,
    ...(confirmed ? { recorded_time_confirmed: true } : {}),
    ...(fromMs < provenMs ? { earlier_times_confirmed_wrong: true } : {}),
    ...(clock.evidence_unreadable === true ? { history_requested_from_start: true } : {}),
  }
  const recovery = clock.evidence_unreadable === true
    ? windowsWithoutEvidence(checkpoints, input, correctedStart, nextParticipants, nextMembership)
    : addRecoveryWindows(checkpoints, input, { participants: affectedParticipants, joins: affectedJoins }, nextParticipants, nextMembership)
  return {
    previousStart: input.missionStart,
    correctedStart,
    offsetMs,
    movedFrom: new Date(fromMs).toISOString(),
    affectedFrom: new Date(fromMs - offsetMs).toISOString(),
    participants,
    membershipEvents,
    teams: input.teams.filter((row) => move(row.frozen_at) !== row.frozen_at).map((row) => ({ ...row, frozen_at: move(row.frozen_at) })),
    checkpoints: closeRequiredGaps(recovery, input, audit, nextParticipants, nextMembership),
    audit,
  }
}

/**
 * A chosen history start cannot be later than the moment the person was added.
 * When a correction would leave it so, it was chosen on the fast clock too, and
 * moves by the same amount, but never to before the mission start.
 */
function notAfterAdded(original, corrected, missionStart, offsetMs) {
  if (corrected.effective_from <= corrected.added_at || corrected.effective_from === missionStart) return corrected.effective_from
  const shifted = new Date(Date.parse(original) - offsetMs).toISOString()
  return shifted < missionStart ? missionStart : shifted
}

/**
 * Adds a history window for each time someone whose saved time was wrong was
 * taking part, up to now. People added on the right clock were recorded all along.
 * Finish waits for every window, so a mission cannot close before the positions
 * missed while the times were wrong have been fetched.
 */
function addRecoveryWindows(checkpoints, input, affected, participants, membershipEvents) {
  const windows = new Map()
  for (const row of checkpoints) {
    const same = windows.get(windowKey(row.traccar_device_id, row.window_from))
    // Two windows moved to one start become one, fetched again unless both were complete.
    const merged = same === undefined ? row : { ...(same.window_to > row.window_to ? same : row),
      ...(same.completed === 1 && row.completed === 1 ? {} : { reconciled_until: row.window_from, completed: 0 }) }
    windows.set(windowKey(row.traccar_device_id, row.window_from), merged)
  }
  const add = (deviceId, from, to) => {
    const existing = windows.get(windowKey(deviceId, from))
    if (from >= to || (existing !== undefined && existing.window_to >= to)) return
    windows.set(windowKey(deviceId, from), unfetchedWindow(input, deviceId, from, to))
  }
  for (const { participant, joined, deviceId, from, to } of listTimesTakingPart(participants, membershipEvents, input.now)) {
    if (affected.participants.has(participant.id) || (joined !== null && affected.joins.has(joined.sequence))) add(deviceId, from, to)
  }
  return [...windows.values()]
}

/**
 * Lists each time a device was taking part after it was added, up to now. A
 * download includes both ends of its window, but someone is out from the moment
 * they left, so a window that ends with a departure ends just before it.
 */
function listTimesTakingPart(participants, membershipEvents, now) {
  return participants.flatMap((participant) => {
    const until = (leftAt) => leftAt === undefined || leftAt > now ? now : lastMomentBefore(leftAt)
    if (participant.mission_team_id === null) {
      return [{ participant, joined: null, deviceId: participant.traccar_device_id,
        from: participant.added_at, to: until(earliest(participant.removed_at)) }]
    }
    const events = membershipEvents.filter((row) => row.mission_team_id === participant.mission_team_id)
      .toSorted((a, b) => a.sequence - b.sequence)
    return events.flatMap((joined, index) => {
      if (joined.change !== 'member') return []
      const next = events.slice(index + 1).find((row) => row.traccar_device_id === joined.traccar_device_id)
      return [{ participant, joined, deviceId: joined.traccar_device_id,
        from: [participant.added_at, joined.observed_at].sort()[1], to: until(earliest(next?.observed_at, participant.removed_at)) }]
    })
  })
}

/**
 * Replaces every history window when nothing shows which times were wrong. Any
 * finished window may have asked for times that had not happened, so all are
 * fetched again. A first joining time may be later than the real one, so each
 * device is fetched from the mission start. The time between a recorded
 * departure and joining again stays out: the record says they were not taking
 * part. No recorded joining time is changed.
 */
function windowsWithoutEvidence(checkpoints, input, missionStart, participants, membershipEvents) {
  const byDevice = new Map()
  const times = [
    ...checkpoints.map((row) => ({ deviceId: row.traccar_device_id, from: row.window_from, to: row.window_to })),
    ...listTimesTakingPart(participants, membershipEvents, input.now),
  ]
  for (const { deviceId, from, to } of times) {
    // Someone who left before the time they joined at joined on the fast clock; only their leaving time is right.
    byDevice.set(deviceId, [...(byDevice.get(deviceId) ?? []), { from: from < to ? from : to, to }])
  }
  return [...byDevice].flatMap(([deviceId, periods]) => {
    const [first, ...rest] = periods.toSorted((a, b) => a.from.localeCompare(b.from))
    const joined = [{ from: missionStart, to: first.to }]
    for (const period of rest) {
      const last = joined.at(-1)
      if (period.from > last.to) joined.push(period)
      else if (period.to > last.to) last.to = period.to
    }
    return joined.filter(({ from, to }) => from < to).map(({ from, to }) => unfetchedWindow(input, deviceId, from, to))
  })
}

/**
 * Schedules whatever Finish requires and no window covers. Finish needs unbroken
 * history from each person's start until they were added, and refuses for good if
 * part of it was never scheduled. That happens when someone was chosen just after
 * the clock moved, and when a window split at someone's earlier time has moved.
 * The devices come from the rule Finish itself uses.
 */
function closeRequiredGaps(checkpoints, input, audit, participants, membershipEvents) {
  const windows = new Map(checkpoints.map((row) => [windowKey(row.traccar_device_id, row.window_from), row]))
  // The events are already read as earlier corrections left them, so only this one still applies.
  const audits = alignAuditsToCorrectedStart([...input.events.filter((row) => row.event_type !== MISSION_START_CORRECTED_EVENT),
    { mission_id: input.missionId, event_type: MISSION_START_CORRECTED_EVENT, details_json: JSON.stringify(audit) }])
  const events = membershipEvents.map((row) => ({ id: row.id, missionId: input.missionId, teamId: row.mission_team_id,
    deviceId: row.traccar_device_id, change: row.change, observedAt: row.observed_at, sequence: row.sequence }))
  const atSelection = indexSelectionMembership(input.missionId, audits, participants, events)
  const requiredDevices = (row) => resolveParticipantBackfillScope({
    participant: { missionId: input.missionId, kind: row.mission_team_id === null ? 'device' : 'group', deviceId: row.traccar_device_id,
      teamId: row.mission_team_id, effectiveFrom: row.effective_from, addedAt: row.added_at,
      startingMemberDeviceIdsJson: row.starting_member_device_ids_json, ...readLegacyRosterAttestation(audits, input.missionId, row.id) },
    checkpoints: [...windows.values()].map((window) => ({ missionId: input.missionId, deviceId: window.traccar_device_id,
      windowFrom: window.window_from, windowTo: window.window_to })),
    membershipEvents: atSelection(row),
  }).memberDeviceIds
  // A window added for one person can show that a group added again later needs that device too.
  for (let before = -1; before !== windows.size;) {
    before = windows.size
    for (const participant of participants) {
      for (const deviceId of requiredDevices(participant)) {
        let from = participant.effective_from
        while (from < participant.added_at) {
          const existing = windows.get(windowKey(deviceId, from))
          const covered = existing !== undefined && existing.window_to > from
          if (!covered) windows.set(windowKey(deviceId, from), unfetchedWindow(input, deviceId, from, participant.added_at))
          from = covered ? existing.window_to : participant.added_at
        }
      }
    }
  }
  return [...windows.values()]
}

/** Identifies a history window the way the store does, by device and start. */
function windowKey(deviceId, from) {
  return JSON.stringify([deviceId, from])
}

/** A history window still to be fetched. */
function unfetchedWindow(input, deviceId, from, to) {
  return { mission_id: input.missionId, traccar_device_id: deviceId,
    window_from: from, window_to: to, reconciled_until: from, completed: 0, updated_at: input.now }
}

/** The last millisecond before a time. */
function lastMomentBefore(time) {
  return new Date(Date.parse(time) - 1).toISOString()
}

/** The earliest of the times that are known. */
function earliest(...times) {
  return times.filter((time) => typeof time === 'string').sort()[0]
}

/** Whether Start was given an earlier time by hand. Unknown counts as typed, so it is never moved on a guess. */
function startWasTyped(input) {
  const created = input.events.find((row) => row.event_type === 'mission_created')
  return typeof created?.recorded_at !== 'string' ||
    Math.abs(Date.parse(created.recorded_at) - Date.parse(input.missionStart)) > CLOCK_TOLERANCE_MS
}

/**
 * Reads audits on the corrected timeline without rewriting them. `audits` is in
 * append order and includes the correction events.
 */
export function alignAuditsToCorrectedStart(audits) {
  const corrections = audits.flatMap((audit, order) => {
    if (audit.event_type !== MISSION_START_CORRECTED_EVENT) return []
    const details = JSON.parse(audit.details_json)
    return [{ order, missionId: audit.mission_id, eventIds: new Set(details.event_ids), fromMs: Date.parse(details.moved_from),
      offsetMs: details.offset_ms, previousStart: details.previous_start_time, start: details.start_time }]
  })
  if (corrections.length === 0) return audits
  return audits.map((audit, order) => corrections.reduce((aligned, correction) => {
    if (order >= correction.order || aligned.mission_id !== correction.missionId) return aligned
    const early = correction.eventIds.has(aligned.id)
    const move = (value) => early && Date.parse(value) >= correction.fromMs
      ? new Date(Date.parse(value) - correction.offsetMs).toISOString() : value
    const next = { ...aligned, timestamp: move(aligned.timestamp),
      ...(typeof aligned.recorded_at === 'string' ? { recorded_at: move(aligned.recorded_at) } : {}) }
    let details
    try {
      details = JSON.parse(aligned.details_json)
    } catch {
      return next // The reader already treats unreadable details conservatively.
    }
    if (typeof details?.effective_from !== 'string') return next
    const moved = details.effective_from === correction.previousStart ? correction.start : move(details.effective_from)
    const effectiveFrom = !early || aligned.event_type !== 'participant_added' ? moved : notAfterAdded(
      details.effective_from, { effective_from: moved, added_at: next.timestamp }, correction.start, correction.offsetMs)
    return { ...next, details_json: JSON.stringify({ ...details, effective_from: effectiveFrom }) }
  }, audit))
}

/**
 * Seconds the latest correction adds to the saved paused total, for pauses that
 * began before and ended after the clock moved back. Audits are never rewritten,
 * so earlier corrections, already in the saved total, must be left out.
 */
export function pausedSecondsCorrection(audits) {
  const latest = audits.findLastIndex((audit) => audit.event_type === MISSION_START_CORRECTED_EVENT)
  return pausedSeconds(alignAuditsToCorrectedStart(audits)) -
    pausedSeconds(alignAuditsToCorrectedStart(audits.filter((_audit, order) => order !== latest)))
}

/** Adds up finished pauses the way Resume does, in append order. */
function pausedSeconds(audits) {
  let pausedAt = null
  let total = 0
  for (const audit of audits) {
    if (audit.event_type === 'mission_paused') pausedAt = Date.parse(audit.timestamp)
    if (audit.event_type !== 'mission_resumed' || pausedAt === null) continue
    total += Math.max(0, Math.floor((Date.parse(audit.timestamp) - pausedAt) / 1000))
    pausedAt = null
  }
  return total
}

/** Parses one required timestamp or refuses the correction. */
function parse(value, label) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be a valid date and time.`)
  return parsed
}
