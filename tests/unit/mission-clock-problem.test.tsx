import { act, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrackingDetails } from '../../src/components/workspace/workspace-chrome'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import type { NormalizedTrackingPosition, TrackingConnectionStatus, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import { assessMissionClock, findEarlyReports, useMissionClockProblem, type MissionClockProblem } from '../../src/features/workspace/mission-clock-problem'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { describeTrackingHeadline, useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import type { Mission, MissionParticipant } from '../../src/infrastructure/mission-store/tauri-mission-store'

const START = '2026-08-20T11:00:00.000Z'
const LATER = '2026-08-20T11:05:00.000Z'
const at = (time: string) => Date.parse(`2026-08-20T${time}Z`)
const person = (deviceId: string, effectiveFrom: string): MissionParticipant => ({
  id: `person-${deviceId}`, mission_id: 'mission-1', kind: 'device', traccar_device_id: deviceId, mission_team_id: null,
  provenance: 'explicit', effective_from: effectiveFrom, added_at: effectiveFrom, added_by: 'Coordinator',
  removed_at: null, removed_by: null, traccar_group_id: null, team_name: null,
})
const SCOPE = createParticipationScope({ participants: [person('11', START), person('12', LATER)], membershipEvents: [] })
/** A live position; anything else about it does not matter here. */
const livePosition = (deviceId: string, time: string, extra: Partial<NormalizedTrackingPosition> = {}) => ({
  device_id: deviceId, timestamp: `2026-08-20T${time}.000Z`, lat: 52, lon: -9.7, data_origin: 'live', device_cache_stale: false, ...extra,
}) as NormalizedTrackingPosition
/** A server answer with these positions. */
const answer = (positions: readonly NormalizedTrackingPosition[]) => ({
  devices: [], positions, breadcrumbs: [],
}) as unknown as TrackingSnapshot
const MISSION_BEHIND: MissionClockProblem = { affected: 'mission', until: START }

/** Describes the headline of a running, healthy mission with one clock problem. */
function headline(
  missionClock: MissionClockProblem | null,
  overrides: Partial<Parameters<typeof describeTrackingHeadline>[0]> = {},
) {
  const status: TrackingConnectionStatus = {
    mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
  }
  return describeTrackingHeadline({
    status, phase: 'active', positions: [], ingestRejected: 0, evidenceState: 'healthy', evidenceLossAcknowledged: false,
    conflictCount: 0, stationaryCount: 0, notedCount: 0, coverage: { status: 'inactive' }, hiddenLocationCount: 0,
    allLocationsHidden: false, mapUpdateFailed: false, missionClock, ...overrides,
  })
}

describe('laptop clock behind the mission start [audit B4a]', () => {
  it('lasts until the clock has passed the start of the mission and of everyone taking part', () => {
    expect(assessMissionClock(START, SCOPE, at('10:10:00'))).toEqual(MISSION_BEHIND)
    expect(assessMissionClock(START, null, at('10:59:59.999'))).toEqual(MISSION_BEHIND)
    expect(assessMissionClock(START, SCOPE, at('11:00:00'))).toEqual({ affected: 'people', count: 1, until: LATER })
    expect(assessMissionClock(START, SCOPE, at('11:05:00'))).toBeNull()
  })

  it('never says Tracking OK, and says what is not being recorded', () => {
    expect(headline(null).text).toBe('Tracking OK')
    const mission = headline(MISSION_BEHIND)
    expect(mission).toMatchObject({ condition: 'clock', tone: 'alert', problems: ['Clock behind start'] })
    expect(mission.alarm).toMatch(/^LAPTOP CLOCK IS BEHIND THE MISSION START: positions timed before .+ are not being recorded$/u)
    const people = headline({ affected: 'people', count: 2, until: LATER })
    expect(people).toMatchObject({ condition: 'clock', tone: 'alert' })
    expect(people.alarm).toContain('2 people')
  })

  it('gives the start with its UTC offset, because a local time happens twice when the clocks go back', () => {
    for (const problem of [MISSION_BEHIND, { affected: 'people', count: 2, until: LATER } as const]) {
      expect(headline(problem).issues.join(' ')).toMatch(/\d{2}:\d{2}:\d{2} GMT[+-]\d{2}:\d{2}/u)
    }
  })

  it('stays in the alarm and the advice when another alarm leads', () => {
    const offline = { mode: 'offline' as const, consecutiveFailures: 3, recovered: false, lastSuccessAt: null, warning: null }
    for (const [condition, overrides] of [
      ['paused', { phase: 'paused' }], ['lost', { status: offline }],
      ['map', { mapUpdateFailed: true }], ['record', { evidenceState: 'degraded' }],
    ] as const) {
      const result = headline(MISSION_BEHIND, overrides)
      expect(result.condition).toBe(condition)
      expect(result.problems).toContain('Clock behind start')
      expect(result.alarm).toContain('laptop clock is behind the mission start')
      expect(renderToStaticMarkup(<TrackingDetails headline={result} onClose={() => undefined} />)).toContain('Do not move the clock forward')
    }
  })

  it('makes a quiet connection status an alarm, and keeps its own advice and Reconnect', () => {
    const idle = { mode: 'idle' as const, consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null }
    const reconnecting = { ...idle, warning: 'Reconnecting to tracking.', warningCodes: ['tracking_reconnecting' as const] }
    for (const [condition, status] of [['disconnected', idle], ['reconnecting', reconnecting]] as const) {
      const result = headline(MISSION_BEHIND, { status })
      expect(result).toMatchObject({ condition, tone: 'alert' })
      expect(result.problems[0]).toBe('Clock behind start')
      expect(result.text).toContain('Laptop clock is earlier')
      expect(result.alarm).toMatch(/^LAPTOP CLOCK IS BEHIND THE MISSION START: .+; positions are not updating yet$/u)
      const panel = renderToStaticMarkup(<TrackingDetails headline={result} onClose={() => undefined} />)
      expect(panel).toContain('No live positions yet.')
      expect(panel).not.toContain('The latest positions received')
      expect(panel).toContain('Do not move the clock forward')
      expect(panel.includes('data-testid="ws-reconnect"')).toBe(condition === 'disconnected')
    }
  })

  it('never promises saving, and goes by the recorded start, not when someone was added or whether the map shows them', () => {
    const paused = { phase: 'paused' as const }
    const record = { evidenceState: 'degraded' }
    for (const overrides of [{}, paused, record]) {
      const mission = headline(MISSION_BEHIND, overrides)
      expect(mission.issues.join(' ')).not.toMatch(/from then on/u)
      expect(mission.issues.join(' ')).toContain('Anyone whose own recorded start is later may not be recorded until that start')
      const people = headline({ affected: 'people', count: 1, until: LATER }, overrides)
      expect(people.issues.join(' ')).not.toMatch(/from then on/u)
      expect(people.alarm).toContain('is earlier than the recorded start of 1 person')
      expect(people.alarm).toContain('except for any earlier period they were taking part')
      // History can be chosen from before the time someone was added, and locations can be hidden.
      for (const words of [mission, people].flatMap((result) => [result.alarm, ...result.issues])) {
        expect(words).not.toMatch(/added|on the map/u)
      }
    }
  })
})

describe('live positions timed before the recorded start [audit S3]', () => {
  const now = at('11:10:00')
  const NOW = new Date(now).toISOString()
  const old = { device_cache_stale: true }

  it('alarms for each person whose position moves on but is still before their own start', () => {
    const firstSeen = new Map<string, string>()
    const assess = (...positions: NormalizedTrackingPosition[]) =>
      assessMissionClock(START, SCOPE, now, findEarlyReports(SCOPE, answer(positions), NOW, firstSeen))
    // The last known positions, however often they are repeated or however old they are.
    for (let poll = 0; poll < 3; poll += 1) expect(assess(livePosition('11', '10:58:00'), livePosition('12', '09:00:00', old))).toEqual({ affected: 'unconfirmed', count: 2 })
    // One is known to be new. The other is not recorded either, so both are counted.
    expect(assess(livePosition('11', '10:59:59', old), livePosition('12', '09:00:00', old))).toEqual({ affected: 'positions', count: 2, until: LATER })
    expect(assess(livePosition('11', '10:59:59'), livePosition('12', '11:04:58'))).toEqual({ affected: 'positions', count: 2, until: LATER })
    // One person is recorded again; the other's alarm stays, old or not, until theirs is too.
    expect(assess(livePosition('11', '11:00:00'), livePosition('12', '11:04:59', old))).toEqual({ affected: 'positions', count: 1, until: LATER })
    expect(assess(livePosition('11', '11:00:00'), livePosition('12', '11:05:00'))).toBeNull()
  })

  it('ignores positions that are saved earlier, without a trustworthy time, or from someone not taking part', () => {
    const firstSeen = new Map<string, string>()
    for (const time of ['10:58:00', '10:59:00']) {
      expect(findEarlyReports(SCOPE, answer([livePosition('99', time), livePosition('11', time, { data_origin: 'cache' }),
        livePosition('12', time, { fix_time_unverified: true })]), NOW, firstSeen)).toEqual([])
    }
  })

  it('does not take an answer from before the start as what was known at the start', () => {
    const firstSeen = new Map<string, string>()
    const find = (time: string, answeredAt: string | null) => findEarlyReports(SCOPE, answer([livePosition('11', time)]), answeredAt, firstSeen)
    expect(find('10:57:00', null)).toEqual([{ from: START, confirmed: false }])
    expect(find('10:58:00', '2026-08-20T10:59:59.999Z')).toEqual([{ from: START, confirmed: false }])
    expect(find('10:59:00', START)).toEqual([{ from: START, confirmed: false }])
    expect(find('10:59:30', START)).toEqual([{ from: START, confirmed: true }])
  })

  it('takes the first position of someone listed without one as unconfirmed, and only a later one as new', () => {
    const firstSeen = new Map<string, string>()
    const find = (...positions: NormalizedTrackingPosition[]) => findEarlyReports(SCOPE, answer(positions), NOW, firstSeen)
    expect(find()).toEqual([])
    for (let poll = 0; poll < 2; poll += 1) expect(find(livePosition('11', '10:58:00'))).toEqual([{ from: START, confirmed: false }])
    expect(find(livePosition('11', '10:59:00'))).toEqual([{ from: START, confirmed: true }])
  })

  it.each([['after', '11:01:00', null], ['before', '10:59:00', START]])(
    "counts a position seen while someone's joining is still being saved as their first, when it is %s the start of the group", (_name, first, from) => {
      const group: MissionParticipant = { ...person('11', START), kind: 'group', traccar_device_id: null, mission_team_id: 'team-1', traccar_group_id: '101', team_name: 'Team A' }
      const joined = '2026-08-20T11:05:00.001Z'
      const saving = createParticipationScope({ participants: [group], membershipEvents: [], observedCurrentMembers: [{ deviceId: '30', groupStart: START }] })
      const saved = createParticipationScope({ participants: [group], membershipEvents: [{
        id: 'event-1', sequence: 1, mission_id: 'mission-1', mission_team_id: 'team-1', traccar_device_id: '30', change: 'member', observed_at: joined }] })
      const firstSeen = new Map<string, string>()
      // The answer that showed the joining came just before the time saved for it.
      const find = (scope: typeof SCOPE, time: string, answeredAt: string) => findEarlyReports(scope, answer([livePosition('30', time)]), answeredAt, firstSeen)
      const early = find(saving, first, LATER)
      expect(early).toEqual([{ from, confirmed: false }])
      expect(assessMissionClock(START, saving, now, early)).toEqual({ affected: 'unconfirmed', count: 1 })
      expect(find(saved, first, LATER)).toEqual([{ from: joined, confirmed: false }])
      expect(find(saved, '11:02:00', NOW)).toEqual([{ from: joined, confirmed: true }])
    })

  it('starts afresh for someone removed and added again', () => {
    const firstSeen = new Map<string, string>()
    const find = (scope: typeof SCOPE, time: string) => findEarlyReports(scope, answer([livePosition('11', time)]), NOW, firstSeen)
    expect(find(SCOPE, '10:58:00')).toEqual([{ from: START, confirmed: false }])
    expect(find(createParticipationScope({ participants: [], membershipEvents: [] }), '10:58:00')).toEqual([])
    const again = createParticipationScope({ participants: [person('11', LATER)], membershipEvents: [] })
    expect(find(again, '10:59:00')).toEqual([{ from: LATER, confirmed: false }])
  })

  it('is amber, not an alarm and never Tracking OK, until a new report shows which it is', () => {
    const result = headline({ affected: 'unconfirmed', count: 2 })
    expect(result).toMatchObject({ condition: 'attention', tone: 'warning', problems: ['2 not recorded yet'] })
    expect(result.alarm).toBeUndefined()
    expect(result.clockProblem).toBeUndefined()
    expect(result.text).toContain('taken before their recorded start, so not recorded')
    expect(result.text).toContain("check this laptop's clock")
  })

  it('leaves the clock-behind alarm in charge when both are true', () => {
    expect(assessMissionClock(START, SCOPE, at('10:10:00'), [{ from: START, confirmed: true }])).toEqual(MISSION_BEHIND)
  })

  it('says what is not recorded and to check the clock, whichever alarm leads, without claiming the clock is wrong', () => {
    const problem: MissionClockProblem = { affected: 'positions', count: 2, until: LATER }
    const result = headline(problem)
    expect(result).toMatchObject({ condition: 'notRecorded', tone: 'alert', problems: ['Not being recorded'] })
    expect(result.alarm).toBe("POSITIONS ARE NOT BEING RECORDED: the latest live positions of 2 people are timed before their recorded start; check this laptop's clock")
    expect(result.text).toMatch(/GMT[+-]\d{2}:\d{2}/u)
    for (const shown of [result, headline(problem, { mapUpdateFailed: true }), headline(problem, { evidenceState: 'degraded' })]) {
      expect(shown.alarm).toContain("check this laptop's clock")
      const panel = document.createElement('div')
      panel.innerHTML = renderToStaticMarkup(<TrackingDetails headline={shown} onClose={() => undefined} />)
      expect(panel.textContent!.split('against a phone')).toHaveLength(2)
      expect(panel.textContent).not.toContain('clock is earlier')
    }
  })
})

describe('watching the laptop clock [audit B4a]', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    useMissionStore.setState(useMissionStore.getInitialState())
    useParticipantStore.setState(useParticipantStore.getInitialState())
    useTrackingStore.setState(useTrackingStore.getInitialState())
  })

  it('raises and clears by itself with no tracking update', async () => {
    vi.setSystemTime(LATER)
    useMissionStore.setState({ phase: 'active', currentMission: { id: 'mission-1', start_time: START } as Mission })
    useParticipantStore.setState({ activeMissionId: 'mission-1', boundariesLoaded: true, scope: SCOPE })
    /** Shows the hook's current answer. */
    function Probe() { return <p>{JSON.stringify(useMissionClockProblem())}</p> }
    const container = document.createElement('div')
    const shown = () => JSON.parse(container.textContent!) as MissionClockProblem | null
    const root = createRoot(container)
    await act(async () => root.render(<Probe />))
    expect(shown()).toBeNull()
    vi.setSystemTime('2026-08-20T10:10:00.000Z')
    await act(async () => vi.advanceTimersByTime(1_000))
    expect(shown()).toEqual(MISSION_BEHIND)
    vi.setSystemTime(START)
    await act(async () => vi.advanceTimersByTime(1_000))
    expect(shown()).toMatchObject({ affected: 'people' })
    vi.setSystemTime(LATER)
    await act(async () => vi.advanceTimersByTime(1_000))
    expect(shown()).toBeNull()
    await act(async () => root.unmount())
  })

  it('never shows a new position with a green headline when it is timed before the start [audit S3]', async () => {
    vi.setSystemTime('2026-08-20T11:10:00.000Z')
    const status = (lastSuccessAt: string): TrackingConnectionStatus => ({
      mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt, warning: null,
    })
    const receive = (time: string) => useTrackingStore.setState({
      snapshot: { devices: [], breadcrumbs: [], positions: [livePosition('11', time)] },
    })
    useMissionStore.setState({ phase: 'active', currentMission: { id: 'mission-2', start_time: START } as Mission })
    useParticipantStore.setState({ activeMissionId: 'mission-2', boundariesLoaded: true, scope: SCOPE })
    useTrackingStore.setState({ status: status('2026-08-20T11:10:00.000Z') })
    receive('10:58:00')
    const committed: string[] = []
    /** Records what each finished draw shows. */
    function Probe() {
      const time = useTrackingStore((state) => state.snapshot.positions[0]?.timestamp)
      const { condition } = useTrackingHeadline()
      useLayoutEffect(() => { committed.push(`${time} ${condition}`) })
      return null
    }
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(<Probe />))
    expect(committed.at(-1)).toBe('2026-08-20T10:58:00.000Z attention')
    await act(async () => receive('10:59:00'))
    const withNewPosition = committed.filter((text) => text.startsWith('2026-08-20T10:59'))
    expect(withNewPosition.length).toBeGreaterThan(0)
    expect(withNewPosition.filter((text) => !text.endsWith(' notRecorded'))).toEqual([])
    await act(async () => root.unmount())
  })
})
