import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createPollingManager,
  type TrackingHistoryChunkPersistenceInput,
  type TrackingPollerClient,
} from '../../src/features/tracking/polling-manager'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import type { NormalizedTrackingPosition } from '../../src/features/tracking/tracking-types'

// Audit P1, review round 3: a history request admitted before Finish keeps one
// mission observation until its fixes are saved, so Finish cannot pass between
// Traccar's answer and the save. The live path is covered against the real
// store in poll-write-batching-real-store.test.ts.

const MISSION = 'mission-finish'
const DEVICE = 'tracker-1'
const MISSION_START = new Date('2026-04-06T00:00:00.000Z')
const START = new Date('2026-04-06T06:00:00.000Z')

const LATE_FIX: NormalizedTrackingPosition = {
  id: 'late-fix', device_id: DEVICE, lat: 52.1, lon: -9.7, altitude: null, speed: null, battery: null,
  accuracy: null, timestamp: '2026-04-06T00:10:00.000Z', timestamp_source: 'fix', fix_time_unverified: false,
  source: 'traccar', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
}

beforeEach(() => { vi.useFakeTimers({ now: START }) })
afterEach(() => { vi.useRealTimers() })

/** Runs the real poller and Finish fence; `holds` picks the one background request to keep open. */
async function finishDuringBackgroundRequest(options: {
  readonly grouped: boolean
  readonly holds: (from: Date, requestCount: number) => boolean
  readonly settleMs: number
}) {
  const saved: string[] = []
  const phases: string[] = []
  const save = async (input: TrackingHistoryChunkPersistenceInput) => {
    // A turn of the event loop, as a real store call takes.
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    if (input.positions.length > 0) phases.push(input.phase)
    saved.push(...input.positions.map(({ id }) => id))
    return { changed: input.positions.length > 0, keptPositions: input.positions }
  }
  let answer: (() => void) | null = null
  let requestCount = 0
  const client: TrackingPollerClient = {
    authenticate: vi.fn().mockResolvedValue(undefined),
    getDevices: vi.fn().mockResolvedValue([{
      device_id: DEVICE, name: 'Unit 1', status: 'online', last_seen: START.toISOString(), unique_id: DEVICE, category: null,
    }]),
    getCurrentPositions: vi.fn().mockResolvedValue([]),
    getBreadcrumbs: vi.fn(async (_id: string, from: Date) => {
      requestCount += 1
      if (answer !== null || !options.holds(from, requestCount)) return []
      await new Promise<void>((resolve) => { answer = resolve })
      return [LATE_FIX]
    }),
  }
  const custody = createRejectionEvidenceDelivery({
    missionStore: { recordIngestRejections: vi.fn() }, applyRejections: vi.fn(), applyEvidenceHealth: vi.fn(),
  })
  const poller = createPollingManager(client, {
    intervalMs: 3_600_000,
    historyAntiEntropyIntervalMs: 60_000,
    staleThresholdMs: 3_600_000,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getHistoryResetKey: () => MISSION,
    getInitialBreadcrumbFrom: () => MISSION_START,
    getInitialBreadcrumbs: async () => [],
    beginMissionEvidenceObservation: custody.beginMissionObservation,
    persistHistoryChunk: save,
    ...(options.grouped
      ? { persistHistoryChunks: async (inputs) => {
          const results = await Promise.all(inputs.map(save))
          return { keptPositions: results.flatMap(({ keptPositions }) => keptPositions) }
        } }
      : {}),
    onSnapshot: vi.fn().mockResolvedValue(undefined),
    onStatusChange: vi.fn(),
  } as Parameters<typeof createPollingManager>[1])
  poller.start()
  await vi.advanceTimersByTimeAsync(options.settleMs)
  expect(answer).not.toBeNull()

  let savedAtFinish: readonly string[] | null = null
  const finishing = custody.runWithMissionFinishFence(MISSION, async () => { savedAtFinish = [...saved] })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(savedAtFinish).toBeNull()
  answer!()
  await vi.advanceTimersByTimeAsync(5_000)
  await finishing
  const requestsAtFinish = requestCount
  await vi.advanceTimersByTimeAsync(180_000)
  await poller.stop()
  return { savedAtFinish, phases, requestsAfterFinish: requestCount - requestsAtFinish }
}

describe('background history requests underway at Finish [audit P1]', () => {
  const firstCatchUpWindow = (from: Date) => from.getTime() === MISSION_START.getTime()

  it.each([
    { name: 'a grouped catch-up window', grouped: true, holds: firstCatchUpWindow, settleMs: 2_000, phase: 'initial' },
    { name: 'a single catch-up window', grouped: false, holds: firstCatchUpWindow, settleMs: 2_000, phase: 'initial' },
    {
      name: 'a re-check window', grouped: true, settleMs: 120_000, phase: 'anti_entropy',
      holds: () => Date.now() >= START.getTime() + 60_000,
    },
  ])('saves the fixes of $name before the mission finishes', async ({ phase, ...options }) => {
    const outcome = await finishDuringBackgroundRequest(options)
    expect(outcome.savedAtFinish).toEqual([LATE_FIX.id])
    expect(outcome.phases).toEqual([phase])
    // Finish waits for that one window only; no later window is requested.
    expect(outcome.requestsAfterFinish).toBe(0)
  })
})
