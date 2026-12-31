import { confirmSuspectCoverage, interruptRejectedTrails } from './suspect-fixes'
import { suspectTime } from '../../../shared/trail-path.mjs'
import type { CurrentPositionRejection } from './ingest-health'
import type {
  IngestEvidenceHealth,
  IngestRejectionEnvelope,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { createRejectedPositionDeliveryId } from './rejected-position-evidence'
import type { IngestEvidenceLossReason } from '../../domain/tracking-ingest-evidence'

export const REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS = 256
export const REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS = 4_096
/** History waits for storage beyond half the buffer: current positions cannot be asked for again. */
const HISTORY_EVIDENCE_PENDING_SHARE = REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS / 2
const PENDING_HEALTH_REFRESH_MAX_DELAY_MS = 30_000

type RejectionEvidenceMissionStore = {
  readonly recordIngestRejections: (input: {
    readonly mission_id: string
    readonly rejections: readonly IngestRejectionEnvelope[]
  }) => Promise<{
    readonly acknowledgedDeliveryIds: readonly string[]
    readonly health: IngestEvidenceHealth
  }>
  readonly recordIngestEvidenceLoss?: (input: {
    readonly mission_id: string
    readonly reason: IngestEvidenceLossReason
  }) => Promise<IngestEvidenceHealth>
  /** Durably tells main whether this renderer holds a mission's unsaved evidence. */
  readonly setRendererEvidencePending?: (input: {
    readonly mission_id: string
    readonly pending: boolean
  }) => Promise<void>
  /** Re-reads durable health while saved evidence still waits for the database. */
  readonly getIngestEvidenceHealth?: (missionId: string) => Promise<IngestEvidenceHealth>
}

type RejectionEvidenceDeliveryDependencies = {
  readonly subscribeProjection?: (listener: (event: {
    readonly missionId: string; readonly changeSeq: number; readonly projectedRejectionId?: string
  }) => void) => () => void
  readonly missionStore: RejectionEvidenceMissionStore
  readonly applyRejections: (rejections: readonly CurrentPositionRejection[]) => void
  readonly applyEvidenceHealth: (health: IngestEvidenceHealth) => void
  readonly readEvidenceHealth?: () => IngestEvidenceHealth
  readonly createDeliveryId?: (
    missionId: string,
    anomalyKey: string,
    sequence: number,
  ) => string
  readonly setTimeout?: typeof globalThis.setTimeout
  readonly clearTimeout?: typeof globalThis.clearTimeout
  readonly retryDelayMs?: number
}

export type RejectionEvidenceObservationContext = {
  readonly missionId: string | null
  readonly observedAt: string
}

export type MissionEvidenceObservation = {
  readonly missionId: string | null
  readonly complete: () => void
}

export type RejectionEvidenceDelivery = {
  readonly beginMissionObservation: (missionId: string | null) => MissionEvidenceObservation
  readonly recordMissionEvidenceLoss: (
    missionId: string,
    reason: IngestEvidenceLossReason,
  ) => Promise<void>
  readonly record: (
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ) => void
  readonly recordEvidence: (
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ) => void
  readonly recordHistoryEvidence: (
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ) => Promise<void>
  readonly recordEvidenceAndFlush: (
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ) => Promise<void>
  readonly flushMission: (missionId: string) => Promise<void>
  readonly applyMissionHealth: (missionId: string, health: IngestEvidenceHealth) => void
  readonly runWithMissionFinishFence: <Result>(
    missionId: string,
    operation: () => Promise<Result>,
  ) => Promise<Result>
  readonly runWithMissionFinalizationFence: <Result>(
    missionId: string,
    operation: () => Promise<Result>,
  ) => Promise<Result>
  readonly reopenMissionEvidenceAfterUnlock: (missionId: string) => void
  readonly registerMissionObservationSettler: (
    settler: (missionId: string) => Promise<void>,
  ) => () => void
  readonly dispose: () => Promise<void>
}

type PendingRejectionEnvelope = IngestRejectionEnvelope & {
  readonly missionId: string
}

/**
 * Keeps operator rejection visibility synchronous while delivering only unique
 * canonical evidence through the durable main-process outbox.
 */
export function createRejectionEvidenceDelivery(
  dependencies: RejectionEvidenceDeliveryDependencies,
): RejectionEvidenceDelivery {
  const pendingByMissionAndAnomaly = new Map<string, PendingRejectionEnvelope>()
  const acknowledgedMissionAnomalies = new Set<string>()
  // Pending rows a caller is waiting on, by pending key. They have their own
  // allowance per mission, so they never use the room polling relies on.
  const awaitedMissionByPendingKey = new Map<string, string>()
  // Keep only the cut identity after durable custody. The outbox owns retries.
  const awaitingProjection = new Map<string, { missionId: string; deviceId: string; time: number | null }>()
  const unsubscribeProjection = dependencies.subscribeProjection?.(({ missionId, changeSeq, projectedRejectionId }) => {
    if (!projectedRejectionId || !Number.isSafeInteger(changeSeq) || changeSeq < 0) return
    const cut = awaitingProjection.get(projectedRejectionId)
    if (!cut || cut.missionId !== missionId) return
    awaitingProjection.delete(projectedRejectionId)
    confirmSuspectCoverage(missionId, changeSeq, [{ deviceId: cut.deviceId, time: cut.time }])
  })
  const createDeliveryId = dependencies.createDeliveryId ?? createRejectedPositionDeliveryId
  const setTimeoutFn = dependencies.setTimeout ?? globalThis.setTimeout
  const clearTimeoutFn = dependencies.clearTimeout ?? globalThis.clearTimeout
  const retryDelayMs = dependencies.retryDelayMs ?? 1_000
  let nextDeliverySequence = 0
  let flushInFlight: Promise<boolean> | null = null
  let flushScheduled = false
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  let disposed = false
  let disposing = false
  let accepting = true
  let disposalPromise: Promise<void> | null = null
  const evidenceLossMissionIds = new Set<string>()
  const evidenceLossReasonByMission = new Map<string, IngestEvidenceLossReason>()
  const durableEvidenceLossMissionIds = new Set<string>()
  const evidenceLossWriteByMission = new Map<string, Promise<void>>()
  const durableHealthByMission = new Map<string, IngestEvidenceHealth>()
  const finalizedHealthByMission = new Map<string, IngestEvidenceHealth>()
  const finalizedEvidenceLossMissionIds = new Set<string>()
  const finalizationPhaseByMission = new Map<
    string,
    'finishing' | 'finished' | 'draining' | 'sealed' | 'finalized'
  >()
  const finalizationEpochByMission = new Map<string, number>()
  const observationScopeClosedMissionIds = new Set<string>()
  const activeObservationCountByMission = new Map<string, number>()
  const observationWaitersByMission = new Map<string, Set<() => void>>()
  let missionObservationSettler: ((missionId: string) => Promise<void>) | null = null
  // Main seals a loss after a renderer or process failure only for missions
  // this renderer marked as holding evidence [DON-318].
  const pendingMarkerDurableByMission = new Map<string, boolean>()
  const pendingMarkerSyncByMission = new Map<string, Promise<void>>()
  const pendingMarkerFailedMissionIds = new Set<string>()
  // History replies whose later rows are not in the buffer yet. They are held
  // here all the same, so their mission stays marked until they are placed.
  const unplacedHistoryReplies = new Set<{ readonly missionId: string }>()
  const healthRefreshByMission = new Map<string, ReturnType<typeof globalThis.setTimeout>>()

  /** Tracks one current-position observation until its mission evidence is staged. */
  function beginMissionObservation(missionId: string | null): MissionEvidenceObservation {
    if (missionId === null || observationScopeClosedMissionIds.has(missionId)) {
      return { missionId: null, complete: () => undefined }
    }
    activeObservationCountByMission.set(
      missionId,
      (activeObservationCountByMission.get(missionId) ?? 0) + 1,
    )
    let completed = false
    return {
      missionId,
      complete: () => {
        if (completed) return
        completed = true
        const remaining = (activeObservationCountByMission.get(missionId) ?? 1) - 1
        if (remaining > 0) {
          activeObservationCountByMission.set(missionId, remaining)
          return
        }
        activeObservationCountByMission.delete(missionId)
        const waiters = observationWaitersByMission.get(missionId)
        observationWaitersByMission.delete(missionId)
        for (const resolve of waiters ?? []) resolve()
      },
    }
  }

  /** Publishes current warnings immediately and schedules non-blocking delivery. */
  function record(
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ): void {
    if (!accepting) return
    dependencies.applyRejections(rejections)
    recordEvidence(rejections, context)
  }

  /** Schedules durable anomaly evidence without replacing current-position UI health. */
  function recordEvidence(
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ): void {
    stageEvidence(rejections, context, false)
  }

  /** Holds new rows in memory and schedules delivery; `awaited` rows use their own allowance. */
  function stageEvidence(
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
    awaited: boolean,
  ): void {
    if (!accepting) return
    interruptRejectedTrails(context.missionId, rejections)
    const finalizationPhase = context.missionId === null
      ? undefined
      : finalizationPhaseByMission.get(context.missionId)
    if (finalizationPhase === 'sealed' || finalizationPhase === 'finalized') {
      throw new Error(
        'Rejected-position evidence acceptance is sealed for mission finalization.',
      )
    }
    if (rejections.length > 0 && context.missionId === null) {
      return
    }
    for (const rejection of rejections) {
      if (
        context.missionId === null ||
        rejection.anomalyKey === undefined ||
        rejection.canonicalEvidence === undefined
      ) {
        continue
      }
      const pendingKey = createPendingKey(context.missionId, rejection.anomalyKey)
      if (
        pendingByMissionAndAnomaly.has(pendingKey) ||
        acknowledgedMissionAnomalies.has(pendingKey)
      ) {
        continue
      }
      if (
        !awaited &&
        pendingByMissionAndAnomaly.size - awaitedMissionByPendingKey.size >=
          REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS
      ) {
        markEvidenceLoss(context.missionId, 'renderer_pending_capacity_exhausted')
        continue
      }
      nextDeliverySequence += 1
      const deliveryId = createDeliveryId(context.missionId, rejection.anomalyKey, nextDeliverySequence)
      if (dependencies.subscribeProjection && rejection.reason === 'suspect_zero_pair' && rejection.deviceId !== null) {
        awaitingProjection.set(deliveryId, { missionId: context.missionId,
          deviceId: rejection.deviceId, time: suspectTime(rejection.canonicalEvidence) })
      }
      if (awaited) awaitedMissionByPendingKey.set(pendingKey, context.missionId)
      pendingByMissionAndAnomaly.set(pendingKey, {
        missionId: context.missionId,
        deliveryId,
        anomalyKey: rejection.anomalyKey,
        deviceId: rejection.deviceId,
        sourcePositionId: rejection.sourcePositionId ?? null,
        reasonClass: rejection.reason,
        receivedAt: context.observedAt,
        canonicalEvidence: rejection.canonicalEvidence,
      })
    }
    if (context.missionId !== null && hasPendingMission(context.missionId)) {
      publishRendererPendingHealth()
      syncPendingMarker(context.missionId)
    }
    scheduleFlush()
  }

  /**
   * Schedules delivery of one history reply's unusable rows. Trails are cut for
   * the whole reply first. Rows beyond history's share of the buffer then wait
   * for storage, so a large burst is saved in turn. If storage takes nothing,
   * the rest is held as far as the buffer allows and any row that does not fit
   * is recorded as lost, so no received row goes unaccounted for [DON-464].
   * Before the first wait, main is told this mission has unsaved rows, so a
   * crash while they wait is still reported as lost evidence.
   */
  async function recordHistoryEvidence(
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ): Promise<void> {
    const { missionId } = context
    if (missionId === null) {
      recordEvidence(rejections, context)
      return
    }
    if (accepting) interruptRejectedTrails(missionId, rejections)
    const reply = { missionId }
    let waited = false
    unplacedHistoryReplies.add(reply)
    try {
      for (let start = 0; start < rejections.length; start += REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS) {
        const batch = rejections.slice(start, start + REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS)
        // No await may separate this check from staging: another caller could take the room.
        while (accepting && !hasHistoryRoom(missionId, batch)) {
          if (!waited) {
            waited = true
            syncPendingMarker(missionId)
            await pendingMarkerSyncByMission.get(missionId)
            continue
          }
          if (!await makeHistoryRoom(missionId) && accepting) {
            recordEvidence(rejections.slice(start), context)
            return
          }
        }
        if (!accepting) throw new Error('Rejected-position evidence is no longer accepted.')
        stageEvidence(batch, context, false)
      }
    } finally {
      unplacedHistoryReplies.delete(reply)
      if (waited) syncPendingMarker(missionId)
    }
  }

  /** Whether history's share of the buffer fits the rows of a batch not already held or saved. */
  function hasHistoryRoom(missionId: string, batch: readonly CurrentPositionRejection[]): boolean {
    const held = pendingByMissionAndAnomaly.size - awaitedMissionByPendingKey.size
    return held + countNewRows(missionId, batch) <= HISTORY_EVIDENCE_PENDING_SHARE
  }

  /** Saves one held batch, this mission's own first. Returns false when storage takes nothing. */
  async function makeHistoryRoom(missionId: string): Promise<boolean> {
    if (flushInFlight !== null) {
      // This may be another mission's batch, so its failure decides nothing here.
      await flushInFlight
      return true
    }
    return runTrackedFlush(hasPendingMission(missionId) ? missionId : undefined)
  }

  /** Counts the distinct rows of a batch that are neither held nor already saved. */
  function countNewRows(missionId: string, batch: readonly CurrentPositionRejection[]): number {
    return new Set(batch.flatMap(({ anomalyKey }) => {
      if (anomalyKey === undefined) return []
      const pendingKey = createPendingKey(missionId, anomalyKey)
      return pendingByMissionAndAnomaly.has(pendingKey) || acknowledgedMissionAnomalies.has(pendingKey)
        ? [] : [pendingKey]
    })).size
  }

  /**
   * Stages one response and waits until every row is durable. At most one
   * delivery batch per mission is held at a time, outside the room polling
   * uses, so neither can push out the other's rows. It rejects when storage
   * does not take the rows, leaving the caller to retry, and never drops a row
   * the caller would then believe was saved.
   */
  async function recordEvidenceAndFlush(
    rejections: readonly CurrentPositionRejection[],
    context: RejectionEvidenceObservationContext,
  ): Promise<void> {
    const { missionId } = context
    if (missionId === null) {
      recordEvidence(rejections, context)
      return
    }
    for (let start = 0; start < rejections.length; start += REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS) {
      const batch = rejections.slice(start, start + REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS)
      // Rows left by a failed attempt hold the allowance until they are saved.
      // No await may separate this check from staging: another caller could take it.
      while (!hasAwaitedRoom(missionId, batch)) await flushMission(missionId)
      if (!accepting) throw new Error('Rejected-position evidence is no longer accepted.')
      stageEvidence(batch, context, true)
      await flushMission(missionId)
    }
    await flushMission(missionId)
  }

  /** Whether the mission's awaited allowance fits the rows of a batch not already held or saved. */
  function hasAwaitedRoom(missionId: string, batch: readonly CurrentPositionRejection[]): boolean {
    const held = [...awaitedMissionByPendingKey.values()].filter((owner) => owner === missionId).length
    if (held === 0) return true
    return held + countNewRows(missionId, batch) <= REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS
  }

  /** Prevents a superseded runtime from publishing later health. */
  function dispose(): Promise<void> {
    disposalPromise ??= runDisposal().catch((error: unknown) => {
      disposalPromise = null
      throw error
    })
    return disposalPromise
  }

  /** Drains all volatile evidence or replaces it with one durable loss marker per mission. */
  async function runDisposal(): Promise<void> {
    accepting = false
    disposing = true
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer)
      retryTimer = null
    }
    for (const timer of healthRefreshByMission.values()) clearTimeoutFn(timer)
    healthRefreshByMission.clear()
    if (flushInFlight !== null) {
      await flushInFlight
    }
    while (pendingByMissionAndAnomaly.size > 0) {
      const madeProgress = await runTrackedFlush()
      if (!madeProgress) {
        await persistPendingEvidenceLoss()
        pendingByMissionAndAnomaly.clear()
        awaitedMissionByPendingKey.clear()
        publishAggregateHealth()
      }
    }
    await ensureAllEvidenceLossMarkersDurable()
    await Promise.all(pendingMarkerSyncByMission.values())
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer)
      retryTimer = null
    }
    disposed = true
    unsubscribeProjection?.()
    awaitingProjection.clear()
    disposing = false
  }

  /** Flushes all renderer-held evidence for one mission before completeness is claimed. */
  async function flushMission(missionId: string): Promise<void> {
    await drainMissionEvidence(missionId)
  }

  /** Drains one mission and optionally seals the current finalization epoch. */
  async function drainMissionEvidence(
    missionId: string,
    sealAfterDrainEpoch?: number,
  ): Promise<void> {
    if (flushInFlight !== null) {
      await flushInFlight
    }
    while (hasPendingMission(missionId)) {
      const madeProgress = await runTrackedFlush(missionId)
      if (!madeProgress) {
        throw new Error(
          'Pending rejected-position evidence could not be persisted; finalization remains blocked.',
        )
      }
    }
    await ensureMissionEvidenceLossDurable(missionId)
    if (
      sealAfterDrainEpoch !== undefined &&
      finalizationEpochByMission.get(missionId) === sealAfterDrainEpoch
    ) {
      finalizationPhaseByMission.set(missionId, 'sealed')
    }
  }

  /**
   * Drains accepted evidence, then seals mission observation acceptance across
   * the main-process finalization call so no renderer delivery can land later.
   */
  async function runWithMissionFinalizationFence<Result>(
    missionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const existingPhase = finalizationPhaseByMission.get(missionId)
    if (existingPhase === 'sealed') {
      const finalizationEpoch = finalizationEpochByMission.get(missionId)
      // If the durable call rejects, this successfully finished mission remains
      // sealed. Retry may finalize it; evidence acceptance must not reopen.
      const result = await operation()
      if (finalizationEpochByMission.get(missionId) === finalizationEpoch) {
        finalizationPhaseByMission.set(missionId, 'finalized')
        retireFinalizedMissionHealth(missionId)
      }
      return result
    }
    if (
      existingPhase !== undefined &&
      existingPhase !== 'finished'
    ) {
      throw new Error('Mission evidence finalization is already in progress or complete.')
    }
    const finalizationEpoch = advanceMissionFinalizationEpoch(missionId)
    finalizationPhaseByMission.set(missionId, 'draining')
    closeMissionObservationScope(missionId)
    try {
      await missionObservationSettler?.(missionId)
      await waitForMissionObservations(missionId)
      await drainMissionEvidence(missionId, finalizationEpoch)
      if (finalizationEpochByMission.get(missionId) !== finalizationEpoch) {
        throw new Error(
          'Mission evidence finalization was superseded by administrative unlock.',
        )
      }
      const result = await operation()
      if (finalizationEpochByMission.get(missionId) === finalizationEpoch) {
        finalizationPhaseByMission.set(missionId, 'finalized')
        retireFinalizedMissionHealth(missionId)
      }
      return result
    } catch (error) {
      if (finalizationEpochByMission.get(missionId) === finalizationEpoch) {
        if (finalizationPhaseByMission.get(missionId) !== 'sealed') {
          finalizationPhaseByMission.set(missionId, 'finished')
        }
      }
      scheduleFlush()
      throw error
    }
  }

  /** Drains and seals evidence before the durable mission Finish transition. */
  async function runWithMissionFinishFence<Result>(
    missionId: string,
    operation: () => Promise<Result>,
  ): Promise<Result> {
    if (finalizationPhaseByMission.has(missionId)) {
      throw new Error('Mission evidence closure is already in progress or complete.')
    }
    const finalizationEpoch = advanceMissionFinalizationEpoch(missionId)
    finalizationPhaseByMission.set(missionId, 'finishing')
    closeMissionObservationScope(missionId)
    try {
      await missionObservationSettler?.(missionId)
      await waitForMissionObservations(missionId)
      await drainMissionEvidence(missionId)
      if (finalizationEpochByMission.get(missionId) !== finalizationEpoch) {
        throw new Error('Mission evidence Finish was superseded by administrative unlock.')
      }
      const result = await operation()
      if (finalizationEpochByMission.get(missionId) === finalizationEpoch) {
        finalizationPhaseByMission.set(missionId, 'finished')
      }
      return result
    } catch (error) {
      if (finalizationEpochByMission.get(missionId) === finalizationEpoch) {
        finalizationPhaseByMission.delete(missionId)
        observationScopeClosedMissionIds.delete(missionId)
      }
      scheduleFlush()
      throw error
    }
  }

  /** Reopens renderer acceptance only after the durable store confirms admin unlock. */
  function reopenMissionEvidenceAfterUnlock(missionId: string): void {
    advanceMissionFinalizationEpoch(missionId)
    finalizationPhaseByMission.delete(missionId)
    observationScopeClosedMissionIds.delete(missionId)
    const finalizedHealth = finalizedHealthByMission.get(missionId)
    if (finalizedHealth !== undefined) {
      durableHealthByMission.set(missionId, finalizedHealth)
      finalizedHealthByMission.delete(missionId)
    }
    if (finalizedEvidenceLossMissionIds.delete(missionId)) {
      evidenceLossMissionIds.add(missionId)
    }
    publishAggregateHealth()
  }

  /** Registers the one tracking-runtime owner that can settle deferred observations. */
  function registerMissionObservationSettler(
    settler: (missionId: string) => Promise<void>,
  ): () => void {
    if (missionObservationSettler !== null) {
      throw new Error('A mission evidence observation settler is already registered.')
    }
    missionObservationSettler = settler
    return () => {
      if (missionObservationSettler === settler) missionObservationSettler = null
    }
  }

  /** Removes a completed mission from live health without losing unlock state. */
  function retireFinalizedMissionHealth(missionId: string): void {
    const durableHealth = durableHealthByMission.get(missionId)
    if (durableHealth !== undefined) {
      finalizedHealthByMission.set(missionId, durableHealth)
      durableHealthByMission.delete(missionId)
    }
    if (evidenceLossMissionIds.delete(missionId)) {
      finalizedEvidenceLossMissionIds.add(missionId)
    }
    publishAggregateHealth()
  }

  /** Invalidates stale async finalization continuations for one mission. */
  function advanceMissionFinalizationEpoch(missionId: string): number {
    const nextEpoch = (finalizationEpochByMission.get(missionId) ?? 0) + 1
    finalizationEpochByMission.set(missionId, nextEpoch)
    return nextEpoch
  }

  /** Starts at most one delivery batch without making the poller await it. */
  function scheduleFlush(): void {
    if (
      disposed ||
      disposing ||
      flushScheduled ||
      flushInFlight !== null ||
      pendingByMissionAndAnomaly.size === 0
    ) {
      return
    }
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      if (disposed || flushInFlight !== null || pendingByMissionAndAnomaly.size === 0) return
      const operation = flushPending()
      flushInFlight = operation
      void operation.then((madeProgress) => {
        if (flushInFlight !== operation) return
        flushInFlight = null
        if (madeProgress && pendingByMissionAndAnomaly.size > 0) scheduleFlush()
      })
    })
  }

  /** Delivers the current bounded pending set and removes only acknowledged IDs. */
  async function flushPending(missionId?: string): Promise<boolean> {
    if (disposed) {
      return false
    }
    const first = [...pendingByMissionAndAnomaly.values()].find(
      (entry) => missionId === undefined || entry.missionId === missionId,
    ) as
      | PendingRejectionEnvelope
      | undefined
    if (first === undefined) return false
    const pending = [...pendingByMissionAndAnomaly.values()]
      .filter((entry) => entry.missionId === first.missionId)
      .slice(0, REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS)
    try {
      const result = await dependencies.missionStore.recordIngestRejections({
        mission_id: first.missionId,
        rejections: pending.map(toTransportEnvelope),
      })
      const acknowledged = new Set(result.acknowledgedDeliveryIds)
      let removedCount = 0
      for (const [pendingKey, envelope] of pendingByMissionAndAnomaly) {
        if (acknowledged.has(envelope.deliveryId)) {
          pendingByMissionAndAnomaly.delete(pendingKey)
          awaitedMissionByPendingKey.delete(pendingKey)
          acknowledgedMissionAnomalies.add(pendingKey)
          removedCount += 1
        }
      }
      if (removedCount > 0) syncPendingMarker(first.missionId)
      if (!disposed) {
        publishEvidenceHealth(first.missionId, result.health)
        if (needsHealthRefresh(result.health)) scheduleHealthRefresh(first.missionId, retryDelayMs)
        if (removedCount === 0 && pendingByMissionAndAnomaly.size > 0) {
          scheduleRetry()
        }
      }
      return removedCount > 0
    } catch {
      if (!disposed) {
        publishEvidenceHealth(first.missionId, {
          state: 'critical',
          reason: 'evidence_delivery_unavailable',
          pendingCount: pendingByMissionAndAnomaly.size,
          corruptCount: 0,
          conflictCount: 0,
          rejectedCount: 0,
          affectedDeviceCount: 0,
          conflictDeviceIds: [],
        })
        scheduleRetry()
      }
      return false
    }
  }

  /** Runs one explicitly requested flush through the same single-flight fence. */
  async function runTrackedFlush(missionId?: string): Promise<boolean> {
    if (flushInFlight !== null) return flushInFlight
    const operation = flushPending(missionId)
    flushInFlight = operation
    try {
      return await operation
    } finally {
      if (flushInFlight === operation) flushInFlight = null
    }
  }

  /** Retries unacknowledged evidence without requiring another provider poll. */
  function scheduleRetry(): void {
    if (
      disposed ||
      disposing ||
      retryTimer !== null ||
      pendingByMissionAndAnomaly.size === 0
    ) return
    retryTimer = setTimeoutFn(() => {
      retryTimer = null
      scheduleFlush()
    }, retryDelayMs)
  }

  /**
   * Main answers before saved evidence reaches the database when that is busy.
   * Re-reads until nothing is pending, so the warning does not outlive its
   * cause, and backs off because some evidence can stay pending for good. A
   * failed read is itself shown, on top of the last known evidence problems.
   */
  function scheduleHealthRefresh(missionId: string, delayMs: number): void {
    const readHealth = dependencies.missionStore.getIngestEvidenceHealth
    if (readHealth === undefined || disposed || disposing || healthRefreshByMission.has(missionId)) return
    healthRefreshByMission.set(missionId, setTimeoutFn(() => {
      void readHealth(missionId).then((health) => {
        if (!disposed) applyMissionHealth(missionId, health)
        return needsHealthRefresh(health)
      }, () => {
        if (!disposed) publishUnreadableHealth(missionId)
        // A mission finalized meanwhile has no live warning left to settle.
        return durableHealthByMission.has(missionId)
      }).then((stillPending) => {
        healthRefreshByMission.delete(missionId)
        if (stillPending) {
          scheduleHealthRefresh(missionId, Math.min(delayMs * 2, PENDING_HEALTH_REFRESH_MAX_DELAY_MS))
        }
      })
    }, delayMs))
  }

  /** Shows that health cannot be verified, keeping known counts and any critical reason. */
  function publishUnreadableHealth(missionId: string): void {
    const known = durableHealthByMission.get(missionId)
    // A finalized mission is outside the live warning; its last health stands.
    if (known === undefined || known.state === 'critical') return
    publishEvidenceHealth(missionId, {
      ...known, state: 'critical', reason: 'evidence_delivery_unavailable',
    })
  }

  /** Persists one sticky completeness block without retaining further unique payloads. */
  function markEvidenceLoss(missionId: string, reason: IngestEvidenceLossReason): void {
    rememberEvidenceLoss(missionId, reason)
    void ensureMissionEvidenceLossDurable(missionId).catch(() => {
      if (!disposed) applyMissionHealth(missionId, createEvidenceLossHealth(reason))
    })
  }

  /** Makes one accepted mission-persistence failure durable before its observation settles. */
  async function recordMissionEvidenceLoss(
    missionId: string,
    reason: IngestEvidenceLossReason,
  ): Promise<void> {
    rememberEvidenceLoss(missionId, reason)
    await ensureMissionEvidenceLossDurable(missionId)
  }

  /** Persists a sticky blocker before renderer-only payloads are released at teardown. */
  async function persistPendingEvidenceLoss(): Promise<void> {
    const recordEvidenceLoss = dependencies.missionStore.recordIngestEvidenceLoss
    if (recordEvidenceLoss === undefined) {
      throw new Error(
        'Pending rejected-position evidence could not be persisted or durably marked as lost; runtime disposal remains blocked.',
      )
    }
    const missionIds = [...new Set(
      [...pendingByMissionAndAnomaly.values()].map((entry) => entry.missionId),
    )].sort()
    for (const missionId of missionIds) {
      rememberEvidenceLoss(missionId, 'renderer_pending_evidence_lost')
      await ensureMissionEvidenceLossDurable(missionId)
    }
  }

  /** Retains an unresolved loss locally until its durable marker succeeds. */
  function rememberEvidenceLoss(missionId: string, reason: IngestEvidenceLossReason): void {
    if (!evidenceLossReasonByMission.has(missionId)) {
      evidenceLossReasonByMission.set(missionId, reason)
    }
    evidenceLossMissionIds.add(missionId)
    publishEvidenceHealth(missionId, createEvidenceLossHealth(
      evidenceLossReasonByMission.get(missionId) ?? reason,
    ))
  }

  /** Retries one marker and resolves only after the main process confirms durability. */
  async function ensureMissionEvidenceLossDurable(missionId: string): Promise<void> {
    if (durableEvidenceLossMissionIds.has(missionId)) return
    const reason = evidenceLossReasonByMission.get(missionId)
    if (reason === undefined) return
    const existingWrite = evidenceLossWriteByMission.get(missionId)
    if (existingWrite !== undefined) return existingWrite
    const recordEvidenceLoss = dependencies.missionStore.recordIngestEvidenceLoss
    if (recordEvidenceLoss === undefined) {
      throw new Error(
        'Rejected-position evidence loss could not be durably marked; mission closure remains blocked.',
      )
    }
    const write = recordEvidenceLoss({ mission_id: missionId, reason })
      .then((health) => {
        durableEvidenceLossMissionIds.add(missionId)
        if (!disposed) applyMissionHealth(missionId, health)
      })
      .finally(() => {
        if (evidenceLossWriteByMission.get(missionId) === write) {
          evidenceLossWriteByMission.delete(missionId)
        }
      })
    evidenceLossWriteByMission.set(missionId, write)
    return write
  }

  /** Makes renderer teardown fail closed until every discarded payload has a marker. */
  async function ensureAllEvidenceLossMarkersDurable(): Promise<void> {
    for (const missionId of [...evidenceLossReasonByMission.keys()].sort()) {
      await ensureMissionEvidenceLossDurable(missionId)
    }
  }

  /** Prevents later polls from extending mission evidence beyond a durable close boundary. */
  function closeMissionObservationScope(missionId: string): void {
    observationScopeClosedMissionIds.add(missionId)
  }

  /** Waits for every current-position observation already scoped to this mission. */
  async function waitForMissionObservations(missionId: string): Promise<void> {
    while ((activeObservationCountByMission.get(missionId) ?? 0) > 0) {
      await new Promise<void>((resolve) => {
        const waiters = observationWaitersByMission.get(missionId) ?? new Set<() => void>()
        waiters.add(resolve)
        observationWaitersByMission.set(missionId, waiters)
      })
    }
  }

  /** Stores one mission's durable health and publishes the cross-mission aggregate. */
  function publishEvidenceHealth(missionId: string, health: IngestEvidenceHealth): void {
    durableHealthByMission.set(missionId, health)
    publishAggregateHealth()
  }

  /** Keeps renderer-held evidence and durable mission failures independently visible. */
  function publishAggregateHealth(existing?: IngestEvidenceHealth): void {
    const rendererPendingCount = pendingByMissionAndAnomaly.size
    const durable = [...durableHealthByMission.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, health]) => health)
    if (existing !== undefined && durable.length === 0) durable.push(existing)
    const rendererPendingDeviceCount = new Set(
      [...pendingByMissionAndAnomaly.values()].map((entry) => entry.deviceId),
    ).size
    const critical = durable.find((health) => health.state === 'critical')
    const degraded = durable.find((health) => health.state === 'degraded')
    const conflictDeviceIds = [...new Set(durable.flatMap((health) =>
      health.conflictDeviceIds))].sort()
    const summed = durable.reduce((total, health) => ({
      pendingCount: total.pendingCount + health.pendingCount,
      corruptCount: total.corruptCount + health.corruptCount,
      conflictCount: total.conflictCount + health.conflictCount,
      rejectedCount: total.rejectedCount + health.rejectedCount,
      affectedDeviceCount: total.affectedDeviceCount + health.affectedDeviceCount,
    }), {
      pendingCount: 0,
      corruptCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      affectedDeviceCount: 0,
    })
    let state: IngestEvidenceHealth['state'] = critical !== undefined
      ? 'critical'
      : degraded !== undefined || rendererPendingCount > 0
        ? 'degraded'
        : 'healthy'
    let reason = critical?.reason ?? degraded?.reason ??
      (rendererPendingCount > 0 ? 'renderer_evidence_pending' : null)
    // A pending marker main could not record is its own, clearable warning.
    if (pendingMarkerFailedMissionIds.size > 0 && state !== 'critical') {
      state = 'critical'
      reason = 'evidence_delivery_unavailable'
    }
    if (evidenceLossMissionIds.size > 0) {
      state = 'critical'
      const missionId = [...evidenceLossMissionIds].sort()[0]
      reason = missionId === undefined
        ? 'renderer_pending_capacity_exhausted'
        : evidenceLossReasonByMission.get(missionId) ?? 'renderer_pending_capacity_exhausted'
    }
    dependencies.applyEvidenceHealth({
      state,
      reason,
      pendingCount: Math.max(summed.pendingCount, rendererPendingCount),
      corruptCount: summed.corruptCount,
      conflictCount: summed.conflictCount,
      rejectedCount: Math.max(summed.rejectedCount, rendererPendingCount),
      affectedDeviceCount: Math.max(summed.affectedDeviceCount, rendererPendingDeviceCount),
      conflictDeviceIds,
    })
  }

  /** Revokes completeness in the same turn that evidence enters renderer memory. */
  function publishRendererPendingHealth(): void {
    const existing = dependencies.readEvidenceHealth?.()
    publishAggregateHealth(existing?.state === 'healthy' ? undefined : existing)
  }

  /** Keeps delayed hydration for a finalized mission outside the live aggregate. */
  function applyMissionHealth(missionId: string, health: IngestEvidenceHealth): void {
    if (finalizationPhaseByMission.get(missionId) === 'finalized') {
      finalizedHealthByMission.set(missionId, health)
      publishAggregateHealth()
      return
    }
    publishEvidenceHealth(missionId, health)
    if (needsHealthRefresh(health)) scheduleHealthRefresh(missionId, retryDelayMs)
  }

  /**
   * Brings main's durable pending marker in line with what this renderer
   * holds, one write at a time per mission. A failed write is shown as a
   * critical evidence warning and retried; it is never read as "nothing held".
   */
  function syncPendingMarker(missionId: string): void {
    const setPending = dependencies.missionStore.setRendererEvidencePending
    if (setPending === undefined) return
    const previous = pendingMarkerSyncByMission.get(missionId) ?? Promise.resolve()
    const sync = previous.then(async () => {
      const pending = hasPendingMission(missionId) ||
        [...unplacedHistoryReplies].some((reply) => reply.missionId === missionId)
      const durable = pendingMarkerDurableByMission.get(missionId)
      if (durable === pending || (durable === undefined && !pending)) {
        // Nothing to write: any earlier marker failure no longer matters.
        if (pendingMarkerFailedMissionIds.delete(missionId) && !disposed) publishAggregateHealth()
        return
      }
      await setPending({ mission_id: missionId, pending })
      pendingMarkerDurableByMission.set(missionId, pending)
      if (pendingMarkerFailedMissionIds.delete(missionId) && !disposed) publishAggregateHealth()
    }).catch(() => {
      if (disposed) return
      pendingMarkerFailedMissionIds.add(missionId)
      publishAggregateHealth()
      setTimeoutFn(() => syncPendingMarker(missionId), retryDelayMs)
    })
    pendingMarkerSyncByMission.set(missionId, sync)
    void sync.finally(() => {
      if (pendingMarkerSyncByMission.get(missionId) === sync) {
        pendingMarkerSyncByMission.delete(missionId)
      }
    })
  }

  /** Returns whether the renderer still owns evidence for one mission. */
  function hasPendingMission(missionId: string): boolean {
    return [...pendingByMissionAndAnomaly.values()].some(
      (entry) => entry.missionId === missionId,
    )
  }

  return {
    applyMissionHealth,
    beginMissionObservation,
    dispose,
    flushMission,
    record,
    recordEvidence,
    recordEvidenceAndFlush,
    recordHistoryEvidence,
    recordMissionEvidenceLoss,
    registerMissionObservationSettler,
    reopenMissionEvidenceAfterUnlock,
    runWithMissionFinishFence,
    runWithMissionFinalizationFence,
  }
}

