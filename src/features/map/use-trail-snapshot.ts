import { useMemo } from 'react'
import { createRemovedTrails, cutRemovedTrails } from '../breadcrumb-removals/removed-trails'
import { useBreadcrumbRemovalStatus, useBreadcrumbRemovalStore } from '../breadcrumb-removals/breadcrumb-removal-runtime'
import { createDayFilter, projectDayDots } from '../outings/search-day-filter'
import { useCoverageFilterStore } from '../tracking/coverage-filter-store'
import { useExactBreadcrumbDotStore } from '../tracking/exact-breadcrumb-dot-store'
import { createTrailBoundaries } from '../../../shared/trail-path.mjs'
import { useMissionStore } from '../mission/mission-store'
import { useOutingStore } from '../outings/outing-store'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { useSuspectFixes } from '../tracking/suspect-fixes'
import { useTrackingStore } from '../tracking/tracking-store'
import type { TrackingSnapshot } from '../tracking/tracking-types'

/** A mission awaiting recovery has no current ID, but its fixes are still scoped. */
export function useTrailBoundaryStatus(id: string | null): 'ready' | 'loading' | 'failed' {
  const phase = useMissionStore(state => state.phase)
  const outings = useOutingStore(state => state.activeMissionId !== id ? 'loading'
    : state.trailOutings !== null ? 'ready' : state.loading ? 'loading' : 'failed')
  const participants = useParticipantStore(state => state.activeMissionId !== id || state.loading
    ? 'loading' : state.boundariesLoaded ? 'ready' : 'failed')
  if (phase === 'recovery') return 'loading'
  if (!isMissionModelEnabled() || (phase === 'idle' && id === null)) return 'ready'
  if (id === null) return 'loading'
  if (outings === 'failed' || participants === 'failed') return 'failed'
  return outings === 'ready' && participants === 'ready' ? 'ready' : 'loading'
}

/** Rebuild map geometry when the operator changes a boundary, even without a new fix. */
export function useTrailSnapshot(): TrackingSnapshot {
  const snapshot = useTrackingStore(state => state.snapshot)
  const mission = useMissionStore(state => state.currentMission)
  const id = mission?.id
  const outings = useOutingStore(state => state.activeMissionId === id ? state.trailOutings : null)
  const participants = useParticipantStore(state => state.activeMissionId === id ? state.participants : null)
  const events = useParticipantStore(state => state.activeMissionId === id ? state.membershipEvents : null)
  const checkpoints = useParticipantStore(state => state.activeMissionId === id ? state.backfillCheckpoints : null)
  // Without a current list, a line could run through removed breadcrumbs.
  const removalsKnown = useBreadcrumbRemovalStatus(id ?? null) === 'ready'
  const removals = useBreadcrumbRemovalStore(state => state.missionId === id ? state.record : null)
  // Stored fixes are held to the same times as the live trail. Until those are known, no line is drawn.
  const includesAt = useParticipantStore(state => isMissionModelEnabled() && state.activeMissionId === id ? state.scope.includesAt : undefined)
  const removedTrails = useMemo(() => createRemovedTrails(removals, includesAt), [removals, includesAt])
  const trailBoundariesPending = useTrailBoundaryStatus(id ?? null) !== 'ready' || !removalsKnown
  const pauses = mission?.trail_pauses
  const saved = mission?.suspect_fixes
  const live = useSuspectFixes(id ?? null)
  const missionBoundaries = useMemo(() => createTrailBoundaries(
    pauses ?? [], outings ?? [], participants ?? [], events ?? [], checkpoints ?? [],
    [...(saved ?? []), ...(live ?? [])],
  ), [pauses, outings, participants, events, checkpoints, saved, live])
  const trailBoundaries = useMemo(() => cutRemovedTrails(missionBoundaries, removedTrails),
    [missionBoundaries, removedTrails])
  const omissions = useCoverageFilterStore(state => state.missionId === id ? state.dayOmissions : null)
  const trailDayFilter = useMemo(() => outings && omissions ? createDayFilter(outings, omissions) : null,
    [outings, omissions])
  return useMemo(() => ({ ...snapshot, trailBoundaries, trailBoundariesPending, trailDayFilter, removedTrails }),
    [snapshot, trailBoundaries, trailBoundariesPending, trailDayFilter, removedTrails])
}

/** Both renderers use the same dot projection, independent of evidence inspection. */
export function useMapDots(snapshot: TrackingSnapshot) {
  const state = useExactBreadcrumbDotStore(store => store.state)
  const missionId = useMissionStore(s => s.currentMission?.id ?? null)
  const missing = useOutingStore(s => s.activeMissionId !== missionId || s.trailOutings === null)
  const filtered = useCoverageFilterStore(s => s.missionId === missionId && s.dayOmissions.length > 0)
  const filter = snapshot.trailDayFilter
  return useMemo(() => filtered && missing && state.status === 'ready'
    ? { status: 'loading' as const, missionId: state.missionId }
    : projectDayDots(state, filter ?? null), [state, filter, filtered, missing])
}
