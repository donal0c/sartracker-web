import { useEffect, useRef, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import { useDrawingStore } from '../drawings/drawing-store'
import { useGpxStore } from '../gpx/gpx-store'
import { useMarkerStore } from '../markers/marker-store'
import { useMissionStore } from '../mission/mission-store'
import { DRAWING_LABEL_LAYER_ID } from '../drawings/sync-drawing-overlay'
import {
  createMapPanClickGuard,
  isPointInsideMapContainer,
  shouldIgnoreDrawingMapClick,
} from './map-drawing-interactions'
import { createOperationalCrosshairCursor } from './map-cursors'
import { resolveClickedMapTarget } from './map-click-target-resolver'
import { useLayerVisibilityStore } from '../layers/layer-visibility-store'
import { selectVisibleDrawings } from '../layers/select-visible-map-evidence'
import {
  createTextLabelDragState,
  projectTextLabelCentre,
  resolveDraggableTextLabelId,
} from './text-label-drag'
import { useMapInteractionMode } from './use-map-interaction-mode'
import { showPerson } from '../workspace/person-selection'

export { createOperationalCrosshairCursor } from './map-cursors'

type UseMapDrawingInteractionsOptions = {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly mapRef: RefObject<maplibregl.Map | null>
}

/**
 * Owns click-driven drawing create/edit/select behavior on the live map surface.
 */
export function useMapDrawingInteractions(
  options: UseMapDrawingInteractionsOptions,
): void {
  const controller = useDrawingStore((state) => state.controller)
  const activeTool = useDrawingStore((state) => state.activeTool)
  const dialog = useDrawingStore((state) => state.dialog)
  const drawings = useDrawingStore((state) => state.drawings)
  const markers = useMarkerStore((state) => state.markers)
  const gpxImports = useGpxStore((state) => state.mapImports)
  const interactionMode = useMapInteractionMode()
  const currentMissionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const missionPhase = useMissionStore((state) => state.phase)
  const suppressLabelDragClickRef = useRef<number | null>(null)

  useEffect(() => {
    const map = options.mapRef.current
    if (map === null) {
      return
    }

    if (activeTool === 'line' || activeTool === 'search_area') {
      map.doubleClickZoom.disable()
      return () => {
        map.doubleClickZoom.enable()
      }
    }

    map.doubleClickZoom.enable()
    return
  }, [activeTool, options.mapRef])

  useEffect(() => {
    const map = options.mapRef.current
    if (map === null) {
      return
    }

    const canvas = map.getCanvas()
    canvas.style.cursor = activeTool === 'select' ? '' : createOperationalCrosshairCursor()

    return () => {
      canvas.style.cursor = ''
    }
  }, [activeTool, options.mapRef])

  useEffect(() => {
    if (controller === null) {
      return
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }

      if (activeTool === 'select' && dialog === null) {
        return
      }

      controller.cancelActiveTool()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [activeTool, controller, dialog])

  useEffect(() => {
    const map = options.mapRef.current
    const mapContainer = options.containerRef.current

    if (map === null || mapContainer === null || controller === null) {
      return
    }

    const panClickGuard = createMapPanClickGuard()
    let labelDrag: {
      pointerId: number
      pointerType: string
      restorePan: boolean
      drag: ReturnType<typeof createTextLabelDragState>
    } | null = null

    /** Release only the pan suspension owned by this gesture. */
    const releaseLabelDrag = () => {
      const active = labelDrag
      labelDrag = null
      if (active?.restorePan) map.dragPan.enable()
      return active?.drag
    }

    /** A cancellation or effect teardown must never save a new position. */
    const cancelLabelDrag = (event?: PointerEvent) => {
      if (!labelDrag || (event && event.pointerId !== labelDrag.pointerId)) return
      // The browser may still emit a click after a tool switch or lost capture.
      suppressLabelDragClickRef.current = labelDrag.pointerId
      panClickGuard.cancel()
      releaseLabelDrag()
    }
    const handleBlur = () => cancelLabelDrag()

    const resolveMapPoint = (event: MouseEvent) => {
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
        point: {
          x: event.clientX - containerBounds.left,
          y: event.clientY - containerBounds.top,
        },
        bounds: containerBounds,
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      // This press cannot produce a trailing click from an earlier gesture.
      if (suppressLabelDragClickRef.current === event.pointerId) suppressLabelDragClickRef.current = null
      // A new primary touch can have a different ID after a missed release.
      // A second finger or a different device must leave the drag alone.
      if (labelDrag) {
        const newPrimary = event.isPrimary && event.pointerType === labelDrag.pointerType
        if (event.pointerId !== labelDrag.pointerId && !newPrimary) return
        panClickGuard.cancel()
        releaseLabelDrag()
      }
      if (event.button !== 0) {
        panClickGuard.cancel()
        return
      }

      if (shouldIgnoreDrawingMapClick(currentMissionId, missionPhase, event.target)) {
        panClickGuard.cancel()
        return
      }

      const resolved = resolveMapPoint(event)
      if (resolved === null) {
        panClickGuard.cancel()
        return
      }

      panClickGuard.recordPointerDown(resolved.point)

      // In the internal select/fallback mode a pointer-down over a text label
      // begins a drag-to-move. The map's own drag-pan is suspended so the label
      // follows the pointer instead of panning the map.
      if (activeTool === 'select' && interactionMode === 'idle') {
        const visibility = useLayerVisibilityStore.getState()
        const labelId = resolveDraggableTextLabelId({
          drawings: selectVisibleDrawings(drawings, visibility),
          point: resolved.point,
          project: (coordinate) => map.project(coordinate),
          renderedLabelDrawingIds: readRenderedTextLabelDrawingIds(map, resolved.point),
        })
        const label = labelId === null ? undefined : drawings.find((drawing) => drawing.id === labelId)
        const centre = label === undefined ? null : projectTextLabelCentre(label, (coordinate) => map.project(coordinate))
        if (label !== undefined && centre !== null) {
          labelDrag = {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            restorePan: map.dragPan.isEnabled(),
            drag: createTextLabelDragState(label.id, resolved.point, centre),
          }
          if (labelDrag.restorePan) map.dragPan.disable()
        }
      }
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (labelDrag && event.pointerId !== labelDrag.pointerId) return
      // Re-entry or releasing left while another button is still pressed.
      if (labelDrag?.pointerType === 'mouse' && (event.buttons & 1) === 0) {
        cancelLabelDrag(event)
        return
      }
      const resolved = resolveMapPoint(event)
      if (resolved === null) {
        return
      }

      panClickGuard.recordPointerMove(resolved.point)

      if (labelDrag !== null) {
        labelDrag.drag.recordMove(resolved.point)
      }
    }

    const handlePointerUp = (event: PointerEvent) => {
      if (labelDrag && event.pointerId !== labelDrag.pointerId) return
      if (labelDrag?.pointerType === 'mouse' && event.button !== 0) {
        cancelLabelDrag(event)
        return
      }
      panClickGuard.recordPointerUp()

      const activeDrag = releaseLabelDrag()
      if (activeDrag?.hasMoved()) {
        suppressLabelDragClickRef.current = event.pointerId
        const resolved = resolveMapPoint(event)
        if (resolved !== null) {
          const labelCentre = activeDrag.centreAt(resolved.point)
          const lngLat = map.unproject([labelCentre.x, labelCentre.y])
          void controller.moveTextLabel(activeDrag.drawingId, lngLat.lng, lngLat.lat)
        }
      }
    }

    const handleClick = (event: MouseEvent) => {
      if (event instanceof PointerEvent && suppressLabelDragClickRef.current === event.pointerId) {
        suppressLabelDragClickRef.current = null
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }

      if (
        interactionMode === 'measurement_armed' ||
        shouldIgnoreDrawingMapClick(currentMissionId, missionPhase, event.target)
      ) {
        return
      }

      if (panClickGuard.consumeClickSuppression()) {
        return
      }

      const resolved = resolveMapPoint(event)
      if (resolved === null) {
        return
      }

      const { point } = resolved

      if (activeTool === 'select') {
        const target = resolveClickedMapTarget({
          includePeople: interactionMode === 'idle' && event.button === 0 && !event.ctrlKey,
          visibility: useLayerVisibilityStore.getState(),
          map,
          point,
          markers,
          drawings,
          gpxImports,
        })

        if (target.kind === 'person' && target.id !== null) {
          event.preventDefault()
          event.stopImmediatePropagation()
          showPerson(target.id)
        } else if (target.kind === 'drawing' && target.id !== null) {
          event.preventDefault()
          event.stopImmediatePropagation()
          controller.beginEdit(target.id)
        }

        return
      }

      const lngLat = map.unproject([point.x, point.y])

      if (activeTool === 'line' || activeTool === 'search_area') {
        event.preventDefault()
        event.stopImmediatePropagation()
        controller.appendSketchPoint(lngLat.lng, lngLat.lat)
        return
      }

      if (
        activeTool === 'range_ring' ||
        activeTool === 'bearing_line' ||
        activeTool === 'search_sector' ||
        activeTool === 'text_label'
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        controller.beginDialogAtPoint(activeTool, lngLat.lng, lngLat.lat)
      }
    }

    const handleDoubleClick = (event: MouseEvent) => {
      if (shouldIgnoreDrawingMapClick(currentMissionId, missionPhase, event.target)) return
      if (activeTool !== 'line' && activeTool !== 'search_area') {
        return
      }

      const resolved = resolveMapPoint(event)
      if (resolved === null) {
        return
      }

      event.preventDefault()
      event.stopImmediatePropagation()
      controller.completeSketch()
    }

    const handleContextMenu = (event: MouseEvent) => {
      if (shouldIgnoreDrawingMapClick(currentMissionId, missionPhase, event.target)) return
      if (activeTool !== 'line' && activeTool !== 'search_area') {
        return
      }

      const resolved = resolveMapPoint(event)
      if (resolved === null) {
        return
      }

      event.preventDefault()
      event.stopImmediatePropagation()
      controller.completeSketch()
    }

    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('pointermove', handlePointerMove, true)
    window.addEventListener('pointerup', handlePointerUp, true)
    window.addEventListener('pointercancel', cancelLabelDrag, true)
    window.addEventListener('lostpointercapture', cancelLabelDrag, true)
    window.addEventListener('blur', handleBlur)
    window.addEventListener('click', handleClick, true)
    window.addEventListener('dblclick', handleDoubleClick, true)
    window.addEventListener('contextmenu', handleContextMenu, true)

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('pointermove', handlePointerMove, true)
      window.removeEventListener('pointerup', handlePointerUp, true)
      window.removeEventListener('pointercancel', cancelLabelDrag, true)
      window.removeEventListener('lostpointercapture', cancelLabelDrag, true)
      window.removeEventListener('blur', handleBlur)
      cancelLabelDrag()
      window.removeEventListener('click', handleClick, true)
      window.removeEventListener('dblclick', handleDoubleClick, true)
      window.removeEventListener('contextmenu', handleContextMenu, true)
    }
  }, [
    activeTool,
    controller,
    currentMissionId,
    drawings,
    gpxImports,
    interactionMode,
    markers,
    missionPhase,
    options.containerRef,
    options.mapRef,
  ])
}

/**
 * Reads text-label drawing ids from the rendered label layer at a pointer
 * location. Falls back silently when the layer is not ready yet.
 */
function readRenderedTextLabelDrawingIds(
  map: maplibregl.Map,
  point: { readonly x: number; readonly y: number },
): readonly string[] {
  try {
    return map
      .queryRenderedFeatures([point.x, point.y], { layers: [DRAWING_LABEL_LAYER_ID] })
      .map((feature) => feature.properties?.drawingId)
      .filter((drawingId): drawingId is string => typeof drawingId === 'string')
  } catch {
    return []
  }
}
