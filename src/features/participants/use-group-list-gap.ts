import { useMemo } from 'react'

import { describeGroupListGap } from './group-list-gap'
import { useParticipantStore } from './participant-store'

/** The current "group list may be incomplete" warning, or null [DON-402]. */
export function useGroupListGap(): string | null {
  const groups = useParticipantStore((state) => state.availableGroups)
  const devices = useParticipantStore((state) => state.availableDevices)
  const rejectedGroupCount = useParticipantStore((state) => state.groupsRejectedCount)
  const groupsObserved = useParticipantStore((state) => state.groupsObserved)
  const rosterComplete = useParticipantStore((state) => state.rosterComplete)
  const rosterLastKnown = useParticipantStore((state) => state.rosterLastKnown)
  const devicesCurrent = rosterComplete && !rosterLastKnown
  return useMemo(
    () => describeGroupListGap({ groups, devices, rejectedGroupCount, groupsObserved, devicesCurrent }),
    [groups, devices, rejectedGroupCount, groupsObserved, devicesCurrent],
  )
}
