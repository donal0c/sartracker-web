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
const NO_POSITIONS: Pick<TrackingSnapshot, 'positions' | 'breadcrumbs'> = { positions: [], breadcrumbs: [] }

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

/** Someone whose newest position is timed before their recorded start, with that start, or null while it is still being saved. */
type EarlyReport = {
  readonly from: string | null
  /** True when it is newer than the first one seen after that start; false while it is that first one. */
  readonly confirmed: boolean
}

/**
 * People whose newest position is timed before their recorded start, so it is
 * not being recorded [audit S3]. The first such position seen after the start
 * is remembered, because it cannot show a fast clock from an ordinary start;
 * only a later one that is still before the start is known to be new. Each
 * person is judged alone, and stays until a position of theirs is recorded.
 * Someone joining a selected group is on the map before their start is saved,
 * so a position seen then counts as the first one.
 *
 * @param scope who is taking part, and from when
 * @param snapshot what the tracking server last answered
 * @param answeredAt when it last answered, by the laptop clock
 * @param firstSeen each person's first position time still not recorded; kept up to date here
 */
export function findEarlyReports(
  scope: Pick<ParticipationScope, 'waitingForClockAt' | 'includesAt' | 'operationalDeviceIdsAt'>,
  snapshot: Pick<TrackingSnapshot, 'positions' | 'breadcrumbs'>,
  answeredAt: string | null,
  firstSeen: Map<string, string>,
): readonly EarlyReport[] {
  const takingPart = new Set(scope.operationalDeviceIdsAt(new Date().toISOString()))
  // Someone removed and added again starts afresh.
  for (const deviceId of [...firstSeen.keys()]) if (!takingPart.has(deviceId)) firstSeen.delete(deviceId)
  // The same choice as the map and People: history can be ahead of the current answer.
  return selectNewestKnownFixes(snapshot.positions, snapshot.breadcrumbs).flatMap<EarlyReport>((position) => {
    const { device_id: deviceId, timestamp } = position
    if (position.data_origin !== 'live' || position.fix_time_unverified === true || !takingPart.has(deviceId)) return []
    if (scope.includesAt(deviceId, timestamp)) {
      firstSeen.delete(deviceId)
      return []
    }
    // Whose start is later than the moment this position was taken; none while their joining is being saved.
    const from = scope.waitingForClockAt(timestamp).find((row) => row.deviceId === deviceId)?.from ?? null
    // An answer from before a saved start cannot show what the radio has sent since.
    if (!firstSeen.has(deviceId) && (from === null || (answeredAt !== null && answeredAt >= from))) firstSeen.set(deviceId, timestamp)
    const first = firstSeen.get(deviceId)
    // Out of date or not: a fast clock makes a new position look old, and it is not recorded either way.
    return [{ from, confirmed: from !== null && first !== undefined && timestamp > first }]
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
  if (early.length === 0) return null
  const lastStart = early.flatMap((row) => row.from ?? []).sort().at(-1)
  // One known to be new is enough for the alarm, which then counts everyone not being recorded.
  return lastStart !== undefined && early.some((row) => row.confirmed) ? { affected: 'positions', count: early.length, until: lastStart }
    : { affected: 'unconfirmed', count: early.length }
}

/** What must outlast one check, for one mission: the last list of people read, and the first positions seen. */
type ClockMemory = { readonly missionId: string | null; scope: ParticipationScope | null; readonly firstSeen: Map<string, string> }
let memory: ClockMemory = { missionId: null, scope: null, firstSeen: new Map() }

/** What one check goes by, besides the clock. */
type ClockCheckInput = {
  readonly missionId: string | null
  readonly missionStart: string | null
  readonly loadedScope: ParticipationScope | null
  /** The positions arriving, or null when tracking is not live. */
  readonly snapshot: TrackingSnapshot | null
  readonly answeredAt: string | null
}

/** Checks the running mission now. */
function checkMissionClock(input: ClockCheckInput): MissionClockProblem | null {
  if (memory.missionId !== input.missionId) memory = { missionId: input.missionId, scope: null, firstSeen: new Map() }
  if (input.loadedScope !== null) memory.scope = input.loadedScope
  // Without the mission model, positions are recorded whatever their start time.
  if (input.missionStart === null || !isMissionModelEnabled()) return null
  const { scope, firstSeen } = memory
  // Still asked while tracking is not live, so that someone removed meanwhile is forgotten.
  const early = scope === null ? NO_REPORTS
    : findEarlyReports(scope, input.snapshot ?? NO_POSITIONS, input.answeredAt, firstSeen)
  return assessMissionClock(input.missionStart, scope, Date.now(), early)
}

/** The answer every screen shows until the next check, as text, and what it went by. */
let published: { readonly input: ClockCheckInput; readonly encoded: string } | null = null
const screens = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined

/**
 * Gives every screen the same answer, so one never says healthy while another
 * shows the alarm [DON-471]. Only the shared timer, or something newly saved or
 * received, makes a new one; a screen opening or redrawing by itself does not.
 */
function readPublishedCheck(input: ClockCheckInput): string {
  // With no screen watching there is no timer, so an earlier answer may be old.
  if (published === null || screens.size === 0 || (Object.keys(input) as (keyof ClockCheckInput)[]).some((key) => input[key] !== published?.input[key])) {
    published = { input, encoded: JSON.stringify(checkMissionClock(input)) }
  }
  return published.encoded
}

/** Asks for another check every second, by one timer for all screens. */
function subscribeToClock(check: () => void): () => void {
  screens.add(check)
  timer ??= setInterval(() => {
    published = null
    for (const screen of screens) screen()
  }, CLOCK_CHECK_INTERVAL_MS)
  return () => {
    screens.delete(check)
    if (screens.size > 0) return
    clearInterval(timer)
    timer = undefined
  }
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
    readPublishedCheck({ missionId, missionStart, loadedScope, snapshot, answeredAt }))
  return useMemo(() => JSON.parse(encoded) as MissionClockProblem | null, [encoded])
}
