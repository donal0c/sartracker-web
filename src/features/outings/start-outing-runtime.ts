import type {
  CreateOutingInput,
  EditOutingBoundariesInput,
  EndOutingInput,
  Outing,
  OutingFixSummary,
  RenameOutingInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { OutingRuntimeState } from './outing-store'

type OutingStoreBoundary = {
  readonly createOuting: (input: CreateOutingInput) => Promise<Outing>
  readonly endOuting: (input: EndOutingInput) => Promise<Outing>
  readonly renameOuting: (input: RenameOutingInput) => Promise<Outing>
  readonly editOutingBoundaries: (input: EditOutingBoundariesInput) => Promise<Outing>
  readonly listOutings: (missionId: string) => Promise<readonly Outing[]>
  readonly readOutingFixSummary: (
    input: { readonly missionId: string },
    requestId?: string,
  ) => Promise<OutingFixSummary>
  readonly cancelOutingFixSummary: (requestId: string) => Promise<boolean>
}

type StartOutingRuntimeDependencies = {
  readonly outingStore: OutingStoreBoundary
  readonly applyRuntime: (runtime: OutingRuntimeState) => void
}

export type OutingCorrection = Pick<EditOutingBoundariesInput, 'started_at' | 'ended_at' | 'label'>

export type OutingRuntimeController = {
  readonly refreshMission: (missionId: string | null) => Promise<void>
  readonly startOuting: (input?: { readonly label?: string; readonly started_at?: string }) => Promise<Outing | null>
  readonly endOuting: (outingId: string, endedAt?: string) => Promise<Outing | null>
  readonly renameOuting: (outingId: string, label: string) => Promise<Outing | null>
  readonly editOutingBoundaries: (
    outingId: string,
    boundaries: OutingCorrection,
  ) => Promise<Outing | null>
  readonly clearError: () => void
}

/**
 * Owns outing hydration and write orchestration. Fix summaries remain on the
 * cancellable worker-backed mission-store path and stale results are ignored.
 */
export async function startOutingRuntime(
  dependencies: StartOutingRuntimeDependencies,
): Promise<OutingRuntimeController> {
  let activeMissionId: string | null = null
  let outings: readonly Outing[] = []
  let trailOutings: readonly Outing[] | null = null
  let fixSummary: OutingFixSummary | null = null
  let loading = false
  let savingGeneration: number | null = null
  let error: string | null = null
  let requestedMissionId: string | null = null
  let missionGeneration = 0
  let hydratedGeneration: number | null = null
  let refreshToken = 0
  let summarySequence = 0
  let activeSummaryRequestId: string | null = null

  publishRuntime()

  const controller: OutingRuntimeController = {
    refreshMission: async (missionId) => {
      const token = ++refreshToken
      trailOutings = null
      const missionChanged = missionId !== requestedMissionId
      if (missionChanged) {
        requestedMissionId = missionId
        missionGeneration += 1
        activeMissionId = missionId
        outings = []
        fixSummary = null
        hydratedGeneration = null
        loading = missionId !== null
        error = null
        publishRuntime()
      }
      const generation = missionGeneration
      const previousRequestId = activeSummaryRequestId
      activeSummaryRequestId = null
      if (previousRequestId !== null) {
        if (!missionChanged) publishRuntime()
        await dependencies.outingStore.cancelOutingFixSummary(previousRequestId).catch(() => false)
      }
      if (
        token !== refreshToken ||
        generation !== missionGeneration ||
        missionId !== requestedMissionId
      ) {
        return
      }

      activeMissionId = missionId
      error = null
      if (missionId === null) {
        outings = []
        fixSummary = null
        loading = false
        publishRuntime()
        return
      }

      loading = true
      fixSummary = null
      hydratedGeneration = null
      publishRuntime()
      const requestId = `outing-summary-${++summarySequence}`
      activeSummaryRequestId = requestId
      try {
        // Start both reads in parallel. Capture count errors immediately
        // so a slower list can still publish its verified boundaries.
        const summary = readSummary(missionId, requestId)
        const nextOutings = await dependencies.outingStore.listOutings(missionId)
        if (token !== refreshToken || missionId !== activeMissionId) return
        trailOutings = nextOutings
        publishRuntime()
        const result = await summary
        if (token !== refreshToken || missionId !== activeMissionId) {
          return
        }
        if ('error' in result) throw result.error
        outings = nextOutings
        fixSummary = result.value
        hydratedGeneration = generation
      } catch (runtimeError) {
        if (token !== refreshToken || missionId !== activeMissionId) {
          return
        }
        outings = []
        fixSummary = null
        error = toErrorMessage(runtimeError)
      } finally {
        if (activeSummaryRequestId === requestId) {
          activeSummaryRequestId = null
        }
        if (token === refreshToken && missionId === activeMissionId) {
          loading = false
          publishRuntime()
        }
      }
    },
    startOuting: async (input = {}) => mutate(async (missionId) =>
      dependencies.outingStore.createOuting({
        mission_id: missionId,
        label: input.label?.trim() || nextDefaultLabel(outings),
        ...(input.started_at === undefined ? {} : { started_at: input.started_at }),
      })),
    endOuting: async (outingId, endedAt) => mutate(async (missionId) =>
      dependencies.outingStore.endOuting({
        mission_id: missionId,
        outing_id: outingId,
        ...(endedAt === undefined ? {} : { ended_at: endedAt }),
      })),
    renameOuting: async (outingId, label) => mutate(async (missionId) =>
      dependencies.outingStore.renameOuting({
        mission_id: missionId,
        outing_id: outingId,
        label,
      }), 'editor'),
    editOutingBoundaries: async (outingId, boundaries) => mutate(async (missionId) =>
      dependencies.outingStore.editOutingBoundaries({
        mission_id: missionId,
        outing_id: outingId,
        ...boundaries,
      }), 'editor'),
    clearError: () => {
      error = null
      publishRuntime()
    },
  }

  return controller

  /** Counts still gate the editing UI, independently of map readiness. */
  async function readSummary(missionId: string, requestId: string) {
    try {
      return { value: await dependencies.outingStore.readOutingFixSummary({ missionId }, requestId) }
    } catch (error) {
      return { error }
    }
  }

  /** The editor reports rejected corrections inline so the coordinator can retry the same draft. */
  async function mutate(
    operation: (missionId: string) => Promise<Outing>,
    reportTo: 'section' | 'editor' = 'section',
  ): Promise<Outing | null> {
    const missionId = activeMissionId
    const generation = missionGeneration
    if (
      missionId === null ||
      missionId !== requestedMissionId ||
      hydratedGeneration !== generation ||
      loading ||
      savingGeneration === generation
    ) {
      return null
    }
    savingGeneration = generation
    error = null
    publishRuntime()
    try {
      const result = await operation(missionId)
      if (
        activeMissionId !== missionId ||
        requestedMissionId !== missionId ||
        missionGeneration !== generation
      ) {
        return null
      }
      await controller.refreshMission(missionId)
      if (
        activeMissionId !== missionId ||
        requestedMissionId !== missionId ||
        missionGeneration !== generation
      ) {
        return null
      }
      return result
    } catch (runtimeError) {
      if (
        activeMissionId === missionId &&
        requestedMissionId === missionId &&
        missionGeneration === generation
      ) {
        if (reportTo === 'editor') throw runtimeError
        error = toErrorMessage(runtimeError)
      }
      return null
    } finally {
      if (savingGeneration === generation) {
        savingGeneration = null
      }
      publishRuntime()
    }
  }

  function publishRuntime(): void {
    dependencies.applyRuntime({
      activeMissionId,
      outings,
      fixSummary,
      loading,
      trailOutings,
      saving: savingGeneration === missionGeneration,
      error,
    })
  }
}

/** Narrows the optional MissionStore outing surface after boot validation. */
export function hasOutingStoreBoundary(
  store: Partial<OutingStoreBoundary>,
): store is OutingStoreBoundary {
  return (
    store.createOuting !== undefined &&
    store.endOuting !== undefined &&
    store.renameOuting !== undefined &&
    store.editOutingBoundaries !== undefined &&
    store.listOutings !== undefined &&
    store.readOutingFixSummary !== undefined &&
    store.cancelOutingFixSummary !== undefined
  )
}

function nextDefaultLabel(outings: readonly Outing[]): string {
  return `Outing ${outings.length + 1}`
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
