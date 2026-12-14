import { useMemo } from 'react'
import { createTrailBoundaries } from '../../../shared/trail-path.mjs'
import { useMissionStore } from '../mission/mission-store'
import { useOutingStore } from '../outings/outing-store'
import { useParticipantStore } from '../participants/participant-store'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { useTrackingStore } from '../tracking/tracking-store'
import type { TrackingSnapshot } from '../tracking/tracking-types'

/** Rebuild map geometry when the operator changes a boundary, even without a new fix. */
export function useTrailSnapshot(): TrackingSnapshot {
  const snapshot = useTrackingStore(state => state.snapshot)
  const mission = useMissionStore(state => state.currentMission)
  const id = mission?.id
  const outings = useOutingStore(state => state.activeMissionId === id ? state.outings : null)
  const participants = useParticipantStore(state => state.activeMissionId === id ? state.participants : null)
  const events = useParticipantStore(state => state.activeMissionId === id ? state.membershipEvents : null)
  const checkpoints = useParticipantStore(state => state.activeMissionId === id ? state.backfillCheckpoints : null)
  const outingsReady = useOutingStore(state => !state.loading && state.error === null)
  const participantsReady = useParticipantStore(state => !state.loading && state.error === null)
  const trailBoundariesPending = id !== undefined && isMissionModelEnabled() &&
    (!outings || !participants || !outingsReady || !participantsReady)
  const pauses = mission?.trail_pauses
  const trailBoundaries = useMemo(() => createTrailBoundaries(
    pauses ?? [], outings ?? [], participants ?? [], events ?? [], checkpoints ?? [],
  ), [pauses, outings, participants, events, checkpoints])
  return useMemo(() => ({ ...snapshot, trailBoundaries, trailBoundariesPending }),
    [snapshot, trailBoundaries, trailBoundariesPending])
}
