import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createBreadcrumbHistoryReconciler,
  type BreadcrumbHistoryChunk,
  type BreadcrumbHistoryProgress,
  type BreadcrumbHistoryReconcilerOptions,
} from '../../src/features/tracking/breadcrumb-history-reconciler'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
} from '../../src/features/tracking/tracking-types'

// DON-338 piece 2 review: the real reconciler writing into the real mission
// store, so completion claims and durable checkpoints are checked where they
// live, not in a test Set.

const SECOND_MS = 1_000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const POLL_MS = 30 * SECOND_MS
const TICK_MS = 5 * MINUTE_MS
const MISSION_START_MS = Date.parse('2026-11-07T08:00:00.000Z')
const NOW_MS = MISSION_START_MS + 12 * HOUR_MS
const TOO_LARGE_MESSAGE =
  "Error invoking remote method 'sartracker:traccar-http-request': Error: Traccar response is too large."
const TIMED_OUT_MESSAGE =
  "Error invoking remote method 'sartracker:traccar-http-request': Error: Traccar request timed out after 10000 ms."

type RealStore = {
  readonly close: () => void
  readonly createMission: (input: { readonly name: string; readonly start_time?: string }) => Promise<{ readonly id: string }>
  readonly upsertDevice: (input: Record<string, unknown>) => Promise<unknown>
  readonly persistTrackingPositionsBulk: (input: Record<string, unknown>) => Promise<unknown>
  readonly countPositions: (missionId: string, deviceId?: string) => Promise<number>
  readonly listTrackingHistoryCheckpoints: (missionId: string) => Promise<readonly {
    readonly device_id: string
    readonly history_from: string
    readonly reconciled_until: string
  }[]>
}

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

type ServerFix = { readonly id: string; readonly fixMs: number; readonly serverMs: number }
type FakeRequest = {
  readonly deviceId: string
  readonly startedAtMs: number
  readonly fromMs: number
  readonly toMs: number
  readonly failed: boolean
}
type RequestRule = (request: { readonly deviceId: string; readonly fromMs: number; readonly toMs: number }) =>
  { readonly error: Error | null; readonly delayMs?: number }

let userDataPath: string | undefined
let store: RealStore | undefined

function createDevice(index: number): NormalizedTrackingDevice {
  return {
    device_id: String(index),
    name: `Tracker ${index}`,
    status: 'online',
    last_seen: null,
    unique_id: `tracker-${index}`,
    category: null,
  }
}

function lowerBound(fixes: readonly ServerFix[], targetMs: number): number {
  let low = 0
  let high = fixes.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (fixes[middle]!.fixMs < targetMs) low = middle + 1
    else high = middle
  }
  return low
}

