import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createTrailPath } from '../../shared/trail-path.mjs'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { enableBreadcrumbRemovalDisplay, prepareBreadcrumbFilter, readBreadcrumbRemovals, readRemovalUndo, replayRemovalLimitations } = require('../../electron/breadcrumb-removals.cjs')
const { readMissionReplayState } = require('../../electron/mission-replay-query.cjs')
const { readTrailBoundaries } = require('../../electron/trail-boundaries.cjs')

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any

const START = Date.parse('2026-12-01T08:00:00.000Z')
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString()
const directories: string[] = []
const stores: Any[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.prepareClose().catch(() => undefined)
    store.close()
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/** One accepted fix. */
function fix(device: string, second: number, lon: number, id = `${device}-${second}-${lon}`) {
  return { source_position_id: id, device_id: device, lat: 52, lon, timestamp: at(second), timestamp_source: 'fix' }
}

const ring = (west: number, east: number) => [[west, 51.9], [east, 51.9], [east, 52.1], [west, 52.1], [west, 51.9]]
const polygon = (west: number, east: number) => JSON.stringify({ type: 'Polygon', coordinates: [ring(west, east)] })

/** An isolated store with one area around longitude -9.7. */
async function open(positions: readonly object[], options: Any = {}) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-crumb-safety-'))
  directories.push(userDataPath)
  const store = createElectronMissionStore({ userDataPath, ...options })
  stores.push(store)
  const { id: missionId } = await store.createMission({ name: 'Synthetic', start_time: at(0) })
  for (const id of ['a', 'b']) await store.upsertDevice({ mission_id: missionId, device_id: id, name: id, color: '#123456', status: 'online' })
  const drawing = {
    mission_id: missionId, type: 'search_area', name: 'Area 1', geometry_json: polygon(-9.71, -9.69),
    metadata_json: null, style_json: null, display_order: 0,
  }
  const area = await store.upsertDrawing(drawing)
  if (positions.length) await store.addPositionsBulk({ mission_id: missionId, positions })
  const databasePath = (await store.info()).database_path as string
  const choice = { missionId, mode: 'outside_areas', areaIds: [area.id] }
  const remove = async (input: object = choice) => store.confirmBreadcrumbRemoval({ missionId, reason: 'Synthetic',
    token: (await store.previewBreadcrumbRemoval(input)).token })
  return { store, missionId, area, drawing, databasePath, choice, remove }
}

/** Runs one direct read or edit on the database file. */
function raw<T>(databasePath: string, run: (db: Any) => T): T {
  const db = new Database(databasePath)
  try { return run(db) } finally { db.close() }
}

const walk = [fix('a', 0, -9.7), fix('a', 60, -9.6), fix('a', 120, -9.701)]

describe('stored lines around a removed breadcrumb', () => {
  it('never joins two others recorded at the same instant as the removed one', async () => {
    const { missionId, databasePath, remove } = await open([
      fix('a', 0, -9.7), fix('a', 60, -9.7001, 't1'), fix('a', 60, -9.6, 't2'), fix('a', 60, -9.7002, 't3'), fix('a', 120, -9.7003),
    ])
    await remove()
    raw(databasePath, db => {
      const cuts = readTrailBoundaries(db, missionId)
      const rows = db.prepare(`SELECT lon, lat, timestamp FROM positions WHERE device_id = 'a' AND lon <> -9.6 ORDER BY timestamp, id`).all()
      const parts = createTrailPath(rows, cuts('a', 'outing'), undefined, cuts.removedAt?.('a'))
      expect(parts.map(part => part.coordinates.length)).toEqual([1, 1, 1, 1])
    })
  })

  it('reads the removed times once per person however many pieces are rebuilt', async () => {
    const { missionId, databasePath, remove } = await open([...walk, fix('b', 0, -9.5)])
    await remove()
    raw(databasePath, db => {
      const cuts = readTrailBoundaries(db, missionId)
      const first = cuts('a', 'outing')
      const prepare = db.prepare.bind(db)
      const asked: string[] = []
      db.prepare = (sql: string) => { asked.push(sql); return prepare(sql) }
      for (let piece = 0; piece < 50; piece += 1) expect(cuts('a', 'outing')).toEqual(first)
      expect(asked.filter(sql => /FROM positions/u.test(sql))).toEqual([])
    })
  })
})

