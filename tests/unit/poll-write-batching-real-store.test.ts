import { mkdtemp, rm } from 'node:fs/promises'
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
import { startTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'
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

type RealStore = {
  readonly close: () => void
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
  const mission = await store.createMission({
    name: 'Poll batching', start_time: historyFrom.toISOString(),
  })
  useMissionStore.setState({
    phase: 'active',
    currentMission: {
      id: mission.id, name: 'Poll batching', status: 'active', start_time: historyFrom.toISOString(),
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    },
  })
  for (const id of ALL_DEVICE_IDS) {
    if (options.devicesWithoutRecord?.includes(id)) continue
    await store.upsertDevice({ mission_id: mission.id, device_id: id, name: `Unit ${id}`, color: '#336699', status: 'online' })
  }
  const reader = new Database(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
  cleanups.push(() => reader.close())

  const writes: BulkInput[] = []
  /** When set, a grouped write commits but its answer never arrives. */
  const answers = { loseGrouped: false, writeDelayMs: 0 }
  const notifyDurablePositionChange = vi.fn<(changedPositionCount: number) => void>()
  const snapshots: TrackingSnapshot[] = []
  const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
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
        getHistoryResetKey: () => mission.id,
        getInitialBreadcrumbFrom: () => historyFrom,
        onPollDiagnostic: (entry) => { if (entry.phase === 'breadcrumbs') historyPolls += 1 },
      } as Parameters<typeof createPollingManager>[1])
      return poller
    },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: {
      getActiveMission: vi.fn().mockResolvedValue({ id: mission.id }),
      listPositions: vi.fn().mockResolvedValue([]),
      upsertDevice: vi.fn().mockResolvedValue(undefined),
      addPosition: vi.fn().mockRejectedValue(new Error('per-row writer must not be used')),
      persistTrackingPositionsBulk: (input) => {
        const bulk = input as BulkInput
        writes.push(bulk)
        const write = answers.writeDelayMs === 0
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
    missionId: mission.id, store, writes, answers, snapshots, recordMissionEvidenceLoss, notifyDurablePositionChange, stop,
    /** Committed history transactions so far: the store bumps this once per changing transaction. */
    committedChanges: () => Number((reader.prepare('SELECT change_seq FROM coverage_missions WHERE mission_id = ?')
      .get(mission.id) as { change_seq: number } | undefined)?.change_seq ?? 0),
    checkpoint: (id: string) => reader.prepare(
      'SELECT device_id, reconciled_until, requested_until FROM tracking_history_checkpoints WHERE mission_id = ? AND device_id = ?',
    ).get(mission.id, id) as CheckpointRow | undefined,
    /** Every recorded conflicting observation, with how often the store was given it. */
    conflicts: () => reader.prepare(
      "SELECT device_id, occurrence_count FROM ingest_anomalies WHERE mission_id = ? AND kind = 'conflict'",
    ).all(mission.id) as { readonly device_id: string; readonly occurrence_count: number }[],
    /** Requests one more poll whose history answers come from `next`. */
    pollWith: (next: typeof respond) => { respond = next; poller.requestPollNow() },
    waitForHistoryPoll: (count: number) => vi.waitFor(
      () => { expect(historyPolls).toBe(count) }, { timeout: 20_000 }),
    drawnIds: () => new Set((snapshots.at(-1)?.breadcrumbs ?? []).map(({ id }) => id)),
  }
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
    // Unbatched this was 60: one request and one chunk commit per device.
    expect(tracking.writes.length).toBeLessThanOrEqual(2 * (requestGroups + 1))
    expect(tracking.committedChanges() - before).toBeLessThanOrEqual(2 * (requestGroups + 1))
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
    const notified = tracking.notifyDurablePositionChange.mock.calls.map(([count]) => count)
    expect(Math.max(...notified)).toBeGreaterThanOrEqual(DEVICE_COUNT)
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

  it('keeps request-target commits few when answers and the disk are slow and staggered', async () => {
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
})
