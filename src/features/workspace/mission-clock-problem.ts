import { useMemo, useSyncExternalStore } from 'react'

import { useMissionStore } from '../mission/mission-store'
import type { ParticipationScope } from '../participants/participation-scope'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { selectNewestKnownFixes } from '../tracking/newest-known-fix'
import { useTrackingStore } from '../tracking/tracking-store'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../tracking/tracking-types'

const CLOCK_CHECK_INTERVAL_MS = 1_000
const NO_REPORTS: readonly EarlyReport[] = []

/**
 * Positions timed before a start time already saved in the running mission are
 * shown but not recorded: because the laptop clock is now earlier than that
 * start [audit B4a], or because the positions arriving are [audit S3].
 */
export type MissionClockProblem =
  | { readonly affected: 'mission'; readonly until: string }
  /** The mission start has passed, but not the recorded start of these people. `until` is the last of them. */
  | { readonly affected: 'people'; readonly count: number; readonly until: string }
  /** The clock has passed every start, but new positions from these people are still timed before theirs. `until` is the last of those starts. */
  | { readonly affected: 'positions'; readonly count: number; readonly until: string }

/** Someone whose new position is timed before their recorded start, with that start. */
type EarlyReport = { readonly from: string }

/**
 * People whose radio has reported since their recorded start, but with a
 * position timed before it, so it is not being recorded [audit S3]. A radio's
 * last position from before the start is ordinary until it reports again, so
 * the first one seen after the start is only remembered; a later one is the
 * evidence. Each person is judged alone, and stays until a position of theirs
 * is recorded.
 *
 * @param scope who is taking part, and from when
 * @param positions each person's newest known position
 * @param confirmedAt when the tracking server last answered, by the laptop clock
 * @param firstSeen the first position time seen after each start; added to here
 */
export function findEarlyReports(
  scope: Pick<ParticipationScope, 'waitingForClockAt' | 'includesAt'>,
  positions: readonly NormalizedTrackingPosition[],
  confirmedAt: string | null,
  firstSeen: Map<string, string>,
): readonly EarlyReport[] {
  return positions.flatMap((position) => {
    if (position.data_origin !== 'live' || position.fix_time_unverified === true ||
        scope.includesAt(position.device_id, position.timestamp)) return []
    // Whose start is later than the moment this position was taken.
    const from = scope.waitingForClockAt(position.timestamp).find((row) => row.deviceId === position.device_id)?.from
    if (from === undefined) return []
    const key = `${position.device_id} ${from}`
    const first = firstSeen.get(key)
    if (first !== undefined) return position.timestamp > first ? [{ from }] : []
    // An answer from before the start cannot show what the radio has sent since.
    if (confirmedAt !== null && confirmedAt >= from) firstSeen.set(key, position.timestamp)
    return []
  })
}

/**
 * Compares the clock with the saved start times. Nothing is remembered here: the
 * answer comes from saved records each time, so a restart cannot lose the alarm
 * and it clears only when the clock has really passed everyone's start.
 *
 * @param missionStart the recorded mission start
 * @param scope who is taking part, or null until they are loaded
 * @param nowMs the laptop clock
 * @param early people whose new positions are timed before their start
 */
export function assessMissionClock(
  missionStart: string,
  scope: Pick<ParticipationScope, 'waitingForClockAt'> | null,
  nowMs: number,
  early: readonly EarlyReport[] = NO_REPORTS,
): MissionClockProblem | null {
  if (nowMs < Date.parse(missionStart)) return { affected: 'mission', until: missionStart }
  const waiting = scope?.waitingForClockAt(new Date(nowMs).toISOString()) ?? []
  const until = waiting.map((row) => row.from).sort().at(-1)
  if (until !== undefined) return { affected: 'people', count: waiting.length, until }
  const lastStart = early.map((row) => row.from).sort().at(-1)
  return lastStart === undefined ? null : { affected: 'positions', count: early.length, until: lastStart }
}

/** What must outlast one check, for one mission: the last list of people read, and the first positions seen. */
type ClockMemory = { readonly missionId: string | null; scope: ParticipationScope | null; readonly firstSeen: Map<string, string> }
let memory: ClockMemory = { missionId: null, scope: null, firstSeen: new Map() }

/** Checks the running mission now. */
function checkMissionClock(input: {
  readonly missionId: string | null
  readonly missionStart: string | null
  readonly loadedScope: ParticipationScope | null
  /** The positions arriving, or null when tracking is not live. */
  readonly snapshot: TrackingSnapshot | null
  readonly confirmedAt: string | null
}): MissionClockProblem | null {
  if (memory.missionId !== input.missionId) memory = { missionId: input.missionId, scope: null, firstSeen: new Map() }
  if (input.loadedScope !== null) memory.scope = input.loadedScope
  // Without the mission model, positions are recorded whatever their start time.
  if (input.missionStart === null || !isMissionModelEnabled()) return null
  const { scope, firstSeen } = memory
  // The same choice as the map and People: history can be ahead of the current answer.
  const early = scope === null || input.snapshot === null ? NO_REPORTS : findEarlyReports(
    scope, selectNewestKnownFixes(input.snapshot.positions, input.snapshot.breadcrumbs), input.confirmedAt, firstSeen)
  return assessMissionClock(input.missionStart, scope, Date.now(), early)
}

/** Asks for another check every second. */
function subscribeToClock(check: () => void): () => void {
  const timer = setInterval(check, CLOCK_CHECK_INTERVAL_MS)
  return () => clearInterval(timer)
}

/**
 * Watches the clock every second, because it can change when no tracking update
 * arrives. A failed read of who is taking part empties the list, which does not
 * mean nobody is waiting, so the last list read for this mission is used until
 * another read succeeds. The answer is worked out while drawing, so a new
 * position is never shown first with the answer for the one before it.
 */
export function useMissionClockProblem(): MissionClockProblem | null {
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const missionStart = useMissionStore((state) => state.currentMission?.start_time ?? null)
  const loadedScope = useParticipantStore((state) =>
    state.activeMissionId === missionId && state.boundariesLoaded ? state.scope : null)
  // Only a running mission with tracking connected is receiving positions; any other status has its own warning.
  const running = useMissionStore((state) => state.phase === 'active')
  const snapshot = useTrackingStore((state) => running && state.status.mode === 'online' ? state.snapshot : null)
  const confirmedAt = useTrackingStore((state) => state.status.lastSuccessAt)
  // Compared as text, so an unchanged answer does not redraw the workspace every second.
  const encoded = useSyncExternalStore(subscribeToClock, () =>
    JSON.stringify(checkMissionClock({ missionId, missionStart, loadedScope, snapshot, confirmedAt })))
  return useMemo(() => JSON.parse(encoded) as MissionClockProblem | null, [encoded])
}
