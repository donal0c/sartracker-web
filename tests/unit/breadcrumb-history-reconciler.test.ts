import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createBreadcrumbHistoryReconciler } from '../../src/features/tracking/breadcrumb-history-reconciler'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
} from '../../src/features/tracking/tracking-types'

const DEVICE = {
  device_id: '1',
  name: 'Tracker 1',
  status: 'online',
  last_seen: null,
  unique_id: 'tracker-1',
  category: null,
} satisfies NormalizedTrackingDevice

/** The custody passed when no mission observation is wired. */
const UNHELD = expect.objectContaining({ missionId: null }) as unknown

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolvePromise: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

describe('breadcrumb history reconciler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('[DON-435] retries the same range on time after rollback while another tracker progresses', async () => {
    const fetchBreadcrumbs = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk: vi.fn(), onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    const from = new Date('2026-04-06T00:00:00Z')
    const until = new Date('2026-04-06T02:00:00Z')
    reconciler.reconcile({ devices: [DEVICE, { ...DEVICE, device_id: '2' }], from, until })
    await vi.advanceTimersByTimeAsync(500)
    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(499)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(2)
    expect(reconciler.getProgress().completedDeviceCount).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(3, '1', from, until, UNHELD)
    expect(reconciler.getProgress()).toMatchObject({ completedDeviceCount: 2, elapsedMs: 1_000 })
    reconciler.reset()
  })

  it('[DON-435] a forward step cannot bypass write backoff and suspension cancels the wakeup', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunks: () => [{ status: 'rejected', reason: new Error('write failed') }],
      onChunk: vi.fn(), onProgress: vi.fn(), shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    const poll = { devices: [DEVICE], from: new Date(0), until: new Date(1_000) }
    reconciler.reconcile(poll)
    await vi.advanceTimersByTimeAsync(100)
    vi.setSystemTime(Date.now() + 3_600_000)
    reconciler.reconcile(poll)
    await vi.advanceTimersByTimeAsync(899)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    reconciler.suspend()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    reconciler.reconcile(poll)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(2)
    reconciler.reset()
  })

  it('[DON-435] wakes a new tracker before a longer retry on another tracker', async () => {
    const fetchBreadcrumbs = vi.fn().mockRejectedValue(new Error('offline'))
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk: vi.fn(), onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    const range = { from: new Date(0), until: new Date(1_000) }
    reconciler.reconcile({ devices: [DEVICE], ...range })
    await vi.advanceTimersByTimeAsync(1_100)
    reconciler.reconcile({ devices: [DEVICE, { ...DEVICE, device_id: '2' }], ...range })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchBreadcrumbs.mock.calls.map(([id]) => id)).toEqual(['1', '1', '2', '2'])
    await vi.advanceTimersByTimeAsync(900)
    expect(fetchBreadcrumbs.mock.calls.map(([id]) => id)).toEqual(['1', '1', '2', '2', '1'])
    reconciler.reset()
  })

  // Saving an empty reply for stopped work can fail and record a loss of nothing.
  it.each(['catch-up', 're-check'])(
    '[DON-462] never submits an empty %s reply once its work has stopped, however late the stop lands',
    async (phase) => {
      for (let turns = 0; turns <= 12; turns += 1) {
        let stopping = false
        let stopped = false
        const submittedAfterStop: boolean[] = []
        const reconciler = createBreadcrumbHistoryReconciler({
          fetchBreadcrumbs: () => {
            const reply = Promise.resolve([])
            if (stopping) {
              let turn: Promise<unknown> = reply
              for (let index = 0; index < turns; index += 1) turn = turn.then(() => undefined)
              void turn.then(() => { stopped = true; reconciler.suspend() })
            }
            return reply
          },
          onChunk: async () => { submittedAfterStop.push(stopped) },
          onProgress: vi.fn(), shouldContinue: () => !stopped, logger: { warn: vi.fn() },
          antiEntropyIntervalMs: 1_000,
        })
        const range = { devices: [DEVICE], from: new Date(0), until: new Date(3_600_000) }
        if (phase === 'catch-up') stopping = true
        reconciler.reconcile(range)
        await vi.advanceTimersByTimeAsync(0)
        if (phase === 're-check') {
          expect(submittedAfterStop).toEqual([false])
          stopping = true
          await vi.advanceTimersByTimeAsync(1_000)
        }
        expect(stopped).toBe(true)
        expect(submittedAfterStop, `stopped ${turns} turns after the reply`).not.toContain(true)
        reconciler.reset()
      }
    },
  )

  it('[DON-435] a rollback cannot extend a device’s recheck time budget', async () => {
    let elapsed = 0
    const fetchBreadcrumbs = vi.fn(async () => {
      elapsed += 100
      return []
    })
    const options = {
      fetchBreadcrumbs, onChunk: vi.fn(), onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
      monotonicNow: () => elapsed, antiEntropyDeviceTimeBudgetMs: 100,
    }
    const reconciler = createBreadcrumbHistoryReconciler(options)
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(6 * 3_600_000) })
    await vi.advanceTimersByTimeAsync(0)
    fetchBreadcrumbs.mockClear().mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() - 3_600_000)
      elapsed += 100
      return []
    })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    reconciler.reset()
  })

  it('[DON-422] keeps exponential backoff across windows during an outage, including rejected wave members', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunks: () => [{ status: 'rejected', reason: new Error('database unavailable') }],
      onChunk: vi.fn(),
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(86_400_000) })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(6)
    expect(reconciler.getProgress().historyGaps).toMatchObject([
      { from: new Date(0).toISOString(), to: new Date(14_400_000).toISOString() },
    ])
    reconciler.reset()
  })

  it('[DON-422] restores a 10 h trail on the first sweep after a one-minute outage', async () => {
    const hour = 3_600_000
    vi.setSystemTime(10 * hour)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs: async (_id, from, to) => {
        if (Date.now() < 10 * hour + 60_000 && +from < 4 * hour && +to > 2 * hour) {
          throw new Error('HTTP 503')
        }
        return []
      },
      onChunks: () => undefined,
      onChunk: vi.fn(), onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(10 * hour) })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reconciler.getProgress().historyGaps).toMatchObject([
      { from: new Date(2 * hour).toISOString(), to: new Date(4 * hour).toISOString() },
    ])
    await vi.advanceTimersByTimeAsync(300_000)
    expect(reconciler.getProgress()).toMatchObject({ complete: true, historyGaps: [] })
    reconciler.reset()
  })

  it('[DON-422] backs off on a sustained outage and regrows repair windows after recovery', async () => {
    const hour = 3_600_000
    let down = true
    const fetchBreadcrumbs = vi.fn<(id: string, from: Date, to: Date) => Promise<never[]>>(async () => {
      if (down) throw new Error('HTTP 503')
      return []
    })
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk: vi.fn(), onProgress: vi.fn(), shouldContinue: () => true,
      logger: { warn: vi.fn() }, retryBaseMs: 1, maxRetryMs: 1,
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(10 * hour) })
    await vi.advanceTimersByTimeAsync(60_000)
    fetchBreadcrumbs.mockClear()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    down = false
    fetchBreadcrumbs.mockClear()
    await vi.advanceTimersByTimeAsync(300_000)
    const widths = fetchBreadcrumbs.mock.calls.map(([, from, to]) => +to - +from)
    expect(widths.slice(0, 5)).toEqual([hour / 2, hour / 2, hour / 2, hour / 2, hour])
    await vi.advanceTimersByTimeAsync(300_000)
    expect(reconciler.getProgress().historyGaps).toEqual([])
    reconciler.reset()
  })

  it('[DON-422] reports a failed repair write even when the original gap was a timeout', async () => {
    let down = true
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs: async () => {
        if (down) throw new Error('timeout')
        return []
      },
      onChunk: async () => { throw new Error('SQLITE_FULL') },
      onProgress: vi.fn(), shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(300_000) })
    await vi.advanceTimersByTimeAsync(10_000)
    down = false
    await vi.advanceTimersByTimeAsync(300_000)
    expect(reconciler.getProgress().historyGaps).toMatchObject([
      { reason: 'unconfirmed', attempts: 4, lastError: 'SQLITE_FULL' },
    ])
    reconciler.reset()
  })

  it('[DON-422] keeps write failure backoff when a timeout ends the same failed window', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockRejectedValue(new Error('timeout'))
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk: async () => { throw new Error('SQLITE_BUSY') },
      onProgress: vi.fn(), shouldContinue: () => true, logger: { warn: vi.fn() }, chunkMs: 300_000,
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(600_000) })
    await vi.advanceTimersByTimeAsync(6_999)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(3)
    expect(reconciler.getProgress().historyGaps).toMatchObject([{ reason: 'unconfirmed' }])
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(4)
    reconciler.reset()
  })

  it('[DON-422] retries an unavailable range in halves and isolates a persistently failing slice', async () => {
    const hour = 3_600_000
    const fetchBreadcrumbs = vi.fn(async (_id: string, from: Date, to: Date) => {
      if (+from === 0 && +to > 300_000) throw new Error('HTTP 503')
      return []
    })
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk: vi.fn(), onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    reconciler.reconcile({ devices: [DEVICE], from: new Date(0), until: new Date(2 * hour) })
    await vi.advanceTimersByTimeAsync(310_000)
    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(4, '1', new Date(0), new Date(hour), UNHELD)
    // The failed repair ended the gap lane. The next sweep tries the tail.
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(reconciler.getProgress().historyGaps).toMatchObject([
      { from: new Date(0).toISOString(), to: new Date(hour).toISOString() },
    ])
    await vi.advanceTimersByTimeAsync(2 * hour)
    expect(reconciler.getProgress().historyGaps).toEqual([])
    reconciler.reset()
  })

  it('drains bounded chunks once without waiting for a steady-poll timer', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const onProgress = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress,
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T06:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [
        new Date('2026-04-06T00:00:00.000Z'),
        new Date('2026-04-06T02:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T02:00:00.000Z'),
        new Date('2026-04-06T04:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T04:00:00.000Z'),
        new Date('2026-04-06T06:00:00.000Z'),
      ],
    ])
    expect(onChunk).toHaveBeenCalledTimes(3)
    expect(onProgress.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      pendingDeviceNames: [],
      failedDeviceNames: [],
      complete: true,
      completedChunkCount: 3,
      totalChunkCount: 3,
    }))

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T07:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(3)
  })

  it('persists an Ubuntu-shaped 32-device catch-up in atomic fetch waves', async () => {
    const devices = Array.from({ length: 32 }, (_, index) => ({
      ...DEVICE,
      device_id: String(index + 1),
      name: `Tracker ${index + 1}`,
      unique_id: `tracker-${index + 1}`,
    }))
    let activeFetchCount = 0
    let maximumFetchCount = 0
    const fetchBreadcrumbs = vi.fn().mockImplementation(async () => {
      activeFetchCount += 1
      maximumFetchCount = Math.max(maximumFetchCount, activeFetchCount)
      await Promise.resolve()
      activeFetchCount -= 1
      return []
    })
    const onChunk = vi.fn()
    const onChunks = vi.fn().mockResolvedValue(undefined)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onChunks,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices,
      from: new Date('2026-08-09T00:00:00.000Z'),
      until: new Date('2026-08-10T12:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(32 * 18)
    expect(maximumFetchCount).toBe(8)
    expect(onChunk).not.toHaveBeenCalled()
    expect(onChunks).toHaveBeenCalledTimes((32 * 18) / 8)
    expect(
      onChunks.mock.calls.every(([chunks]) => chunks.length > 0 && chunks.length <= 8),
    ).toBe(true)
    expect(
      fetchBreadcrumbs.mock.calls.every(
        ([, from, to]) => to.getTime() - from.getTime() <= 2 * 60 * 60 * 1_000,
      ),
    ).toBe(true)
    const ubuntuTransactionCostMs = 110
    expect(onChunks.mock.calls.length * ubuntuTransactionCostMs).toBeLessThan(60_000)
    expect(fetchBreadcrumbs.mock.calls.length * ubuntuTransactionCostMs).toBeGreaterThan(60_000)
  })

  it('batches healthy chunks while retrying only a failed fetch device', async () => {
    const devices = Array.from({ length: 8 }, (_, index) => ({
      ...DEVICE,
      device_id: String(index + 1),
      name: `Tracker ${index + 1}`,
    }))
    const attemptsByDevice = new Map<string, number>()
    const fetchBreadcrumbs = vi.fn().mockImplementation(async (deviceId: string) => {
      const attempt = (attemptsByDevice.get(deviceId) ?? 0) + 1
      attemptsByDevice.set(deviceId, attempt)
      if (deviceId === '3' && attempt === 1) {
        throw new Error('temporary fetch failure')
      }
      return []
    })
    const onChunks = vi.fn().mockResolvedValue(undefined)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk: vi.fn(),
      onChunks,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices,
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(onChunks).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining(
        devices.filter((device) => device.device_id !== '3').map((device) =>
          expect.objectContaining({ deviceId: device.device_id }),
        ),
      ),
      UNHELD,
    )
    expect(onChunks.mock.calls[0]?.[0]).toHaveLength(7)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onChunks.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ deviceId: '3' }),
    ])
    expect(attemptsByDevice.get('3')).toBe(2)
    for (const device of devices.filter((candidate) => candidate.device_id !== '3')) {
      expect(attemptsByDevice.get(device.device_id)).toBe(1)
    }
  })

  it('acknowledges partial history results without retrying successful members [DON-254]', async () => {
    const devices = Array.from({ length: 3 }, (_, index) => ({
      ...DEVICE, device_id: String(index + 1),
    }))
    const acknowledgement = createDeferred<readonly PromiseSettledResult<void>[]>()
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const onChunks = vi.fn().mockReturnValueOnce(acknowledgement.promise)
      .mockResolvedValue(undefined)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk, onChunks, onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    reconciler.reconcile({
      devices,
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(reconciler.getProgress().completedChunkCount).toBe(0)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(3)

    acknowledgement.resolve([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: new Error('Second device checkpoint failed.') },
      { status: 'fulfilled', value: undefined },
    ])
    await vi.advanceTimersByTimeAsync(0)
    expect(reconciler.getProgress()).toMatchObject({
      completedChunkCount: 2, failedDeviceCount: 1, complete: false,
    })
    expect(onChunk).not.toHaveBeenCalled()
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchBreadcrumbs.mock.calls.map(([deviceId]) => deviceId)).toEqual(['1', '2', '3', '2'])
    expect(onChunks.mock.calls[1]?.[0]).toEqual([expect.objectContaining({ deviceId: '2' })])
    expect(reconciler.getProgress()).toMatchObject({ completedChunkCount: 3, complete: true })
  })

  it.each([
    { label: 'wrong length', result: [] },
    { label: 'invalid status', result: [{ status: 'fulfilled', value: undefined }, { status: 'pending' }] },
    { label: 'missing fulfilled value', result: [{ status: 'fulfilled' }, { status: 'fulfilled', value: undefined }] },
    { label: 'missing rejection reason', result: [{ status: 'fulfilled', value: undefined }, { status: 'rejected' }] },
    { label: 'sparse entries', result: new Array(2) },
  ])('does not advance or immediately replay a malformed $label acknowledgement [DON-254]', async ({ result }) => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const onChunks = vi.fn().mockResolvedValueOnce(result).mockResolvedValue(undefined)
    const logger = { warn: vi.fn() }
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk, onChunks, onProgress: vi.fn(),
      shouldContinue: () => true, logger,
    })
    reconciler.reconcile({
      devices: [DEVICE, { ...DEVICE, device_id: '2' }],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(reconciler.getProgress()).toMatchObject({ completedChunkCount: 0, failedDeviceCount: 2 })
    expect(onChunk).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      error: expect.stringMatching(/acknowledgement/iu),
    }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(4)
    expect(reconciler.getProgress()).toMatchObject({ completedChunkCount: 2, complete: true })
  })

  it('discards a partial acknowledgement after suspension and resumes the unadvanced windows [DON-254]', async () => {
    const acknowledgement = createDeferred<readonly PromiseSettledResult<void>[]>()
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const onChunks = vi.fn().mockReturnValueOnce(acknowledgement.promise).mockResolvedValue(undefined)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs, onChunk, onChunks, onProgress: vi.fn(),
      shouldContinue: () => true, logger: { warn: vi.fn() },
    })
    const request = {
      devices: [DEVICE, { ...DEVICE, device_id: '2' }],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    }
    reconciler.reconcile(request)
    await vi.advanceTimersByTimeAsync(0)
    reconciler.suspend()
    acknowledgement.resolve([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: new Error('Retired persistence failed.') },
    ])
    await vi.advanceTimersByTimeAsync(0)
    expect(reconciler.getProgress()).toMatchObject({ completedChunkCount: 0, failedDeviceCount: 0 })
    reconciler.reconcile(request)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchBreadcrumbs.mock.calls.map(([deviceId, from]) => [deviceId, from])).toEqual([
      ['1', request.from], ['2', request.from], ['1', request.from], ['2', request.from],
    ])
    expect(onChunk).not.toHaveBeenCalled()
    expect(reconciler.getProgress()).toMatchObject({ completedChunkCount: 2, complete: true })
  })

  it('advances no cursor until failed-wave fallback chunks are acknowledged', async () => {
    const devices = Array.from({ length: 8 }, (_, index) => ({
      ...DEVICE,
      device_id: String(index + 1),
      name: `Tracker ${index + 1}`,
    }))
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const fallbackAcknowledgement = createDeferred<void>()
    const onChunk = vi.fn().mockReturnValue(fallbackAcknowledgement.promise)
    const onChunks = vi.fn().mockRejectedValue(
      new Error('atomic checkpoint batch failed'),
    )
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onChunks,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices,
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(reconciler.getProgress().completedChunkCount).toBe(0)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(8)
    expect(onChunks).toHaveBeenCalledOnce()
    expect(onChunk).toHaveBeenCalledTimes(8)

    fallbackAcknowledgement.resolve()
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(8)
    expect(onChunks).toHaveBeenCalledOnce()
    expect(reconciler.getProgress()).toEqual(expect.objectContaining({
      complete: true,
      completedChunkCount: 8,
    }))
  })

  it('isolates a failed wave acknowledgement to the chunk that cannot persist', async () => {
    const devices = Array.from({ length: 8 }, (_, index) => ({
      ...DEVICE,
      device_id: String(index + 1),
      name: `Tracker ${index + 1}`,
    }))
    const fetchAttemptsByDevice = new Map<string, number>()
    const fetchBreadcrumbs = vi.fn().mockImplementation(async (deviceId: string) => {
      fetchAttemptsByDevice.set(
        deviceId,
        (fetchAttemptsByDevice.get(deviceId) ?? 0) + 1,
      )
      return []
    })
    const persistenceAttemptsByDevice = new Map<string, number>()
    const onChunk = vi.fn().mockImplementation(async (chunk) => {
      const attempt = (persistenceAttemptsByDevice.get(chunk.deviceId) ?? 0) + 1
      persistenceAttemptsByDevice.set(chunk.deviceId, attempt)
      if (chunk.deviceId === '3' && attempt === 1) {
        throw new Error('device checkpoint rejected')
      }
    })
    const onChunks = vi.fn().mockRejectedValue(new Error('wave rejected'))
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onChunks,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices,
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(reconciler.getProgress()).toEqual(expect.objectContaining({
      completedDeviceCount: 7,
      completedChunkCount: 7,
      failedDeviceCount: 1,
    }))
    expect(onChunks.mock.calls[0]?.[0]).toHaveLength(8)
    expect(onChunk).toHaveBeenCalledTimes(8)

    await vi.advanceTimersByTimeAsync(1_000)

    expect(fetchAttemptsByDevice.get('3')).toBe(2)
    for (const device of devices.filter((candidate) => candidate.device_id !== '3')) {
      expect(fetchAttemptsByDevice.get(device.device_id)).toBe(1)
    }
    expect(onChunks.mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({ deviceId: '3' }),
    ])
    expect(reconciler.getProgress()).toEqual(expect.objectContaining({
      complete: true,
      completedChunkCount: 8,
      failedDeviceCount: 0,
    }))
  })

  it('discards a suspended request and resumes its unadvanced window', async () => {
    const deferred = createDeferred<readonly NormalizedTrackingPosition[]>()
    const fetchBreadcrumbs = vi
      .fn()
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValue([])
    const onChunk = vi.fn()
    let active = true
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => active,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    active = false
    reconciler.suspend()
    active = true
    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)

    active = false
    deferred.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(onChunk).not.toHaveBeenCalled()

    active = true
    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      2,
      '1',
      new Date('2026-04-06T00:00:00.000Z'),
      new Date('2026-04-06T02:00:00.000Z'),
      UNHELD,
    )
    expect(onChunk).toHaveBeenCalledTimes(1)
  })

  it('starts a new mission while an old mission request remains unresolved', async () => {
    const oldMissionRequest = createDeferred<readonly NormalizedTrackingPosition[]>()
    const newMissionRequest = createDeferred<readonly NormalizedTrackingPosition[]>()
    const newMissionDevice = {
      ...DEVICE,
      device_id: '2',
      name: 'Tracker 2',
      unique_id: 'tracker-2',
    }
    const fetchBreadcrumbs = vi.fn().mockImplementation((deviceId: string) =>
      deviceId === DEVICE.device_id
        ? oldMissionRequest.promise
        : newMissionRequest.promise,
    )
    const onChunk = vi.fn()
    const onProgress = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress,
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
      maxConcurrency: 1,
    })
    const requestWindow = {
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    }

    reconciler.reconcile({ ...requestWindow, devices: [DEVICE] })
    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      1,
      DEVICE.device_id,
      requestWindow.from,
      requestWindow.until,
      UNHELD,
    )

    reconciler.reset()
    reconciler.reconcile({ ...requestWindow, devices: [newMissionDevice] })

    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      2,
      newMissionDevice.device_id,
      requestWindow.from,
      requestWindow.until,
      UNHELD,
    )
    expect(reconciler.getProgress()).toEqual(expect.objectContaining({
      pendingDeviceNames: [newMissionDevice.name],
      complete: false,
    }))

    newMissionRequest.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(onChunk).toHaveBeenCalledTimes(1)
    expect(onChunk).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: newMissionDevice.device_id }),
      UNHELD,
    )
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'initial',
      pendingDeviceNames: [],
      complete: true,
    }))

    oldMissionRequest.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(onChunk).toHaveBeenCalledTimes(1)
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(2)
  })

  it('retries one failed device without blocking healthy reconciliation', async () => {
    const secondDevice = { ...DEVICE, device_id: '2', name: 'Tracker 2' }
    const attemptsByDevice = new Map<string, number>()
    const fetchBreadcrumbs = vi.fn().mockImplementation(async (deviceId: string) => {
      const attempt = (attemptsByDevice.get(deviceId) ?? 0) + 1
      attemptsByDevice.set(deviceId, attempt)
      if (deviceId === '1' && attempt === 1) {
        throw new Error('temporary failure')
      }
      return []
    })
    const onChunk = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE, secondDevice],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(onChunk).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: '2' }),
      UNHELD,
    )
    expect(onChunk).not.toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: '1' }),
      UNHELD,
    )

    await vi.advanceTimersByTimeAsync(1_000)
    expect(attemptsByDevice.get('1')).toBe(2)
    expect(onChunk).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: '1' }),
      UNHELD,
    )
  })

  it('does not advance a chunk until its durable acknowledgement succeeds', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi
      .fn()
      .mockRejectedValueOnce(new Error('checkpoint write failed'))
      .mockResolvedValue(undefined)
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T04:00:00.000Z'),
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    expect(reconciler.getProgress().completedChunkCount).toBe(0)

    await vi.advanceTimersByTimeAsync(1_000)

    expect(fetchBreadcrumbs.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [
        new Date('2026-04-06T00:00:00.000Z'),
        new Date('2026-04-06T02:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T00:00:00.000Z'),
        new Date('2026-04-06T02:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T02:00:00.000Z'),
        new Date('2026-04-06T04:00:00.000Z'),
      ],
    ])
    expect(onChunk).toHaveBeenCalledTimes(3)
    expect(reconciler.getProgress()).toEqual(expect.objectContaining({
      complete: true,
      completedChunkCount: 2,
    }))
  })

  it('prunes a deselected device and discards its in-flight history', async () => {
    const secondDevice = { ...DEVICE, device_id: '2', name: 'Tracker 2' }
    const deferred = createDeferred<readonly NormalizedTrackingPosition[]>()
    const fetchBreadcrumbs = vi
      .fn()
      .mockReturnValueOnce(deferred.promise)
      .mockResolvedValue([])
    const onChunk = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
      maxConcurrency: 1,
    })

    const request = {
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T02:00:00.000Z'),
    }
    reconciler.reconcile({ ...request, devices: [DEVICE, secondDevice] })
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)

    reconciler.reconcile({ ...request, devices: [secondDevice] })
    expect(reconciler.getProgress().pendingDeviceNames).toEqual(['Tracker 2'])
    deferred.resolve([])
    await vi.advanceTimersByTimeAsync(0)

    expect(onChunk).not.toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: '1' }),
      UNHELD,
    )
    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      2,
      '2',
      request.from,
      request.until,
      UNHELD,
    )
  })

  it('resumes initial catch-up from a validated durable checkpoint', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk: vi.fn(),
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T08:00:00.000Z'),
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T00:00:00.000Z',
          reconciledUntil: '2026-04-06T04:00:00.000Z',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      1,
      '1',
      new Date('2026-04-06T04:00:00.000Z'),
      new Date('2026-04-06T06:00:00.000Z'),
      UNHELD,
    )
    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(2)
  })

  it('resumes a late participant from its scoped durable checkpoint after restart', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk: vi.fn(),
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T08:00:00.000Z'),
      until: new Date('2026-04-06T14:00:00.000Z'),
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T10:00:00.000Z',
          reconciledUntil: '2026-04-06T12:00:00.000Z',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenCalledTimes(1)
    expect(fetchBreadcrumbs).toHaveBeenCalledWith(
      '1',
      new Date('2026-04-06T12:00:00.000Z'),
      new Date('2026-04-06T14:00:00.000Z'),
      UNHELD,
    )
  })

  it('keeps anti-entropy sweeps inside a late participant scoped checkpoint', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
      antiEntropyIntervalMs: 100,
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T08:00:00.000Z'),
      until: new Date('2026-04-06T14:00:00.000Z'),
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T10:00:00.000Z',
          reconciledUntil: '2026-04-06T12:00:00.000Z',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(100)

    // Initial catch-up from the checkpoint, then a newest-first sweep that
    // never reads before the late participant's scoped start [DON-305].
    expect(fetchBreadcrumbs.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [
        new Date('2026-04-06T12:00:00.000Z'),
        new Date('2026-04-06T14:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T12:00:00.000Z'),
        new Date('2026-04-06T14:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T10:00:00.000Z'),
        new Date('2026-04-06T12:00:00.000Z'),
      ],
    ])
    expect(onChunk).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'anti_entropy',
      historyFrom: new Date('2026-04-06T10:00:00.000Z'),
    }), UNHELD)
  })

  it('fills only the newly authorized gap when a same-process scope origin expands', async () => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const onChunk = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })
    const request = {
      devices: [DEVICE],
      from: new Date('2026-04-06T08:00:00.000Z'),
      until: new Date('2026-04-06T14:00:00.000Z'),
    }

    reconciler.reconcile({
      ...request,
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T12:00:00.000Z',
          reconciledUntil: '2026-04-06T14:00:00.000Z',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchBreadcrumbs).not.toHaveBeenCalled()

    reconciler.reconcile({
      ...request,
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T10:00:00.000Z',
          reconciledUntil: '2026-04-06T10:00:00.000Z',
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenCalledOnce()
    expect(fetchBreadcrumbs).toHaveBeenCalledWith(
      '1',
      new Date('2026-04-06T10:00:00.000Z'),
      new Date('2026-04-06T12:00:00.000Z'),
      UNHELD,
    )
    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'initial',
      historyFrom: new Date('2026-04-06T10:00:00.000Z'),
      from: new Date('2026-04-06T10:00:00.000Z'),
      to: new Date('2026-04-06T12:00:00.000Z'),
    }), UNHELD)
  })

  it('refetches an unacknowledged suffix when scope expands during its request', async () => {
    const heldSuffix = createDeferred<readonly NormalizedTrackingPosition[]>()
    const fetchBreadcrumbs = vi.fn()
      .mockReturnValueOnce(heldSuffix.promise)
      .mockResolvedValue([])
    const onChunk = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })
    const request = {
      devices: [DEVICE],
      from: new Date('2026-04-06T08:00:00.000Z'),
      until: new Date('2026-04-06T14:00:00.000Z'),
    }

    reconciler.reconcile({
      ...request,
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T12:00:00.000Z',
          reconciledUntil: '2026-04-06T12:00:00.000Z',
        },
      },
    })
    await vi.waitFor(() => expect(fetchBreadcrumbs).toHaveBeenCalledOnce())
    reconciler.reconcile({
      ...request,
      checkpointsByDevice: {
        '1': {
          historyFrom: '2026-04-06T10:00:00.000Z',
          reconciledUntil: '2026-04-06T10:00:00.000Z',
        },
      },
    })
    heldSuffix.resolve([])
    await vi.advanceTimersByTimeAsync(0)

    expect(onChunk.mock.calls.map(([chunk]) => [chunk.from, chunk.to])).toEqual([
      [
        new Date('2026-04-06T10:00:00.000Z'),
        new Date('2026-04-06T12:00:00.000Z'),
      ],
      [
        new Date('2026-04-06T12:00:00.000Z'),
        new Date('2026-04-06T14:00:00.000Z'),
      ],
    ])
    expect(reconciler.getProgress().complete).toBe(true)
  })

  it.each([
    {
      label: 'corrupt',
      checkpoint: {
        historyFrom: 'not-a-timestamp',
        reconciledUntil: '2026-04-06T04:00:00.000Z',
      },
    },
    {
      label: 'mismatched',
      checkpoint: {
        historyFrom: '2026-04-05T23:00:00.000Z',
        reconciledUntil: '2026-04-06T04:00:00.000Z',
      },
    },
    {
      label: 'future',
      checkpoint: {
        historyFrom: '2026-04-06T00:00:00.000Z',
        reconciledUntil: '2026-04-06T10:00:00.000Z',
      },
    },
  ])('ignores a $label durable checkpoint instead of skipping history', async ({ checkpoint }) => {
    const fetchBreadcrumbs = vi.fn().mockResolvedValue([])
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk: vi.fn(),
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })

    reconciler.reconcile({
      devices: [DEVICE],
      from: new Date('2026-04-06T00:00:00.000Z'),
      until: new Date('2026-04-06T08:00:00.000Z'),
      checkpointsByDevice: { '1': checkpoint },
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchBreadcrumbs).toHaveBeenNthCalledWith(
      1,
      '1',
      new Date('2026-04-06T00:00:00.000Z'),
      new Date('2026-04-06T02:00:00.000Z'),
      UNHELD,
    )
  })
})

