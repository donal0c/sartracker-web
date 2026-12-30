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
   * durable audit, and people selected on a laptop clock that has since moved back.
   */
  readonly operationalDeviceIdsAt: (timestamp: string) => readonly string[]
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
  readonly observedCurrentDeviceIds?: readonly string[]
}

/**
 * Keep notifying even on metadata-only refreshes. The clock may have crossed
 * a membership boundary for exact dots, removal prompts or a trusted live map.
 * Reuse the indexes only for identical immutable policy inputs in this runtime.
 */
export function createParticipationScopePublisher(): (input: ScopeInput) => ParticipationScope {
  let previous: { input: ScopeInput; scope: ParticipationScope } | undefined
  return (input) => {
    const last = previous?.input
    const currentIds = input.observedCurrentDeviceIds ?? []
    if (!previous || !last || last.participants !== input.participants ||
        last.membershipEvents !== input.membershipEvents ||
        last.backfillCheckpoints !== input.backfillCheckpoints ||
        currentIds.length !== (last.observedCurrentDeviceIds?.length ?? 0) ||
        currentIds.some((id, i) => last.observedCurrentDeviceIds?.[i] !== id)) {
      previous = { input, scope: createParticipationScope(input) }
    }
    return { ...previous.scope }
  }
}

type Trail = TrackingSnapshot['breadcrumbs']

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
  const observedCurrentDeviceIds = new Set(input.observedCurrentDeviceIds ?? [])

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
  // What was written later wins when the laptop clock moved back in between.
  const fastDepartures = new Map<string, readonly FastDeparture[]>()
  for (const [deviceId, events] of membershipEventsByDevice) {
    const { kept, departures } = dropOverriddenEvents(events)
    membershipEventsByDevice.set(deviceId, kept)
    if (departures.length > 0) fastDepartures.set(deviceId, departures)
  }

  function includesAt(deviceId: string, timestamp: string): boolean {
    if (directParticipantsByDevice.get(deviceId)?.some(
      (participant) => windowContains(participant, timestamp),
    ) === true) return true
    if (backfillCheckpointsByDevice.get(deviceId)?.some(
      (checkpoint) => checkpoint.window_from <= timestamp && timestamp < checkpoint.window_to &&
        // A window ending at the fast time would keep someone in who has since left.
        fastDepartures.get(deviceId)?.some(({ leftAt, joinedAt }) =>
          leftAt <= timestamp && joinedAt <= checkpoint.window_to) !== true,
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

  function firstEvidenceTimestampAtOrAfter(
    deviceId: string,
    from: string,
    through: string,
  ): string | null {
    if (from > through) return null
    const boundaries = new Set<string>([from])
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
    for (const boundary of [...boundaries].sort()) {
      if (boundary < from || boundary > through) continue
      if (includesAt(deviceId, boundary)) return boundary
    }
    return null
  }

  /**
   * Whether someone still selected takes part from a time later than now. That
   * only happens when the laptop clock moved back. They are still in the mission and must stay
   * on the live map; what is recorded still waits for the audited correction.
   */
  function isSelectedOnAFasterClock(deviceId: string, timestamp: string): boolean {
    if (directParticipantsByDevice.get(deviceId)?.some((participant) =>
      participant.removed_at === null && participant.effective_from > timestamp) === true) return true
    // The write order is the only trustworthy order once the clock has moved.
    const latestByTeam = new Map<string, GroupMembershipEvent>()
    for (const event of membershipEventsByDevice.get(deviceId) ?? []) {
      const latest = latestByTeam.get(event.mission_team_id)
      if (latest === undefined || event.sequence > latest.sequence) latestByTeam.set(event.mission_team_id, event)
    }
    return [...latestByTeam].some(([teamId, event]) => event.change === 'member' &&
      groupParticipantsByTeam.get(teamId)?.some((participant) => participant.removed_at === null &&
        (participant.effective_from > timestamp || event.observed_at > timestamp)) === true)
  }

  function operationalDeviceIdsAt(timestamp: string): readonly string[] {
    return [...new Set([
      ...activeDeviceIdsAt(timestamp),
      ...[...candidateDeviceIds].filter((deviceId) => isSelectedOnAFasterClock(deviceId, timestamp)),
      ...observedCurrentDeviceIds,
    ])].sort()
  }

  return {
    includesAt,
    firstEvidenceTimestampAtOrAfter,
    activeDeviceIdsAt,
    historicalDeviceIdsThrough,
    operationalDeviceIdsAt,
    filterSnapshot: (snapshot, observedAt = new Date().toISOString()) => {
      // The live map shows only who is taking part now. Someone removed from
      // the mission leaves the map, People and its warnings at once, even if
      // their last fix was taken while they were still taking part; what was
      // recorded stays in the mission record and Review [DON-374].
      const activeDeviceIds = new Set(operationalDeviceIdsAt(observedAt))
      // Recovered history in a suspect cache is not a new current observation.
      const ineligible = new Set(snapshot.devices.filter(d => d.suspect_contact && d.last_seen &&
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
      // has no device to file them under [M-34]. The same goes for anyone whose
      // history is still to be fetched, or who was selected on a clock that has
      // since moved back: they may have left before their record is needed.
      const evidenceDeviceIds = new Set([
        ...activeDeviceIdsAt(observedAt),
        ...[...candidateDeviceIds].filter((deviceId) => isSelectedOnAFasterClock(deviceId, observedAt)),
        ...(input.backfillCheckpoints ?? []).filter((row) => row.completed !== 1).map((row) => row.traccar_device_id),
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

/** Someone who left at `leftAt` after joining at `joinedAt`, a later time from a clock that was ahead. */
type FastDeparture = { readonly leftAt: string; readonly joinedAt: string }

/**
 * Leaves out membership rows dated later than a row written after them. Only a
 * laptop clock that moved back does that, and reading them by date would let an
 * old joining undo a real departure. Returns the rest, newest first.
 */
function dropOverriddenEvents(events: readonly GroupMembershipEvent[]): {
  readonly kept: GroupMembershipEvent[]
  readonly departures: readonly FastDeparture[]
} {
  const kept: GroupMembershipEvent[] = []
  const departures: FastDeparture[] = []
  const earliestLater = new Map<string, GroupMembershipEvent>()
  for (const event of events.toSorted((left, right) =>
    right.sequence - left.sequence || right.observed_at.localeCompare(left.observed_at))) {
    const later = earliestLater.get(event.mission_team_id)
    if (later === undefined || event.observed_at <= later.observed_at) {
      earliestLater.set(event.mission_team_id, event)
      kept.push(event)
    } else if (event.change === 'member' && later.change === 'left') {
      departures.push({ leftAt: later.observed_at, joinedAt: event.observed_at })
    }
  }
  kept.sort((left, right) => right.observed_at.localeCompare(left.observed_at) || right.sequence - left.sequence)
  return { kept, departures }
}

/** Appends one value to a construction-time immutable-scope index. */
function appendIndexed<T>(index: Map<string, T[]>, key: string, value: T): void {
  const values = index.get(key) ?? []
  values.push(value)
  index.set(key, values)
}
