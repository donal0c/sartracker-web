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
export function useEnrolledRoster() {
  const missionId = useMissionStore(state => state.currentMission?.id)
  const activeId = useParticipantStore(state => state.activeMissionId)
  const participants = useParticipantStore(state => state.participants)
  const available = useParticipantStore(state => state.availableDevices)
  const confirmed = useParticipantStore(state => state.rosterComplete && !state.rosterLastKnown)
  const snapshot = useTrackingStore(state => state.snapshot)

  return useMemo(() => {
    const unlisted = new Map<string, string>()
    if (!missionId || missionId !== activeId) return { snapshot, unlisted }
    const direct = new Set<string>()
    for (const participant of participants) {
      if (participant.mission_id === missionId && participant.kind === 'device' &&
          participant.removed_at === null && participant.traccar_device_id !== null) {
        direct.add(participant.traccar_device_id)
      }
    }
    if (!direct.size) return { snapshot, unlisted }
    const roster = new Map(available.map(device => [device.device_id, device]))
    const shown = new Set(snapshot.devices.map(device => device.device_id))
    const extra: NormalizedTrackingDevice[] = []
    for (const id of direct) {
      const listed = roster.get(id)
      if (!listed) unlisted.set(id, confirmed ? 'Not listed by server' : 'Roster unconfirmed')
      if (!shown.has(id)) extra.push({
        device_id: id, name: listed?.name ?? `Device ${id}`, status: 'unknown',
        last_seen: null, unique_id: null, category: null,
      })
    }
    return {
      snapshot: extra.length ? { ...snapshot, devices: [...snapshot.devices, ...extra] } : snapshot,
      unlisted,
    }
  }, [activeId, available, confirmed, missionId, participants, snapshot])
}
