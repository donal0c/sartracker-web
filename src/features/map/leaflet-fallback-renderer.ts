import type { Feature, Geometry } from 'geojson'
import L from 'leaflet'
import { HISTORY_PANE, LeafletDotHistory } from './leaflet-dot-history'

import { getBasemapById, MAP_CENTER, MAP_DEFAULT_ZOOM, type BasemapId } from '../../lib/map-config'
import type { Drawing, Marker, MarkerType } from '../../infrastructure/mission-store/tauri-mission-store'
import type { TrackingSnapshot } from '../tracking/tracking-types'
import {
  resolveBreadcrumbDotOverlaySnapshot,
  type ExactBreadcrumbDotState,
} from '../tracking/exact-breadcrumb-dot-controller'
import { isBreadcrumbTrailDrawnForDevice } from '../tracking/trail-line-visibility'
import { createDrawingFeatureCollection } from '../drawings/drawing-geojson'
import { CASUALTY_SYMBOL_PX, createMarkerFeatureCollection } from '../markers/marker-geojson'
import { getMarkerImageSvg } from '../markers/sync-marker-overlay'
import {
  DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
  createExactBreadcrumbDotFeatureCollection,
  createBreadcrumbFeatureCollection,
  createDeviceFeatureCollection,
} from '../tracking/tracking-geojson'
import {
  DEFAULT_BREADCRUMB_SIZE,
  DEFAULT_BREADCRUMB_TRAIL_MODE,
  clampBreadcrumbSize,
  type TrackingStylePreferences,
} from '../tracking/tracking-style-store'

export type LeafletFallbackOverlayInput = {
  readonly onPersonClick?: (deviceId: string) => void
  readonly trackingSnapshot: TrackingSnapshot
  readonly trackingVisible: boolean
  readonly breadcrumbsVisible: boolean
  readonly hiddenDeviceIds: readonly string[]
  readonly hiddenBreadcrumbDeviceIds: readonly string[]
  readonly trackingStyle?: TrackingStylePreferences
  readonly exactBreadcrumbDotState?: ExactBreadcrumbDotState
  readonly markers: readonly Marker[]
  readonly markerTypeVisibility: Record<MarkerType, boolean>
  readonly hiddenMarkerIds: readonly string[]
  readonly drawings: readonly Drawing[]
  readonly drawingTypeVisibility: Record<Drawing['type'], boolean>
  readonly hiddenDrawingIds: readonly string[]
  readonly selectedDrawingId: string | null
}

const MARKER_COLORS: Record<MarkerType, string> = {
  ipp_lkp: '#2563EB',
  clue: '#FFFFFF',
  hazard: '#DC2626',
  casualty: '#EF4444',
}

const IRELAND_MAX_BOUNDS = L.latLngBounds([51.25, -10.85], [55.55, -5.25])
const TRAIL_PANE = 'sarTrailPane'

/**
 * Creates the Leaflet map used by the non-WebGL read-only fallback.
 */
export function createLeafletFallbackMap(container: HTMLElement): L.Map {
  const map = L.map(container, {
    center: [MAP_CENTER[1], MAP_CENTER[0]],
    zoom: MAP_DEFAULT_ZOOM,
    maxBounds: IRELAND_MAX_BOUNDS,
    preferCanvas: true,
  })
  // Keep the line and history beneath the marker canvas (overlayPane,
  // 400) even when a poll removes and re-adds the history layer.
  map.createPane(TRAIL_PANE).style.zIndex = '390'
  map.createPane(HISTORY_PANE).style.zIndex = '395'
  return map
}

/**
 * Creates a Leaflet raster tile layer for one of the app's locked basemaps.
 */
export function createLeafletBasemapLayer(basemapId: BasemapId): L.TileLayer {
  const basemap = getBasemapById(basemapId)
  return L.tileLayer(basemap.tiles[0], {
    attribution: basemap.attribution,
    maxZoom: basemap.maxZoom,
    tileSize: basemap.tileSize,
  })
}

/**
 * Renders the critical read-only SAR overlays into a Leaflet layer group.
 */
