import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { createTrailPath } from '../../shared/trail-path.mjs'
import { buildDeviceWorkspaceRows } from '../../src/features/tracking/device-workspace-model'
import { createDeviceFeatureCollection, createMapTrailFeatures } from '../../src/features/tracking/tracking-geojson'
import { normalizeTraccarDevice, normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import { buildPeopleRows, countPeopleNeedingAttention } from '../../src/features/workspace/people-model'
import { thinDeviceTrailToBudget } from '../../src/features/tracking/breadcrumb-accumulator'
import { createCachedTrackingSnapshot, limitTrackingCacheBreadcrumbs, parseTrackingCachePayload, serializeTrackingCachePayload } from '../../src/features/tracking/tracking-cache-payload'
import { applyTrackingSnapshot, useTrackingStore } from '../../src/features/tracking/tracking-store'
import { gpsJumpDevices } from '../../src/features/tracking/gps-jump'
import { selectNewestKnownFixes } from '../../src/features/tracking/newest-known-fix'

const start = Date.parse('2026-12-29T12:00:00Z')
const devices = [normalizeTraccarDevice({ id: 1, name: 'Alpha', status: 'online' })]
/** Synthetic WGS84 fixes, roughly 111 metres per 0.001° latitude here. */
function fix(id: number, ms: number, latitude = 52, accuracy = 8) {
  return normalizeTraccarPosition({ id, deviceId: 1, latitude, longitude: -9.7,
    fixTime: new Date(start + ms).toISOString(), accuracy }, 'live')
}
const first = fix(1, 0)
const far = fix(2, 1000, 52.01)

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { listBreadcrumbPositions } = require('../../electron/breadcrumb-query.cjs') as {
  listBreadcrumbPositions(database: unknown, mission: string, limit: number): {
    positions: (typeof first & { source_position_id: string })[]
  }
}

describe('Gross GPS jumps [DON-524]', () => {
  it('still warns without accuracy and reuses the result on a status-only change', () => {
    const breadcrumbs = [first, far].map(f => ({ ...f, accuracy: null }))
    const snapshot = { devices, positions: [breadcrumbs[1]!], breadcrumbs }
    const jumps = gpsJumpDevices(snapshot)
    expect(jumps.has('1')).toBe(true)
    expect(gpsJumpDevices(snapshot)).toBe(jumps)
    expect(createTrailPath(breadcrumbs)).toHaveLength(2)
  })

  it.each([8, 800])('agrees on %i m accuracy live and after full or thinned SQLite reload', accuracy => {
    const history = [fix(1, 0), fix(2, 60000, 52.001, accuracy), fix(3, 61000, 52.011, accuracy)]
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE positions(mission_id, device_id, source_position_id, timestamp, lat, lon, timestamp_source, accuracy)')
      const insert = db.prepare("INSERT INTO positions VALUES ('m', '1', ?, ?, ?, ?, 'fix', ?)")
      for (const p of history) insert.run(p.id, p.timestamp, p.lat, p.lon, p.accuracy)
      const reload = (limit: number) => listBreadcrumbPositions(db, 'm', limit).positions
        .map(row => ({ ...history[Number(row.source_position_id) - 1]!, ...row }))
      const reduced = reload(2)
      expect(reduced).toHaveLength(2)
      expect(reduced.at(-1)?.trail_jump_before).toBe(accuracy === 8 ? 'endpoint' : undefined)
      for (const breadcrumbs of [history, thinDeviceTrailToBudget(history, 2).positions, reload(3), reduced]) {
        expect(createTrailPath(breadcrumbs)).toHaveLength(accuracy === 8 ? 2 : 1)
        const rows = buildDeviceWorkspaceRows({ devices, positions: [history[2]!], breadcrumbs }, [])
        expect(Boolean(rows[0]?.gpsJump)).toBe(accuracy === 8)
      }
    } finally { db.close() }
  })
  it('remembers a live-only conflict across repeat polls, without carrying it into another mission', () => {
    const show = (position: typeof first, mission = 'm') => {
      applyTrackingSnapshot({ devices, positions: [position], breadcrumbs: [] }, mission)
      return useTrackingStore.getState().snapshot.gpsJumpDeviceIds
    }
    expect(show(first)).toBeUndefined()
    expect(show(far)).toEqual(['1'])
    expect(show({ ...far })).toEqual(['1'])
    expect(show(first, 'other')).toBeUndefined()
    applyTrackingSnapshot({ devices: [], positions: [], breadcrumbs: [] }, null)
  })

  it('preserves breaks when thinning 5,010 rapid spikes into the 5,000-position restart cache', async () => {
    const history = Array.from({ length: 5010 }, (_, i) => fix(i + 1, i * 1000, 52 + i % 2 * 0.01))
    const { breadcrumbs } = await limitTrackingCacheBreadcrumbs(history, { yieldControl: async () => {} })
    expect(breadcrumbs).toHaveLength(5000)
    expect(breadcrumbs.some(f => f.trail_jump_before)).toBe(true)
    const disk = serializeTrackingCachePayload({ cached_at: far.timestamp, devices, positions: [], breadcrumbs })
    const cached = createCachedTrackingSnapshot(parseTrackingCachePayload(disk))
    expect(createTrailPath(cached.breadcrumbs).every(p => p.coordinates.length === 1)).toBe(true)
  })

  it('never infers travel speed from contact clocks', () => {
    const contact = { ...far, fix_time_unverified: true, timestamp_source: 'server' as const }
    const rows = buildDeviceWorkspaceRows({ devices, positions: [contact], breadcrumbs: [first] }, [])
    expect(rows[0]?.gpsJump).toBeUndefined()
  })

  it.each(['server', 'device'] as const)('keeps %s clock provenance when thinning a trail', timestamp_source => {
    const contact = { ...fix(2, 60000, 52.001), timestamp_source, fix_time_unverified: true }
    const last = fix(3, 61000, 52.011)
    const breadcrumbs = thinDeviceTrailToBudget([first, contact, last], 2).positions
    expect(breadcrumbs[1]?.trail_jump_before).toBeUndefined()
    expect(createTrailPath(breadcrumbs)).toHaveLength(1)
    expect(gpsJumpDevices({ devices, positions: [last], breadcrumbs }).size).toBe(0)
  })

  it('keeps history without a current report separate from a restored current marker', () => {
    const history = { devices, positions: [], breadcrumbs: [first, far] }
    expect(selectNewestKnownFixes(history.positions, history.breadcrumbs)).toEqual([])
    expect(gpsJumpDevices(history, { ...history, positions: [far], gpsJumpDeviceIds: ['1'] }).size).toBe(0)
    expect(createTrailPath(history.breadcrumbs)).toHaveLength(2)
    expect(createDeviceFeatureCollection(history).features).toHaveLength(0)
    const rows = buildPeopleRows(buildDeviceWorkspaceRows(history, []), start + 1000)
    expect(rows[0]).toMatchObject({ canZoom: false, statusText: 'No position yet', tone: 'attention' })
    const restored = createCachedTrackingSnapshot(parseTrackingCachePayload(serializeTrackingCachePayload({
      ...history, positions: [far], cached_at: far.timestamp,
    })))
    expect(gpsJumpDevices(restored).has('1')).toBe(true)
    expect(selectNewestKnownFixes(restored.positions, restored.breadcrumbs).map(p => p.id)).toEqual([far.id])
    expect(createDeviceFeatureCollection(restored).features[0]?.properties?.name).toContain('GPS jump')
    expect(buildDeviceWorkspaceRows(restored, [])[0]?.gpsJump).toBe(true)
  })

  it.each([0, 500, 1000])('breaks a 1.11 km crossing after %i ms and warns on the selected fix', ms => {
    const last = fix(2, ms, 52.01)
    const snapshot = { devices, positions: [last], breadcrumbs: [first, last] }
    const trail = createMapTrailFeatures(snapshot, 1800000, { deviceColors: {} })
    expect(trail.map(f => f.geometry.coordinates)).toEqual([[-9.7, 52], [-9.7, 52.01]])
    expect(createDeviceFeatureCollection(snapshot).features[0]?.properties).toMatchObject({
      attention: true, sourcePositionId: '2', name: expect.stringContaining('GPS jump'),
    })
    const people = buildPeopleRows(buildDeviceWorkspaceRows(snapshot, []), start + ms)
    expect(countPeopleNeedingAttention(people)).toBe(1)
    expect(people[0]).toMatchObject({ cardWarning: true, latitude: 52.01,
      cardStatus: expect.stringContaining('GPS jump'), statusText: expect.stringContaining('GPS jump') })
  })

  it('covers a current fix ahead of history, a history winner and conflicting ties in either order', () => {
    for (const [current, history] of [[far, [first]], [first, [far]], [far, [far, fix(3, 1000), far]]] as const) {
      const rows = buildDeviceWorkspaceRows({ devices, positions: [current], breadcrumbs: history }, [])
      expect(buildPeopleRows(rows, start + 1000)[0]?.cardStatus).toContain('GPS jump')
    }
  })

  it('keeps both breaks after an immediate return, clearing attention on a later consistent fix', () => {
    const back = fix(3, 2000)
    const next = fix(4, 3000, 52.00001)
    const breadcrumbs = [first, far, back, next]
    expect(createTrailPath(breadcrumbs).map(p => p.coordinates.length)).toEqual([1, 1, 2])
    expect(buildPeopleRows(buildDeviceWorkspaceRows({ devices, positions: [next], breadcrumbs }, []), start + 3000)[0]?.tone).toBe('ok')
    const thinned = thinDeviceTrailToBudget(breadcrumbs, 2)
    expect(thinned.positions.map(f => f.id)).toEqual(['1', '4'])
    expect(createTrailPath(thinned.positions).map(p => p.coordinates.length)).toEqual([1, 1])
    const rows = buildDeviceWorkspaceRows({ devices, positions: [next], breadcrumbs: thinned.positions }, [])
    expect(rows[0]?.gpsJump).toBeUndefined()
    const terminal = thinDeviceTrailToBudget([first, fix(5, 60000), fix(6, 61000, 52.01)], 2).positions
    expect(buildDeviceWorkspaceRows({ devices, positions: [terminal[1]!], breadcrumbs: terminal }, [])[0]?.gpsJump).toBe(true)
    expect(breadcrumbs.some(f => f.trail_jump_before)).toBe(false)
  })

  it.each([fix(2, 1000, 52.00001), fix(2, 5000, 52.01), fix(2, 1000, 52.01, 800),
    fix(2, 0, 52.00005), fix(2, 100, 52.001)])('allows walking, aircraft, overlapping error and scatter', last => {
    const breadcrumbs = [first, last]
    expect(createTrailPath(breadcrumbs)).toHaveLength(1)
    const people = buildPeopleRows(buildDeviceWorkspaceRows({ devices, positions: [last], breadcrumbs }, []), start + 5000)
    expect(countPeopleNeedingAttention(people)).toBe(0)
  })
})
