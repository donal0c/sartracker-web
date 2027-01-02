import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import type { GeoJSONSourceDiff } from 'maplibre-gl'
import { afterEach, describe, expect, it } from 'vitest'

import { createTrailBoundaries } from '../../shared/trail-path.mjs'
import { createRemovedTrails, cutRemovedTrails } from '../../src/features/breadcrumb-removals/removed-trails'
import { createBreadcrumbAccumulator } from '../../src/features/tracking/breadcrumb-accumulator'
import { gpsJumpDevices } from '../../src/features/tracking/gps-jump'
import { selectNewestKnownFixes } from '../../src/features/tracking/newest-known-fix'
import { syncTrackingOverlay } from '../../src/features/tracking/sync-tracking-overlay'
import { createBreadcrumbFeatureCollection, createTrackingFeatureCollection } from '../../src/features/tracking/tracking-geojson'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import { createFakeSourceEvents } from '../support/fake-source-events'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { startBreadcrumbQuerySession } = require('../../electron/breadcrumb-query-session.cjs')

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any
type Spot = readonly [lon: number, lat: number]

const START = Date.parse('2026-12-01T08:00:00.000Z')
const GAP_MS = 30 * 60_000
const LIMIT = 5_000
const at = (second: number) => new Date(START + second * 1_000).toISOString()
const directories: string[] = []
const stores: Any[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.prepareClose().catch(() => undefined)
    store.close()
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/** One accepted synthetic fix. */
function fix(second: number, lon: number, lat = 52, id = `${second}:${lon}:${lat}`) {
  return { source_position_id: id, device_id: 'a', lat, lon, timestamp: at(second), timestamp_source: 'fix' }
}

async function open(positions: readonly object[]) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-crumb-restart-'))
  directories.push(userDataPath)
  let store = createElectronMissionStore({ userDataPath })
  stores.push(store)
  const { id: missionId } = await store.createMission({ name: 'Synthetic', start_time: at(0) })
  await store.upsertDevice({ mission_id: missionId, device_id: 'a', name: 'a', color: '#123456', status: 'online' })
  for (let from = 0; from < positions.length; from += 1_000) {
    await store.addPositionsBulk({ mission_id: missionId, positions: positions.slice(from, from + 1_000) })
  }
  const databasePath = (await store.info()).database_path as string
  return {
    missionId, databasePath,
    store: () => store,
    /** Takes exact dots off the map, as a click on each would. */
    remove: async (...spots: Spot[]) => (await store.confirmBreadcrumbRemoval({ missionId, reason: 'Synthetic', token: (await store.previewBreadcrumbRemoval({
      missionId, mode: 'points', points: spots.map(([lon, lat]) => ({ lon, lat, radiusMetres: 1 })),
    })).token })).removalId as string,
    /** Closes the app and opens it again with no server, as after a crash on the hill. */
    restart: async () => {
      await store.prepareClose()
      store.close()
      store = createElectronMissionStore({ userDataPath })
      stores.splice(0, stores.length, store)
      return readTrail(databasePath, missionId)
    },
  }
}

/** What the live map holds after the app's own restart reader has loaded the trail. */
async function readTrail(databasePath: string, missionId: string) {
  const session = await startBreadcrumbQuerySession({ databasePath, missionId, perDeviceLimit: LIMIT })
  let text = ''
  for (let sequence = 0, done = false; !done; sequence += 1) {
    const frame = await session.read(sequence)
    text += frame.payload
    done = frame.done
  }
  await session.finish()
  const records = text.trim().split('\n').map(line => JSON.parse(line))
  const rows = (kind: string) => records.filter(record => record.kind === kind).map(record => record.value)
  const loaded = rows('position').map(toLive)
  const accumulator = createBreadcrumbAccumulator()
  const { positions, metadata } = accumulator.reset(loaded,
    Object.fromEntries(rows('deviceTotal').map(row => [row.device_id, row.total])),
    Object.fromEntries(rows('deviceSelection').map(row => [row.device_id, row])))
  return { loaded, accumulator, breadcrumbs: positions, metadata }
}

/** One stored row, as the tracking runtime hands it to the live trail. */
function toLive(row: Any): NormalizedTrackingPosition {
  return {
    id: row.source_position_id ?? '', device_id: row.device_id, lat: row.lat, lon: row.lon, altitude: null, speed: null, battery: null,
    accuracy: row.accuracy ?? null, source: 'traccar', timestamp: row.timestamp, timestamp_source: 'fix', fix_time_unverified: false,
    ...(row.trail_jump_before ? { trail_jump_before: row.trail_jump_before } : {}),
    data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }
}

