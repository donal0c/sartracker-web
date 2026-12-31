import { useMemo } from 'react'

import { useMissionStore } from '../mission/mission-store'
import { useTrackingStore } from '../tracking/tracking-store'
import type { NormalizedTrackingDevice } from '../tracking/tracking-types'
import { useParticipantStore } from './participant-store'

/**
 * Individual enrolments count even before the first fix. The server roster,
 * unlike the map, excludes retained devices. Only decorate readouts here.
 * Never send placeholder rows to persistence, the map or Add.
 */
export function useEnrolledDevices() {
  const missionId = useMissionStore(state => state.currentMission?.id)
  const phase = useMissionStore(state => state.phase)
  const online = useTrackingStore(state => state.status.mode === 'online')
  const activeId = useParticipantStore(state => state.activeMissionId)
  const participants = useParticipantStore(state => state.participants)
  const available = useParticipantStore(state => state.availableDevices)
  const lastKnown = useParticipantStore(state => state.rosterLastKnown)
  const complete = useParticipantStore(state => state.rosterComplete)
  const live = online && phase === 'active'
  const confirmed = complete && !lastKnown && live

  return useMemo(() => {
    const unlisted = new Map<string, string>()
    const direct = new Map<string, string>()
    if (!missionId || missionId !== activeId || (phase !== 'active' && phase !== 'paused')) return { direct, unlisted, confirmed }
    const roster = new Map(available.map(device => [device.device_id, device.name]))
    for (const participant of participants) {
      if (participant.mission_id === missionId && participant.kind === 'device' &&
          participant.removed_at === null && participant.traccar_device_id !== null) {
        const id = participant.traccar_device_id
        direct.set(id, roster.get(id) ?? `Device ${id}`)
        // A shared outage or pause already explains a retained roster. Only
        // single out a listed radio if a live feed still relies on an old list.
        if (!roster.has(id) || (live && lastKnown)) {
          unlisted.set(id, confirmed ? 'Not listed by server' : 'Roster unconfirmed')
        }
      }
    }
    return { direct, unlisted, confirmed }
  }, [activeId, available, confirmed, lastKnown, live, missionId, participants, phase])
}

/** Supplement the display without changing accepted source data. */
export function useEnrolledRoster() {
  const { direct, unlisted } = useEnrolledDevices()
  const snapshot = useTrackingStore(state => state.snapshot)
  return useMemo(() => {
    if (!direct.size) return { snapshot, unlisted }
    const shown = new Set(snapshot.devices.map(device => device.device_id))
    const extra: NormalizedTrackingDevice[] = []
    for (const [id, name] of direct) {
      if (!shown.has(id)) extra.push({
        device_id: id, name, status: 'unknown',
        last_seen: null, unique_id: null, category: null,
      })
    }
    return {
      snapshot: extra.length ? { ...snapshot, devices: [...snapshot.devices, ...extra] } : snapshot,
      unlisted,
    }
  }, [direct, unlisted, snapshot])
}
