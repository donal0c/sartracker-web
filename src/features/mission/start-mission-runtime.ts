import type {
  CreateMissionInput,
  InitialMissionParticipants,
  Mission,
  MissionStore,
  StartedMission,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { AutosaveSyncReason } from '../persistence/autosave-status-store'
import type { MissionRuntimeState } from './mission-store'
import { isMissionNameWithinBound, MAX_MISSION_NAME_BYTES } from '../../lib/mission-name'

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
  readonly name: string
  readonly startTime?: string
  /** The Start selection captured at the click; added with the mission or not at all [DON-402]. */
  readonly initialParticipants?: InitialMissionParticipants
}

const MAX_START_OFFSET_HOURS = 48
const MAX_START_OFFSET_MILLISECONDS = MAX_START_OFFSET_HOURS * 60 * 60 * 1000

export type MissionRuntimeController = {
  /** Resolves once the mission is the current one; `start_warning` reports a follow-up step that failed. */
  readonly startMission: (input: StartMissionInput) => Promise<StartedMission>
  readonly hasMissionNameConflict: (name: string) => Promise<boolean>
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

      const created = await dependencies.missionStore.createMission({
        ...buildCreateMissionInput(input, dependencies.now?.()),
        ...(input.initialParticipants === undefined ? {} : { initial_participants: input.initialParticipants }),
      })
      // The warning is about the Start, not part of the saved mission.
      const { start_warning: startWarning, ...mission } = created
      currentMission = mission
      currentRecoverableMission = null
      publishRuntime()
      await requestAutosaveSync('mission-start')
      return startWarning === undefined ? mission : { ...mission, start_warning: startWarning }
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
