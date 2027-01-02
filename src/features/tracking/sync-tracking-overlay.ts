import { setMapFilterIfChanged, setMapPaintPropertyIfChanged } from '../map/map-style-writes'
import type maplibregl from 'maplibre-gl'
import type { GeoJSONSource, GeoJSONSourceDiff } from 'maplibre-gl'

import { buildTrackingLayerFilter } from '../layers/map-layer-filters'
import {
  combineMapFilters,
  createMapOverlayDataKey,
  ensureGeoJsonSource,
  ensureLayer,
  type MapOverlayFilter,
} from '../map/map-overlay-primitives'
import {
  DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
  createMapTrailFeatures,
  createDeviceFeatureCollection,
  createExactBreadcrumbDotFeatureCollection,
  createTrackingFeatureCollection,
  createTrackingStyleFeatureKey,
} from './tracking-geojson'
import type { ExactBreadcrumbDotState } from './exact-breadcrumb-dot-controller'
import { HISTORY_DOTS_ID, syncDotHistory } from './sync-dot-history'
import {
  DEFAULT_BREADCRUMB_SIZE,
  DEFAULT_BREADCRUMB_TRAIL_MODE,
  clampBreadcrumbSize,
  type TrackingStylePreferences,
} from './tracking-style-store'
import type { TrackingSnapshot } from './tracking-types'
import type { DeviceStationaryAttention } from './stationary-attention-store'
import { watchTrackingSourceUpdates, type TrackingSourceUpdateWatch } from './tracking-source-update-watch'
import { countTileRequests, UNCOUNTABLE_TILE_SOURCE_MESSAGE } from './tracking-tile-requests'
import { useTrackingMapUpdateStore } from './tracking-map-update-store'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'

export const TRACKING_SOURCE_ID = 'tracking'
export const TRACKING_EXACT_BREADCRUMB_DOTS_SOURCE_ID = 'tracking-breadcrumb-dots-exact'
export const TRACKING_BREADCRUMB_CASING_LAYER_ID = 'tracking-breadcrumbs-casing'
export const TRACKING_BREADCRUMB_DOTS_LAYER_ID = 'tracking-breadcrumbs-dots'
export const TRACKING_DEVICE_HALO_LAYER_ID = 'tracking-devices-halo'
export const TRACKING_DEVICE_ATTENTION_LAYER_ID = 'tracking-devices-attention'
export const TRACKING_DEVICE_LAYER_ID = 'tracking-devices-circle'
export const TRACKING_DEVICE_LABEL_LAYER_ID = 'tracking-devices-label'
export const TRACKING_BREADCRUMB_LAYER_ID = 'tracking-breadcrumbs-line'
export const TRAIL_CAP_LAYER_ID = 'tracking-breadcrumbs-cap'
export const TRACKING_GAP_LAYER_ID = 'tracking-breadcrumbs-gap'
/** Lone fixes on the live trail that a line cannot draw [DON-338] [LIV-5]. */
export const TRACKING_BREADCRUMB_LONE_FIX_LAYER_ID = 'tracking-breadcrumbs-lone-fix'

/**
 * Modern expression-form geometry-kind selectors. The legacy `['==','$type',X]`
 * form is silently dropped by MapLibre 5 when nested inside `['all', …]`, so
 * these expression equivalents are used everywhere a filter may be combined.
 */
