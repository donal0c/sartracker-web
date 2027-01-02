import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { readBreadcrumbRemovals } = require('../../electron/breadcrumb-removals.cjs')
const { findCoverageHistoryGap } = require('../../electron/coverage-history-completeness.cjs')
const { readMissionReplayState } = require('../../electron/mission-replay-query.cjs')
const { enableBreadcrumbRemovalDisplay } = require('../../electron/breadcrumb-removals.cjs')
const { createCoverageTileRunner } = require('../../electron/coverage-tile-runner.cjs')
const { PbfReader, VectorTile } = loadTileReader()

const START = '2026-12-01T08:00:00.000Z'
const SQUARE = [[-9.71, 51.99], [-9.69, 51.99], [-9.69, 52.01], [-9.71, 52.01], [-9.71, 51.99]]
const directories: string[] = []
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any
const stores: Any[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.prepareClose().catch(() => undefined)
    store.close()
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/** Loads the vector-tile decoder already installed with the tile encoder. */
function loadTileReader(): Any {
  const Pbf = require('pbf')
  return { PbfReader: Pbf.default ?? Pbf, VectorTile: require('@mapbox/vector-tile').VectorTile }
}

/** Opens one isolated store with an area, two people and a track that wanders outside it. */
async function createFixture(options: Any = {}) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-crumbs-'))
  directories.push(userDataPath)
  const open = (): Any => {
    const store = createElectronMissionStore({ userDataPath, ...options })
    stores.push(store)
    return store
  }
  const store = open()
  const mission = await store.createMission({ name: 'Crumbs', start_time: START })
  for (const id of ['a', 'b']) {
    await store.upsertDevice({ mission_id: mission.id, device_id: id, name: `Person ${id}`, color: '#123456', status: 'online' })
  }
  const area = await store.upsertDrawing({
    mission_id: mission.id, type: 'search_area', name: 'Area 1',
    geometry_json: JSON.stringify({ type: 'Polygon', coordinates: [SQUARE] }),
    metadata_json: null, style_json: null, display_order: 0,
  })
  await store.addPositionsBulk({ mission_id: mission.id, positions: [
    fix('a', 0, -9.70), fix('a', 1, -9.699), fix('a', 2, -9.60), fix('a', 3, -9.698), fix('a', 4, -9.697),
    fix('b', 0, -9.70), fix('b', 1, -9.50),
  ] })
  const databasePath = (await store.info()).database_path as string
  return { store, open, mission, area, databasePath, missionId: mission.id as string }
}

/** One accepted fix, a minute apart, on one line of latitude. */
function fix(device: string, minute: number, lon: number, lat = 52) {
  return {
    source_position_id: `${device}-${minute}-${lon}`, device_id: device, lat, lon,
    timestamp: new Date(Date.parse(START) + minute * 60_000).toISOString(), timestamp_source: 'fix',
  }
}

/** Selects everything outside the saved area. */
const outside = (missionId: string, areaId: string, extra = {}) =>
  ({ missionId, mode: 'outside_areas', areaIds: [areaId], ...extra })

/** Reads every raw position row, to prove the source is never altered. */
function rawPositions(databasePath: string) {
  const db = new Database(databasePath, { readonly: true })
  try { return db.prepare('SELECT * FROM positions ORDER BY id').all() } finally { db.close() }
}

const dots = (store: Any, missionId: string, history?: unknown) => store.listExactBreadcrumbDotPage({
  missionId, activeDeviceIds: [], limit: 2, direction: 'latest', history: history ?? {} })

