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
  readonly retry: (missionId: string) => Promise<void>
  readonly acknowledge: (missionId: string) => void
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
  let summaryError: string | null = null
  let mutationError: string | null = null
  let missionGeneration = 0
  let refreshToken = 0
  let summarySequence = 0
  let activeSummaryRequestId: string | null = null

  publishRuntime()

  const controller: OutingRuntimeController = {
    refreshMission: async (missionId) => {
      const token = ++refreshToken
      if (missionId !== activeMissionId) {
        missionGeneration += 1
        activeMissionId = missionId
        outings = []
        mutationError = null
      }
      const previousRequestId = activeSummaryRequestId
      activeSummaryRequestId = null
      trailOutings = null
      fixSummary = null
      summaryError = null
      error = null
      loading = missionId !== null
      publishRuntime()
      // Invalidate first. Neither the old worker nor its cancellation gates the list.
      if (previousRequestId !== null) {
        void dependencies.outingStore.cancelOutingFixSummary(previousRequestId)
          .catch(console.warn)
      }
      if (missionId === null) return

      try {
        const nextOutings = await dependencies.outingStore.listOutings(missionId)
        if (token !== refreshToken) return
        trailOutings = nextOutings
        outings = nextOutings
      } catch (reason) {
        if (token !== refreshToken) return
        outings = []
        error = toErrorMessage(reason)
        console.error('Outing list', reason)
      }
      loading = false
      publishRuntime()
      if (token === refreshToken && error === null) void readSummary(missionId)
    },
    acknowledge: (missionId) => {
      if (missionId !== activeMissionId || trailOutings === null || savingGeneration === missionGeneration) return
      mutationError = null
      publishRuntime()
    },
    retry: async (missionId) => {
      if (missionId !== activeMissionId || loading || savingGeneration === missionGeneration) return
      if (error !== null) await controller.refreshMission(missionId)
      else if (summaryError !== null) await readSummary(missionId)
    },
    startOuting: async (input = {}) => mutate(async (missionId) =>
      dependencies.outingStore.createOuting({
        mission_id: missionId,
        label: input.label?.trim() || nextDefaultLabel(outings),
        ...(input.started_at === undefined ? {} : { started_at: input.started_at }),
      })),
    // "Now" is when it was asked for. A closed search may wait minutes for approval.
    endOuting: async (outingId, endedAt = new Date().toISOString()) => mutate(async (missionId) =>
      dependencies.outingStore.endOuting({ mission_id: missionId, outing_id: outingId, ended_at: endedAt })),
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
  }

  return controller

  /** Only the latest count can update the verified list's statistics. */
  async function readSummary(missionId: string): Promise<void> {
    const requestId = `outing-summary-${++summarySequence}`
    activeSummaryRequestId = requestId
    if (summaryError !== null) {
      summaryError = null
      publishRuntime()
    }
    try {
      const result = await dependencies.outingStore.readOutingFixSummary({ missionId }, requestId)
      if (activeSummaryRequestId !== requestId) return
      fixSummary = result
    } catch (reason) {
      if (activeSummaryRequestId !== requestId) return
      summaryError = toErrorMessage(reason)
      console.warn('Outing counts', reason)
    }
    activeSummaryRequestId = null
    publishRuntime()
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
      trailOutings === null ||
      loading ||
      savingGeneration === generation
    ) {
      return null
    }
    savingGeneration = generation
    mutationError = null
    publishRuntime()
    try {
      const result = await operation(missionId)
      if (missionGeneration !== generation) return null
      await controller.refreshMission(missionId)
      return missionGeneration === generation ? result : null
    } catch (runtimeError) {
      if (missionGeneration === generation) {
        if (reportTo === 'editor') throw new Error(toErrorMessage(runtimeError), { cause: runtimeError })
        mutationError = toErrorMessage(runtimeError)
        console.error('Outing change', runtimeError)
        // A reply may be lost after commit. Re-read before allowing another
        // Start or End, without replaying the write or assuming it failed.
        await controller.refreshMission(missionId)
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
      summaryError,
      mutationError,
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

/** Keep the store's reason without Electron's internal channel name. */
function toErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '')
}
