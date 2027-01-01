import { useEffect, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import { useDrawingStore } from '../drawings/drawing-store'
import {
  syncDrawingOverlay,
  syncDrawingPreviewOverlay,
} from '../drawings/sync-drawing-overlay'
import { getEffectiveDrawingTypeVisibility } from '../layers/effective-overlay-visibility'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { useVisibleDayItems } from '../outings/day-items'
import type { RenderableMapId } from '../../lib/map-config'
import { registerMapOverlaySync } from './register-map-overlay-sync'

type UseMapDrawingOverlaysOptions = {
  readonly activeBasemapId: RenderableMapId
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
}

/**
 * Keeps persisted and in-progress drawing overlays synchronized with the map.
 */
export function useMapDrawingOverlays(options: UseMapDrawingOverlaysOptions): void {
  const drawings = useVisibleDayItems(useDrawingStore((state) => state.drawings))
  const selectedDrawingId = useDrawingStore((state) => state.selectedDrawingId)
  const sketch = useDrawingStore((state) => state.sketch)
  const activeTool = useDrawingStore((state) => state.activeTool)
  const groupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const drawingTypeVisibility = useLayerVisibilityStore((state) => state.drawingTypeVisibility)
  const hiddenDrawingIds = useLayerVisibilityStore((state) => state.hiddenDrawingIds)

  useEffect(() => {
    const map = options.mapRef.current

    if (map === null) {
      return
    }

    const synchronizeOverlay = () => {
      syncDrawingOverlay(
        map,
        drawings,
        hiddenDrawingIds,
        getEffectiveDrawingTypeVisibility(groupVisibility, drawingTypeVisibility),
        selectedDrawingId,
      )
    }

    return registerMapOverlaySync(map, 'drawings', 'drawings', synchronizeOverlay)
  }, [
    drawings,
    groupVisibility,
    drawingTypeVisibility,
    hiddenDrawingIds,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
    selectedDrawingId,
  ])

  useEffect(() => {
    const map = options.mapRef.current

    if (map === null) {
      return
    }

    // What a tool is drawing always shows: Layers governs saved drawings
    // only, so an operator never places points blind [DON-406].
    const synchronizePreview = () => {
      syncDrawingPreviewOverlay(map, { sketch, activeTool })
    }

    return registerMapOverlaySync(map, 'drawing-preview', 'drawings', synchronizePreview)
  }, [
    activeTool,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
    sketch,
  ])
}