describe('reversible breadcrumb removal', () => {
  it('previews without changing anything, then hides exactly the previewed fixes and puts them back', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const before = rawPositions(databasePath)
    const preview = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    expect(preview.positionCount).toBe(2)
    expect(preview.devices).toEqual([
      expect.objectContaining({ deviceId: 'a', count: 1, includesNewest: false }),
      expect.objectContaining({ deviceId: 'b', count: 1, includesNewest: true }),
    ])
    expect([...preview.xy]).toEqual([-9.6, 52, -9.5, 52])
    expect((await dots(store, missionId)).totalPositionCount).toBe(7)
    expect((await store.readBreadcrumbRemovals(missionId)).removals).toEqual([])

    const removed = await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: '  Drove home ' })
    expect(removed.positionCount).toBe(2)
    expect((await dots(store, missionId)).totalPositionCount).toBe(5)
    const state = await store.readBreadcrumbRemovals(missionId)
    expect(state).toMatchObject({ hiddenCount: 2, unreadableCount: 0, removals: [
      { id: removed.removalId, reason: 'Drove home', positionCount: 2, restoredAt: null },
    ] })
    expect(state.devices.map((row: Any) => [row.deviceId, [...row.times], [...row.xy]])).toEqual([
      ['a', [Date.parse(START) + 120_000], [-9.6, 52]], ['b', [Date.parse(START) + 60_000], [-9.5, 52]],
    ])
    expect((await store.latestPositions(missionId)).find((row: Any) => row.device_id === 'b').lon).toBe(-9.5)

    await store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })
    expect((await dots(store, missionId)).totalPositionCount).toBe(7)
    const restored = await store.readBreadcrumbRemovals(missionId)
    expect(restored.hiddenCount).toBe(0)
    expect(restored.removals[0].restoredAt).toEqual(expect.any(String))
    await expect(store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })).rejects.toThrow(/already/u)
    expect(rawPositions(databasePath)).toEqual(before)
  })

  it('selects inside an area, a drawn shape or single dots, with edges inside and people and times narrowed', async () => {
    const { store, missionId, area } = await createFixture()
    await store.addPositionsBulk({ mission_id: missionId, positions: [fix('b', 5, -9.69), fix('b', 6, -9.6)] })
    const count = async (input: object) => (await store.previewBreadcrumbRemoval({ missionId, ...input })).positionCount
    expect(await count({ mode: 'outside_areas', areaIds: [area.id] })).toBe(3)
    expect(await count({ mode: 'inside_areas', areaIds: [area.id] })).toBe(6)
    expect(await count({ mode: 'inside_areas', areaIds: [area.id], deviceIds: ['b'] })).toBe(2)
    expect(await count({ mode: 'outside_areas', areaIds: [area.id],
      from: fix('a', 2, 0).timestamp, to: fix('a', 5, 0).timestamp })).toBe(1)
    expect(await count({ mode: 'inside_shape', shape: [[-9.61, 51.9], [-9.59, 51.9], [-9.6, 52.1]] })).toBe(2)
    // Every fix on the exact spot of the nearest dot goes, or the dot would appear not to have moved.
    expect(await count({ mode: 'points', points: [{ lon: -9.6001, lat: 52, radiusMetres: 20 }] })).toBe(2)
    expect(await count({ mode: 'points', points: [{ lon: -9.61, lat: 52, radiusMetres: 20 }] })).toBe(0)
  })

  it('treats a hole in an area as outside and several areas as one', async () => {
    const { store, missionId } = await createFixture()
    const hole = [[-9.7005, 51.9995], [-9.6995, 51.9995], [-9.6995, 52.0005], [-9.7005, 52.0005], [-9.7005, 51.9995]]
    const drawing = (name: string, coordinates: unknown) => store.upsertDrawing({
      mission_id: missionId, type: 'search_area', name, geometry_json: JSON.stringify({ type: 'Polygon', coordinates }),
      metadata_json: null, style_json: null, display_order: 1,
    })
    const holed = await drawing('Holed', [SQUARE, hole])
    const far = await drawing('Far', [[[-9.61, 51.99], [-9.59, 51.99], [-9.59, 52.01], [-9.61, 52.01], [-9.61, 51.99]]])
    const preview = await store.previewBreadcrumbRemoval({ missionId, mode: 'outside_areas', areaIds: [holed.id, far.id] })
    // The two fixes in the hole, and the one beyond both areas.
    expect(preview.positionCount).toBe(3)
  })

  it('never includes fixes that arrive after the preview', async () => {
    const { store, missionId, area } = await createFixture()
    const preview = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await store.addPositionsBulk({ mission_id: missionId, positions: [fix('a', 5, -9.6)] })
    await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'Left the area' })
    await store.addPositionsBulk({ mission_id: missionId, positions: [fix('a', 6, -9.6)] })
    expect((await dots(store, missionId)).totalPositionCount).toBe(7)
  })

  it('refuses a stale, reused, cross-mission or reasonless confirmation without writing', async () => {
    const { store, missionId, area } = await createFixture()
    const first = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: first.token, reason: '  ' })).rejects.toThrow(/reason/u)
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: first.token, reason: 'é'.repeat(2_001) })).rejects.toThrow(/reason/iu)
    await expect(store.confirmBreadcrumbRemoval({ missionId: 'other', token: first.token, reason: 'x' })).rejects.toThrow(/preview/iu)
    const second = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: first.token, reason: 'x' })).rejects.toThrow(/preview/iu)
    await store.confirmBreadcrumbRemoval({ missionId, token: second.token, reason: 'é'.repeat(2_000) })
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: second.token, reason: 'x' })).rejects.toThrow(/preview/iu)
    const again = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    expect(again).toMatchObject({ positionCount: 0, alreadyRemovedCount: 2 })
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: again.token, reason: 'x' })).rejects.toThrow(/no breadcrumbs/iu)
    expect((await store.readBreadcrumbRemovals(missionId)).removals).toHaveLength(1)
  })

  it('refuses a confirmation when another removal changed after the preview', async () => {
    const { store, missionId, area } = await createFixture()
    const removed = await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
    const preview = await store.previewBreadcrumbRemoval({ missionId, mode: 'inside_areas', areaIds: [area.id] })
    await store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'x' })).rejects.toThrow(/preview/iu)
  })

  it('leaves no part of a removal behind when storage fails partway, and the next attempt works', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const db = new Database(databasePath)
    db.exec(`CREATE TRIGGER fail_second_part BEFORE INSERT ON mission_events
      WHEN NEW.event_type = 'breadcrumbs_removed_part' AND json_extract(NEW.details_json, '$.part') = 1
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
    const preview = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'x' })).rejects.toThrow('disk full')
    expect(db.prepare(`SELECT COUNT(*) AS n FROM mission_events WHERE event_type LIKE 'breadcrumbs%'`).get().n).toBe(0)
    expect((await dots(store, missionId)).totalPositionCount).toBe(7)
    db.exec('DROP TRIGGER fail_second_part')
    db.close()
    await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'x' })
    expect((await dots(store, missionId)).totalPositionCount).toBe(5)
  })

  it('survives a restart, and drops an unconfirmed preview', async () => {
    const { store, open, missionId, area } = await createFixture()
    await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id, { deviceIds: ['a'] }))).token })
    const pending = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await store.prepareClose()
    store.close()
    stores.splice(0)
    const reopened = open()
    expect((await dots(reopened, missionId)).totalPositionCount).toBe(6)
    await expect(reopened.confirmBreadcrumbRemoval({ missionId, token: pending.token, reason: 'x' })).rejects.toThrow(/preview/iu)
  })

  it('refuses finished missions through the existing correction gate', async () => {
    const { store, missionId, area } = await createFixture()
    const removed = await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
    const preview = await store.previewBreadcrumbRemoval({ missionId, mode: 'inside_areas', areaIds: [area.id] })
    await store.finishMission(missionId)
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'x' })).rejects.toThrow(/finished mission/u)
    // A preview writes nothing, so it needs no approval.
    await expect(store.previewBreadcrumbRemoval(outside(missionId, area.id))).resolves.toMatchObject({ missionId })
    await expect(store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })).rejects.toThrow(/finished mission/u)
  })

  it('shows the breadcrumbs and warns when a removal record cannot be read', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
    const db = new Database(databasePath)
    db.prepare(`UPDATE mission_events SET details_json = '{' WHERE rowid =
      (SELECT MAX(rowid) FROM mission_events WHERE event_type = 'breadcrumbs_removed_part')`).run()
    db.close()
    expect((await dots(store, missionId)).totalPositionCount).toBe(7)
    expect(await store.readBreadcrumbRemovals(missionId)).toMatchObject({ hiddenCount: 0, unreadableCount: 1 })
  })

  it('splits large removals into bounded audit parts kept out of the audit list', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const many = Array.from({ length: 2_500 }, (_, index) => fix('a', 10 + index, -9.4))
    for (let index = 0; index < many.length; index += 500) {
      await store.addPositionsBulk({ mission_id: missionId, positions: many.slice(index, index + 500) })
    }
    const removed = await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
    expect(removed.positionCount).toBe(2_502)
    const db = new Database(databasePath, { readonly: true })
    const parts = db.prepare(`SELECT length(CAST(details_json AS BLOB)) AS bytes FROM mission_events
      WHERE event_type = 'breadcrumbs_removed_part'`).all()
    const hidden = readBreadcrumbRemovals(db, missionId)
    db.close()
    expect(parts.length).toBeGreaterThan(3)
    expect(Math.max(...parts.map((row: Any) => row.bytes))).toBeLessThanOrEqual(64 * 1024)
    expect(hidden.hiddenCount).toBe(2_502)
    for (const includeTelemetry of [false, true]) {
      const types = (await store.listAuditEvents(missionId, { includeTelemetry })).map((event: Any) => event.event_type)
      expect(types).toContain('breadcrumbs_removed')
      expect(types).not.toContain('breadcrumbs_removed_part')
    }
  })
})

describe('readers never join or count across a removed breadcrumb', () => {
  it('rebuilds both sides of cached dot history when a removal and a restore cancel out in number', async () => {
    const { store, missionId } = await createFixture()
    await store.addPositionsBulk({ mission_id: missionId, positions: [7, 8, 9].map(minute => fix('a', minute, -9.70 + minute / 1e4)) })
    const pick = async (lon: number) => (await store.previewBreadcrumbRemoval({ missionId, mode: 'points',
      deviceIds: ['a'], points: [{ lon, lat: 52, radiusMetres: 5 }] })).token
    const first = await store.confirmBreadcrumbRemoval({ missionId, token: await pick(-9.699), reason: 'x' })
    const page = await dots(store, missionId)
    await store.restoreBreadcrumbRemoval({ missionId, removalId: first.removalId })
    await store.confirmBreadcrumbRemoval({ missionId, token: await pick(-9.698), reason: 'x' })
    const next = await dots(store, missionId, { before: page.fromTimestamp, count: page.history.beforeCount,
      removalRevision: page.history.removalRevision })
    expect(next.totalPositionCount).toBe(page.totalPositionCount)
    const lons = next.history.blocks.filter((block: Any) => block.device === 'a')
      .flatMap((block: Any) => [...block.xy].filter((_, index) => index % 2 === 0))
    expect(next.history.reused).toBe(0)
    expect(lons).toContain(-9.699)
    expect(lons).not.toContain(-9.698)
  })

  it('announces each saved removal and restore, so open maps redraw, and nothing on refusal', async () => {
    const heard: string[] = []
    const { store, missionId, area } = await createFixture({ onCoverageChanged: (id: string) => { heard.push(id) } })
    heard.length = 0
    const preview = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    await expect(store.confirmBreadcrumbRemoval({ missionId, token: 'other', reason: 'x' })).rejects.toThrow()
    expect(heard).toEqual([])
    const { removalId } = await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'Drive' })
    expect(heard).toEqual([missionId])
    await store.restoreBreadcrumbRemoval({ missionId, removalId })
    expect(heard).toEqual([missionId, missionId])
  })

  it('updates the coverage ledger, counts and the built line, and breaks the line at the gap', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const chunk = async (id: string) => (await store.readCoverageManifest(missionId)).chunks
      .find((row: Any) => row.key.device_id === id && row.key.period_kind === 'unassigned')
    const cache = await mkdtemp(path.join(tmpdir(), 'sar-crumb-tiles-'))
    directories.push(cache)
    const runner = createCoverageTileRunner({ databasePath, cacheDirectory: cache })
    const lines = async () => {
      const entry = await chunk('a')
      const stage = await runner.syncCatalog({ missionId, chunks: [{ key: entry.key, contentRev: entry.contentRev }] }, {})
      await runner.commitCatalog({ stageId: stage.stageId }, {})
      const period = stage.periods[0]
      const scale = 2 ** 12
      const x = Math.floor((-9.7 + 180) / 360 * scale)
      const radians = 52 * Math.PI / 180
      const y = Math.floor((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * scale)
      const tile = await runner.readTile({ missionId, periodKey: period.periodKey, revisionDigest: period.revisionDigest, z: 12, x, y }, {})
      await runner.finalizeCatalog({ stageId: stage.stageId }, {})
      const layer = Object.values(new VectorTile(new PbfReader(tile)).layers)[0] as Any
      const spans = []
      for (let index = 0; index < layer.length; index += 1) {
        const feature = layer.feature(index)
        if (feature.type === 2) spans.push(feature.properties)
      }
      return { build: stage.builds[0], spans: spans.length }
    }
    try {
      expect(await lines()).toMatchObject({ build: { fixCount: 5 }, spans: 1 })
      const before = await chunk('a')
      const removed = await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
        token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
      const after = await chunk('a')
      expect(after.exactCount).toBe(4)
      expect(after.contentRev).toBeGreaterThan(before.contentRev)
      // Two runs of two fixes: the removed fix leaves a gap, never a straight join.
      expect(await lines()).toMatchObject({ build: { fixCount: 4 }, spans: 2 })
      const summary = await store.readOutingFixSummary({ missionId })
      expect(summary.total_accepted_fix_count).toBe(5)
      await store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })
      expect(await lines()).toMatchObject({ build: { fixCount: 5 }, spans: 1 })
      expect((await chunk('b')).exactCount).toBe(2)
    } finally { await runner.close() }
  })

  it('does not let a removal make incomplete server history look complete', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const db = new Database(databasePath)
    const until = new Date(Date.parse(START) + 30_000).toISOString()
    for (const device of ['a', 'b']) {
      db.prepare(`INSERT INTO tracking_history_checkpoints
        (mission_id, device_id, history_from, reconciled_until, requested_from, requested_until, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(missionId, device, START, device === 'a' ? fix('a', 9, 0).timestamp : until, START, until, START)
    }
    await store.readCoverageManifest(missionId)
    expect(findCoverageHistoryGap(db, missionId, ['a', 'b'])).toBe('incomplete')
    await store.confirmBreadcrumbRemoval({ missionId, reason: 'x',
      token: (await store.previewBreadcrumbRemoval(outside(missionId, area.id))).token })
    await store.readCoverageManifest(missionId)
    expect(findCoverageHistoryGap(db, missionId, ['a', 'b'])).toBe('incomplete')
    db.close()
  })
})