/** Every live line as the places it joins, from one reading of the removal list. */
function lines(breadcrumbs: readonly NormalizedTrackingPosition[], state: Any): Spot[][] {
  return draw(breadcrumbs, createRemovedTrails(state))
}

function draw(breadcrumbs: readonly NormalizedTrackingPosition[], removedTrails: ReturnType<typeof createRemovedTrails>): Spot[][] {
  const snapshot = {
    devices: [], positions: [], breadcrumbs, removedTrails,
    trailBoundaries: cutRemovedTrails(createTrailBoundaries([], [], [], [], []), removedTrails),
  } as unknown as TrackingSnapshot
  return createBreadcrumbFeatureCollection(snapshot, GAP_MS).features
    .map(({ geometry }) => (geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates) as Spot[])
}

describe('undo after a restart', () => {
  const bend: Spot[] = [[-9.7, 52], [-9.698, 52.004], [-9.694, 52.004], [-9.69, 52]]
  const walk = bend.map(([lon, lat], index) => fix(index * 300, lon, lat))

  it('draws the recorded bend again, never a straight line in its place', async () => {
    const mission = await open(walk)
    const removalId = await mission.remove(bend[1]!, bend[2]!)
    const { breadcrumbs } = await mission.restart()
    expect(lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))).toEqual([[bend[0]], [bend[3]]])
    await mission.store().restoreBreadcrumbRemoval({ missionId: mission.missionId, removalId })
    // No server and no new fixes: the app has only what the restart loaded.
    expect(lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))).toEqual([bend])
  })

  it('brings back only what was put back when another removal still stands', async () => {
    const mission = await open(walk)
    const first = await mission.remove(bend[1]!)
    await mission.remove(bend[2]!)
    const { breadcrumbs } = await mission.restart()
    await mission.store().restoreBreadcrumbRemoval({ missionId: mission.missionId, removalId: first })
    expect(lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))).toEqual([[bend[0], bend[1]], [bend[3]]])
  })
})

describe('the current position after a removal and a restart', () => {
  /** Where the marker goes and whether it warns, given what the restart loaded. */
  const safety = (breadcrumbs: readonly NormalizedTrackingPosition[], current: NormalizedTrackingPosition) => {
    const snapshot = { devices: [], positions: [current], breadcrumbs } as unknown as TrackingSnapshot
    return { markers: selectNewestKnownFixes([current], breadcrumbs).map(row => [row.lon, row.lat, row.timestamp]), jumps: [...gpsJumpDevices(snapshot)] }
  }

  it('keeps the GPS jump warning when the breadcrumbs that prove it are removed', async () => {
    const mission = await open([fix(0, -9.7), fix(60, -9.701), fix(120, -6.2)])
    const { breadcrumbs: before } = await readTrail(mission.databasePath, mission.missionId)
    const current = toLive(fix(120, -6.2))
    expect(safety(before, current).jumps).toEqual(['a'])
    await mission.remove([-9.7, 52], [-9.701, 52])
    const { breadcrumbs } = await mission.restart()
    expect(safety(breadcrumbs, current)).toEqual(safety(before, current))
  })

  it.each([0, 1, 2])('keeps the marker where it was when removing tied newest fix %i', async removed => {
    const tied = [-9.69, -9.695, -9.7]
    const mission = await open([fix(0, -9.71), ...tied.map(lon => fix(60, lon))])
    const current = toLive(fix(0, -9.71))
    const { breadcrumbs: before } = await readTrail(mission.databasePath, mission.missionId)
    await mission.remove([tied[removed]!, 52])
    const { breadcrumbs } = await mission.restart()
    expect(safety(breadcrumbs, current)).toEqual(safety(before, current))
  })
})

