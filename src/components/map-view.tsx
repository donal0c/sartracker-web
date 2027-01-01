import 'maplibre-gl/dist/maplibre-gl.css'

import { useEffect, useState } from 'react'

import { CoordinateBar } from './coordinate-bar'
import { useCoordinateToolStore } from '../features/coordinates/coordinate-tool-store'
import { BasemapSwitcher } from './basemap-switcher'
import { DrawingToolbar } from './drawing-toolbar'
import { FocusModeCoordinateMirror } from './focus-mode-coordinate-mirror'
import { GpxMapCoverageNotice } from './gpx-map-coverage-notice'
import { MapDegradedAlert } from './map-degraded-alert'
import { MapScaleReadout } from './map-scale-readout'
import { MapRendererUnavailable } from './map-renderer-unavailable'
import { LeafletFallbackMapView } from './leaflet-fallback-map-view'
import { getMapRendererMode } from '../features/map/map-renderer-mode'
import { useFocusModeStore } from '../features/focus-mode/focus-mode-store'
import { useFieldReadinessChecklist } from '../features/map/use-field-readiness-checklist'
import { useOfficialMapViewQualification } from '../features/map/use-official-map-view-qualification'
import { isOfficialMapId } from '../lib/map-config'
import { useOfflineMapCoverage } from '../features/map/use-offline-map-coverage'
import { useMapController } from '../features/map/use-map-controller'
import { useOfflineMapReadiness } from '../features/map/use-offline-map-readiness'
import { watchDiscovery } from '../features/map/discovery-notice'
import { watchIrishGrid } from '../features/map/irish-grid-display'
import { loadAppSettings } from '../infrastructure/settings-store/tauri-settings-store'
import {
  MAP_CATALOGUE_GROUPS,
  buildMapCatalogueGroups,
  type MapCatalogueGroup,
} from '../lib/map-config'

/**
 * Renders the operator-facing map shell around the map controller state.
 */
export function MapView() {
  if (getMapRendererMode() === 'leaflet') {
    return <LeafletFallbackMapView />
  }

  return <MapLibreMapView />
}

function MapLibreMapView() {
  const converting = useCoordinateToolStore(state => state.open)
  const focusModeActive = useFocusModeStore((state) => state.active)
  const {
    activeBasemapId,
    containerRef,
    handleBasemapChange,
    hoverCoordinate,
    mapHealth,
    mapRef,
    rendererFailure,
  } = useMapController()
  const { coverage, checkCurrentViewCoverage } = useOfflineMapCoverage(
    activeBasemapId,
    mapRef,
  )
  const officialView = useOfficialMapViewQualification(activeBasemapId, mapRef)
  const {checklist: fieldReadiness, officialMaps, viewCoverage} = useFieldReadinessChecklist(
    activeBasemapId, mapRef, officialView.result, officialView.coverage,
  )
  const offlineMapReadiness = useOfflineMapReadiness(activeBasemapId, officialMaps, fieldReadiness)
  const catalogueGroups = useOfficialMapCatalogueGroups()
  const [detail, setDetail] = useState('')
  const [gridStatus, setGridStatus] = useState('')
  useEffect(() => {
    if (activeBasemapId === 'official_discovery_topo' && mapRef.current) {
      const stopDetail = watchDiscovery(mapRef.current, setDetail)
      const stopGrid = watchIrishGrid(mapRef.current, setGridStatus, false)
      return () => { stopDetail(); stopGrid() }
    }
  }, [activeBasemapId, mapRef])

  if (rendererFailure !== null) {
    return <MapRendererUnavailable reason={rendererFailure} />
  }

  return (
    <div className="relative h-full w-full overflow-hidden bg-stone-950">
      <BasemapSwitcher
        activeBasemapId={activeBasemapId}
        catalogueGroups={catalogueGroups}
        coverage={isOfficialMapId(activeBasemapId) ? viewCoverage : coverage}
        fieldReadiness={fieldReadiness ?? undefined}
        mapHealth={mapHealth}
        offlineReadiness={offlineMapReadiness}
        onBasemapChange={handleBasemapChange}
        onCheckCoverage={isOfficialMapId(activeBasemapId) ? officialView.check : checkCurrentViewCoverage}
      />
      <DrawingToolbar />
      <div className="h-full w-full" data-testid="map-container" ref={containerRef}
        data-map-interaction-boundary={converting || undefined} />
      <MapDegradedAlert mapHealth={mapHealth} offlineReadiness={offlineMapReadiness}
        gridStatus={activeBasemapId === 'official_discovery_topo' ? gridStatus : ''}
        discoveryDetail={activeBasemapId === 'official_discovery_topo' ? detail : ''} />
      <GpxMapCoverageNotice />
      <MapScaleReadout mapRef={mapRef} />
      {!focusModeActive ? (
        <CoordinateBar
          latitude={hoverCoordinate.latitude}
          longitude={hoverCoordinate.longitude}
          source={hoverCoordinate.source}
        />
      ) : null}
      {focusModeActive ? (
        <FocusModeCoordinateMirror
          latitude={hoverCoordinate.latitude}
          longitude={hoverCoordinate.longitude}
        />
      ) : null}
    </div>
  )
}

function useOfficialMapCatalogueGroups(): readonly MapCatalogueGroup[] {
  const [catalogueGroups, setCatalogueGroups] = useState(MAP_CATALOGUE_GROUPS)

  useEffect(() => {
    let cancelled = false

    const refreshCatalogue = () => {
      void loadAppSettings()
        .then((settings) => {
          if (!cancelled) {
            setCatalogueGroups(buildMapCatalogueGroups(settings.officialMaps))
          }
        })
        .catch(() => {
          if (!cancelled) {
            setCatalogueGroups(buildMapCatalogueGroups())
          }
        })
    }

    refreshCatalogue()
    window.addEventListener('sartracker:settings-updated', refreshCatalogue)
    return () => {
      cancelled = true
      window.removeEventListener('sartracker:settings-updated', refreshCatalogue)
    }
  }, [])

  return catalogueGroups
}
