import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { countPeopleWithoutPosition, type PersonRow } from '../../src/features/workspace/people-model'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import { usePeopleRows } from '../../src/features/workspace/use-people-rows'

it('counts direct enrolment before any fix, through roster loss, return and removal [DON-522]', () => {
  const root = createRoot(document.createElement('div'))
  const mission = useMissionStore.getState()
  const participants = useParticipantStore.getState()
  const tracking = useTrackingStore.getState()
  const device = { device_id: '707', name: 'Bravo', status: 'online' as const, unique_id: null, category: null, last_seen: null }
  const status = { ...tracking.status, mode: 'online' as const, warning: null }
  const snapshot = { devices: [], positions: [], breadcrumbs: [] }
  let people: readonly PersonRow[] = []
  let headline = ''
  /** Capture the same row and headline data committed by the workspace. */
  function Screen() {
    const rows = usePeopleRows()
    const statusText = useTrackingHeadline(countPeopleWithoutPosition(rows) > 0).text
    useLayoutEffect(() => {
      people = rows
      headline = statusText
    })
    return null
  }
  try {
    useMissionStore.setState({ currentMission: { id: 'm' } as never, phase: 'active' })
    useParticipantStore.setState({ activeMissionId: 'm', boundariesLoaded: true, rosterComplete: true, participants: [{
      id: 'p', mission_id: 'm', kind: 'device', traccar_device_id: '707', mission_team_id: null,
      provenance: 'explicit', effective_from: '2026-01-01T00:00:00Z', added_at: '2026-01-01T00:00:00Z',
      added_by: 'Coordinator', removed_at: null, removed_by: null,
    }] })
    useTrackingStore.setState({ status, snapshot })
    act(() => root.render(<Screen />))
    expect(people).toEqual([expect.objectContaining({
      deviceId: '707', name: expect.stringContaining('707'), canZoom: false, latitude: null, longitude: null,
      statusText: expect.stringContaining('Not listed'), tone: 'attention',
    })])
    expect(headline).not.toBe('Tracking OK')
    expect(useTrackingStore.getState().snapshot).toEqual(snapshot)
    act(() => useParticipantStore.setState({ rosterComplete: false }))
    expect(people[0]?.statusText).toContain('Roster unconfirmed')
    expect(people[0]?.statusText).not.toContain('Not listed')
    act(() => useParticipantStore.setState({ rosterComplete: true }))
    const fix = {
      id: 'fix', device_id: '707', lat: 52, lon: -9, timestamp: new Date().toISOString(), altitude: null,
      accuracy: null, speed: null, battery: null, source: null, data_origin: 'live' as const,
      cache_age_seconds: null, device_cache_stale: false,
    }
    act(() => {
      useParticipantStore.setState({ availableDevices: [device] })
      useTrackingStore.setState({ snapshot: { devices: [device], positions: [fix], breadcrumbs: [] } })
    })
    expect(people).toEqual([expect.objectContaining({ name: 'Bravo', tone: 'ok' })])
    expect(headline).toBe('Tracking OK')
    const enrolled = useParticipantStore.getState().participants
    const other = { ...enrolled[0]!, id: 'other', traccar_device_id: '708' }
    act(() => useParticipantStore.setState({ participants: [...enrolled, other] }))
    expect(people.map(person => person.deviceId)).toEqual(['708', '707'])
    expect(countPeopleWithoutPosition(people)).toBe(1)
    expect(headline).not.toBe('Tracking OK')
    act(() => useParticipantStore.setState({ participants: [...enrolled, {
      ...other, removed_at: '2026-01-02T00:00:00Z', removed_by: 'Coordinator',
    }] }))
    expect(people.map(person => person.deviceId)).toEqual(['707'])
    expect(headline).toBe('Tracking OK')
    act(() => useParticipantStore.setState({ availableDevices: [] }))
    expect(people).toEqual([expect.objectContaining({
      deviceId: '707', latitude: 52, longitude: -9, canZoom: true, tone: 'attention',
      cardStatus: expect.stringContaining('Last known'),
    })])
    expect(headline).not.toBe('Tracking OK')
    act(() => useParticipantStore.setState({ availableDevices: [device] }))
    expect(headline).toBe('Tracking OK')
    act(() => useTrackingStore.setState({ snapshot }))
    expect(people).toEqual([expect.objectContaining({ name: 'Bravo', statusText: 'No position yet' })])
    act(() => useMissionStore.setState({ currentMission: { id: 'next' } as never }))
    expect(people).toEqual([])
    act(() => {
      useMissionStore.setState({ currentMission: { id: 'm' } as never })
      useParticipantStore.setState({ participants: [] })
    })
    expect(people).toEqual([])
  } finally {
    act(() => root.unmount())
    useMissionStore.setState(mission)
    useTrackingStore.setState(tracking)
    useParticipantStore.setState(participants)
  }
})
