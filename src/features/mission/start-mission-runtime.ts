import type { LostHistorySignOff } from '../admin-sign-off/admin-access-types'
import type {
  CreateMissionInput,
  Mission,
  MissionStore,
  StartSearchDay,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { AutosaveSyncReason } from '../persistence/autosave-status-store'
import type { MissionRuntimeState } from './mission-store'
import { hasTrackingServerMismatch, SERVER_MISMATCH_MESSAGE, useSettingsApplyStore } from '../settings/settings-apply-store'
import { TRACKING_STOPPED_MISSION_MESSAGE } from '../tracking/stopped-tracking'
import { isTrackingStopped } from '../tracking/tracking-store'
import { isMissionNameWithinBound, MAX_MISSION_NAME_BYTES } from '../../lib/mission-name'
import { useOutingStore } from '../outings/outing-store'
import { useCoverageFilterStore } from '../tracking/coverage-filter-store'

type StartMissionRuntimeDependencies = {
  readonly missionStore: Pick<
    MissionStore,
    | 'createMission'
    | 'listMissions'
    | 'getRecoverableMission'
    | 'pauseMission'
    | 'resumeMission'
    | 'holdMissionForRecovery'
    | 'resumeRecoveredMission'
    | 'finishMission'
  >
  readonly applyRuntime: (runtime: MissionRuntimeState) => void
  readonly runMissionFinish?: <Result>(
    missionId: string,
    finish: () => Promise<Result>,
  ) => Promise<Result>
  readonly requestAutosaveSync?: (reason: AutosaveSyncReason) => Promise<void>
  readonly now?: () => Date
}

type StartMissionInput = {
  readonly firstDay?: string
  readonly name: string
  readonly startTime?: string
}

const MAX_START_OFFSET_HOURS = 48
const MAX_START_OFFSET_MILLISECONDS = MAX_START_OFFSET_HOURS * 60 * 60 * 1000

export type MissionRuntimeController = {
  readonly startMission: (input: StartMissionInput) => Promise<Mission>
  readonly hasMissionNameConflict: (name: string) => Promise<boolean>
  readonly pauseMission: () => Promise<Mission | null>
  readonly resumeMission: (day?: StartSearchDay) => Promise<Mission | null>
  /** `signOff` carries one admin's signed words when some history is gone for good [DON-220]. */
  readonly finishMission: (signOff?: LostHistorySignOff) => Promise<Mission | null>
  readonly resumeRecoverableMission: () => Promise<Mission | null>
  readonly startFresh: () => Promise<Mission | null>
}

/**
 * Starts the mission runtime, including crash recovery detection.
 */
export async function startMissionRuntime(
  dependencies: StartMissionRuntimeDependencies,
): Promise<MissionRuntimeController> {
  const recoverableMission = await dependencies.missionStore.getRecoverableMission()
  let currentMission: Mission | null = null
  // A mission still running at startup is held (paused with a recovery reason)
  // until the operator decides; an operator's own pause is left untouched.
  let currentRecoverableMission: Mission | null =
    recoverableMission?.status === 'active'
      ? await dependencies.missionStore.holdMissionForRecovery(recoverableMission.id)
      : recoverableMission

  publishRuntime()

  return {
    startMission: async (input) => {
      assertTrackingRunning()
      assertMissionName(input.name)
      if (currentMission !== null || currentRecoverableMission !== null) {
        throw new Error('Resolve the current mission before starting a new one.')
      }

      if (hasTrackingServerMismatch(useSettingsApplyStore.getState())) throw new Error(SERVER_MISMATCH_MESSAGE)
      const mission = await dependencies.missionStore.createMission({
        ...buildCreateMissionInput(input, dependencies.now?.()),
        ...(input.firstDay === undefined ? {} : { first_day: input.firstDay }),
      })
      currentMission = mission
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-start')
      return mission
    },
    hasMissionNameConflict: async (name) => {
      const normalizedName = name.trim().toLowerCase()
      if (normalizedName === '') {
        return false
      }

      const missions = await dependencies.missionStore.listMissions()
      return missions.some((mission) => mission.name.trim().toLowerCase() === normalizedName)
    },
    pauseMission: async () => {
      if (currentMission === null) {
        return null
      }

      const mission = await dependencies.missionStore.pauseMission(currentMission.id)
      currentMission = mission
      publishRuntime()
      await requestAutosaveSync('mission-pause')
      return mission
    },
    resumeMission: async (day) => {
      assertTrackingRunning()
      if (currentMission === null) {
        return null
      }

      const paused = currentMission
      const before = day && useOutingStore.getState()
      if (day && day.pauseEventId !== paused.pause_event_id) throw new Error('The pause changed. Check Mission.')
      const mission = day === undefined ? await dependencies.missionStore.resumeMission(paused.id)
        : await dependencies.missionStore.resumeMission(paused.id, day)
      if (currentMission !== paused) throw new Error('The mission changed while resuming. Check Mission.')
      if (day !== undefined) {
        const outings = useOutingStore.getState()
        if (outings.activeMissionId === mission.id && before?.activeMissionId === mission.id && before.controller === outings.controller) {
          // Invalidate old boundaries synchronously, before any new fixes can be drawn.
          const earlier = before.outings.map(o => ({ id: o.id, devices: null }))
          void outings.controller?.refreshMission(mission.id)
          useCoverageFilterStore.getState().setDayOmissions(mission.id, earlier)
        }
      }
      currentMission = mission
      publishRuntime()
      await requestAutosaveSync('mission-resume')
      return mission
    },
    finishMission: async (signOff) => {
      if (currentMission === null) {
        return null
      }

      const mission = await finishPersistedMission(currentMission.id, signOff)
      currentMission = null
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-finish')
      return mission
    },
    resumeRecoverableMission: async () => {
      assertTrackingRunning()
      if (currentRecoverableMission === null) {
        return null
      }

      // Lifts only a recovery hold: a mission paused by the operator before the
      // crash comes back paused (DON-283).
      const mission = await dependencies.missionStore.resumeRecoveredMission(currentRecoverableMission.id)
      currentMission = mission
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-recover-resume')
      return mission
    },
    startFresh: async () => {
      assertTrackingRunning()
      if (currentRecoverableMission === null) {
        currentMission = null
        currentRecoverableMission = null
        publishRuntime()
        return null
      }

      const mission = await finishPersistedMission(currentRecoverableMission.id)
      currentMission = null
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-start-fresh')
      return mission
    },
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(toRuntimeState(currentMission, currentRecoverableMission))
  }

  async function requestAutosaveSync(reason: AutosaveSyncReason): Promise<void> {
    try {
      await dependencies.requestAutosaveSync?.(reason)
    } catch (error) {
      console.warn('Mission lifecycle autosave request failed.', error)
    }
  }

  /** Runs the persisted finish transition under any feature-owned lifecycle fence. */
  async function finishPersistedMission(missionId: string, signOff?: LostHistorySignOff): Promise<Mission> {
    const finish = () => signOff === undefined
      ? dependencies.missionStore.finishMission(missionId)
      : dependencies.missionStore.finishMission(missionId, signOff)
    return dependencies.runMissionFinish === undefined
      ? finish()
      : dependencies.runMissionFinish(missionId, finish)
  }
}

function buildCreateMissionInput(input: StartMissionInput, now?: Date): CreateMissionInput {
  const startTime = input.startTime
  if (startTime === undefined) {
    return { name: input.name }
  }

  const normalizedStartTime = new Date(startTime)
  if (Number.isNaN(normalizedStartTime.getTime())) {
    throw new Error('Mission start time must be a valid UTC timestamp.')
  }

  if (now !== undefined && normalizedStartTime.getTime() > now.getTime()) {
    throw new Error('Mission start time cannot be in the future.')
  }

  if (now !== undefined && now.getTime() - normalizedStartTime.getTime() > MAX_START_OFFSET_MILLISECONDS) {
    throw new Error(
      `Mission start time cannot be more than ${MAX_START_OFFSET_HOURS} hours in the past.`,
    )
  }

  return {
    name: input.name,
    start_time: normalizedStartTime.toISOString(),
  }
}

function toRuntimeState(
  currentMission: Mission | null,
  recoverableMission: Mission | null,
): MissionRuntimeState {
  if (recoverableMission !== null) {
    return {
      phase: 'recovery',
      currentMission: null,
      recoverableMission,
    }
  }

  if (currentMission === null) {
    return {
      phase: 'idle',
      currentMission: null,
      recoverableMission: null,
    }
  }

  return {
    phase: currentMission.status === 'paused' ? 'paused' : 'active',
    currentMission,
    recoverableMission: null,
  }
}

/**
 * Refuses to start or resume a search in a window whose tracking has stopped
 * for good: its clock would run with nobody being tracked [audit B1].
 */
function assertTrackingRunning(): void {
  if (isTrackingStopped()) throw new Error(TRACKING_STOPPED_MISSION_MESSAGE)
}

function assertMissionName(name: string): void {
  if (!isMissionNameWithinBound(name)) {
    throw new Error(
      `Mission name is required and must fit within ${MAX_MISSION_NAME_BYTES} UTF-8 bytes.`,
    )
  }
}
