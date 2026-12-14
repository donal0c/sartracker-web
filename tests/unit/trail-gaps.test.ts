import { describe, expect, it } from 'vitest'
import { createTrailBoundaries } from '../../shared/trail-path.mjs'
import {
  createCachedTrackingSnapshot, parseTrackingCachePayload, serializeTrackingCachePayload,
} from '../../src/features/tracking/tracking-cache-payload'
import { thinDeviceTrailToBudget } from '../../src/features/tracking/breadcrumb-accumulator'
import {
  createBreadcrumbFeatureCollection,
  createTrackingFeatureCollectionDataKey,
  DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
} from '../../src/features/tracking/tracking-geojson'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'

/** Synthetic route crossing midnight during an active search. */
function fix(minute: number, lat = 52, device = 'alpha'): NormalizedTrackingPosition {
  return {
    id: String(minute), device_id: device, lat, lon: -9.7,
    altitude: null, speed: null, battery: null, accuracy: null,
    timestamp: new Date(Date.UTC(2026, 8, 1, 23, 50) + minute * 60_000).toISOString(),
    source: 'traccar', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }
}

/** The same projection used for both initial and incremental map draws. */
function draw(breadcrumbs: TrackingSnapshot['breadcrumbs'], extra: Partial<TrackingSnapshot> = {}) {
  return createBreadcrumbFeatureCollection(
    { devices: [], positions: [], breadcrumbs, ...extra },
    DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
  ).features
}