/** The real reconciler persisting every chunk into a real mission store, like the polling manager does. */
async function createRealStoreHarness(options: {
  readonly deviceCount: number
  readonly intervalMs: number
  readonly rule: RequestRule
  readonly rejectWrite?: (chunk: BreadcrumbHistoryChunk) => boolean
  readonly beforeWrite?: (chunk: BreadcrumbHistoryChunk) => Promise<void> | undefined
  readonly missionStartMs?: number
  readonly reconcilerOptions?: Partial<BreadcrumbHistoryReconcilerOptions>
}) {
  const missionStartMs = options.missionStartMs ?? MISSION_START_MS
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-reconciler-real-store-'))
  const realStore = createElectronMissionStore({ userDataPath })
  store = realStore
  const mission = await realStore.createMission({
    name: 'Reconciler Real Store',
    start_time: new Date(missionStartMs).toISOString(),
  })
  const devices = Array.from({ length: options.deviceCount }, (_, index) => createDevice(index + 1))
  const fixesByDevice = new Map<string, ServerFix[]>()
  for (const device of devices) {
    await realStore.upsertDevice({
      mission_id: mission.id,
      device_id: device.device_id,
      name: device.name,
      color: '#ff0000',
      status: 'online',
    })
    const fixes: ServerFix[] = []
    for (let fixMs = missionStartMs; fixMs <= NOW_MS; fixMs += options.intervalMs) {
      fixes.push({ id: `${device.device_id}-${fixMs}`, fixMs, serverMs: fixMs })
    }
    fixesByDevice.set(device.device_id, fixes)
  }
  const requests: FakeRequest[] = []
  const progressCalls: BreadcrumbHistoryProgress[] = []
  const inFlightByDevice = new Map<string, number>()
  const maxInFlightByDevice = new Map<string, number>()
  const fetchBreadcrumbs = async (deviceId: string, from: Date, to: Date): Promise<readonly NormalizedTrackingPosition[]> => {
    const fromMs = from.getTime()
    const toMs = to.getTime()
    const startedAtMs = Date.now()
    const inFlight = (inFlightByDevice.get(deviceId) ?? 0) + 1
    inFlightByDevice.set(deviceId, inFlight)
    maxInFlightByDevice.set(deviceId, Math.max(maxInFlightByDevice.get(deviceId) ?? 0, inFlight))
    const { error, delayMs = 0 } = options.rule({ deviceId, fromMs, toMs })
    try {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
    } finally {
      inFlightByDevice.set(deviceId, (inFlightByDevice.get(deviceId) ?? 1) - 1)
    }
    requests.push({ deviceId, startedAtMs, fromMs, toMs, failed: error !== null })
    if (error !== null) throw error
    const fixes = fixesByDevice.get(deviceId) ?? []
    return fixes
      .slice(lowerBound(fixes, fromMs), lowerBound(fixes, toMs + 1))
      .filter((fix) => fix.serverMs <= Date.now())
      .map((fix) => ({
        id: fix.id,
        device_id: deviceId,
        lat: 52 + (fix.fixMs - missionStartMs) / HOUR_MS * 1e-3,
        lon: -9,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        timestamp: new Date(fix.fixMs).toISOString(),
        timestamp_source: 'fix' as const,
        source: 'traccar' as const,
        data_origin: 'live' as const,
        cache_age_seconds: null,
        device_cache_stale: false,
      }))
  }
  const persist = async (chunk: BreadcrumbHistoryChunk): Promise<void> => {
    if (options.beforeWrite) await options.beforeWrite(chunk)
    if (options.rejectWrite?.(chunk)) throw new Error('SQLITE_BUSY')
    await realStore.persistTrackingPositionsBulk({
      mission_id: mission.id,
      positions: chunk.positions.map((position) => ({
        source_position_id: position.id,
        device_id: position.device_id,
        lat: position.lat,
        lon: position.lon,
        altitude: position.altitude,
        speed: position.speed,
        battery: position.battery,
        accuracy: position.accuracy,
        source: position.source,
        timestamp: position.timestamp,
        timestamp_source: 'fix',
        data_origin: position.data_origin,
      })),
      checkpoints: [{
        device_id: chunk.deviceId,
        history_from: chunk.historyFrom.toISOString(),
        reconciled_from: chunk.from.toISOString(),
        reconciled_until: chunk.to.toISOString(),
      }],
    })
  }
  const reconciler = createBreadcrumbHistoryReconciler({
    fetchBreadcrumbs,
    onChunk: persist,
    onProgress: (progress) => { progressCalls.push(progress) },
    shouldContinue: () => true,
    logger: { warn: vi.fn() },
    ...options.reconcilerOptions,
  })
  const runFor = async (durationMs: number): Promise<void> => {
    const endMs = Date.now() + durationMs
    while (Date.now() < endMs) {
      reconciler.reconcile({ devices, from: new Date(missionStartMs), until: new Date(Date.now()) })
      await vi.advanceTimersByTimeAsync(Math.min(POLL_MS, endMs - Date.now()))
    }
  }
  const uploadLateBurst = (deviceId: string, fromMs: number, toMs: number, stepMs: number): number => {
    const fixes = fixesByDevice.get(deviceId)!
    let count = 0
    for (let fixMs = fromMs; fixMs <= toMs; fixMs += stepMs) {
      fixes.push({ id: `${deviceId}-late-${fixMs}`, fixMs: fixMs + 1, serverMs: Date.now() })
      count += 1
    }
    fixes.sort((left, right) => left.fixMs - right.fixMs)
    return count
  }
  const serverFixCount = (deviceId: string): number => fixesByDevice.get(deviceId)!.length
  const checkpointOf = async (deviceId: string) =>
    (await realStore.listTrackingHistoryCheckpoints(mission.id)).find((checkpoint) => checkpoint.device_id === deviceId)
  const storedCount = (deviceId: string): Promise<number> => realStore.countPositions(mission.id, deviceId)
  return {
    reconciler, requests, progressCalls, runFor, uploadLateBurst, serverFixCount, checkpointOf, storedCount,
    maxInFlightByDevice,
  }
}

