import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import devicesFixture from '../fixtures/traccar-devices.json'
import positionsFixture from '../fixtures/traccar-positions.json'
import {
  startTrackingRuntime,
  type StartTrackingRuntimeDependencies,
  type TrackingRuntimeMissionStore,
} from '../../src/features/tracking/start-tracking-runtime'
import {
  normalizeTraccarDevice,
  normalizeTraccarPosition,
} from '../../src/features/tracking/traccar-normalization'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'

// Audit P7: the first save after a restart read up to 5,000 stored fixes per
// device on the main process to build duplicate keys that sourced fixes never
// use. These tests run the real save loop against the real SQLite store and
// count the reads instead of timing them.

type Hooks = Parameters<StartTrackingRuntimeDependencies['createPoller']>[1]
type BulkWrite = NonNullable<TrackingRuntimeMissionStore['persistTrackingPositionsBulk']>
type Store = TrackingRuntimeMissionStore & {
  readonly listRecentPositions: NonNullable<TrackingRuntimeMissionStore['listRecentPositions']>
  readonly persistTrackingPositionsBulk: BulkWrite
  close(): void
  createMission(input: { readonly name: string }): Promise<{ readonly id: string }>
  finishMission(missionId: string): Promise<unknown>
  countPositions(missionId: string): Promise<number>
}

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { readonly userDataPath: string }): Store
}

const DEVICES = devicesFixture.map((device) => normalizeTraccarDevice(device))
const TEMPLATE = normalizeTraccarPosition(positionsFixture[0]!, 'live')

let userDataPath: string
let store: Store
let stops: (() => Promise<void>)[]

beforeEach(async () => {
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-restart-key-load-'))
  store = createElectronMissionStore({ userDataPath })
  stops = []
})

afterEach(async () => {
  for (const stop of stops) await stop()
  store.close()
  await rm(userDataPath, { recursive: true, force: true })
})

/** Builds one fix; a blank id is the legacy form that needs a duplicate check. */
function fix(id: string, second: number): NormalizedTrackingPosition {
  return {
    ...TEMPLATE,
    id,
    lat: 52 + second * 1e-4,
    timestamp: new Date(Date.parse('2026-04-06T08:00:00.000Z') + second * 1_000).toISOString(),
  }
}

/** Builds a current-position snapshot like the first save after a restart. */
function snapshotOf(...positions: readonly NormalizedTrackingPosition[]): TrackingSnapshot {
  return { devices: DEVICES, positions, breadcrumbs: [] }
}

/** Stores a fix the way older versions did, without the Traccar position id. */
async function storeLegacyFix(missionId: string, legacy: NormalizedTrackingPosition): Promise<void> {
  for (const device of DEVICES) {
    await store.upsertDevice({
      mission_id: missionId, device_id: device.device_id, name: device.name, color: '#336699', status: device.status,
    })
  }
  await store.persistTrackingPositionsBulk({
    mission_id: missionId,
    positions: [{
      source_position_id: null,
      device_id: legacy.device_id,
      lat: legacy.lat,
      lon: legacy.lon,
      timestamp: legacy.timestamp,
      timestamp_source: 'fix',
    }],
    checkpoints: [],
  })
}

/** Starts a fresh runtime over the same database, as an app restart does. */
async function restart() {
  const listRecentPositions = vi.fn(store.listRecentPositions)
  const listPositions = vi.fn(store.listPositions)
  const persistTrackingPositionsBulk = vi.fn<BulkWrite>(store.persistTrackingPositionsBulk)
  const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
  let hooks: Hooks | undefined
  stops.push(await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' },
    createClient: () => ({}),
    createPoller: (_client, pollerHooks) => {
      hooks = pollerHooks
      return { start: vi.fn(), stop: vi.fn() }
    },
    cache: { read: async () => null, write: vi.fn() },
    missionStore: { ...store, listRecentPositions, listPositions, persistTrackingPositionsBulk },
    applySnapshot: vi.fn(),
    applyStatus: vi.fn(),
    recordMissionEvidenceLoss,
    writeCache: false,
  }))
  return {
    seed: () => hooks!.getInitialBreadcrumbs(),
    listRecentPositions,
    recordMissionEvidenceLoss,
    historyReads: () => listRecentPositions.mock.calls.length + listPositions.mock.calls.length,
    sentIds: () => persistTrackingPositionsBulk.mock.calls
      .flatMap(([input]) => input.positions.map((position) => position.source_position_id)),
    save: async (missionId: string, snapshot: TrackingSnapshot) => {
      await hooks!.onSnapshot(snapshot, { historyResetKey: missionId })
    },
  }
}