const IS_POINT_GEOMETRY: MapOverlayFilter = ['==', ['geometry-type'], 'Point']
const IS_LINE_GEOMETRY: MapOverlayFilter = ['==', ['geometry-type'], 'LineString']
const IS_DEVICE_POINT_FEATURE: MapOverlayFilter = [
  'all',
  IS_POINT_GEOMETRY,
  ['==', ['get', 'featureKind'], 'device'],
]
const IS_BREADCRUMB_POINT_FEATURE: MapOverlayFilter = [
  'all',
  IS_POINT_GEOMETRY,
  ['==', ['get', 'featureKind'], 'breadcrumb'],
]
const IS_BREADCRUMB_LINE_FEATURE: MapOverlayFilter = [
  'all',
  IS_LINE_GEOMETRY,
  ['==', ['get', 'featureKind'], 'breadcrumbLine'],
]
const IS_BREADCRUMB_LONE_FIX_FEATURE: MapOverlayFilter = [
  'all',
  IS_POINT_GEOMETRY,
  ['==', ['get', 'featureKind'], 'breadcrumbLoneFix'],
]
const IS_TRAIL_CAP: MapOverlayFilter = [
  'all', IS_POINT_GEOMETRY, ['==', ['get', 'featureKind'], 'breadcrumbCap'],
]
const IS_GAP: MapOverlayFilter = [
  'all', IS_LINE_GEOMETRY, ['==', ['get', 'featureKind'], 'breadcrumbGap'],
]
const HIDDEN_TRACKING_FEATURE_FILTER: MapOverlayFilter = ['==', ['get', 'deviceId'], '__hidden__']
type IncrementalTrackingSourceState = {
  readonly source: GeoJSONSource
  readonly snapshot: TrackingSnapshot
  readonly styleKey: string
  readonly attentionKey: string
  readonly deviceFeatureIds: readonly string[]
  /** Trail features, including round caps, replaced together on change. */
  readonly lineFeatureIdsByDevice: ReadonlyMap<string, readonly string[]>
}
const incrementalTrackingSourceStateByMap = new WeakMap<object, IncrementalTrackingSourceState>()
const trackingSourceWatchByMap = new WeakMap<object, { readonly source: GeoJSONSource, readonly watch: TrackingSourceUpdateWatch }>()

/**
 * Returns the update watch for this map's current tracking source, replacing
 * the watch when the source itself was replaced (for example by a style
 * change) [DON-357].
 */
function ensureTrackingSourceWatch(map: maplibregl.Map, source: GeoJSONSource): TrackingSourceUpdateWatch {
  const current = trackingSourceWatchByMap.get(map)
  if (current !== undefined && current.source === source) return current.watch
  current?.watch.stop()
  // Late tile answers can overwrite what is drawn; recovery waits them out.
  let noteSettled = () => {}
  const requests = countTileRequests(
    source,
    () => noteSettled(),
    () => useTrackingMapUpdateStore.getState().failure !== null,
  )
  const watch = watchTrackingSourceUpdates(source, {
    startFailed: useTrackingMapUpdateStore.getState().failure !== null,
    tiles: {
      requestsPending: () => requests === null || requests.pending(),
      requestsSent: () => requests?.sent() ?? 0,
      refresh: () => map.refreshTiles(TRACKING_SOURCE_ID),
      settled: () => map.isSourceLoaded(TRACKING_SOURCE_ID) === true,
    },
    onFailure: reportTrackingMapFailure,
    onRecovered: () => {
      useTrackingMapUpdateStore.getState().clearFailure()
      void recordDiagnosticEvent({
        level: 'info',
        category: 'map',
        event: 'tracking_source_update_recovered',
        fields: {},
      })
    },
  })
  noteSettled = watch.noteTileRequestSettled
  // Without the count the alarm could clear under a late tile: say so.
  if (requests === null) reportTrackingMapFailure(UNCOUNTABLE_TILE_SOURCE_MESSAGE)
  const stop = () => {
    watch.stop()
    requests?.stop()
  }
  trackingSourceWatchByMap.set(map, { source, watch: { ...watch, stop } })
  return watch
}

/**
 * Raises the map-not-updating alarm and records the first failure.
 *
 * @param message why the map may be out of date
 */
function reportTrackingMapFailure(message: string): void {
  const alreadyFailed = useTrackingMapUpdateStore.getState().failure !== null
  useTrackingMapUpdateStore.getState().reportFailure(message)
  if (alreadyFailed) return
  void recordDiagnosticEvent({
    level: 'error',
    category: 'map',
    event: 'tracking_source_update_failed',
    fields: { reason: message },
  })
}

/**
 * Synchronizes tracking source/layers and applies the current device visibility filters.
 */