describe('confirming only what was previewed', () => {
  it('refuses when a chosen area was moved or taken off after the preview, but not when new fixes arrive', async () => {
    const { store, missionId, area, drawing, choice } = await open(walk)
    const confirm = (token: string) => store.confirmBreadcrumbRemoval({ missionId, token, reason: 'x' })
    const moved = await store.previewBreadcrumbRemoval(choice)
    await store.upsertDrawing({ ...drawing, id: area.id, geometry_json: polygon(-9.61, -9.59) })
    await expect(confirm(moved.token)).rejects.toThrow(/search area .*changed/u)
    await store.upsertDrawing({ ...drawing, id: area.id })
    const retired = await store.previewBreadcrumbRemoval(choice)
    await store.deleteDrawing(area.id)
    await expect(confirm(retired.token)).rejects.toThrow(/search area .*changed/u)
    expect((await store.readBreadcrumbRemovals(missionId)).removals).toEqual([])
    const second = await store.upsertDrawing({ ...drawing, name: 'Area 2' })
    const fresh = await store.previewBreadcrumbRemoval({ ...choice, areaIds: [second.id] })
    await store.addPositionsBulk({ mission_id: missionId, positions: [fix('a', 180, -9.5)] })
    expect((await confirm(fresh.token)).positionCount).toBe(1)
  })

  it('keeps one preview for each mission', async () => {
    const { store, choice } = await open(walk)
    const other = await store.previewBreadcrumbRemoval(choice)
    await store.finishMission(choice.missionId)
    const second = await store.createMission({ name: 'Second', start_time: at(0) })
    await store.previewBreadcrumbRemoval({ missionId: second.id, mode: 'points', points: [{ lon: -9.6, lat: 52, radiusMetres: 5 }] })
    expect(await store.cancelBreadcrumbRemovalPreview(other.token)).toBe(true)
  })

  it('changes nothing while the mission waits on a recovery hold', async () => {
    const { store, missionId, choice, remove } = await open(walk)
    const { removalId } = await remove()
    const held = await store.previewBreadcrumbRemoval({ ...choice, mode: 'inside_areas' })
    await store.holdMissionForRecovery(missionId)
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: held.token, reason: 'x' })).rejects.toThrow(/resume/iu)
    await expect(store.restoreBreadcrumbRemoval({ missionId, removalId })).rejects.toThrow(/resume/iu)
    await expect(store.previewBreadcrumbRemoval(choice)).rejects.toThrow(/resume/iu)
    expect((await store.readBreadcrumbRemovals(missionId)).hiddenCount).toBe(1)
    await store.resumeRecoveredMission(missionId)
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
  })
})

describe('closing and cleanup', () => {
  it('joins running reads before closing, and refuses new ones', async () => {
    const { store, missionId, choice } = await open(walk)
    const reads = [store.readBreadcrumbRemovals(missionId), store.previewBreadcrumbRemoval(choice)]
    const settled = Promise.allSettled(reads)
    expect(() => store.close()).toThrow(/prepareClose/u)
    await store.prepareClose()
    await settled
    await expect(store.readBreadcrumbRemovals(missionId)).rejects.toThrow(/closing/u)
    await expect(store.previewBreadcrumbRemoval(choice)).rejects.toThrow(/closing/u)
    store.close()
    stores.length = 0
  })

  it('stops an overtaken preview instead of letting readers pile up', async () => {
    const { store, choice } = await open(walk)
    const asked = Array.from({ length: 20 }, () => store.previewBreadcrumbRemoval(choice))
    const results = await Promise.allSettled(asked)
    expect(results.slice(0, -1).every(result => result.status === 'rejected')).toBe(true)
    expect(results.at(-1)).toMatchObject({ status: 'fulfilled', value: { positionCount: 1 } })
  })
})

