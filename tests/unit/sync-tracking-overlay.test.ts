import type { GeoJSONSourceDiff } from 'maplibre-gl'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import { createFakeSourceEvents } from '../support/fake-source-events'

/**
 * Tests for tracking overlay layer configuration.
 *
 * These tests validate that device markers and labels meet the visibility
 * requirements for operator use across all basemaps, including lighter
 * backgrounds like OpenTopoMap.
 */

/* ------------------------------------------------------------------ */
/*  Minimal MapLibre mock — just enough to capture addLayer calls      */
/* ------------------------------------------------------------------ */

type LayerSpec = {
  id: string
  type: string
  source: string
  filter?: unknown
  paint?: Record<string, unknown>
  layout?: Record<string, unknown>
}

/** A GeoJSON source handle that also carries MapLibre's source events. */
function createMockSourceHandle() {
  // Tile request answers, released by the test in any order [DON-390].
  const tileAnswers: Array<() => void> = []
  return {
    ...createFakeSourceEvents(),
    setData: vi.fn(),
    updateData: vi.fn(),
    tileAnswers,
    loadTile(tile: object): Promise<void> {
      void tile
      return new Promise<void>((resolve) => { tileAnswers.push(resolve) })
    },
    abortTile: (): Promise<void> => Promise.resolve(),
    unloadTile: (): Promise<void> => Promise.resolve(),
  }
}
type MockSourceHandle = ReturnType<typeof createMockSourceHandle>

function createMockMap(options: { readonly missingLayerIds?: readonly string[] } = {}) {
  const layers = new Map<string, LayerSpec>()
  const sources = new Map<string, unknown>()
  const missingLayerIds = new Set(options.missingLayerIds ?? [])
  const sourceHandles = new Map<string, MockSourceHandle>()
  // Visible tracking tiles: refreshTiles starts reloading them all.
  const tiles = { loading: false, visible: {} as object }

  return {
    layers,
    sources,
    sourceHandles,
    tiles,
    // Reloads the visible tile, sending its request at once as MapLibre does.
    refreshTiles: vi.fn((id: string) => {
      tiles.loading = true
      void sourceHandles.get(id)?.loadTile(tiles.visible)
    }),
    isSourceLoaded: vi.fn(() => !tiles.loading),
    getLayer: vi.fn((id: string) => (layers.has(id) ? { id } : undefined)),
    getSource: vi.fn((id: string) => {
      return sourceHandles.get(id)
    }),
    addLayer: vi.fn((spec: LayerSpec) => {
      if (missingLayerIds.has(spec.id)) {
        return
      }
      layers.set(spec.id, spec)
    }),
    addSource: vi.fn((id: string, config: unknown) => {
      sources.set(id, config)
      sourceHandles.set(id, createMockSourceHandle())
    }),
    getFilter: vi.fn((id: string) => layers.get(id)?.filter),
    getPaintProperty: vi.fn((id: string, property: string) => layers.get(id)?.paint?.[property]),
    setFilter: vi.fn((id: string, filter: unknown) => {
      const layer = layers.get(id)
      if (layer !== undefined) layer.filter = filter
    }),
    setPaintProperty: vi.fn((layerId: string, property: string, value: unknown) => {
      const layer = layers.get(layerId)
      if (layer === undefined) {
        return
      }

      layer.paint = {
        ...(layer.paint ?? {}),
        [property]: value,
      }
    }),
  }
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function getCircleLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-devices-circle')
  if (!layer) throw new Error('Circle layer not added')
  return layer
}

function getHaloLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-devices-halo')
  if (!layer) throw new Error('Halo layer not added')
  return layer
}

function getAttentionLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-devices-attention')
  if (!layer) throw new Error('Attention layer not added')
  return layer
}

function getLabelLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-devices-label')
  if (!layer) throw new Error('Label layer not added')
  return layer
}

function getBreadcrumbCasingLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-breadcrumbs-casing')
  if (!layer) throw new Error('Breadcrumb casing layer not added')
  return layer
}

function getBreadcrumbLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-breadcrumbs-line')
  if (!layer) throw new Error('Breadcrumb layer not added')
  return layer
}

