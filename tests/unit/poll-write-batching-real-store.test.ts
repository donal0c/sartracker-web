import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useCoverageStore } from '../../src/features/tracking/coverage-store'
import {
  createPollingManager,
  type PollingManager,
  type TrackingPollerClient,
} from '../../src/features/tracking/polling-manager'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import { startTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'
import type { IngestEvidenceHealth } from '../../src/infrastructure/mission-store/tauri-mission-store'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
  TrackingSnapshot,
} from '../../src/features/tracking/tracking-types'

// Audit P1: each poll wrote every device's history request and every device's
// new fixes as separate FULL-sync commits on Electron's main thread. The real
// poller, tracking runtime and SQLite store run together here; only the
// Traccar client is scripted.

const DEVICE_COUNT = 30
const HISTORY_SLOTS = 8

type BulkInput = {
  readonly mission_id: string
  readonly positions: readonly { readonly device_id: string; readonly source_position_id: string }[]
  readonly checkpoints?: readonly { readonly device_id: string }[]
  readonly requests?: readonly { readonly device_id: string }[]
}

type DeliveryStore = Parameters<typeof createRejectionEvidenceDelivery>[0]['missionStore']

type RealStore = {
  readonly close: () => void
  readonly getActiveMission: () => Promise<{ readonly id: string } | null>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly getIngestEvidenceHealth: (missionId: string) => Promise<IngestEvidenceHealth>
  readonly recordIngestRejections: DeliveryStore['recordIngestRejections']
  readonly recordIngestEvidenceLoss: NonNullable<DeliveryStore['recordIngestEvidenceLoss']>
  readonly createMission: (input: { readonly name: string; readonly start_time?: string }) => Promise<{ readonly id: string }>
  readonly upsertDevice: (input: Record<string, unknown>) => Promise<unknown>
  readonly persistTrackingPositionsBulk: (input: BulkInput) => Promise<Record<string, unknown>>
  readonly listPositions: (missionId: string, deviceId?: string) => Promise<readonly {
    readonly source_position_id: string | null
    readonly lat: number
  }[]>
}

type CheckpointRow = { readonly device_id: string; readonly reconciled_until: string; readonly requested_until: string | null }

type SqliteReader = {
  readonly prepare: (sql: string) => { readonly get: (...values: unknown[]) => unknown; readonly all: (...values: unknown[]) => unknown[] }
  readonly close: () => void
}

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}
const Database = require('better-sqlite3') as new (file: string, options: { readonly readonly: boolean }) => SqliteReader

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  useCoverageStore.setState({ historyAdmissionFailures: {} })
  useMissionStore.setState(useMissionStore.getInitialState())
})

const deviceId = (index: number): string => `tracker-${String(index).padStart(2, '0')}`
const ALL_DEVICE_IDS = Array.from({ length: DEVICE_COUNT }, (_, index) => deviceId(index))

/** Waits in real time, as a slow server or disk would. */
const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

function device(id: string): NormalizedTrackingDevice {
  return { device_id: id, name: `Unit ${id}`, status: 'online', last_seen: new Date().toISOString(), unique_id: id, category: null }
}

function fix(id: string, device_id: string, timestamp: string, lat = 52.1): NormalizedTrackingPosition {
  return {
    id, device_id, lat, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
    timestamp, timestamp_source: 'fix', fix_time_unverified: false, source: 'traccar',
    data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }
}