describe('a preview nobody is waiting for', () => {
  const held = { breadcrumbRemovalWorkerPath: path.resolve('tests/fixtures/held-breadcrumb-removal-worker.cjs') }
  /** Resolves true only if this finishes while the reader is still held. */
  const soon = (work: Promise<unknown>) => Promise.race([
    work.then(() => true, () => true), new Promise<boolean>(resolve => { setTimeout(() => resolve(false), 2_000) }),
  ])

  it('stops its reader, so it holds up neither another mission nor cleanup', async () => {
    const { store, missionId, databasePath, choice } = await open(walk, held)
    const hold = path.join(path.dirname(databasePath), 'hold-removal-reader')
    await writeFile(hold, '')
    const abandoned = store.previewBreadcrumbRemoval(choice)
    const refused = expect(abandoned).rejects.toThrow(/cancelled/u)
    expect(await store.cancelBreadcrumbRemovalPreview({ missionId })).toBe(true)
    expect(await soon(abandoned)).toBe(true)
    await refused
    // The cancelled reader never saw the hold lifted, so only a stopped one lets the next through.
    const next = store.previewBreadcrumbRemoval(choice)
    await rm(hold)
    expect(await next).toMatchObject({ positionCount: 1 })
  })

  it('leaves another mission and a finished preview alone', async () => {
    const { store, missionId, choice } = await open(walk)
    const { token } = await store.previewBreadcrumbRemoval(choice)
    expect(await store.cancelBreadcrumbRemovalPreview({ missionId: 'another' })).toBe(false)
    expect(await store.cancelBreadcrumbRemovalPreview({ missionId })).toBe(false)
    expect(await store.confirmBreadcrumbRemoval({ missionId, token, reason: 'x' })).toMatchObject({ positionCount: 1 })
  })
})

