import { useEffect, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import type { RenderableMapId } from '../../lib/map-config'
import { getEffectiveMeasurementsVisible } from '../layers/effective-overlay-visibility'
import { useMeasurementStore } from '../measurements/measurement-store'
import {
  syncMeasurementOverlay,
  syncMeasurementPreviewOverlay,
} from '../measurements/sync-measurement-overlay'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { registerMapOverlaySync } from './register-map-overlay-sync'

type UseMapMeasurementOverlaysOptions = {
  readonly activeBasemapId: RenderableMapId
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
}

/**
 * Keeps completed and in-progress measurement overlays synchronized with the map.
 */
export function useMapMeasurementOverlays(
  options: UseMapMeasurementOverlaysOptions,
): void {
  const measurements = useMeasurementStore((state) => state.measurements)
  const mode = useMeasurementStore((state) => state.mode)
  const draftStart = useMeasurementStore((state) => state.draftStart)
  const hoverPoint = useMeasurementStore((state) => state.hoverPoint)
  const groupVisibility = useLayerVisibilityStore((state) => state.groupVisibility)
  const measurementsVisible = useLayerVisibilityStore((state) => state.measurementsVisible)
  const hiddenMeasurementIds = useLayerVisibilityStore((state) => state.hiddenMeasurementIds)

  useEffect(() => {
    const map = options.mapRef.current
    if (map === null) {
      return
    }

    // While Measure is armed every measurement shows, whatever Layers says,
    // so the operator sees what the tool has made. Once it is put down,
    // Layers decides again [DON-406].
    const synchronizeOverlay = () => {
      if (mode === 'armed') {
        syncMeasurementOverlay(map, measurements, [])
        return
      }
      syncMeasurementOverlay(
        map,
        getEffectiveMeasurementsVisible(groupVisibility, measurementsVisible) ? measurements : [],
        hiddenMeasurementIds,
      )
    }

    return registerMapOverlaySync(map, 'measurements', 'measurements', synchronizeOverlay)
  }, [
    groupVisibility,
    hiddenMeasurementIds,
    measurements,
    measurementsVisible,
    mode,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])

  useEffect(() => {
    const map = options.mapRef.current
    if (map === null) {
      return
    }

    // The line being measured always shows [DON-406].
    const synchronizePreview = () => {
      syncMeasurementPreviewOverlay(map, { draftStart, hoverPoint })
    }

    return registerMapOverlaySync(map, 'measurement-preview', 'measurements', synchronizePreview)
  }, [
    draftStart,
    hoverPoint,
    options.activeBasemapId,
    options.mapReadyVersion,
    options.mapRef,
  ])
}
