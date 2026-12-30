import type {
  CreateMissionInput,
  Mission,
  MissionStore,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { AutosaveSyncReason } from '../persistence/autosave-status-store'
import type { MissionRuntimeState } from './mission-store'
import { hasTrackingServerMismatch, SERVER_MISMATCH_MESSAGE, useSettingsApplyStore } from '../settings/settings-apply-store'
import { isMissionNameWithinBound, MAX_MISSION_NAME_BYTES } from '../../lib/mission-name'

type StartMissionRuntimeDependencies = {
  readonly missionStore: Pick<
    MissionStore,
    | 'createMission'
    | 'correctMissionStartTime'
    | 'recordMissionClockMovedBack'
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
  readonly name: string
  readonly startTime?: string
}

const MAX_START_OFFSET_HOURS = 48
const MAX_START_OFFSET_MILLISECONDS = MAX_START_OFFSET_HOURS * 60 * 60 * 1000

export type MissionRuntimeController = {
  readonly startMission: (input: StartMissionInput) => Promise<Mission>
  readonly hasMissionNameConflict: (name: string) => Promise<boolean>
  /** Audited repair of a start recorded while the laptop clock was ahead (audit B4). */
  readonly correctMissionStart: (input: { readonly startTime: string; readonly correctedBy: string; readonly earlierTimesWrong?: boolean }) => Promise<Mission>
  /** Saves that the laptop clock is behind saved times, so the warning survives a restart (audit B4). */
  readonly recordClockMovedBack: () => Promise<void>
  readonly pauseMission: () => Promise<Mission | null>
  readonly resumeMission: () => Promise<Mission | null>
  readonly finishMission: () => Promise<Mission | null>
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
  let clockCorrections = 0
  // A mission still running at startup is held (paused with a recovery reason)
  // until the operator decides; an operator's own pause is left untouched.
  let currentRecoverableMission: Mission | null =
    recoverableMission?.status === 'active'
      ? await dependencies.missionStore.holdMissionForRecovery(recoverableMission.id)
      : recoverableMission

  publishRuntime()

  return {
    startMission: async (input) => {
      assertMissionName(input.name)
      if (currentMission !== null || currentRecoverableMission !== null) {
        throw new Error('Resolve the current mission before starting a new one.')
      }

      if (hasTrackingServerMismatch(useSettingsApplyStore.getState())) throw new Error(SERVER_MISMATCH_MESSAGE)
      const mission = await dependencies.missionStore.createMission(
        buildCreateMissionInput(input, dependencies.now?.()),
      )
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
    correctMissionStart: async ({ startTime, correctedBy, earlierTimesWrong }) => {
      if (currentMission === null) throw new Error('Start or resume a mission before correcting its start time.')
      if (dependencies.missionStore.correctMissionStartTime === undefined) {
        throw new Error('Correcting the start time is not available in this version of SAR Tracker.')
      }
      const mission = await dependencies.missionStore.correctMissionStartTime({
        mission_id: currentMission.id, start_time: startTime, corrected_by: correctedBy,
        ...(earlierTimesWrong === true ? { earlier_times_wrong: true } : {}),
      })
      clockCorrections += 1
      currentMission = mission
      publishRuntime()
      await requestAutosaveSync('mission-start-correction')
      return mission
    },
    recordClockMovedBack: async () => {
      if (currentMission === null || dependencies.missionStore.recordMissionClockMovedBack === undefined) return
      const { id } = currentMission
      const corrections = clockCorrections
      const { clock_moved_back } = await dependencies.missionStore.recordMissionClockMovedBack(id)
      // Take only the clock problem from this answer: a pause may have finished
      // meanwhile, and a correction or another mission makes the answer old.
      if (clock_moved_back === undefined || currentMission === null || currentMission.id !== id ||
        corrections !== clockCorrections || currentMission.clock_moved_back !== undefined) return
      currentMission = { ...currentMission, clock_moved_back }
      publishRuntime()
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
    resumeMission: async () => {
      if (currentMission === null) {
        return null
      }

      const mission = await dependencies.missionStore.resumeMission(currentMission.id)
      currentMission = mission
      publishRuntime()
      await requestAutosaveSync('mission-resume')
      return mission
    },
    finishMission: async () => {
      if (currentMission === null) {
        return null
      }

      const mission = await finishPersistedMission(currentMission.id)
      currentMission = null
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-finish')
      return mission
    },
    resumeRecoverableMission: async () => {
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
  async function finishPersistedMission(missionId: string): Promise<Mission> {
    const finish = () => dependencies.missionStore.finishMission(missionId)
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

function assertMissionName(name: string): void {
  if (!isMissionNameWithinBound(name)) {
    throw new Error(
      `Mission name is required and must fit within ${MAX_MISSION_NAME_BYTES} UTF-8 bytes.`,
    )
  }
}
