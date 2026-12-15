import { useEffect, type RefObject } from 'react'
import maplibregl from 'maplibre-gl'

import { useDrawingStore } from '../drawings/drawing-store'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { useGpxStore } from '../gpx/gpx-store'
import { useMissionStore } from '../mission/mission-store'
import { useMarkerStore } from '../markers/marker-store'
import {
  createMapPanClickGuard,
  isPointInsideMapContainer,
  shouldIgnoreMarkerMapClick,
} from './map-marker-interactions'
import { resolveClickedMapTarget } from './map-click-target-resolver'
import { openMapNotice } from './map-notice-popup'
import { useMapInteractionMode } from './use-map-interaction-mode'

type UseMapMarkerInteractionsOptions = {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly mapRef: RefObject<maplibregl.Map | null>
}

/**
 * Owns click-driven marker edit/create behavior on the live map surface.
 */
export function useMapMarkerInteractions(
  options: UseMapMarkerInteractionsOptions,
): void {
  const markerController = useMarkerStore((state) => state.controller)
  const drawings = useDrawingStore((state) => state.drawings)
  const gpxImports = useGpxStore((state) => state.mapImports)
  const interactionMode = useMapInteractionMode()
  const missionPhase = useMissionStore((state) => state.phase)
  const currentMissionId = useMissionStore((state) => state.currentMission?.id ?? null)

  useEffect(() => {
    const map = options.mapRef.current
    const mapContainer = options.containerRef.current

    if (map === null || mapContainer === null || markerController === null) {
      return
    }

    const panClickGuard = createMapPanClickGuard()
    let secondaryPress = false
    let hiddenEvidenceNotice: maplibregl.Popup | null = null

    const resolveContainerPoint = (event: MouseEvent | PointerEvent) => {
      const containerBounds = mapContainer.getBoundingClientRect()
      if (
        !isPointInsideMapContainer(
          { x: event.clientX, y: event.clientY },
          containerBounds,
        )
      ) {
        return null
      }

      return {
        x: event.clientX - containerBounds.left,
        y: event.clientY - containerBounds.top,
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      secondaryPress = event.target === map.getCanvas()
        && interactionMode === 'idle'
        && (event.button === 2 || (event.button === 0 && event.ctrlKey))
      if (event.button !== 0 && !secondaryPress) {
        panClickGuard.cancel()
        return
      }

      const point = resolveContainerPoint(event)
      if (point === null) {
        secondaryPress = false
        panClickGuard.cancel()
        return
      }

      panClickGuard.recordPointerDown(point)
    }

    const handlePointerMove = (event: PointerEvent) => {
      const point = resolveContainerPoint(event)
      if (point === null) {
        secondaryPress = false
        return
      }

      panClickGuard.recordPointerMove(point)
    }

    const handlePointerUp = (event: PointerEvent) => {
      handlePointerMove(event)
      panClickGuard.recordPointerUp()
    }

    const clearSecondaryPress = () => {
      secondaryPress = false
    }

    const cancelPress = () => {
      clearSecondaryPress()
      panClickGuard.cancel()
    }

    const handleMarkerAction = (event: MouseEvent, action: 'select' | 'create') => {
      if (shouldIgnoreMarkerMapClick(currentMissionId, missionPhase, event.target)) {
        return
      }

      if (panClickGuard.consumeClickSuppression()) {
        return
      }

      // The marker bridge refreshes on mission changes. Never defer a gesture
      // across that refresh or hit-test against the previous mission's markers.
      const currentMarkers = useMarkerStore.getState()
      const mission = useMissionStore.getState()
      if (
        interactionMode !== 'idle' ||
        mission.currentMission?.id !== currentMissionId ||
        mission.phase !== missionPhase ||
        currentMarkers.activeMissionId !== currentMissionId ||
        currentMarkers.loading ||
        currentMarkers.dialog !== null
      ) {
        return
      }

      const point = resolveContainerPoint(event)
      if (point === null) {
        return
      }

      const target = resolveClickedMapTarget({
        intent: action === 'create' ? 'place-marker' : 'select',
        includePeople: action === 'select',
        visibility: useLayerVisibilityStore.getState(),
        map,
        point,
        markers: currentMarkers.markers,
        drawings,
        gpxImports,
      })

      hiddenEvidenceNotice?.remove()
      hiddenEvidenceNotice = null
      if (target.kind === 'marker') {
        if (action === 'select' && target.id !== null) markerController.beginEdit(target.id)
        return
      }

      if (target.kind === 'hidden_evidence') {
        const lngLat = map.unproject([point.x, point.y])
        hiddenEvidenceNotice = openMapNotice(map, lngLat, 'A hidden marker is near this location. Show its layer in Map Workspace before editing or placing another marker here.', { closeOnClick: false })
        return
      }
      if (action === 'create' && target.kind === 'empty') {
        const lngLat = map.unproject([point.x, point.y])
        markerController.beginCreateAt(lngLat.lat, lngLat.lng)
      }
    }

    const handleMarkerClick = (event: MouseEvent) => {
      clearSecondaryPress()
      if (event.button === 0) handleMarkerAction(event, 'select')
    }

    // MapLibre waits for mouseup on macOS and drops rotation gestures.
    // A real press is required so keyboard menus don't invent coordinates.
    const handleContextMenu = (event: maplibregl.MapMouseEvent) => {
      if (!secondaryPress) return
      clearSecondaryPress()
      const original = event.originalEvent
      if (original.target !== map.getCanvas()) return
      if (original.button !== 2 && !(original.button === 0 && original.ctrlKey)) return
      handleMarkerAction(original, 'create')
    }

    map.on('contextmenu', handleContextMenu)
    window.addEventListener('keydown', clearSecondaryPress, true)
    window.addEventListener('blur', clearSecondaryPress)
    window.addEventListener('pointercancel', cancelPress, true)
    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('pointermove', handlePointerMove, true)
    window.addEventListener('pointerup', handlePointerUp, true)
    window.addEventListener('click', handleMarkerClick, true)

    return () => {
      map.off('contextmenu', handleContextMenu)
      window.removeEventListener('keydown', clearSecondaryPress, true)
      window.removeEventListener('blur', clearSecondaryPress)
      window.removeEventListener('pointercancel', cancelPress, true)
      hiddenEvidenceNotice?.remove()
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('pointermove', handlePointerMove, true)
      window.removeEventListener('pointerup', handlePointerUp, true)
      window.removeEventListener('click', handleMarkerClick, true)
    }
  }, [
    currentMissionId,
    drawings,
    gpxImports,
    interactionMode,
    markerController,
    missionPhase,
    options.containerRef,
    options.mapRef,
  ])
}
