import { describe, expect, it, vi } from 'vitest'

import {
  ParticipantHistoryWrongDeviceError,
  runParticipantBackfillPass,
} from '../../src/features/participants/participant-backfill-runtime'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import type { ParticipantBackfillCheckpoint } from '../../src/infrastructure/mission-store/tauri-mission-store'

const CHECKPOINT: ParticipantBackfillCheckpoint = {
  mission_id: 'mission-1',
  traccar_device_id: 'device-1',
  window_from: '2026-08-23T00:00:00.000Z',
  window_to: '2026-08-23T05:00:00.000Z',
  reconciled_until: '2026-08-23T00:00:00.000Z',
  completed: 0,
  updated_at: '2026-08-23T05:00:00.000Z',
}

describe('participant backfill runtime [DON-271]', () => {
  it('settles mixed-row rejection evidence before advancing a complete checkpoint [DON-267] [SAR-QA-021]', async () => {
    const accepted = position('2026-08-23T01:00:00.000Z')
    const rejection = {
      deviceId: 'device-1',
      reason: 'invalid_timestamp' as const,
      rowIndex: 1,
      anomalyKey: 'source:missing-fix-time',
      sourcePositionId: 'missing-fix-time',
      canonicalEvidence: { source_position_id: 'missing-fix-time', device_id: 'device-1' },
    }
    const lifecycle: string[] = []

    await runParticipantBackfillPass({
      checkpoint: { ...CHECKPOINT, window_to: '2026-08-23T02:00:00.000Z' },
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({
        accepted: [accepted],
        rejected: [rejection],
      }),
      recordRejections: vi.fn(async () => {
        lifecycle.push('rejection-durable')
      }),
      persistChunk: vi.fn(async () => {
        lifecycle.push('position-durable')
      }),
      updateCheckpoint: vi.fn(async (input) => {
        expect(input.completed).toBe(true)
        lifecycle.push('checkpoint-complete')
      }),
    })

    expect(lifecycle).toEqual([
      'rejection-durable',
      'position-durable',
      'checkpoint-complete',
    ])
  })

  it('records a window of more rejected rows than renderer memory holds without losing evidence [audit B13]', async () => {
    const rejected = Array.from({ length: 5_000 }, (_, rowIndex) => ({
      deviceId: 'device-1', reason: 'invalid_validity' as const, rowIndex,
      anomalyKey: `source:${rowIndex}`, sourcePositionId: String(rowIndex),
      canonicalEvidence: { source_position_id: String(rowIndex) },
    }))
    const health = {
      state: 'healthy' as const, reason: null, pendingCount: 0, corruptCount: 0,
      conflictCount: 0, rejectedCount: 0, affectedDeviceCount: 0, conflictDeviceIds: [],
    }
    const recorded = new Set<string>()
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue(health)
    const delivery = createRejectionEvidenceDelivery({
      missionStore: {
        recordIngestRejections: async ({ rejections }) => {
          for (const entry of rejections) recorded.add(entry.anomalyKey)
          return { acknowledgedDeliveryIds: rejections.map((entry) => entry.deliveryId), health }
        },
        recordIngestEvidenceLoss,
      },
      applyRejections: vi.fn(),
      applyEvidenceHealth: vi.fn(),
    })
    const updateCheckpoint = vi.fn(async () => {
      expect(recorded.size).toBe(rejected.length)
    })

    await runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({ accepted: [], rejected }),
      recordRejections: delivery.recordEvidenceAndFlush,
      persistChunk: vi.fn().mockResolvedValue(undefined),
      updateCheckpoint,
    })

    expect(updateCheckpoint).toHaveBeenCalledOnce()
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    await delivery.dispose()
  })

  it('saves what a window left out with its cursor, and which rows sit on its edges [audit B13]', async () => {
    const reject = (anomalyKey: string, fixTime: string, rowIndex: number) => ({
      deviceId: 'device-1', reason: 'invalid_validity' as const, rowIndex, anomalyKey,
      canonicalEvidence: { fix_time: fixTime },
    })
    const cursor = '2026-08-23T02:00:00.000Z'
    const rejected = [reject('edge', '2026-08-23T03:00:00.000+01:00', 0), reject('later', '2026-08-23T02:30:00.000Z', 1)]
    const settle = async (reconciledUntil: string, rows: typeof rejected) => {
      const updateCheckpoint = vi.fn().mockResolvedValue(undefined)
      await runParticipantBackfillPass({
        checkpoint: { ...CHECKPOINT, window_from: '2026-08-23T00:00:00.000Z',
          window_to: '2026-08-23T04:00:00.000Z', reconciled_until: reconciledUntil },
        getBreadcrumbsWithReport: vi.fn().mockResolvedValue({ accepted: [], rejected: rows }),
        recordRejections: vi.fn().mockResolvedValue(undefined),
        persistChunk: vi.fn().mockResolvedValue(undefined),
        updateCheckpoint,
      })
      return updateCheckpoint.mock.calls[0]![0].left_out
    }

    await expect(settle('2026-08-23T00:00:00.000Z', rejected.slice(0, 1)))
      .resolves.toEqual({ rejected_count: 1, usable_count: 0, opening_edge_keys: [], closing_edge_keys: ['edge'] })
    await expect(settle(cursor, rejected)).resolves
      .toEqual({ rejected_count: 2, usable_count: 0, opening_edge_keys: ['edge'], closing_edge_keys: [] })
  })

  it('keeps the good fixes but not the cursor when a reply also holds another device\'s rows [audit B13]', async () => {
    const recordRejections = vi.fn().mockResolvedValue(undefined)
    const persistChunk = vi.fn().mockResolvedValue(undefined)
    const updateCheckpoint = vi.fn()
    const row = { reason: 'invalid_identity' as const, rowIndex: 1, anomalyKey: 'other' }
    const run = (deviceId: string | null) => runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({
        accepted: [position('2026-08-23T01:00:00.000Z')],
        rejected: [{ ...row, deviceId }, { ...row, deviceId: 'device-1', anomalyKey: 'own' }],
      }),
      recordRejections, persistChunk, updateCheckpoint,
    })

    await expect(run('device-2')).rejects.toThrow(ParticipantHistoryWrongDeviceError)
    // The requested device's own bad row is evidence; the other device's is not.
    expect(recordRejections.mock.calls.flatMap(([rows]) => rows)).toMatchObject([{ anomalyKey: 'own' }])
    expect(persistChunk.mock.calls[0]![0].positions).toHaveLength(1)
    expect(updateCheckpoint).not.toHaveBeenCalled()
    // A row that names no device at all is only an unusable row.
    await expect(run(null)).resolves.toMatchObject({ rejected_count: 2 })
    expect(updateCheckpoint).toHaveBeenCalledOnce()
  })

  it('saves nothing and keeps the checkpoint when a later piece of rejected rows cannot be recorded [audit B13]', async () => {
    const rejected = Array.from({ length: 300 }, (_, rowIndex) => ({
      deviceId: 'device-1', reason: 'invalid_validity' as const, rowIndex,
    }))
    const recordRejections = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('evidence storage unavailable'))
    const persistChunk = vi.fn()
    const updateCheckpoint = vi.fn()

    await expect(runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({ accepted: [], rejected }),
      recordRejections, persistChunk, updateCheckpoint,
    })).rejects.toThrow('evidence storage unavailable')

    expect(recordRejections.mock.calls.map(([rows]) => rows.length)).toEqual([256, 44])
    expect(persistChunk).not.toHaveBeenCalled()
    expect(updateCheckpoint).not.toHaveBeenCalled()
  })

  it('advances only one bounded two-hour chunk and preserves the fixed window edges', async () => {
    const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({
      accepted: [position('2026-08-23T01:00:00.000Z')],
      rejected: [],
    })
    const persistChunk = vi.fn().mockResolvedValue(undefined)
    const updateCheckpoint = vi.fn().mockResolvedValue(undefined)

    await runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport,
      persistChunk,
      updateCheckpoint,
    })

    expect(getBreadcrumbsWithReport).toHaveBeenCalledWith(
      'device-1',
      new Date('2026-08-23T00:00:00.000Z'),
      new Date('2026-08-23T02:00:00.000Z'),
      undefined,
    )
    expect(updateCheckpoint).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      traccar_device_id: 'device-1',
      window_from: CHECKPOINT.window_from,
      window_to: CHECKPOINT.window_to,
      reconciled_until: '2026-08-23T02:00:00.000Z',
      completed: false,
    })
  })

  it('resumes from reconciled_until and completes only at the immutable upper edge', async () => {
    const checkpoint = {
      ...CHECKPOINT,
      reconciled_until: '2026-08-23T04:00:00.000Z',
    }
    const updateCheckpoint = vi.fn().mockResolvedValue(undefined)

    await runParticipantBackfillPass({
      checkpoint,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({ accepted: [], rejected: [] }),
      persistChunk: vi.fn().mockResolvedValue(undefined),
      updateCheckpoint,
    })

    expect(updateCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
      window_from: CHECKPOINT.window_from,
      window_to: CHECKPOINT.window_to,
      reconciled_until: CHECKPOINT.window_to,
      completed: true,
    }))
  })

  it('does not advance the checkpoint when persistence fails', async () => {
    const updateCheckpoint = vi.fn()
    await expect(runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({
        accepted: [position('2026-08-23T01:00:00.000Z')],
        rejected: [],
      }),
      persistChunk: vi.fn().mockRejectedValue(new Error('store unavailable')),
      updateCheckpoint,
    })).rejects.toThrow('store unavailable')
    expect(updateCheckpoint).not.toHaveBeenCalled()
  })

  it('writes a full two-hour window in ordered store calls of at most 256 fixes [DON-313]', async () => {
    // A 1 Hz tracker fills the two-hour chunk with 7,200 fixes. One store call
    // is one synchronous SQLite transaction on the Electron main thread.
    const accepted = oneHertzPositions('2026-08-23T00:00:01.000Z', 7_200)
    const persistChunk = vi.fn().mockResolvedValue(undefined)
    const updateCheckpoint = vi.fn().mockResolvedValue(undefined)

    await runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({ accepted, rejected: [] }),
      persistChunk,
      updateCheckpoint,
    })

    const calls = persistChunk.mock.calls.map(([input]) => input as {
      positions: readonly { source_position_id: string }[]
      checkpoints: readonly unknown[]
    })
    expect(calls).toHaveLength(Math.ceil(7_200 / 256))
    for (const call of calls) {
      expect(call.positions.length).toBeLessThanOrEqual(256)
      expect(call.checkpoints).toEqual([])
    }
    expect(calls.flatMap((call) => call.positions.map((p) => p.source_position_id)))
      .toEqual(accepted.map((p) => p.id))
    expect(updateCheckpoint).toHaveBeenCalledOnce()
    expect(updateCheckpoint.mock.invocationCallOrder[0])
      .toBeGreaterThan(persistChunk.mock.invocationCallOrder.at(-1)!)
  })

  it('leaves the checkpoint unmoved when a later piece fails, so the whole chunk is retried [DON-313]', async () => {
    const updateCheckpoint = vi.fn()
    const persistChunk = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk busy'))
    await expect(runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({
        accepted: oneHertzPositions('2026-08-23T00:00:01.000Z', 1_000),
        rejected: [],
      }),
      persistChunk,
      updateCheckpoint,
    })).rejects.toThrow('disk busy')
    expect(persistChunk).toHaveBeenCalledTimes(2)
    expect(updateCheckpoint).not.toHaveBeenCalled()
  })

  it('filters any provider rows outside the fixed chunk before persistence', async () => {
    const persistChunk = vi.fn().mockResolvedValue(undefined)
    await runParticipantBackfillPass({
      checkpoint: CHECKPOINT,
      getBreadcrumbsWithReport: vi.fn().mockResolvedValue({
        accepted: [
          position('2026-08-22T23:59:59.000Z'),
          position('2026-08-23T01:00:00.000Z'),
          position('2026-08-23T02:00:01.000Z'),
        ],
        rejected: [],
      }),
      persistChunk,
      updateCheckpoint: vi.fn().mockResolvedValue(undefined),
    })
    expect(persistChunk.mock.calls[0]?.[0].positions).toEqual([
      expect.objectContaining({
        source_position_id: '2026-08-23T01:00:00.000Z',
        timestamp: '2026-08-23T01:00:00.000Z',
      }),
    ])
  })
})

/** Creates consecutive one-second fixes starting at the given instant. */
function oneHertzPositions(firstTimestamp: string, count: number) {
  const first = Date.parse(firstTimestamp)
  return Array.from({ length: count }, (_, index) =>
    position(new Date(first + index * 1_000).toISOString()))
}

function position(timestamp: string) {
  return {
    id: timestamp,
    device_id: 'device-1',
    lat: 52,
    lon: -9,
    altitude: null,
    speed: null,
    battery: null,
    accuracy: null,
    timestamp,
    timestamp_source: 'fix' as const,
    source: 'traccar',
    data_origin: 'live' as const,
    cache_age_seconds: null,
    device_cache_stale: false,
  }
}
