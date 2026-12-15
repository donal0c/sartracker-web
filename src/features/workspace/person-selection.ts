import { create } from 'zustand'
import { useMissionStore } from '../mission/mission-store'

/** Store only identity. Every readback and Go to uses the current mission's latest People row. */
export const usePersonSelection = create<{ missionId: string; deviceId: string } | null>(() => null)

/** Share one read-only selection between People and the two live renderers. */
export function showPerson(deviceId: string): void {
  const { currentMission, phase } = useMissionStore.getState()
  if (currentMission && (phase === 'active' || phase === 'paused')) {
    usePersonSelection.setState({ missionId: currentMission.id, deviceId }, true)
  }
}

/** Discard the selection as soon as its mission or participant goes away. */
export function closePerson(): void {
  usePersonSelection.setState(null, true)
}
