// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadReplayMap, type ReplayMapState } from '../../src/features/mission-review/load-replay-map'
import type { MissionReplayReadResult, MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as new (path: string) => {
  close(): void
  pragma(sql: string): readonly Record<string, unknown>[]
  prepare(sql: string): { run(...params: readonly unknown[]): unknown }
  transaction(operation: () => void): () => void
}

// Count physical mission workers before the store module captures the class.
const workerModule = require('../../electron/mission-worker.cjs') as {
  Worker: new (filename: string, options?: unknown) => import('node:worker_threads').Worker
}
const startedWorkers: string[] = []
const runningWorkers = new Set<InstanceType<typeof workerModule.Worker>>()
const RealWorker = workerModule.Worker
workerModule.Worker = class extends RealWorker {
  constructor(filename: string, options?: unknown) {
    super(filename, options)
    startedWorkers.push(path.basename(filename))
    runningWorkers.add(this)
    this.once('exit', () => runningWorkers.delete(this))
  }
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(input: {
    readonly userDataPath: string
    readonly startArchiveCleanupWorker?: (input: unknown) => Promise<unknown>
  }): Omit<MissionStore, 'finalizeMission' | 'startMissionCleanup'> & {
    finalizeMission(missionId: string, custody: unknown, context: unknown): Promise<{ readonly archive: { readonly id: string } }>
    startMissionCleanup(input: unknown, context: unknown): Promise<unknown>
    info(): Promise<{ readonly database_path: string }>
    prepareClose(): Promise<void>
    close(): void
  }
}
const { createMissionReplayMapReader } = require('../../electron/mission-replay-map-reader.cjs') as {
  createMissionReplayMapReader(input: { readonly databasePath: string; readonly snapshotLimitMs?: number }): {
    readonly workerExited: Promise<void>
    retire(): void
    read(input: { readonly query: unknown; readonly kind: string }): Promise<{ readonly nextCursor: string }>
  }
}
const { startArchiveCleanupWorker } = require('../../electron/archive-cleanup-runner.cjs') as {
  startArchiveCleanupWorker(input: unknown): Promise<unknown>
}
type Store = ReturnType<typeof createElectronMissionStore>

const FIX_COUNT = 5_500
const FIRST_PAGE = 500
const SEEK_REQUEST = { trackLimit: FIRST_PAGE, objectLimit: 1 }
let userDataPath: string
let store: Store
let missionId: string
let databasePath: string
let markerIds: string[]

beforeEach(async () => {
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-map-load-'))
  store = createElectronMissionStore({ userDataPath })
  const mission = await store.createMission({ name: 'Replay map load' })
  missionId = mission.id
  await setDeviceStatus('online')
  markerIds = []
  for (const name of ['Clue A', 'Clue B']) {
    const marker = await store.upsertMarker({ mission_id: missionId, type: 'clue', name, description: '',
      lat: 52, lon: -9.7, irish_grid_e: 80_000, irish_grid_n: 80_000, display_order: 0 } as never)
    markerIds.push(marker.id)
  }
  databasePath = (await store.info()).database_path
  insertFixes(0, FIX_COUNT)
  startedWorkers.length = 0
}, 30_000)

afterEach(async () => {
  await store.prepareClose()
  store.close()
  await rm(userDataPath, { recursive: true, force: true })
})

/** Saves an audited device status change, exactly as live tracking does. */
async function setDeviceStatus(status: 'online' | 'offline'): Promise<void> {
  await store.upsertDevice({ mission_id: missionId, device_id: 'device-1', name: 'Device 1',
    color: '#38bdf8', status } as never)
}

/** Adds exact fixes through a second connection, one second apart in the past. */
function insertFixes(from: number, to: number, prefix = 'fix'): void {
  const db = new Database(databasePath)
  try {
    const insert = db.prepare(`INSERT INTO positions (id, mission_id, device_id, lat, lon, timestamp,
      received_at, data_origin, timestamp_source) VALUES (?, ?, 'device-1', 52, -9.7, ?, ?, 'live', 'fix')`)
    db.transaction(() => {
      for (let index = from; index < to; index += 1) {
        const at = new Date(Date.UTC(2026, 7, 27, 8) + index * 1_000).toISOString()
        insert.run(`${prefix}-${String(index).padStart(6, '0')}`, missionId, at, at)
      }
    })()
  } finally { db.close() }
}

/** Loads the map through the real store while retaining every projected record. */
async function loadMap(options: {
  readonly afterTrackPage?: (page: number) => Promise<void>
  readonly afterFinish?: () => void | Promise<void>
  /** Seeks as a runtime without shared map reading would, leaving no pinned evidence. */
  readonly separateSeek?: boolean
  readonly beforeObjectPage?: () => void
  readonly onTrackResult?: (page: object) => void
  /** Names this load, so several can run at once. */
  readonly name?: string
} = {}) {
  const name = options.name ?? 'map'
  const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
    ...SEEK_REQUEST, ...(options.separateSeek ? {} : { mapSession: `${name}-seek` }) }, `${name}-seek`) as MissionReplayReadResult
  const tracks: string[] = []
  const objects: string[] = []
  const states: ReplayMapState[] = []
  let sequence = 0
  let pages = 0
  await loadReplayMap({
    first, mapSession: `${name}-seek`, isCurrent: () => true, requestId: () => `${name}-${++sequence}`,
    store: {
      readMissionReplayTrackChunk: async (query, id) => {
        const page = await store.readMissionReplayTrackChunk!(query, id)
        options.onTrackResult?.(page)
        return page
      },
      readMissionReplayObjectChunk: (query, id) => {
        options.beforeObjectPage?.()
        return store.readMissionReplayObjectChunk!(query, id)
      },
      finishMissionReplayMapLoad: (query, id) => store.finishMissionReplayMapLoad!(query, id),
    },
    publish: (state) => { states.push(state) },
    createProjector: () => ({
      addTracks: async (batch) => {
        tracks.push(...batch.map((track) => track.evidence_id))
        await options.afterTrackPage?.(pages++)
      },
      finish: async (all) => {
        objects.push(...all.map((object) => object.object_id))
        await options.afterFinish?.()
        return { blob: new Blob(), bounds: null, limitations: [] }
      },
      checkActive: () => undefined, dispose: () => undefined,
    }),
  })
  return { first, tracks, objects, last: states.at(-1)! }
}

