import { describe, expect, it } from 'vitest'

import { createRemovedTrails, cutRemovedTrails } from '../../src/features/breadcrumb-removals/removed-trails'
import {
  createBreadcrumbFeatureCollection,
  createDeviceFeatureCollection,
  createTrackingFeatureCollectionDataKey,
} from '../../src/features/tracking/tracking-geojson'
import { assembleDotHistory } from '../../src/features/tracking/exact-dot-history'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import { createTrailBoundaries } from '../../shared/trail-path.mjs'

const START = Date.parse('2026-08-01T10:00:00.000Z')
const GAP_MS = 30 * 60_000

/** One synthetic fix a minute, moving east. */
function fix(index: number, device = 'a'): NormalizedTrackingPosition {
  return {
    id: `${device}-${index}`, device_id: device, lat: 52, lon: -9 + index / 1000, altitude: null, speed: null,
    battery: null, accuracy: 5, timestamp: new Date(START + index * 60_000).toISOString(), source: 'traccar',
    data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  } as NormalizedTrackingPosition
}

/** What storage reports for these removed fixes. */
function removal(revision: number, fixes: readonly NormalizedTrackingPosition[]) {
  const devices = [...new Set(fixes.map(row => row.device_id))].map(deviceId => {
    const rows = fixes.filter(row => row.device_id === deviceId).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    return {
      deviceId,
      times: Float64Array.from(rows.map(row => Date.parse(row.timestamp))),
      xy: Float64Array.from(rows.flatMap(row => [row.lon, row.lat])),
      trail: null,
    }
  })
  return { missionId: 'm', revision, removals: [], hiddenCount: fixes.length, unreadableCount: 0, devices }
}

function snapshot(breadcrumbs: readonly NormalizedTrackingPosition[], removed: readonly NormalizedTrackingPosition[], revision = 1) {
  const removedTrails = createRemovedTrails(removed.length ? removal(revision, removed) : null)
  return {
    devices: [], positions: [], breadcrumbs, removedTrails,
    trailBoundaries: cutRemovedTrails(createTrailBoundaries([], [], [], [], []), removedTrails),
  } as unknown as TrackingSnapshot
}

/** Every drawn line, as the fix numbers it joins. */
function drawn(value: TrackingSnapshot) {
  return createBreadcrumbFeatureCollection(value, GAP_MS).features.map(({ geometry }) =>
    (geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates).map(at => Math.round((at[0]! + 9) * 1000)))
}

describe('removed breadcrumbs on the live map', () => {
  const fixes = Array.from({ length: 6 }, (_, index) => fix(index))

  it('leaves a removed fix out of the line and never joins across it', () => {
    expect(drawn(snapshot(fixes, []))).toEqual([[0, 1, 2, 3, 4, 5]])
    expect(drawn(snapshot(fixes, [fixes[2]!]))).toEqual([[0, 1], [3, 4, 5]])
  })

  it('still breaks the line when thinning already dropped the removed fix', () => {
    expect(drawn(snapshot(fixes.filter((_, index) => index !== 2), [fixes[2]!]))).toEqual([[0, 1], [3, 4, 5]])
  })

  it('touches nobody else, and draws new fixes as usual', () => {
    const other = [0, 1, 2].map(index => fix(index, 'b'))
    expect(drawn(snapshot([...fixes, ...other, fix(6)], [fixes[5]!]))).toEqual([[0, 1, 2, 3, 4], [6], [0, 1, 2]])
  })

  it('keeps a different fix recorded at the same moment', () => {
    const twin = { ...fixes[2]!, id: 'twin', lat: 52.01 }
    const places = createBreadcrumbFeatureCollection(snapshot([...fixes.slice(0, 3), twin], [fixes[2]!]), GAP_MS)
      .features.flatMap(({ geometry }) => geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates)
    expect(places).toContainEqual([twin.lon, 52.01])
    expect(places).not.toContainEqual([fixes[2]!.lon, 52])
  })

  it('joins nothing within the moment of a removed fix', () => {
    const at = (index: number, id: string, lon: number) => ({ ...fix(index), id, lon })
    const tied = [fix(0), at(1, 't1', -8.999), at(1, 't2', -8.5), at(1, 't3', -8.998), fix(5)]
    expect(drawn(snapshot(tied, [tied[2]!]))).toEqual([[0], [1], [2], [5]])
    // Without a removal at that moment, tied fixes still join as before.
    expect(drawn(snapshot(tied.filter((_, index) => index !== 2), []))).toEqual([[0, 1, 2, 5]])
  })

  it('never moves the current position, even when its own fix is removed', () => {
    const value = { ...snapshot(fixes, [fixes[5]!]), positions: [fixes[4]!] }
    expect(createDeviceFeatureCollection(value).features[0]!.geometry.coordinates).toEqual([fixes[5]!.lon, 52])
  })

  const calm = {}

  it('redraws after each change, and not on an unchanged poll', () => {
    const key = (value: TrackingSnapshot) => createTrackingFeatureCollectionDataKey(value, GAP_MS, undefined, calm)
    const first = snapshot(fixes, [fixes[1]!], 1)
    expect(key({ ...first })).toBe(key(first))
    expect(key({ ...first, ...pick(snapshot(fixes, [fixes[4]!], 3)) })).not.toBe(key(first))
    expect(drawn(first)).toEqual([[0], [2, 3, 4, 5]])
    expect(drawn({ ...first, ...pick(snapshot(fixes, [fixes[4]!], 3)) } as TrackingSnapshot)).toEqual([[0, 1, 2, 3], [5]])
  })

  it('adds nothing to a mission without removals', () => {
    const boundaries = createTrailBoundaries([], [], [], [], [])
    expect(createRemovedTrails(null)).toBeNull()
    expect(createRemovedTrails(removal(2, []))).toBeNull()
    expect(cutRemovedTrails(boundaries, null)).toBe(boundaries)
  })
})

describe('stored dots after a removal', () => {
  it('remembers which removals its dots already reflect', () => {
    const block = { device: 'a', before: true, xy: Float64Array.of(-9, 52), times: Float64Array.of(START) }
    const history = assembleDotHistory(undefined, { blocks: [block], reused: 0, beforeCount: 1, count: 1, removalRevision: 3 }, null, 1)
    expect(history?.removalRevision).toBe(3)
    expect(assembleDotHistory(undefined, { blocks: [block], reused: 0, beforeCount: 1, count: 1 }, null, 1))
      .not.toHaveProperty('removalRevision')
  })
})

/** The parts of a snapshot that change with a removal. */
function pick(value: TrackingSnapshot) {
  return { removedTrails: value.removedTrails, trailBoundaries: value.trailBoundaries }
}