it('recognizes a previously impossible observation from its original SQLite receipt after restart [DON-523]', async () => {
  const { id } = await store.createMission({ name: 'Receipt time' })
  const future = { ...fix('101', 1), timestamp: new Date(Date.now() + 600_000).toISOString() }
  await (await restart()).save(id, snapshotOf(future))
  const restarted = await restart()
  expect(await restarted.seed()).toMatchObject([{ id: '101', timestamp: future.timestamp, fix_time_suspect: true,
    clock_conflict_received_at: expect.any(String) }])
})

it('saves sourced fixes after a restart without reading stored history [audit P7]', async () => {
  const { id } = await store.createMission({ name: 'Restart' })
  await (await restart()).save(id, snapshotOf(fix('101', 1), fix('102', 2)))
  await expect(store.countPositions(id)).resolves.toBe(2)

  const restarted = await restart()
  await restarted.save(id, snapshotOf(fix('102', 2), fix('103', 3)))
  await restarted.save(id, snapshotOf(fix('103', 3)))

  expect(restarted.historyReads()).toBe(0)
  // Every sourced fix still reaches the store's own correction check.
  expect(restarted.sentIds()).toEqual(['102', '103', '103'])
  await expect(store.countPositions(id)).resolves.toBe(3)
  expect(restarted.recordMissionEvidenceLoss).not.toHaveBeenCalled()
})

it('still suppresses a stored fix without an id when it follows sourced saves [audit P7]', async () => {
  const { id } = await store.createMission({ name: 'Legacy' })
  await storeLegacyFix(id, fix('', 1))
  await expect(store.countPositions(id)).resolves.toBe(1)

  const restarted = await restart()
  // Skipping the read must not be remembered as "nothing is stored".
  await restarted.save(id, snapshotOf(fix('102', 2)))
  expect(restarted.historyReads()).toBe(0)

  // Only the unseen fix without an id goes to the store, which decides on it.
  await restarted.save(id, snapshotOf(fix('', 1), fix('', 3)))
  expect(restarted.sentIds()).toEqual(['102', ''])

  // The loaded keys are reused, including the one just sent.
  await restarted.save(id, snapshotOf(fix('', 1), fix('', 3)))
  expect(restarted.sentIds()).toEqual(['102', ''])
  expect(restarted.historyReads()).toBe(1)
  expect(restarted.listRecentPositions).toHaveBeenCalledWith(id, 5_000)
  await expect(store.countPositions(id)).resolves.toBe(2)
})

it('does not read history for a fix without an id that is not accepted as evidence [audit P7]', async () => {
  const { id } = await store.createMission({ name: 'Unverified' })
  const runtime = await restart()

  await runtime.save(id, snapshotOf({ ...fix('', 1), fix_time_unverified: true }, fix('102', 2)))

  expect(runtime.historyReads()).toBe(0)
  expect(runtime.sentIds()).toEqual(['102'])
})

it('checks a new mission against its own history, not the previous mission\'s keys [audit P7]', async () => {
  const first = await store.createMission({ name: 'First' })
  await storeLegacyFix(first.id, fix('', 1))
  const runtime = await restart()
  await runtime.save(first.id, snapshotOf(fix('', 1)))
  expect(runtime.sentIds()).toEqual([])
  await store.finishMission(first.id)
  const second = await store.createMission({ name: 'Second' })

  await runtime.save(second.id, snapshotOf(fix('102', 2)))
  await runtime.save(second.id, snapshotOf(fix('', 1)))

  expect(runtime.listRecentPositions.mock.calls.map(([missionId]) => missionId)).toEqual([first.id, second.id])
  expect(runtime.sentIds()).toEqual(['102', ''])
})

it('reports evidence loss and saves nothing when a needed duplicate check cannot be read [audit P7]', async () => {
  const { id } = await store.createMission({ name: 'Unreadable' })
  const runtime = await restart()
  runtime.listRecentPositions.mockRejectedValueOnce(new Error('disk read failed'))
  const snapshot = snapshotOf(fix('', 1), fix('102', 2))

  await runtime.save(id, snapshot)

  await vi.waitFor(() => expect(runtime.recordMissionEvidenceLoss)
    .toHaveBeenCalledWith(id, 'mission_persistence_failed'))
  expect(runtime.sentIds()).toEqual([])

  // The next save retries the read rather than treating the failure as empty.
  await runtime.save(id, snapshot)
  expect(runtime.listRecentPositions).toHaveBeenCalledTimes(2)
  await expect(store.countPositions(id)).resolves.toBe(1)
})
