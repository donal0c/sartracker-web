import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import maplibregl from 'maplibre-gl'

import {
  MAP_CENTER,
  MAP_DEFAULT_ZOOM,
  getRenderableMapLabel,
  type RenderableMapId,
} from '../../lib/map-config'
import {
  createDegradedMapHealth,
  createLoadingMapHealth,
  type MapHealth,
} from '../../lib/map-health'
import { visibleBasemapHealth } from './visible-basemap-health'
import {
  persistBasemapPreference,
  readStoredBasemap,
  readStoredMapPreference,
} from '../../lib/map-preferences'
import { loadAppSettings } from '../../infrastructure/settings-store/tauri-settings-store'
import { resolveStartupMapRestore } from './startup-map-restore'
import { createRasterStyle, IRELAND_MAX_BOUNDS } from './map-style'
import { applyMapStylePreservingCamera } from './apply-map-style-preserving-camera'
import { refuseStylelessMapWrites } from './refuse-styleless-map-writes'
import { isTileErrorEvent } from './is-tile-error-event'
import { reportTrackingSourceErrors } from './tracking-source-error-report'
import { registerOfficialMapProtocol } from './official-map-protocol'
import { DISCOVERY, observeDiscoveryRequest } from './discovery-grid-source'
import { registerCoverageTileProtocol } from '../tracking/coverage-tile-protocol'
import { useCoverageStore } from '../tracking/coverage-store'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'

export type HoverCoordinate = {
  readonly latitude: number | null
  readonly longitude: number | null
  /**
   * Whose position this is: the ground under the pointer, or the map centre before the pointer
   * has been over the map. The bar says which, so neither is read out as a person's (DON-372).
   */
  readonly source: 'cursor' | 'map-centre'
}

const EMPTY_HOVER_COORDINATE: HoverCoordinate = {
  latitude: null,
  longitude: null,
  source: 'cursor',
}

export type MapInstanceController = {
  readonly activeBasemapId: RenderableMapId
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly hoverCoordinate: HoverCoordinate
  readonly mapHealth: MapHealth
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
  /** Why a stored official map could not be restored at startup, until the operator picks a map. */
  readonly startupMapNotice: string | null
  /** Why the map renderer could not start (for example WebGL unavailable); null when it started. */
  readonly rendererFailure: string | null
  readonly handleBasemapChange: (nextBasemapId: RenderableMapId) => void
}

/**
 * Owns the MapLibre instance lifecycle, basemap/style switching, hover state,
 * and health reporting.
 */
