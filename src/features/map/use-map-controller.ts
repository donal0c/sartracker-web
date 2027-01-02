import type { RefObject } from 'react'
import type maplibregl from 'maplibre-gl'
import type { RenderableMapId } from '../../lib/map-config'
import type { MapHealth } from '../../lib/map-health'
import type { HoverCoordinate } from './use-map-instance'
import { useMapInstance } from './use-map-instance'
import { useMapBreadcrumbRemovals } from './use-map-breadcrumb-removals'
import { useMapDrawingInteractions } from './use-map-drawing-interactions'
import { useMapDrawingOverlays } from './use-map-drawing-overlays'
import { useMapGpxOverlays } from './use-map-gpx-overlays'
import { useMapHelicopterOverlays } from './use-map-helicopter-overlays'
import { useMapMeasurementInteractions } from './use-map-measurement-interactions'
import { useMapMeasurementOverlays } from './use-map-measurement-overlays'
import { useMapMarkerInteractions } from './use-map-marker-interactions'
import { useMapOverlays } from './use-map-overlays'
import { useMapLocationTarget } from './use-map-location-target'
import { useMapOverlayWarningStore } from './map-overlay-warning-store'

type MapController = {
  readonly activeBasemapId: RenderableMapId
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly hoverCoordinate: HoverCoordinate
  readonly mapHealth: MapHealth
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly rendererFailure: string | null
  readonly handleBasemapChange: (nextBasemapId: RenderableMapId) => void
}

/**
 * Composes the map lifecycle, overlay synchronization, and marker interactions
 * behind the stable controller API consumed by the map view.
 */
export function useMapController(): MapController {
  const mapInstance = useMapInstance()
  const overlayWarnings = useMapOverlayWarningStore((state) => state.warnings)

  useMapOverlays({
    activeBasemapId: mapInstance.activeBasemapId,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapDrawingOverlays({
    activeBasemapId: mapInstance.activeBasemapId,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapGpxOverlays({
    activeBasemapId: mapInstance.activeBasemapId,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapHelicopterOverlays({
    activeBasemapId: mapInstance.activeBasemapId,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapMeasurementOverlays({
    activeBasemapId: mapInstance.activeBasemapId,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapBreadcrumbRemovals({
    activeBasemapId: mapInstance.activeBasemapId,
    containerRef: mapInstance.containerRef,
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })
  useMapDrawingInteractions({
    containerRef: mapInstance.containerRef,
    mapRef: mapInstance.mapRef,
  })
  useMapMeasurementInteractions({
    containerRef: mapInstance.containerRef,
    mapRef: mapInstance.mapRef,
  })
  useMapMarkerInteractions({
    containerRef: mapInstance.containerRef,
    mapRef: mapInstance.mapRef,
  })
  useMapLocationTarget({
    mapRef: mapInstance.mapRef,
    mapReadyVersion: mapInstance.mapReadyVersion,
  })

  return {
    activeBasemapId: mapInstance.activeBasemapId,
    containerRef: mapInstance.containerRef,
    hoverCoordinate: mapInstance.hoverCoordinate,
    mapHealth: {
      ...mapInstance.mapHealth,
      overlayWarnings,
      ...(mapInstance.startupMapNotice === null
        ? {}
        : { startupMapNotice: mapInstance.startupMapNotice }),
    },
    mapRef: mapInstance.mapRef,
    rendererFailure: mapInstance.rendererFailure,
    handleBasemapChange: mapInstance.handleBasemapChange,
  }
}
