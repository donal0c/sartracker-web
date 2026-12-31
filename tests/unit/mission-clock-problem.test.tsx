import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrackingDetails } from '../../src/components/workspace/workspace-chrome'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import type { NormalizedTrackingPosition, TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import { assessMissionClock, useMissionClockProblem, type MissionClockProblem } from '../../src/features/workspace/mission-clock-problem'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'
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
  /** A live position; anything else about it does not matter here. */
  const position = (deviceId: string, time: string, extra: Partial<NormalizedTrackingPosition> = {}) => ({
    device_id: deviceId, timestamp: `2026-08-20T${time}.000Z`, data_origin: 'live', device_cache_stale: false, ...extra,
  }) as NormalizedTrackingPosition
  const old = { device_cache_stale: true }

  it('counts each person whose latest position is before their own start, and clears once it is not', () => {
    const assess = (...positions: NormalizedTrackingPosition[]) => assessMissionClock(START, SCOPE, now, positions)
    expect(assess(position('11', '10:59:59'), position('12', '11:04:59'))).toEqual({ affected: 'positions', count: 2, until: LATER })
    expect(assess(position('11', '11:00:00'), position('12', '11:04:59'))).toEqual({ affected: 'positions', count: 1, until: LATER })
    expect(assess(position('11', '11:00:00'), position('12', '11:05:00'))).toBeNull()
    expect(assess()).toBeNull()
    // Not taking part, saved earlier, or without a trustworthy time: each has its own handling.
    expect(assess(position('99', '10:00:00'), position('11', '10:59:59', { data_origin: 'cache' }),
      position('12', '10:59:59', { fix_time_unverified: true }))).toBeNull()
  })

  it('does not alarm for one radio that is off, but does when a very fast clock makes every position look old', () => {
    expect(assessMissionClock(START, SCOPE, now, [position('11', '11:09:00'), position('12', '09:00:00', old)])).toBeNull()
    expect(assessMissionClock(START, SCOPE, now, [position('11', '10:52:00', old), position('12', '10:52:00', old)]))
      .toEqual({ affected: 'positions', count: 2, until: LATER })
  })

  it('leaves the clock-behind alarm in charge when both are true', () => {
    expect(assessMissionClock(START, SCOPE, at('10:10:00'), [position('11', '10:09:00')])).toEqual(MISSION_BEHIND)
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
})