export function renderLeafletFallbackOverlays(
  layerGroup: L.LayerGroup,
  input: LeafletFallbackOverlayInput,
): void {
  // Keep the expensive history tiles when a marker, drawing or current
  // position changes without changing any visible historical coordinates.
  let history: LeafletDotHistory | undefined
  layerGroup.eachLayer((layer) => {
    if (input.trackingVisible && layer instanceof LeafletDotHistory) history = layer
    else layerGroup.removeLayer(layer)
  })

  if (input.trackingVisible) renderTrackingOverlay(layerGroup, input, history)

  renderMarkerOverlay(layerGroup, input)
  renderDrawingOverlay(layerGroup, input)
}

function renderTrackingOverlay(
  layerGroup: L.LayerGroup,
  input: LeafletFallbackOverlayInput,
  history: LeafletDotHistory | undefined,
): void {
  const hiddenDeviceIds = new Set(input.hiddenDeviceIds)
  const hiddenBreadcrumbDeviceIds = new Set(input.hiddenBreadcrumbDeviceIds)
  if (input.exactBreadcrumbDotState?.status === 'ready') {
    for (const id of input.exactBreadcrumbDotState.removedDeviceIds ?? []) hiddenBreadcrumbDeviceIds.add(id)
  }
  const trackingStyle = input.trackingStyle ?? {
    deviceColors: {},
    breadcrumbSize: DEFAULT_BREADCRUMB_SIZE,
    breadcrumbTrailMode: DEFAULT_BREADCRUMB_TRAIL_MODE,
  }
  const breadcrumbSize = clampBreadcrumbSize(trackingStyle.breadcrumbSize)
  const blocks = trackingStyle.breadcrumbTrailMode === 'dots' && input.breadcrumbsVisible &&
    input.exactBreadcrumbDotState?.status === 'ready'
    ? input.exactBreadcrumbDotState.history?.blocks.filter((block) => !hiddenBreadcrumbDeviceIds.has(block.device)) ?? []
    : []
  if (!history?.matches(blocks, breadcrumbSize / 2, trackingStyle.deviceColors)) {
    if (history) layerGroup.removeLayer(history)
    if (blocks.length) new LeafletDotHistory(blocks, breadcrumbSize / 2, trackingStyle.deviceColors).addTo(layerGroup)
  }
  // A newer live breadcrumb can move the device marker even while trails
  // are hidden. Keep the full snapshot for that choice [DON-328].
  const devices = createDeviceFeatureCollection(input.trackingSnapshot, trackingStyle)
  // The inspection page retains its normal circles. The tile layer above
  // draws every exact fix outside the page, including earlier devices.
  const trail = trackingStyle.breadcrumbTrailMode === 'dots'
    ? createExactBreadcrumbDotFeatureCollection(
        resolveBreadcrumbDotOverlaySnapshot(
          input.trackingSnapshot,
          trackingStyle.breadcrumbTrailMode,
          input.exactBreadcrumbDotState ?? { status: 'inactive' },
        ).breadcrumbs,
        trackingStyle,
      ).features
    : createBreadcrumbFeatureCollection(
        input.trackingSnapshot, DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS, trackingStyle,
      ).features
  // Draw only the selected trail, underneath current positions.
  const trackingFeatures: readonly Feature<Geometry>[] = [...trail, ...devices.features]
  for (const feature of trackingFeatures) {
    const properties = feature.properties ?? {}
    const deviceId = readStringProperty(properties, 'deviceId')
    if (feature.geometry.type === 'LineString') {
      if (!isBreadcrumbTrailDrawnForDevice(deviceId, input.breadcrumbsVisible, hiddenBreadcrumbDeviceIds)) {
        continue
      }
      L.polyline(toLatLngs(feature.geometry.coordinates), {
        pane: TRAIL_PANE,
        color: readStringProperty(properties, 'color') ?? '#38BDF8',
        opacity: 0.92,
        weight: breadcrumbSize,
        ...(properties.featureKind === 'breadcrumbGap'
          ? { dashArray: '8 16', lineCap: 'butt' as const, weight: 4 } : {}),
      }).addTo(layerGroup)
      continue
    }

    if (feature.geometry.type === 'Point') {
      if (readStringProperty(properties, 'featureKind') === 'breadcrumbLoneFix') {
        // A lone fix the trail line cannot draw [LIV-5]: a trail point in the
        // trail colour, never a current-position marker, never labelled.
        if (!isBreadcrumbTrailDrawnForDevice(deviceId, input.breadcrumbsVisible, hiddenBreadcrumbDeviceIds)) {
          continue
        }
        L.circleMarker(toLatLng(feature.geometry.coordinates), {
          radius: Math.max(3, breadcrumbSize / 2),
          color: '#020617',
          fillColor: readStringProperty(properties, 'color') ?? '#38BDF8',
          fillOpacity: 0.92,
          opacity: 0.42,
          weight: 1,
        }).addTo(layerGroup)
        continue
      }

      if (readStringProperty(properties, 'featureKind') === 'breadcrumb') {
        if (!isBreadcrumbTrailDrawnForDevice(deviceId, input.breadcrumbsVisible, hiddenBreadcrumbDeviceIds)) {
          continue
        }

        L.circleMarker(toLatLng(feature.geometry.coordinates), {
          radius: breadcrumbSize / 2,
          color: '#020617',
          fillColor: readStringProperty(properties, 'color') ?? '#38BDF8',
          fillOpacity: 0.95,
          opacity: 1,
          weight: 2,
        }).addTo(layerGroup)
        continue
      }

      if (deviceId !== null && hiddenDeviceIds.has(deviceId)) {
        continue
      }

      const currentDot = L.circleMarker(toLatLng(feature.geometry.coordinates), {
        radius: 9,
        color: readBooleanProperty(properties, 'stale') ? '#FACC15' : '#FFFFFF',
        fillColor: readStringProperty(properties, 'color') ?? '#38BDF8',
        fillOpacity: 0.95,
        opacity: 1,
        weight: 3,
      })
        .bindTooltip(readStringProperty(properties, 'name') ?? deviceId ?? 'Device', {
          direction: 'right',
          offset: [10, 0],
          permanent: true,
        })
        .addTo(layerGroup)
      if (deviceId !== null && input.onPersonClick) {
        currentDot.on('click', () => input.onPersonClick?.(deviceId))
      }
    }
  }
}