describe('unknown trail paths [DON-400]', () => {
  it('withholds short and long live joins while boundary lists are missing, then restores them', () => {
    const route = [fix(0), fix(6, 52.001), fix(26, 52.01)]
    expect(draw(route)).toHaveLength(3)
    expect(draw(route, { trailBoundariesPending: true })).toEqual([])
    expect(draw(route)).toHaveLength(3)
  })

  it('reuses unchanged membership windows but refreshes the projection on a boundary edit', () => {
    const snapshot = { devices: [], positions: [], breadcrumbs: [fix(0), fix(25, 52.01)] }
    const attention = {}
    const key = (end: number, progress: number) => {
      const checkpoint = { traccar_device_id: 'alpha', window_from: fix(0).timestamp,
        window_to: fix(end).timestamp, reconciled_until: fix(progress).timestamp }
      const trailBoundaries = createTrailBoundaries([], [], [], [], [checkpoint])
      return createTrackingFeatureCollectionDataKey({ ...snapshot, trailBoundaries }, 30, undefined, attention)
    }
    expect(key(20, 1)).toBe(key(20, 2))
    expect(key(20, 1)).not.toBe(key(21, 1))
  })

  it('does not skip a pause after a backwards fix or invalid boundary', () => {
    for (const pauses of [[fix(10).timestamp], ['invalid', fix(10).timestamp]]) {
      const trailBoundaries = createTrailBoundaries(pauses, [], [], [], [])
      for (const route of [
        [fix(30), fix(0), fix(25, 52.01)],
        [fix(30), fix(35), { ...fix(40), timestamp: 'invalid' }, fix(0), fix(25, 52.01)],
      ]) {
        expect(draw(route, { trailBoundaries }).every(f => f.geometry.type === 'Point')).toBe(true)
      }
    }
  })
  it('does not infer an outage from the old cache sampler or a discarded invalid row', () => {
    const payload = {
      devices: [], positions: [], cached_at: fix(30).timestamp, breadcrumbs: [fix(0), fix(25, 52.01)],
    }
    const restore = (json: string) => draw(createCachedTrackingSnapshot(parseTrackingCachePayload(json)).breadcrumbs)
      .map(f => f.properties.featureKind)
    expect(restore(JSON.stringify(payload))).toEqual(['breadcrumbLoneFix', 'breadcrumbLoneFix'])
    expect(restore(serializeTrackingCachePayload(payload))).toContain('breadcrumbGap')
    expect(restore(serializeTrackingCachePayload({
      ...payload, breadcrumbs: [fix(0), fix(10, 123), fix(25, 52.01)],
    }))).toEqual(['breadcrumbLoneFix', 'breadcrumbLoneFix'])
  })
  it('invalidates cached lines across an outing, pause or a person leaving and rejoining', () => {
    const route = [fix(0), fix(25, 52.01)]
    const start = fix(5).timestamp
    const end = fix(10).timestamp
    const direct = { traccar_device_id: 'alpha', mission_team_id: null, effective_from: fix(-1).timestamp, removed_at: start }
    const group = { ...direct, traccar_device_id: null, mission_team_id: 'team', removed_at: null }
    expect(draw(route)).toHaveLength(3)
    for (const trailBoundaries of [
      createTrailBoundaries([], [{ started_at: start, ended_at: end }], [], [], []),
      createTrailBoundaries([start, end], [], [], [], []),
      createTrailBoundaries([], [], [direct, { ...direct, effective_from: end, removed_at: null }], [], []),
      createTrailBoundaries([], [], [group], [
        { mission_team_id: 'team', traccar_device_id: 'alpha', observed_at: fix(-1).timestamp, change: 'member', sequence: 1 },
        { mission_team_id: 'team', traccar_device_id: 'alpha', observed_at: start, change: 'left', sequence: 2 },
        { mission_team_id: 'team', traccar_device_id: 'alpha', observed_at: end, change: 'member', sequence: 3 },
      ], []),
    ]) {
      expect(draw(route, { trailBoundaries }).map(f => f.geometry.type)).toEqual(['Point', 'Point'])
    }
    const covered = createTrailBoundaries([], [], [direct, { ...direct, effective_from: start, removed_at: null }], [], [])
    expect(draw(route, { trailBoundaries: covered })).toHaveLength(3)
  })
  it('marks only the unknown edge and removes the dash on backfill', () => {
    const route = [fix(0), fix(6, 52.001), fix(26, 52.01), fix(32, 52.011)]
    const features = draw(route)
    expect(features.map(f => f.properties.featureKind)).toEqual(['breadcrumbLine', 'breadcrumbGap', 'breadcrumbLine'])
    expect(features[1]!.geometry.coordinates).toEqual([[-9.7, 52.001], [-9.7, 52.01]])
    expect(draw([...route.slice(0, 2), fix(16, 52.004), ...route.slice(2)])).toHaveLength(1)
  })

  it.each([
    [6, 52.01, 'breadcrumbLine'], [19.999, 52.01, 'breadcrumbLine'],
    [20, 52.00022, 'breadcrumbLine'], [25, 52.00018, 'breadcrumbLine'],
    [20, 52.00023, 'breadcrumbGap'], [25, 52.0135, 'breadcrumbGap'], [61, 52.0135, 'breadcrumbGap'],
  ] as const)('handles %s minutes to latitude %s as %s', (minute, lat, kind) => {
    const lines = draw([fix(0), fix(minute, lat)]).filter(f => f.geometry.type === 'LineString')
    expect(lines.map(f => f.properties.featureKind)).toEqual([kind])
  })

  it('leaves long stationary silences, distinct devices and invalid time unconnected', () => {
    for (const other of [fix(31, 52.0001), fix(25, 52.01, 'bravo'), fix(-25, 52.01),
      { ...fix(25, 52.01), timestamp: 'invalid' }]) {
      expect(draw([fix(0), other]).map(f => f.geometry.type)).toEqual(['Point', 'Point'])
    }
  })

  it('never invents or drops a gap when shape anchors exceed the display budget', () => {
    const route = Array.from({ length: 60 }, (_, i) => fix(i + (i >= 30 ? 19 : 0), 52 + i * 0.001))
    const retained = thinDeviceTrailToBudget(route, 3).positions
    const lines = draw(retained).filter(f => f.properties.featureKind === 'breadcrumbGap')
    expect(lines.map(f => f.geometry.coordinates)).toEqual([[[-9.7, route[29]!.lat], [-9.7, route[30]!.lat]]])
  })
})
