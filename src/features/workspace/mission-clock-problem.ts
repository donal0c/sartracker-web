import { useEffect, useMemo, useRef, useState } from 'react'

import { useMissionStore } from '../mission/mission-store'
import type { ParticipationScope } from '../participants/participation-scope'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { useTrackingStore } from '../tracking/tracking-store'
import type { NormalizedTrackingPosition } from '../tracking/tracking-types'

const CLOCK_CHECK_INTERVAL_MS = 1_000
const NO_POSITIONS: readonly NormalizedTrackingPosition[] = []

/**
 * Positions timed before a start time already saved in the running mission are
 * shown but not recorded: because the laptop clock is now earlier than that
 * start [audit B4a], or because the positions arriving are [audit S3].
 */
export type MissionClockProblem =
  | { readonly affected: 'mission'; readonly until: string }
  /** The mission start has passed, but not the recorded start of these people. `until` is the last of them. */
  | { readonly affected: 'people'; readonly count: number; readonly until: string }
  /** The clock has passed every start, but the latest live positions of these people are timed before theirs. `until` is the last of those starts. */
  | { readonly affected: 'positions'; readonly count: number; readonly until: string }

type ClockScope = Pick<ParticipationScope, 'waitingForClockAt' | 'includesAt'>

/**
 * People whose latest live position is timed before their recorded start, with
 * that start. One radio that has been off since before the start already shows
 * as out of date, so old positions count only when nobody's position is being
 * recorded: a clock more than five minutes fast makes every position look old.
 */
function findPositionsBeforeStart(scope: ClockScope, positions: readonly NormalizedTrackingPosition[]) {
  const live = positions.filter((position) => position.data_origin === 'live' && position.fix_time_unverified !== true)
  const early = live.flatMap((position) => {
    if (scope.includesAt(position.device_id, position.timestamp)) return []
    // Whose start is later than the moment this position was taken.
    const waiting = scope.waitingForClockAt(position.timestamp).find((row) => row.deviceId === position.device_id)
    return waiting === undefined ? [] : [{ from: waiting.from, old: position.device_cache_stale }]
  })
  const recent = early.filter((row) => !row.old)
  return recent.length > 0 || early.length < live.length ? recent : early
}

/**
 * Compares the clock with the saved start times. Nothing is remembered: the
 * answer comes from saved records each time, so a restart cannot lose the alarm
 * and it clears only when the clock has really passed everyone's start.
 *
 * @param missionStart the recorded mission start
 * @param scope who is taking part, or null until they are loaded
 * @param nowMs the laptop clock
 * @param positions the positions arriving now; empty when tracking is not live
 */
export function assessMissionClock(
  missionStart: string,
  scope: ClockScope | null,
  nowMs: number,
  positions: readonly NormalizedTrackingPosition[] = NO_POSITIONS,
): MissionClockProblem | null {
  if (nowMs < Date.parse(missionStart)) return { affected: 'mission', until: missionStart }
  const waiting = scope?.waitingForClockAt(new Date(nowMs).toISOString()) ?? []
  const until = waiting.map((row) => row.from).sort().at(-1)
  if (until !== undefined) return { affected: 'people', count: waiting.length, until }
  const early = scope === null ? [] : findPositionsBeforeStart(scope, positions)
  const lastStart = early.map((row) => row.from).sort().at(-1)
  return lastStart === undefined ? null : { affected: 'positions', count: early.length, until: lastStart }
}

/**
 * Watches the clock every second, because it can change when no tracking update
 * arrives. A failed read of who is taking part empties the list, which does not
 * mean nobody is waiting, so the last list read for this mission is used until
 * another read succeeds.
 */
export function useMissionClockProblem(): MissionClockProblem | null {
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const missionStart = useMissionStore((state) => state.currentMission?.start_time ?? null)
  const loadedScope = useParticipantStore((state) =>
    state.activeMissionId === missionId && state.boundariesLoaded ? state.scope : null)
  // Only a running mission with tracking connected is receiving positions; any other status has its own warning.
  const running = useMissionStore((state) => state.phase === 'active')
  const positions = useTrackingStore((state) => running && state.status.mode === 'online' ? state.snapshot.positions : NO_POSITIONS)
  const lastLoaded = useRef<{ readonly missionId: string | null; readonly scope: ParticipationScope } | null>(null)
  const [encoded, setEncoded] = useState('null')
  useEffect(() => {
    if (loadedScope !== null) lastLoaded.current = { missionId, scope: loadedScope }
    const scope = lastLoaded.current?.missionId === missionId ? lastLoaded.current.scope : null
    // Without the mission model, positions are recorded whatever their start time.
    const watched = missionStart !== null && isMissionModelEnabled() ? missionStart : null
    const check = () => setEncoded(JSON.stringify(watched === null ? null : assessMissionClock(watched, scope, Date.now(), positions)))
    check()
    if (watched === null) return undefined
    const timer = setInterval(check, CLOCK_CHECK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [missionId, missionStart, loadedScope, positions])
  // Compared as text, so an unchanged answer does not redraw the workspace every second.
  return useMemo(() => JSON.parse(encoded) as MissionClockProblem | null, [encoded])
}
