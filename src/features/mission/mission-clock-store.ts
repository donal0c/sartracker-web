import { useEffect } from 'react'
import { create } from 'zustand'

import type { Mission } from '../../infrastructure/mission-store/tauri-mission-store'
import { useMissionStore } from './mission-store'
import { useParticipantStore, type ParticipantRuntimeState } from '../participants/participant-store'
import { CLOCK_TOLERANCE_MS, findTimesAheadOfClock } from '../../../shared/mission-start-correction.mjs'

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
  /** Set when that time has passed but someone added later is still ahead of the clock, so still not recorded. */
  readonly stillAhead?: { readonly time: string; readonly label: string | null }
  /** The kept note of the problem was damaged, so what is missing is not known. */
  readonly evidenceUnreadable?: true
  /** Set in `restart` once people were reloaded, so a request sent from now on uses the corrected times. */
  readonly peopleReloaded?: true
}

type ClockMission = Pick<Mission, 'id' | 'start_time' | 'clock_moved_back'>

/** Who is taking part, as already loaded, so a problem shows even when it cannot be saved. */
type ClockRoster = Pick<ParticipantRuntimeState, 'activeMissionId' | 'participants' | 'membershipEvents'>

/**
 * Judges the laptop clock against the running mission. The saved problem wins:
 * it survives restarts and lasts until corrected. Before it is saved, or when
 * saving fails, any start or addition later than now already proves the clock
 * moved, as nothing is ever saved with a future time.
 */
export function assessMissionClock(
  previous: MissionClockProblem | null,
  mission: ClockMission | null,
  nowMs: number,
  roster: ClockRoster | null = null,
): MissionClockProblem | null {
  if (mission === null) return null
  const saved = mission.clock_moved_back
  // An unsaved problem about people is replaced by the restart mark once corrected; one about the start goes with that start.
  const known = previous?.missionId === mission.id &&
    (previous.startTime === mission.start_time || previous.people !== undefined) ? previous : null
  if (known?.state === 'restart' && saved === undefined) return known
  const problem = saved !== undefined ? { ...describeProblem(saved.affected, saved.first_time, saved.label),
      ...(saved.evidence_unreadable === true ? { evidenceUnreadable: true as const } : {}) }
    : findUnsavedProblem(known, mission, nowMs, roster)
  if (problem === null) return null
  // Once behind, it stays behind until the clock really reaches that time, and that of everyone added after it.
  const reached = Date.parse(problem.startTime) <= nowMs
  const stillAhead = reached ? findStillAhead(mission, nowMs, roster) : null
  const state = !reached || stillAhead !== null ? 'behind' : 'passed'
  if (known?.state === state && known.startTime === problem.startTime && known.people?.label === problem.people?.label &&
    known.stillAhead?.time === stillAhead?.time && known.evidenceUnreadable === problem.evidenceUnreadable) return known
  return { state, missionId: mission.id, startTime: problem.startTime,
    ...(problem.people === undefined ? {} : { people: problem.people }),
    ...(stillAhead === null ? {} : { stillAhead }),
    ...(problem.evidenceUnreadable === undefined ? {} : { evidenceUnreadable: problem.evidenceUnreadable }) }
}

type ProblemSubject = Pick<MissionClockProblem, 'startTime' | 'people' | 'evidenceUnreadable'>

/** Finds whoever is still waiting for the clock to reach the time they were added. */
function findStillAhead(mission: ClockMission, nowMs: number, roster: ClockRoster | null): NonNullable<MissionClockProblem['stillAhead']> | null {
  // Without the tolerance: until the clock really gets there, their positions are not saved.
  const { found, loaded } = findAhead(mission, nowMs - CLOCK_TOLERANCE_MS, roster)
  return found === null ? null : { time: found.first_time, label: labelAffected(found, loaded) }
}

/** Looks for saved times later than the clock among the people already loaded. */
function findAhead(mission: ClockMission, nowMs: number, roster: ClockRoster | null) {
  const loaded = roster?.activeMissionId === mission.id ? roster : null
  const found = findTimesAheadOfClock({
    now: new Date(nowMs).toISOString(), missionStart: mission.start_time,
    participants: loaded?.participants ?? [], membershipEvents: loaded?.membershipEvents ?? [],
  })
  return { found, loaded }
}