export function syncTrackingOverlay(
  map: maplibregl.Map,
  snapshot: TrackingSnapshot,
  hiddenDeviceIds: readonly string[],
  hiddenBreadcrumbDeviceIds: readonly string[],
  breadcrumbsVisible: boolean,
  style: TrackingStylePreferences = {
    deviceColors: {},
    breadcrumbSize: DEFAULT_BREADCRUMB_SIZE,
    breadcrumbTrailMode: DEFAULT_BREADCRUMB_TRAIL_MODE,
  },
  exactBreadcrumbDotState: ExactBreadcrumbDotState = { status: 'inactive' },
  attentionByDevice: Readonly<Record<string, DeviceStationaryAttention>> = {},
): void {
  const breadcrumbSize = clampBreadcrumbSize(style.breadcrumbSize)
  const breadcrumbDotRadius = breadcrumbSize / 2
  // Keep the live line source current while hidden. Only the exact stored
  // fixes below may supply the dots, including after a mode switch.
  syncIncrementalTrackingSource(
    map,
    snapshot,
    toWholeTrailLineStyle(style),
    attentionByDevice,
  )
  const exactDotPositions =
    exactBreadcrumbDotState.status === 'ready'
      ? exactBreadcrumbDotState.positions
      : []
  ensureGeoJsonSource(
    map,
    TRACKING_EXACT_BREADCRUMB_DOTS_SOURCE_ID,
    {
      build: () =>
        createExactBreadcrumbDotFeatureCollection(exactDotPositions, style),
    },
    {
      dataKey: createMapOverlayDataKey([
        'tracking-exact-breadcrumb-dots',
        exactBreadcrumbDotState.status,
        exactBreadcrumbDotState.status === 'ready'
          ? exactBreadcrumbDotState.positions
          : exactBreadcrumbDotState.status === 'unavailable'
            ? exactBreadcrumbDotState.message
            : exactBreadcrumbDotState.status === 'loading'
              ? exactBreadcrumbDotState.missionId
              : '',
        style.deviceColors,
      ]),
    },
  )

  ensureLayer(map, {
    id: TRACKING_BREADCRUMB_CASING_LAYER_ID,
    type: 'line',
    source: TRACKING_SOURCE_ID,
    filter: IS_BREADCRUMB_LINE_FEATURE,
    paint: {
      'line-color': '#020617',
      'line-width': breadcrumbSize + 1,
      'line-opacity': 0.42,
    },
    layout: {
      'line-cap': 'round',
      'line-join': 'round',
    },
  })
  setMapPaintPropertyIfChanged(map, TRACKING_BREADCRUMB_CASING_LAYER_ID, 'line-width', breadcrumbSize + 1)

  // Match the footprint of the round line end. Draw beneath the solid line
  // so a resolved trail never acquires a larger dot or a marker outline.
  ensureLayer(map, {
    id: TRAIL_CAP_LAYER_ID,
    type: 'circle',
    source: TRACKING_SOURCE_ID,
    filter: IS_TRAIL_CAP,
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': breadcrumbSize / 2,
      'circle-opacity': 0.92,
    },
  })
  setMapPaintPropertyIfChanged(map, TRAIL_CAP_LAYER_ID, 'circle-radius', breadcrumbSize / 2)

  ensureLayer(map, {
    id: TRACKING_BREADCRUMB_LAYER_ID,
    type: 'line',
    source: TRACKING_SOURCE_ID,
    filter: IS_BREADCRUMB_LINE_FEATURE,
    paint: {
      'line-color': ['get', 'color'],
      'line-width': breadcrumbSize,
      'line-opacity': 0.92,
    },
    layout: {
      'line-cap': 'round',
      'line-join': 'round',
    },
  })
  setMapPaintPropertyIfChanged(map, TRACKING_BREADCRUMB_LAYER_ID, 'line-width', breadcrumbSize)
  // Match the history dash pitch even when the operator changes trail size.
  // A solid casing under this feature would imply a known path.
  ensureLayer(map, {
    id: TRACKING_GAP_LAYER_ID,
    type: 'line',
    source: TRACKING_SOURCE_ID,
    filter: IS_GAP,
    paint: {
      'line-color': ['get', 'color'], 'line-width': 4, 'line-dasharray': [2, 4],
    },
    layout: { 'line-cap': 'butt' },
  })

  // A lone fix is part of the trail, drawn in the trail colour at trail size.
  // It is not a current-position marker and has no label [LIV-5].
  const loneFixRadius = Math.max(3, breadcrumbSize / 2)
  ensureLayer(map, {
    id: TRACKING_BREADCRUMB_LONE_FIX_LAYER_ID,
    type: 'circle',
    source: TRACKING_SOURCE_ID,
    filter: IS_BREADCRUMB_LONE_FIX_FEATURE,
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': loneFixRadius,
      'circle-stroke-color': '#020617',
      'circle-stroke-width': 1,
      'circle-stroke-opacity': 0.42,
      'circle-opacity': 0.92,
    },
  })
  setMapPaintPropertyIfChanged(map, TRACKING_BREADCRUMB_LONE_FIX_LAYER_ID, 'circle-radius', loneFixRadius)

  const hasHistory = syncDotHistory(map,
    exactBreadcrumbDotState.status === 'ready' ? exactBreadcrumbDotState.history : undefined, style.deviceColors)
  const dotLayers = hasHistory ? [HISTORY_DOTS_ID, TRACKING_BREADCRUMB_DOTS_LAYER_ID] : [TRACKING_BREADCRUMB_DOTS_LAYER_ID]
  for (const id of dotLayers) {
    if (!map.getLayer(id)) {
      // History often arrives after device labels. Insert beneath the page
      // so neither batch can cover current positions.
      const before = id === HISTORY_DOTS_ID && map.getLayer(TRACKING_BREADCRUMB_DOTS_LAYER_ID)
        ? TRACKING_BREADCRUMB_DOTS_LAYER_ID : undefined
      map.addLayer({
        id,
        type: 'circle',
        source: id === HISTORY_DOTS_ID ? id : TRACKING_EXACT_BREADCRUMB_DOTS_SOURCE_ID,
        filter: IS_BREADCRUMB_POINT_FEATURE,
        paint: {
          'circle-color': ['get', 'color'],
          'circle-radius': breadcrumbDotRadius,
          'circle-stroke-color': '#020617',
          'circle-stroke-width': Math.max(1, breadcrumbDotRadius * 0.2),
          'circle-stroke-opacity': 0.48,
          'circle-opacity': 0.95,
        },
      }, before)
    }
    setMapPaintPropertyIfChanged(map, id, 'circle-radius', breadcrumbDotRadius)
    setMapPaintPropertyIfChanged(map, id, 'circle-stroke-width', Math.max(1, breadcrumbDotRadius * 0.2))
    setMapPaintPropertyIfChanged(map, id, 'circle-stroke-opacity', 0.48)
  }

  ensureLayer(map, {
    id: TRACKING_DEVICE_ATTENTION_LAYER_ID,
    type: 'circle',
    source: TRACKING_SOURCE_ID,
    filter: combineMapFilters(
      IS_DEVICE_POINT_FEATURE,
      ['==', ['get', 'attention'], true],
    ),
    paint: {
      'circle-color': '#F59E0B',
      'circle-radius': 23,
      'circle-opacity': [
        'case',
        ['boolean', ['get', 'attentionAcknowledged'], false],
        0.28,
        0.68,
      ],
      'circle-stroke-color': '#FEF3C7',
      'circle-stroke-width': 2,
    },
  })

  ensureLayer(map, {
    id: TRACKING_DEVICE_HALO_LAYER_ID,
    type: 'circle',
    source: TRACKING_SOURCE_ID,
    filter: IS_DEVICE_POINT_FEATURE,
    paint: {
      'circle-color': '#020617',
      'circle-radius': 17,
      'circle-opacity': 0.82,
    },
  })

  ensureLayer(map, {
    id: TRACKING_DEVICE_LAYER_ID,
    type: 'circle',
    source: TRACKING_SOURCE_ID,
    filter: IS_DEVICE_POINT_FEATURE,
    paint: {
      'circle-color': ['get', 'color'],
      'circle-radius': 12,
      'circle-stroke-color': [
        'case',
        ['boolean', ['get', 'stale'], false],
        '#FACC15',
        '#FFFFFF',
      ],
      'circle-stroke-width': [
        'case',
        ['boolean', ['get', 'stale'], false],
        4,
        3,
      ],
      'circle-opacity': [
        'case',
        ['==', ['get', 'dataOrigin'], 'cache'],
        0.85,
        1,
      ],
    },
  })

  ensureLayer(map, {
    id: TRACKING_DEVICE_LABEL_LAYER_ID,
    type: 'symbol',
    source: TRACKING_SOURCE_ID,
    filter: IS_DEVICE_POINT_FEATURE,
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'],
      'text-size': 12,
      'text-offset': [1.2, 0],
      'text-anchor': 'left',
      'text-allow-overlap': true,
      'text-ignore-placement': false,
    },
    paint: {
      'text-color': '#111827',
      'text-halo-color': '#FFFFFF',
      'text-halo-width': 6,
      'text-halo-blur': 0.5,
    },
  })

  const currentLocationVisibilityFilter = buildTrackingLayerFilter(hiddenDeviceIds)
  const breadcrumbVisibilityFilter = buildTrackingLayerFilter(hiddenBreadcrumbDeviceIds)
  const dotVisibilityFilter = exactBreadcrumbDotState.status === 'ready' && exactBreadcrumbDotState.removedDeviceIds
    ? buildTrackingLayerFilter([...hiddenBreadcrumbDeviceIds, ...exactBreadcrumbDotState.removedDeviceIds])
    : breadcrumbVisibilityFilter
  const lineTrailsVisible = breadcrumbsVisible && style.breadcrumbTrailMode === 'line'
  const dotTrailsVisible = breadcrumbsVisible && style.breadcrumbTrailMode === 'dots'
  setMapFilterIfChanged(map,
    TRAIL_CAP_LAYER_ID,
    lineTrailsVisible
      ? combineMapFilters(IS_TRAIL_CAP, breadcrumbVisibilityFilter)
      : HIDDEN_TRACKING_FEATURE_FILTER,
  )
  setMapFilterIfChanged(map,
    TRACKING_BREADCRUMB_CASING_LAYER_ID,
    lineTrailsVisible
      ? combineMapFilters(IS_BREADCRUMB_LINE_FEATURE, breadcrumbVisibilityFilter)
      : HIDDEN_TRACKING_FEATURE_FILTER,
  )
  setMapFilterIfChanged(map,
    TRACKING_BREADCRUMB_LAYER_ID,
    lineTrailsVisible
      ? combineMapFilters(IS_BREADCRUMB_LINE_FEATURE, breadcrumbVisibilityFilter)
      : HIDDEN_TRACKING_FEATURE_FILTER,
  )
  setMapFilterIfChanged(map,
    TRACKING_GAP_LAYER_ID,
    lineTrailsVisible
      ? combineMapFilters(IS_GAP, breadcrumbVisibilityFilter)
      : HIDDEN_TRACKING_FEATURE_FILTER,
  )
  setMapFilterIfChanged(map,
    TRACKING_BREADCRUMB_LONE_FIX_LAYER_ID,
    lineTrailsVisible
      ? combineMapFilters(IS_BREADCRUMB_LONE_FIX_FEATURE, breadcrumbVisibilityFilter)
      : HIDDEN_TRACKING_FEATURE_FILTER,
  )
  for (const id of dotLayers) {
    setMapFilterIfChanged(map, id,
      dotTrailsVisible
        ? combineMapFilters(IS_BREADCRUMB_POINT_FEATURE, dotVisibilityFilter)
        : HIDDEN_TRACKING_FEATURE_FILTER,
    )
  }
  setMapFilterIfChanged(map,
    TRACKING_DEVICE_ATTENTION_LAYER_ID,
    combineMapFilters(
      combineMapFilters(IS_DEVICE_POINT_FEATURE, ['==', ['get', 'attention'], true]),
      currentLocationVisibilityFilter,
    ),
  )
  setMapFilterIfChanged(map,
    TRACKING_DEVICE_HALO_LAYER_ID,
    combineMapFilters(IS_DEVICE_POINT_FEATURE, currentLocationVisibilityFilter),
  )
  setMapFilterIfChanged(map,
    TRACKING_DEVICE_LAYER_ID,
    combineMapFilters(IS_DEVICE_POINT_FEATURE, currentLocationVisibilityFilter),
  )
  setMapFilterIfChanged(map,
    TRACKING_DEVICE_LABEL_LAYER_ID,
    combineMapFilters(IS_DEVICE_POINT_FEATURE, currentLocationVisibilityFilter),
  )
}

