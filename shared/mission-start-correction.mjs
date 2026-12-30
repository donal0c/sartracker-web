/** Audit event written when a coordinator corrects a mission start recorded by a fast laptop clock. */
export const MISSION_START_CORRECTED_EVENT = 'mission_start_corrected'

/** Same limit as choosing an earlier time at Start. */
const MAX_START_AGE_MS = 48 * 60 * 60 * 1000

/**
 * Plans the audited repair of a mission start that is later than the laptop clock.
 *
 * Start refuses future times, so a recorded start ahead of the clock proves the
 * clock moved back after Start. While that lasts the evidence is unambiguous:
 * every participation time at or after the recorded start came from the fast
 * clock, and every later write is before it. Those times move back by the same
 * amount as the start. Once the clock has passed the recorded start the two can
 * no longer be told apart, so the correction is refused rather than guessed.
 */
export function planMissionStartCorrection(input) {
  const nowMs = parse(input.now, 'Current time')
  const previousMs = parse(input.missionStart, 'Recorded mission start')
  const correctedMs = parse(input.correctedStart, 'Corrected mission start')
  if (input.missionStatus === 'paused') {
    throw new Error('Resume the mission before correcting its start time.')
  }
  if (input.missionStatus !== 'active') {
    throw new Error('Only a running mission can have its start time corrected.')
  }
  if (nowMs >= previousMs) {
    throw new Error('The laptop clock is no longer behind the recorded mission start, so the start time cannot be corrected.')
  }
  if (correctedMs >= previousMs) throw new Error('The corrected start must be earlier than the recorded start.')
  if (nowMs - correctedMs > MAX_START_AGE_MS) {
    throw new Error('The corrected start cannot be more than 48 hours in the past.')
  }

  const fast = (value) => value !== null && value !== undefined && Date.parse(value) >= previousMs
  const recorded = [
    ...input.participants.flatMap((row) => [row.effective_from, row.added_at, row.removed_at]),
    ...input.membershipEvents.flatMap((row) => [row.observed_at, row.recorded_at]),
    ...input.teams.map((row) => row.frozen_at),
  ].filter((value) => value !== null && value !== undefined)
  // The clock went back after the last fast time and before the first later write.
  const lastFastMs = [...recorded, ...input.eventTimestamps].filter(fast).reduce((last, value) => Math.max(last, Date.parse(value)), previousMs)
  const firstLaterMs = [...recorded, ...input.eventTimestamps].filter((value) => !fast(value))
    .reduce((first, value) => Math.min(first, Date.parse(value)), nowMs)
  const latestAllowedMs = firstLaterMs - (lastFastMs - previousMs)
  if (correctedMs > latestAllowedMs) {
    throw new Error(`The mission had already started by then. The corrected start must be ${new Date(latestAllowedMs).toISOString()} or earlier.`)
  }

  const offsetMs = previousMs - correctedMs
  const move = (value) => fast(value) ? new Date(Date.parse(value) - offsetMs).toISOString() : value
  return {
    previousStart: input.missionStart,
    correctedStart: new Date(correctedMs).toISOString(),
    offsetMs,
    participants: input.participants
      .filter((row) => fast(row.effective_from) || fast(row.added_at) || fast(row.removed_at))
      .map((row) => ({ ...row, effective_from: move(row.effective_from), added_at: move(row.added_at),
        removed_at: move(row.removed_at) })),
    membershipEvents: input.membershipEvents.filter((row) => fast(row.observed_at))
      .map((row) => ({ ...row, observed_at: move(row.observed_at), recorded_at: move(row.recorded_at) })),
    teams: input.teams.filter((row) => fast(row.frozen_at)).map((row) => ({ ...row, frozen_at: move(row.frozen_at) })),
    // The old window asked the server for times that had not happened, so it proves nothing.
    checkpoints: input.checkpoints.map((row) => {
      const windowFrom = move(row.window_from)
      const windowTo = move(row.window_to)
      return { ...row, window_from: windowFrom, window_to: windowTo, reconciled_until: windowFrom,
        completed: windowFrom === windowTo ? 1 : 0, updated_at: input.now }
    }),
  }
}

/**
 * Reads participant audits on the corrected timeline without rewriting them.
 * `audits` is in append order and includes the correction events.
 */
export function alignAuditsToCorrectedStart(audits) {
  const corrections = audits.flatMap((audit, order) => {
    if (audit.event_type !== MISSION_START_CORRECTED_EVENT) return []
    const details = JSON.parse(audit.details_json)
    return [{ order, missionId: audit.mission_id, previousMs: Date.parse(details.previous_start_time), offsetMs: details.offset_ms }]
  })
  if (corrections.length === 0) return audits
  return audits.map((audit, order) => corrections.reduce((aligned, correction) => {
    if (order >= correction.order || aligned.mission_id !== correction.missionId) return aligned
    const move = (value) => Date.parse(value) >= correction.previousMs
      ? new Date(Date.parse(value) - correction.offsetMs).toISOString() : value
    const next = { ...aligned, timestamp: move(aligned.timestamp) }
    let details
    try {
      details = JSON.parse(aligned.details_json)
    } catch {
      return next // The reader already treats unreadable details conservatively.
    }
    return typeof details?.effective_from !== 'string' ? next
      : { ...next, details_json: JSON.stringify({ ...details, effective_from: move(details.effective_from) }) }
  }, audit))
}

/** Parses one required timestamp or refuses the correction. */
function parse(value, label) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be a valid date and time.`)
  return parsed
}