const everyFix = Array.from({ length: FIX_COUNT }, (_, index) => `fix-${String(index).padStart(6, '0')}`)

describe('Replay map loading through the real mission store [audit P3]', () => {
  it('reads the seek and every page in order through one worker', async () => {
    const { tracks, objects, last } = await loadMap()
    expect(last).toMatchObject({ status: 'ready' })
    expect(tracks).toEqual(everyFix)
    expect(objects).toEqual(expect.arrayContaining(markerIds))
    expect(startedWorkers).toHaveLength(1)
  }, 30_000)

  it('keeps the loaded evidence and says so when a device status changes mid-load', async () => {
    const { tracks, last } = await loadMap({
      afterTrackPage: async (page) => { if (page === 2) await setDeviceStatus('offline') },
    })
    expect(tracks).toEqual(everyFix)
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
    expect(last.message).toMatch(/changed while this map was loading/u)
    expect(last.message).toMatch(/Replay data known at this time/u)
  }, 30_000)

  it('discloses eligible fixes saved mid-load without mixing them into the map', async () => {
    const { tracks, last } = await loadMap({
      afterTrackPage: async (page) => { if (page === 2) insertFixes(FIX_COUNT, FIX_COUNT + 1) },
    })
    expect(tracks).toEqual(everyFix)
    expect(last).toMatchObject({ status: 'partial' })
    expect(last.message).toMatch(/changed while this map was loading/u)
  }, 30_000)

  it('still refuses to continue a seek that changed before the map load began', async () => {
    const { last } = await loadMap({
      separateSeek: true,
      afterTrackPage: async (page) => { if (page === 0) await setDeviceStatus('offline') },
    })
    expect(last).toMatchObject({ status: 'error', data: null })
    expect(last.message).toMatch(/evidence changed while paging\. Re-seek/u)
  }, 30_000)

  it('keeps the seek evidence when a device status changes before the first map page', async () => {
    const { tracks, last } = await loadMap({
      afterTrackPage: async (page) => { if (page === 0) await setDeviceStatus('offline') },
    })
    expect(tracks).toEqual(everyFix)
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
    expect(last.message).toMatch(/changed while this map was loading/u)
  }, 30_000)

  it('discloses a late fix when only objects needed further pages', async () => {
    const db = new Database(databasePath)
    try { db.prepare('DELETE FROM positions WHERE id >= ?').run('fix-000499') } finally { db.close() }
    let added = false
    const { first, tracks, last } = await loadMap({
      beforeObjectPage: () => { if (!added) { added = true; insertFixes(FIX_COUNT, FIX_COUNT + 1) } },
    })
    expect(first).toMatchObject({ nextCursor: null, totalTrackCount: 499 })
    expect(added).toBe(true)
    expect(tracks).toHaveLength(499)
    expect(last).toMatchObject({ status: 'partial' })
    expect(last.message).toMatch(/changed while this map was loading/u)
  }, 30_000)

  it.each([
    { change: 'a device status change', apply: () => setDeviceStatus('offline') },
    { change: 'an eligible late fix', apply: async () => { insertFixes(FIX_COUNT, FIX_COUNT + 1) } },
  ])('discloses $change made while the final map is drawn', async ({ apply }) => {
    const { last } = await loadMap({ afterFinish: apply })
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
    expect(last.message).toMatch(/changed while this map was loading/u)
  }, 30_000)

  it('never adds a fix the app stores after the seek to that selected time', async () => {
    const { first, last } = await loadMap({ afterFinish: async () => {
      // Recorded by the device long before the selected time, but only received now.
      await store.addPosition({ mission_id: missionId, device_id: 'device-1', lat: 52.1, lon: -9.6,
        timestamp: '2026-08-27T07:00:00.000Z', timestamp_source: 'fix' } as never)
    } })
    const seekAt = (selectedTime: string) => store.readMissionReplay!({ missionId, selectedTime, ...SEEK_REQUEST }, 'again')
    expect(last).toMatchObject({ status: 'ready' })
    expect(await seekAt(first.selectedTime)).toMatchObject({ totalTrackCount: FIX_COUNT })
    expect(await seekAt(new Date().toISOString())).toMatchObject({ totalTrackCount: FIX_COUNT + 1 })
  }, 30_000)

  it('releases each page from main-process memory while the map worker is still running', async () => {
    setFlagsFromString('--expose-gc')
    const collectGarbage = runInNewContext('gc') as () => void
    const results: WeakRef<object>[] = []
    let retained: number | undefined
    await loadMap({
      onTrackResult: (page) => { results.push(new WeakRef(page)) },
      afterTrackPage: async (page) => {
        if (page !== 5) return
        // Weak references are only cleared between tasks.
        await new Promise((resolve) => setTimeout(resolve, 20))
        collectGarbage()
        retained = results.slice(0, 3).filter((result) => result.deref() !== undefined).length
      },
    })
    expect(startedWorkers).toHaveLength(1)
    expect(results).toHaveLength(5)
    expect(retained).toBe(0)
  }, 30_000)

  it('keeps the map evidence when drawing one page takes longer than two seconds', async () => {
    const { tracks, last } = await loadMap({
      afterTrackPage: async (page) => {
        if (page !== 2) return
        await setDeviceStatus('offline')
        await new Promise((resolve) => setTimeout(resolve, 2_300))
      },
    })
    expect(tracks).toEqual(everyFix)
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
  }, 30_000)

  it('serves overlapping reads of the same map without refusing or cancelling either', async () => {
    const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST, mapSession: 'seek' }, 'seek')
    const query = { missionId, selectedTime: first.selectedTime, trackLimit: 1_000, objectLimit: 100,
      cursor: first.nextCursor, replayGeneration: first.replayGeneration!, mapSession: 'seek' }
    const pages = await Promise.all(['one', 'two', 'three'].map((id) => store.readMissionReplayTrackChunk!(query, id)))
    for (const page of pages) expect(page.tracks.map((track) => track.evidence_id)).toEqual(everyFix.slice(500, 1_500))
    const cancelled = store.readMissionReplayTrackChunk!(query, 'cancelled')
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const kept = store.readMissionReplayTrackChunk!(query, 'kept')
    await vi.waitFor(async () => expect(await store.cancelMissionReplay!('cancelled')).toBe(true))
    await rejected
    await expect(kept).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
  }, 30_000)

  it('keeps the evidence a load has pinned when two of its pages overlap', async () => {
    const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST, mapSession: 'seek' }, 'seek')
    const query = { missionId, selectedTime: first.selectedTime, trackLimit: 1_000, objectLimit: 100,
      cursor: first.nextCursor, replayGeneration: first.replayGeneration!, mapSession: 'seek' }
    await Promise.all(['one', 'two'].map((id) => store.readMissionReplayTrackChunk!(query, id)))
    await setDeviceStatus('offline')
    await expect(store.readMissionReplayTrackChunk!(query, 'three')).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
  }, 30_000)

  it('finishes two overlapping map loads from their own evidence after a status change', async () => {
    let arrived = 0
    let change: () => void
    const changed = new Promise<void>((resolve) => { change = resolve })
    /** Holds both loads part way, changes the record once, then lets both continue. */
    const afterTrackPage = async (page: number) => {
      if (page !== 1) return
      if (++arrived === 2) {
        await setDeviceStatus('offline')
        change()
      }
      await changed
    }
    const loads = await Promise.all(['one', 'two'].map((name) => loadMap({ name, afterTrackPage })))
    for (const { tracks, last } of loads) {
      expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
      expect(last.message).toMatch(/changed while this map was loading/u)
      expect(tracks).toEqual(everyFix)
    }
    expect(startedWorkers).toHaveLength(2)
  }, 30_000)

  it('queues a third overlapping map load without taking evidence from the first two', async () => {
    const seek = (name: string) => store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST, mapSession: name }, name)
    const first = await seek('one')
    await seek('two')
    const third = loadMap({ name: 'three' })
    await setDeviceStatus('offline')
    const page = () => store.readMissionReplayTrackChunk!({ missionId, selectedTime: first.selectedTime, trackLimit: 1_000,
      objectLimit: 100, cursor: first.nextCursor, replayGeneration: first.replayGeneration!, mapSession: 'one' }, 'page')
    await expect(page()).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
    expect(startedWorkers).toHaveLength(2)
    // Ending one load admits the third and leaves the other's evidence pinned.
    expect(await store.cancelMissionReplay!('two')).toBe(true)
    expect(await third).toMatchObject({ tracks: everyFix, last: { status: 'ready' } })
    await expect(page()).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
    expect(startedWorkers).toHaveLength(3)
    expect(await store.cancelMissionReplay!('two')).toBe(false)
  }, 30_000)

  it('releases the snapshot of a load that is cancelled between pages', async () => {
    await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST, mapSession: 'seek' }, 'seek')
    await setDeviceStatus('offline')
    const db = new Database(databasePath)
    try {
      db.pragma('busy_timeout = 0')
      const checkpoint = () => db.pragma('wal_checkpoint(TRUNCATE)')[0]
      expect(checkpoint()).toMatchObject({ busy: 1 })
      expect(await store.cancelMissionReplay!('seek')).toBe(true)
      await vi.waitFor(() => expect(checkpoint()).toMatchObject({ busy: 0 }), 5_000)
    } finally { db.close() }
  }, 30_000)

  it('releases the database snapshot before drawing so the write-ahead log can be cleared', async () => {
    let checkpoint: Record<string, unknown> | undefined
    await loadMap({
      afterTrackPage: async (page) => { if (page === 2) await setDeviceStatus('offline') },
      afterFinish: () => {
        const db = new Database(databasePath)
        try {
          db.pragma('busy_timeout = 0')
          checkpoint = db.pragma('wal_checkpoint(TRUNCATE)')[0]
        } finally { db.close() }
      },
    })
    expect(checkpoint).toMatchObject({ busy: 0 })
  }, 30_000)

  it('keeps its evidence through another Replay read and a status change', async () => {
    let interleaved: Promise<unknown> | undefined
    const { tracks, last } = await loadMap({
      afterTrackPage: async (page) => {
        if (page !== 2) return
        interleaved = store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
          ...SEEK_REQUEST }, 'other')
        await interleaved
        await setDeviceStatus('offline')
      },
    })
    expect(tracks).toEqual(everyFix)
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
    expect(startedWorkers).toHaveLength(2)
  }, 30_000)

  it('closes promptly when the app quits between the pages of two map loads', async () => {
    await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST, mapSession: 'other' }, 'other')
    await loadMap({
      afterTrackPage: async (page) => {
        if (page !== 2) return
        await store.prepareClose()
        expect(() => store.close()).not.toThrow()
        store = createElectronMissionStore({ userDataPath })
      },
    })
  }, 30_000)

  it('cancels a map page that is waiting behind other work', async () => {
    const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(),
      ...SEEK_REQUEST }, 'seek')
    const blocker = store.readMissionReplay!({ missionId, selectedTime: first.selectedTime, ...SEEK_REQUEST, mapSession: 'blocker' }, 'blocker')
    const page = store.readMissionReplayTrackChunk!({ missionId, selectedTime: first.selectedTime,
      trackLimit: 1_000, objectLimit: 100, cursor: first.nextCursor, replayGeneration: first.replayGeneration!,
      mapSession: 'seek' }, 'waiting')
    const rejected = expect(page).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(async () => expect(await store.cancelMissionReplay!('waiting')).toBe(true))
    await rejected
    await expect(blocker).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
    await expect(store.readMissionReplay!({ missionId, selectedTime: first.selectedTime, ...SEEK_REQUEST }, 'after'))
      .resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
  }, 30_000)

  it('keeps a live map load when another mission is cleaned up, and closes that mission\'s readers first', async () => {
    const running = () => [...runningWorkers].filter((worker) => mapWorkers.has(worker)).length
    const mapWorkers = new Set<object>()
    let runningAtCleanup: number | undefined
    await store.prepareClose()
    store.close()
    store = createElectronMissionStore({ userDataPath, startArchiveCleanupWorker: (input) => {
      runningAtCleanup = running()
      return startArchiveCleanupWorker(input)
    } })
    const archivedId = missionId
    await store.finishMission(archivedId)
    const custody = { passphrase: 'Four calm words 2026!', recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' }
    const { archive } = await store.finalizeMission(archivedId, custody, { operationId: randomUUID(), onProgress: () => undefined })
    missionId = (await store.createMission({ name: 'Live mission' })).id
    await setDeviceStatus('online')
    insertFixes(0, FIX_COUNT, 'live')

    const { tracks, last } = await loadMap({ afterTrackPage: async (page) => {
      if (page !== 1) return
      await store.readMissionReplay!({ missionId: archivedId, selectedTime: new Date().toISOString(),
        ...SEEK_REQUEST, mapSession: 'archived' }, 'archived')
      for (const worker of runningWorkers) mapWorkers.add(worker)
      expect(running()).toBe(2)
      await setDeviceStatus('offline')
      await store.startMissionCleanup({ missionId: archivedId, archiveId: archive.id, slotType: 'passphrase',
        secret: custody.passphrase }, { operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined })
    } })
    // Only the live mission's reader outlived the start of cleanup.
    expect(runningAtCleanup).toBe(1)
    expect(last).toMatchObject({ status: 'partial', data: expect.anything() })
    expect(last.message).toMatch(/changed while this map was loading/u)
    expect(tracks).toEqual(everyFix.map((id) => id.replace('fix-', 'live-')))
  }, 60_000)

  it('refuses another mission\'s reads in a map session and leaves its pinned evidence usable', async () => {
    const seek = (id: string, session: string) => store.readMissionReplay!({ missionId: id,
      selectedTime: new Date().toISOString(), ...SEEK_REQUEST, mapSession: session }, session) as Promise<MissionReplayReadResult>
    const ownId = missionId
    await store.finishMission(ownId)
    missionId = (await store.createMission({ name: 'Other mission' })).id
    const otherId = missionId
    await setDeviceStatus('online')
    insertFixes(0, FIX_COUNT, 'other')
    const other = await seek(otherId, 'other-seek')
    const own = await seek(ownId, 'own-seek')
    // The other mission moves on, so only this session's older snapshot could still serve its cursor.
    await setDeviceStatus('offline')
    const continuation = (first: MissionReplayReadResult) => ({ missionId: first.missionId,
      selectedTime: first.selectedTime, ...SEEK_REQUEST, mapSession: 'own-seek', replayGeneration: first.replayGeneration })
    const mismatch = /belongs to another mission/u

    await expect(store.readMissionReplayTrackChunk!(
      { ...continuation(other), cursor: other.nextCursor! } as never, 'wrong-track')).rejects.toThrow(mismatch)
    await expect(store.readMissionReplayObjectChunk!(continuation(other) as never, 'wrong-object')).rejects.toThrow(mismatch)
    await expect(store.finishMissionReplayMapLoad!(
      { ...continuation(other), totalTrackCount: FIX_COUNT } as never, 'wrong-finish')).rejects.toThrow(mismatch)
    await expect(seek(otherId, 'own-seek')).rejects.toThrow(mismatch)

    const page = await store.readMissionReplayTrackChunk!(
      { ...continuation(own), cursor: own.nextCursor! } as never, 'own-track')
    expect(page.tracks[0]!.evidence_id).toBe(everyFix[FIRST_PAGE])
    expect(startedWorkers).toHaveLength(2)
  }, 30_000)

  it('stops the load visibly when its worker dies between two pages', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { last } = await loadMap({ afterTrackPage: async (page) => {
        if (page !== 2) return
        expect(runningWorkers.size).toBe(1)
        for (const worker of runningWorkers) await worker.terminate()
      } })
      expect(last).toMatchObject({ status: 'error', data: null })
      expect(last.message).toMatch(/Mission replay worker failed: exited with code 1/u)
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/Replay map worker stopped between pages/u))
      expect(startedWorkers).toHaveLength(1)
      // Seeking again starts cleanly.
      expect(await loadMap({ name: 'again' })).toMatchObject({ tracks: everyFix, last: { status: 'ready' } })
    } finally { log.mockRestore() }
  }, 30_000)

  it.each([
    { snapshotLimitMs: 60_000, outcome: 'keeps the pinned evidence' },
    { snapshotLimitMs: 0, outcome: 'renews an expired snapshot and refuses changed evidence' },
  ])('$outcome', async ({ snapshotLimitMs }) => {
    const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(), ...SEEK_REQUEST }, 'seek')
    const query = { missionId, selectedTime: first.selectedTime, trackLimit: 1_000, objectLimit: 100,
      replayGeneration: first.replayGeneration }
    const reader = createMissionReplayMapReader({ databasePath, snapshotLimitMs })
    const page = await reader.read({ kind: 'chunk', query: { ...query, cursor: first.nextCursor } })
    await setDeviceStatus('offline')
    const next = reader.read({ kind: 'chunk', query: { ...query, cursor: page.nextCursor } })
    if (snapshotLimitMs === 0) await expect(next).rejects.toThrow('evidence changed while paging. Re-seek')
    else await expect(next).resolves.toMatchObject({ totalTrackCount: FIX_COUNT })
    reader.retire()
    await reader.workerExited
  }, 30_000)

  it('releases an ageing snapshot even when no further page is requested', async () => {
    const first = await store.readMissionReplay!({ missionId, selectedTime: new Date().toISOString(), ...SEEK_REQUEST }, 'seek')
    const reader = createMissionReplayMapReader({ databasePath, snapshotLimitMs: 100 })
    await reader.read({ kind: 'chunk', query: { missionId, selectedTime: first.selectedTime, trackLimit: 1_000,
      objectLimit: 100, replayGeneration: first.replayGeneration, cursor: first.nextCursor } })
    await setDeviceStatus('offline')
    const db = new Database(databasePath)
    try {
      db.pragma('busy_timeout = 0')
      await vi.waitFor(() => expect(db.pragma('wal_checkpoint(TRUNCATE)')[0]).toMatchObject({ busy: 0 }), 5_000)
    } finally { db.close() }
    reader.retire()
    await reader.workerExited
  }, 30_000)
})
