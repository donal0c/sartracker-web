import type { IngestEvidenceLossReason } from '../../domain/tracking-ingest-evidence'

export type MissionEvidenceObservation = {
  readonly missionId: string | null
  readonly complete: () => void
}

type DeferredMissionEvidenceQueueDependencies<Payload> = {
  readonly capacity: number
  readonly isPaused?: (missionId: string) => boolean
  readonly beginObservation: (missionId: string) => MissionEvidenceObservation
  readonly persist: (missionId: string, payload: Payload) => Promise<unknown>
  readonly onPersistenceFailure?: (missionId: string, error: unknown) => void
  readonly onEvidenceLoss?: (missionId: string, reason: IngestEvidenceLossReason) => void
  readonly markEvidenceLoss: (
    missionId: string,
    reason: IngestEvidenceLossReason,
  ) => Promise<void>
  readonly payloadKey?: (payload: Payload) => string
}

type DeferredMissionEvidenceEntry<Payload> = {
  readonly missionId: string
  readonly payload: Payload
  readonly payloadKey: string | null
}

type MissionSettlementState = {
  readonly missionId: string
  readonly guardian: MissionEvidenceObservation
  readonly waiters: Set<() => void>
  flushRequested: boolean
  lossReason: IngestEvidenceLossReason | null
  lossMarkerDurable: boolean
  lossMarkerError: unknown
  lossMarkerInFlight: Promise<void> | null
}

export type DeferredMissionEvidenceQueue<Payload> = {
  readonly enqueue: (missionId: string, payload: Payload) => boolean
  readonly enqueueOwned: (
    missionId: string,
    payload: Payload,
    observation: MissionEvidenceObservation,
  ) => boolean
  readonly requestFlushMission: (missionId: string) => void
  readonly waitForCapacity: (signal?: AbortSignal) => Promise<void>
  readonly reserveCapacity: (signal?: AbortSignal) => Promise<() => void>
  readonly flushMission: (missionId: string) => Promise<void>
  readonly drainAccepted: (canPersistMission: (missionId: string) => boolean) => Promise<void>
  readonly settleMissionForFinish: (
    missionId: string,
    participantScopeReady: boolean,
  ) => Promise<void>
  readonly settleForStop: (
    canPersistMission: (missionId: string) => boolean,
  ) => Promise<void>
  readonly pendingCount: (missionId?: string) => number
}

/**
 * Owns accepted fixes behind one guardian observation per mission. Admission is
 * bounded and synchronous: each mission's distinct retained payloads persist
 * FIFO, while overflow is represented by one sticky durable evidence-loss marker.
 */