/** Starts the real poller, runtime and store, and waits for the first poll and its catch-up to finish. */
async function startSettledTracking(options: { readonly devicesWithoutRecord?: readonly string[] } = {}) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-poll-batching-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const store = createElectronMissionStore({ userDataPath })
  cleanups.push(() => store.close())
  const historyFrom = new Date(Date.now() - 60_000)
  /** Creates the store's active mission with its devices; the app does not follow it yet. */
  const createMission = async () => {
    const created = await store.createMission({ name: 'Poll batching', start_time: historyFrom.toISOString() })
    for (const id of ALL_DEVICE_IDS) {
      if (options.devicesWithoutRecord?.includes(id)) continue
      await store.upsertDevice({ mission_id: created.id, device_id: id, name: `Unit ${id}`, color: '#336699', status: 'online' })
    }
    return created.id
  }
  /** Makes the app follow one mission, as the mission panel does. */
  const followMission = (id: string) => useMissionStore.setState({
    phase: 'active',
    currentMission: {
      id, name: 'Poll batching', status: 'active', start_time: historyFrom.toISOString(),
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    },
  })
  const missionId = await createMission()
  followMission(missionId)
  const reader = new Database(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
  cleanups.push(() => reader.close())

  const writes: BulkInput[] = []
  /** When set, a grouped write commits but its answer never arrives. */
  const answers = {
    loseGrouped: false,
    writeDelayMs: 0,
    /** When set, writes carrying fixes wait here before they reach the store. */
    beforeFixes: null as (() => Promise<void>) | null,
  }
  const notifyDurablePositionChange = vi.fn<(changedPositionCount: number) => void>()
  const snapshots: TrackingSnapshot[] = []
  // The app's own custody of mission evidence, over the same store.
  const applyEvidenceHealth = vi.fn<(health: IngestEvidenceHealth) => void>()
  const custody = createRejectionEvidenceDelivery({
    missionStore: store, applyRejections: vi.fn(), applyEvidenceHealth,
  })
  cleanups.push(() => custody.dispose())
  const recordMissionEvidenceLoss = vi.fn(custody.recordMissionEvidenceLoss)
  let respond: (id: string, until: Date, signal?: AbortSignal) => Promise<readonly NormalizedTrackingPosition[]> = async () => []
  const client: TrackingPollerClient = {
    authenticate: vi.fn().mockResolvedValue(undefined),
    getDevices: vi.fn(async () => ALL_DEVICE_IDS.map(device)),
    getCurrentPositions: vi.fn().mockResolvedValue([]),
    getBreadcrumbs: vi.fn((id: string, _from: Date, until: Date, signal?: AbortSignal) => respond(id, until, signal)),
  }
  let poller!: PollingManager
  let historyPolls = 0
  const stop = await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' },
    createClient: vi.fn().mockReturnValue(client),
    createPoller: (_client, hooks) => {
      poller = createPollingManager(client, {
        ...hooks,
        onSnapshot: (snapshot, context) => {
          snapshots.push(snapshot)
          return hooks.onSnapshot(snapshot, context)
        },
        intervalMs: 3_600_000,
        historyAntiEntropyIntervalMs: 3_600_000,
        staleThresholdMs: 3_600_000,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        getHistoryResetKey: () => useMissionStore.getState().currentMission?.id ?? null,
        beginMissionEvidenceObservation: custody.beginMissionObservation,
        getInitialBreadcrumbFrom: () => historyFrom,
        onPollDiagnostic: (entry) => { if (entry.phase === 'breadcrumbs') historyPolls += 1 },
      } as Parameters<typeof createPollingManager>[1])
      return poller
    },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: {
      getActiveMission: store.getActiveMission as never,
      listPositions: vi.fn().mockResolvedValue([]),
      upsertDevice: vi.fn().mockResolvedValue(undefined),
      addPosition: vi.fn().mockRejectedValue(new Error('per-row writer must not be used')),
      persistTrackingPositionsBulk: (input) => {
        const bulk = input as BulkInput
        writes.push(bulk)
        const write = answers.beforeFixes !== null && bulk.positions.length > 0
          ? answers.beforeFixes().then(() => store.persistTrackingPositionsBulk(bulk))
          : answers.writeDelayMs === 0
          ? store.persistTrackingPositionsBulk(bulk)
          : pause(answers.writeDelayMs).then(() => store.persistTrackingPositionsBulk(bulk))
        const deviceCount = (bulk.requests?.length ?? 0) + (bulk.checkpoints?.length ?? 0)
        if (!answers.loseGrouped || deviceCount < 2) return write as never
        return write.then(() => { throw new Error('acknowledgement lost') }) as never
      },
    },
    applySnapshot: vi.fn(),
    applyStatus: vi.fn(),
    recordMissionEvidenceLoss,
    beginMissionEvidenceObservation: custody.beginMissionObservation,
    registerMissionEvidenceSettler: custody.registerMissionObservationSettler,
    notifyDurablePositionChange,
    writeCache: false,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  cleanups.push(() => stop())
  poller.start()
  await vi.waitFor(() => { expect(historyPolls).toBe(1) }, { timeout: 20_000 })
  let quietSince = writes.length
  await vi.waitFor(() => {
    const quiet = writes.length === quietSince
    quietSince = writes.length
    expect(quiet).toBe(true)
  }, { timeout: 20_000, interval: 300 })
  writes.length = 0
  recordMissionEvidenceLoss.mockClear()
  notifyDurablePositionChange.mockClear()

  return {
    userDataPath, missionId, createMission, followMission, custody, applyEvidenceHealth, store, writes, answers, snapshots, recordMissionEvidenceLoss, notifyDurablePositionChange, stop,
    /** Committed history transactions so far: the store bumps this once per changing transaction. */
    committedChanges: () => Number((reader.prepare('SELECT change_seq FROM coverage_missions WHERE mission_id = ?')
      .get(missionId) as { change_seq: number } | undefined)?.change_seq ?? 0),
    checkpoint: (id: string, mission = missionId) => reader.prepare(
      'SELECT device_id, reconciled_until, requested_until FROM tracking_history_checkpoints WHERE mission_id = ? AND device_id = ?',
    ).get(mission, id) as CheckpointRow | undefined,
    /** Every recorded conflicting observation, with how often the store was given it. */
    conflicts: () => reader.prepare(
      "SELECT device_id, occurrence_count FROM ingest_anomalies WHERE mission_id = ? AND kind = 'conflict'",
    ).all(missionId) as { readonly device_id: string; readonly occurrence_count: number }[],
    /** Changes the history answers without asking for a poll. */
    answerWith: (next: typeof respond) => { respond = next },
    /** Requests one more poll whose history answers come from `next`. */
    pollWith: (next: typeof respond) => { respond = next; poller.requestPollNow() },
    waitForHistoryPoll: (count: number) => vi.waitFor(
      () => { expect(historyPolls).toBe(count) }, { timeout: 20_000 }),
    drawnIds: () => new Set((snapshots.at(-1)?.breadcrumbs ?? []).map(({ id }) => id)),
  }
}

