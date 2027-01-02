import 'leaflet/dist/leaflet.css'

import { useEffect, useMemo, useRef, useState } from 'react'
import L from 'leaflet'

import { BasemapSwitcher } from './basemap-switcher'
import { CoordinateBar } from './coordinate-bar'
import { MapDegradedAlert } from './map-degraded-alert'
import {
  createDegradedMapHealth,
  createLoadingMapHealth,
  createReadyMapHealth,
  type MapHealth,
} from '../lib/map-health'
import { getBasemapById, isOfficialMapId, type BasemapId, type RenderableMapId } from '../lib/map-config'
import { persistBasemapPreference, readStoredBasemap } from '../lib/map-preferences'
import {
  getEffectiveDrawingTypeVisibility,
  getEffectiveMarkerTypeVisibility,
  getEffectiveTrackingVisible,
} from '../features/layers/effective-overlay-visibility'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { useMarkerStore } from '../features/markers/marker-store'
import { createRemovalHighlightLayer } from '../features/breadcrumb-removals/breadcrumb-removal-leaflet'
import { useBreadcrumbRemovalStore } from '../features/breadcrumb-removals/breadcrumb-removal-runtime'
import { useMapDots, useTrailSnapshot } from '../features/map/use-trail-snapshot'
import { useVisibleDayItems } from '../features/outings/day-items'
import { useTrackingStylePreferences } from '../features/tracking/tracking-style-store'
import {
  createLeafletBasemapLayer,
  createLeafletFallbackMap,
  renderLeafletFallbackOverlays,
} from '../features/map/leaflet-fallback-renderer'
import type { OfflineMapReadiness } from '../features/map/offline-map-readiness'
import { keepLeafletSizedToContainer } from '../features/map/leaflet-container-resize'
import { showPerson } from '../features/workspace/person-selection'
import { useMapTargetStore } from '../features/map/map-target-store'

type HoverCoordinate = {
  readonly latitude: number | null
  readonly longitude: number | null
}

const EMPTY_HOVER_COORDINATE: HoverCoordinate = {
  latitude: null,
  longitude: null,
}

const LEAFLET_OFFLINE_READINESS: OfflineMapReadiness = {
  detail: 'The Leaflet fallback is a render-compatibility spike; keep network available.',
  label: 'Fallback map online only',
  status: 'limited',
  tone: 'warning',
}

/**
 * Renders the DON-27 non-WebGL Leaflet fallback surface.
 */