describe('history catch-up against the real mission store [DON-338 review]', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    vi.setSystemTime(NOW_MS)
  })

  afterEach(async () => {
    vi.useRealTimers()
    store?.close()
    store = undefined
    if (userDataPath !== undefined) {
      await rm(userDataPath, { recursive: true, force: true })
      userDataPath = undefined
    }
  })

  it('[DON-435] keeps the original mission range through a write retry after a clock rollback', async () => {
    const from = new Date(NOW_MS - 4 * HOUR_MS)
    const until = new Date(NOW_MS - 2 * HOUR_MS)
    let busy = true
    const harness = await createRealStoreHarness({
      deviceCount: 1, intervalMs: MINUTE_MS, missionStartMs: +from,
      rule: () => ({ error: null }),
      rejectWrite: () => busy,
    })
    harness.reconciler.reconcile({ devices: [createDevice(1)], from, until })
    await vi.advanceTimersByTimeAsync(500)
    expect(await harness.checkpointOf('1')).toBeUndefined()
    busy = false
    vi.setSystemTime(Date.now() - HOUR_MS)
    await vi.advanceTimersByTimeAsync(500)
    expect(harness.requests).toHaveLength(2)
    expect(await harness.checkpointOf('1')).toMatchObject({
      history_from: from.toISOString(),
      reconciled_until: until.toISOString(),
    })
    expect(await harness.storedCount('1')).toBe(121)
    harness.reconciler.reset()
  })

  it.each(['HTTP 503', 'Network error', 'write'])('[DON-422] repairs %s without checkpointing past missing history', async (failure) => {
    const from = MISSION_START_MS + 2 * HOUR_MS
    const to = from + 2 * HOUR_MS
    let broken = true
    const affected = (id: string, start: number, end: number) =>
      broken && id === '1' && start < to && end > from
    const harness = await createRealStoreHarness({
      deviceCount: 2,
      intervalMs: MINUTE_MS,
      rule: ({ deviceId, fromMs, toMs }) => ({
        error: failure !== 'write' && affected(deviceId, fromMs, toMs) ? new Error(failure) : null,
      }),
      rejectWrite: (chunk) => failure === 'write' && affected(chunk.deviceId, +chunk.from, +chunk.to),
    })
    // Let SQLite writes settle between fake clock jumps.
    for (let second = 0; second < 90; second++) await harness.runFor(SECOND_MS)
    expect(harness.reconciler.getProgress()).toMatchObject({
      complete: false,
      pendingDeviceCount: 0,
      failedDeviceNames: ['Tracker 1'],
      historyGaps: [{ from: new Date(from).toISOString(), to: new Date(to).toISOString(), attempts: 3 }],
    })
    expect((await harness.checkpointOf('1'))?.reconciled_until).toBe(new Date(from).toISOString())
    // Both endpoints are included in adjacent successful writes.
    const missing = (to - from) / MINUTE_MS - 1
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1') - missing)
    expect(await harness.storedCount('2')).toBe(harness.serverFixCount('2'))
    broken = false
    for (let tick = 0; tick < 8; tick++) {
      for (let step = 0; step < 60; step++) await harness.runFor(TICK_MS / 60)
      if (Date.parse((await harness.checkpointOf('1'))!.reconciled_until) >= NOW_MS) break
    }
    expect(harness.reconciler.getProgress().historyGaps).toEqual([])
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1'))
    expect(Date.parse((await harness.checkpointOf('1'))!.reconciled_until)).toBeGreaterThanOrEqual(NOW_MS)
  })

  it('[DON-422] rejoins SQLite when a gap heals while the earlier prefix is waiting to commit', async () => {
    const original = MISSION_START_MS + 2 * HOUR_MS
    let broken = true
    let release!: () => void
    const prefix = new Promise<void>((resolve) => { release = resolve })
    const harness = await createRealStoreHarness({
      deviceCount: 1, intervalMs: MINUTE_MS,
      rule: ({ fromMs }) => ({ error: broken && fromMs === original ? new Error('HTTP 503') : null }),
      beforeWrite: (chunk) => +chunk.from === MISSION_START_MS ? prefix : undefined,
      reconcilerOptions: { antiEntropyRecentWindowMs: HOUR_MS, antiEntropyOlderChunksPerTick: 1 },
    })
    harness.reconciler.reconcile({ devices: [createDevice(1)], from: new Date(original), until: new Date(NOW_MS) })
    for (let second = 0; second < 60; second++) await vi.advanceTimersByTimeAsync(SECOND_MS)
    expect(harness.reconciler.getProgress().historyGaps).toHaveLength(1)
    broken = false
    for (let second = 0; second < 300; second++) await harness.runFor(SECOND_MS)
    expect(harness.reconciler.getProgress().historyGaps).toEqual([])
    release()
    for (let second = 0; second < 300; second++) await harness.runFor(SECOND_MS)
    const checkpoint = await harness.checkpointOf('1')
    expect(checkpoint?.history_from).toBe(new Date(MISSION_START_MS).toISOString())
    expect(Date.parse(checkpoint!.reconciled_until)).toBeGreaterThanOrEqual(NOW_MS)
  })

  it('never reports catch-up complete while a history gap is unfilled (finding 1)', async () => {
    const badFromMs = MISSION_START_MS + 2 * HOUR_MS + MINUTE_MS
    const badToMs = badFromMs + MINUTE_MS
    const server = { broken: true }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => ({
        error: server.broken && fromMs <= badToMs && toMs >= badFromMs ? new Error(TOO_LARGE_MESSAGE) : null,
      }),
    })

    await harness.runFor(15 * MINUTE_MS)

    const progress = harness.reconciler.getProgress()
    expect(progress.historyGaps.length).toBeGreaterThan(0)
    expect(progress.complete).toBe(false)
    // No published progress, in either phase, claims completion with a gap open.
    expect(harness.progressCalls.filter((call) => call.complete && call.historyGaps.length > 0)).toEqual([])
    expect(harness.progressCalls.some((call) => call.phase === 'initial' && call.complete)).toBe(false)
    // The durable checkpoint stops before the unfetchable minute: nothing past it is claimed
    // reconciled. (A reported gap may start a little earlier than the bad minute, because it
    // records whole failed windows.)
    const gapStartMs = Math.min(...progress.historyGaps.map((gap) => Date.parse(gap.from)))
    expect(gapStartMs).toBeLessThanOrEqual(badFromMs)
    const checkpoint = await harness.checkpointOf('1')
    expect(Date.parse(checkpoint!.reconciled_until)).toBeLessThanOrEqual(badFromMs)
    expect(await harness.storedCount('1')).toBeLessThan(harness.serverFixCount('1'))

    server.broken = false
    await harness.runFor(TICK_MS + POLL_MS)

    expect(harness.reconciler.getProgress().historyGaps).toEqual([])
    expect(harness.reconciler.getProgress().complete).toBe(true)
    // Filling the last gap publishes the initial completion the polling manager waits for.
    expect(harness.progressCalls.at(-1)?.complete).toBe(true)
    expect(harness.progressCalls.some((call) => call.phase === 'initial' && call.complete)).toBe(true)
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1'))
  })

  it('[DON-349] P-1: the store checkpoint catches up to now after an initial catch-up gap is filled', async () => {
    // A failed window during the first catch-up records a gap and moves on.
    // Once the gap is filled the store's contiguous checkpoint must rejoin the
    // live edge, not creep forward one re-check window per tick hours behind.
    const badFromMs = MISSION_START_MS + 2 * HOUR_MS + MINUTE_MS
    const badToMs = badFromMs + MINUTE_MS
    const server = { broken: true }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => ({
        error: server.broken && fromMs <= badToMs && toMs >= badFromMs ? new Error(TOO_LARGE_MESSAGE) : null,
      }),
    })
    await harness.runFor(15 * MINUTE_MS)
    const whileBroken = await harness.checkpointOf('1')
    expect(Date.parse(whileBroken!.reconciled_until)).toBeLessThanOrEqual(badToMs)

    server.broken = false
    await harness.runFor(12 * TICK_MS)

    const checkpoint = await harness.checkpointOf('1')
    expect(Date.parse(checkpoint!.reconciled_until)).toBeGreaterThanOrEqual(Date.now() - 2 * TICK_MS)
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1'))
  })

  it('[DON-349] P-1: the checkpoint still catches up when a later gap heals from its far end first', async () => {
    // Two gaps. The rejoin walk reaches the second while its first slice still
    // fails; its tail is filled first. The walk must restart from where the
    // checkpoint stops, not from the end of that gap.
    const firstFromMs = MISSION_START_MS + 2 * HOUR_MS
    const firstToMs = firstFromMs + 5 * MINUTE_MS
    const headFromMs = MISSION_START_MS + 3 * HOUR_MS
    const headToMs = headFromMs + 5 * MINUTE_MS
    const tailToMs = headToMs + 20 * MINUTE_MS
    const server = { firstBroken: true, headBroken: true, tailBroken: true }
    const touches = (fromMs: number, toMs: number, rangeFromMs: number, rangeToMs: number): boolean =>
      fromMs < rangeToMs && toMs > rangeFromMs
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => ({
        error: (server.firstBroken && touches(fromMs, toMs, firstFromMs, firstToMs))
          || (server.headBroken && touches(fromMs, toMs, headFromMs, headToMs))
          || (server.tailBroken && touches(fromMs, toMs, headToMs, tailToMs))
          ? new Error(TOO_LARGE_MESSAGE)
          : null,
      }),
    })
    await harness.runFor(15 * MINUTE_MS)
    server.firstBroken = false
    await harness.runFor(6 * TICK_MS)
    server.tailBroken = false
    await harness.runFor(6 * TICK_MS)
    expect(Date.parse((await harness.checkpointOf('1'))!.reconciled_until)).toBeLessThanOrEqual(headToMs)

    server.headBroken = false
    await harness.runFor(12 * TICK_MS)

    const checkpoint = await harness.checkpointOf('1')
    expect(Date.parse(checkpoint!.reconciled_until)).toBeGreaterThanOrEqual(Date.now() - 2 * TICK_MS)
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1'))
  })

  it('does not report the re-check complete while a re-check gap is unfilled (finding 1)', async () => {
    const server = { broken: false }
    const badFromMs = NOW_MS - 3 * HOUR_MS
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => ({
        error: server.broken && fromMs <= badFromMs + MINUTE_MS && toMs >= badFromMs ? new Error(TOO_LARGE_MESSAGE) : null,
      }),
    })
    await harness.runFor(5 * MINUTE_MS)
    server.broken = true

    await harness.runFor(2 * TICK_MS)

    const antiEntropyCalls = harness.progressCalls.filter((call) => call.phase === 'anti_entropy')
    expect(antiEntropyCalls.at(-1)?.historyGaps.length).toBeGreaterThan(0)
    expect(antiEntropyCalls.filter((call) => call.complete && call.historyGaps.length > 0)).toEqual([])
    expect(harness.reconciler.getProgress().complete).toBe(false)
  })

  it('keeps healthy devices on the 5-minute re-check while one device times out at every size (finding 2)', async () => {
    const server = { aSlow: false }
    const harness = await createRealStoreHarness({
      deviceCount: 2,
      intervalMs: 10 * SECOND_MS,
      // Like the Traccar client: four 10 s attempts with backoff before it gives up.
      rule: ({ deviceId }) => server.aSlow && deviceId === '1'
        ? { error: new Error(TIMED_OUT_MESSAGE), delayMs: 47 * SECOND_MS }
        : { error: null },
    })
    await harness.runFor(5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().complete).toBe(true)
    server.aSlow = true
    await harness.runFor(TICK_MS)
    const storedBefore = await harness.storedCount('2')
    const burst = harness.uploadLateBurst('2', Date.now() - 4 * HOUR_MS, Date.now() - HOUR_MS, MINUTE_MS)
    const uploadedAtMs = Date.now()

    await harness.runFor(TICK_MS + 2 * POLL_MS)

    expect(await harness.storedCount('2')).toBe(storedBefore + burst)
    // Device 1's work in any one tick is bounded, and what it could not reach is published, not claimed.
    const aRequests = harness.requests.filter((request) => request.deviceId === '1' && request.startedAtMs >= uploadedAtMs - TICK_MS)
    const perTick = new Map<number, number>()
    for (const request of aRequests) {
      const tick = Math.floor((request.startedAtMs - NOW_MS) / TICK_MS)
      perTick.set(tick, (perTick.get(tick) ?? 0) + 1)
    }
    expect(Math.max(...perTick.values())).toBeLessThanOrEqual(12)
    const progress = harness.reconciler.getProgress()
    expect(progress.complete).toBe(false)
    expect(progress.failedDeviceNames).toContain('Tracker 1')
    expect(progress.recheckBacklog.some((range) => range.deviceId === '1')).toBe(true)
  })

  it('re-checks the oldest range of a long mission within a bounded number of ticks (round 3, item 1)', async () => {
    // 36 h of history; each request takes 30 s and a device may spend 150 s per
    // tick, so a tick re-reads 10 h: the 6 h recent window plus 4 h of older history.
    const missionStartMs = NOW_MS - 36 * HOUR_MS
    const server = { slow: false }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: MINUTE_MS,
      missionStartMs,
      reconcilerOptions: { antiEntropyDeviceTimeBudgetMs: 150 * SECOND_MS },
      rule: () => ({ error: null, delayMs: server.slow ? 30 * SECOND_MS : 0 }),
    })
    await harness.runFor(POLL_MS)
    expect(harness.reconciler.getProgress().complete).toBe(true)
    server.slow = true
    // A phone uploads one fix from the first hour of the mission.
    harness.uploadLateBurst('1', missionStartMs + 30 * MINUTE_MS, missionStartMs + 30 * MINUTE_MS, MINUTE_MS)

    // The reconciler's bound: 30 h of older history in 6 h passes chunks, 4 h
    // re-read per tick, is ceil(30 / 6) x ceil(6 / 4) = 10 ticks per pass, and
    // any range is reached within two passes.
    const boundTicks = 20
    let deliveredAfterTicks: number | null = null
    for (let tick = 1; tick <= boundTicks && deliveredAfterTicks === null; tick += 1) {
      await harness.runFor(TICK_MS)
      if (await harness.storedCount('1') === harness.serverFixCount('1')) deliveredAfterTicks = tick
    }
    expect(deliveredAfterTicks).not.toBeNull()
    expect(deliveredAfterTicks!).toBeLessThanOrEqual(boundTicks)
  })

  it('retries every slice of a merged gap, not only its still-failing first slice (round 3, items 2 and 3)', async () => {
    // A 36 h mission keeps the older re-check pass away from the gap for
    // several ticks, so only gap retries can fill its recovered part.
    const missionStartMs = NOW_MS - 36 * HOUR_MS
    const badFromMs = missionStartMs + 2 * HOUR_MS
    const server = { brokenFromMs: badFromMs, brokenToMs: badFromMs + 20 * MINUTE_MS, delayMs: 0 }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      missionStartMs,
      rule: ({ fromMs, toMs }) => ({
        error: fromMs < server.brokenToMs && toMs > server.brokenFromMs ? new Error(TOO_LARGE_MESSAGE) : null,
        delayMs: server.delayMs,
      }),
    })
    await harness.runFor(5 * MINUTE_MS)
    const gaps = harness.reconciler.getProgress().historyGaps
    expect(gaps).toHaveLength(1)
    const gapFromMs = Date.parse(gaps[0]!.from)
    const gapToMs = Date.parse(gaps[0]!.to)
    expect(gapToMs - gapFromMs).toBeGreaterThan(10 * MINUTE_MS)

    // The server recovers everywhere except the gap's first minute.
    server.brokenFromMs = gapFromMs
    server.brokenToMs = gapFromMs + MINUTE_MS
    server.delayMs = SECOND_MS
    await harness.runFor(3 * TICK_MS)

    const remaining = harness.reconciler.getProgress().historyGaps
    expect(remaining).toHaveLength(1)
    // The still-failing head stays reported; the recovered remainder is filled.
    expect(Date.parse(remaining[0]!.from)).toBeLessThanOrEqual(gapFromMs + MINUTE_MS)
    expect(Date.parse(remaining[0]!.to)).toBeLessThanOrEqual(gapFromMs + 5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().complete).toBe(false)
    // One request per device at a time, across the sweep and gap retries.
    expect(harness.maxInFlightByDevice.get('1')).toBe(1)
  })

  // Round 4: four schedules that starved or overlapped under the staged tick.
  // Each runs the real reconciler into the real store.

  it('reaches the middle of the recent window for a dense device (round 4, defect 1)', async () => {
    // Replies over 5 minutes are too large, so every re-check request is 5 minutes
    // wide; each takes 10 s and a device may spend 150 s per tick.
    const missionStartMs = NOW_MS - 12 * HOUR_MS
    const server = { slow: false }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: MINUTE_MS,
      missionStartMs,
      reconcilerOptions: {
        antiEntropyRecentWindowMs: 3 * HOUR_MS,
        antiEntropyDeviceTimeBudgetMs: 150 * SECOND_MS,
      },
      rule: ({ fromMs, toMs }) => ({
        error: toMs - fromMs > 5 * MINUTE_MS ? new Error(TOO_LARGE_MESSAGE) : null,
        delayMs: server.slow ? 10 * SECOND_MS : 0,
      }),
    })
    await harness.runFor(5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().phase).toBe('anti_entropy')
    server.slow = true
    await harness.runFor(TICK_MS)
    // A phone uploads one fix from the middle of the 3 h recent window.
    harness.uploadLateBurst('1', Date.now() - 90 * MINUTE_MS, Date.now() - 90 * MINUTE_MS, MINUTE_MS)

    // Bound: about 14 requests per turn over two lanes is at least 7 per lane;
    // with one narrowing retry per four successes, 36 recent slices take at
    // most ceil(36 / 5) = 8 turns, one turn per tick.
    const boundTicks = 8
    let deliveredAfterTicks: number | null = null
    for (let tick = 1; tick <= boundTicks && deliveredAfterTicks === null; tick += 1) {
      await harness.runFor(TICK_MS)
      if (await harness.storedCount('1') === harness.serverFixCount('1')) deliveredAfterTicks = tick
    }
    expect(deliveredAfterTicks).not.toBeNull()
    expect(harness.maxInFlightByDevice.get('1')).toBe(1)
  })

  it('retries a recovered gap while another initial window keeps failing (round 4, defect 2)', async () => {
    const gapMs = MISSION_START_MS + 2 * HOUR_MS + MINUTE_MS
    const brokenMs = MISSION_START_MS + 8 * HOUR_MS
    const server = { gapBroken: true }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => {
        if (server.gapBroken && fromMs <= gapMs + MINUTE_MS && toMs >= gapMs) return { error: new Error(TOO_LARGE_MESSAGE) }
        if (fromMs <= brokenMs + MINUTE_MS && toMs >= brokenMs) return { error: new Error('Traccar HTTP 500 Internal Server Error') }
        return { error: null }
      },
    })
    for (let second = 0; second < 300; second++) await harness.runFor(SECOND_MS)
    // Both failures now have visible ranges, including the HTTP 500 [DON-422].
    expect(harness.reconciler.getProgress().historyGaps).toMatchObject([
      { reason: 'oversized' }, { reason: 'unconfirmed' },
    ])

    server.gapBroken = false
    await harness.runFor(2 * TICK_MS + POLL_MS)

    const progress = harness.reconciler.getProgress()
    // The still-failing initial window stays visible.
    expect(progress.historyGaps).toHaveLength(1)
    expect(Date.parse(progress.historyGaps[0]!.from)).toBeGreaterThan(gapMs + MINUTE_MS)
    expect(Date.parse(progress.historyGaps[0]!.from)).toBeLessThanOrEqual(brokenMs)
    expect(Date.parse(progress.historyGaps[0]!.to)).toBeGreaterThanOrEqual(brokenMs)
    expect(progress.complete).toBe(false)
    expect(progress.failedDeviceNames).toContain('Tracker 1')
    expect(harness.maxInFlightByDevice.get('1')).toBe(1)
  })

  it('keeps re-checking older history and gaps while the recent window fails (round 4, defect 3)', async () => {
    const gapMs = MISSION_START_MS + 2 * HOUR_MS + MINUTE_MS
    const server = { gapBroken: true, recentBrokenFromMs: Number.POSITIVE_INFINITY }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: ({ fromMs, toMs }) => {
        if (server.gapBroken && fromMs <= gapMs + MINUTE_MS && toMs >= gapMs) return { error: new Error(TOO_LARGE_MESSAGE) }
        if (toMs > server.recentBrokenFromMs) return { error: new Error('Traccar HTTP 500 Internal Server Error') }
        return { error: null }
      },
    })
    await harness.runFor(5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().historyGaps).toHaveLength(1)

    server.gapBroken = false
    server.recentBrokenFromMs = Date.now() - 2 * HOUR_MS
    const lateFixMs = MISSION_START_MS + 4 * HOUR_MS
    harness.uploadLateBurst('1', lateFixMs, lateFixMs, MINUTE_MS)
    await harness.runFor(3 * TICK_MS + POLL_MS)

    const progress = harness.reconciler.getProgress()
    expect(progress.historyGaps).toEqual([])
    expect(await harness.storedCount('1')).toBe(harness.serverFixCount('1'))
    // The failing recent window stays visible, never claimed.
    expect(progress.complete).toBe(false)
    expect(progress.failedDeviceNames).toContain('Tracker 1')
    expect(progress.recheckBacklog.length).toBeGreaterThan(0)
  })

  it('never overlaps initial requests after suspend and range expansion (round 4, defect 4)', async () => {
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: 10 * SECOND_MS,
      rule: () => ({ error: null, delayMs: 20 * SECOND_MS }),
    })
    const devices = [createDevice(1)]
    harness.reconciler.reconcile({ devices, from: new Date(MISSION_START_MS), until: new Date(Date.now()) })
    await vi.advanceTimersByTimeAsync(SECOND_MS)
    harness.reconciler.suspend()
    // Resume with an earlier mission start: the device's job is replaced.
    harness.reconciler.reconcile({ devices, from: new Date(MISSION_START_MS - 2 * HOUR_MS), until: new Date(Date.now()) })
    await vi.advanceTimersByTimeAsync(2 * MINUTE_MS)

    expect(harness.maxInFlightByDevice.get('1')).toBe(1)
  })

  it('retries a recovered gap slice while later gap tails keep growing (round 5)', async () => {
    // A 5-minute gap early in the mission, and from 10 minutes after now every
    // reply is too large, so each new recent slice becomes a gap that extends
    // a tail ahead of the gap cursor. Three re-check requests per tick.
    const gapMs = MISSION_START_MS + 2 * HOUR_MS + MINUTE_MS
    const tailFromMs = NOW_MS + 10 * MINUTE_MS
    const server = { gapBroken: true, tailRequests: 0, recoveredAtMs: null as number | null }
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: MINUTE_MS,
      reconcilerOptions: {
        antiEntropyRecentWindowMs: 15 * MINUTE_MS,
        antiEntropyRequestsPerDevicePerTick: 3,
      },
      rule: ({ fromMs, toMs }) => {
        if (toMs > tailFromMs) {
          server.tailRequests += 1
          return { error: new Error(TOO_LARGE_MESSAGE) }
        }
        if (server.gapBroken && fromMs <= gapMs + MINUTE_MS && toMs >= gapMs) {
          // The first retry once the tail exists fails; then the range recovers.
          if (server.tailRequests >= 4) {
            server.gapBroken = false
            server.recoveredAtMs = Date.now()
          }
          return { error: new Error(TOO_LARGE_MESSAGE) }
        }
        return { error: null }
      },
    })
    await harness.runFor(5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().historyGaps).toHaveLength(1)
    for (let tick = 0; tick < 60 && server.recoveredAtMs === null; tick += 1) await harness.runFor(TICK_MS)
    expect(server.recoveredAtMs).not.toBeNull()
    harness.uploadLateBurst('1', gapMs, gapMs, MINUTE_MS)
    const gapSlices = harness.reconciler.getProgress().historyGaps
      .reduce((total, gap) => total + Math.ceil((Date.parse(gap.to) - Date.parse(gap.from)) / (5 * MINUTE_MS)), 0)

    // Bound: the running cycle ends at the gap extent frozen when it started
    // (no more than the slices open now), and the gap lane gets at least
    // floor(3 / 3) = 1 request a turn, so the recovered slice is retried
    // within gapSlices turns plus the turn in progress and the planning tick.
    const boundTicks = gapSlices + 2
    let deliveredAfterTicks: number | null = null
    for (let tick = 1; tick <= boundTicks && deliveredAfterTicks === null; tick += 1) {
      await harness.runFor(TICK_MS)
      if (await harness.storedCount('1') === harness.serverFixCount('1')) deliveredAfterTicks = tick
    }
    expect(deliveredAfterTicks).not.toBeNull()
    // The tail is still growing and still reported.
    expect(harness.reconciler.getProgress().historyGaps.length).toBeGreaterThan(0)
    expect(harness.reconciler.getProgress().complete).toBe(false)
  }, 30_000)

  it('keeps a gap found mid-cycle out of the running gap retry cycle (round 6)', async () => {
    // Five-minute windows throughout. Frozen gaps at the cycle start: A (one
    // slice, recovers after its first retry), D (six slices) and B (one
    // slice). While the cursor walks D, a recent re-check finds a new gap C
    // just below B. C must wait for the next cycle.
    const missionStartMs = NOW_MS - 2 * HOUR_MS
    const at = (minutes: number): number => missionStartMs + minutes * MINUTE_MS
    const a = { fromMs: at(10), toMs: at(15) }
    const d = { fromMs: at(50), toMs: at(80) }
    const b = { fromMs: at(100), toMs: at(105) }
    const c = { fromMs: at(95), toMs: at(100) }
    const inside = (range: { fromMs: number; toMs: number }, fromMs: number, toMs: number): boolean =>
      fromMs < range.toMs && toMs > range.fromMs
    const server = { aBroken: true, cBroken: false, initialDone: false, cGapAtIndex: -1 }
    const order: string[] = []
    const harness = await createRealStoreHarness({
      deviceCount: 1,
      intervalMs: MINUTE_MS,
      missionStartMs,
      reconcilerOptions: {
        chunkMs: 5 * MINUTE_MS,
        minWindowMs: 5 * MINUTE_MS,
        antiEntropyRecentWindowMs: 30 * MINUTE_MS,
        antiEntropyOlderChunksPerTick: 1,
        antiEntropyRequestsPerDevicePerTick: 3,
      },
      rule: ({ fromMs, toMs }) => {
        if (inside(a, fromMs, toMs)) {
          order.push('A')
          if (server.aBroken && server.initialDone) {
            // The first retry fails; then A recovers and C starts failing.
            server.aBroken = false
            server.cBroken = true
            return { error: new Error(TOO_LARGE_MESSAGE) }
          }
          return { error: server.aBroken ? new Error(TOO_LARGE_MESSAGE) : null }
        }
        if (inside(c, fromMs, toMs)) {
          order.push('C')
          if (server.cBroken && server.cGapAtIndex < 0) server.cGapAtIndex = order.length - 1
          return { error: server.cBroken ? new Error(TOO_LARGE_MESSAGE) : null }
        }
        if (inside(d, fromMs, toMs)) order.push('D')
        if (inside(b, fromMs, toMs)) order.push('B')
        if (inside(d, fromMs, toMs) || inside(b, fromMs, toMs)) return { error: new Error(TOO_LARGE_MESSAGE) }
        return { error: null }
      },
    })
    await harness.runFor(5 * MINUTE_MS)
    expect(harness.reconciler.getProgress().historyGaps).toHaveLength(3)
    server.initialDone = true
    for (let tick = 0; tick < 5 && server.aBroken; tick += 1) await harness.runFor(TICK_MS)
    expect(server.aBroken).toBe(false)
    const storedBefore = await harness.storedCount('1')
    harness.uploadLateBurst('1', a.fromMs + MINUTE_MS, a.fromMs + MINUTE_MS, MINUTE_MS)
    order.push('|recovered')
    // D and B never recover, so delivery is A's gap filled and its fixes stored.
    const aDelivered = async (): Promise<boolean> =>
      !harness.reconciler.getProgress().historyGaps.some((gap) => inside(a, Date.parse(gap.from), Date.parse(gap.to)))
      && await harness.storedCount('1') > storedBefore

    // Bound: 8 frozen slices (A, six of D, B) at one gap request a turn, plus
    // the turn in progress and the planning tick.
    const boundTicks = 8 + 2
    let deliveredAfterTicks: number | null = null
    for (let tick = 1; tick <= boundTicks && deliveredAfterTicks === null; tick += 1) {
      await harness.runFor(TICK_MS)
      if (await aDelivered()) deliveredAfterTicks = tick
    }
    // C became a gap while the cycle was running, and was not retried before A.
    expect(server.cGapAtIndex).toBeGreaterThan(-1)
    const afterRecovery = order.slice(order.indexOf('|recovered'))
    const nextA = afterRecovery.indexOf('A')
    expect(nextA).toBeGreaterThan(-1)
    const cGapInWindow = Math.max(0, server.cGapAtIndex - order.indexOf('|recovered'))
    expect(afterRecovery.slice(cGapInWindow + 1, nextA).filter((entry) => entry === 'C')).toEqual([])
    expect(deliveredAfterTicks).not.toBeNull()
  }, 30_000)
})