type Tracking = Awaited<ReturnType<typeof startSettledTracking>>

/** A Traccar request that ends only when the poller cancels it. */
const unanswered = (signal?: AbortSignal): Promise<never> => new Promise((_resolve, reject) => {
  if (signal?.aborted) reject(signal.reason as Error)
  signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
})

/** Holds every write that carries fixes; `writing` settles when the first one arrives. */
function holdFixes(answers: Tracking['answers']): {
  readonly release: () => void
  readonly fail: (reason: Error) => void
  readonly writing: Promise<void>
} {
  let release!: () => void
  let fail!: (reason: Error) => void
  let started!: () => void
  const released = new Promise<void>((resolve, reject) => { release = resolve; fail = reject })
  const writing = new Promise<void>((resolve) => { started = resolve })
  answers.beforeFixes = () => { started(); return released }
  return { release, fail, writing }
}

/** Polls so that only `answered` devices return a fix, and waits until all of them have. */
async function answerSome(
  tracking: Tracking,
  answered: readonly string[],
  others: (signal: AbortSignal | undefined, id: string) => Promise<void> = unanswered,
  /** Devices that also return a fix, once `others` lets them answer. */
  lateAnswered: readonly string[] = [],
): Promise<readonly string[]> {
  const requested: string[] = []
  tracking.pollWith(async (id, until, signal) => {
    requested.push(id)
    if (!answered.includes(id)) {
      await others(signal, id)
      if (!lateAnswered.includes(id)) return []
    }
    return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
  })
  await vi.waitFor(() => { expect(requested).toEqual(expect.arrayContaining([...answered])) }, { timeout: 10_000, interval: 5 })
  await pause(20)
  return requested
}

/** One mission holds exactly the fixes the answered devices returned. */
async function expectOnlyFixes(tracking: Tracking, missionId: string, answered: readonly string[]): Promise<void> {
  const stored = await tracking.store.listPositions(missionId)
  expect(stored.map(({ source_position_id }) => source_position_id).sort()).toEqual(answered.map((id) => `${id}-new`))
}

