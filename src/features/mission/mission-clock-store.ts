import { useEffect } from 'react'
import { create } from 'zustand'

import type { Mission } from '../../infrastructure/mission-store/tauri-mission-store'
import { useMissionStore } from './mission-store'

/** Routine automatic clock adjustments of a second or two are not a fault. */
const CLOCK_TOLERANCE_MS = 5_000
const CLOCK_CHECK_INTERVAL_MS = 1_000

/**
 * The laptop clock has been earlier than the recorded mission start (audit B4).
 * `behind`: it still is, so nothing is being recorded.
 * `passed`: it caught up without a correction, so the time before the start is missing.
 */
export type MissionClockProblem = {
  readonly state: 'behind' | 'passed'
  readonly missionId: string
  readonly startTime: string
}

/**
 * Judges the laptop clock against the running mission's recorded start. Start
 * never accepts a future time, so a start later than now proves the clock moved.
 */
export function assessMissionClock(
  previous: MissionClockProblem | null,
  mission: Pick<Mission, 'id' | 'start_time'> | null,
  nowMs: number,
): MissionClockProblem | null {
  if (mission === null) return null
  const known = previous?.missionId === mission.id && previous.startTime === mission.start_time ? previous : null
  const aheadMs = Date.parse(mission.start_time) - nowMs
  // Once behind, it stays behind until the clock really reaches the start.
  const behind = aheadMs > (known?.state === 'behind' ? 0 : CLOCK_TOLERANCE_MS)
  const state = behind ? 'behind' : known === null ? null : 'passed'
  if (state === null) return null
  return known?.state === state ? known : { state, missionId: mission.id, startTime: mission.start_time }
}

type MissionClockState = {
  readonly problem: MissionClockProblem | null
  readonly check: (mission: Pick<Mission, 'id' | 'start_time'> | null, nowMs: number) => void
}

/** Session record of the clock problem, so leaving a panel cannot clear it. */
export const useMissionClockStore = create<MissionClockState>((set, get) => ({
  problem: null,
  check: (mission, nowMs) => {
    const problem = assessMissionClock(get().problem, mission, nowMs)
    if (problem !== get().problem) set({ problem })
  },
}))

/** Watches the clock every second, whether or not tracking updates arrive. */
export function useMissionClockProblem(): MissionClockProblem | null {
  const mission = useMissionStore((state) => state.currentMission)
  const problem = useMissionClockStore((state) => state.problem)
  useEffect(() => {
    const check = () => useMissionClockStore.getState().check(mission, Date.now())
    check()
    if (mission === null) return undefined
    const timer = setInterval(check, CLOCK_CHECK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [mission])
  return problem
}