/**
 * Uses stable feature IDs and MapLibre source diffs so one device's new
 * breadcrumb never retransfers every retained trail through the renderer.
 */
function syncIncrementalTrackingSource(
  map: maplibregl.Map,
  snapshot: TrackingSnapshot,
  style: TrackingStylePreferences,
  attentionByDevice: Readonly<Record<string, DeviceStationaryAttention>>,
): void {
  const source = map.getSource(TRACKING_SOURCE_ID) as GeoJSONSource | undefined
  const styleKey = createTrackingStyleFeatureKey(style)
  const attentionKey = createAttentionFeatureKey(attentionByDevice)
  const previous = incrementalTrackingSourceStateByMap.get(map)
  if (source === undefined) {
    const data = createTrackingFeatureCollection(
      snapshot,
      DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
      style,
      attentionByDevice,
    )
    map.addSource(TRACKING_SOURCE_ID, { type: 'geojson', data })
    const addedSource = map.getSource(TRACKING_SOURCE_ID) as GeoJSONSource | undefined
    if (addedSource !== undefined) {
      ensureTrackingSourceWatch(map, addedSource)
      incrementalTrackingSourceStateByMap.set(
        map,
        createIncrementalSourceState(addedSource, snapshot, styleKey, attentionKey, data),
      )
    }
    return
  }

  const watch = ensureTrackingSourceWatch(map, source)
  if (
    // A rejected update left the map on data the diffs no longer match, so
    // everything is sent again, even when nothing new arrived [DON-357].
    watch.needsFullResync() ||
    previous === undefined ||
    previous.source !== source ||
    previous.snapshot.trailBoundaries?.key !== snapshot.trailBoundaries?.key ||
    previous.snapshot.trailDayFilter !== snapshot.trailDayFilter ||
    previous.snapshot.trailBoundariesPending !== snapshot.trailBoundariesPending ||
    previous.styleKey !== styleKey ||
    typeof source.updateData !== 'function'
  ) {
    const data = createTrackingFeatureCollection(
      snapshot,
      DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
      style,
      attentionByDevice,
    )
    watch.noteFullResync()
    source.setData(data)
    incrementalTrackingSourceStateByMap.set(
      map,
      createIncrementalSourceState(source, snapshot, styleKey, attentionKey, data),
    )
    return
  }

  const changedBreadcrumbDeviceIds = new Set([
    ...findChangedBreadcrumbDeviceIds(previous.snapshot.breadcrumbs, snapshot.breadcrumbs),
    // Storage can answer with a different line while the removals and the live list stay the same.
    ...(previous.snapshot.removedTrails === snapshot.removedTrails ? [] :
      [...previous.snapshot.removedTrails?.deviceIds ?? [], ...snapshot.removedTrails?.deviceIds ?? []]),
  ])
  // History can supply the newest marker fix even when the current poll is unchanged.
  const deviceFeaturesChanged = changedBreadcrumbDeviceIds.size > 0 ||
    JSON.stringify(previous.snapshot.gpsJumpDeviceIds) !== JSON.stringify(snapshot.gpsJumpDeviceIds) ||
    previous.snapshot.devices !== snapshot.devices ||
    previous.snapshot.positions !== snapshot.positions ||
    previous.attentionKey !== attentionKey
  if (!deviceFeaturesChanged) return

  const remove: Array<string | number> = [...previous.deviceFeatureIds]
  const add: GeoJSON.Feature[] = createDeviceFeatureCollection(snapshot, style, attentionByDevice).features
  const deviceFeatureIds = readFeatureIds(add)

  const lineFeatureIdsByDevice = new Map(previous.lineFeatureIdsByDevice)
  // One pass over the whole list, however many people changed.
  const changedBreadcrumbs = new Map([...changedBreadcrumbDeviceIds].map(deviceId =>
    [deviceId, [] as TrackingSnapshot['breadcrumbs'][number][]] as const))
  for (const breadcrumb of snapshot.breadcrumbs) changedBreadcrumbs.get(breadcrumb.device_id)?.push(breadcrumb)
  for (const [deviceId, deviceBreadcrumbs] of changedBreadcrumbs) {
    remove.push(...(previous.lineFeatureIdsByDevice.get(deviceId) ?? []))
    const lineFeatures = createMapTrailFeatures(
      { ...snapshot, breadcrumbs: deviceBreadcrumbs },
      DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
      style,
    )
    add.push(...lineFeatures)
    const ids = readFeatureIds(lineFeatures)
    if (ids.length === 0) lineFeatureIdsByDevice.delete(deviceId)
    else lineFeatureIdsByDevice.set(deviceId, ids)
  }

  const diff: GeoJSONSourceDiff = {
    ...(remove.length === 0 ? {} : { remove }),
    ...(add.length === 0 ? {} : { add }),
  }
  source.updateData(diff)
  incrementalTrackingSourceStateByMap.set(map, {
    source,
    snapshot,
    styleKey,
    attentionKey,
    deviceFeatureIds,
    lineFeatureIdsByDevice,
  })
}