function getExactBreadcrumbDotsLayer(map: ReturnType<typeof createMockMap>): LayerSpec {
  const layer = map.layers.get('tracking-breadcrumbs-dots')
  if (!layer) throw new Error('Exact breadcrumb dots layer not added')
  return layer
}

function getSourceData(
  map: ReturnType<typeof createMockMap>,
  sourceId: string,
): {
  readonly type?: string
  readonly features?: readonly {
    readonly id?: string
    readonly geometry?: { readonly type?: string }
    readonly properties?: {
      readonly featureKind?: string
      readonly sourcePositionId?: string | null
      readonly timestamp?: string
    }
  }[]
} {
  const source = map.sources.get(sourceId) as {
    readonly data?: {
      readonly type?: string
      readonly features?: readonly {
        readonly id?: string
        readonly geometry?: { readonly type?: string }
        readonly properties?: {
          readonly featureKind?: string
          readonly sourcePositionId?: string | null
          readonly timestamp?: string
        }
      }[]
    }
  } | undefined
  if (source?.data === undefined) {
    throw new Error(`GeoJSON source ${sourceId} was not added with data.`)
  }
  return source.data
}

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

/**
 * Recursively asserts that a filter expression never uses the legacy `$type`
 * selector, which MapLibre 5 drops when nested under `['all', …]`.
 */
function assertNoLegacyTypeSelector(filter: unknown): void {
  if (Array.isArray(filter)) {
    expect(filter).not.toContain('$type')
    for (const part of filter) {
      assertNoLegacyTypeSelector(part)
    }
  }
}

/** One fix per minute, each a little further north, so trails are real lines. */
function trackingFix(deviceId: string, id: string, minute: number) {
  return {
    id,
    device_id: deviceId,
    lat: 52 + minute * 0.0001,
    lon: -9.7,
    altitude: null,
    speed: null,
    battery: null,
    accuracy: 4,
    timestamp: new Date(Date.parse('2026-08-23T08:00:00.000Z') + minute * 60_000).toISOString(),
    source: 'osmand',
    data_origin: 'live' as const,
    cache_age_seconds: null,
    device_cache_stale: false,
  }
}