describe('Replay with incomplete removal records', () => {
  const replay = (databasePath: string, missionId: string, selectedTime: string) => raw(databasePath, db => {
    enableBreadcrumbRemovalDisplay(db)
    const state = readMissionReplayState(db, { missionId, selectedTime, trackLimit: 100, objectLimit: 100 })
    return {
      tags: state.tracks.flatMap((row: Any) => row.map_removal ? [row.map_removal] : []),
      warnings: state.limitations.map((row: Any) => row.code).filter((code: string) => code.startsWith('breadcrumb_removal')),
    }
  })
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
  /** Moves everything to ten hours ago, then the removal and its put-back to the given clock times. */
  const stamp = (databasePath: string, removed: string, restored = removed) => raw(databasePath, db => {
    db.prepare('UPDATE mission_events SET timestamp = ?').run(ago(10))
    db.prepare('UPDATE positions SET received_at = ?, timestamp_provenance_recorded_at = ?').run(ago(10), ago(10))
    db.prepare("UPDATE mission_events SET timestamp = ? WHERE event_type LIKE 'breadcrumbs_removed%'").run(removed)
    db.prepare("UPDATE mission_events SET timestamp = ? WHERE event_type = 'breadcrumbs_restored'").run(restored)
  })

  it('warns for a past time covered by a damaged removal, even after it was put back', async () => {
    const { store, missionId, databasePath, remove } = await open(walk)
    const { removalId } = await remove()
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    stamp(databasePath, ago(4), ago(2))
    raw(databasePath, db => db.prepare("DELETE FROM mission_events WHERE event_type = 'breadcrumbs_removed_part'").run())
    expect(replay(databasePath, missionId, ago(3))).toEqual({ tags: [], warnings: ['breadcrumb_removal_unreadable'] })
    // Before the removal there was nothing to miss.
    expect(replay(databasePath, missionId, ago(5)).warnings).toEqual([])
    expect((await store.readBreadcrumbRemovals(missionId)).unreadableCount).toBe(0)
  })

  it('reports pieces whose summary is missing, and lets the operator clear them', async () => {
    const { store, missionId, databasePath, remove } = await open(walk)
    const { removalId } = await remove()
    stamp(databasePath, ago(4))
    raw(databasePath, db => db.prepare("DELETE FROM mission_events WHERE event_type = 'breadcrumbs_removed'").run())
    expect(replay(databasePath, missionId, ago(3)).warnings).toEqual(['breadcrumb_removal_unreadable'])
    const state = await store.readBreadcrumbRemovals(missionId)
    expect(state).toMatchObject({ hiddenCount: 0, unreadableCount: 1, removals: [{ id: removalId, readable: false, restoredAt: null }] })
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    expect((await store.readBreadcrumbRemovals(missionId)).unreadableCount).toBe(0)
  })

  it('still reports an unreadable summary when another removal has lost its own', async () => {
    const { store, missionId, databasePath, remove } = await open([...walk, fix('b', 0, -9.5)])
    const lost = await remove({ missionId, mode: 'points', points: [{ lon: -9.6, lat: 52, radiusMetres: 5 }] })
    const broken = await remove({ missionId, mode: 'points', points: [{ lon: -9.5, lat: 52, radiusMetres: 5 }] })
    const count = async () => (await store.readBreadcrumbRemovals(missionId)).unreadableCount
    const warnings = () => replay(databasePath, missionId, ago(1)).warnings
    raw(databasePath, db => {
      const set = (type: string, id: string, hours: number) => db.prepare(`UPDATE mission_events SET timestamp = ?
        WHERE event_type = ? AND json_extract(details_json, '$.removal_id') = ?`).run(ago(hours), type, id)
      // One summary is gone. The other is unreadable, and so are all its pieces.
      db.prepare("DELETE FROM mission_events WHERE event_type = 'breadcrumbs_removed' AND json_extract(details_json, '$.removal_id') = ?").run(lost.removalId)
      set('breadcrumbs_removed_part', lost.removalId, 4)
      set('breadcrumbs_removed', broken.removalId, 3)
      db.prepare(`UPDATE mission_events SET details_json = '{' WHERE event_type LIKE 'breadcrumbs_removed%'
        AND json_extract(details_json, '$.removal_id') = ?`).run(broken.removalId)
    })
    expect(await count()).toBe(2)
    expect(warnings()).toEqual(['breadcrumb_removal_unreadable'])
    // Clearing the first must not clear the second.
    await store.restoreBreadcrumbRemoval({ missionId, removalId: lost.removalId })
    expect(await count()).toBe(1)
    expect(warnings()).toEqual(['breadcrumb_removal_unreadable'])
  })

  it('counts one removal with an unreadable summary once, and putting it back clears the warning', async () => {
    const { store, missionId, databasePath, remove } = await open(walk)
    const { removalId } = await remove()
    raw(databasePath, db => db.prepare("UPDATE mission_events SET details_json = '{' WHERE event_type = 'breadcrumbs_removed'").run())
    expect((await store.readBreadcrumbRemovals(missionId)).unreadableCount).toBe(1)
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    expect((await store.readBreadcrumbRemovals(missionId)).unreadableCount).toBe(0)
  })

  it('reads a large removal whose pieces a restored archive stored in another order', async () => {
    const drive = Array.from({ length: 2_500 }, (_, index) => fix('a', index, -9.5 + index * 1e-5))
    const { store, missionId, databasePath, remove } = await open(drive)
    await remove()
    raw(databasePath, db => {
      const pieces = db.prepare("SELECT * FROM mission_events WHERE event_type = 'breadcrumbs_removed_part' ORDER BY rowid DESC").all()
      expect(pieces).toHaveLength(3)
      db.prepare("DELETE FROM mission_events WHERE event_type = 'breadcrumbs_removed_part'").run()
      for (const row of pieces) {
        const columns = Object.keys(row)
        db.prepare(`INSERT INTO mission_events (${columns.join()}) VALUES (${columns.map(() => '?').join()})`).run(...Object.values(row))
      }
    })
    const state = await store.readBreadcrumbRemovals(missionId)
    expect(state).toMatchObject({ hiddenCount: 2_500, unreadableCount: 0 })
    // Lines need the removed moments in time order, whatever order they were stored in.
    expect([...state.devices[0].times]).toEqual(drive.map(row => Date.parse(row.timestamp)))
  })

  it('does not let a put-back saved after the clock went back undo an earlier removal, and says so', async () => {
    const { store, missionId, databasePath, remove } = await open(walk)
    const { removalId } = await remove()
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    const removedAt = ago(4)
    stamp(databasePath, removedAt, ago(5))
    expect(replay(databasePath, missionId, removedAt)).toEqual({ tags: ['removed'], warnings: ['breadcrumb_removal_clock_put_back'] })
    // Past every clock reading, the last saved state is certain again.
    expect(replay(databasePath, missionId, ago(3))).toEqual({ tags: [], warnings: ['breadcrumb_removal_clock_put_back'] })
    expect((await store.readBreadcrumbRemovals(missionId)).hiddenCount).toBe(0)
  })
})