/** Creates the source state used for later bounded diffs. */
function createIncrementalSourceState(
  source: GeoJSONSource,
  snapshot: TrackingSnapshot,
  styleKey: string,
  attentionKey: string,
  data: GeoJSON.FeatureCollection,
): IncrementalTrackingSourceState {
  const deviceFeatureIds: string[] = []
  const lineFeatureIdsByDevice = new Map<string, string[]>()
  for (const feature of data.features) {
    if (typeof feature.id !== 'string') continue
    if (feature.properties?.featureKind === 'device') {
      deviceFeatureIds.push(feature.id)
      continue
    }
    const featureKind = feature.properties?.featureKind
    if (featureKind !== 'breadcrumbLine' && featureKind !== 'breadcrumbLoneFix' &&
      featureKind !== 'breadcrumbGap' && featureKind !== 'breadcrumbCap') continue
    const deviceId = feature.properties?.deviceId
    if (typeof deviceId !== 'string') continue
    const ids = lineFeatureIdsByDevice.get(deviceId) ?? []
    ids.push(feature.id)
    lineFeatureIdsByDevice.set(deviceId, ids)
  }
  return { source, snapshot, styleKey, attentionKey, deviceFeatureIds, lineFeatureIdsByDevice }
}

/** Finds only devices touched by an immutable-array prefix/suffix delta. */
function findChangedBreadcrumbDeviceIds(
  previous: TrackingSnapshot['breadcrumbs'],
  next: TrackingSnapshot['breadcrumbs'],
): ReadonlySet<string> {
  if (previous === next) return new Set()
  const shortestLength = Math.min(previous.length, next.length)
  let prefixLength = 0
  while (prefixLength < shortestLength && previous[prefixLength] === next[prefixLength]) {
    prefixLength += 1
  }
  let suffixLength = 0
  while (
    suffixLength < shortestLength - prefixLength &&
    previous[previous.length - 1 - suffixLength] === next[next.length - 1 - suffixLength]
  ) {
    suffixLength += 1
  }
  return new Set([
    ...previous.slice(prefixLength, previous.length - suffixLength).map((fix) => fix.device_id),
    ...next.slice(prefixLength, next.length - suffixLength).map((fix) => fix.device_id),
  ])
}

/** Reads the stable IDs required by MapLibre's incremental source contract. */
function readFeatureIds(features: readonly GeoJSON.Feature[]): string[] {
  return features.flatMap((feature) => typeof feature.id === 'string' ? [feature.id] : [])
}

/** Creates a deterministic small key for attention properties on current markers. */
function createAttentionFeatureKey(
  attentionByDevice: Readonly<Record<string, DeviceStationaryAttention>>,
): string {
  return Object.entries(attentionByDevice)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([deviceId, attention]) => `${deviceId}:${attention.state}:${attention.acknowledged}`)
    .join('|')
}

/**
 * The tracking source always carries the whole-route line, whatever trail
 * mode the operator chose; exact dots come only from the separate exact-dot
 * source [DON-338].
 */
function toWholeTrailLineStyle(style: TrackingStylePreferences): TrackingStylePreferences {
  return style.breadcrumbTrailMode === 'line'
    ? style
    : { ...style, breadcrumbTrailMode: 'line' }
}