export function createDeferredMissionEvidenceQueue<Payload>(
  dependencies: DeferredMissionEvidenceQueueDependencies<Payload>,
): DeferredMissionEvidenceQueue<Payload> {
  if (!Number.isSafeInteger(dependencies.capacity) || dependencies.capacity < 1) {
    throw new Error('Deferred mission evidence capacity must be a positive integer.')
  }

  const statesByMission = new Map<string, MissionSettlementState>()
  const queuedEntries: DeferredMissionEvidenceEntry<Payload>[] = []
  const capacityWaiters = new Set<() => void>()
  let activeEntry: DeferredMissionEvidenceEntry<Payload> | null = null
  let pumpInFlight: Promise<void> | null = null
  let accepting = true
  let reservedCount = 0
  let stopBarrierComplete = false

  /** Wakes explicit Finish and stop drains after one ownership transition. */
  function notifyState(state: MissionSettlementState): void {
    for (const resolve of [...capacityWaiters]) resolve()
    const waiters = [...state.waiters]
    state.waiters.clear()
    for (const resolve of waiters) resolve()
  }

  /** Backpressures the producer without retaining another payload or cancelling accepted writes. */
  async function waitForCapacity(signal?: AbortSignal): Promise<void> {
    while (accepting && !signal?.aborted && retainedCount() + reservedCount >= dependencies.capacity) {
      await new Promise<void>((resolve) => {
        /** Releases this waiter on either capacity change or producer shutdown. */
        const wake = (): void => {
          capacityWaiters.delete(wake)
          signal?.removeEventListener('abort', wake)
          resolve()
        }
        capacityWaiters.add(wake)
        signal?.addEventListener('abort', wake, { once: true })
        if (signal?.aborted) wake()
      })
    }
  }

  /** Reserves one payload before transport observes it, including retiring polls. */
  async function reserveCapacity(signal?: AbortSignal): Promise<() => void> {
    // Recheck after awaiting: another waiter may have claimed the free slot.
    do {
      await waitForCapacity(signal)
      signal?.throwIfAborted()
      if (!accepting) throw new Error('Tracking evidence admission is closed.')
    } while (retainedCount() + reservedCount >= dependencies.capacity)
    reservedCount++
    let released = false
    return () => {
      if (released) return
      released = true
      reservedCount--
      for (const wake of [...capacityWaiters]) wake()
    }
  }

  /** Waits without adding a polling timer to the evidence boundary. */
  function waitForStateChange(state: MissionSettlementState): Promise<void> {
    return new Promise((resolve) => state.waiters.add(resolve))
  }

  /** Counts the active and queued payloads retained in renderer memory. */
  function retainedCount(missionId?: string): number {
    const activeCount = activeEntry !== null && (
      missionId === undefined || activeEntry.missionId === missionId
    ) ? 1 : 0
    return activeCount + queuedEntries.filter(
      (entry) => missionId === undefined || entry.missionId === missionId,
    ).length
  }

  /** Completes a guardian only after all represented obligations are durable. */
  function completeStateIfDurable(state: MissionSettlementState): void {
    if (statesByMission.get(state.missionId) !== state) return
    if (retainedCount(state.missionId) > 0) return
    if (state.lossReason !== null && !state.lossMarkerDurable) return
    statesByMission.delete(state.missionId)
    state.guardian.complete()
    notifyState(state)
  }

  /** Starts at most one loss-marker write while preserving the guardian on failure. */
  function startLossMarker(
    state: MissionSettlementState,
    retryFailedMarker: boolean,
  ): Promise<void> | null {
    if (state.lossReason === null || state.lossMarkerDurable) return null
    if (state.lossMarkerInFlight !== null) return state.lossMarkerInFlight
    if (state.lossMarkerError !== null && !retryFailedMarker) return null
    state.lossMarkerError = null
    const operation = Promise.resolve().then(() => dependencies.markEvidenceLoss(
      state.missionId,
      state.lossReason!,
    )).then(() => {
      state.lossMarkerDurable = true
    }, (error: unknown) => {
      state.lossMarkerError = error
    }).finally(() => {
      if (state.lossMarkerInFlight === operation) state.lossMarkerInFlight = null
      notifyState(state)
      completeStateIfDurable(state)
    })
    state.lossMarkerInFlight = operation
    return operation
  }

  /** Coalesces every discarded payload behind one mission-level loss marker. */
  function requireEvidenceLoss(
    state: MissionSettlementState,
    reason: IngestEvidenceLossReason,
  ): void {
    state.lossReason ??= reason
    void startLossMarker(state, false)
    dependencies.onEvidenceLoss?.(state.missionId, reason)
  }

  /** Returns whether one payload is already represented by this FIFO. */
  function hasEquivalentPayload(
    missionId: string,
    payloadKey: string | null,
  ): boolean {
    if (payloadKey === null) return false
    return (activeEntry?.missionId === missionId && activeEntry.payloadKey === payloadKey) ||
      queuedEntries.some((entry) =>
        entry.missionId === missionId && entry.payloadKey === payloadKey)
  }

  /** An earlier flush request must not outlive a change in participant readiness. */
  function canFlush(entry: DeferredMissionEvidenceEntry<Payload>): boolean {
    return statesByMission.get(entry.missionId)?.flushRequested === true &&
      (!accepting || !dependencies.isPaused?.(entry.missionId))
  }

  /** Selects the next entry whose mission has explicitly requested persistence. */
  function takeNextFlushableEntry(): DeferredMissionEvidenceEntry<Payload> | null {
    const index = queuedEntries.findIndex(canFlush)
    if (index < 0) return null
    return queuedEntries.splice(index, 1)[0] ?? null
  }

  /** Drains admitted payloads one at a time without queuing persistence closures. */
  async function runPump(): Promise<void> {
    while (true) {
      const entry = takeNextFlushableEntry()
      if (entry === null) return
      activeEntry = entry
      const state = statesByMission.get(entry.missionId)
      try {
        await dependencies.persist(entry.missionId, entry.payload)
      } catch (error: unknown) {
        if (state !== undefined) {
          requireEvidenceLoss(state, 'mission_persistence_failed')
        }
        dependencies.onPersistenceFailure?.(entry.missionId, error)
      } finally {
        activeEntry = null
        if (state !== undefined) {
          notifyState(state)
          completeStateIfDurable(state)
        }
      }
    }
  }

  /** Owns exactly one pump promise regardless of poll frequency. */
  function startPump(): void {
    if (pumpInFlight !== null) return
    const operation = runPump()
    pumpInFlight = operation
    void operation.finally(() => {
      if (pumpInFlight === operation) pumpInFlight = null
      if (queuedEntries.some(canFlush)) {
        startPump()
      }
    })
  }

  /** Transfers one already-open observation into bounded renderer ownership. */
  function enqueueOwned(
    missionId: string,
    payload: Payload,
    observation: MissionEvidenceObservation,
  ): boolean {
    if (stopBarrierComplete) return false
    if (observation.missionId !== missionId) return false
    const payloadKey = dependencies.payloadKey?.(payload) ?? null
    let state = statesByMission.get(missionId)
    if (state === undefined) {
      state = {
        missionId,
        guardian: observation,
        waiters: new Set(),
        flushRequested: false,
        lossReason: null,
        lossMarkerDurable: false,
        lossMarkerError: null,
        lossMarkerInFlight: null,
      }
      statesByMission.set(missionId, state)
    } else {
      observation.complete()
    }

    if (!accepting) {
      requireEvidenceLoss(state, 'renderer_pending_evidence_lost')
      return true
    }
    if (hasEquivalentPayload(missionId, payloadKey)) {
      return true
    }
    if (retainedCount() + reservedCount >= dependencies.capacity) {
      requireEvidenceLoss(state, 'renderer_pending_capacity_exhausted')
      return true
    }
    queuedEntries.push({ missionId, payload, payloadKey })
    notifyState(state)
    if (state.flushRequested) startPump()
    return true
  }

  /** Retries a failed marker once for an explicit Finish or stop drain. */
  async function settleLossMarker(state: MissionSettlementState): Promise<void> {
    if (state.lossReason === null || state.lossMarkerDurable) return
    if (state.lossMarkerInFlight !== null) await state.lossMarkerInFlight
    if (!state.lossMarkerDurable) {
      const retry = startLossMarker(state, true)
      if (retry !== null) await retry
    }
    if (!state.lossMarkerDurable) {
      throw state.lossMarkerError ?? new Error(
        'Mission evidence loss could not be marked durably.',
      )
    }
  }

  /** Drains one mission and keeps its guardian open through any failed marker. */
  async function flushMission(missionId: string): Promise<void> {
    let state = statesByMission.get(missionId)
    if (state === undefined) return
    state.flushRequested = true
    startPump()
    while (retainedCount(missionId) > 0) {
      if (accepting && dependencies.isPaused?.(missionId)) {
        throw new Error('Participant selection changed during recording. Retry once participants are available.')
      }
      await waitForStateChange(state)
      state = statesByMission.get(missionId) ?? state
    }
    await settleLossMarker(state)
    completeStateIfDurable(state)
  }

  return {
    reserveCapacity,
    enqueue: (missionId, payload) => {
      const observation = dependencies.beginObservation(missionId)
      return enqueueOwned(missionId, payload, observation)
    },
    enqueueOwned,
    waitForCapacity,
    requestFlushMission: (missionId) => {
      const state = statesByMission.get(missionId)
      if (state === undefined) return
      state.flushRequested = true
      if (state.lossMarkerError !== null) void startLossMarker(state, true)
      startPump()
    },
    flushMission,
    drainAccepted: async (canPersistMission) => {
      const results = await Promise.allSettled([...statesByMission.keys()].map(async (missionId) => {
        if (!canPersistMission(missionId)) throw new Error('Accepted evidence is waiting for its mission scope.')
        await flushMission(missionId)
      }))
      const failures = results.filter((result) => result.status === 'rejected')
      if (failures.length > 0) throw new AggregateError(failures.map((result) => result.reason),
        'Accepted mission evidence remains unsettled.')
    },
    settleMissionForFinish: async (missionId, participantScopeReady) => {
      if (retainedCount(missionId) > 0 && !participantScopeReady) {
        throw new Error(
          'Participant scope is still loading; retry Finish once participants are available.',
        )
      }
      await flushMission(missionId)
    },
    settleForStop: async (canPersistMission) => {
      accepting = false
      for (const resolve of [...capacityWaiters]) resolve()
      const settledStates = new Set<MissionSettlementState>()
      const settlementErrors: unknown[] = []
      while (true) {
        let unsettledStates = [...statesByMission.values()].filter(
          (state) => !settledStates.has(state),
        )
        if (unsettledStates.length === 0) {
          // Include ownership transferred in the same producer-shutdown turn.
          await Promise.resolve()
          unsettledStates = [...statesByMission.values()].filter(
            (state) => !settledStates.has(state),
          )
          if (unsettledStates.length === 0) break
        }

        for (const state of unsettledStates) {
          state.flushRequested = true
          if (!canPersistMission(state.missionId)) {
            for (let index = queuedEntries.length - 1; index >= 0; index -= 1) {
              if (queuedEntries[index]?.missionId === state.missionId) {
                queuedEntries.splice(index, 1)
              }
            }
            requireEvidenceLoss(state, 'renderer_pending_evidence_lost')
            notifyState(state)
          }
        }
        startPump()
        const results = await Promise.allSettled(
          unsettledStates.map((state) => flushMission(state.missionId)),
        )
        unsettledStates.forEach((state, index) => {
          settledStates.add(state)
          const result = results[index]
          if (result?.status === 'rejected') settlementErrors.push(result.reason)
        })
      }
      stopBarrierComplete = true
      if (settlementErrors.length > 0) {
        throw settlementErrors[0]
      }
    },
    pendingCount: retainedCount,
  }
}
