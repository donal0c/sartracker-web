import { describe, expect, it } from 'vitest'

import { resolveClickedMapTarget } from '../../src/features/map/map-click-target-resolver'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import type { Drawing, GpxTrackImport, Marker } from '../../src/infrastructure/mission-store/tauri-mission-store'

const projectingMap = {
  project: (input: { lng: number; lat: number } | [number, number]) => {
    const [lng, lat] = Array.isArray(input) ? input : [input.lng, input.lat]
    return { x: lng * 10, y: lat * 10 }
  },
  getLayer: () => undefined,
  queryRenderedFeatures: () => [],
} as never

describe('resolveClickedMapTarget — priority and outcomes', () => {
  it('only primary selection can pick a visible current dot inside a search area, below a marker [DON-386]', () => {
    const visibility = useLayerVisibilityStore.getInitialState()
    const map = {
      project: () => ({ x: 50, y: 50 }),
      getLayer: (id: string) => id === 'tracking-devices-circle' ? {} : undefined,
      queryRenderedFeatures: () => [
        { properties: { deviceId: 'old', featureKind: 'breadcrumb' } },
        { properties: { deviceId: 'current', featureKind: 'device' } },
      ],
    }
    const args = { map: map as never, point: { x: 50, y: 50 }, markers: [], drawings: [createPolygonDrawing('area')],
      gpxImports: [], visibility, includePeople: true }
    expect(resolveClickedMapTarget(args)).toMatchObject({ kind: 'person', id: 'current' })
    expect(resolveClickedMapTarget({ ...args, markers: [createMarker('safety', 5, 5)] }).kind).toBe('marker')
    expect(resolveClickedMapTarget({ ...args, includePeople: false }).kind).toBe('drawing')
    expect(resolveClickedMapTarget({ ...args, visibility: { ...visibility, hiddenDeviceIds: ['current'] } }).kind).toBe('drawing')
  })
  it('allows placement over drawings while guarding visible and hidden markers [DON-387]', () => {
    const visibility = useLayerVisibilityStore.getInitialState()
    const args = {
      map: projectingMap, point: { x: 50, y: 50 }, markers: [createMarker('clue', 5, 5)],
      drawings: [createPolygonDrawing('area')], gpxImports: [], visibility, intent: 'place-marker' as const,
    }
    expect(resolveClickedMapTarget({ ...args, markers: [] }).kind).toBe('empty')
    expect(resolveClickedMapTarget(args).kind).toBe('marker')
    const hidden = { ...args, visibility: { ...visibility, hiddenMarkerIds: ['clue'] } }
    expect(resolveClickedMapTarget(hidden).kind).toBe('hidden_evidence')
    expect(resolveClickedMapTarget({ ...hidden, intent: 'select' }).kind).toBe('drawing')
  })

  it('covers an enlarged casualty rim with stale layers and avoids duplicate creation when hidden [DON-404]', () => {
    const marker = { ...createMarker('subject', 5, 5), type: 'casualty' as const, label_size: 28 }
    const visibility = useLayerVisibilityStore.getInitialState()
    const args = { map: projectingMap, point: { x: 85, y: 50 }, markers: [marker], drawings: [], gpxImports: [], visibility }
    expect(resolveClickedMapTarget(args)).toMatchObject({ kind: 'marker', id: 'subject' })
    expect(resolveClickedMapTarget({ ...args, visibility: { ...visibility, hiddenMarkerIds: ['subject'] } }))
      .toMatchObject({ kind: 'hidden_evidence', id: null })
    expect(resolveClickedMapTarget({ ...args, markers: [{ ...marker, label_size: 16 }] }).kind).toBe('empty')
  })

  it('preserves adjacent targets in transparent star corners without losing label clicks [DON-404]', () => {
    const marker = { ...createMarker('subject', 5, 5), type: 'casualty' as const, label_size: 28 }
    const map = {
      project: (input: { lng: number; lat: number } | [number, number]) => {
        const [lng, lat] = Array.isArray(input) ? input : [input.lng, input.lat]
        return { x: lng * 10, y: lat * 10 }
      },
      getLayer: () => ({}),
      queryRenderedFeatures: (_point: number[], { layers }: { layers: string[] }) => [
        { layer: { id: 'mission-markers-symbol-casualty' }, properties: { markerId: 'subject' } },
        { layer: { id: 'mission-markers-symbol-clue' }, properties: { markerId: 'clue' } },
      ].filter(f => layers.includes(f.layer.id)),
    }
    const args = { map: map as never, point: { x: 85, y: 85 }, markers: [marker, createMarker('clue', 8.5, 8.5)],
      drawings: [], gpxImports: [], visibility: useLayerVisibilityStore.getInitialState() }
    expect(resolveClickedMapTarget(args).id).toBe('clue')
    expect(resolveClickedMapTarget({ ...args, markers: [marker], drawings: [createPointDrawing('label', [8.5, 8.5])] }).id).toBe('label')
    map.queryRenderedFeatures = () => [{ layer: { id: 'mission-markers-label-casualty' }, properties: { markerId: 'subject' } }]
    expect(resolveClickedMapTarget({ ...args, point: { x: 50, y: 109 } }).id).toBe('subject')
  })

  it('AUD-07 excludes hidden stored evidence from fallback selection without deleting it', () => {
    const markers = [createMarker('hidden-clue', 5, 5)]
    const drawings = [createPolygonDrawing('hidden-area')]
    const visibility = { ...useLayerVisibilityStore.getState(), hiddenMarkerIds: ['hidden-clue'], hiddenDrawingIds: ['hidden-area'] }
    const args = { map: projectingMap, point: { x: 50, y: 50 }, markers, drawings, gpxImports: [], visibility }
    expect(resolveClickedMapTarget(args)).toMatchObject({ kind: 'hidden_evidence', id: null })
    expect(markers).toHaveLength(1)
    expect(drawings).toHaveLength(1)
    expect(resolveClickedMapTarget({ ...args, visibility: useLayerVisibilityStore.getState() }).id).toBe('hidden-clue')
  })
  it('returns "empty" when no marker, drawing, or GPX track is near the click', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 9999, y: 9999 },
      markers: [createMarker('marker-1', -9.7, 52)],
      drawings: [createPointDrawing('label-1', [10, 10])],
      gpxImports: [createMultiLineImport('track-1', [[[10, 10], [12, 12]]])],
    })

    expect(result).toEqual({ kind: 'empty', id: null, gpxNearbyImportId: null })
  })

  it('selects a marker when a marker is alone near the click', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 100, y: 120 },
      markers: [createMarker('marker-1', 10, 12)],
      drawings: [],
      gpxImports: [],
    })

    expect(result).toEqual({ kind: 'marker', id: 'marker-1', gpxNearbyImportId: null })
  })

  it('selects a drawing when a drawing is alone near the click', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 100, y: 100 },
      markers: [],
      drawings: [createPointDrawing('drawing-1', [10, 10])],
      gpxImports: [],
    })

    expect(result).toEqual({ kind: 'drawing', id: 'drawing-1', gpxNearbyImportId: null })
  })

  it('prefers the marker when a marker sits inside a polygon drawing (headline bug fix)', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 50, y: 50 },
      markers: [createMarker('marker-inside', 5, 5)],
      drawings: [createPolygonDrawing('search-area-1')],
      gpxImports: [],
    })

    expect(result.kind).toBe('marker')
    expect(result.id).toBe('marker-inside')
  })

  it('prefers the marker when a marker sits next to a line drawing', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [createMarker('marker-near-line', 11, 11)],
      drawings: [createLineDrawing('line-1', [[10, 10], [12, 12]])],
      gpxImports: [],
    })

    expect(result.kind).toBe('marker')
    expect(result.id).toBe('marker-near-line')
  })

  it('selects the drawing when it is the only feature within the marker pick radius', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [createMarker('marker-far', 30, 30)],
      drawings: [createLineDrawing('line-1', [[10, 10], [12, 12]])],
      gpxImports: [],
    })

    expect(result.kind).toBe('drawing')
    expect(result.id).toBe('line-1')
  })

  it('does not let GPX outrank a marker', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [createMarker('marker-near', 11, 11)],
      drawings: [],
      gpxImports: [createMultiLineImport('track-1', [[[10, 11], [12, 11]]])],
    })

    expect(result.kind).toBe('marker')
    expect(result.id).toBe('marker-near')
  })

  it('does not let GPX outrank a drawing', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [],
      drawings: [createLineDrawing('drawing-line', [[10, 11], [12, 11]])],
      gpxImports: [createMultiLineImport('track-1', [[[10, 11], [12, 11]]])],
    })

    expect(result.kind).toBe('drawing')
    expect(result.id).toBe('drawing-line')
  })

  it('reports "empty" with a soft GPX signal when only a GPX track is near the click', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [],
      drawings: [],
      gpxImports: [createMultiLineImport('track-1', [[[10, 11], [12, 11]]])],
    })

    expect(result).toEqual({
      kind: 'empty',
      id: null,
      gpxNearbyImportId: 'track-1',
    })
  })

  it('still surfaces the GPX soft signal when a marker is selected nearby', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 110, y: 110 },
      markers: [createMarker('marker-near', 11, 11)],
      drawings: [],
      gpxImports: [createMultiLineImport('track-1', [[[10, 11], [12, 11]]])],
    })

    expect(result.kind).toBe('marker')
    expect(result.gpxNearbyImportId).toBe('track-1')
  })

  it('uses the rendered feature id from queryRenderedFeatures when one is provided for drawings', () => {
    const map = {
      project: (input: { lng: number; lat: number } | [number, number]) => {
        const [lng, lat] = Array.isArray(input) ? input : [input.lng, input.lat]
        return { x: lng * 10, y: lat * 10 }
      },
      getLayer: (id: string) => (id === 'mission-drawings-fill' ? {} : undefined),
      queryRenderedFeatures: () => [
        { properties: { drawingId: 'rendered-drawing' } } as never,
      ],
    } as never

    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map,
      point: { x: 50, y: 50 },
      markers: [],
      drawings: [createPolygonDrawing('search-area-1'), createPointDrawing('rendered-drawing', [80, 80])],
      gpxImports: [],
    })

    expect(result.kind).toBe('drawing')
    expect(result.id).toBe('rendered-drawing')
  })

  it('uses the rendered feature id from queryRenderedFeatures when one is provided for markers', () => {
    const map = {
      project: (input: { lng: number; lat: number } | [number, number]) => {
        const [lng, lat] = Array.isArray(input) ? input : [input.lng, input.lat]
        return { x: lng * 10, y: lat * 10 }
      },
      getLayer: (id: string) => (id === 'mission-markers-hitbox' ? {} : undefined),
      queryRenderedFeatures: () => [
        { properties: { markerId: 'rendered-marker' } } as never,
      ],
    } as never

    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map,
      point: { x: 100, y: 120 },
      markers: [createMarker('fallback-marker', 10, 12), createMarker('rendered-marker', 80, 80)],
      drawings: [],
      gpxImports: [],
    })

    expect(result.kind).toBe('marker')
    expect(result.id).toBe('rendered-marker')
  })

  it('tolerates malformed drawing geometry without throwing', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 100, y: 100 },
      markers: [],
      drawings: [
        { ...createPointDrawing('broken', [10, 10]), geometry_json: '{not-json' },
      ],
      gpxImports: [],
    })

    expect(result).toEqual({ kind: 'empty', id: null, gpxNearbyImportId: null })
  })

  it('tolerates malformed GPX geometry without throwing', () => {
    const result = resolveClickedMapTarget({
      visibility: useLayerVisibilityStore.getInitialState(),
      map: projectingMap,
      point: { x: 100, y: 100 },
      markers: [],
      drawings: [],
      gpxImports: [
        { ...createMultiLineImport('broken', [[[10, 10], [12, 12]]]), geometry_json: '{not-json' },
      ],
    })

    expect(result).toEqual({ kind: 'empty', id: null, gpxNearbyImportId: null })
  })
})