function renderMarkerOverlay(layerGroup: L.LayerGroup, input: LeafletFallbackOverlayInput): void {
  const hiddenMarkerIds = new Set(input.hiddenMarkerIds)
  const markers = createMarkerFeatureCollection(input.markers)

  for (const feature of markers.features) {
    const properties = feature.properties ?? {}
    const markerId = readStringProperty(properties, 'markerId')
    const markerType = readMarkerType(properties)
    if (
      markerId === null ||
      markerType === null ||
      hiddenMarkerIds.has(markerId) ||
      !input.markerTypeVisibility[markerType]
    ) {
      continue
    }

    const name = readStringProperty(properties, 'name') ?? markerType
    if (markerType === 'casualty') {
      const diameter = CASUALTY_SYMBOL_PX * (readNumberProperty(properties, 'iconScale') ?? 1)
      const label = document.createElement('span')
      label.textContent = name
      label.style.fontSize = `${readNumberProperty(properties, 'labelSize')}px`
      // The same white-disc, dark-ring red star as MapLibre, so the casualty
      // stands out on any basemap in the fallback too (DON-368).
      L.marker(toLatLng(feature.geometry.coordinates), {
        icon: L.divIcon({
          className: 'sar-leaflet-casualty',
          html: getMarkerImageSvg('casualty'),
          iconSize: [diameter, diameter],
          iconAnchor: [diameter / 2, diameter / 2],
        }),
        interactive: false,
        keyboard: false,
      })
        .bindTooltip(label, {
          className: 'sar-leaflet-label',
          direction: 'top',
          offset: [0, -diameter / 2],
          permanent: true,
        })
        .addTo(layerGroup)
      continue
    }

    L.circleMarker(toLatLng(feature.geometry.coordinates), {
      radius: 8,
      color: markerType === 'clue' ? '#111827' : '#FFFFFF',
      fillColor: MARKER_COLORS[markerType],
      fillOpacity: 0.98,
      opacity: 1,
      weight: 2.5,
    })
      .bindTooltip(name, {
        className: 'sar-leaflet-label',
        direction: 'top',
        offset: [0, -8],
        permanent: true,
      })
      .addTo(layerGroup)
  }
}

function renderDrawingOverlay(layerGroup: L.LayerGroup, input: LeafletFallbackOverlayInput): void {
  const hiddenDrawingIds = new Set(input.hiddenDrawingIds)
  const drawings = createDrawingFeatureCollection(input.drawings, input.selectedDrawingId)

  for (const feature of drawings.features) {
    const properties = feature.properties ?? {}
    const drawingId = readStringProperty(properties, 'drawingId')
    const drawingType = readDrawingType(properties)
    if (
      drawingId === null ||
      drawingType === null ||
      hiddenDrawingIds.has(drawingId) ||
      !input.drawingTypeVisibility[drawingType]
    ) {
      continue
    }

    renderDrawingFeature(layerGroup, feature)
  }
}