describe('live poll writes against the real mission store [audit P1]', () => {
  it('saves a 30-device poll in a few commits, with every target durable before its request', async () => {
    const tracking = await startSettledTracking()
    const before = tracking.committedChanges()
    const targetWasDurable: boolean[] = []
    tracking.pollWith(async (id, until) => {
      targetWasDurable.push((tracking.checkpoint(id)?.requested_until ?? '') >= until.toISOString())
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    await tracking.waitForHistoryPoll(2)

    expect(targetWasDurable).toEqual(Array.from({ length: DEVICE_COUNT }, () => true))
    const requestGroups = Math.ceil(DEVICE_COUNT / HISTORY_SLOTS)
    // Unbatched this was 60: one request and one chunk commit per device. Now a
    // group of eight takes one for its targets, one for the first answer on an
    // idle disk and one for the answers that arrive while that is saving.
    expect(tracking.writes.length).toBeLessThanOrEqual(3 * (requestGroups + 1))
    expect(tracking.committedChanges() - before).toBeLessThanOrEqual(3 * (requestGroups + 1))
    const drawn = tracking.drawnIds()
    for (const id of ALL_DEVICE_IDS) {
      await expect(tracking.store.listPositions(tracking.missionId, id)).resolves.toHaveLength(1)
      const checkpoint = tracking.checkpoint(id)!
      expect(checkpoint.reconciled_until).toBe(checkpoint.requested_until)
      expect(drawn.has(`${id}-new`)).toBe(true)
    }
  }, 60_000)

  it('keeps one device the store cannot save from holding back the others', async () => {
    const missing = deviceId(3)
    const tracking = await startSettledTracking({ devicesWithoutRecord: [missing] })
    const requested: string[] = []
    tracking.pollWith(async (id, until) => {
      requested.push(id)
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    await tracking.waitForHistoryPoll(2)

    expect(requested).not.toContain(missing)
    expect(requested).toHaveLength(DEVICE_COUNT - 1)
    expect(Object.keys(useCoverageStore.getState().historyAdmissionFailures[tracking.missionId] ?? {})).toEqual([missing])
    const drawn = tracking.drawnIds()
    expect(drawn.size).toBe(DEVICE_COUNT - 1)
    expect(drawn.has(`${missing}-new`)).toBe(false)
  }, 60_000)

  it('isolates one bad chunk and one refused fix inside a group', async () => {
    const tracking = await startSettledTracking()
    const wrongDevice = deviceId(4)
    const conflicted = deviceId(5)
    let round = 0
    const conflictTime = new Date(Date.now() - 500).toISOString()
    const respond = async (id: string, until: Date) => {
      if (round === 1 && id === wrongDevice) return [fix('stray', 'not-in-mission', conflictTime)]
      const lat = round === 1 && id === conflicted ? 52.9 : 52.1
      return [
        fix(`${id}-first`, id, conflictTime, lat),
        ...(round === 1 ? [fix(`${id}-second`, id, until.toISOString())] : []),
      ]
    }
    tracking.pollWith(respond)
    await tracking.waitForHistoryPoll(2)
    round = 1
    tracking.pollWith(respond)
    await tracking.waitForHistoryPoll(3)

    const drawn = tracking.snapshots.at(-1)!.breadcrumbs
    for (const id of ALL_DEVICE_IDS) {
      expect(drawn.some((position) => position.id === `${id}-second`)).toBe(id !== wrongDevice)
    }
    expect(drawn.filter(({ id }) => id === `${conflicted}-first`).map(({ lat }) => lat)).toEqual([52.1])
    expect(drawn.some(({ id }) => id === 'stray')).toBe(false)
    // The one failed device is recorded as lost evidence once; the group retry is not a loss.
    expect(tracking.recordMissionEvidenceLoss).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('still confirms every device when a grouped write commits but its answer is lost', async () => {
    const tracking = await startSettledTracking()
    tracking.answers.loseGrouped = true
    tracking.pollWith(async (id, until) => [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())])
    await tracking.waitForHistoryPoll(2)

    const drawn = tracking.drawnIds()
    for (const id of ALL_DEVICE_IDS) {
      await expect(tracking.store.listPositions(tracking.missionId, id)).resolves.toHaveLength(1)
      expect(drawn.has(`${id}-new`)).toBe(true)
    }
    expect(useCoverageStore.getState().historyAdmissionFailures[tracking.missionId]).toBeUndefined()
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
  }, 60_000)

  it('tells the recorded dots about fixes a grouped write committed before its answer was lost', async () => {
    const tracking = await startSettledTracking()
    tracking.answers.loseGrouped = true
    tracking.pollWith(async (id, until) => [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())])
    await tracking.waitForHistoryPoll(2)

    // The retry finds every fix already stored and reports no change, so only
    // this notice makes the recorded dots reload.
    const notified = tracking.notifyDurablePositionChange.mock.calls.reduce((total, [count]) => total + count, 0)
    expect(notified).toBeGreaterThanOrEqual(DEVICE_COUNT)
  }, 60_000)

  it('keeps one conflict record when a grouped write is delivered again after its answer was lost', async () => {
    const tracking = await startSettledTracking()
    const conflicted = deviceId(5)
    const at = new Date(Date.now() - 500).toISOString()
    let round = 0
    const respond = async (id: string, until: Date) => [
      fix(`${id}-first`, id, at, round > 0 && id === conflicted ? 52.9 : 52.1),
      ...(round > 0 ? [fix(`${id}-r${round}`, id, until.toISOString())] : []),
    ]
    tracking.pollWith(respond)
    await tracking.waitForHistoryPoll(2)
    const deliveries: number[] = []
    for (round = 1; round <= 2; round += 1) {
      tracking.answers.loseGrouped = round === 2
      tracking.pollWith(respond)
      await tracking.waitForHistoryPoll(2 + round)
      const conflicts = tracking.conflicts()
      expect(conflicts.map(({ device_id }) => device_id)).toEqual([conflicted])
      deliveries.push(conflicts[0]!.occurrence_count)
    }
    // occurrence_count counts deliveries to the store, not observations: an
    // ordinary poll already delivers each fix twice, once in its live chunk and
    // once with the snapshot. The retry is one more delivery.
    expect(deliveries).toEqual([2, 5])
    const stored = await tracking.store.listPositions(tracking.missionId, conflicted)
    expect(stored.filter(({ source_position_id }) => source_position_id === `${conflicted}-first`)
      .map(({ lat }) => lat)).toEqual([52.1])
  }, 60_000)

  it('keeps commits few when answers and the disk are slow and staggered', async () => {
    const tracking = await startSettledTracking()
    tracking.answers.writeDelayMs = 150
    tracking.pollWith(async (id, until) => {
      await pause(120 * (ALL_DEVICE_IDS.indexOf(id) % HISTORY_SLOTS))
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    await tracking.waitForHistoryPoll(2)

    const targetWrites = tracking.writes.filter(({ requests }) => (requests?.length ?? 0) > 0)
    expect(targetWrites.flatMap(({ requests }) => requests!.map(({ device_id }) => device_id)).sort()).toEqual(ALL_DEVICE_IDS)
    // One group per filled set of slots, plus one for a slot that misses the bounded wait.
    expect(targetWrites.length).toBeLessThanOrEqual(Math.ceil(DEVICE_COUNT / HISTORY_SLOTS) + 1)
  }, 60_000)

  it('shares saves of fixes while the disk is busy, so commits cannot pile up', async () => {
    const tracking = await startSettledTracking()
    tracking.answers.writeDelayMs = 150
    tracking.pollWith(async (id, until) => [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())])
    await tracking.waitForHistoryPoll(2)
    // One write on its own and one shared write per group of slots, plus the snapshot; unbatched, 31.
    expect(tracking.writes.filter(({ positions }) => positions.length > 0).length)
      .toBeLessThanOrEqual(2 * (Math.ceil(DEVICE_COUNT / HISTORY_SLOTS) + 1))
  }, 60_000)

  /**
   * Behind a held save, `answers` arrive one at a time in order, then the disk
   * is released. Two of them reuse one Traccar id for different coordinates.
   */
  async function saveInArrivalOrder(tracking: Tracking, answers: readonly (readonly NormalizedTrackingPosition[])[]) {
    const { release, writing } = holdFixes(tracking.answers)
    const answerNext = [...answers, []].map(() => {
      let go!: () => void
      const turn = new Promise<void>((resolve) => { go = resolve })
      return { go, turn }
    })
    tracking.pollWith(async (id, until) => {
      const index = ALL_DEVICE_IDS.indexOf(id)
      if (index === 0) return [fix('disk-busy', id, new Date(until.getTime() - 1_000).toISOString())]
      await answerNext[Math.min(index - 1, answers.length)]!.turn
      return answers[index - 1] ?? []
    })
    await writing
    for (const { go } of answerNext.slice(0, -1)) {
      go()
      await pause(20)
    }
    release()
    answerNext.at(-1)!.go()
    await tracking.waitForHistoryPoll(2)
  }

  /** More fixes than one save may hold, starting with one that has a given Traccar id. */
  const oversized = (id: string, first: NormalizedTrackingPosition) => [first, ...Array.from({ length: 299 }, (_, index) =>
    fix(`${id}-${index}`, id, new Date(Date.parse(first.timestamp) + (index + 1) * 5).toISOString()))]

  it('keeps the first received of two conflicting fixes when a large save sits between them', async () => {
    const tracking = await startSettledTracking()
    const [, a, b, c] = ALL_DEVICE_IDS as [string, string, string, string]
    const at = new Date(Date.now() - 3_000).toISOString()
    await saveInArrivalOrder(tracking, [
      [fix('a-1', a, at)], oversized(b, fix('reused', b, at, 52.2)), [fix('reused', c, at, 52.9)],
    ])

    const stored = await tracking.store.listPositions(tracking.missionId)
    expect(stored.filter(({ source_position_id }) => source_position_id === 'reused').map(({ lat }) => lat)).toEqual([52.2])
    expect(tracking.conflicts().map(({ device_id }) => device_id)).toEqual([c])
    expect(tracking.snapshots.at(-1)!.breadcrumbs.filter(({ id }) => id === 'reused').map(({ lat }) => lat)).toEqual([52.2])
  }, 60_000)

  it('keeps the first received of two conflicting fixes when its shared save fails and is repeated singly', async () => {
    const tracking = await startSettledTracking()
    const [, bad, a, b] = ALL_DEVICE_IDS as [string, string, string, string]
    const at = new Date(Date.now() - 3_000).toISOString()
    await saveInArrivalOrder(tracking, [
      [fix('stray', 'not-in-mission', at)], [fix('reused', a, at, 52.2)], oversized(b, fix('reused', b, at, 52.9)),
    ])

    const stored = await tracking.store.listPositions(tracking.missionId)
    expect(stored.filter(({ source_position_id }) => source_position_id === 'reused').map(({ lat }) => lat)).toEqual([52.2])
    expect(tracking.conflicts().map(({ device_id }) => device_id)).toEqual([b])
    expect(tracking.checkpoint(bad)!.reconciled_until).not.toBe(tracking.checkpoint(bad)!.requested_until)
    expect(tracking.recordMissionEvidenceLoss).toHaveBeenCalledTimes(1)
  }, 60_000)

  it('keeps received fixes through a crash while one tracker is still unanswered', async () => {
    const tracking = await startSettledTracking()
    const answered = ALL_DEVICE_IDS.slice(0, 2)
    let answeredAt = 0
    tracking.answers.writeDelayMs = 300
    tracking.pollWith(async (id, until, signal) => {
      tracking.answers.writeDelayMs = 0
      if (!answered.includes(id)) return unanswered(signal)
      answeredAt = performance.now()
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    await vi.waitFor(async () => {
      await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(answered.length)
    }, { timeout: 10_000, interval: 5 })
    // Holding fixes for other trackers after a 300 ms save took a full second.
    expect(performance.now() - answeredAt).toBeLessThan(700)

    // The files as a crash would leave them now, opened by a new store.
    const restartedPath = await mkdtemp(path.join(tmpdir(), 'sartracker-poll-batching-restart-'))
    cleanups.push(() => rm(restartedPath, { recursive: true, force: true }))
    await cp(tracking.userDataPath, restartedPath, { recursive: true })
    const restarted = createElectronMissionStore({ userDataPath: restartedPath })
    cleanups.push(() => restarted.close())
    const stored = await restarted.listPositions(tracking.missionId)
    expect(stored.map(({ source_position_id }) => source_position_id).sort()).toEqual(answered.map((id) => `${id}-new`))
  }, 60_000)

  it('saves answered devices while one device is still waiting on Traccar', async () => {
    const tracking = await startSettledTracking()
    const slow = deviceId(0)
    let answerSlow!: () => void
    const slowAnswer = new Promise<void>((resolve) => { answerSlow = resolve })
    tracking.pollWith(async (id, until) => {
      if (id === slow) await slowAnswer
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    try {
      await vi.waitFor(async () => {
        await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(DEVICE_COUNT - 1)
      }, { timeout: 10_000 })
    } finally {
      answerSlow()
    }
    await tracking.waitForHistoryPoll(2)
    await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(DEVICE_COUNT)
  }, 60_000)

  it('never records a target for a device whose request was not admitted before stop', async () => {
    const tracking = await startSettledTracking()
    const targetsBefore = new Map(ALL_DEVICE_IDS.map((id) => [id, tracking.checkpoint(id)?.requested_until]))
    const dispatched: string[] = []
    tracking.pollWith((id, _until, signal) => {
      dispatched.push(id)
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
      })
    })
    await vi.waitFor(() => { expect(dispatched).toHaveLength(HISTORY_SLOTS) }, { timeout: 10_000 })
    await tracking.stop()

    const moved = ALL_DEVICE_IDS.filter((id) => tracking.checkpoint(id)?.requested_until !== targetsBefore.get(id))
    expect(moved.sort()).toEqual([...dispatched].sort())
  }, 60_000)

  it('fetches and saves healthy devices promptly while seven requests stay unanswered', async () => {
    const tracking = await startSettledTracking()
    const slow = new Set(ALL_DEVICE_IDS.slice(0, HISTORY_SLOTS - 1))
    const startedAt = performance.now()
    tracking.pollWith(async (id, until, signal) => {
      if (slow.has(id)) return unanswered(signal)
      await pause(20)
      return [fix(`${id}-new`, id, new Date(until.getTime() - 1_000).toISOString())]
    })
    const healthyCount = DEVICE_COUNT - slow.size
    await vi.waitFor(async () => {
      await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(healthyCount)
    }, { timeout: 40_000, interval: 50 })
    const savedAt = performance.now() - startedAt
    // One bounded wait for the slow slots plus one for the grouped save. Waiting
    // again for each healthy device took over twenty seconds;
    // the generous limit only allows for a busy machine.
    expect(savedAt).toBeLessThan(10_000)
  }, 60_000)

  it('stops only after fixes waiting for a grouped write are saved to their mission', async () => {
    const tracking = await startSettledTracking()
    const answered = ALL_DEVICE_IDS.slice(0, 5)
    const { release, writing } = holdFixes(tracking.answers)
    const requested = await answerSome(tracking, answered)

    let stopped = false
    const stopping = tracking.stop().then(() => { stopped = true })
    await writing
    await pause(50)
    expect(stopped).toBe(false)
    await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(0)
    release()
    await stopping

    await expectOnlyFixes(tracking, tracking.missionId, answered)
    const reconciled = requested.filter((id) => {
      const checkpoint = tracking.checkpoint(id)!
      return checkpoint.reconciled_until === checkpoint.requested_until
    })
    expect(reconciled.sort()).toEqual(answered)
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
  }, 60_000)

  it('records a durable, visible loss when fixes waiting at stop cannot be saved', async () => {
    const tracking = await startSettledTracking()
    const answered = ALL_DEVICE_IDS.slice(0, 5)
    const { fail, writing } = holdFixes(tracking.answers)
    await answerSome(tracking, answered)
    await writing
    const reconciledBefore = answered.map((id) => tracking.checkpoint(id)?.reconciled_until)
    const stopping = tracking.stop()
    fail(new Error('disk full'))
    await stopping

    await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(0)
    expect(answered.map((id) => tracking.checkpoint(id)?.reconciled_until)).toEqual(reconciledBefore)
    await expect(tracking.store.getIngestEvidenceHealth(tracking.missionId)).resolves.toMatchObject({
      state: 'critical', reason: 'mission_persistence_failed',
    })
    expect(tracking.applyEvidenceHealth.mock.lastCall?.[0]).toMatchObject({
      state: 'critical', reason: 'mission_persistence_failed',
    })
  }, 60_000)

  /** Starts Finish while `late` waits at Traccar and every other request has ended. */
  async function finishWithRequestUnderway(tracking: Tracking, late: string) {
    let answerLate!: () => void
    const lateAnswer = new Promise<void>((resolve) => { answerLate = resolve })
    const requested = await answerSome(tracking, [], async (_signal, id) => {
      if (id === late) await lateAnswer
    }, [late])
    await vi.waitFor(() => { expect(requested).toHaveLength(DEVICE_COUNT) }, { timeout: 10_000, interval: 5 })
    const finish = vi.fn(() => tracking.store.finishMission(tracking.missionId))
    const finishing = tracking.custody.runWithMissionFinishFence(tracking.missionId, finish)
    await pause(50)
    expect(finish).not.toHaveBeenCalled()
    return { answerLate, finish, finishing }
  }

  it('saves the fixes a request already at Traccar returns after Finish has started', async () => {
    const tracking = await startSettledTracking()
    const late = ALL_DEVICE_IDS.at(-1)!
    const { answerLate, finish, finishing } = await finishWithRequestUnderway(tracking, late)
    const { release, writing } = holdFixes(tracking.answers)
    answerLate()
    await Promise.race([writing, finishing])
    expect(finish).not.toHaveBeenCalled()
    release()
    await finishing

    await expectOnlyFixes(tracking, tracking.missionId, [late])
    const checkpoint = tracking.checkpoint(late)!
    expect(checkpoint.reconciled_until).toBe(checkpoint.requested_until)
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
  }, 60_000)

  it('records a loss before Finish when fixes that arrive during it cannot be saved', async () => {
    const tracking = await startSettledTracking()
    const { answerLate, finish, finishing } = await finishWithRequestUnderway(tracking, ALL_DEVICE_IDS.at(-1)!)
    tracking.answers.beforeFixes = () => Promise.reject(new Error('disk full'))
    let healthAtFinish: IngestEvidenceHealth | undefined
    finish.mockImplementation(async () => {
      healthAtFinish = await tracking.store.getIngestEvidenceHealth(tracking.missionId)
      return tracking.store.finishMission(tracking.missionId)
    })
    answerLate()
    await finishing

    await expect(tracking.store.listPositions(tracking.missionId)).resolves.toHaveLength(0)
    const loss = { state: 'critical', reason: 'mission_persistence_failed' }
    expect(healthAtFinish).toMatchObject(loss)
    expect(tracking.applyEvidenceHealth.mock.lastCall?.[0]).toMatchObject(loss)
  }, 60_000)

  it('finishes a mission only after its waiting fixes are saved, and keeps them out of the next mission', async () => {
    const tracking = await startSettledTracking()
    const first = tracking.missionId
    const answered = ALL_DEVICE_IDS.slice(0, 5)
    const { release, writing } = holdFixes(tracking.answers)
    const late = ALL_DEVICE_IDS.at(-1)!
    let answerLate!: () => void
    const lateAnswer = new Promise<void>((resolve) => { answerLate = resolve })
    let answerWithFixes!: () => void
    const fixesAnswer = new Promise<void>((resolve) => { answerWithFixes = resolve })
    // Every request goes out first, because a held write also holds later targets.
    const requested = await answerSome(tracking, [], async (_signal, id) => {
      if (id === late) await lateAnswer
      if (answered.includes(id)) await fixesAnswer
    }, answered)
    await vi.waitFor(() => { expect(requested).toHaveLength(DEVICE_COUNT) }, { timeout: 10_000, interval: 5 })
    answerWithFixes()

    const finish = vi.fn(() => tracking.store.finishMission(first))
    const finishing = tracking.custody.runWithMissionFinishFence(first, finish)
    await writing
    // Every request has now ended, so only the waiting fixes hold Finish back.
    answerLate()
    await pause(100)
    expect(finish).not.toHaveBeenCalled()
    release()
    await finishing
    await expectOnlyFixes(tracking, first, answered)
    const firstCheckpoints = answered.map((id) => tracking.checkpoint(id, first))

    const second = await tracking.createMission()
    tracking.followMission(second)
    tracking.pollWith(async (id, until) => [fix(`${id}-second`, id, new Date(until.getTime() - 1_000).toISOString())])
    await vi.waitFor(async () => {
      await expect(tracking.store.listPositions(second)).resolves.toHaveLength(DEVICE_COUNT)
    }, { timeout: 20_000 })
    const stored = await tracking.store.listPositions(second)
    expect(stored.every(({ source_position_id }) => source_position_id?.endsWith('-second'))).toBe(true)
    await expectOnlyFixes(tracking, first, answered)
    expect(answered.map((id) => tracking.checkpoint(id, first))).toEqual(firstCheckpoints)
  }, 60_000)

  it('marks a loss on the original mission when it is replaced before its waiting fixes are saved', async () => {
    const tracking = await startSettledTracking()
    const first = tracking.missionId
    const answered = ALL_DEVICE_IDS.slice(0, 5)
    const { release, writing } = holdFixes(tracking.answers)
    await answerSome(tracking, answered)
    await writing
    // Not possible through the app, whose Finish waits for these fixes: the
    // mission is replaced underneath them.
    await tracking.store.finishMission(first)
    const second = await tracking.createMission()
    tracking.answerWith(async (id, until) => [fix(`${id}-second`, id, new Date(until.getTime() - 1_000).toISOString())])
    tracking.followMission(second)
    release()

    await vi.waitFor(async () => {
      await expect(tracking.store.getIngestEvidenceHealth(first)).resolves.toMatchObject({
        state: 'critical', reason: 'mission_persistence_failed',
      })
    }, { timeout: 20_000 })
    expect(new Set(tracking.recordMissionEvidenceLoss.mock.calls.map(([id]) => id))).toEqual(new Set([first]))
    await expect(tracking.store.listPositions(first)).resolves.toHaveLength(0)
    await vi.waitFor(async () => {
      await expect(tracking.store.listPositions(second)).resolves.toHaveLength(DEVICE_COUNT)
    }, { timeout: 20_000 })
    const stored = await tracking.store.listPositions(second)
    expect(stored.every(({ source_position_id }) => source_position_id?.endsWith('-second'))).toBe(true)
    await expect(tracking.store.getIngestEvidenceHealth(second)).resolves.toMatchObject({ state: 'healthy' })
  }, 60_000)
})
