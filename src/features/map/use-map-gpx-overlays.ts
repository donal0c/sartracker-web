import { useEffect, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import { useGpxStore } from '../gpx/gpx-store'
import { syncGpxOverlay } from '../gpx/sync-gpx-overlay'
import { getEffectiveGpxTracksVisible } from '../layers/effective-overlay-visibility'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import type { RenderableMapId } from '../../lib/map-config'
import { registerMapOverlaySync } from './register-map-overlay-sync'

type UseMapGpxOverlaysOptions = {
  readonly activeBasemapId: RenderableMapId
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
}

let activeMap: maplibregl.Map | null = null

/** This fallback has no GPX overlay. Do not send a delayed zoom to a replacement map. */
export function zoomGpx(bounds: [[number, number], [number, number]]) {
  if (!activeMap) throw new Error('GPX map unavailable. Return to the main map.')
  activeMap.fitBounds(bounds, { padding: 48, maxZoom: 16, duration: 0 })
}

/**
 * Keeps GPX overlays synchronized with the current style and layer visibility.
 */
export function useMapGpxOverlays(options: UseMapGpxOverlaysOptions): void {
  const imports = useGpxStore((state) => state.mapImports)
  const groupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const hiddenImportIds = useLayerVisibilityStore((state) => state.hiddenGpxImportIds)

  useEffect(() => {
    const map = options.mapRef.current

    if (map === null) {
      return
    }

    const synchronizeOverlay = () => {
      syncGpxOverlay(
        map,
        imports,
        getEffectiveGpxTracksVisible(groupVisibility)
          ? hiddenImportIds
          : imports.map((candidate) => candidate.id),
      )
    }

    const stop = registerMapOverlaySync(map, 'gpx', 'gpx', synchronizeOverlay)
    activeMap = map
    return () => {
      if (activeMap === map) activeMap = null
      stop()
    }
  }, [
    groupVisibility,
    hiddenImportIds,
    imports,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])
}