/** Names the person or team first affected. */
function labelAffected(found: NonNullable<ReturnType<typeof findTimesAheadOfClock>>, loaded: ClockRoster | null): string | null {
  return found.traccar_device_id !== null ? `device ${found.traccar_device_id}`
    : loaded?.participants.find((row) => row.id === found.participant_id)?.team_name ?? null
}

function describeProblem(affected: 'start' | 'people', startTime: string, label: string | null): ProblemSubject {
  return { startTime, ...(affected === 'people' ? { people: { label } } : {}) }
}

/** Finds a problem the mission store has not saved, keeping one already shown until it is corrected. */
function findUnsavedProblem(
  known: MissionClockProblem | null,
  mission: ClockMission,
  nowMs: number,
  roster: ClockRoster | null,
): ProblemSubject | null {
  const { found, loaded } = findAhead(mission, nowMs, roster)
  if (known !== null && found?.affected !== 'start') {
    return { startTime: known.startTime, ...(known.people === undefined ? {} : { people: known.people }) }
  }
  if (found === null) return null
  return describeProblem(found.affected, found.first_time, labelAffected(found, loaded))
}

type MissionClockState = {
  readonly problem: MissionClockProblem | null
  readonly check: (mission: ClockMission | null, nowMs: number) => void
  /** Marks a saved correction whose missing positions are not being fetched yet. */
  readonly requireRestart: (mission: ClockMission) => void
  /** Lets the next history request settle that mark: the corrected people are loaded. */
  readonly allowRestart: (missionId: string) => void
  /** Clears that mark when a history request is sent with the corrected people. */
  readonly confirmRestart: (missionId: string) => void
}

/** Record of the clock problem outside any panel, so leaving a panel cannot clear it. */
export const useMissionClockStore = create<MissionClockState>((set, get) => ({
  problem: null,
  check: (mission, nowMs) => {
    const problem = assessMissionClock(get().problem, mission, nowMs, useParticipantStore.getState())
    if (problem !== get().problem) set({ problem })
  },
  requireRestart: (mission) => set({ problem: { state: 'restart', missionId: mission.id, startTime: mission.start_time } }),
  allowRestart: (missionId) => {
    const { problem } = get()
    if (problem?.missionId === missionId && problem.state === 'restart') set({ problem: { ...problem, peopleReloaded: true } })
  },
  confirmRestart: (missionId) => {
    const { problem } = get()
    if (problem?.missionId === missionId && problem.peopleReloaded === true) set({ problem: null })
  },
}))

let checkedMission: ClockMission | null = null
/** The latest clock reading seen, so a clock turned back in small steps still counts as moved. */
let latestSeenMs = Number.NEGATIVE_INFINITY
let saveFailed = false
let nextAttemptMs = Number.NEGATIVE_INFINITY

/**
 * Asks the mission store to save a clock problem whenever one could be new: a
 * mission was opened or changed, the clock went back, or a saved time is ahead
 * of it and still not on record. The store decides, because it alone knows every
 * saved time.
 */
export function recordMissionClock(mission: ClockMission | null, nowMs: number): void {
  if (mission === null) {
    checkedMission = null
    latestSeenMs = Number.NEGATIVE_INFINITY
    saveFailed = false
    return
  }
  const controller = useMissionStore.getState().controller
  // Nothing is marked as checked until it can be, so the next second tries again.
  if (controller === null) return
  const movedBack = nowMs < latestSeenMs - CLOCK_TOLERANCE_MS
  const { problem } = useMissionClockStore.getState()
  const unsaved = saveFailed || (problem?.missionId === mission.id && problem.state === 'behind')
  const due = mission !== checkedMission || movedBack || (unsaved && nowMs >= nextAttemptMs)
  checkedMission = mission
  latestSeenMs = movedBack ? nowMs : Math.max(latestSeenMs, nowMs)
  if (!due || mission.clock_moved_back !== undefined) return
  nextAttemptMs = nowMs + RECORD_RETRY_MS
  controller.recordClockMovedBack().then(() => { saveFailed = false }, (error: unknown) => {
    saveFailed = true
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