export function LeafletFallbackMapView() {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<L.Map | null>(null)
  const tileLayerRef = useRef<L.TileLayer | null>(null)
  const overlayGroupRef = useRef<L.LayerGroup | null>(null)
  const [activeBasemapId, setActiveBasemapId] = useState<BasemapId>(() => readStoredBasemap())
  const [hoverCoordinate, setHoverCoordinate] =
    useState<HoverCoordinate>(EMPTY_HOVER_COORDINATE)
  const [mapHealth, setMapHealth] = useState<MapHealth>(() =>
    createLoadingMapHealth(getBasemapById(readStoredBasemap()).label),
  )

  const trackingSnapshot = useTrailSnapshot()
  const removalPreview = useBreadcrumbRemovalStore(state => state.preview)
  const removalRecord = useBreadcrumbRemovalStore(state => state.record)
  const showRemoved = useBreadcrumbRemovalStore(state => state.showRemoved)
  const targetId = useMapTargetStore(state => state.activeTarget?.id)
  const trackingStyle = useTrackingStylePreferences()
  const exactBreadcrumbDotState = useMapDots(trackingSnapshot)
  const markers = useVisibleDayItems(useMarkerStore((state) => state.markers))
  const drawings = useVisibleDayItems(useDrawingStore((state) => state.drawings))
  const selectedDrawingId = useDrawingStore((state) => state.selectedDrawingId)
  const groupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const hiddenDeviceIds = useLayerVisibilityStore((state) => state.hiddenDeviceIds)
  const hiddenBreadcrumbDeviceIds = useLayerVisibilityStore((state) => state.hiddenBreadcrumbDeviceIds)
  const breadcrumbsVisible = useLayerVisibilityStore((state) => state.breadcrumbsVisible)
  const markerTypeVisibility = useLayerVisibilityStore((state) => state.markerTypeVisibility)
  const hiddenMarkerIds = useLayerVisibilityStore((state) => state.hiddenMarkerIds)
  const drawingTypeVisibility = useLayerVisibilityStore((state) => state.drawingTypeVisibility)
  const hiddenDrawingIds = useLayerVisibilityStore((state) => state.hiddenDrawingIds)
  const effectiveMarkerTypeVisibility = useMemo(
    () => getEffectiveMarkerTypeVisibility(groupVisibility, markerTypeVisibility),
    [groupVisibility, markerTypeVisibility],
  )
  const effectiveDrawingTypeVisibility = useMemo(
    () => getEffectiveDrawingTypeVisibility(groupVisibility, drawingTypeVisibility),
    [groupVisibility, drawingTypeVisibility],
  )

  // Persist only real map changes so the startup default never overwrites a
  // stored official map choice this renderer cannot show [DON-304].
  function handleBasemapChange(nextBasemapId: BasemapId): void {
    persistBasemapPreference(nextBasemapId)
    setMapHealth(createLoadingMapHealth(getBasemapById(nextBasemapId).label))
    setActiveBasemapId(nextBasemapId)
  }

  function handleRenderableMapChange(nextMapId: RenderableMapId): void {
    if (isOfficialMapId(nextMapId)) {
      return
    }

    handleBasemapChange(nextMapId)
  }

  useEffect(() => {
    if (containerRef.current === null || mapRef.current !== null) {
      return
    }

    const map = createLeafletFallbackMap(containerRef.current)
    const overlayGroup = L.layerGroup().addTo(map)
    map.on('mousemove', (event) => {
      setHoverCoordinate({
        latitude: event.latlng.lat,
        longitude: event.latlng.lng,
      })
    })
    map.on('mouseout', () => setHoverCoordinate(EMPTY_HOVER_COORDINATE))
    mapRef.current = map
    overlayGroupRef.current = overlayGroup
    const stopFollowingContainer = keepLeafletSizedToContainer(map, containerRef.current)

    if (typeof window !== 'undefined') {
      ;(window as Window & { __SARTRACKER_LEAFLET_MAP__?: L.Map }).__SARTRACKER_LEAFLET_MAP__ = map
    }

    return () => {
      stopFollowingContainer()
      map.remove()
      mapRef.current = null
      overlayGroupRef.current = null
      if (typeof window !== 'undefined') {
        delete (window as Window & { __SARTRACKER_LEAFLET_MAP__?: L.Map }).__SARTRACKER_LEAFLET_MAP__
      }
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (map === null) {
      return
    }

    const basemap = getBasemapById(activeBasemapId)
    if (tileLayerRef.current !== null) {
      tileLayerRef.current.removeFrom(map)
    }

    const tileLayer = createLeafletBasemapLayer(activeBasemapId)
    tileLayer.on('load', () => {
      setMapHealth(createReadyMapHealth(basemap.label))
    })
    tileLayer.on('tileerror', () => {
      setMapHealth(createDegradedMapHealth(basemap.label))
    })
    tileLayer.addTo(map)
    tileLayerRef.current = tileLayer

    return () => {
      tileLayer.off()
    }
  }, [activeBasemapId])

  useEffect(() => {
    const map = mapRef.current
    const store = useMapTargetStore.getState()
    const target = store.activeTarget
    if (!map || !target || target.id !== targetId || !store.isTargetCurrent(target.id)) return
    const point = L.latLng(target.latitude, target.longitude)
    map.setView(point, Math.max(map.getZoom(), 14), { animate: false })
    const ring = L.circleMarker(point, { radius: 28, color: '#EF4444', fill: false, interactive: false }).addTo(map)
    store.markTargetAttached(target.id)
    return () => { ring.remove() }
  }, [targetId])

  useEffect(() => {
    const layer = createRemovalHighlightLayer(removalPreview, showRemoved ? removalRecord : null)
    if (layer === null || mapRef.current === null) return
    layer.addTo(mapRef.current)
    return () => { layer.remove() }
  }, [removalPreview, removalRecord, showRemoved])

  useEffect(() => {
    const layerGroup = overlayGroupRef.current
    if (layerGroup === null) {
      return
    }

    renderLeafletFallbackOverlays(layerGroup, {
      onPersonClick: showPerson,
      trackingSnapshot,
      trackingVisible: getEffectiveTrackingVisible(groupVisibility),
      breadcrumbsVisible,
      hiddenDeviceIds,
      hiddenBreadcrumbDeviceIds,
      trackingStyle,
      exactBreadcrumbDotState,
      markers,
      markerTypeVisibility: effectiveMarkerTypeVisibility,
      hiddenMarkerIds,
      drawings,
      drawingTypeVisibility: effectiveDrawingTypeVisibility,
      hiddenDrawingIds,
      selectedDrawingId,
    })
  }, [
    breadcrumbsVisible,
    drawings,
    effectiveDrawingTypeVisibility,
    effectiveMarkerTypeVisibility,
    groupVisibility,
    hiddenBreadcrumbDeviceIds,
    hiddenDeviceIds,
    trackingStyle,
    exactBreadcrumbDotState,
    hiddenDrawingIds,
    hiddenMarkerIds,
    markers,
    selectedDrawingId,
    trackingSnapshot,
  ])

  return (
    <div className="relative h-full w-full overflow-hidden bg-stone-950">
      <BasemapSwitcher
        activeBasemapId={activeBasemapId}
        onBasemapChange={handleRenderableMapChange}
      />
      <div
        className="isolate h-full w-full"
        data-testid="leaflet-map-container"
        ref={containerRef}
      />
      <div className="pointer-events-none absolute bottom-20 right-3 z-10 flex max-w-[min(18rem,calc(100%-2rem))] flex-col items-end gap-2">
        <div
          className="border border-cyan-300/70 bg-stone-950/95 px-3 py-1.5 text-[11px] font-bold text-cyan-100 shadow-lg shadow-black/40"
          data-testid="map-renderer-badge"
        >
          Leaflet fallback renderer: read-only
        </div>
      </div>
      <MapDegradedAlert mapHealth={mapHealth} offlineReadiness={LEAFLET_OFFLINE_READINESS} />
      <CoordinateBar
        latitude={hoverCoordinate.latitude}
        longitude={hoverCoordinate.longitude}
        source="cursor"
      />
    </div>
  )
}
