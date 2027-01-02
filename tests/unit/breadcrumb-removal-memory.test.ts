import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { Worker } = require('../../electron/mission-worker.cjs')
const { createRemovalDigest, createRemovalEventId, splitRemovalParts } = require('../../electron/breadcrumb-removals.cjs')

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any

const START = Date.parse('2026-12-01T08:00:00.000Z')
/** The most one removal may hold, three times over. */
const EACH = 200_000
const REMOVALS = 3
const KEPT = 1_000
const at = (second: number) => new Date(START + second * 1_000).toISOString()
const idOf = (index: number) => `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`

/** Every reader here is the app's own worker, with its real memory limit. */
describe('the most removals one person can have', () => {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sar-crumb-memory-'))
  const store: Any = createElectronMissionStore({ userDataPath })
  let missionId = ''

  beforeAll(async () => {
    missionId = (await store.createMission({ name: 'Synthetic', start_time: at(0) })).id
    await store.upsertDevice({ mission_id: missionId, device_id: 'a', name: 'a', color: '#123456', status: 'online' })
    const db = new Database((await store.info()).database_path)
    const addFix = db.prepare(`INSERT INTO positions (id, mission_id, source_position_id, device_id, lat, lon, timestamp, timestamp_source,
      received_at, timestamp_provenance_recorded_at, data_origin) VALUES (?, ?, ?, 'a', 52, ?, ?, 'fix', ?, ?, 'live')`)
    const addEvent = db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json) VALUES (?, ?, ?, ?, ?)`)
    db.transaction(() => {
      for (let index = 0; index < EACH * REMOVALS + KEPT; index += 1) {
        addFix.run(idOf(index), missionId, `s${index}`, -9 - (index % 500) * 1e-5, at(index), at(index), at(index))
      }
      for (let removal = 0; removal < REMOVALS; removal += 1) {
        const ids = Array.from({ length: EACH }, (_, index) => idOf(removal * EACH + index))
        const parts = splitRemovalParts('a', ids)
        const digest = createRemovalDigest()
        for (const part of parts) digest.add('a', part.position_ids)
        const now = new Date().toISOString()
        addEvent.run(createRemovalEventId(missionId), missionId, 'breadcrumbs_removed', now, JSON.stringify({
          removal_id: `r${removal}`, version: 1, reason: 'Synthetic', position_count: EACH, device_count: 1, device_ids: ['a'],
          part_count: parts.length, from: at(removal * EACH), to: at((removal + 1) * EACH - 1), digest: digest.finish(), selection: { mode: 'inside_shape' },
        }))
        for (const [part, entry] of parts.entries()) {
          addEvent.run(createRemovalEventId(missionId), missionId, 'breadcrumbs_removed_part', now, JSON.stringify({ removal_id: `r${removal}`, part, ...entry }))
        }
      }
    })()
    db.close()
  }, 120_000)

  afterAll(async () => {
    await store.prepareClose()
    store.close()
    rmSync(userDataPath, { recursive: true, force: true })
  })

  const replay = (selectedTime: string) => store.readMissionReplay({ missionId, selectedTime, trackLimit: 1_000, objectLimit: 10 }, 'synthetic')

  it('opens Replay, and marks exactly what was removed', async () => {
    const now = await replay(new Date().toISOString())
    expect(now.tracks).toHaveLength(1_000)
    expect(now.tracks.every((row: Any) => row.map_removal === 'removed')).toBe(true)
    expect(now.limitations.filter((row: Any) => row.code.startsWith('breadcrumb_removal'))).toEqual([])
    const before = await replay(at(EACH * REMOVALS + KEPT))
    expect(before.tracks.every((row: Any) => row.map_removal === 'later')).toBe(true)
  }, 60_000)

  it('lists them for the live map', async () => {
    const state = await store.readBreadcrumbRemovals(missionId)
    expect(state).toMatchObject({ hiddenCount: EACH * REMOVALS, unreadableCount: 0 })
    expect(state.devices[0].times).toHaveLength(EACH * REMOVALS)
  }, 60_000)

  it('leaves only the others in the dots and the outing counts', async () => {
    const dots = await store.listExactBreadcrumbDotPage({ missionId, activeDeviceIds: [], limit: 5_000, direction: 'latest', history: {} })
    expect(dots.totalPositionCount).toBe(KEPT)
    expect(await store.readOutingFixSummary({ missionId })).toMatchObject({ total_accepted_fix_count: KEPT })
  }, 60_000)

  it('can still preview the next one', async () => {
    const shape = [[-10, 51], [-8, 51], [-8, 53], [-10, 53]]
    const preview = await store.previewBreadcrumbRemoval({ missionId, mode: 'inside_shape', shape })
    expect(preview).toMatchObject({ positionCount: KEPT, alreadyRemovedCount: EACH * REMOVALS })
  }, 60_000)

  it('breaks the stored lines at every one', async () => {
    // The stored-line builder's own reading, in a worker with the app's limit.
    const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads')
      const db = new (require('better-sqlite3'))(workerData.databasePath, { readonly: true })
      const cuts = require('./electron/trail-boundaries.cjs').readTrailBoundaries(db, workerData.missionId)
      const times = cuts.removedAt('a')
      parentPort.postMessage([times.length, times[0], times.at(-1)])`,
    { eval: true, workerData: { databasePath: (await store.info()).database_path, missionId } })
    const [answer] = await once(worker, 'message')
    expect(answer).toEqual([EACH * REMOVALS, START, START + (EACH * REMOVALS - 1) * 1_000])
  }, 60_000)
})