describe('long missions', () => {
  /** Every read of the audit log that `run` makes, with how SQLite would carry it out. */
  const plansOf = (db: Any, run: () => void) => {
    const asked = new Set<string>()
    const prepare = db.prepare.bind(db)
    db.prepare = (sql: string) => { if (/FROM mission_events/u.test(sql)) asked.add(sql); return prepare(sql) }
    try { run() } finally { db.prepare = prepare }
    return [...asked].map(sql => prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...(sql.includes('@missionId') ? [{ missionId: 'm' }] : Array.from(sql.matchAll(/\?/gu), () => 'm')))
      .filter((row: Any) => row.detail.includes('mission_events')).map((row: Any) => row.detail).join(' '))
  }
  // The identity index every store and sealed archive already has, or one exact row it led to. Never the whole log.
  const DIRECT = /^SEARCH mission_events USING (?:(?:COVERING )?INDEX sqlite_autoindex_mission_events_1 \(id>\? AND id<\?\)|INTEGER PRIMARY KEY \(rowid=\?\))$/u

  it('finds removal records by identity, with or without any other index on the audit log', async () => {
    const { store, missionId, databasePath, remove } = await open(walk)
    const { removalId } = await remove()
    raw(databasePath, db => {
      for (const other of [null, 'idx_mission_events_replay']) {
        if (other !== null) db.prepare(`DROP INDEX ${other}`).run()
        const plans = plansOf(db, () => {
          expect(readBreadcrumbRemovals(db, missionId).hiddenCount).toBe(1)
          // What two admins are shown before an undo takes the same direct route.
          expect(readRemovalUndo(db, { missionId, removalId })).toMatchObject({ positionCount: 1, summaryMatches: true })
        })
        expect(plans.length).toBeGreaterThan(1)
        for (const plan of plans) expect(plan).toMatch(DIRECT)
      }
    })
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    expect((await store.readBreadcrumbRemovals(missionId)).hiddenCount).toBe(0)
  })

  it('asks a mission with no removals one direct question, from Replay as well as the live map', async () => {
    const { missionId, databasePath } = await open(walk)
    raw(databasePath, db => {
      const plans = [...plansOf(db, () => { prepareBreadcrumbFilter(db, missionId) }),
        ...plansOf(db, () => { enableBreadcrumbRemovalDisplay(db); replayRemovalLimitations(db, { missionId, selectedTime: at(200) }) })]
      expect(plans).toHaveLength(2)
      for (const plan of plans) expect(plan).toMatch(DIRECT)
    })
  })

  it('never takes the removals of a mission whose identity starts the same way', async () => {
    const { missionId, databasePath, remove } = await open(walk)
    await remove()
    raw(databasePath, db => {
      const longer = `${missionId}:x`
      db.prepare(`INSERT INTO missions (id, name, status, start_time, paused_seconds, schema_version)
        SELECT ?, 'Other', 'finished', start_time, 0, schema_version FROM missions WHERE id = ?`).run(longer, missionId)
      db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
        SELECT replace(id, ?, ?), ?, event_type, timestamp, details_json FROM mission_events WHERE event_type LIKE 'breadcrumbs_%'`)
        .run(missionId, longer, longer)
      expect(readBreadcrumbRemovals(db, missionId).removals).toHaveLength(1)
      expect(readBreadcrumbRemovals(db, longer).removals).toHaveLength(1)
    })
  })

  it('opens a store from an earlier release without reading its audit log or changing its layout', async () => {
    const { store, databasePath } = await open(walk)
    await store.prepareClose()
    store.close()
    stores.length = 0
    const layout = () => raw(databasePath, db => db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mission_events' ORDER BY name").pluck().all())
    raw(databasePath, db => {
      // Older stores never received the Replay index either.
      db.prepare('DROP INDEX idx_mission_events_replay').run()
      db.prepare("UPDATE metadata SET value = '15' WHERE key = 'schema_version'").run()
    })
    const earlier = layout()
    const reopened = createElectronMissionStore({ userDataPath: path.dirname(databasePath) })
    stores.push(reopened)
    // Any new index would read the whole log on the app's own thread before the window opens.
    expect(layout()).toEqual(earlier)
    expect(earlier).toEqual(['sqlite_autoindex_mission_events_1'])
  })
})