describe('a long trail with removals after a restart', () => {
  // A parked tracker: thinning would keep little of it, so anything kept beside a removal was kept on purpose.
  const parked = (count: number, lon = -9.7) => Array.from({ length: count }, (_, index) => fix(index * 10, lon + (index % 2) * 1e-6, 52, `p${index}`))

  it('stays inside the drawing limit and keeps both ends beside every removal', async () => {
    const positions: Any[] = parked(20_000)
    const strays = [1_003, 2_500, 2_502, 19_999]
    for (const index of strays) positions[index] = fix(index * 10, -9.5 + index * 1e-5)
    // Some clocks were saved with an offset or fewer digits, so text order is not time order.
    for (const index of [1_002, 1_004]) positions[index].lon = -9.7 + index * 1e-6
    const mission = await open(positions)
    const raw = new Database(mission.databasePath)
    for (const index of [1_002, 1_004, 2_500]) {
      raw.prepare('UPDATE positions SET timestamp = ? WHERE timestamp = ?')
        .run(`${new Date(START + index * 10_000 + 3_600_000).toISOString().slice(0, 19)}+01:00`, at(index * 10))
    }
    raw.close()
    await mission.remove(...strays.map(index => [positions[index].lon, 52] as Spot))
    const { loaded, breadcrumbs, metadata } = await mission.restart()
    expect(loaded.length).toBeLessThanOrEqual(LIMIT)
    expect(metadata.deviceBudgets[0]!.retained).toBeLessThanOrEqual(LIMIT)
    const drawn = lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(drawn.flat().length).toBeLessThanOrEqual(LIMIT)
    expect(drawn.flat().some(([lon]) => lon > -9.6)).toBe(false)
    // Each stretch runs right up to the removed breadcrumb on both sides, and no further.
    expect(drawn).toHaveLength(4)
    const ends = drawn.map(line => [line[0], line.at(-1)])
    const spot = (index: number) => [positions[index].lon, 52]
    expect(ends).toEqual([[spot(0), spot(1_002)], [spot(1_004), spot(2_499)], [spot(2_501), spot(2_501)], [spot(2_503), spot(19_998)]])
  }, 30_000)

  it.each([0, 1, 2])('keeps every fix tied with a removed one, whichever was stored first (%i)', async removed => {
    const positions: Any[] = parked(20_000)
    const tied = [-9.6, -9.61, -9.62]
    const ties = tied.map((lon, index) => fix(30_005, lon, 52, `tie${index}`))
    const mission = await open([...positions.slice(0, 3_001), ...ties, ...positions.slice(3_001)])
    await mission.remove([tied[removed]!, 52])
    const { breadcrumbs } = await mission.restart()
    const drawn = lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(drawn.flat().length).toBeLessThanOrEqual(LIMIT)
    expect(drawn.map(line => [line[0]![0], line.at(-1)![0]])).toEqual([
      [positions[0].lon, positions[3_000].lon], ...tied.filter((_, index) => index !== removed).map(lon => [lon, lon]), [positions[3_001].lon, positions[19_999].lon],
    ])
  }, 30_000)

  it('draws every fix still on the map when they just fit, even if the newest of all was removed', async () => {
    const kept = Array.from({ length: LIMIT }, (_, index) => fix(index * 10, -9.7 + (index % 50) * 4e-4, 52 + Math.floor(index / 50) * 4e-4))
    const mission = await open([...kept, fix(LIMIT * 10, -9.5)])
    await mission.remove([-9.5, 52])
    const { loaded, breadcrumbs } = await mission.restart()
    expect(loaded.length).toBeLessThanOrEqual(LIMIT)
    expect(lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))).toEqual([kept.map(row => [row.lon, row.lat])])
  }, 30_000)

  it('spends the drawing limit on what is still on the map', async () => {
    // A noisy car journey would otherwise take most of the limit from the search itself.
    const search = Array.from({ length: 4_500 }, (_, index) => fix(index * 10, -9.7 + (index % 50) * 4e-4, 52 + Math.floor(index / 50) * 4e-4))
    const drive = Array.from({ length: 4_500 }, (_, index) => fix(50_000 + index * 10, -9.2 + (index % 89) * 1e-3, 52 + (index % 7) * 1e-3))
    const mission = await open([...search, ...drive])
    const shape = [[-9.25, 51.9], [-9, 51.9], [-9, 52.1], [-9.25, 52.1]]
    const { token } = await mission.store().previewBreadcrumbRemoval({ missionId: mission.missionId, mode: 'inside_shape', shape })
    await mission.store().confirmBreadcrumbRemoval({ missionId: mission.missionId, token, reason: 'Synthetic' })
    const { breadcrumbs } = await mission.restart()
    const drawn = lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(new Set(drawn.flat().map(String))).toEqual(new Set(search.map(row => String([row.lon, row.lat]))))
  }, 30_000)

  it('adds new and late fixes to the line without going over the limit or joining a removal', async () => {
    const positions: Any[] = parked(6_000)
    positions[3_000] = fix(30_000, -9.5)
    const mission = await open(positions)
    await mission.remove([-9.5, 52])
    const { accumulator, breadcrumbs } = await mission.restart()
    const removed = createRemovedTrails(await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(draw(breadcrumbs, removed)).toHaveLength(2)
    const late = toLive(fix(29_995, -9.7, 52.005))
    for (let poll = 0; poll < 60; poll += 1) {
      const fresh = toLive(fix(60_000 + poll * 10, -9.7 + poll * 1e-3))
      const { positions: next } = accumulator.append(poll === 30 ? [late, fresh] : [fresh])
      const drawn = draw(next, removed)
      expect(drawn).toHaveLength(2)
      expect(drawn.flat().length).toBeLessThanOrEqual(LIMIT)
      expect(drawn[1]!.at(-1)).toEqual([fresh.lon, 52])
      // The line before the gap now ends at the late fix. The one after still starts where it did.
      expect(drawn[0]!.at(-1)).toEqual(poll < 30 ? [positions[2_999].lon, 52] : [late.lon, late.lat])
      expect(drawn[1]![0]).toEqual([positions[3_001].lon, 52])
    }
  }, 30_000)

  it('keeps the ends beside a removal when the line first outgrows the limit during the search', async () => {
    const positions: Any[] = parked(4_990)
    positions[2_000] = fix(20_000, -9.5)
    const mission = await open(positions)
    await mission.remove([-9.5, 52])
    const { accumulator, breadcrumbs } = await mission.restart()
    const removed = createRemovedTrails(await mission.store().readBreadcrumbRemovals(mission.missionId))
    draw(breadcrumbs, removed)
    for (let poll = 0; poll < 40; poll += 1) {
      const fresh = Array.from({ length: 50 }, (_, index) => toLive(fix(49_900 + (poll * 50 + index) * 10, -9.7 + index * 1e-6)))
      const drawn = draw(accumulator.append(fresh).positions, removed)
      expect(drawn.flat().length).toBeLessThanOrEqual(LIMIT)
      expect(drawn.map(line => [line[0]![0], line.at(-1)![0]])).toEqual([
        [positions[0].lon, positions[1_999].lon], [positions[2_001].lon, fresh.at(-1)!.lon],
      ])
    }
  }, 30_000)

  it('stays inside the limit, and joins nothing, with more removals than it can keep both ends of', async () => {
    const positions = Array.from({ length: 12_000 }, (_, index) => fix(index * 10, index % 2 ? -9.5 : -9.7 + index * 1e-6, 52))
    const mission = await open(positions)
    const shape = [[-9.55, 51.9], [-9.4, 51.9], [-9.4, 52.1], [-9.55, 52.1]]
    const { token } = await mission.store().previewBreadcrumbRemoval({ missionId: mission.missionId, mode: 'inside_shape', shape })
    await mission.store().confirmBreadcrumbRemoval({ missionId: mission.missionId, token, reason: 'Synthetic' })
    const { breadcrumbs } = await mission.restart()
    const drawn = lines(breadcrumbs, await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(drawn.length).toBeGreaterThan(4_000)
    expect(drawn.length).toBeLessThanOrEqual(LIMIT)
    expect(drawn.every(line => line.length === 1)).toBe(true)
  }, 30_000)
})

