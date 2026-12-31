import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { buildDeviceWorkspaceRows, buildDeviceWorkspaceSummary } from '../../src/features/tracking/device-workspace-model'
import { useEnrolledRoster } from '../../src/features/participants/use-enrolled-roster'
import { describeTrackingFeed } from '../../src/features/tracking/persistent-tracking-health'
import {
  countPeopleNeedingAttention, countPeopleWithoutPosition, selectExceptionsForMap, type PersonRow,
} from '../../src/features/workspace/people-model'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import { usePeopleRows } from '../../src/features/workspace/use-people-rows'

it('keeps the roster warning beside a stale position [DON-522]', () => {
  const { headline } = describeTrackingFeed({ mode: 'online', warning: null }, 1, 0, '', false, true)
  expect(headline).toContain('1 position not current')
  expect(headline).toContain('Check the device roster')
})

it.each(['active', 'paused'] as const)('prioritises individual problems during a shared outage (%s) [DON-522]', phase => {
  const root = createRoot(document.createElement('div'))
  const mission = useMissionStore.getState()
  const participants = useParticipantStore.getState()
  const tracking = useTrackingStore.getState()
  const now = Date.now()
  const status = {
    ...tracking.status, mode: phase === 'active' ? 'offline' as const : 'idle' as const,
    warning: null, lastSuccessAt: new Date(now).toISOString(),
  }
  // Two direct enrolments plus a healthy group member. The older fix must
  // come first despite that radio's name sorting last.
  const devices = ['Alpha', 'Zulu', 'Bravo'].map(name => ({
    device_id: name, name, status: 'online' as const, unique_id: null, category: null, last_seen: null,
  }))
  const positions = devices.map(({ name }) => ({
    id: name, device_id: name, lat: 52, lon: -9, altitude: null, speed: null, battery: null,
    timestamp: new Date(now - (name === 'Zulu' ? 600_000 : 60_000)).toISOString(),
    accuracy: null, source: null, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
  }))
  let people: readonly PersonRow[] = []
  let header = ''
  /** Read the committed People priority and Devices guidance together. */
  function Screen() {
    const rows = usePeopleRows()
    const roster = useEnrolledRoster()
    const devices = buildDeviceWorkspaceRows(roster.snapshot, [], undefined, undefined, status.mode, roster.unlisted)
    useLayoutEffect(() => {
      people = rows
      header = buildDeviceWorkspaceSummary(devices, status, phase).headline
    })
    return null
  }
  try {
    useMissionStore.setState({ phase, currentMission: { id: 'outage' } as never })
    useParticipantStore.setState({
      activeMissionId: 'outage', availableDevices: devices, rosterComplete: true, rosterLastKnown: true,
      participants: ['Alpha', 'Zulu'].map(id => ({
        id, mission_id: 'outage', kind: 'device' as const, traccar_device_id: id, mission_team_id: null,
        provenance: 'explicit' as const, effective_from: '2026-01-01T00:00:00Z', added_at: '2026-01-01T00:00:00Z',
        added_by: 'Coordinator', removed_at: null, removed_by: null,
      })),
    })
    useTrackingStore.setState({ status, snapshot: { devices, positions, breadcrumbs: [] } })
    act(() => root.render(<Screen />))
    expect(people.map(person => person.name)).toEqual(['Zulu', 'Alpha', 'Bravo'])
    expect(selectExceptionsForMap(people).map(person => person.name)).toEqual(['Zulu'])
    expect(countPeopleNeedingAttention(people)).toBe(phase === 'paused' ? 1 : 3)
    expect(header).not.toContain('Check the device roster')
    act(() => useParticipantStore.setState({ availableDevices: devices.slice(1) }))
    expect(people).toHaveLength(3)
    expect(people.find(row => row.deviceId === 'Alpha')?.statusText).toContain('Roster unconfirmed')
    expect(countPeopleNeedingAttention(people)).toBe(phase === 'paused' ? 2 : 3)
    expect(header).toContain('Check the device roster')
  } finally {
    act(() => root.unmount())
    useMissionStore.setState(mission)
    useTrackingStore.setState(tracking)
    useParticipantStore.setState(participants)
  }
})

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
  let problems: readonly string[] = []
  let deviceHeader = ''
  /** Capture the same row and headline data committed by the workspace. */
  function Screen() {
    const rows = usePeopleRows()
    const health = useTrackingHeadline(countPeopleWithoutPosition(rows) > 0)
    const roster = useEnrolledRoster()
    const devices = buildDeviceWorkspaceRows(roster.snapshot, [], undefined, undefined, 'online', roster.unlisted)
    useLayoutEffect(() => {
      people = rows
      headline = health.text
      problems = health.problems
      deviceHeader = buildDeviceWorkspaceSummary(devices, status, 'active').headline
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
    expect(problems).toContain('1 not listed')
    expect(deviceHeader).toBe('Check the device roster')
    act(() => useParticipantStore.setState({ rosterComplete: false }))
    expect(problems).toContain('1 roster unconfirmed')
    expect(people[0]?.statusText).toContain('Roster unconfirmed')
    expect(people[0]?.statusText).not.toContain('Not listed')
    act(() => useParticipantStore.setState({ rosterComplete: true }))
    const fix = {
      id: 'fix', device_id: '707', lat: 52, lon: -9, timestamp: new Date(Date.now() - 150_000).toISOString(), altitude: null,
      accuracy: null, speed: null, battery: null, source: null, data_origin: 'live' as const,
      cache_age_seconds: null, device_cache_stale: false,
    }
    act(() => {
      useParticipantStore.setState({ availableDevices: [device] })
      useTrackingStore.setState({ snapshot: { devices: [device], positions: [fix], breadcrumbs: [] } })
    })
    expect(people).toEqual([expect.objectContaining({ name: 'Bravo', tone: 'ok' })])
    expect(deviceHeader).toBe('Tracking feed healthy.')
    expect(people[0]?.cardStatus).toContain('2 min ago')
    expect(headline).toBe('Tracking OK')
    act(() => useParticipantStore.setState({ rosterLastKnown: true }))
    expect(problems).toContain('1 roster unconfirmed')
    expect(people[0]?.statusText).toContain('Roster unconfirmed')
    expect(people[0]?.cardStatus).toContain('Last known')
    act(() => useParticipantStore.setState({ rosterLastKnown: false }))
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
    expect(deviceHeader).toBe('Check the device roster')
    expect(people[0]?.cardStatus).toContain('2 min ago')
    expect(headline).not.toBe('Tracking OK')
    act(() => useTrackingStore.setState({ snapshot: {
      devices: [device], positions: [{ ...fix, device_cache_stale: true }], breadcrumbs: [],
    } }))
    expect(deviceHeader).toContain('1 position not current')
    expect(deviceHeader).toContain('Check the device roster')
    act(() => useTrackingStore.setState({ status: { ...status, mode: 'offline' } }))
    expect(people[0]?.statusText).not.toContain('Not listed by server')
    expect(problems).not.toContain('1 not listed')
    act(() => {
      useMissionStore.setState({ phase: 'paused' })
      useTrackingStore.setState({ status: { ...status, mode: 'idle' } })
    })
    expect(people[0]?.statusText).not.toContain('position not confirmed before the pause')
    expect(problems).not.toContain('1 roster unconfirmed')
    act(() => {
      useMissionStore.setState({ phase: 'active' })
      useTrackingStore.setState({ status, snapshot: { devices: [device], positions: [fix], breadcrumbs: [] } })
    })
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
