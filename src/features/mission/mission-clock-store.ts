import { useEffect } from 'react'
import { create } from 'zustand'

import type { Mission } from '../../infrastructure/mission-store/tauri-mission-store'
import { useMissionStore } from './mission-store'
import { CLOCK_TOLERANCE_MS } from '../../../shared/mission-start-correction.mjs'

const CLOCK_CHECK_INTERVAL_MS = 1_000
const RECORD_RETRY_MS = 30_000

/**
 * The laptop clock has been earlier than times already saved in the mission (audit B4).
 * `behind`: it still is, so nothing is being recorded for whoever is affected.
 * `passed`: it caught up without a correction, so the time before is missing.
 * `restart`: the correction was saved, but the missing positions are not being fetched yet.
 */
export type MissionClockProblem = {
  readonly state: 'behind' | 'passed' | 'restart'
  readonly missionId: string
  /** The recorded mission start or, when only people are affected, when the first was added. */
  readonly startTime: string
  /** Set when the start is right but people were added on the fast clock; names the first of them. */
  readonly people?: { readonly label: string | null }
}

type ClockMission = Pick<Mission, 'id' | 'start_time' | 'clock_moved_back'>

/**
 * Judges the laptop clock against the running mission. The saved problem wins:
 * it survives restarts and lasts until corrected. Before it is saved, a start
 * later than now already proves the clock moved, as Start never accepts one.
 */
export function assessMissionClock(
  previous: MissionClockProblem | null,
  mission: ClockMission | null,
  nowMs: number,
): MissionClockProblem | null {
  if (mission === null) return null
  const saved = mission.clock_moved_back
  const startTime = saved?.first_time ?? mission.start_time
  const known = previous?.missionId === mission.id && previous.startTime === startTime ? previous : null
  if (known?.state === 'restart' && saved === undefined) return known
  const aheadMs = Date.parse(startTime) - nowMs
  // Once behind, it stays behind until the clock really reaches the start.
  const behind = aheadMs > (saved !== undefined || known?.state === 'behind' ? 0 : CLOCK_TOLERANCE_MS)
  const state = behind ? 'behind' : known === null && saved === undefined ? null : 'passed'
  if (state === null) return null
  const people = saved?.affected === 'people' ? { label: saved.label } : undefined
  if (known?.state === state && known.people?.label === people?.label) return known
  return { state, missionId: mission.id, startTime, ...(people === undefined ? {} : { people }) }
}

type MissionClockState = {
  readonly problem: MissionClockProblem | null
  readonly check: (mission: ClockMission | null, nowMs: number) => void
  /** Marks a saved correction whose missing positions are not being fetched yet. */
  readonly requireRestart: (mission: ClockMission) => void
  /** Clears that mark once people were reloaded and tracking restarted. */
  readonly confirmRestart: (missionId: string) => void
}

/** Record of the clock problem outside any panel, so leaving a panel cannot clear it. */
export const useMissionClockStore = create<MissionClockState>((set, get) => ({
  problem: null,
  check: (mission, nowMs) => {
    const problem = assessMissionClock(get().problem, mission, nowMs)
    if (problem !== get().problem) set({ problem })
  },
  requireRestart: (mission) => set({ problem: { state: 'restart', missionId: mission.id, startTime: mission.start_time } }),
  confirmRestart: (missionId) => {
    const { problem } = get()
    if (problem?.missionId === missionId && problem.state === 'restart') set({ problem: null })
  },
}))

let checkedMission: ClockMission | null = null
let lastCheckMs = Number.NEGATIVE_INFINITY
let retryAtMs: number | null = null

/**
 * Asks the mission store to save a clock problem whenever one could be new: a
 * mission was opened or changed, the clock jumped back, or the start is ahead.
 * The store decides, because it alone knows every saved time.
 */
export function recordMissionClock(mission: ClockMission | null, nowMs: number): void {
  const jumpedBack = nowMs < lastCheckMs - CLOCK_TOLERANCE_MS
  const due = mission !== checkedMission || jumpedBack || (retryAtMs !== null && (nowMs >= retryAtMs || jumpedBack))
  lastCheckMs = nowMs
  checkedMission = mission
  if (!due) return
  retryAtMs = null
  const controller = useMissionStore.getState().controller
  if (mission === null || mission.clock_moved_back !== undefined || controller === null) return
  controller.recordClockMovedBack().catch((error: unknown) => {
    retryAtMs = Date.now() + RECORD_RETRY_MS
    console.error('The laptop clock problem could not be saved to the mission. It will be tried again.', error)
  })
}

/** Watches the clock every second, whether or not tracking updates arrive. */
export function useMissionClockProblem(): MissionClockProblem | null {
  const mission = useMissionStore((state) => state.currentMission)
  const problem = useMissionClockStore((state) => state.problem)
  useEffect(() => {
    const check = () => {
      const nowMs = Date.now()
      useMissionClockStore.getState().check(mission, nowMs)
      recordMissionClock(mission, nowMs)
    }
    check()
    if (mission === null) return undefined
    const timer = setInterval(check, CLOCK_CHECK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [mission])
  return problem
}
