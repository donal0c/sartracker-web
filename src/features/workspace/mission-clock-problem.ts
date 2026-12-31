import { useMemo, useSyncExternalStore } from 'react'

import { useMissionStore } from '../mission/mission-store'
import type { ParticipationScope } from '../participants/participation-scope'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { selectNewestKnownFixes } from '../tracking/newest-known-fix'
import { useTrackingStore } from '../tracking/tracking-store'
import type { TrackingSnapshot } from '../tracking/tracking-types'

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
  /** The clock has passed every start, but the newest positions of these people are timed before theirs, and at least one is known to be new. `until` is the last of those starts. */
  | { readonly affected: 'positions'; readonly count: number; readonly until: string }
  /** The newest positions of these people are timed before their start, but may only be their last ones from before it. Not an alarm, but never "Tracking OK". */
  | { readonly affected: 'unconfirmed'; readonly count: number }

/** Someone whose newest position is timed before their recorded start, with that start. */
type EarlyReport = {
  readonly from: string
  /** True when the radio is known to have sent it since that start; false when it may be their last one from before. */
  readonly confirmed: boolean
}

/** What was known of someone in the first answer after their start, when it held no position for them. */
const NO_POSITION = ''

/**
 * People whose newest position is timed before their recorded start, so it is
 * not being recorded [audit S3]. A radio's last position from before the start
 * is ordinary until it reports again, so what the first answer after the start
 * holds is remembered: anything later, or anything at all from someone who had
 * no position then, is a new report. Each person is judged alone, and stays
 * until a position of theirs is recorded.
 *
 * @param scope who is taking part, and from when
 * @param snapshot what the tracking server last answered
 * @param answeredAt when it last answered, by the laptop clock
 * @param firstSeen the position time in the first answer after each start; added to here
 */
export function findEarlyReports(
  scope: Pick<ParticipationScope, 'waitingForClockAt' | 'includesAt'>,
  snapshot: Pick<TrackingSnapshot, 'devices' | 'positions' | 'breadcrumbs'>,
  answeredAt: string | null,
  firstSeen: Map<string, string>,
): readonly EarlyReport[] {
  /** Remembers the first answer after a start. One from before it cannot show what the radio has sent since. */
  const remember = (deviceId: string, from: string, time: string) => {
    const key = `${deviceId} ${from}`
    if (!firstSeen.has(key) && answeredAt !== null && answeredAt >= from) firstSeen.set(key, time)
    return firstSeen.get(key)
  }
  // Only people listed in the answer: anyone else was not taking part when it was shown, so nothing is known of them.
  const listed = new Set(snapshot.devices.map((device) => device.device_id))
  for (const position of snapshot.positions) listed.delete(position.device_id)
  if (listed.size > 0) {
    for (const row of scope.waitingForClockAt('')) if (listed.has(row.deviceId)) remember(row.deviceId, row.from, NO_POSITION)
  }
  // The same choice as the map and People: history can be ahead of the current answer.
  return selectNewestKnownFixes(snapshot.positions, snapshot.breadcrumbs).flatMap<EarlyReport>((position) => {
    if (position.data_origin !== 'live' || position.fix_time_unverified === true ||
        scope.includesAt(position.device_id, position.timestamp)) return []
    // Whose start is later than the moment this position was taken.
    const from = scope.waitingForClockAt(position.timestamp).find((row) => row.deviceId === position.device_id)?.from
    if (from === undefined) return []
    const first = remember(position.device_id, from, position.timestamp)
    // Out of date or not: a fast clock makes a new position look old, and it is not recorded either way.
    return [{ from, confirmed: first !== undefined && position.timestamp > first }]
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
 * @param early people whose newest positions are timed before their start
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
  if (lastStart === undefined) return null
  // One known to be new is enough for the alarm, which then counts everyone not being recorded.
  return early.some((row) => row.confirmed) ? { affected: 'positions', count: early.length, until: lastStart }
    : { affected: 'unconfirmed', count: early.length }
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
  readonly answeredAt: string | null
}): MissionClockProblem | null {
  if (memory.missionId !== input.missionId) memory = { missionId: input.missionId, scope: null, firstSeen: new Map() }
  if (input.loadedScope !== null) memory.scope = input.loadedScope
  // Without the mission model, positions are recorded whatever their start time.
  if (input.missionStart === null || !isMissionModelEnabled()) return null
  const { scope, firstSeen } = memory
  const early = scope === null || input.snapshot === null ? NO_REPORTS
    : findEarlyReports(scope, input.snapshot, input.answeredAt, firstSeen)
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
  const answeredAt = useTrackingStore((state) => state.status.lastSuccessAt)
  // Compared as text, so an unchanged answer does not redraw the workspace every second.
  const encoded = useSyncExternalStore(subscribeToClock, () =>
    JSON.stringify(checkMissionClock({ missionId, missionStart, loadedScope, snapshot, answeredAt })))
  return useMemo(() => JSON.parse(encoded) as MissionClockProblem | null, [encoded])
}