/** Drawings are read-only here. Let clicks through to a current dot under any stroke or label. */
function renderDrawingFeature(layerGroup: L.LayerGroup, feature: Feature<Geometry>): void {
  const properties = feature.properties ?? {}
  const strokeColor = readStringProperty(properties, 'strokeColor') ?? '#38BDF8'
  const fillColor = readStringProperty(properties, 'fillColor') ?? '#38BDF833'
  const weight = readNumberProperty(properties, 'width') ?? 2
  const selected = readBooleanProperty(properties, 'selected')

  if (feature.geometry.type === 'LineString') {
    const latLngs = toLatLngs(feature.geometry.coordinates)
    const strokeWeight = selected ? weight + 2 : weight
    // Dark casing under the coloured stroke for legibility on busy terrain.
    L.polyline(latLngs, {
      interactive: false,
      color: '#020617',
      opacity: 0.85,
      weight: strokeWeight + 3,
    }).addTo(layerGroup)
    L.polyline(latLngs, {
      interactive: false,
      color: strokeColor,
      opacity: 0.95,
      weight: strokeWeight,
    }).addTo(layerGroup)
    return
  }

  if (feature.geometry.type === 'Polygon') {
    const rings = feature.geometry.coordinates.map(toLatLngs)
    const strokeWeight = selected ? weight + 1.5 : weight
    L.polygon(rings, {
      interactive: false,
      color: '#020617',
      fill: false,
      opacity: 0.85,
      weight: strokeWeight + 3,
    }).addTo(layerGroup)
    L.polygon(rings, {
      interactive: false,
      color: strokeColor,
      fillColor,
      fillOpacity: selected ? 0.32 : 0.18,
      opacity: 0.95,
      weight: strokeWeight,
    }).addTo(layerGroup)
    return
  }

  if (feature.geometry.type === 'Point') {
    const label = readStringProperty(properties, 'label')
    const featureKind = readStringProperty(properties, 'featureKind')
    if (featureKind === 'label' && label !== null) {
      L.marker(toLatLng(feature.geometry.coordinates), {
        interactive: false,
        keyboard: false,
        icon: L.divIcon({
          className: 'sar-leaflet-drawing-label',
          html: `<span>${escapeHtml(label)}</span>`,
          iconAnchor: [0, 0],
          iconSize: [1, 1],
        }),
      }).addTo(layerGroup)
      return
    }

    L.circleMarker(toLatLng(feature.geometry.coordinates), {
      interactive: false,
      radius: 4.5,
      color: '#0C0A09',
      fillColor: strokeColor,
      fillOpacity: 0.9,
      weight: 1.5,
    }).addTo(layerGroup)
  }
}

function readMarkerType(properties: GeoJSON.GeoJsonProperties): MarkerType | null {
  const value = readStringProperty(properties, 'markerType')
  return value === 'ipp_lkp' || value === 'clue' || value === 'hazard' || value === 'casualty'
    ? value
    : null
}

function readDrawingType(properties: GeoJSON.GeoJsonProperties): Drawing['type'] | null {
  const value = readStringProperty(properties, 'drawingType')
  return value === 'line' ||
    value === 'search_area' ||
    value === 'range_ring' ||
    value === 'bearing_line' ||
    value === 'search_sector' ||
    value === 'text_label'
    ? value
    : null
}

function readStringProperty(properties: GeoJSON.GeoJsonProperties, key: string): string | null {
  const value = properties?.[key]
  return typeof value === 'string' ? value : null
}

function readBooleanProperty(properties: GeoJSON.GeoJsonProperties, key: string): boolean {
  return properties?.[key] === true
}

function readNumberProperty(properties: GeoJSON.GeoJsonProperties, key: string): number | null {
  const value = properties?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function toLatLng(coordinates: readonly number[]): L.LatLngExpression {
  return [coordinates[1] ?? 0, coordinates[0] ?? 0]
}

function toLatLngs(coordinates: readonly (readonly number[])[]): L.LatLngExpression[] {
  return coordinates.map(toLatLng)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
