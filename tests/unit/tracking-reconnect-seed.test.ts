import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'

import {
  startTrackingRuntime,
  type StartTrackingRuntimeDependencies,
  type TrackingRuntimeMissionStore,
} from '../../src/features/tracking/start-tracking-runtime'
import { createBreadcrumbQueryClient } from '../../src/infrastructure/mission-store/breadcrumb-query-client'

type Hooks = Parameters<StartTrackingRuntimeDependencies['createPoller']>[1]
type Store = TrackingRuntimeMissionStore & {
  close(): void
  createMission(input: { name: string; start_time: string }): Promise<{ id: string }>
  startBreadcrumbQuery(mission: string, limit: number, request: string): Promise<object>
  readBreadcrumbQueryFrame(request: string, sequence: number): Promise<object>
  finishBreadcrumbQuery(request: string): Promise<void>
  cancelBreadcrumbQuery(request: string): Promise<boolean>
}
const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { userDataPath: string }): Store
}

/** Issue the four concurrent calls with the same signal as the polling manager. */
async function seed(hooks: Hooks, signal = new AbortController().signal) {
  return Promise.all([
    hooks.getInitialBreadcrumbs(signal),
    hooks.getInitialBreadcrumbTotals(signal),
    hooks.getInitialBreadcrumbSelectionMetadata(signal),
    hooks.getInitialHistoryCheckpoints(signal),
  ])
}

/** Capture the hooks passed to each successive transport. */
async function start(missionStore: TrackingRuntimeMissionStore) {
  const pollers: Hooks[] = []
  const dependencies = {
    config: { baseUrl: 'https://synthetic.invalid' },
    createClient: () => ({}),
    createPoller: (_client, hooks) => {
      pollers.push(hooks)
      return { start: vi.fn(), stop: vi.fn() }
    },
    missionStore,
    cache: { read: async () => null, write: vi.fn() },
    applySnapshot: vi.fn(),
    applyStatus: vi.fn(),
  } satisfies StartTrackingRuntimeDependencies
  const stop = await startTrackingRuntime(dependencies)
  return {
    pollers, stop,
    reconnect: () => stop.reconfigure!(dependencies),
    disconnect: (store: TrackingRuntimeMissionStore) =>
      stop.reconfigure!({ ...dependencies, config: null, missionStore: store }),
  }
}

