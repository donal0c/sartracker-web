import type {
  GroupMembershipEvent,
  MissionParticipant,
  ParticipantBackfillCheckpoint,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { TrackingSnapshot } from '../tracking/tracking-types'

export type ParticipationScope = {
  readonly includesAt: (deviceId: string, timestamp: string) => boolean
  readonly firstEvidenceTimestampAtOrAfter: (
    deviceId: string,
    from: string,
    through: string,
  ) => string | null
  readonly activeDeviceIdsAt: (timestamp: string) => readonly string[]
  /** Devices with any authorized evidence window at or before the timestamp. */
  readonly historicalDeviceIdsThrough: (timestamp: string) => readonly string[]
  /**
   * Current-map scope, including newly observed selected-group members awaiting
   * durable audit, and anyone still selected whose saved start is later than a
   * laptop clock that has moved back [audit B4a].
   */
  readonly operationalDeviceIdsAt: (timestamp: string) => readonly string[]
  /**
   * People on the live map whose current start is later than the laptop clock,
   * with that start. An earlier period they took part in, which is still
   * evidence, does not count as their current start [audit B4a].
   */
  readonly waitingForClockAt: (timestamp: string) => readonly { readonly deviceId: string; readonly from: string }[]
  readonly filterSnapshot: (
    snapshot: TrackingSnapshot,
    observedAt?: string,
  ) => TrackingSnapshot
  readonly filterEvidenceSnapshot: (
    snapshot: TrackingSnapshot,
    observedAt?: string,
  ) => TrackingSnapshot
}

type ScopeInput = {
  readonly participants: readonly MissionParticipant[]
  readonly membershipEvents: readonly GroupMembershipEvent[]
  readonly backfillCheckpoints?: readonly ParticipantBackfillCheckpoint[]
  readonly observedCurrentMembers?: readonly ObservedGroupMember[]
}

/**
 * Someone the server lists in a selected group now, whether or not their joining
 * is saved yet. `groupStart` is the saved start of that group, not of any other
 * one, or null when the group is no longer selected [audit B4a].
 */
export type ObservedGroupMember = { readonly deviceId: string; readonly groupStart: string | null }

/**
 * Keep notifying even on metadata-only refreshes. The clock may have crossed
 * a membership boundary for exact dots, removal prompts or a trusted live map.
 * Reuse the indexes only for identical immutable policy inputs in this runtime.
 */
export function createParticipationScopePublisher(): (input: ScopeInput) => ParticipationScope {
  let previous: { input: ScopeInput; scope: ParticipationScope } | undefined
  return (input) => {
    const last = previous?.input
    const members = input.observedCurrentMembers ?? []
    if (!previous || !last || last.participants !== input.participants ||
        last.membershipEvents !== input.membershipEvents ||
        last.backfillCheckpoints !== input.backfillCheckpoints ||
        members.length !== (last.observedCurrentMembers?.length ?? 0) ||
        members.some((member, i) => last.observedCurrentMembers?.[i]?.deviceId !== member.deviceId ||
          last.observedCurrentMembers[i].groupStart !== member.groupStart)) {
      const scope = createParticipationScope(input)
      // Backfill progress replaces every row without moving anybody's times. Keeping the
      // same rule then spares each long trail cut by it from being worked out again.
      previous = { input, scope: previous && describeTimes(previous.input) === describeTimes(input)
        ? { ...scope, includesAt: previous.scope.includesAt } : scope }
    }
    return { ...previous.scope }
  }
}

/** Everything `includesAt` reads, and nothing else. */
function describeTimes({ participants, membershipEvents, backfillCheckpoints = [] }: ScopeInput): string {
  return JSON.stringify([
    participants.map(row => [row.kind, row.traccar_device_id, row.mission_team_id, row.effective_from, row.removed_at]),
    membershipEvents.map(row => [row.traccar_device_id, row.mission_team_id, row.observed_at, row.sequence, row.change]),
    backfillCheckpoints.map(row => [row.traccar_device_id, row.window_from, row.window_to]),
  ])
}

type Trail = TrackingSnapshot['breadcrumbs']

/** Later than any saved time, for looking ahead without a limit. */
const LATEST_TIMESTAMP = '9999-12-31T23:59:59.999Z'

/** Allocate a filtered trail only after the first exclusion. */
function filterTrail(trail: Trail, accept: (fix: Trail[number]) => boolean): Trail {
  const first = trail.findIndex(fix => !accept(fix))
  if (first === -1) return trail
  const kept = trail.slice(0, first)
  for (let i = first + 1; i < trail.length; i++) {
    const fix = trail[i]!
    if (accept(fix)) kept.push(fix)
  }
  return kept
}

/**
 * Builds an immutable in-memory participation policy. No per-fix store query is
 * needed: direct windows and append-only group observations are evaluated here.
 */
export function createParticipationScope(input: ScopeInput): ParticipationScope {
  const directParticipantsByDevice = new Map<string, MissionParticipant[]>()
  const groupParticipantsByTeam = new Map<string, MissionParticipant[]>()
  const membershipEventsByDevice = new Map<string, GroupMembershipEvent[]>()
  const backfillCheckpointsByDevice = new Map<string, ParticipantBackfillCheckpoint[]>()
  const candidateDeviceIds = new Set<string>()
  const observedGroupStarts = new Map((input.observedCurrentMembers ?? [])
    .map((member) => [member.deviceId, member.groupStart]))

  for (const participant of input.participants) {
    if (participant.kind === 'device' && participant.traccar_device_id !== null) {
      appendIndexed(directParticipantsByDevice, participant.traccar_device_id, participant)
      candidateDeviceIds.add(participant.traccar_device_id)
    } else if (participant.kind === 'group' && participant.mission_team_id !== null) {
      appendIndexed(groupParticipantsByTeam, participant.mission_team_id, participant)
    }
  }
  for (const event of input.membershipEvents) {
    appendIndexed(membershipEventsByDevice, event.traccar_device_id, event)
    candidateDeviceIds.add(event.traccar_device_id)
  }
  for (const checkpoint of input.backfillCheckpoints ?? []) {
    appendIndexed(backfillCheckpointsByDevice, checkpoint.traccar_device_id, checkpoint)
    candidateDeviceIds.add(checkpoint.traccar_device_id)
  }
  for (const events of membershipEventsByDevice.values()) {
    events.sort((left, right) =>
      right.observed_at.localeCompare(left.observed_at) || right.sequence - left.sequence)
  }

  function includesAt(deviceId: string, timestamp: string): boolean {
    if (directParticipantsByDevice.get(deviceId)?.some(
      (participant) => windowContains(participant, timestamp),
    ) === true) return true
    if (backfillCheckpointsByDevice.get(deviceId)?.some(
      (checkpoint) => checkpoint.window_from <= timestamp && timestamp < checkpoint.window_to,
    ) === true) return true

    const resolvedTeams = new Set<string>()
    for (const event of membershipEventsByDevice.get(deviceId) ?? []) {
      if (event.observed_at > timestamp || resolvedTeams.has(event.mission_team_id)) continue
      resolvedTeams.add(event.mission_team_id)
      if (
        event.change === 'member' &&
        groupParticipantsByTeam.get(event.mission_team_id)?.some(
          (participant) => windowContains(participant, timestamp),
        ) === true
      ) return true
    }
    return false
  }

  const currentStarts = new Map<string, string | null>()
  const liveTrails = new WeakMap<Trail, { ids: ReadonlySet<string>; result: Trail }>()
  const evidenceTrails = new WeakMap<Trail, Trail>()

  /** Recheck the live set every poll, including time boundaries and clock reversals. */
  function liveTrail(trail: Trail, ids: ReadonlySet<string>): Trail {
    const cached = liveTrails.get(trail)
    if (cached && ids.size === cached.ids.size && [...ids].every(id => cached.ids.has(id))) {
      return cached.result
    }
    const result = filterTrail(trail, fix => ids.has(fix.device_id) && includesAt(fix.device_id, fix.timestamp))
    liveTrails.set(trail, { ids, result })
    return result
  }

  /** Evidence depends only on the fix time and the policy, never on live visibility. */
  function evidenceTrail(trail: Trail): Trail {
    const cached = evidenceTrails.get(trail)
    if (cached) return cached
    const result = filterTrail(trail, fix => includesAt(fix.device_id, fix.timestamp))
    evidenceTrails.set(trail, result)
    return result
  }

  function activeDeviceIdsAt(timestamp: string): readonly string[] {
    return [...candidateDeviceIds].filter((deviceId) => includesAt(deviceId, timestamp)).sort()
  }

  /** Keeps closed participation windows eligible for low-rate late-fix recovery. */
  function historicalDeviceIdsThrough(timestamp: string): readonly string[] {
    return [...candidateDeviceIds].filter((deviceId) =>
      firstEvidenceTimestampAtOrAfter(deviceId, '', timestamp) !== null).sort()
  }

  /** Every saved time at which this device can start or stop being evidence, in order. */
  function evidenceBoundaries(deviceId: string): readonly string[] {
    const boundaries = new Set<string>()
    for (const participant of directParticipantsByDevice.get(deviceId) ?? []) {
      boundaries.add(participant.effective_from)
      if (participant.removed_at !== null) boundaries.add(participant.removed_at)
    }
    for (const checkpoint of backfillCheckpointsByDevice.get(deviceId) ?? []) {
      boundaries.add(checkpoint.window_from)
      boundaries.add(checkpoint.window_to)
    }
    for (const event of membershipEventsByDevice.get(deviceId) ?? []) {
      boundaries.add(event.observed_at)
      for (const participant of groupParticipantsByTeam.get(event.mission_team_id) ?? []) {
        boundaries.add(participant.effective_from)
        if (participant.removed_at !== null) boundaries.add(participant.removed_at)
      }
    }
    return [...boundaries].sort()
  }

  function firstEvidenceTimestampAtOrAfter(
    deviceId: string,
    from: string,
    through: string,
  ): string | null {
    if (from > through) return null
    for (const boundary of [from, ...evidenceBoundaries(deviceId)]) {
      if (boundary < from || boundary > through) continue
      if (includesAt(deviceId, boundary)) return boundary
    }
    return null
  }

  /**
   * Whether someone is still selected, whatever the clock says. Only a clock
   * that moved back makes this differ from taking part now. A group member must
   * be one both by the last change written, because a fast clock's times are not
   * in order, and by the latest recorded time, because that is what the roster
   * compares with: it writes no departure for someone it already has as left.
   */
  function isStillSelected(deviceId: string): boolean {
    if (directParticipantsByDevice.get(deviceId)?.some((participant) => participant.removed_at === null) === true) return true
    const lastWritten = new Map<string, GroupMembershipEvent>()
    const lastByTime = new Map<string, GroupMembershipEvent>()
    // Events are held newest recorded time first.
    for (const event of membershipEventsByDevice.get(deviceId) ?? []) {
      const teamId = event.mission_team_id
      if (!lastByTime.has(teamId)) lastByTime.set(teamId, event)
      const written = lastWritten.get(teamId)
      if (written === undefined || event.sequence > written.sequence) lastWritten.set(teamId, event)
    }
    return [...lastWritten].some(([teamId, event]) => event.change === 'member' &&
      lastByTime.get(teamId)?.change === 'member' &&
      groupParticipantsByTeam.get(teamId)?.some((participant) => participant.removed_at === null) === true)
  }

  /** The start of the period that is still open after every saved change, or null when none is. */
  function currentStart(deviceId: string): string | null {
    // The answer does not depend on the clock, and the alarm asks every second.
    const known = currentStarts.get(deviceId)
    if (known !== undefined) return known
    let start: string | null = null
    for (const boundary of evidenceBoundaries(deviceId)) {
      start = includesAt(deviceId, boundary) ? start ?? boundary : null
    }
    currentStarts.set(deviceId, start)
    return start
  }

  function waitingForClockAt(timestamp: string): readonly { readonly deviceId: string; readonly from: string }[] {
    return operationalDeviceIdsAt(timestamp).flatMap((deviceId) => {
      // With no open saved period, the group the server lists them in now goes first:
      // an earlier period can cover this moment and still end before that group starts.
      const groupStart = observedGroupStarts.get(deviceId) ?? null
      const from = currentStart(deviceId) ?? (groupStart !== null && groupStart > timestamp ? groupStart
        : includesAt(deviceId, timestamp) ? null : firstEvidenceTimestampAtOrAfter(deviceId, timestamp, LATEST_TIMESTAMP))
      return from === null || from <= timestamp ? [] : [{ deviceId, from }]
    })
  }

  function operationalDeviceIdsAt(timestamp: string): readonly string[] {
    return [...new Set([
      ...activeDeviceIdsAt(timestamp),
      ...[...candidateDeviceIds].filter(isStillSelected),
      ...observedGroupStarts.keys(),
    ])].sort()
  }

  return {
    includesAt,
    firstEvidenceTimestampAtOrAfter,
    activeDeviceIdsAt,
    historicalDeviceIdsThrough,
    operationalDeviceIdsAt,
    waitingForClockAt,
    filterSnapshot: (snapshot, observedAt = new Date().toISOString()) => {
      // The live map shows only who is taking part now. Someone removed from
      // the mission leaves the map, People and its warnings at once, even if
      // their last fix was taken while they were still taking part; what was
      // recorded stays in the mission record and Review [DON-374].
      const activeDeviceIds = new Set(operationalDeviceIdsAt(observedAt))
      // Recovered history in a suspect cache is not a new current observation.
      // While the clock is behind someone's start every contact looks too early,
      // so their last known position stays instead of vanishing [audit B4a].
      const waiting = new Set(waitingForClockAt(observedAt).map((row) => row.deviceId))
      const ineligible = new Set(snapshot.devices.filter(d => d.suspect_contact && d.last_seen && !waiting.has(d.device_id) &&
        !includesAt(d.device_id, d.last_seen)).map(d => d.device_id))
      return {
        ...snapshot,
        devices: snapshot.devices.filter((device) => activeDeviceIds.has(device.device_id))
          .map(device => ineligible.has(device.device_id) ? { ...device, last_seen: null } : device),
        // Current positions describe where selected participants are now. Their
        // source fix can predate a late selection or observation-time group
        // membership change, so historical evidence windows must not hide them.
        positions: snapshot.positions.filter((position) => activeDeviceIds.has(position.device_id) &&
          !(position.data_origin === 'cache' && ineligible.has(position.device_id))),
        // The map draws a dot at the newest trail point, so a removed person's
        // trail must leave the live map with their dot.
        breadcrumbs: liveTrail(snapshot.breadcrumbs, activeDeviceIds),
        ...(snapshot.rawBreadcrumbsForPersistence === undefined
          ? {}
          : {
              rawBreadcrumbsForPersistence: evidenceTrail(snapshot.rawBreadcrumbsForPersistence),
        }),
      }
    },
    filterEvidenceSnapshot: (snapshot, observedAt = new Date().toISOString()) => {
      const positions = snapshot.positions.filter((position) =>
        includesAt(position.device_id, position.timestamp))
      const breadcrumbs = evidenceTrail(snapshot.breadcrumbs)
      const rawBreadcrumbsForPersistence = snapshot.rawBreadcrumbsForPersistence === undefined
        ? undefined : evidenceTrail(snapshot.rawBreadcrumbsForPersistence)
      // A device whose window closed before any saved poll still has in-window
      // fixes to store; its device record must be written first, or the store
      // has no device to file them under [M-34].
      const evidenceDeviceIds = new Set([
        ...activeDeviceIdsAt(observedAt),
        ...positions.map((position) => position.device_id),
        ...breadcrumbs.map((position) => position.device_id),
        ...(rawBreadcrumbsForPersistence ?? []).map((position) => position.device_id),
      ])
      return {
        ...snapshot,
        devices: snapshot.devices.filter((device) => evidenceDeviceIds.has(device.device_id)),
        positions,
        breadcrumbs,
        ...(rawBreadcrumbsForPersistence === undefined ? {} : { rawBreadcrumbsForPersistence }),
      }
    },
  }
}

/** Empty fail-closed scope used before participant state is hydrated. */
export const EMPTY_PARTICIPATION_SCOPE = createParticipationScope({
  participants: [],
  membershipEvents: [],
  backfillCheckpoints: [],
})

function windowContains(participant: MissionParticipant, timestamp: string): boolean {
  return (
    participant.effective_from <= timestamp &&
    (participant.removed_at === null || timestamp < participant.removed_at)
  )
}

/** Appends one value to a construction-time immutable-scope index. */
function appendIndexed<T>(index: Map<string, T[]>, key: string, value: T): void {
  const values = index.get(key) ?? []
  values.push(value)
  index.set(key, values)
}
