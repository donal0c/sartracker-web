import { useEffect, useMemo, useRef, useState } from 'react'

import { useMissionStore } from '../mission/mission-store'
import type { ParticipationScope } from '../participants/participation-scope'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'

const CLOCK_CHECK_INTERVAL_MS = 1_000

/**
 * The laptop clock is earlier than a start time already saved in the running
 * mission, so positions timed before it are shown but not recorded [audit B4a].
 */
export type MissionClockProblem =
  | { readonly affected: 'mission'; readonly until: string }
  /** The mission start has passed, but not the recorded start of these people. `until` is the last of them. */
  | { readonly affected: 'people'; readonly count: number; readonly until: string }

/**
 * Compares the clock with the saved start times. Nothing is remembered: the
 * answer comes from saved records each time, so a restart cannot lose the alarm
 * and it clears only when the clock has really passed everyone's start.
 *
 * @param missionStart the recorded mission start
 * @param scope who is taking part, or null until they are loaded
 * @param nowMs the laptop clock
 */
export function assessMissionClock(
  missionStart: string,
  scope: Pick<ParticipationScope, 'waitingForClockAt'> | null,
  nowMs: number,
): MissionClockProblem | null {
  if (nowMs < Date.parse(missionStart)) return { affected: 'mission', until: missionStart }
  const waiting = scope?.waitingForClockAt(new Date(nowMs).toISOString()) ?? []
  const until = waiting.map((row) => row.from).sort().at(-1)
  return until === undefined ? null : { affected: 'people', count: waiting.length, until }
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
  const lastLoaded = useRef<{ readonly missionId: string | null; readonly scope: ParticipationScope } | null>(null)
  const [encoded, setEncoded] = useState('null')
  useEffect(() => {
    if (loadedScope !== null) lastLoaded.current = { missionId, scope: loadedScope }
    const scope = lastLoaded.current?.missionId === missionId ? lastLoaded.current.scope : null
    // Without the mission model, positions are recorded whatever their start time.
    const watched = missionStart !== null && isMissionModelEnabled() ? missionStart : null
    const check = () => setEncoded(JSON.stringify(watched === null ? null : assessMissionClock(watched, scope, Date.now())))
    check()
    if (watched === null) return undefined
    const timer = setInterval(check, CLOCK_CHECK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [missionId, missionStart, loadedScope])
  // Compared as text, so an unchanged answer does not redraw the workspace every second.
  return useMemo(() => JSON.parse(encoded) as MissionClockProblem | null, [encoded])
}