/**
 * DON-305: Traccar filters `/api/positions` by fixTime, so fixes that a phone
 * buffers and uploads late (signal regained, or the server was down) are only
 * seen when a later sweep re-reads their older window.
 */
describe('breadcrumb history reconciler late uploads [DON-305]', () => {
  const HOUR_MS = 60 * 60 * 1000
  const MINUTE_MS = 60 * 1000
  const POLL_MS = 30 * 1000
  const TICK_MS = 5 * MINUTE_MS
  const MISSION_START_MS = Date.parse('2026-09-28T12:00:00.000Z')
  const NOW_MS = MISSION_START_MS + 48 * HOUR_MS

  type ServerFix = {
    readonly id: string
    readonly deviceId: string
    readonly fixMs: number
    readonly serverMs: number
  }

  function createDevice(index: number): NormalizedTrackingDevice {
    return { ...DEVICE, device_id: String(index), name: `Tracker ${index}`, unique_id: `tracker-${index}` }
  }

  function toPosition(fix: ServerFix): NormalizedTrackingPosition {
    return {
      id: fix.id,
      device_id: fix.deviceId,
      lat: 52,
      lon: -9,
      altitude: null,
      speed: null,
      battery: null,
      accuracy: null,
      timestamp: new Date(fix.fixMs).toISOString(),
      timestamp_source: 'fix',
      source: 'traccar',
      data_origin: 'live',
      cache_age_seconds: null,
      device_cache_stale: false,
    }
  }

  /** A fake Traccar: fixTime-filtered, and a fix exists only once the server has received it. */
  function createLateUploadHarness(deviceCount: number) {
    const devices = Array.from({ length: deviceCount }, (_, index) => createDevice(index + 1))
    const fixes: ServerFix[] = []
    for (const device of devices) {
      for (let fixMs = MISSION_START_MS; fixMs <= NOW_MS; fixMs += 10 * MINUTE_MS) {
        fixes.push({ id: `${device.device_id}-prompt-${fixMs}`, deviceId: device.device_id, fixMs, serverMs: fixMs })
      }
    }
    const storedAtMsById = new Map<string, number>()
    const requests: { readonly deviceId: string; readonly atMs: number; readonly from: number; readonly to: number }[] = []
    const failures = { remaining: 0 }
    const fetchBreadcrumbs = vi.fn(async (deviceId: string, from: Date, to: Date) => {
      requests.push({ deviceId, atMs: Date.now(), from: from.getTime(), to: to.getTime() })
      if (failures.remaining > 0) {
        failures.remaining -= 1
        throw new Error('Traccar unavailable')
      }
      return fixes
        .filter((fix) =>
          fix.deviceId === deviceId &&
          fix.serverMs <= Date.now() &&
          fix.fixMs >= from.getTime() &&
          fix.fixMs <= to.getTime())
        .map(toPosition)
    })
    const onChunk = vi.fn((chunk: { readonly positions: readonly NormalizedTrackingPosition[] }) => {
      for (const position of chunk.positions) {
        if (!storedAtMsById.has(position.id)) storedAtMsById.set(position.id, Date.now())
      }
    })
    const warn = vi.fn()
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs,
      onChunk,
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn },
    })
    const poll = (): void => {
      reconciler.reconcile({
        devices,
        from: new Date(MISSION_START_MS),
        until: new Date(Date.now()),
      })
    }
    /** Advances in live-poll steps, re-authorizing the reconciler like the polling manager does. */
    const runFor = async (durationMs: number): Promise<void> => {
      const endMs = Date.now() + durationMs
      while (Date.now() < endMs) {
        poll()
        await vi.advanceTimersByTimeAsync(Math.min(POLL_MS, endMs - Date.now()))
      }
    }
    /** A phone buffered fixes from `fromMs` to `toMs` and uploads them all now. */
    const uploadLateBurst = (deviceId: string, fromMs: number, toMs: number): readonly string[] => {
      const ids: string[] = []
      for (let fixMs = fromMs; fixMs <= toMs; fixMs += MINUTE_MS) {
        const id = `${deviceId}-late-${fixMs}`
        fixes.push({ id, deviceId, fixMs, serverMs: Date.now() })
        ids.push(id)
      }
      return ids
    }
    const latestStoreDelayMs = (ids: readonly string[], uploadedAtMs: number): number => {
      const missing = ids.filter((id) => !storedAtMsById.has(id))
      if (missing.length > 0) return Number.POSITIVE_INFINITY
      return Math.max(...ids.map((id) => storedAtMsById.get(id)! - uploadedAtMs))
    }
    return { devices, requests, runFor, uploadLateBurst, latestStoreDelayMs, failures, warn }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_MS)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stores a burst of the last few hours within one anti-entropy tick', async () => {
    const harness = createLateUploadHarness(1)
    await harness.runFor(10 * MINUTE_MS)
    const uploadedAtMs = Date.now()
    const burst = harness.uploadLateBurst('1', uploadedAtMs - 5 * HOUR_MS, uploadedAtMs - 5 * MINUTE_MS)

    await harness.runFor(TICK_MS + POLL_MS)

    expect(harness.latestStoreDelayMs(burst, uploadedAtMs)).toBeLessThanOrEqual(TICK_MS + POLL_MS)
  })

  it('stores late fixes from the recent window for every device on the same tick', async () => {
    const harness = createLateUploadHarness(12)
    await harness.runFor(10 * MINUTE_MS)
    const uploadedAtMs = Date.now()
    const bursts = harness.devices.flatMap((device) =>
      harness.uploadLateBurst(device.device_id, uploadedAtMs - 4 * HOUR_MS, uploadedAtMs - HOUR_MS))

    await harness.runFor(TICK_MS + POLL_MS)

    expect(harness.latestStoreDelayMs(bursts, uploadedAtMs)).toBeLessThanOrEqual(TICK_MS + POLL_MS)
  })

  it('stores late fixes older than the recent window within one newest-first pass of a 48 h mission', async () => {
    const harness = createLateUploadHarness(1)
    await harness.runFor(10 * MINUTE_MS)
    const uploadedAtMs = Date.now()
    const oldBurst = harness.uploadLateBurst('1', uploadedAtMs - 23 * HOUR_MS, uploadedAtMs - 20 * HOUR_MS)

    await harness.runFor(60 * MINUTE_MS)

    // 42 h below the 6 h recent window at 3 x 2 h chunks per tick: 7 ticks.
    expect(harness.latestStoreDelayMs(oldBurst, uploadedAtMs)).toBeLessThanOrEqual(8 * TICK_MS)
  })

  it('eventually stores late fixes from the start of the mission', async () => {
    const harness = createLateUploadHarness(1)
    await harness.runFor(10 * MINUTE_MS)
    const uploadedAtMs = Date.now()
    const earliest = harness.uploadLateBurst('1', MISSION_START_MS, MISSION_START_MS + HOUR_MS)

    await harness.runFor(90 * MINUTE_MS)

    expect(harness.latestStoreDelayMs(earliest, uploadedAtMs)).toBeLessThanOrEqual(90 * MINUTE_MS)
  })

  it('bounds anti-entropy requests per device per tick and stays inside the mission', async () => {
    const harness = createLateUploadHarness(3)
    await harness.runFor(10 * MINUTE_MS)
    const initialRequestCount = harness.requests.length
    await harness.runFor(30 * MINUTE_MS)

    const sweepRequests = harness.requests.slice(initialRequestCount)
    const requestsPerDeviceTick = new Map<string, number>()
    for (const request of sweepRequests) {
      const key = `${request.deviceId}@${Math.floor(request.atMs / POLL_MS)}`
      requestsPerDeviceTick.set(key, (requestsPerDeviceTick.get(key) ?? 0) + 1)
    }
    expect(Math.max(...requestsPerDeviceTick.values())).toBeLessThanOrEqual(6)
    expect(sweepRequests.every((request) => request.from >= MISSION_START_MS && request.to > request.from)).toBe(true)
    expect(sweepRequests.every((request) => request.to - request.from <= 2 * HOUR_MS)).toBe(true)
  })

  it('leaves half the shared history transport free for live polling during a sweep', async () => {
    const devices = Array.from({ length: 12 }, (_, index) => createDevice(index + 1))
    let initialDone = false
    let inFlight = 0
    let maximumSweepInFlight = 0
    const reconciler = createBreadcrumbHistoryReconciler({
      fetchBreadcrumbs: vi.fn(async () => {
        if (!initialDone) return []
        inFlight += 1
        maximumSweepInFlight = Math.max(maximumSweepInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        inFlight -= 1
        return []
      }),
      onChunk: vi.fn(),
      onProgress: vi.fn(),
      shouldContinue: () => true,
      logger: { warn: vi.fn() },
    })
    reconciler.reconcile({ devices, from: new Date(MISSION_START_MS), until: new Date(NOW_MS) })
    await vi.advanceTimersByTimeAsync(0)
    initialDone = true

    await vi.advanceTimersByTimeAsync(TICK_MS + 60_000)

    expect(maximumSweepInFlight).toBeGreaterThan(0)
    expect(maximumSweepInFlight).toBeLessThanOrEqual(4)
  })

  it('retries the recent window on the next tick after a failed fetch, and names the device', async () => {
    const harness = createLateUploadHarness(1)
    await harness.runFor(10 * MINUTE_MS)
    const uploadedAtMs = Date.now()
    const burst = harness.uploadLateBurst('1', uploadedAtMs - 3 * HOUR_MS, uploadedAtMs - HOUR_MS)
    harness.failures.remaining = 1

    await harness.runFor(2 * TICK_MS + POLL_MS)

    expect(harness.warn).toHaveBeenCalledWith(
      'Tracking breadcrumb anti-entropy check failed for device.',
      expect.objectContaining({ deviceName: 'Tracker 1', error: 'Traccar unavailable' }),
    )
    expect(harness.latestStoreDelayMs(burst, uploadedAtMs)).toBeLessThanOrEqual(2 * TICK_MS + POLL_MS)
  })
})