function createMarker(id: string, lon: number, lat: number): Marker {
  return {
    id,
    mission_id: 'mission-1',
    type: 'clue',
    name: id,
    description: null,
    lat,
    lon,
    irish_grid_e: 0,
    irish_grid_n: 0,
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
    display_order: 1,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}

function createPointDrawing(id: string, coordinates: [number, number]): Drawing {
  return {
    id,
    mission_id: 'mission-1',
    type: 'text_label',
    name: id,
    description: null,
    color: '#ffffff',
    width: null,
    distance_m: null,
    temporary_measure: false,
    label: id,
    display_order: 1,
    geometry_json: JSON.stringify({ type: 'Point', coordinates }),
    metadata_json: null,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}

function createLineDrawing(id: string, coordinates: ReadonlyArray<[number, number]>): Drawing {
  return {
    id,
    mission_id: 'mission-1',
    type: 'line',
    name: id,
    description: null,
    color: '#ffffff',
    width: 2,
    distance_m: null,
    temporary_measure: false,
    label: null,
    display_order: 1,
    geometry_json: JSON.stringify({ type: 'LineString', coordinates }),
    metadata_json: null,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}

function createPolygonDrawing(id: string): Drawing {
  return {
    id,
    mission_id: 'mission-1',
    type: 'search_area',
    name: id,
    description: null,
    color: '#ffffff',
    width: null,
    distance_m: null,
    temporary_measure: false,
    label: null,
    display_order: 1,
    geometry_json: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
          [0, 0],
        ],
      ],
    }),
    metadata_json: null,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}

function createMultiLineImport(
  id: string,
  lineStrings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
): GpxTrackImport {
  return {
    id,
    mission_id: 'mission-1',
    source_path: `/tmp/${id}.gpx`,
    file_name: `${id}.gpx`,
    display_name: id,
    geometry_json: JSON.stringify({
      type: 'MultiLineString',
      coordinates: lineStrings.map((line) => line.map(([lng, lat]) => [lng, lat])),
    }),
    metadata_json: null,
    imported_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}