export function useMapInstance(): MapInstanceController {
  const initialBasemapId = readStoredBasemap()
  const storedMapPreferenceRef = useRef(readStoredMapPreference())
  const operatorChoseMapRef = useRef(false)
  const initialBasemapIdRef = useRef(initialBasemapId)
  const initialStyleRef = useRef(createRasterStyle(initialBasemapId))
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const previousBasemapIdRef = useRef<RenderableMapId | null>(null)
  const previousStyleRetryVersionRef = useRef(0)
  const activeBasemapIdRef = useRef<RenderableMapId>(initialBasemapId)
  const lastLoggedMapHealthRef = useRef<string | null>(null)
  const contextLostRef = useRef(false)
  const styleFailureRef = useRef<string | null>(null)
  const hoverCoordinateFrameRef = useRef<number | null>(null)
  const pendingHoverCoordinateRef = useRef<HoverCoordinate>(EMPTY_HOVER_COORDINATE)
  const [activeBasemapId, setActiveBasemapId] = useState<RenderableMapId>(initialBasemapId)
  const [mapReadyVersion, setMapReadyVersion] = useState(0)
  const [styleRetryVersion, setStyleRetryVersion] = useState(0)
  const [hoverCoordinate, setHoverCoordinate] = useState<HoverCoordinate>(EMPTY_HOVER_COORDINATE)
  const [startupMapNotice, setStartupMapNotice] = useState<string | null>(null)
  const [rendererFailure, setRendererFailure] = useState<string | null>(null)
  const [mapHealth, setMapHealth] = useState<MapHealth>(() =>
    createLoadingMapHealth(getRenderableMapLabel(initialBasemapId)),
  )
  const style = useMemo(() => createRasterStyle(activeBasemapId), [activeBasemapId])

  useEffect(() => registerOfficialMapProtocol(maplibregl), [])
  useEffect(() => registerCoverageTileProtocol(maplibregl, (failure) => {
    useCoverageStore.getState().controller?.notifyRendererFailure(failure)
  }), [])

  /** Applies an operator's map choice; it always wins over startup restore. */
  function handleBasemapChange(nextBasemapId: RenderableMapId) {
    operatorChoseMapRef.current = true
    setStartupMapNotice(null)
    applyBasemap(nextBasemapId)
  }

  function applyBasemap(nextBasemapId: RenderableMapId) {
    persistBasemapPreference(nextBasemapId)
    const previousBasemapId = activeBasemapIdRef.current
    if (nextBasemapId === previousBasemapId) {
      if (styleFailureRef.current === null) return
      setStyleRetryVersion((version) => version + 1)
    }
    activeBasemapIdRef.current = nextBasemapId
    styleFailureRef.current = null
    const label = getRenderableMapLabel(nextBasemapId)
    setMapHealth(contextLostRef.current
      ? createDegradedMapHealth(label, 'WebGL context lost')
      : createLoadingMapHealth(label))
    setActiveBasemapId(nextBasemapId)
    void recordDiagnosticEvent({
      level: 'info',
      category: 'map',
      event: 'basemap_changed',
      fields: {
        previousBasemapId,
        nextBasemapId,
        screenWidth: typeof window === 'undefined' ? null : window.innerWidth,
        screenHeight: typeof window === 'undefined' ? null : window.innerHeight,
        devicePixelRatio: typeof window === 'undefined' ? null : window.devicePixelRatio,
      },
    })
  }

  // An official map starts on the online default until its package is
  // verified, then is restored; a stored choice is never silently dropped.
  // Only real map changes are persisted, so the startup default never
  // overwrites the stored choice [DON-304].
  useEffect(() => {
    const storedMapId = storedMapPreferenceRef.current
    if (storedMapId === null || storedMapId === initialBasemapIdRef.current) return
    let cancelled = false
    void loadAppSettings()
      .then((settings) => settings.officialMaps, () => null)
      .then((officialMaps) => {
        if (cancelled || operatorChoseMapRef.current) return
        const restore = resolveStartupMapRestore({ storedMapId, officialMaps })
        if (restore.kind === 'restore') {
          applyBasemap(restore.mapId)
        } else if (restore.kind === 'unavailable') {
          setStartupMapNotice(restore.message)
        }
        if (restore.kind !== 'none') {
          void recordDiagnosticEvent({
            level: restore.kind === 'restore' ? 'info' : 'warn',
            category: 'map',
            event: restore.kind === 'restore' ? 'stored_map_restored' : 'stored_map_unavailable',
            fields: { mapId: restore.mapId },
          })
        }
      })
    return () => {
      cancelled = true
    }
    // Runs once per map instance: startup restore only.
  }, [])

  useEffect(() => {
    const signature = `${activeBasemapId}:${mapHealth.status}:${mapHealth.message}`
    if (lastLoggedMapHealthRef.current === signature) {
      return
    }
    lastLoggedMapHealthRef.current = signature
    void recordDiagnosticEvent({
      level: mapHealth.status === 'degraded' ? 'warn' : 'info',
      category: 'map',
      event: 'map_health_changed',
      fields: {
        basemapId: activeBasemapId,
        status: mapHealth.status,
        message: mapHealth.message,
      },
    })
  }, [activeBasemapId, mapHealth])

  useEffect(() => {
    if (containerRef.current === null || mapRef.current !== null) {
      return
    }

    let map: maplibregl.Map
    try {
      map = new maplibregl.Map({
        container: containerRef.current,
        style: initialStyleRef.current,
        center: [...MAP_CENTER],
        zoom: MAP_DEFAULT_ZOOM,
        maxBounds: IRELAND_MAX_BOUNDS,
        transformRequest: url => observeDiscoveryRequest(url, map?.style && map.getSource(DISCOVERY)),
      })
    } catch (error) {
      // MapLibre throws here when WebGL is unavailable or the GPU is
      // blocklisted. Uncaught, it would unmount the whole shell [DON-288].
      const reason = error instanceof Error ? error.message : String(error)
      // Reported from a task, like other renderer events, not during the effect body.
      queueMicrotask(() => setRendererFailure(reason))
      void recordDiagnosticEvent({
        level: 'error',
        category: 'map',
        event: 'map_renderer_unavailable',
        fields: { reason: reason.slice(0, 500) },
      })
      return
    }
    refuseStylelessMapWrites(map)
    // Before any source exists, so the WAR-06 probe misses none of the
    // tracking source's errors (DON-353). Write-only.
    const stopTrackingSourceErrorReport = reportTrackingSourceErrors(map)

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right')
    // The pointer is tracked with DOM pointer events on the map element, which keep firing during
    // a drag (MapLibre suppresses its own mousemove while panning), in screen pixels so a camera
    // move or a layout change re-reads the ground under it (DON-372).
    const mapElement = containerRef.current
    let pointerOnScreen: { readonly clientX: number; readonly clientY: number } | null = null
    let pointerHasBeenOnMap = false
    const clearCursorReading = () => {
      pointerOnScreen = null
      scheduleHoverCoordinate(EMPTY_HOVER_COORDINATE)
    }
    const rereadUnderPointer = () => {
      if (pointerOnScreen === null) {
        if (pendingHoverCoordinateRef.current.source === 'map-centre') {
          const center = map.getCenter()
          scheduleHoverCoordinate({ latitude: center.lat, longitude: center.lng, source: 'map-centre' })
        }
        return
      }
      // Over a panel, control or warning instead of the map itself: no cursor reading.
      const canvasContainer = map.getCanvasContainer()
      const under = document.elementFromPoint(pointerOnScreen.clientX, pointerOnScreen.clientY)
      if (under === null || !canvasContainer.contains(under)) {
        scheduleHoverCoordinate(EMPTY_HOVER_COORDINATE)
        return
      }
      const box = canvasContainer.getBoundingClientRect()
      const ground = map.unproject([pointerOnScreen.clientX - box.left, pointerOnScreen.clientY - box.top])
      scheduleHoverCoordinate({ latitude: ground.lat, longitude: ground.lng, source: 'cursor' })
    }
    const handlePointerMove = (event: PointerEvent) => {
      pointerHasBeenOnMap = true
      pointerOnScreen = { clientX: event.clientX, clientY: event.clientY }
      rereadUnderPointer()
    }
    mapElement.addEventListener('pointermove', handlePointerMove)
    mapElement.addEventListener('pointerleave', clearCursorReading)
    map.on('move', rereadUnderPointer)
    map.on('resize', rereadUnderPointer)
    map.on('load', () => {
      // Until the pointer is over the map, the bar shows the map centre and says so. Once the
      // pointer has been on the map (even while it was loading), the bar is the cursor's (DON-372).
      if (pointerHasBeenOnMap) {
        return
      }
      const center = map.getCenter()
      pendingHoverCoordinateRef.current = {
        latitude: center.lat,
        longitude: center.lng,
        source: 'map-centre',
      }
      setHoverCoordinate(pendingHoverCoordinateRef.current)
    })
    // Idle includes failed tiles. During continuous overlay updates it may
    // never arrive, so also check the selected raster after its events settle.
    let checkTimer = 0
    const inspect = (settled: boolean, moved = false) => {
      if (styleFailureRef.current !== null || contextLostRef.current || map.isMoving()) return
      const next = visibleBasemapHealth(map, activeBasemapIdRef.current, settled)
      setMapHealth(current => {
        if (!moved && next.status === 'loading' && current.status === 'degraded') return current
        return current.message === next.message ? current : next
      })
    }
    const schedule = (delay = 150) => {
      if (checkTimer || map.isMoving()) return
      checkTimer = window.setTimeout(() => {
        checkTimer = 0
        if (contextLostRef.current || styleFailureRef.current !== null || map.isMoving()) return
        const id = activeBasemapIdRef.current
        const pending = map.style && map.getSource(id) && !map.isSourceLoaded(id)
        inspect(!pending && map.loaded())
        // A final 404 with a cached parent can be silent. Recheck only
        // while this raster still has work, never to age out a failure.
        if (pending) schedule(500)
      }, delay)
    }
    map.on('moveend', () => {
      inspect(false, true)
      schedule()
    })
    map.on('sourcedataloading', event => {
      if (event.sourceId === activeBasemapIdRef.current) schedule()
    })
    map.on('sourcedata', event => {
      if (event.sourceId === activeBasemapIdRef.current) schedule()
    })
    map.on('error', event => {
      if (isTileErrorEvent(event)) schedule()
    })
    map.on('idle', () => {
      window.clearTimeout(checkTimer)
      checkTimer = 0
      inspect(true)
    })
    map.on('webglcontextlost', () => {
      contextLostRef.current = true
      if (styleFailureRef.current !== null) return
      setMapHealth(createDegradedMapHealth(getRenderableMapLabel(activeBasemapIdRef.current), 'WebGL context lost'))
    })
    map.on('webglcontextrestored', () => {
      contextLostRef.current = false
      if (styleFailureRef.current !== null) return
      setMapHealth(createLoadingMapHealth(getRenderableMapLabel(activeBasemapIdRef.current)))
      schedule()
    })
    const publishPendingHoverCoordinate = () => {
      hoverCoordinateFrameRef.current = null
      setHoverCoordinate(pendingHoverCoordinateRef.current)
    }
    const scheduleHoverCoordinate = (coordinate: HoverCoordinate) => {
      pendingHoverCoordinateRef.current = coordinate
      if (hoverCoordinateFrameRef.current !== null) {
        return
      }
      hoverCoordinateFrameRef.current = window.requestAnimationFrame(publishPendingHoverCoordinate)
    }

    mapRef.current = map
    window.setTimeout(() => {
      setMapReadyVersion((version) => version + 1)
    }, 0)
    if (typeof window !== 'undefined') {
      ;(window as Window & { __SARTRACKER_MAP__?: maplibregl.Map }).__SARTRACKER_MAP__ = map
    }
    previousBasemapIdRef.current = initialBasemapIdRef.current

    return () => {
      if (hoverCoordinateFrameRef.current !== null) {
        window.cancelAnimationFrame(hoverCoordinateFrameRef.current)
        hoverCoordinateFrameRef.current = null
      }
      window.clearTimeout(checkTimer)
      stopTrackingSourceErrorReport()
      mapElement.removeEventListener('pointermove', handlePointerMove)
      mapElement.removeEventListener('pointerleave', clearCursorReading)
      map.remove()
      if (typeof window !== 'undefined') {
        delete (window as Window & { __SARTRACKER_MAP__?: maplibregl.Map }).__SARTRACKER_MAP__
      }
      mapRef.current = null
      previousBasemapIdRef.current = null
    }
  }, [])

  useEffect(() => {
    const map = mapRef.current

    if (map === null || (previousBasemapIdRef.current === activeBasemapId &&
        previousStyleRetryVersionRef.current === styleRetryVersion)) {
      return
    }

    previousBasemapIdRef.current = activeBasemapId
    previousStyleRetryVersionRef.current = styleRetryVersion
    return applyMapStylePreservingCamera(map, style, {
      onFailure: (message) => {
        styleFailureRef.current = message
        setMapHealth(createDegradedMapHealth(getRenderableMapLabel(activeBasemapId), message))
      },
      onUnchanged: () => {
        if (!contextLostRef.current) setMapHealth(visibleBasemapHealth(map, activeBasemapId, map.loaded()))
      },
    })
  }, [activeBasemapId, style, styleRetryVersion])

  return {
    activeBasemapId,
    containerRef,
    hoverCoordinate,
    mapHealth,
    mapRef,
    mapReadyVersion,
    startupMapNotice,
    rendererFailure,
    handleBasemapChange,
  }
}
