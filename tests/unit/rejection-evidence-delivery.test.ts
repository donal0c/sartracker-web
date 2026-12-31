import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import * as cuts from '../../src/features/tracking/suspect-fixes'

import {
  REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS,
  REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS,
  createRejectionEvidenceDelivery,
} from '../../src/features/tracking/rejection-evidence-delivery'
import type { CurrentPositionRejection } from '../../src/features/tracking/ingest-health'
import { attributeRejectionsToRequest } from '../../src/features/tracking/rejected-position-evidence'
import { useMissionStore } from '../../src/features/mission/mission-store'

describe('rejection evidence delivery [DON-268]', () => {
  it('tracks a deferred cut after custody acknowledgement independently of other deliveries [DON-400]', async () => {
    let projected!: (event: { missionId: string; changeSeq: number; projectedRejectionId?: string }) => void
    const unsubscribe = vi.fn()
    const confirmation = vi.spyOn(cuts, 'confirmSuspectCoverage')
    const recordIngestRejections = vi.fn().mockResolvedValue({
      acknowledgedDeliveryIds: ['delivery-1', 'delivery-2'], health: degraded(),
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections }, applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
      createDeliveryId: (_missionId, _key, index) => `delivery-${index}`,
      subscribeProjection: listener => { projected = listener; return unsubscribe },
    })
    try {
      delivery.record(['a', 'b'].map(deviceId => ({ ...createRejection(deviceId), deviceId,
        reason: 'suspect_zero_pair' as const, canonicalEvidence: { fix_time: '2026-09-01T10:00:00Z' } })), observation('mission-1'))
      await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())
      projected({ missionId: 'other', changeSeq: 2, projectedRejectionId: 'delivery-1' })
      projected({ missionId: 'mission-1', changeSeq: 3 })
      expect(confirmation).not.toHaveBeenCalled()
      projected({ missionId: 'mission-1', changeSeq: 4, projectedRejectionId: 'delivery-1' })
      projected({ missionId: 'mission-1', changeSeq: 5, projectedRejectionId: 'delivery-2' })
      projected({ missionId: 'mission-1', changeSeq: 5, projectedRejectionId: 'delivery-2' })
      const time = Date.parse('2026-09-01T10:00:00Z')
      expect(confirmation.mock.calls).toEqual([
        ['mission-1', 4, [{ deviceId: 'a', time }]], ['mission-1', 5, [{ deviceId: 'b', time }]],
      ])
    } finally { confirmation.mockRestore(); await delivery.dispose() }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })
  it('tells main durably when it starts and stops holding a mission\'s evidence [DON-318]', async () => {
    const calls: string[] = []
    let releaseDelivery: (() => void) | undefined
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        setRendererEvidencePending: vi.fn(async (input) => {
          calls.push(`pending:${input.mission_id}:${input.pending}`)
        }),
        recordIngestRejections: vi.fn(async (input) => {
          await new Promise<void>((resolve) => { releaseDelivery = resolve })
          calls.push('delivered')
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })

    delivery.record([createRejection('source:held')], observation('mission-1'))
    await vi.waitFor(() => expect(calls).toEqual(['pending:mission-1:true']))
    await vi.waitFor(() => expect(releaseDelivery).toBeTypeOf('function'))
    releaseDelivery?.()
    await delivery.flushMission('mission-1')
    await vi.waitFor(() => expect(calls).toEqual([
      'pending:mission-1:true',
      'delivered',
      'pending:mission-1:false',
    ]))
  })

  it('re-reads health until saved evidence has left the outbox [audit P4]', async () => {
    const applyEvidenceHealth = vi.fn()
    const getIngestEvidenceHealth = vi.fn()
      .mockResolvedValueOnce({ ...degraded(), pendingCount: 1 })
      .mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue(healthy())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: { ...degraded(), pendingCount: 2 },
        })),
        getIngestEvidenceHealth,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      retryDelayMs: 1,
    })
    delivery.record([createRejection('source:busy')], observation('mission-1'))
    await vi.waitFor(() => expect(applyEvidenceHealth)
      .toHaveBeenLastCalledWith(expect.objectContaining({ state: 'healthy', pendingCount: 0 })))
    expect(getIngestEvidenceHealth.mock.calls).toEqual([['mission-1'], ['mission-1'], ['mission-1']])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getIngestEvidenceHealth).toHaveBeenCalledTimes(3)
    await delivery.dispose()
  })

  it('warns that evidence health is unavailable when a pending re-read fails, until it recovers [audit P4]', async () => {
    const applyEvidenceHealth = vi.fn()
    let readable = false
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: { ...degraded(), pendingCount: 2, corruptCount: 1 },
        })),
        getIngestEvidenceHealth: vi.fn(async () => {
          if (!readable) throw new Error('store unavailable')
          return healthy()
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      retryDelayMs: 1,
    })
    delivery.record([createRejection('source:busy')], observation('mission-1'))
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'evidence_delivery_unavailable', pendingCount: 2, corruptCount: 1,
    })))
    readable = true
    await vi.waitFor(() => expect(applyEvidenceHealth)
      .toHaveBeenLastCalledWith(expect.objectContaining({ state: 'healthy', pendingCount: 0 })))
    await delivery.dispose()
  })

  it('stops re-reading health for a finalized mission even when the reads fail [audit P4]', async () => {
    let failRead: () => void = () => undefined
    const getIngestEvidenceHealth = vi.fn(() => new Promise<never>((_resolve, reject) => {
      failRead = () => { reject(new Error('store unavailable')) }
    }))
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: { ...degraded(), pendingCount: 1 },
        })),
        getIngestEvidenceHealth,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      retryDelayMs: 1,
    })
    delivery.record([createRejection('source:busy')], observation('mission-1'))
    await vi.waitFor(() => expect(getIngestEvidenceHealth).toHaveBeenCalledOnce())
    await delivery.runWithMissionFinalizationFence('mission-1', async () => undefined)
    failRead()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(getIngestEvidenceHealth).toHaveBeenCalledOnce()
    await delivery.dispose()
  })

  it('starts no health re-read once disposal has begun [audit P4]', async () => {
    const getIngestEvidenceHealth = vi.fn(async () => healthy())
    let releaseMarker: () => void = () => undefined
    const markerHeld = new Promise<void>((resolve) => { releaseMarker = resolve })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: { ...degraded(), pendingCount: 1 },
        })),
        setRendererEvidencePending: vi.fn(() => markerHeld),
        getIngestEvidenceHealth,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      retryDelayMs: 20,
    })
    delivery.record([createRejection('source:busy')], observation('mission-1'))
    await delivery.flushMission('mission-1')
    const disposed = delivery.dispose()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(getIngestEvidenceHealth).not.toHaveBeenCalled()
    releaseMarker()
    await disposed
  })

  it('never writes a marker when nothing was held [DON-318]', async () => {
    const setRendererEvidencePending = vi.fn(async () => undefined)
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        setRendererEvidencePending,
        recordIngestRejections: vi.fn(async () => ({ acknowledgedDeliveryIds: [], health: healthy() })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    delivery.record([], observation('mission-1'))
    await delivery.flushMission('mission-1')
    await delivery.dispose()
    expect(setRendererEvidencePending).not.toHaveBeenCalled()
  })

  it('shows a critical warning and retries when the pending marker cannot be written [DON-318]', async () => {
    const applyEvidenceHealth = vi.fn()
    const timers: (() => void)[] = []
    const setRendererEvidencePending = vi.fn()
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue(undefined)
    let releaseDelivery: (() => void) | undefined
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        setRendererEvidencePending,
        recordIngestRejections: vi.fn(async (input) => {
          await new Promise<void>((resolve) => { releaseDelivery = resolve })
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      setTimeout: ((listener: () => void) => {
        timers.push(listener)
        return timers.length
      }) as unknown as typeof globalThis.setTimeout,
      clearTimeout: vi.fn() as unknown as typeof globalThis.clearTimeout,
    })

    delivery.record([createRejection('source:held')], observation('mission-1'))
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'critical', reason: 'evidence_delivery_unavailable' }),
    ))
    timers.splice(0).forEach((listener) => listener())
    await vi.waitFor(() => expect(setRendererEvidencePending).toHaveBeenCalledTimes(2))
    expect(setRendererEvidencePending).toHaveBeenLastCalledWith({ mission_id: 'mission-1', pending: true })
    releaseDelivery?.()
  })

  it('clears its own marker warning when a failed marker write later succeeds [DON-318]', async () => {
    const applyEvidenceHealth = vi.fn()
    const timers: (() => void)[] = []
    const setRendererEvidencePending = vi.fn()
      .mockResolvedValueOnce(undefined) // pending: true
      .mockRejectedValueOnce(new Error('disk unavailable')) // pending: false fails
      .mockResolvedValue(undefined) // retry succeeds
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        setRendererEvidencePending,
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: healthy(),
        })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      setTimeout: ((listener: () => void) => {
        timers.push(listener)
        return timers.length
      }) as unknown as typeof globalThis.setTimeout,
      clearTimeout: vi.fn() as unknown as typeof globalThis.clearTimeout,
    })

    delivery.record([createRejection('source:held')], observation('mission-1'))
    await delivery.flushMission('mission-1')
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'critical', reason: 'evidence_delivery_unavailable' }),
    ))
    timers.splice(0).forEach((listener) => listener())
    await vi.waitFor(() => expect(setRendererEvidencePending).toHaveBeenCalledTimes(3))
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'healthy', reason: null }),
    ))
  })

  it('clears the marker warning when evidence is delivered before a failed first marker write is retried [DON-318]', async () => {
    const applyEvidenceHealth = vi.fn()
    const timers: (() => void)[] = []
    const setRendererEvidencePending = vi.fn()
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValue(undefined)
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        setRendererEvidencePending,
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: healthy(),
        })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      setTimeout: ((listener: () => void) => {
        timers.push(listener)
        return timers.length
      }) as unknown as typeof globalThis.setTimeout,
      clearTimeout: vi.fn() as unknown as typeof globalThis.clearTimeout,
    })

    delivery.record([createRejection('source:held')], observation('mission-1'))
    await delivery.flushMission('mission-1')
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'critical', reason: 'evidence_delivery_unavailable' }),
    ))
    // Delivered before any retry: nothing is held, so the warning clears.
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'healthy', reason: null, pendingCount: 0 }),
    ))
    timers.splice(0).forEach((listener) => listener())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'healthy', reason: null, pendingCount: 0 }),
    )
  })

  it('drains more than one batch at Finish, accepts finished-mission evidence, then finalizes', async () => {
    const persisted: string[] = []
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => {
          persisted.push(...input.rejections.map((entry) => entry.anomalyKey))
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const rejections = Array.from(
      { length: REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS + 1 },
      (_, index) => createRejection(`source:finish-${index}`),
    )
    delivery.record(rejections, observation('mission-1'))

    await expect(delivery.runWithMissionFinishFence(
      'mission-1',
      async () => 'finished',
    )).resolves.toBe('finished')
    expect(persisted).toHaveLength(REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS + 1)
    expect(() => delivery.record(
      [createRejection('source:after-finish')],
      observation('mission-1'),
    )).not.toThrow()
    await expect(delivery.runWithMissionFinalizationFence(
      'mission-1',
      async () => 'finalized',
    )).resolves.toBe('finalized')
    expect(persisted).toHaveLength(REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS + 2)
  })

  it('waits for an in-flight accepted observation before the durable Finish transition', async () => {
    const persisted: string[] = []
    const finishMission = vi.fn().mockResolvedValue('finished')
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => {
          persisted.push(...input.rejections.map((entry) => entry.anomalyKey))
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const missionObservation = delivery.beginMissionObservation('mission-1')
    const finish = delivery.runWithMissionFinishFence(
      'mission-1',
      finishMission,
    )
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(finishMission).not.toHaveBeenCalled()
    delivery.record(
      [createRejection('source:accepted-observation-rejection')],
      observation(missionObservation.missionId ?? 'mission-1'),
    )
    missionObservation.complete()

    await expect(finish).resolves.toBe('finished')
    expect(persisted).toContain('source:accepted-observation-rejection')
    expect(finishMission).toHaveBeenCalledOnce()
  })

  it('asks the registered deferred-evidence owner to settle before waiting on Finish observations', async () => {
    const settleMissionObservations = vi.fn().mockRejectedValue(
      new Error('Participant scope is still loading; retry Finish once participants are available.'),
    )
    const finishMission = vi.fn().mockResolvedValue('finished')
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections: vi.fn() },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const unregister = delivery.registerMissionObservationSettler(settleMissionObservations)

    await expect(delivery.runWithMissionFinishFence('mission-1', finishMission))
      .rejects.toThrow(/participant scope.*retry Finish/iu)
    expect(settleMissionObservations).toHaveBeenCalledWith('mission-1')
    expect(finishMission).not.toHaveBeenCalled()
    unregister()
  })

  it('blocks Finish when accepted mission evidence loss cannot be durably marked', async () => {
    const finishMission = vi.fn().mockResolvedValue('finished')
    const recordIngestEvidenceLoss = vi.fn().mockRejectedValue(
      new Error('loss marker unavailable'),
    )
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(),
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })

    await expect(delivery.recordMissionEvidenceLoss(
      'mission-1',
      'mission_persistence_failed',
    )).rejects.toThrow('loss marker unavailable')
    await expect(delivery.runWithMissionFinishFence(
      'mission-1',
      finishMission,
    )).rejects.toThrow('loss marker unavailable')
    expect(finishMission).not.toHaveBeenCalled()
    expect(recordIngestEvidenceLoss).toHaveBeenCalledTimes(2)
  })

  it('waits for an in-flight mission observation before finalization seals evidence intake', async () => {
    const persisted: string[] = []
    const finalizeMission = vi.fn().mockResolvedValue('finalized')
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => {
          persisted.push(...input.rejections.map((entry) => entry.anomalyKey))
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const missionObservation = delivery.beginMissionObservation('mission-1')

    const finalization = delivery.runWithMissionFinalizationFence(
      'mission-1',
      finalizeMission,
    )
    await Promise.resolve()
    expect(finalizeMission).not.toHaveBeenCalled()

    delivery.record(
      [createRejection('source:in-flight-before-finalize')],
      observation(missionObservation.missionId ?? 'mission-1'),
    )
    missionObservation.complete()

    await expect(finalization).resolves.toBe('finalized')
    expect(persisted).toEqual(['source:in-flight-before-finalize'])
    expect(finalizeMission).toHaveBeenCalledOnce()
  })

  it('keeps the mission active and reopens acceptance when Finish cannot drain evidence', async () => {
    const finishMission = vi.fn().mockResolvedValue('finished')
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async () => ({
          acknowledgedDeliveryIds: [],
          health: degraded(),
        })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    delivery.record([createRejection('source:blocked-finish')], observation('mission-1'))

    await expect(delivery.runWithMissionFinishFence(
      'mission-1',
      finishMission,
    )).rejects.toThrow(/could not be persisted/iu)
    expect(finishMission).not.toHaveBeenCalled()
    expect(() => delivery.record(
      [createRejection('source:finish-retry')],
      observation('mission-1'),
    )).not.toThrow()
  })

  it('seals mission observation acceptance while finalization is in progress', async () => {
    const persisted: string[] = []
    let releaseFinalization: (() => void) | undefined
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => {
          persisted.push(...input.rejections.map((entry) => entry.anomalyKey))
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    delivery.record([createRejection('source:before')], observation('mission-1'))

    const finalization = delivery.runWithMissionFinalizationFence(
      'mission-1',
      () => new Promise<string>((resolve) => {
        releaseFinalization = () => resolve('finalized')
      }),
    )
    await vi.waitFor(() => expect(releaseFinalization).toBeTypeOf('function'))
    expect(persisted).toEqual(['source:before'])

    expect(() => delivery.record(
      [createRejection('source:during')],
      observation('mission-1'),
    )).toThrow(/acceptance.*sealed/iu)
    expect(persisted).toEqual(['source:before'])

    releaseFinalization?.()
    await expect(finalization).resolves.toBe('finalized')
  })

  it('publishes current rejection health synchronously and delivers unique evidence asynchronously', async () => {
    const sequence: string[] = []
    const recordIngestRejections = vi.fn(async () => {
      sequence.push('persisted')
      return {
        acknowledgedDeliveryIds: ['delivery-1'],
        health: healthy(),
      }
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections,
      },
      applyRejections: () => sequence.push('visible'),
      applyEvidenceHealth: vi.fn(),
      createDeliveryId: () => 'delivery-1',
    })
    const rejection = createRejection('source:123')

    delivery.record([rejection, rejection], observation('mission-1'))
    sequence.push('returned')

    expect(sequence.slice(0, 2)).toEqual(['visible', 'returned'])
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(1))
    expect(recordIngestRejections).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      rejections: [expect.objectContaining({
        deliveryId: 'delivery-1',
        anomalyKey: 'source:123',
      })],
    })
  })

  it('persists breadcrumb rejection evidence without replacing current-position health [DON-267]', async () => {
    const applyRejections = vi.fn()
    const recordIngestRejections = vi.fn(async (input) => ({
      acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
      health: healthy(),
    }))
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections },
      applyRejections,
      applyEvidenceHealth: vi.fn(),
    })

    delivery.recordEvidence(
      [createRejection('source:history-rejected')],
      observation('mission-1'),
    )

    expect(applyRejections).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      rejections: [expect.objectContaining({
        anomalyKey: 'source:history-rejected',
      })],
    }))
  })

  it('blocks completeness synchronously while rejected evidence is still renderer-held', async () => {
    let acknowledge: ((value: {
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }) => void) | undefined
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: () => new Promise((resolve) => {
          acknowledge = resolve
        }),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      createDeliveryId: () => 'delivery-1',
    })

    delivery.record([createRejection('source:pending')], observation('mission-1'))

    expect(applyEvidenceHealth).toHaveBeenCalledWith(expect.objectContaining({
      state: 'degraded',
      reason: 'renderer_evidence_pending',
      pendingCount: 1,
    }))
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'))
    acknowledge?.({ acknowledgedDeliveryIds: ['delivery-1'], health: healthy() })
    await vi.waitFor(() => expect(applyEvidenceHealth).toHaveBeenLastCalledWith(healthy()))
  })

  it('never downgrades an existing critical evidence failure while renderer evidence is pending', () => {
    const criticalHealth = {
      ...healthy(),
      state: 'critical' as const,
      reason: 'outbox_corrupt_record',
      corruptCount: 1,
    }
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async () => new Promise(() => undefined),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      readEvidenceHealth: () => criticalHealth,
    })

    delivery.record([createRejection('source:pending')], observation('mission-1'))

    expect(applyEvidenceHealth).toHaveBeenCalledWith(expect.objectContaining({
      state: 'critical',
      reason: 'outbox_corrupt_record',
      corruptCount: 1,
      pendingCount: 1,
    }))
  })

  it('does not let one mission acknowledgement clear another mission pending warning', async () => {
    const acknowledgements = new Map<string, (value: {
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }) => void>()
    const recordIngestRejections = vi.fn((input: {
      readonly mission_id: string
      readonly rejections: readonly { readonly deliveryId: string }[]
    }) => new Promise<{
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }>((resolve) => {
      acknowledgements.set(input.mission_id, resolve)
    }))
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      createDeliveryId: (missionId) => `delivery-${missionId}`,
    })

    delivery.record([createRejection('source:a')], observation('mission-a'))
    await vi.waitFor(() => expect(acknowledgements.has('mission-a')).toBe(true))
    delivery.record([createRejection('source:b')], observation('mission-b'))
    acknowledgements.get('mission-a')?.({
      acknowledgedDeliveryIds: ['delivery-mission-a'],
      health: healthy(),
    })
    await vi.waitFor(() => expect(acknowledgements.has('mission-b')).toBe(true))

    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'degraded',
      reason: 'renderer_evidence_pending',
      pendingCount: 1,
    }))

    acknowledgements.get('mission-b')?.({
      acknowledgedDeliveryIds: ['delivery-mission-b'],
      health: healthy(),
    })
  })

  it('does not let one mission healthy ACK clear another mission durable critical health', async () => {
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: input.mission_id === 'mission-b'
            ? {
                ...healthy(),
                state: 'critical' as const,
                reason: 'outbox_corrupt_record',
                corruptCount: 1,
              }
            : healthy(),
        })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      createDeliveryId: (missionId) => `delivery-${missionId}`,
    })

    delivery.record([createRejection('source:b')], observation('mission-b'))
    await delivery.flushMission('mission-b')
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'outbox_corrupt_record', corruptCount: 1,
    }))

    delivery.record([createRejection('source:a')], observation('mission-a'))
    await delivery.flushMission('mission-a')

    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'outbox_corrupt_record', corruptCount: 1,
    }))
  })

  it('retires finalized mission health before publishing a later mission aggregate', async () => {
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: input.mission_id === 'mission-finalized'
            ? {
                ...healthy(),
                state: 'critical' as const,
                reason: 'outbox_corrupt_record',
                corruptCount: 1,
              }
            : healthy(),
        })),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      createDeliveryId: (missionId) => `delivery-${missionId}`,
    })

    delivery.record(
      [createRejection('source:finalized')],
      observation('mission-finalized'),
    )
    await delivery.flushMission('mission-finalized')
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'outbox_corrupt_record',
    }))
    await delivery.runWithMissionFinalizationFence(
      'mission-finalized',
      async () => 'finalized',
    )

    delivery.record([createRejection('source:active')], observation('mission-active'))
    await delivery.flushMission('mission-active')

    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(healthy())

    delivery.reopenMissionEvidenceAfterUnlock('mission-finalized')
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'outbox_corrupt_record', corruptCount: 1,
    }))
  })

  it('does not resurrect finalized mission health when delayed hydration arrives', async () => {
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(),
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
    })
    await delivery.runWithMissionFinalizationFence(
      'mission-finalized',
      async () => 'finalized',
    )

    delivery.applyMissionHealth('mission-finalized', {
      ...healthy(),
      state: 'critical',
      reason: 'outbox_corrupt_record',
      corruptCount: 1,
    })
    delivery.applyMissionHealth('mission-active', healthy())

    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(healthy())

    delivery.reopenMissionEvidenceAfterUnlock('mission-finalized')
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'critical', reason: 'outbox_corrupt_record', corruptCount: 1,
    }))
  })

  it('keeps unacknowledged unique evidence bounded and retries it on the next poll', async () => {
    const recordIngestRejections = vi
      .fn()
      .mockResolvedValueOnce({ acknowledgedDeliveryIds: [], health: degraded() })
      .mockResolvedValueOnce({ acknowledgedDeliveryIds: ['delivery-1'], health: healthy() })
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
      createDeliveryId: () => 'delivery-1',
    })

    delivery.record([createRejection('source:123')], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(1))
    delivery.record([], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(2))

    expect(recordIngestRejections.mock.calls[1]?.[0].rejections).toEqual([
      expect.objectContaining({ deliveryId: 'delivery-1' }),
    ])
    expect(applyEvidenceHealth).toHaveBeenLastCalledWith(healthy())
  })

  it('does not restage an acknowledged anomaly when the source row is retrieved again', async () => {
    const calls: string[] = []
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          calls.push(input.rejections[0]?.deliveryId ?? '')
          return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
        },
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })

    delivery.record([createRejection('source:123')], observation('mission-1'))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    delivery.record([createRejection('source:123')], observation('mission-1'))
    await vi.waitFor(() => expect(calls).toHaveLength(1))

    expect(calls).toEqual([expect.any(String)])
  })

  it('delivers a unique-evidence storm in bounded batches without dropping records', async () => {
    const deliveredIds: string[] = []
    const recordIngestRejections = vi.fn(async (input: {
      readonly rejections: readonly { readonly deliveryId: string }[]
    }) => {
      deliveredIds.push(...input.rejections.map((entry) => entry.deliveryId))
      return {
        acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
        health: healthy(),
      }
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      createDeliveryId: (_missionId, _anomalyKey, index) => `delivery-${index}`,
    })
    const rejections = Array.from(
      { length: REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS + 1 },
      (_, index) => createRejection(`content:${index}`),
    )

    delivery.record(rejections, observation('mission-1'))

    await vi.waitFor(() => expect(deliveredIds).toHaveLength(rejections.length))
    expect(recordIngestRejections.mock.calls.every(
      ([input]) => input.rejections.length <= REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS,
    )).toBe(true)
  })

  it('bounds renderer memory and durably marks evidence loss before refusing overflow', async () => {
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue({
      ...healthy(),
      state: 'critical',
      reason: 'renderer_pending_capacity_exhausted',
    })
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async () => new Promise(() => undefined),
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
    })
    const rejections = Array.from(
      { length: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS + 1 },
      (_unused, index) => createRejection(`content:${index}`),
    )

    delivery.record(rejections, observation('mission-1'))

    await vi.waitFor(() => expect(recordIngestEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      reason: 'renderer_pending_capacity_exhausted',
    }))
    expect(applyEvidenceHealth).toHaveBeenCalledWith(expect.objectContaining({
      state: 'critical',
      reason: 'renderer_pending_capacity_exhausted',
      pendingCount: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS,
    }))
  })

  it('saves a history burst larger than the buffer in turn, with none counted as lost [DON-464]', async () => {
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const recordIngestRejections = vi.fn(async (input: {
      readonly rejections: readonly { readonly deliveryId: string; readonly anomalyKey: string }[]
    }) => {
      for (const entry of input.rejections) recorded.add(entry.anomalyKey)
      return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections, recordIngestEvidenceLoss },
      applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
    })
    const count = REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS + 1_000
    const burst = Array.from({ length: count }, (_unused, index) => createRejection(`burst:${index}`))

    await delivery.recordHistoryEvidence(burst, observation('mission-1'))
    await vi.waitFor(() => expect(recorded.size).toBe(count))

    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    // One write per 256 rows: waiting for room adds no extra writes.
    expect(recordIngestRejections).toHaveBeenCalledTimes(
      Math.ceil(count / REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS),
    )
    await delivery.dispose()
  })

  it('accounts for every row of a history burst storage refuses, before Finish can pass [DON-464]', async () => {
    let storageWorks = false
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn(async () => {
      if (!storageWorks) throw new Error('evidence storage unavailable')
      return capacityFailure()
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          if (!storageWorks) throw new Error('evidence storage unavailable')
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
    })
    const burst = Array.from({ length: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS + 1 },
      (_unused, index) => createRejection(`burst:${index}`))

    // The reply is accepted, so its good fixes are not held back by the outage.
    await delivery.recordHistoryEvidence(burst, observation('mission-1'))
    const finish = vi.fn().mockResolvedValue(undefined)
    await expect(delivery.runWithMissionFinishFence('mission-1', finish)).rejects.toThrow()
    expect(finish).not.toHaveBeenCalled()

    storageWorks = true
    recordIngestEvidenceLoss.mockClear()
    await delivery.runWithMissionFinishFence('mission-1', async () => {
      // The one row that never fitted is a durable loss before Finish runs.
      expect(recorded.size).toBe(REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS)
      await expect(recordIngestEvidenceLoss.mock.results[0]?.value).resolves.toEqual(capacityFailure())
      await finish()
    })
    expect(finish).toHaveBeenCalledOnce()
    expect(recordIngestEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-1', reason: 'renderer_pending_capacity_exhausted',
    })
    await delivery.dispose()
  })

  it('cuts the trail for a 0,0 fix late in a burst before storage answers [DON-464]', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const mission = { id: 'mission-late-cut' } as NonNullable<ReturnType<typeof useMissionStore.getState>['currentMission']>
    useMissionStore.setState({ currentMission: mission })
    /** Reads the live cuts through the hook the map uses. */
    let cutDevices: readonly (readonly [string, number | null])[] = []
    const root = createRoot(document.createElement('div'))
    const Probe = () => {
      cutDevices = (cuts.useSuspectFixes(mission.id) ?? []).map(({ deviceId, time }) => [deviceId, time] as const)
      return null
    }
    let answerStorage = (): void => undefined
    const storageHeld = new Promise<void>((resolve) => { answerStorage = resolve })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          await storageHeld
          return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
        },
        recordIngestEvidenceLoss: vi.fn().mockResolvedValue(capacityFailure()),
      },
      applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
    })
    const zero = { ...createRejection('burst:zero'), reason: 'suspect_zero_pair' as const }
    // The last two rows are past the buffer: this tracker's own, and one naming another tracker.
    const burst = attributeRejectionsToRequest([
      ...Array.from({ length: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS },
        (_unused, index) => createRejection(`burst:${index}`)),
      zero,
      { ...zero, deviceId: 'tracker-2', anomalyKey: 'burst:other' },
    ], 'tracker-1')

    try {
      await act(async () => { root.render(createElement(Probe)) })
      let saving: Promise<void> | undefined
      act(() => { saving = delivery.recordHistoryEvidence(burst, observation(mission.id)) })
      expect(cutDevices.map(([deviceId]) => deviceId)).toEqual(['tracker-1'])
      answerStorage()
      await act(async () => { await saving })
      expect(cutDevices).toHaveLength(1)
    } finally {
      answerStorage()
      await delivery.dispose()
      act(() => { root.unmount() })
      useMissionStore.setState(useMissionStore.getInitialState())
      vi.unstubAllGlobals()
    }
  })

  it('leaves room for current positions while a history burst waits for storage [DON-464]', async () => {
    const answers: (() => void)[] = []
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          await new Promise<void>((resolve) => { answers.push(resolve) })
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
    })
    const burst = Array.from({ length: 4_500 }, (_unused, index) => createRejection(`burst:${index}`))
    let saved = false
    const saving = delivery.recordHistoryEvidence(burst, observation('mission-1')).then(() => { saved = true })

    // A current position is refused before every storage answer of the burst.
    let currentCount = 0
    while (!saved) {
      delivery.record([createRejection(`current:${currentCount}`)], observation('mission-1'))
      currentCount += 1
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0))
      answers.shift()?.()
      await new Promise((resolve) => { setTimeout(resolve, 0) })
    }
    await saving
    const draining = delivery.dispose()
    const drain = setInterval(() => answers.shift()?.(), 0)
    await draining
    clearInterval(drain)

    expect(currentCount).toBeGreaterThan(1)
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    expect(recorded.size).toBe(burst.length + currentCount)
  })

  it('marks a waiting history burst as pending until its last row is saved, behind another mission [DON-464]', async () => {
    const answers: (() => void)[] = []
    const events: string[] = []
    let savedForSecond = 0
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          await new Promise<void>((resolve) => { answers.push(resolve) })
          if (input.mission_id === 'mission-2') savedForSecond += input.rejections.length
          return { acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId), health: healthy() }
        },
        recordIngestEvidenceLoss: vi.fn().mockResolvedValue(capacityFailure()),
        setRendererEvidencePending: async ({ mission_id, pending }) => {
          if (mission_id === 'mission-2') events.push(`${String(pending)} after ${savedForSecond}`)
        },
      },
      applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
    })
    // The first mission leaves no room for a whole batch of the second.
    delivery.recordEvidence(Array.from({ length: 1_900 },
      (_unused, index) => createRejection(`first:${index}`)), observation('mission-1'))
    const saving = delivery.recordHistoryEvidence(Array.from({ length: 4_500 },
      (_unused, index) => createRejection(`second:${index}`)), observation('mission-2'))
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    expect(events).toEqual(['true after 0'])

    const answering = setInterval(() => answers.shift()?.(), 0)
    try {
      await saving
      await delivery.dispose()
    } finally {
      clearInterval(answering)
    }
    expect(events).toEqual(['true after 0', 'false after 4500'])
  })

  it('makes room in a nearly full buffer instead of losing awaited evidence [audit B13]', async () => {
    let storageWorks = false
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          if (!storageWorks) throw new Error('evidence storage unavailable')
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    // Ordinary polling already holds 4,000 rows when backfill submits 256.
    delivery.recordEvidence(Array.from({ length: 4_000 }, (_unused, index) =>
      createRejection(`poll:${index}`)), observation('mission-1'))
    const awaited = Array.from({ length: 256 }, (_unused, index) => createRejection(`backfill:${index}`))

    await expect(delivery.recordEvidenceAndFlush(awaited, observation('mission-1'))).rejects.toThrow()
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()

    storageWorks = true
    await delivery.recordEvidenceAndFlush(awaited, observation('mission-1'))
    expect(awaited.every((row) => recorded.has(row.anomalyKey!))).toBe(true)
    expect(recorded.size).toBe(4_256)
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    await delivery.dispose()
  })

  it('records awaited evidence although another mission\'s stuck rows are first in the buffer [audit B13]', async () => {
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          if (input.mission_id === 'mission-stuck') throw new Error('mission cannot be written')
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    delivery.recordEvidence([createRejection('stuck')], observation('mission-stuck'))
    delivery.recordEvidence(Array.from({ length: 4_000 }, (_unused, index) =>
      createRejection(`poll:${index}`)), observation('mission-1'))
    const awaited = Array.from({ length: 256 }, (_unused, index) => createRejection(`backfill:${index}`))

    await vi.waitFor(() => delivery.recordEvidenceAndFlush(awaited, observation('mission-1')))

    expect(awaited.every((row) => recorded.has(row.anomalyKey!))).toBe(true)
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
  })

  it('leaves polling its whole buffer while awaited evidence is being written [audit B13]', async () => {
    let releaseFirstWrite = (): void => undefined
    const firstWrite = new Promise<void>((resolve) => { releaseFirstWrite = resolve })
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          await firstWrite
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const awaited = delivery.recordEvidenceAndFlush(
      Array.from({ length: 256 }, (_unused, index) => createRejection(`backfill:${index}`)),
      observation('mission-1'),
    )
    // As many rows as polling could hold before backfill shared the buffer.
    delivery.recordEvidence(Array.from({ length: 4_096 }, (_unused, index) =>
      createRejection(`poll:${index}`)), observation('mission-1'))
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()

    releaseFirstWrite()
    await awaited
    await delivery.flushMission('mission-1')
    expect(recorded.size).toBe(4_352)
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    await delivery.dispose()
  })

  it('records awaited evidence while another mission\'s awaited rows are stuck [audit B13]', async () => {
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(capacityFailure())
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          if (input.mission_id === 'mission-stuck') throw new Error('mission cannot be written')
          for (const entry of input.rejections) recorded.add(entry.anomalyKey)
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const rows = (prefix: string) =>
      Array.from({ length: 256 }, (_unused, index) => createRejection(`${prefix}:${index}`))
    await expect(delivery.recordEvidenceAndFlush(rows('stuck'), observation('mission-stuck'))).rejects.toThrow()
    // A different window of the stuck mission is refused, not dropped as saved.
    await expect(delivery.recordEvidenceAndFlush(rows('stuck-next'), observation('mission-stuck'))).rejects.toThrow()

    await delivery.recordEvidenceAndFlush(rows('next'), observation('mission-1'))
    expect(recorded.size).toBe(256)
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
  })

  it('refuses awaited evidence after teardown instead of reporting it saved [audit B13]', async () => {
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections: vi.fn() },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    await delivery.dispose()
    await expect(delivery.recordEvidenceAndFlush([createRejection('late')], observation('mission-1')))
      .rejects.toThrow(/no longer accepted/u)
  })

  it('retries a failed capacity-loss marker before Finish may complete', async () => {
    const recordIngestEvidenceLoss = vi
      .fn()
      .mockRejectedValueOnce(new Error('marker rename failed'))
      .mockResolvedValue(capacityFailure())
    const finishMission = vi.fn().mockResolvedValue('finished')
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: vi.fn(async (input) => ({
          acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
          health: healthy(),
        })),
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    delivery.record(Array.from(
      { length: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS + 1 },
      (_unused, index) => createRejection(`capacity-retry:${index}`),
    ), observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestEvidenceLoss).toHaveBeenCalledOnce())

    await expect(delivery.runWithMissionFinishFence(
      'mission-1',
      finishMission,
    )).resolves.toBe('finished')

    expect(recordIngestEvidenceLoss).toHaveBeenCalledTimes(2)
    expect(finishMission).toHaveBeenCalledOnce()
  })

  it.each(['resolve', 'reject'] as const)(
    'requires delayed capacity-loss marker %s before finalization proceeds',
    async (settlement) => {
      let resolveEvidenceLoss: ((health: ReturnType<typeof capacityFailure>) => void) | undefined
      let rejectEvidenceLoss: ((error: Error) => void) | undefined
      const evidenceLoss = new Promise<ReturnType<typeof capacityFailure>>((resolve, reject) => {
        resolveEvidenceLoss = resolve
        rejectEvidenceLoss = reject
      })
      const applyEvidenceHealth = vi.fn()
      const delivery = createRejectionEvidenceDelivery({
        missionStore: {
          recordIngestRejections: vi.fn(async (input) => ({
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          })),
          recordIngestEvidenceLoss: vi.fn().mockReturnValue(evidenceLoss),
        },
        applyRejections: vi.fn(),
        applyEvidenceHealth,
      })
      const rejections = Array.from(
        { length: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS + 1 },
        (_unused, index) => createRejection(`capacity:${index}`),
      )

      delivery.record(rejections, observation('mission-finalized'))
      const finalizeMission = vi.fn().mockResolvedValue('finalized')
      const finalization = delivery.runWithMissionFinalizationFence(
        'mission-finalized',
        finalizeMission,
      )
      await Promise.resolve()
      expect(finalizeMission).not.toHaveBeenCalled()

      if (settlement === 'resolve') {
        resolveEvidenceLoss?.(capacityFailure())
        await expect(finalization).resolves.toBe('finalized')
        expect(finalizeMission).toHaveBeenCalledOnce()
        expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
          state: 'healthy', reason: null, pendingCount: 0,
        }))
      } else {
        rejectEvidenceLoss?.(new Error('capacity marker failed'))
        await expect(finalization).rejects.toThrow('capacity marker failed')
        expect(finalizeMission).not.toHaveBeenCalled()
        expect(applyEvidenceHealth).toHaveBeenLastCalledWith(expect.objectContaining({
          state: 'critical', reason: 'renderer_pending_capacity_exhausted',
        }))
      }
    },
  )

  it('captures mission identity at observation time and never cross-deduplicates missions', async () => {
    const calls: Array<{ readonly mission_id: string; readonly deliveryId: string }> = []
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async (input) => {
          calls.push({
            mission_id: input.mission_id,
            deliveryId: input.rejections[0]?.deliveryId ?? '',
          })
          return {
            acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
            health: healthy(),
          }
        },
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const rejection = createRejection('source:123')

    delivery.record([rejection], observation('mission-a'))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    delivery.record([rejection], observation('mission-b'))
    await vi.waitFor(() => expect(calls).toHaveLength(2))

    expect(calls.map((call) => call.mission_id)).toEqual(['mission-a', 'mission-b'])
    expect(calls[0]?.deliveryId).not.toBe(calls[1]?.deliveryId)
  })

  it('backs off when an acknowledgement does not match pending evidence', async () => {
    const retryCallbacks: Array<() => void> = []
    const recordIngestRejections = vi.fn().mockResolvedValue({
      acknowledgedDeliveryIds: ['unknown-delivery'],
      health: healthy(),
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      setTimeout: ((callback: () => void) => {
        retryCallbacks.push(callback)
        return 1
      }) as unknown as typeof globalThis.setTimeout,
      clearTimeout: vi.fn(),
    })

    delivery.record([createRejection('source:123')], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(1))

    await vi.waitFor(() => expect(retryCallbacks).toHaveLength(1))
    await Promise.resolve()
    expect(recordIngestRejections).toHaveBeenCalledTimes(1)
  })

  it('does not claim mission completeness is blocked for pre-mission polling rejections', () => {
    const applyEvidenceHealth = vi.fn()
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections: vi.fn() },
      applyRejections: vi.fn(),
      applyEvidenceHealth,
    })

    delivery.record([createRejection('source:123')], {
      missionId: null,
      observedAt: '2026-08-22T10:00:00.000Z',
    })

    expect(applyEvidenceHealth).not.toHaveBeenCalled()
  })

  it('drains renderer-held evidence before disposal completes', async () => {
    let resolveDelivery: ((value: {
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }) => void) | undefined
    const recordIngestRejections = vi.fn(() => new Promise<{
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }>((resolve) => {
      resolveDelivery = resolve
    }))
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      createDeliveryId: () => 'delivery-1',
    })

    delivery.record([createRejection('source:123')], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())
    const disposal = delivery.dispose()
    let disposed = false
    void disposal.then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)

    resolveDelivery?.({ acknowledgedDeliveryIds: ['delivery-1'], health: healthy() })
    await expect(disposal).resolves.toBeUndefined()
  })

  it('drains every bounded batch before disposal completes', async () => {
    const deliveredIds: string[] = []
    let resolveFirstBatch: ((value: {
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthy>
    }) => void) | undefined
    const recordIngestRejections = vi.fn((input: {
      readonly rejections: readonly { readonly deliveryId: string }[]
    }) => {
      deliveredIds.push(...input.rejections.map((entry) => entry.deliveryId))
      const result = {
        acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
        health: healthy(),
      }
      if (recordIngestRejections.mock.calls.length === 1) {
        return new Promise<typeof result>((resolve) => {
          resolveFirstBatch = resolve
        })
      }
      return Promise.resolve(result)
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
      createDeliveryId: (_missionId, _anomalyKey, index) => `delivery-${index}`,
    })
    const rejections = Array.from(
      { length: (REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS * 2) + 1 },
      (_unused, index) => createRejection(`dispose:${index}`),
    )

    delivery.record(rejections, observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())
    const disposal = delivery.dispose()
    resolveFirstBatch?.({
      acknowledgedDeliveryIds: Array.from(
        { length: REJECTION_EVIDENCE_DELIVERY_BATCH_HYPOTHESIS },
        (_unused, index) => `delivery-${index + 1}`,
      ),
      health: healthy(),
    })

    await expect(disposal).resolves.toBeUndefined()
    expect(deliveredIds).toHaveLength(rejections.length)
    expect(new Set(deliveredIds).size).toBe(rejections.length)
  })

  it('durably marks evidence loss before disposing an unacknowledged batch', async () => {
    const recordIngestRejections = vi.fn().mockResolvedValue({
      acknowledgedDeliveryIds: [],
      health: degraded(),
    })
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue({
      ...healthy(),
      state: 'critical' as const,
      reason: 'renderer_pending_evidence_lost',
    })
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections, recordIngestEvidenceLoss },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })

    delivery.record([createRejection('dispose:unacknowledged')], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())

    await expect(delivery.dispose()).resolves.toBeUndefined()
    expect(recordIngestEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      reason: 'renderer_pending_evidence_lost',
    })
  })

  it('fails closed when teardown evidence loss cannot be durably marked', async () => {
    const recordIngestRejections = vi.fn().mockResolvedValue({
      acknowledgedDeliveryIds: [],
      health: degraded(),
    })
    const recordIngestEvidenceLoss = vi
      .fn()
      .mockRejectedValue(new Error('evidence-loss marker unavailable'))
    const delivery = createRejectionEvidenceDelivery({
      missionStore: { recordIngestRejections, recordIngestEvidenceLoss },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })

    delivery.record([createRejection('dispose:marker-failed')], observation('mission-1'))
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())

    await expect(delivery.dispose()).rejects.toThrow('evidence-loss marker unavailable')
    recordIngestEvidenceLoss.mockResolvedValue(healthy())
    await expect(delivery.dispose()).resolves.toBeUndefined()
  })

  function createRejection(anomalyKey: string): CurrentPositionRejection {
    return {
      deviceId: 'tracker-1',
      reason: 'invalid_coordinates',
      rowIndex: 1,
      anomalyKey,
      sourcePositionId: anomalyKey.startsWith('source:') ? '123' : null,
      canonicalEvidence: {
        content_fingerprint: '0123456789abcdef',
        source_position_id: '123',
        device_id: 'tracker-1',
        latitude: 200,
      },
    }
  }

  function observation(missionId: string) {
    return {
      missionId,
      observedAt: '2026-08-22T10:00:00.000Z',
    }
  }

  function healthy() {
    return {
      state: 'healthy' as const,
      reason: null,
      pendingCount: 0,
      corruptCount: 0,
      conflictCount: 0,
      rejectedCount: 1,
      affectedDeviceCount: 1,
      conflictDeviceIds: [],
    }
  }

  function degraded() {
    return {
      ...healthy(),
      state: 'degraded' as const,
      reason: 'ledger_projection_failed',
      pendingCount: 1,
    }
  }

  function capacityFailure() {
    return {
      ...healthy(),
      state: 'critical' as const,
      reason: 'renderer_pending_capacity_exhausted',
      pendingCount: REJECTION_EVIDENCE_PENDING_MEMORY_CAP_HYPOTHESIS,
    }
  }
})
