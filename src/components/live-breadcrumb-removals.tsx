import { lazy, useMemo } from 'react'

import { useBreadcrumbRemovalStore } from '../features/breadcrumb-removals/breadcrumb-removal-runtime'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { getMapRendererMode } from '../features/map/map-renderer-mode'
import { useMissionStore } from '../features/mission/mission-store'
import { useCoverageStore } from '../features/tracking/coverage-store'
import { useTrackingStore } from '../features/tracking/tracking-store'
import { LazyScreenBoundary } from './lazy-screen-boundary'

// Only a running search needs it, so it stays out of app startup.
const BreadcrumbRemovalPanel = lazy(async () => ({
  default: (await import('./breadcrumb-removal-panel')).BreadcrumbRemovalPanel,
}))

/** Removes or puts back breadcrumbs on the live map, for the mission that is running. */
export function LiveBreadcrumbRemovals() {
  const state = useBreadcrumbRemovalStore()
  const missionId = useMissionStore(mission => mission.currentMission?.id ?? null)
  const drawings = useDrawingStore(store => store.drawings)
  const roster = useTrackingStore(store => store.snapshot.devices)
  const manifest = useCoverageStore(store => store.state.status !== 'inactive' && store.state.missionId === missionId ? store.state.manifest : null)
  const areas = useMemo(() => drawings
    .filter(drawing => drawing.mission_id === missionId && (drawing.type === 'search_area' || drawing.type === 'search_sector'))
    .map(drawing => ({ id: drawing.id, label: drawing.name })), [drawings, missionId])
  // Include people with recorded breadcrumbs who have since left the live list.
  const people = useMemo(() => {
    const names = new Map(roster.map(device => [device.device_id, device.name]))
    for (const { key } of manifest?.chunks ?? []) if (!names.has(key.device_id)) names.set(key.device_id, key.device_id)
    return [...names].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label))
  }, [roster, manifest])
  if (state.controller === null) return null
  // A save that failed as its mission closed is still shown after it closes.
  if (missionId === null || state.missionId !== missionId) {
    return state.problem === null ? null : (
      <div className="sar-inline-alert mb-4 p-2 text-xs" role="alert" data-testid="breadcrumb-removals-problem">
        <p>{state.problem}</p>
        <button className="sar-button mt-1 px-3 py-1.5" type="button" onClick={state.controller.dismissProblem}>Dismiss</button>
      </div>
    )
  }
  return (
    <LazyScreenBoundary screen="Breadcrumb removal">
      <BreadcrumbRemovalPanel state={state} controller={state.controller} areas={areas} people={people}
        canPick={getMapRendererMode() === 'maplibre'} previewPlace="map" />
    </LazyScreenBoundary>
  )
}