it('reconnects from the current stored trail and history checkpoint in one transfer [DON-416]', async () => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-reconnect-'))
  const store = createElectronMissionStore({ userDataPath })
  const historyFrom = '2026-08-08T10:00:00.000Z'
  const reconciledUntil = '2026-08-08T12:00:00.000Z'
  try {
    const { id } = await store.createMission({ name: 'Reconnect', start_time: historyFrom })
    await store.upsertDevice({
      mission_id: id, device_id: '1', name: 'Tracker', color: '#00AAFF', status: 'online',
    })
    const query = createBreadcrumbQueryClient({
      // The desktop IPC layer adds snapshot identifiers to the store frames.
      startBreadcrumbQuery: async ({ missionId, perDeviceLimit, requestId }) => ({
        ...await store.startBreadcrumbQuery(missionId, perDeviceLimit, requestId), snapshotId: crypto.randomUUID(),
      }),
      readBreadcrumbQueryFrame: async ({ requestId, sequence, snapshotId }) => ({
        ...await store.readBreadcrumbQueryFrame(requestId, sequence), snapshotId,
      }),
      finishBreadcrumbQuery: ({ requestId }) => store.finishBreadcrumbQuery(requestId),
      cancelBreadcrumbQuery: ({ requestId }) => store.cancelBreadcrumbQuery(requestId),
    })
    const listBreadcrumbPositions = vi.fn(query.listBreadcrumbPositions)
    const listTrackingHistoryCheckpoints = vi.fn(store.listTrackingHistoryCheckpoints!)
    const { pollers, reconnect, stop } = await start({
      ...store, ...query, listBreadcrumbPositions, listTrackingHistoryCheckpoints,
    })
    try {
      expect(await seed(pollers[0]!)).toEqual([[], {}, {}, {}])
      await store.persistTrackingPositionsBulk!({
        mission_id: id,
        positions: [1, 2, 3].map(index => ({
          device_id: '1', source_position_id: String(index), lat: 52 + index / 100, lon: -9,
          timestamp: `2026-08-08T10:0${index}:00.000Z`, timestamp_source: 'fix',
        })),
        checkpoints: [{ device_id: '1', history_from: historyFrom, reconciled_until: reconciledUntil }],
      })
      expect(await store.listPositions(id)).toHaveLength(3)
      expect(await store.listTrackingHistoryCheckpoints!(id)).toMatchObject([{ reconciled_until: reconciledUntil }])
      await reconnect()
      const [trail, totals, metadata, checkpoints] = await seed(pollers[1]!)
      expect.soft(checkpoints).toEqual({ 1: { historyFrom, reconciledUntil } })
      expect(trail.map(row => row.id)).toEqual(['1', '2', '3'])
      expect(totals).toEqual({ 1: 3 })
      expect(metadata['1']).toMatchObject({ targetGeometryErrorSatisfied: true })
      expect(listBreadcrumbPositions).toHaveBeenCalledTimes(2)
      expect(listTrackingHistoryCheckpoints).toHaveBeenCalledTimes(2)
    } finally { await stop() }
  } finally {
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

/** Drive cancellation and transient faults at the worker boundary. */
function fakeStore(listBreadcrumbPositions: NonNullable<TrackingRuntimeMissionStore['listBreadcrumbPositions']>) {
  return {
    getActiveMission: async () => ({ id: 'mission' }),
    listPositions: vi.fn(), addPosition: vi.fn(), upsertDevice: vi.fn(),
    listBreadcrumbPositions, cancelBreadcrumbQuery: vi.fn().mockResolvedValue(true),
    listTrackingHistoryCheckpoints: vi.fn().mockResolvedValue([]),
  } satisfies TrackingRuntimeMissionStore
}

it.each([false, true])('isolates an unfinished read across reload (poller abort=%s) [DON-416]', async abort => {
  const rows = { positions: [], deviceTotals: [{ device_id: '1', total: 3 }] }
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const read = vi.fn().mockImplementationOnce(async () => {
    await held
    return { positions: [], deviceTotals: [] }
  }).mockResolvedValue(rows)
  const store = fakeStore(read)
  const { pollers, reconnect, stop } = await start(store)
  const controller = new AbortController()
  try {
    const retired = seed(pollers[0]!, controller.signal).catch((error: unknown) => error)
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    await reconnect()
    if (abort) controller.abort()
    const replacement = seed(pollers[1]!)
    release()
    expect(await retired).toMatchObject({ name: 'AbortError' })
    expect((await replacement)[1]).toEqual({ 1: 3 })
    expect(read).toHaveBeenCalledTimes(2)
    expect(store.cancelBreadcrumbQuery).toHaveBeenCalledWith(read.mock.calls[0]![2])
    expect(store.cancelBreadcrumbQuery).toHaveBeenCalledTimes(1)
  } finally { release(); await stop() }
})

it('retries a failed replacement seed as one read, then releases the settled result [DON-416]', async () => {
  const empty = { positions: [], deviceTotals: [] }
  const read = vi.fn().mockResolvedValueOnce(empty).mockRejectedValueOnce(new Error('worker timeout'))
    .mockResolvedValueOnce(empty).mockResolvedValue({ ...empty, deviceTotals: [{ device_id: '1', total: 5 }] })
  const { pollers, reconnect, stop } = await start(fakeStore(read))
  try {
    await seed(pollers[0]!)
    await reconnect()
    await expect(seed(pollers[1]!)).rejects.toThrow('worker timeout')
    expect((await seed(pollers[1]!))[1]).toEqual({})
    expect((await seed(pollers[1]!))[1]).toEqual({ 1: 5 })
    expect(read).toHaveBeenCalledTimes(4)
  } finally { await stop() }
})

it('cancels the query on the owning store when settings disable tracking [DON-416]', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const read = vi.fn(async () => { await held; return { positions: [], deviceTotals: [] } })
  const store = fakeStore(read)
  const offlineStore = fakeStore(vi.fn())
  const { pollers, disconnect, stop } = await start(store)
  try {
    const retired = seed(pollers[0]!).catch((error: unknown) => error)
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    await disconnect(offlineStore)
    release()
    expect(await retired).toMatchObject({ name: 'AbortError' })
    expect(store.cancelBreadcrumbQuery).toHaveBeenCalledOnce()
    expect(offlineStore.cancelBreadcrumbQuery).not.toHaveBeenCalled()
  } finally { release(); await stop() }
})

it('ignores a mission lookup finishing after two later reconnects [DON-416]', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const getActiveMission = vi.fn(async () => ({ id: 'mission' }))
    .mockImplementationOnce(async () => { await held; return { id: 'mission' } })
  const read = vi.fn().mockResolvedValueOnce({ positions: [], deviceTotals: [] })
    .mockResolvedValue({ positions: [], deviceTotals: [{ device_id: '1', total: 4 }] })
  const { pollers, reconnect, stop } = await start({ ...fakeStore(read), getActiveMission })
  try {
    const retired = seed(pollers[0]!).catch((error: unknown) => error)
    expect(getActiveMission).toHaveBeenCalledOnce()
    await reconnect()
    expect((await seed(pollers[1]!))[1]).toEqual({})
    await reconnect()
    expect((await seed(pollers[2]!))[1]).toEqual({ 1: 4 })
    release()
    expect(await retired).toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(2)
  } finally { release(); await stop() }
})