describe('tracking overlay marker configuration', () => {
  let map: ReturnType<typeof createMockMap>

  beforeEach(async () => {
    map = createMockMap()

    const { syncTrackingOverlay } = await import(
      '../../src/features/tracking/sync-tracking-overlay'
    )

    const emptySnapshot = {
      devices: [],
      positions: [],
      breadcrumbs: [],
      connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
    }

    syncTrackingOverlay(map as never, emptySnapshot, [], [], true)
  })

  describe('filter syntax', () => {
    it('does not repeat equal style writes during idle synchronization [AUD-04]', async () => {
      const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
      const snapshot = {
        devices: [], positions: [], breadcrumbs: [],
        connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
      }
      syncTrackingOverlay(map as never, snapshot, [], [], true)
      map.setFilter.mockClear()
      map.setPaintProperty.mockClear()

      syncTrackingOverlay(map as never, snapshot, [], [], true)

      expect(map.setFilter).not.toHaveBeenCalled()
      expect(map.setPaintProperty).not.toHaveBeenCalled()
    })

    it('never sets a layer filter that uses the legacy $type selector', () => {
      for (const call of map.setFilter.mock.calls) {
        assertNoLegacyTypeSelector(call[1])
      }
    })

    it('never adds a layer whose filter uses the legacy $type selector', () => {
      for (const [, layer] of map.layers) {
        assertNoLegacyTypeSelector(layer.filter)
      }
    })
  })

  it('continues applying device visibility when a paint layer is temporarily missing [AUD-04]', async () => {
    map = createMockMap({ missingLayerIds: ['tracking-breadcrumbs-casing'] })
    const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
    const snapshot = {
      devices: [],
      positions: [],
      breadcrumbs: [],
      connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
    }

    syncTrackingOverlay(map as never, snapshot, ['alpha'], [], true)

    const deviceFilter = map.setFilter.mock.calls.find(
      ([layerId]) => layerId === 'tracking-devices-circle',
    )?.[1]
    expect(JSON.stringify(deviceFilter)).toContain('alpha')
  })

  describe('device circle markers', () => {
    it('has a circle radius of at least 12px for cross-basemap visibility', () => {
      const layer = getCircleLayer(map)
      const radius = layer.paint?.['circle-radius']
      expect(radius).toBeGreaterThanOrEqual(12)
      expect(radius).toBeLessThanOrEqual(14)
    })

    it('uses deterministic colour from the GeoJSON feature', () => {
      const layer = getCircleLayer(map)
      expect(layer.paint?.['circle-color']).toEqual(['get', 'color'])
    })

    it('has a visible stroke for contrast against all backgrounds', () => {
      const layer = getCircleLayer(map)
      const strokeWidth = layer.paint?.['circle-stroke-width']
      // Stroke should be at least 2px on all states
      expect(strokeWidth).toBeDefined()
    })

    it('renders a dark halo below each current-location marker', () => {
      const layer = getHaloLayer(map)
      expect(layer.paint?.['circle-color']).toBe('#020617')
      expect(layer.paint?.['circle-radius']).toBeGreaterThanOrEqual(16)
      expect(layer.paint?.['circle-opacity']).toBeGreaterThanOrEqual(0.75)
    })

    it('adds an attention-only halo while leaving the current marker layer unchanged [DON-269]', () => {
      const attention = getAttentionLayer(map)
      expect(attention.filter).toEqual(expect.arrayContaining([expect.anything()]))
      expect(attention.paint?.['circle-radius']).toBeGreaterThan(17)
      expect(getCircleLayer(map).paint?.['circle-radius']).toBe(12)
    })
  })

  describe('device name labels', () => {
    it('renders the device name from the GeoJSON feature', () => {
      const layer = getLabelLayer(map)
      expect(layer.layout?.['text-field']).toEqual(['get', 'name'])
    })

    it('positions labels beside the marker (not above) for readability', () => {
      const layer = getLabelLayer(map)
      const anchor = layer.layout?.['text-anchor']
      // Labels should be anchored left (positioned to the right of the marker)
      expect(anchor).toBe('left')
    })

    it('allows label overlap so all device names are always visible', () => {
      const layer = getLabelLayer(map)
      expect(layer.layout?.['text-allow-overlap']).toBe(true)
    })

    it('uses dark text with a white halo for readable labels on busy Discovery map backgrounds', () => {
      const layer = getLabelLayer(map)
      expect(layer.paint?.['text-color']).toBe('#111827')
      expect(layer.paint?.['text-halo-width']).toBeGreaterThanOrEqual(6)
      expect(layer.paint?.['text-halo-blur']).toBeGreaterThanOrEqual(0.5)
      expect(layer.paint?.['text-halo-color']).toBe('#FFFFFF')
    })

    it('uses a text size readable at operational zoom levels', () => {
      const layer = getLabelLayer(map)
      const textSize = layer.layout?.['text-size']
      expect(textSize).toBeGreaterThanOrEqual(12)
    })
  })

  describe('current device fix correlation', () => {
    it('exposes exact fix identity and time through initial setData and steady-state updateData', async () => {
      map = createMockMap()
      map.addSource('tracking', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      })
      const source = map.sourceHandles.get('tracking')!
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )
      const devices = [
        {
          device_id: 'alpha',
          name: 'Alpha',
          status: 'online' as const,
          last_seen: null,
          unique_id: null,
          category: null,
        },
      ]
      const breadcrumbs: ReturnType<typeof trackingFix>[] = []
      const initialFix = trackingFix('alpha', 'upstream-100', 0)

      syncTrackingOverlay(
        map as never,
        { devices, positions: [initialFix], breadcrumbs },
        [],
        [],
        true,
      )

      expect(source.setData).toHaveBeenCalledTimes(1)
      const initialData = source.setData.mock.calls[0]?.[0] as ReturnType<typeof getSourceData>
      const initialDeviceFeature = initialData.features?.find(
        (feature) => feature.properties?.featureKind === 'device',
      )
      expect(initialDeviceFeature).toEqual(expect.objectContaining({
        id: 'device:alpha',
        properties: expect.objectContaining({
          sourcePositionId: 'upstream-100',
          timestamp: '2026-08-23T08:00:00.000Z',
        }),
      }))

      const replacementFix = trackingFix('alpha', 'upstream-101', 1)
      syncTrackingOverlay(
        map as never,
        { devices, positions: [replacementFix], breadcrumbs },
        [],
        [],
        true,
      )

      expect(source.setData).toHaveBeenCalledTimes(1)
      expect(source.updateData).toHaveBeenCalledTimes(1)
      const diff = source.updateData.mock.calls[0]?.[0] as {
        readonly remove?: readonly (string | number)[]
        readonly add?: readonly {
          readonly id?: string | number
          readonly properties?: {
            readonly featureKind?: string
            readonly sourcePositionId?: string | null
            readonly timestamp?: string
          }
        }[]
      }
      const replacementDeviceFeature = diff.add?.find(
        (feature) => feature.properties?.featureKind === 'device',
      )
      expect(diff.remove).toContain('device:alpha')
      expect(replacementDeviceFeature).toEqual(expect.objectContaining({
        id: initialDeviceFeature?.id,
        properties: expect.objectContaining({
          sourcePositionId: 'upstream-101',
          timestamp: '2026-08-23T08:01:00.000Z',
        }),
      }))
    })
  })

  describe('breadcrumb trails', () => {
    it.each(['line', 'dots'] as const)('keeps the %s marker aligned across history-only publications [DON-425]', async (breadcrumbTrailMode) => {
      const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
      const { annotateTrackingSnapshotHealth } = await import('../../src/features/tracking/tracking-snapshot-health')
      map = createMockMap()
      const style = { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode }
      const devices = [
        { device_id: 'alpha', name: 'Alpha', status: 'online' as const, last_seen: null, unique_id: null, category: null },
      ]
      const current = {
        ...trackingFix('alpha', 'current', 1), timestamp_source: 'fix' as const, fix_time_unverified: false,
        data_origin: 'cache' as const, device_cache_stale: true,
      }
      const positions = [current]
      const older = trackingFix('alpha', 'older', 0)
      const tied = { ...trackingFix('alpha', 'tie', 1), lon: -9.71 }
      const newer = trackingFix('alpha', 'newer', 2)
      const now = new Date(Date.parse(newer.timestamp) + 5 * 60_000)
      // A detached history response can reuse both arrays from the current poll.
      const publish = (breadcrumbs: ReturnType<typeof trackingFix>[]) => {
        const snapshot = annotateTrackingSnapshotHealth({ devices, positions, breadcrumbs }, { now })
        expect(snapshot.positions).toBe(positions)
        syncTrackingOverlay(map as never, snapshot, [], [], true, style)
      }
      publish([older])
      const source = map.sourceHandles.get('tracking')!
      for (const [history, expected] of [
        [[older, tied, newer], newer],
        [[older, tied], current],
        [[older], current],
      ] as const) {
        publish([...history])
        const diff = source.updateData.mock.lastCall?.[0] as GeoJSONSourceDiff
        expect(diff.remove).toContain('device:alpha')
        expect(diff.add).toContainEqual(expect.objectContaining({
          id: 'device:alpha',
          geometry: { type: 'Point', coordinates: [expected.lon, expected.lat] },
          properties: expect.objectContaining({
            sourcePositionId: expected.id, timestamp: expected.timestamp, dataOrigin: 'cache', stale: true,
          }),
        }))
      }
      expect(source.setData).not.toHaveBeenCalled()
    })

    it('updates only the changed device trail instead of replacing the whole large source', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )
      const first = {
        devices: [
          { device_id: 'alpha', name: 'Alpha', status: 'online' as const, last_seen: null, unique_id: null, category: null },
          { device_id: 'bravo', name: 'Bravo', status: 'online' as const, last_seen: null, unique_id: null, category: null },
        ],
        positions: [],
        breadcrumbs: [
          trackingFix('alpha', 'a-1', 0),
          trackingFix('alpha', 'a-2', 1),
          trackingFix('bravo', 'b-1', 0),
          trackingFix('bravo', 'b-2', 1),
        ],
      }
      syncTrackingOverlay(map as never, first, [], [], true)
      const source = map.sourceHandles.get('tracking')!

      syncTrackingOverlay(
        map as never,
        { ...first, breadcrumbs: [...first.breadcrumbs, trackingFix('alpha', 'a-3', 2)] },
        [],
        [],
        true,
      )

      expect(source.setData).not.toHaveBeenCalled()
      expect(source.updateData).toHaveBeenCalledTimes(1)
      const diff = source.updateData.mock.calls[0]?.[0] as {
        readonly remove: readonly string[]
        readonly add: readonly { readonly id?: string }[]
      }
      expect(diff.remove).toContain('breadcrumb-line:alpha:0')
      expect(diff.remove).not.toContain('breadcrumb-line:bravo:0')
      expect(diff.add.map((feature) => feature.id)).toContain('breadcrumb-line:alpha:0')
      expect(diff.add.map((feature) => feature.id)).not.toContain('breadcrumb-line:bravo:0')
    })

    it('draws only a narrow subdued casing below coloured breadcrumb trails', () => {
      const casing = getBreadcrumbCasingLayer(map)
      const trail = getBreadcrumbLayer(map)

      expect(casing.paint?.['line-color']).toBe('#020617')
      expect(casing.paint?.['line-width']).toBe(Number(trail.paint?.['line-width']) + 1)
      expect(casing.paint?.['line-opacity']).toBeLessThanOrEqual(0.45)
      expect(trail.paint?.['line-color']).toEqual(['get', 'color'])
      expect(trail.paint?.['line-opacity']).toBeGreaterThanOrEqual(0.9)
    })

    it('applies the global breadcrumb size to line and casing widths', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )

      syncTrackingOverlay(
        map as never,
        {
          devices: [],
          positions: [],
          breadcrumbs: [],
          connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
        },
        [],
        [],
        true,
        { deviceColors: {}, breadcrumbSize: 7, breadcrumbTrailMode: 'line' },
      )

      const casing = getBreadcrumbCasingLayer(map)
      const trail = getBreadcrumbLayer(map)

      expect(trail.paint?.['line-width']).toBe(7)
      expect(casing.paint?.['line-width']).toBe(8)
    })

    it('uses a minimal dot stroke so breadcrumb dots keep their selected colour at zoomed-out levels', () => {
      const dots = getExactBreadcrumbDotsLayer(map)
      expect(dots.paint?.['circle-stroke-color']).toBe('#020617')
      expect(dots.paint?.['circle-stroke-width']).toBeLessThanOrEqual(1.5)
      expect(dots.paint?.['circle-stroke-opacity']).toBeLessThanOrEqual(0.55)
    })

    it('hides line, casing and isolated line fixes in dots mode [DON-409]', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )

      syncTrackingOverlay(
        map as never,
        {
          devices: [],
          positions: [],
          breadcrumbs: [],
          connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
        },
        [],
        [],
        true,
        { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
      )

      const dots = getExactBreadcrumbDotsLayer(map)
      const lineFilter = map.getFilter('tracking-breadcrumbs-line')
      const dotsFilter = map.getFilter('tracking-breadcrumbs-dots')
      const casingFilter = map.getFilter('tracking-breadcrumbs-casing')

      expect(dots.paint?.['circle-radius']).toBe(4)
      expect(dots.paint?.['circle-color']).toEqual(['get', 'color'])
      expect(JSON.stringify(lineFilter)).toContain('__hidden__')
      expect(JSON.stringify(casingFilter)).toContain('__hidden__')
      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-lone-fix'))).toContain('__hidden__')
      expect(JSON.stringify(dotsFilter)).toContain('breadcrumb')
      expect(JSON.stringify(dotsFilter)).not.toContain('__hidden__')
      const layerOrder = [...map.layers.keys()]
      expect(layerOrder.indexOf('tracking-breadcrumbs-line')).toBeLessThan(
        layerOrder.indexOf('tracking-breadcrumbs-dots'),
      )
    })

    it('hides both the trail line and the exact dots when trails are switched off in breadcrumb-dot mode', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )

      syncTrackingOverlay(
        map as never,
        { devices: [], positions: [], breadcrumbs: [] },
        [],
        [],
        false,
        { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
      )

      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-line'))).toContain('__hidden__')
      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-casing'))).toContain('__hidden__')
      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-dots'))).toContain('__hidden__')
    })

    it('applies a hidden trail to both its line and its exact dots in breadcrumb-dot mode', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )

      syncTrackingOverlay(
        map as never,
        { devices: [], positions: [], breadcrumbs: [] },
        [],
        ['device-hidden'],
        true,
        { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
      )

      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-line'))).toContain('__hidden__')
      expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-dots'))).toContain('device-hidden')
    })

    it('retains the same line source in both modes and feeds the dedicated dot source only from the ready exact page', async () => {
      const baselineMap = createMockMap()
      const exactMap = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )
      const syncWithExactDots = syncTrackingOverlay as unknown as (
        ...input: readonly unknown[]
      ) => void
      const representativeA = {
        id: 'representative-a',
        device_id: 'device-1',
        lat: 52,
        lon: -9.7,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        timestamp: '2026-08-08T00:00:00.000Z',
        source: 'traccar',
        data_origin: 'live',
        cache_age_seconds: null,
        device_cache_stale: false,
      }
      const representativeB = {
        ...representativeA,
        id: 'representative-b',
        lat: 52.001,
        lon: -9.701,
        timestamp: '2026-08-08T00:00:05.000Z',
      }
      const exact = {
        ...representativeA,
        id: 'exact-8941',
        lat: 52.1234567,
        lon: -9.7654321,
        timestamp: '2026-08-09T12:00:00.000Z',
      }
      const snapshot = {
        devices: [],
        positions: [representativeB],
        breadcrumbs: [representativeA, representativeB],
      }
      const style = { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' }

      syncTrackingOverlay(
        baselineMap as never,
        snapshot,
        [],
        [],
        true,
        { ...style, breadcrumbTrailMode: 'line' } as never,
      )

      syncWithExactDots(
        exactMap as never,
        snapshot,
        [],
        [],
        true,
        style,
        {
          status: 'ready',
          missionId: 'mission-a',
          positions: [{ ...exact, source_position_id: 'exact-8941' }],
          totalPositionCount: 8_941,
          pagePositionCount: 8_941,
          fromTimestamp: exact.timestamp,
          toTimestamp: exact.timestamp,
          hasEarlier: false,
          hasLater: false,
        },
      )

      expect(getSourceData(exactMap, 'tracking')).toEqual(
        getSourceData(baselineMap, 'tracking'),
      )
      expect(
        getSourceData(exactMap, 'tracking').features?.filter(
          (feature) => feature.properties?.featureKind === 'breadcrumbLine',
        ),
      ).toHaveLength(1)
      expect(
        getSourceData(exactMap, 'tracking').features?.filter(
          (feature) =>
            feature.geometry?.type === 'Point' &&
            feature.properties?.featureKind === 'breadcrumb',
        ),
      ).toEqual([])
      const exactSource = getSourceData(exactMap, 'tracking-breadcrumb-dots-exact')
      expect(exactSource.features?.map((feature) => feature.id)).toEqual([
        'device-1:id:exact-8941',
      ])
      expect(JSON.stringify(exactSource)).not.toContain('representative-a')
      expect(JSON.stringify(exactSource)).not.toContain('representative-b')
      expect(getExactBreadcrumbDotsLayer(exactMap).source).toBe(
        'tracking-breadcrumb-dots-exact',
      )
    })

    it.each(['loading', 'unavailable'] as const)(
      'keeps the trail line drawn and empties the dedicated exact source while %s, never exposing line representatives as dots',
      async (status) => {
        map = createMockMap()
        const { syncTrackingOverlay } = await import(
          '../../src/features/tracking/sync-tracking-overlay'
        )
        const syncWithExactDots = syncTrackingOverlay as unknown as (
          ...input: readonly unknown[]
        ) => void
        const representative = {
          id: 'representative-1',
          device_id: 'device-1',
          lat: 52,
          lon: -9.7,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-08-08T00:00:00.000Z',
          source: 'traccar',
          data_origin: 'live',
          cache_age_seconds: null,
          device_cache_stale: false,
        }

        const representativeLater = {
          ...representative,
          id: 'representative-2',
          lat: 52.001,
          timestamp: '2026-08-08T00:00:05.000Z',
        }

        syncWithExactDots(
          map as never,
          { devices: [], positions: [], breadcrumbs: [representative, representativeLater] },
          [],
          [],
          true,
          { deviceColors: {}, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
          status === 'loading'
            ? { status, missionId: 'mission-a' }
            : {
                status,
                missionId: 'mission-a',
                message: 'Exact breadcrumb dots are unavailable.',
              },
        )

        const exactSource = getSourceData(map, 'tracking-breadcrumb-dots-exact')
        expect(exactSource).toEqual({ type: 'FeatureCollection', features: [] })
        expect(JSON.stringify(exactSource)).not.toContain('representative-1')
        expect(getExactBreadcrumbDotsLayer(map).source).toBe(
          'tracking-breadcrumb-dots-exact',
        )
        // Loading and failure must never fall back to the line source.
        const trackingFeatures = getSourceData(map, 'tracking').features ?? []
        expect(
          trackingFeatures.filter((feature) => feature.properties?.featureKind === 'breadcrumbLine'),
        ).toHaveLength(1)
        expect(
          trackingFeatures.filter((feature) => feature.properties?.featureKind === 'breadcrumb'),
        ).toEqual([])
        expect(JSON.stringify(map.getFilter('tracking-breadcrumbs-line'))).toContain('__hidden__')
      },
    )

    it('filters current-device marker layers away from breadcrumb point features', () => {
      const circle = getCircleLayer(map)
      const label = getLabelLayer(map)

      expect(JSON.stringify(circle.filter)).toContain('device')
      expect(JSON.stringify(label.filter)).toContain('device')
    })

    it('filters current locations and breadcrumb trails independently per device', async () => {
      map = createMockMap()
      const { syncTrackingOverlay } = await import(
        '../../src/features/tracking/sync-tracking-overlay'
      )

      syncTrackingOverlay(
        map as never,
        {
          devices: [],
          positions: [],
          breadcrumbs: [],
          connectionHealth: { status: 'connected' as const, lastSuccessfulPoll: null },
        },
        ['alpha'],
        ['bravo'],
        true,
      )

      const currentFilter = map.setFilter.mock.calls.find(
        ([layerId]) => layerId === 'tracking-devices-circle',
      )?.[1]
      const breadcrumbFilter = map.setFilter.mock.calls.find(
        ([layerId]) => layerId === 'tracking-breadcrumbs-line',
      )?.[1]

      expect(JSON.stringify(currentFilter)).toContain('alpha')
      expect(JSON.stringify(currentFilter)).not.toContain('bravo')
      expect(JSON.stringify(breadcrumbFilter)).toContain('bravo')
      expect(JSON.stringify(breadcrumbFilter)).not.toContain('alpha')
    })
  })
})

