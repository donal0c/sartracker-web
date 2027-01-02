import { useEffect, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'
import { useShallow } from 'zustand/react/shallow'

import type { RenderableMapId } from '../../lib/map-config'
import { syncBreadcrumbRemovalOverlay } from '../breadcrumb-removals/breadcrumb-removal-overlay'
import { useBreadcrumbRemovalStore } from '../breadcrumb-removals/breadcrumb-removal-runtime'
import { useMissionStore } from '../mission/mission-store'
import { createOperationalCrosshairCursor } from './map-cursors'
import { createMapPanClickGuard, isPointInsideMapContainer, shouldIgnoreMapInteraction } from './map-interaction-guards'
import { registerMapOverlaySync } from './register-map-overlay-sync'
import { useMapInteractionMode } from './use-map-interaction-mode'

/** How near a click must be to a breadcrumb to choose it. */
const CLICK_REACH_PX = 10

/** Shows a breadcrumb preview, and turns map clicks into choices while the operator is picking. */
export function useMapBreadcrumbRemovals({ activeBasemapId, containerRef, mapRef, mapReadyVersion }: {
  readonly activeBasemapId: RenderableMapId
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly mapRef: RefObject<maplibregl.Map | null>
  readonly mapReadyVersion: number
}): void {
  const { controller, draft, preview, record, showRemoved } = useBreadcrumbRemovalStore(useShallow(state => ({
    controller: state.controller, draft: state.draft, preview: state.preview, record: state.record, showRemoved: state.showRemoved,
  })))
  const picking = useMapInteractionMode() === 'breadcrumb_pick'
  const currentMissionId = useMissionStore(state => state.currentMission?.id ?? null)
  const missionPhase = useMissionStore(state => state.phase)

  useEffect(() => {
    const map = mapRef.current
    if (map === null) return
    return registerMapOverlaySync(map, 'breadcrumb-removals', 'breadcrumb-removals', () =>
      syncBreadcrumbRemovalOverlay(map, { draft, preview, record, showRemoved }))
  }, [activeBasemapId, draft, mapReadyVersion, mapRef, preview, record, showRemoved])

  useEffect(() => {
    const map = mapRef.current
    const container = containerRef.current
    if (!picking || map === null || container === null || controller === null) return
    const canvas = map.getCanvas()
    const guard = createMapPanClickGuard()
    canvas.style.cursor = createOperationalCrosshairCursor()
    const down = (event: PointerEvent) => guard.recordPointerDown({ x: event.clientX, y: event.clientY })
    const move = (event: PointerEvent) => guard.recordPointerMove({ x: event.clientX, y: event.clientY })
    const up = () => guard.recordPointerUp()
    const click = (event: MouseEvent) => {
      const bounds = container.getBoundingClientRect()
      if (!isPointInsideMapContainer({ x: event.clientX, y: event.clientY }, bounds) || shouldIgnoreMapInteraction({
        currentMissionId, missionPhase, target: event.target, interactiveSelector: 'button, input, select, label, textarea, a',
      })) return
      // Dragging the map is never a choice.
      if (guard.consumeClickSuppression()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      const x = event.clientX - bounds.left
      const y = event.clientY - bounds.top
      const at = map.unproject([x, y])
      controller.addSpot({
        lon: at.lng, lat: at.lat, radiusMetres: Math.max(0.5, at.distanceTo(map.unproject([x + CLICK_REACH_PX, y]))),
      })
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) controller.setPicking(false)
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('click', click, true)
    window.addEventListener('keydown', key)
    return () => {
      canvas.style.cursor = ''
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('click', click, true)
      window.removeEventListener('keydown', key)
    }
  }, [containerRef, controller, currentMissionId, mapRef, missionPhase, picking])
}