describe('a corrected fix on a line with a removal', () => {
  it('moves to its corrected place instead of being drawn twice', async () => {
    const mission = await open([fix(0, -9.7), fix(10, -9.699), fix(20, -9.5), fix(30, -9.698)])
    await mission.remove([-9.5, 52])
    const { accumulator, breadcrumbs } = await mission.restart()
    const removed = createRemovedTrails(await mission.store().readBreadcrumbRemovals(mission.missionId))
    expect(draw(breadcrumbs, removed)).toEqual([[[-9.7, 52], [-9.699, 52]], [[-9.698, 52]]])
    const corrected = { ...breadcrumbs.find(row => row.lon === -9.699)!, lat: 52.0005 }
    expect(draw(accumulator.append([corrected]).positions, removed)).toEqual([[[-9.7, 52], [-9.699, 52.0005]], [[-9.698, 52]]])
  })
})

/** Runs a full collection, so a WeakRef shows what is really still held. */
function collectGarbage() {
  setFlagsFromString('--expose_gc')
  ;(runInNewContext('gc') as () => void)()
}

describe('a long line that follows whatever the live map holds', () => {
  const STRAY = -9.5
  const spot = (row: Any): Spot => [row.lon, row.lat]
  /** A winding walk of 6,000 fixes with one stray, which is then removed. */
  const walk = (count = 6_000, stray = 3_000) => Array.from({ length: count }, (_, index) => index === stray
    ? fix(index * 10, STRAY) : fix(index * 10, -9.7 + (index % 50) * 4e-4, 52 + Math.floor(index / 50) * 4e-4, `w${index}`))
  const begin = async (positions: readonly Any[]) => {
    const mission = await open(positions)
    await mission.remove([STRAY, 52])
    const loaded = await mission.restart()
    return { ...loaded, state: await mission.store().readBreadcrumbRemovals(mission.missionId) }
  }

  it.each([
    ['just before the removed breadcrumb', 29_995], ['just after it', 30_005], ['early in the trail', 105], ['after the newest', 70_000],
  ])('draws a late fix that arrived before the first redraw, %s', async (_name, second) => {
    const { accumulator, state } = await begin(walk())
    const removed = createRemovedTrails(state)
    const late = toLive(fix(second, -9.69, 52.03, 'late'))
    const first = draw(accumulator.append([late]).positions, removed)
    expect(first.flat()).toContainEqual([-9.69, 52.03])
    // And it is still there after another poll.
    const next = draw(accumulator.append([toLive(fix(70_010, -9.69, 52.0301, 'next'))]).positions, removed)
    expect(next.flat()).toContainEqual([-9.69, 52.03])
    // A dashed gap repeats the places at its ends.
    expect(new Set(next.flat().map(String)).size).toBeLessThanOrEqual(LIMIT)
    expect(next.flat()).not.toContainEqual([STRAY, 52])
  }, 30_000)

  it('draws a whole late batch that arrived before the first redraw, alone at the removed moment', async () => {
    const { accumulator, state } = await begin(walk())
    const removed = createRemovedTrails(state)
    const batch = [30_000, 30_002, 30_004, 30_006].map((second, index) => toLive(fix(second, -9.69 + index * 1e-5, 52.03, `b${index}`)))
    const drawn = draw(accumulator.append(batch).positions, removed)
    for (const row of batch) expect(drawn.flat()).toContainEqual(spot(row))
    expect(drawn.find(line => line.some(([lon, lat]) => lon === -9.69 && lat === 52.03))).toEqual([[-9.69, 52.03]])
  }, 30_000)

  it('draws the same line whether or not a shorter cached trail was shown first', async () => {
    const positions = walk()
    const { breadcrumbs, state } = await begin(positions)
    // The unfiltered trail marks a break where it dropped the stray's jump. The removal already breaks there.
    const marked = breadcrumbs.map(row => row.id === 'w3005' || row.id === 'w3004' || row.id === 'w3003' ? { ...row, trail_jump_before: 'span' as const } : row)
    expect(marked.some(row => row.trail_jump_before)).toBe(true)
    const direct = draw(breadcrumbs, createRemovedTrails(state))
    const handed = createRemovedTrails(state)
    draw(breadcrumbs.filter((_, index) => index % 7 === 0), handed)
    expect(draw(marked, handed)).toEqual(direct)
    expect(direct).toHaveLength(2)
    expect(new Set(direct.flat().map(String)).size).toBe(direct.flat().length)
  }, 30_000)

  it('moves a corrected fix on a long line, even one the live map had thinned away', async () => {
    const positions = walk()
    const { accumulator, breadcrumbs, state } = await begin(positions)
    const removed = createRemovedTrails(state)
    const before = draw(breadcrumbs, removed).flat()
    for (const index of [100, 2_999, 3_001, 5_999]) {
      const old = spot(positions[index])
      expect(before).toContainEqual(old)
      const corrected = toLive({ ...positions[index], lat: positions[index].lat + 1e-4 })
      const after = draw(accumulator.append([corrected]).positions, removed).flat()
      expect(after).toContainEqual(spot(corrected))
      expect(after).not.toContainEqual(old)
    }
  }, 30_000)

  it.each([['long', 6_000], ['short', 300]])('draws nothing from outside the time a person took part, on a %s trail', async (_name, count) => {
    const { breadcrumbs, state } = await begin(walk(count, 200))
    const from = at(1_000)
    const until = at(2_500)
    const inside = (_device: string, timestamp: string) => timestamp >= from && timestamp < until
    const whole = createRemovedTrails(state)
    draw(breadcrumbs, whole)
    const kept = breadcrumbs.filter(row => inside(row.device_id, row.timestamp))
    const drawn = draw(kept, createRemovedTrails(state, inside))
    const allowed = new Set(walk(count, 200).filter((_, index) => index >= 100 && index < 250 && index !== 200).map(row => String(spot(row))))
    expect(drawn.flat().length).toBeGreaterThan(40)
    expect(drawn.flat().filter(place => !allowed.has(String(place)))).toEqual([])
    // Nobody left in the live trail means no line, whatever is stored.
    expect(draw([], createRemovedTrails(state, inside))).toEqual([])
  }, 30_000)

  it('leaves room in a long stored line, so new fixes join it without working it all out again', async () => {
    const { accumulator, state } = await begin(walk())
    expect(state.devices[0].trail.times).toHaveLength(4_500)
    const stored = new Set<string>(Array.from(state.devices[0].trail.times as Float64Array, String))
    const fresh = Array.from({ length: 300 }, (_, index) => toLive(fix(60_000 + index * 10, -9.69, 52.03 + index * 1e-5, `n${index}`)))
    const line = createRemovedTrails(state)!.draw(accumulator.append(fresh).positions)
    const times = new Set(line.map(row => String(Date.parse(row.timestamp))))
    expect([...stored].filter(time => !times.has(time))).toEqual([])
  }, 30_000)

  it('forgets a fix the live map has let go of', async () => {
    const { accumulator, breadcrumbs, state } = await begin(walk(300, 200))
    const removed = createRemovedTrails(state)
    const extra = toLive(fix(5_000, -9.69, 52.03, 'dropped'))
    expect(draw(accumulator.append([extra]).positions, removed).flat()).toContainEqual(spot(extra))
    expect(draw([...breadcrumbs], removed).flat()).not.toContainEqual(spot(extra))
  })

  it('holds no more after days of polling than it did at the start', async () => {
    const { state } = await begin(walk(300, 200))
    const removed = createRemovedTrails(state)
    const old: WeakRef<object>[] = []
    for (let batch = 0; batch < 10; batch += 1) {
      const fixes = Array.from({ length: LIMIT }, (_, index) => toLive(fix(10_000 + batch * 50_000 + index * 10, -9.69 + (index % 90) * 1e-4, 52, `m${batch}-${index}`)))
      if (batch < 9) old.push(new WeakRef(fixes[2_500]!))
      removed!.draw(fixes)
    }
    // A WeakRef made in this turn is held until it ends.
    await new Promise(resolve => { setTimeout(resolve, 0) })
    collectGarbage()
    expect(old.filter(ref => ref.deref() !== undefined)).toHaveLength(0)
    expect(removed!.draw([])).toEqual([])
  })
})

