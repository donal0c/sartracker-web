import { useMemo } from 'react'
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
  const trailBoundariesPending = useTrailBoundaryStatus(id ?? null) !== 'ready'
  const pauses = mission?.trail_pauses
  const saved = mission?.suspect_fixes
  const live = useSuspectFixes(id ?? null)
  const trailBoundaries = useMemo(() => createTrailBoundaries(
    pauses ?? [], outings ?? [], participants ?? [], events ?? [], checkpoints ?? [],
    [...(saved ?? []), ...(live ?? [])],
  ), [pauses, outings, participants, events, checkpoints, saved, live])
  return useMemo(() => ({ ...snapshot, trailBoundaries, trailBoundariesPending }),
    [snapshot, trailBoundaries, trailBoundariesPending])
}