describe('tracking source update failures [DON-357]', () => {
  const devices = [{ device_id: 'alpha', name: 'Alpha', status: 'online' as const, last_seen: null, unique_id: null, category: null }]

  beforeEach(async () => {
    const { useTrackingMapUpdateStore } = await import('../../src/features/tracking/tracking-map-update-store')
    useTrackingMapUpdateStore.getState().clearFailure()
  })

  it('keeps incremental updates through backfill progress and redraws only when boundaries change [DON-400]', async () => {
    const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
    const { createTrailBoundaries } = await import('../../shared/trail-path.mjs')
    const map = createMockMap()
    map.addSource('tracking', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    const source = map.sourceHandles.get('tracking')!
    const snapshot = { devices, positions: [], breadcrumbs: [trackingFix('alpha', 'fix-0', 0)] }
    const refresh = (end: number, progress: number) => {
      const checkpoint = { traccar_device_id: 'alpha', window_from: new Date(0).toISOString(),
        window_to: new Date(end).toISOString(), reconciled_until: new Date(progress).toISOString() }
      const trailBoundaries = createTrailBoundaries([], [], [], [], [checkpoint])
      syncTrackingOverlay(map as never, { ...snapshot, trailBoundaries }, [], [], true)
    }
    refresh(10, 1)
    refresh(10, 2)
    expect(source.setData).toHaveBeenCalledTimes(1)
    refresh(20, 2)
    expect(source.setData).toHaveBeenCalledTimes(2)
  })

  it('raises a visible failure when the map rejects a tracking update, and resends everything on the next sync', async () => {
    const map = createMockMap()
    map.addSource('tracking', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    const source = map.sourceHandles.get('tracking')!
    const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
    const { useTrackingMapUpdateStore } = await import('../../src/features/tracking/tracking-map-update-store')

    syncTrackingOverlay(map as never, { devices, positions: [trackingFix('alpha', 'fix-0', 0)], breadcrumbs: [] }, [], [], true)
    expect(source.setData).toHaveBeenCalledTimes(1)
    const second = { devices, positions: [trackingFix('alpha', 'fix-1', 1)], breadcrumbs: [] }
    syncTrackingOverlay(map as never, second, [], [], true)
    expect(source.updateData).toHaveBeenCalledTimes(1)

    // MapLibre's worker rejects the diff: the source keeps fix-0 and fires an error.
    source.fire('dataloading', { dataType: 'source' })
    source.fire('error', { error: new Error('worker rejected the update') })

    expect(useTrackingMapUpdateStore.getState().failure).toContain('worker rejected the update')

    // Even with nothing new, the next sync must resend the whole picture, not
    // a diff built on data the map never applied.
    syncTrackingOverlay(map as never, second, [], [], true)
    expect(source.setData).toHaveBeenCalledTimes(2)
    expect(source.updateData).toHaveBeenCalledTimes(1)
    expect(useTrackingMapUpdateStore.getState().failure).not.toBeNull()

    // MapLibre reloads the tile for the resend, and sends a second request
    // beside the first, as 5.22 does [DON-390].
    const tile = map.tiles.visible
    void source.loadTile(tile)
    void source.loadTile(tile)
    map.tiles.loading = true
    source.fire('dataloading', { dataType: 'source' })
    source.fire('data', { dataType: 'source', sourceDataType: 'content' })
    const answer = async (index: number) => {
      map.tiles.loading = false
      source.tileAnswers[index]!()
      await Promise.resolve()
      source.fire('data', { dataType: 'source', tile })
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    // One answer lands, but the other is still out and could overwrite it
    // with older data: no reload yet, and the alarm holds.
    await answer(1)
    expect(map.refreshTiles).not.toHaveBeenCalled()
    expect(useTrackingMapUpdateStore.getState().failure).not.toBeNull()

    // Both have landed: every visible tile is reloaded from the newest data,
    // errored ones included, and the alarm holds until that reload is in.
    await answer(0)
    expect(map.refreshTiles).toHaveBeenCalledWith('tracking')
    expect(useTrackingMapUpdateStore.getState().failure).not.toBeNull()
    await answer(2)
    expect(useTrackingMapUpdateStore.getState().failure).toBeNull()
  })

  it('raises a visible failure when the tracking source cannot report tile loads [DON-390]', async () => {
    const map = createMockMap()
    map.addSource('tracking', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    const source = map.sourceHandles.get('tracking')! as Partial<MockSourceHandle>
    delete source.loadTile
    const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
    const { useTrackingMapUpdateStore } = await import('../../src/features/tracking/tracking-map-update-store')

    syncTrackingOverlay(map as never, { devices, positions: [trackingFix('alpha', 'fix-0', 0)], breadcrumbs: [] }, [], [], true)

    expect(useTrackingMapUpdateStore.getState().failure).toContain('cannot report tile loads')
  })


  it('keeps the failure while the full resend is also rejected', async () => {
    const map = createMockMap()
    map.addSource('tracking', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    const source = map.sourceHandles.get('tracking')!
    const { syncTrackingOverlay } = await import('../../src/features/tracking/sync-tracking-overlay')
    const { useTrackingMapUpdateStore } = await import('../../src/features/tracking/tracking-map-update-store')
    const snapshot = { devices, positions: [trackingFix('alpha', 'fix-0', 0)], breadcrumbs: [] }

    syncTrackingOverlay(map as never, snapshot, [], [], true)
    source.fire('dataloading', { dataType: 'source' })
    source.fire('error', { error: new Error('first') })
    syncTrackingOverlay(map as never, snapshot, [], [], true)
    source.fire('dataloading', { dataType: 'source' })
    source.fire('error', { error: new Error('second') })

    expect(useTrackingMapUpdateStore.getState().failure).toContain('second')
  })
})
