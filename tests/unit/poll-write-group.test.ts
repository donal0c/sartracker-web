import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPollWriteGroup } from '../../src/features/tracking/poll-write-group'
import {
  createPollingManager,
  type TrackingHistoryRequestInput,
  type TrackingPollerClient,
} from '../../src/features/tracking/polling-manager'
import type { NormalizedTrackingPosition } from '../../src/features/tracking/tracking-types'

/** Creates a group of numbers with a controllable readiness flag. */
function createGroup(write: (inputs: readonly number[]) => Promise<readonly PromiseSettledResult<string>[]>) {
  const state = { ready: false }
  const group = createPollWriteGroup<number, string>({
    write, isReady: () => state.ready, maxWaitMs: () => 100, setTimeout, clearTimeout,
  })
  return { group, state }
}

const saved = async (inputs: readonly number[]): Promise<readonly PromiseSettledResult<string>[]> =>
  inputs.map((input) => ({ status: 'fulfilled', value: `saved ${input}` }))

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('poll write group [audit P1]', () => {
  it('writes together once ready and gives each input its own outcome', async () => {
    const write = vi.fn(async (inputs: readonly number[]): Promise<readonly PromiseSettledResult<string>[]> =>
      inputs.map((input) => input === 2
        ? { status: 'rejected', reason: new Error('refused') }
        : { status: 'fulfilled', value: `saved ${input}` }))
    const { group, state } = createGroup(write)
    const outcomes = Promise.allSettled([group.add(1), group.add(2), group.add(3)])
    expect(write).not.toHaveBeenCalled()
    state.ready = true
    group.writeIfReady()
    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: 'saved 1' },
      { status: 'rejected', reason: new Error('refused') },
      { status: 'fulfilled', value: 'saved 3' },
    ])
    expect(write.mock.calls).toEqual([[[1, 2, 3]]])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('never holds an input past the bounded wait', async () => {
    const write = vi.fn(saved)
    const { group } = createGroup(write)
    const first = group.add(1)
    await vi.advanceTimersByTimeAsync(99)
    const second = group.add(2)
    expect(write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(Promise.all([first, second])).resolves.toEqual(['saved 1', 'saved 2'])
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('rejects every input whose outcome the store did not confirm', async () => {
    const { group, state } = createGroup(async (inputs) => (await saved(inputs)).slice(0, 1))
    const outcomes = Promise.allSettled([group.add(1), group.add(2)])
    group.writeNow()
    expect((await outcomes).map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    state.ready = true
    const failing = createPollWriteGroup<number, string>({
      write: () => Promise.reject(new Error('disk full')), isReady: () => true, maxWaitMs: () => 100, setTimeout, clearTimeout,
    })
    await expect(failing.add(1)).rejects.toThrow('disk full')
  })
})

describe('live request targets that wait for a group [audit P1]', () => {
  /** Polls ten devices with all eight history slots busy; `answerOne` frees one slot. */
  async function startWithBusySlots() {
    const recorded: string[] = []
    const dispatched: string[] = []
    const answers = new Map<string, (rows: readonly NormalizedTrackingPosition[]) => void>()
    const client: TrackingPollerClient = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(Array.from({ length: 10 }, (_, index) => ({
        device_id: `d${index}`, name: `Unit ${index}`, status: 'online', last_seen: null, unique_id: `u${index}`, category: null,
      }))),
      getCurrentPositions: vi.fn().mockResolvedValue([]),
      getBreadcrumbs: vi.fn((id: string, _from: Date, _to: Date, signal?: AbortSignal) => {
        dispatched.push(id)
        return new Promise<readonly NormalizedTrackingPosition[]>((resolve, reject) => {
          answers.set(id, resolve)
          signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
        })
      }),
    }
    const persistHistoryRequests = vi.fn(async (inputs: readonly TrackingHistoryRequestInput[]) => {
      recorded.push(...inputs.map(({ deviceId }) => deviceId))
      return inputs.map((): PromiseSettledResult<void> => ({ status: 'fulfilled', value: undefined }))
    })
    const poller = createPollingManager(client, {
      intervalMs: 3_600_000, staleThresholdMs: 3_600_000, getHistoryResetKey: () => 'mission-a',
      getInitialBreadcrumbFrom: () => new Date(Date.now() - 60_000),
      persistHistoryRequest: async ({ deviceId }) => { recorded.push(deviceId) },
      persistHistoryRequests,
      onSnapshot: vi.fn(), onStatusChange: vi.fn(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    poller.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(dispatched).toHaveLength(8)
    expect(persistHistoryRequests).toHaveBeenCalledTimes(1)
    return { poller, recorded, dispatched, answerOne: () => answers.get('d0')!([]) }
  }

  it('sends an admitted device to Traccar after the bounded wait even if nobody joins it', async () => {
    const { poller, recorded, dispatched, answerOne } = await startWithBusySlots()
    answerOne()
    await vi.advanceTimersByTimeAsync(900)
    expect(dispatched).toHaveLength(8)
    await vi.advanceTimersByTimeAsync(110)
    expect(dispatched).toEqual(recorded)
    expect(dispatched).toHaveLength(9)
    await poller.stop()
  })

  /**
   * Polls 30 devices whose `slow` ones never answer while every other answers
   * in 20 ms, and returns when each healthy device was sent to Traccar.
   */
  async function dispatchTimesWithSlowDevices(slow: ReadonlySet<string>, holdBackground: boolean) {
    let startedAt = Date.now()
    let slowNow = !holdBackground
    const dispatchedAt = new Map<string, number>()
    let backgroundHeld = 0
    const never = (signal?: AbortSignal) => new Promise<readonly NormalizedTrackingPosition[]>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
    })
    const client: TrackingPollerClient = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(Array.from({ length: 30 }, (_, index) => ({
        device_id: `d${index}`, name: `Unit ${index}`, status: 'online', last_seen: null, unique_id: `u${index}`, category: null,
      }))),
      getCurrentPositions: vi.fn().mockResolvedValue([]),
      getBreadcrumbs: vi.fn((id: string, from: Date, _to: Date, signal?: AbortSignal) => {
        // Live requests cover the last five minutes; catch-up starts at the mission start.
        if (from.getTime() < Date.now() - 10 * 60_000) {
          backgroundHeld += 1
          return never(signal)
        }
        if (!dispatchedAt.has(id)) dispatchedAt.set(id, Date.now() - startedAt)
        return slowNow && slow.has(id) ? never(signal) : new Promise((resolve) => { setTimeout(() => resolve([]), 20) })
      }),
    }
    const poller = createPollingManager(client, {
      intervalMs: 3_600_000, staleThresholdMs: 3_600_000, getHistoryResetKey: () => 'mission-a',
      getInitialBreadcrumbFrom: () => new Date(startedAt - (holdBackground ? 60 : 1) * 60_000),
      persistHistoryRequest: async () => undefined,
      persistHistoryRequests: async (inputs) => inputs.map(() => ({ status: 'fulfilled', value: undefined })),
      onSnapshot: vi.fn(), onStatusChange: vi.fn(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    poller.start()
    if (holdBackground) {
      // The first poll is fast throughout; catch-up then keeps its six slots.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(dispatchedAt.size).toBe(30)
      dispatchedAt.clear()
      slowNow = true
      startedAt = Date.now()
      poller.requestPollNow()
    }
    await vi.advanceTimersByTimeAsync(5_000)
    await poller.stop()
    return { backgroundHeld, healthy: [...dispatchedAt].filter(([id]) => !slow.has(id)).map(([, at]) => at) }
  }

  it('waits for slow trackers once, not once per healthy tracker', async () => {
    const slow = new Set(Array.from({ length: 7 }, (_, index) => `d${index}`))
    const { healthy } = await dispatchTimesWithSlowDevices(slow, false)
    expect(healthy).toHaveLength(23)
    // One bounded wait, then the 22 others at their own 20 ms answers.
    expect(Math.max(...healthy)).toBeLessThanOrEqual(1_000 + 23 * 20)
  })

  it('waits for one slow tracker once while background history holds six slots', async () => {
    const { healthy, backgroundHeld } = await dispatchTimesWithSlowDevices(new Set(['d0']), true)
    expect(backgroundHeld).toBe(6)
    expect(healthy).toHaveLength(29)
    expect(Math.max(...healthy)).toBeLessThanOrEqual(1_000 + 30 * 20)
  })

  it('records a lone target through the grouped write when that is the only one wired', async () => {
    const recorded: string[] = []
    const recordedBeforeRequest: boolean[] = []
    const poller = createPollingManager({
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue([
        { device_id: 'd0', name: 'Unit 0', status: 'online', last_seen: null, unique_id: 'u0', category: null },
      ]),
      getCurrentPositions: vi.fn().mockResolvedValue([]),
      getBreadcrumbs: vi.fn(async (id: string) => { recordedBeforeRequest.push(recorded.includes(id)); return [] }),
    }, {
      intervalMs: 3_600_000, staleThresholdMs: 3_600_000, getHistoryResetKey: () => 'mission-a',
      getInitialBreadcrumbFrom: () => new Date(Date.now() - 60_000),
      persistHistoryRequests: async (inputs) => inputs.map(({ deviceId }) => {
        recorded.push(deviceId)
        return { status: 'fulfilled', value: undefined }
      }),
      onSnapshot: vi.fn(), onStatusChange: vi.fn(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    poller.start()
    await vi.advanceTimersByTimeAsync(10)
    expect(recordedBeforeRequest[0]).toBe(true)
    await poller.stop()
  })

  it('records no target for a device cancelled while it waited', async () => {
    const { poller, recorded, dispatched, answerOne } = await startWithBusySlots()
    answerOne()
    await vi.advanceTimersByTimeAsync(10)
    await poller.stop()
    expect(recorded).toHaveLength(8)
    expect(dispatched).toHaveLength(8)
  })
})

describe('fetched fixes that wait for a group [audit P1]', () => {
  it.each([
    { disk: 'quick', targetSaveMs: 5, heldMs: 20 },
    { disk: 'slow', targetSaveMs: 150, heldMs: 600 },
    { disk: 'very slow', targetSaveMs: 900, heldMs: 1_000 },
  ])('holds fixes on a $disk disk for $heldMs ms while one tracker is unanswered', async ({ targetSaveMs, heldMs }) => {
    const startedAt = Date.now()
    const savedAt: number[] = []
    const poller = createPollingManager({
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(['d0', 'd1', 'd2'].map((id) => (
        { device_id: id, name: id, status: 'online', last_seen: null, unique_id: id, category: null }))),
      getCurrentPositions: vi.fn().mockResolvedValue([]),
      getBreadcrumbs: vi.fn((id: string, _from: Date, _to: Date, signal?: AbortSignal) => {
        if (id !== 'd0') return Promise.resolve([])
        return new Promise<readonly NormalizedTrackingPosition[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
        })
      }),
    }, {
      intervalMs: 3_600_000, staleThresholdMs: 3_600_000, getHistoryResetKey: () => 'mission-a',
      getInitialBreadcrumbFrom: () => new Date(Date.now() - 60_000),
      persistHistoryRequests: async (inputs) => {
        await new Promise((resolve) => { setTimeout(resolve, targetSaveMs) })
        return inputs.map(() => ({ status: 'fulfilled', value: undefined }))
      },
      persistHistoryChunk: async () => ({ changed: false, keptPositions: [] }),
      persistHistoryChunks: async (inputs) => {
        savedAt.push(...inputs.filter(({ phase }) => phase === 'incremental').map(() => Date.now()))
        return { keptPositions: [] }
      },
      onSnapshot: vi.fn(), onStatusChange: vi.fn(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    poller.start()
    await vi.advanceTimersByTimeAsync(targetSaveMs + 2_000)
    await poller.stop()
    // Both answer as soon as their targets are saved, then share one write.
    expect(savedAt.map((at) => at - startedAt)).toEqual([targetSaveMs + heldMs, targetSaveMs + heldMs])
  })
})
