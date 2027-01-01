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
const listeners = new Set<() => void>()

/** Recheck group zoom availability when switching to or from fallback. */
export function watchGpxMap(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Read the mounted GPX renderer at click time. The fallback has no GPX overlay. */
export function currentGpxMap() {
  return activeMap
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
    if (!map) return
    activeMap = map
    listeners.forEach(listener => listener())
    return () => {
      if (activeMap !== map) return
      activeMap = null
      listeners.forEach(listener => listener())
    }
  }, [options.mapReadyVersion, options.mapRef])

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

    return registerMapOverlaySync(map, 'gpx', 'gpx', synchronizeOverlay)
  }, [
    groupVisibility,
    hiddenImportIds,
    imports,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])
}
