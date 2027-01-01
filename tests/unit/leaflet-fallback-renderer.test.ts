import L from 'leaflet'
import { createDayFilter, projectDayDots } from '../../src/features/outings/search-day-filter'
import { LeafletDotHistory } from '../../src/features/map/leaflet-dot-history'
import { describe, expect, it, vi } from 'vitest'

import {
  createLeafletBasemapLayer,
  renderLeafletFallbackOverlays,
} from '../../src/features/map/leaflet-fallback-renderer'
import type { Drawing, Marker } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { getMarkerImageSvg } from '../../src/features/markers/sync-marker-overlay'
import { createBreadcrumbAccumulator } from '../../src/features/tracking/breadcrumb-accumulator'
import type { ExactBreadcrumbDotState } from '../../src/features/tracking/exact-breadcrumb-dot-controller'
import type {
  NormalizedTrackingPosition,
  TrackingSnapshot,
} from '../../src/features/tracking/tracking-types'

describe('Leaflet fallback renderer', () => {
  it('draws the earlier fixes at their exact projected locations on a single tile [SAR-FIELD-007]', () => {
    const data = new Uint8ClampedArray(256 * 256 * 4)
    const putImageData = vi.fn()
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData: () => ({ data }), putImageData,
    } as unknown as CanvasRenderingContext2D)
    try {
      const xy = new Float64Array([-9, 52, -9, 52, -7.6, 52, 45, 52, -180, 52])
      const layer = new LeafletDotHistory([{ device: 'a', before: true, xy }], 4, { a: '#00AA33' })
      const tile = layer.createTile(Object.assign(L.point(0, 0), { z: 0 }))
      expect(tile.width).toBe(256)
      const p = L.CRS.EPSG3857.latLngToPoint(L.latLng(52, -9), 0)
      const pixel = (x: number, y: number) => {
        const index = 4 * (Math.round(y) * 256 + Math.round(x))
        return [...data.slice(index, index + 4)]
      }
      expect(putImageData).toHaveBeenCalledTimes(1)
      expect(pixel(p.x, p.y)).toEqual([0, 170, 51, 255])
      expect(pixel(p.x + 1, p.y)).toEqual([0, 170, 51, 255])
      expect(pixel(p.x + 20, p.y)).toEqual([0, 0, 0, 0])
      expect(pixel(0, p.y)).toEqual([0, 170, 51, 255])
      expect(pixel(255, p.y - 1)).toEqual([0, 0, 0, 0])
    } finally {
      spy.mockRestore()
    }
  })

  it('uses the same locked raster basemap catalogue as MapLibre', () => {
    const layer = createLeafletBasemapLayer('esri_topo')
    Object.assign(layer, { _tileZoom: 12 })

    expect(layer.getTileUrl({ x: 345, y: 678, z: 12 })).toBe(
      'https://services.arcgisonline.com/arcgis/rest/services/World_Topo_Map/MapServer/tile/12/678/345',
    )
  })

  it('renders tracking, marker, and drawing features into a read-only layer group', () => {
    const group = L.layerGroup()
    const addLayer = vi.spyOn(group, 'addLayer')

    renderLeafletFallbackOverlays(group, {
      trackingSnapshot: createTrackingSnapshot(),
      trackingVisible: true,
      breadcrumbsVisible: true,
      hiddenDeviceIds: [],
      hiddenBreadcrumbDeviceIds: [],
      markers: [createMarker()],
      markerTypeVisibility: {
        ipp_lkp: true,
        clue: true,
        hazard: true,
        casualty: true,
      },
      hiddenMarkerIds: [],
      drawings: [createDrawing()],
      drawingTypeVisibility: {
        line: true,
        search_area: true,
        range_ring: true,
        bearing_line: true,
        search_sector: true,
        text_label: true,
      },
      hiddenDrawingIds: [],
      selectedDrawingId: null,
    })

    expect(addLayer.mock.calls.length).toBeGreaterThanOrEqual(5)
    expect(Object.keys(group.getLayers())).toHaveLength(addLayer.mock.calls.length)
  })

  it('applies configured breadcrumb colour and size to fallback breadcrumb lines', () => {
    const group = L.layerGroup()

    renderLeafletFallbackOverlays(group, {
      trackingSnapshot: createTrackingSnapshot(),
      trackingVisible: true,
      breadcrumbsVisible: true,
      hiddenDeviceIds: [],
      hiddenBreadcrumbDeviceIds: [],
      trackingStyle: {
        deviceColors: { alpha: '#F97316' },
        breadcrumbSize: 7,
        breadcrumbTrailMode: 'line',
      },
      markers: [],
      markerTypeVisibility: {
        ipp_lkp: true,
        clue: true,
        hazard: true,
        casualty: true,
      },
      hiddenMarkerIds: [],
      drawings: [],
      drawingTypeVisibility: {
        line: true,
        search_area: true,
        range_ring: true,
        bearing_line: true,
        search_sector: true,
        text_label: true,
      },
      hiddenDrawingIds: [],
      selectedDrawingId: null,
    })

    const breadcrumbLine = group.getLayers().find((layer) => layer instanceof L.Polyline)
    expect(breadcrumbLine).toBeDefined()
    expect((breadcrumbLine as L.Polyline).options.color).toBe('#F97316')
    expect((breadcrumbLine as L.Polyline).options.weight).toBe(7)
  })

  it.each(['visible', 'device hidden', 'trails off', 'loading', 'failed'] as const)(
    'places the marker at the newer live fix in dots mode (%s) [DON-328, DON-409]', (scenario) => {
      const group = L.layerGroup()
      const fixes = createLongTrail(2)
      const older = { ...fixes[0]!, device_cache_stale: true }
      const newest = fixes[1]!
      renderLeafletFallbackOverlays(group, {
        ...createEmptyOverlayInput(),
        trackingSnapshot: { devices: [], positions: [older], breadcrumbs: fixes },
        breadcrumbsVisible: scenario !== 'trails off',
        hiddenBreadcrumbDeviceIds: scenario === 'device hidden' ? [older.device_id] : [],
        trackingStyle: { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
        exactBreadcrumbDotState: scenario === 'loading'
          ? { status: 'loading', missionId: 'mission-1' }
          : scenario === 'failed'
            ? { status: 'unavailable', missionId: 'mission-1', message: 'Unavailable' }
            : {
                status: 'ready', missionId: 'mission-1', positions: fixes,
                totalPositionCount: fixes.length, pagePositionCount: fixes.length,
                fromTimestamp: older.timestamp, toTimestamp: newest.timestamp,
                hasEarlier: false, hasLater: false, earlierCursor: null, laterCursor: null,
              },
      })
      const markers = group.getLayers().filter((layer): layer is L.CircleMarker =>
        layer instanceof L.CircleMarker && layer.getTooltip() !== undefined)
      expect(markers).toHaveLength(1)
      expect(markers[0]!.getLatLng()).toEqual(L.latLng(newest.lat, newest.lon))
      expect(markers[0]!.options.color).toBe('#FACC15')
      expect(group.getLayers()).toHaveLength(scenario === 'visible' ? 3 : 1)
      expect(group.getLayers().some((layer) => layer instanceof L.Polyline)).toBe(false)
    },
  )

  it('keeps unchanged history tiles across refreshes and invalidates on visibility or colour changes', () => {
    const group = L.layerGroup()
    const exactPosition = {
      ...createTrackingSnapshot().breadcrumbs[0]!,
      id: 'exact-1',
      lat: 53.1234567,
      lon: -8.7654321,
    }

    const input: Parameters<typeof renderLeafletFallbackOverlays>[1] = {
      trackingSnapshot: createTrackingSnapshot(),
      trackingVisible: true,
      breadcrumbsVisible: true,
      hiddenDeviceIds: [],
      hiddenBreadcrumbDeviceIds: [],
      trackingStyle: {
        deviceColors: {},
        breadcrumbSize: 8,
        breadcrumbTrailMode: 'dots',
      },
      exactBreadcrumbDotState: {
        status: 'ready',
        missionId: 'mission-1',
        positions: [exactPosition],
        history: { blocks: [{ device: 'older', before: true, xy: new Float64Array([-9, 52]),
          times: Float64Array.of(Date.parse(exactPosition.timestamp) - 1000) }],
          before: exactPosition.timestamp, beforeCount: 1 },
        totalPositionCount: 2,
        pagePositionCount: 1,
        fromTimestamp: exactPosition.timestamp,
        toTimestamp: exactPosition.timestamp,
        hasEarlier: false,
        hasLater: false,
        earlierCursor: null,
        laterCursor: null,
      },
      markers: [],
      markerTypeVisibility: {
        ipp_lkp: true,
        clue: true,
        hazard: true,
        casualty: true,
      },
      hiddenMarkerIds: [],
      drawings: [],
      drawingTypeVisibility: {
        line: true,
        search_area: true,
        range_ring: true,
        bearing_line: true,
        search_sector: true,
        text_label: true,
      },
      hiddenDrawingIds: [],
      selectedDrawingId: null,
    }
    renderLeafletFallbackOverlays(group, input)
    const first = group.getLayers().find((layer) => layer instanceof LeafletDotHistory)!
    expect(first).toBeDefined()
    renderLeafletFallbackOverlays(group, { ...input, trackingSnapshot: createTrackingSnapshot() })
    expect(group.hasLayer(first)).toBe(true)
    renderLeafletFallbackOverlays(group, { ...input, trackingStyle: { ...input.trackingStyle!, deviceColors: { older: '#00AAAA' } } })
    expect(group.hasLayer(first)).toBe(false)
    expect(group.getLayers().some((layer) => layer instanceof LeafletDotHistory)).toBe(true)
    renderLeafletFallbackOverlays(group, { ...input, hiddenBreadcrumbDeviceIds: ['older'] })
    expect(group.getLayers().some((layer) => layer instanceof LeafletDotHistory)).toBe(false)
    const renderedCoordinates = group.getLayers()
      .filter((layer): layer is L.CircleMarker => layer instanceof L.CircleMarker)
      .map((layer) => [layer.getLatLng().lat, layer.getLatLng().lng])
    expect(renderedCoordinates).toContainEqual([53.1234567, -8.7654321])
    expect(renderedCoordinates).not.toContainEqual([52, -9.7])
    const omit = (previous: boolean) => {
      const time = Date.parse(exactPosition.timestamp)
      const filter = createDayFilter([{ id: 'm', started_at: new Date(time - (previous ? 2000 : 0)).toISOString(),
        ended_at: previous ? exactPosition.timestamp : null }], [{ id: 'm', devices: null }])
      renderLeafletFallbackOverlays(group, { ...input, trackingSnapshot: { ...input.trackingSnapshot, trailDayFilter: filter },
        exactBreadcrumbDotState: projectDayDots(input.exactBreadcrumbDotState!, filter) })
      return group.getLayers()
    }
    const earlierHidden = omit(true)
    expect(earlierHidden.some(layer => layer instanceof LeafletDotHistory)).toBe(false)
    expect(earlierHidden.some(layer => layer instanceof L.CircleMarker && layer.getLatLng().lat === exactPosition.lat)).toBe(true)
    const recentHidden = omit(false)
    expect(recentHidden.some(layer => layer instanceof LeafletDotHistory)).toBe(true)
    expect(recentHidden.some(layer => layer instanceof L.CircleMarker && layer.getLatLng().lat === exactPosition.lat)).toBe(false)
  })

  it.each(['newest page', 'earlier page', 'loading', 'unavailable'] as const)(
    'never draws lines in dots mode for one device past 10,000 fixes (%s) [DON-338]',
    (scenario) => {
      const fixes = createLongTrail(12_000)
      const accumulator = createBreadcrumbAccumulator()
      accumulator.ingest(fixes)
      const trail = accumulator.compact()
      const snapshot: TrackingSnapshot = {
        devices: [],
        positions: [],
        breadcrumbs: trail.positions,
        breadcrumbMetadata: trail.metadata,
      }
      const page = scenario === 'newest page'
        ? fixes.slice(-10_000)
        : scenario === 'earlier page'
          ? fixes.slice(0, 2_000)
          : []
      const state: ExactBreadcrumbDotState = scenario === 'loading'
        ? { status: 'loading', missionId: 'mission-1' }
        : scenario === 'unavailable'
          ? { status: 'unavailable', missionId: 'mission-1', message: 'Exact breadcrumb dots are unavailable.' }
          : {
              status: 'ready',
              missionId: 'mission-1',
              positions: page,
              totalPositionCount: fixes.length,
              pagePositionCount: page.length,
              fromTimestamp: page[0]!.timestamp,
              toTimestamp: page.at(-1)!.timestamp,
              hasEarlier: scenario === 'newest page',
              hasLater: scenario === 'earlier page',
              earlierCursor: scenario === 'newest page' ? 'earlier' : null,
              laterCursor: scenario === 'earlier page' ? 'later' : null,
            }
      const group = L.layerGroup()

      renderLeafletFallbackOverlays(group, {
        ...createEmptyOverlayInput(),
        trackingSnapshot: snapshot,
        trackingStyle: { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
        exactBreadcrumbDotState: state,
      })

      expect(group.getLayers().some((layer) => layer instanceof L.Polyline)).toBe(false)

      const dotLatitudes = group.getLayers()
        .filter((layer): layer is L.CircleMarker => layer instanceof L.CircleMarker)
        .map((dot) => dot.getLatLng().lat)
      expect(dotLatitudes).toEqual(page.map((fix) => fix.lat))
    },
    30_000,
  )

  it('hides the whole-trail line and the dots of a hidden trail in dots mode', () => {
    const fixes = createLongTrail(20)
    const group = L.layerGroup()

    renderLeafletFallbackOverlays(group, {
      ...createEmptyOverlayInput(),
      trackingSnapshot: { devices: [], positions: [], breadcrumbs: fixes },
      hiddenBreadcrumbDeviceIds: ['long-trail-device'],
      trackingStyle: { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
      exactBreadcrumbDotState: {
        status: 'ready',
        missionId: 'mission-1',
        positions: fixes,
        totalPositionCount: fixes.length,
        pagePositionCount: fixes.length,
        fromTimestamp: fixes[0]!.timestamp,
        toTimestamp: fixes.at(-1)!.timestamp,
        hasEarlier: false,
        hasLater: false,
        earlierCursor: null,
        laterCursor: null,
      },
    })

    expect(group.getLayers()).toHaveLength(0)
  })

  it.each([
    { saved: null, diameter: 60, font: 16 },
    { saved: 8, diameter: 52, font: 8 },
    { saved: 28, diameter: 78, font: 28 },
  ])('draws the casualty with the same white-disc red-star symbol as MapLibre at $font [DON-368, DON-404]', ({ saved, diameter, font }) => {
    const group = L.layerGroup()
    renderLeafletFallbackOverlays(group, {
      trackingSnapshot: createTrackingSnapshot(),
      trackingVisible: false,
      breadcrumbsVisible: false,
      hiddenDeviceIds: [],
      hiddenBreadcrumbDeviceIds: [],
      markers: [{ ...createMarker(), id: 'casualty-1', type: 'casualty', name: 'Walker', label_size: saved }],
      markerTypeVisibility: { ipp_lkp: true, clue: true, hazard: true, casualty: true },
      hiddenMarkerIds: [],
      drawings: [],
      drawingTypeVisibility: {
        line: true, search_area: true, range_ring: true, bearing_line: true, search_sector: true, text_label: true,
      },
      hiddenDrawingIds: [],
      selectedDrawingId: null,
    })

    const casualty = group.getLayers().filter((layer): layer is L.Marker => layer instanceof L.Marker)
    expect(casualty).toHaveLength(1)
    const icon = casualty[0].options.icon as L.DivIcon
    expect(icon.options.html).toBe(getMarkerImageSvg('casualty'))
    expect(icon.options.iconSize).toEqual([diameter, diameter])
    expect(icon.options.iconAnchor).toEqual([diameter / 2, diameter / 2])
    const tooltip = casualty[0].getTooltip()
    expect(tooltip?.options.offset).toEqual([0, -diameter / 2])
    const label = tooltip?.getContent()
    expect(label).toBeInstanceOf(HTMLElement)
    expect((label as HTMLElement).textContent).toBe('Walker')
    expect((label as HTMLElement).style.fontSize).toBe(`${font}px`)
    expect(group.getLayers().some((layer) => layer instanceof L.CircleMarker)).toBe(false)
  })

  it('honours hidden device, marker, and drawing visibility inputs', () => {
    const group = L.layerGroup()
    const addLayer = vi.spyOn(group, 'addLayer')

    renderLeafletFallbackOverlays(group, {
      trackingSnapshot: createTrackingSnapshot(),
      trackingVisible: true,
      breadcrumbsVisible: true,
      hiddenDeviceIds: ['alpha'],
      hiddenBreadcrumbDeviceIds: ['alpha'],
      markers: [createMarker()],
      markerTypeVisibility: {
        ipp_lkp: false,
        clue: true,
        hazard: true,
        casualty: true,
      },
      hiddenMarkerIds: [],
      drawings: [createDrawing()],
      drawingTypeVisibility: {
        line: false,
        search_area: false,
        range_ring: false,
        bearing_line: false,
        search_sector: false,
        text_label: false,
      },
      hiddenDrawingIds: [],
      selectedDrawingId: null,
    })

    expect(addLayer).not.toHaveBeenCalled()
    expect(group.getLayers()).toHaveLength(0)
  })
})

function createTrackingSnapshot(): TrackingSnapshot {
  return {
    devices: [
      {
        id: 'device-alpha',
        mission_id: 'mission-1',
        device_id: 'alpha',
        name: 'Alpha Team',
        color: '#38BDF8',
        last_seen: '2026-05-31T10:00:00.000Z',
        status: 'online',
      },
    ],
    positions: [
      {
        id: 'position-alpha',
        mission_id: 'mission-1',
        device_id: 'alpha',
        name: 'Alpha Team',
        lat: 52.001,
        lon: -9.701,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        source: null,
        timestamp: '2026-05-31T10:00:00.000Z',
        data_origin: 'live',
        device_cache_stale: false,
      },
    ],
    breadcrumbs: [
      {
        id: 'breadcrumb-1',
        mission_id: 'mission-1',
        device_id: 'alpha',
        name: 'Alpha Team',
        lat: 52,
        lon: -9.7,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        source: null,
        timestamp: '2026-05-31T09:59:00.000Z',
        data_origin: 'live',
      },
      {
        id: 'breadcrumb-2',
        mission_id: 'mission-1',
        device_id: 'alpha',
        name: 'Alpha Team',
        lat: 52.001,
        lon: -9.701,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        source: null,
        timestamp: '2026-05-31T10:00:00.000Z',
        data_origin: 'live',
      },
    ],
  }
}

function createMarker(): Marker {
  return {
    id: 'marker-1',
    mission_id: 'mission-1',
    type: 'ipp_lkp',
    name: 'LKP',
    description: null,
    lat: 52.002,
    lon: -9.702,
    irish_grid_e: 490000,
    irish_grid_n: 590000,
    created_at: '2026-05-31T10:00:00.000Z',
    updated_at: '2026-05-31T10:00:00.000Z',
    display_order: 1,
    subject_category: null,
    clue_type: null,
    confidence: null,
    found_by: null,
    hazard_type: null,
    severity: null,
    condition: null,
    treatment: null,
    evacuation_priority: null,
    updated_by: null,
    coordinator_ids: null,
    attachment_path: null,
  }
}

function createDrawing(): Drawing {
  return {
    id: 'drawing-1',
    mission_id: 'mission-1',
    type: 'search_area',
    name: 'Sector Alpha',
    description: null,
    color: '#F59E0B',
    width: 2,
    distance_m: null,
    temporary_measure: null,
    label: 'Sector Alpha',
    display_order: 1,
    geometry_json: JSON.stringify({
      type: 'Polygon',
      coordinates: [[[-9.71, 52], [-9.7, 52.01], [-9.69, 52], [-9.71, 52]]],
    }),
    metadata_json: JSON.stringify({
      kind: 'search_area',
      team: null,
      status: 'Planned',
      poaPercent: null,
      terrain: null,
      notes: null,
      areaSqM: 100,
    }),
    created_at: '2026-05-31T10:00:00.000Z',
    updated_at: '2026-05-31T10:00:00.000Z',
  }
}

const LONG_TRAIL_LAT_STEP = 0.00001

/** One searcher walking due north, a fix every 3 s, no gap and no stop. */
function createLongTrail(count: number): NormalizedTrackingPosition[] {
  const startMs = Date.parse('2026-11-07T08:00:00.000Z')
  return Array.from({ length: count }, (_, index) => ({
    id: `long-fix-${index}`,
    device_id: 'long-trail-device',
    lat: 53.2 + index * LONG_TRAIL_LAT_STEP,
    lon: -6.3,
    altitude: null,
    speed: null,
    battery: null,
    accuracy: null,
    timestamp: new Date(startMs + (index + 1) * 3_000).toISOString(),
    source: 'traccar',
    data_origin: 'live',
    cache_age_seconds: null,
    device_cache_stale: false,
  }))
}

/** Overlay input with tracking visible and every other layer empty. */
function createEmptyOverlayInput(): Parameters<typeof renderLeafletFallbackOverlays>[1] {
  return {
    trackingSnapshot: { devices: [], positions: [], breadcrumbs: [] },
    trackingVisible: true,
    breadcrumbsVisible: true,
    hiddenDeviceIds: [],
    hiddenBreadcrumbDeviceIds: [],
    markers: [],
    markerTypeVisibility: { ipp_lkp: true, clue: true, hazard: true, casualty: true },
    hiddenMarkerIds: [],
    drawings: [],
    drawingTypeVisibility: {
      line: true,
      search_area: true,
      range_ring: true,
      bearing_line: true,
      search_sector: true,
      text_label: true,
    },
    hiddenDrawingIds: [],
    selectedDrawingId: null,
  }
}
