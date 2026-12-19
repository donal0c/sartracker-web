import type { Outing } from '../../infrastructure/mission-store/tauri-mission-store'
import { useMissionStore } from '../mission/mission-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { useOutingStore } from './outing-store'
import type { OutingCorrection } from './start-outing-runtime'

export type OutingControlsViewModel = {
  readonly enabled: boolean
  readonly missionId: string | null
  readonly outings: readonly Outing[]
  readonly activeOuting: Outing | null
  readonly loading: boolean
  readonly saving: boolean
  readonly error: string | null
  readonly summaryError: string | null
  readonly mutationError: string | null
  readonly retry: () => Promise<void>
  readonly acknowledge: () => void
  readonly canMutate: boolean
  readonly nextDefaultLabel: string
  readonly noActiveOutingNotice: string | null
  readonly unassignedFixCount: number | null
  readonly fixCountFor: (outingId: string) => number | null
  readonly startOuting: (label?: string, startedAt?: string) => Promise<boolean>
  readonly endOuting: (outingId: string, endedAt?: string) => Promise<boolean>
  readonly renameOuting: (outingId: string, label: string) => Promise<boolean>
  readonly editBoundaries: (outingId: string, changes: OutingCorrection) => Promise<boolean>
}

/** Adapts outing runtime state into explicit coordinator-owned UI actions. */
export function useOutingControlsViewModel(): OutingControlsViewModel {
  const mission = useMissionStore(state => state.currentMission ?? state.governanceMission)
  const {
    activeMissionId: runtimeMissionId, outings, fixSummary, loading, saving,
    error, summaryError, mutationError, controller,
  } = useOutingStore()
  const enabled = isMissionModelEnabled()
  const missionId = mission?.id ?? null
  const runtimeMatchesMission = missionId !== null && runtimeMissionId === missionId
  const scopedOutings = runtimeMatchesMission ? outings : []
  const scopedFixSummary = runtimeMatchesMission ? fixSummary : null
  const effectiveLoading = loading || (missionId !== null && !runtimeMatchesMission)
  const scopedError = runtimeMatchesMission ? error : null
  const activeOuting = scopedOutings.find((outing) => outing.ended_at === null) ?? null
  const canMutate =
    enabled &&
    controller !== null &&
    mission !== null &&
    runtimeMatchesMission &&
    mission.status !== 'finalized' &&
    !loading &&
    error === null

  /** Ignore callbacks retained across a mission switch or runtime restart. */
  function stillCurrent(): boolean {
    const state = useMissionStore.getState()
    const runtime = useOutingStore.getState()
    return runtime.controller === controller && runtime.activeMissionId === missionId &&
      (state.currentMission ?? state.governanceMission)?.id === missionId
  }

  return {
    enabled,
    missionId,
    outings: scopedOutings,
    activeOuting,
    loading: effectiveLoading,
    saving: runtimeMatchesMission ? saving : false,
    error: scopedError,
    summaryError: runtimeMatchesMission ? summaryError : null,
    mutationError: runtimeMatchesMission ? mutationError : null,
    acknowledge: () => {
      if (runtimeMatchesMission && stillCurrent()) controller?.acknowledge(missionId)
    },
    retry: async () => {
      if (enabled && runtimeMatchesMission && stillCurrent()) await controller?.retry(missionId)
    },
    canMutate,
    nextDefaultLabel: `Outing ${scopedOutings.length + 1}`,
    noActiveOutingNotice:
      enabled &&
      mission !== null &&
      runtimeMatchesMission &&
      !loading &&
      error === null &&
      activeOuting === null
        ? 'No active outing — new fixes will be recorded as Unassigned.'
        : null,
    unassignedFixCount: scopedFixSummary?.unassigned_accepted_fix_count ?? null,
    fixCountFor: (outingId) =>
      scopedFixSummary?.outings.find((row) => row.outing_id === outingId)?.accepted_fix_count ?? null,
    startOuting: async (label, startedAt) => {
      if (!canMutate || !stillCurrent()) return false
      return (await controller.startOuting({
        ...(label === undefined ? {} : { label }),
        ...(startedAt === undefined ? {} : { started_at: startedAt }),
      })) !== null
    },
    endOuting: async (outingId, endedAt) => {
      if (!canMutate || !stillCurrent()) return false
      if (endedAt === undefined) {
        return (await controller.endOuting(outingId)) !== null
      }
      return (await controller.endOuting(outingId, endedAt)) !== null
    },
    renameOuting: async (outingId, label) => {
      if (!canMutate || !stillCurrent()) return false
      return (await controller.renameOuting(outingId, label)) !== null
    },
    editBoundaries: async (outingId, changes) => {
      if (!canMutate || !stillCurrent()) return false
      return (await controller.editOutingBoundaries(outingId, changes)) !== null
    },
  }
}