/** Returns whether main is still settling evidence that this window no longer holds. */
function needsHealthRefresh(health: IngestEvidenceHealth): boolean {
  return health.pendingCount > 0 || health.reason === 'outbox_removal_failed'
}

/** Creates the renderer-side critical state for one unrepresented observation. */
function createEvidenceLossHealth(reason: IngestEvidenceLossReason): IngestEvidenceHealth {
  return {
    state: 'critical',
    reason,
    pendingCount: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS,
    corruptCount: 0,
    conflictCount: 0,
    rejectedCount: 0,
    affectedDeviceCount: 0,
    conflictDeviceIds: [],
  }
}

/** Creates a collision-free in-memory identity without placing evidence in logs. */
function createPendingKey(missionId: string, anomalyKey: string): string {
  return `${missionId.length}:${missionId}${anomalyKey}`
}

/** Removes renderer-only mission grouping from one IPC transport envelope. */
function toTransportEnvelope(
  pending: PendingRejectionEnvelope,
): IngestRejectionEnvelope {
  return {
    deliveryId: pending.deliveryId,
    anomalyKey: pending.anomalyKey,
    deviceId: pending.deviceId,
    sourcePositionId: pending.sourcePositionId,
    reasonClass: pending.reasonClass,
    receivedAt: pending.receivedAt,
    canonicalEvidence: pending.canonicalEvidence,
  }
}