/** A map that keeps what its tracking source really holds after each full or partial update, as MapLibre does. */
function createMapSource() {
  const nobody: readonly [] = []
  const held = new Map<string, GeoJSON.Feature>()
  const sent: string[][] = []
  const replace = (data: GeoJSON.FeatureCollection) => {
    held.clear()
    for (const feature of data.features) held.set(String(feature.id), feature)
  }
  const source = {
    ...createFakeSourceEvents(), setData: replace,
    updateData: ({ remove = [], add = [] }: GeoJSONSourceDiff) => {
      for (const id of remove) held.delete(String(id))
      for (const feature of add) held.set(String(feature.id), feature)
      sent.push(add.map(feature => String(feature.properties?.deviceId)))
    },
    loadTile: async () => undefined, abortTile: async () => undefined, unloadTile: async () => undefined,
  }
  const sources = new Map<string, object>()
  const layers = new Map<string, { filter?: unknown }>()
  const map = {
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, { data }: { data: GeoJSON.FeatureCollection }) => {
      if (id === 'tracking') replace(data)
      sources.set(id, id === 'tracking' ? source : { ...source, setData: () => undefined })
    },
    getLayer: (id: string) => layers.get(id), addLayer: (layer: { id: string }) => layers.set(layer.id, layer),
    getFilter: () => undefined, setFilter: () => undefined, getPaintProperty: () => undefined, setPaintProperty: () => undefined,
    isSourceLoaded: () => true, refreshTiles: () => undefined,
  }
  const byId = (features: Iterable<GeoJSON.Feature>) => [...features].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return {
    /** People whose features each partial update sent. */
    sent,
    /** Draws one snapshot, and checks the source holds what a map opened fresh on it would. */
    show(breadcrumbs: readonly NormalizedTrackingPosition[], removedTrails: ReturnType<typeof createRemovedTrails>): Spot[] {
      const snapshot = {
        devices: nobody, positions: nobody, breadcrumbs, removedTrails,
        trailBoundaries: cutRemovedTrails(createTrailBoundaries([], [], [], [], []), removedTrails),
      } as unknown as TrackingSnapshot
      syncTrackingOverlay(map as never, snapshot, [], [], true)
      expect(byId(held.values())).toEqual(byId(createTrackingFeatureCollection(snapshot, GAP_MS).features))
      return [...held.values()].filter(feature => /^breadcrumb-(line|lone-fix):/u.test(String(feature.id)))
        .flatMap(({ geometry }) => (geometry.type === 'Point' ? [geometry.coordinates] : (geometry as GeoJSON.LineString).coordinates) as Spot[])
    },
  }
}