describe('Replay stays faithful to the selected time', () => {
  it('tags what had been removed by then and what was removed later, without changing the sealed evidence', async () => {
    const { store, missionId, area, databasePath } = await createFixture()
    const preview = await store.previewBreadcrumbRemoval(outside(missionId, area.id))
    const beforeRemoval = new Date().toISOString()
    await new Promise(resolve => setTimeout(resolve, 5))
    const removed = await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'x' })
    const removedAt = (await store.readBreadcrumbRemovals(missionId)).removals[0].removedAt
    await new Promise(resolve => setTimeout(resolve, 5))
    const read = (selectedTime: string, display: boolean) => {
      const db = new Database(databasePath, { readonly: true })
      if (display) enableBreadcrumbRemovalDisplay(db)
      try {
        return readMissionReplayState(db, { missionId, selectedTime, trackLimit: 100, objectLimit: 100 })
      } finally { db.close() }
    }
    const tags = (state: Any) => state.tracks.filter((row: Any) => row.map_removal).map((row: Any) => [row.lon, row.map_removal])
    expect(tags(read(beforeRemoval, true))).toEqual([[-9.5, 'later'], [-9.6, 'later']])
    expect(tags(read(removedAt, true))).toEqual([[-9.5, 'removed'], [-9.6, 'removed']])
    expect(read(removedAt, true).totalTrackCount).toBe(7)
    expect(JSON.stringify(read(removedAt, false))).not.toContain('map_removal')
    await store.restoreBreadcrumbRemoval({ missionId, removalId: removed.removalId })
    expect(tags(read(removedAt, true))).toEqual([[-9.5, 'removed'], [-9.6, 'removed']])
    expect(tags(read(beforeRemoval, true))).toEqual([])
    expect(tags(read(new Date().toISOString(), true))).toEqual([])
    const viaWorker = await store.readMissionReplay({ missionId, selectedTime: removedAt, trackLimit: 100, objectLimit: 100 }, 'r1')
    expect(tags(viaWorker)).toHaveLength(2)
  })
})