describe('what the map source holds while storage and the live trail change', () => {
  const STRAY = -9.5
  const LATE: Spot = [-9.69, 52.03]
  const walk = (count: number) => Array.from({ length: count }, (_, index) => index === count / 2
    ? fix(index * 10, STRAY) : fix(index * 10, -9.7 + (index % 50) * 4e-4, 52 + Math.floor(index / 50) * 4e-4, `w${index}`))

  it.each([['long', 10_000], ['short', 300]])('follows a late fix, a background reread and undo on a %s trail, with no further poll', async (_name, count) => {
    const mission = await open(walk(count))
    const removalId = await mission.remove([STRAY, 52])
    const { breadcrumbs, accumulator } = await mission.restart()
    const read = async () => createRemovedTrails(await mission.store().readBreadcrumbRemovals(mission.missionId))
    const first = await read()
    const map = createMapSource()
    expect(map.show(breadcrumbs, first)).not.toContainEqual([STRAY, 52])

    // One late fix beside the removal, and enough new ones to set off a reread.
    const arrivals = [fix(count * 5 - 5, ...LATE, 'late'),
      ...Array.from({ length: 301 }, (_, index) => fix(count * 10 + index * 10, -9.68, 52.03 + index * 1e-5, `n${index}`))]
    await mission.store().addPositionsBulk({ mission_id: mission.missionId, positions: arrivals })
    const live = accumulator.append(arrivals.map(toLive)).positions
    map.show(live, first)
    const second = await read()
    expect(second!.key).toBe(first!.key)
    expect(map.show(live, second)).toContainEqual(LATE)
    // An unchanged redraw sends nothing.
    const sent = map.sent.length
    map.show(live, second)
    expect(map.sent).toHaveLength(sent)

    await mission.store().restoreBreadcrumbRemoval({ missionId: mission.missionId, removalId })
    const undone = map.show(live, await read())
    expect(undone).toContainEqual([STRAY, 52])
  }, 30_000)

  it('follows a reread and a narrower search when the live list is the very same, and resends nobody else', async () => {
    const mission = await open(walk(300))
    await mission.remove([STRAY, 52])
    const { breadcrumbs } = await mission.restart()
    const state = await mission.store().readBreadcrumbRemovals(mission.missionId)
    const other = [1, 2].map(index => ({ ...breadcrumbs[index]!, id: `o${index}`, device_id: 'b' }))
    const live = [...breadcrumbs, ...other]
    const map = createMapSource()
    // The stored line may keep a fix the live trail has let go of.
    const [device] = state.devices
    const trail = device.trail
    const moved = Float64Array.from(trail.xy as Float64Array)
    moved.set(LATE, 20)
    map.show(live, createRemovedTrails(state))
    expect(map.show(live, createRemovedTrails({ ...state, devices: [{ ...device, trail: { ...trail, xy: moved } }] }))).toContainEqual(LATE)
    expect(map.show(live, createRemovedTrails(state, (_id, timestamp) => timestamp >= at(1_000)))).not.toContainEqual([breadcrumbs[0]!.lon, breadcrumbs[0]!.lat])
    expect(map.sent.flat()).not.toContain('b')
  }, 30_000)
})
