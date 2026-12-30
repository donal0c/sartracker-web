import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrackingDetails } from '../../src/components/workspace/workspace-chrome'
import { MissionStartCorrection } from '../../src/components/workspace/mission-start-correction'
import { getBrowserHarnessStore, resetBrowserHarnessStore } from '../../src/features/browser-validation/browser-harness-store'
import {
  correctMissionStart,
  describeStartCorrectionError,
  TRACKING_RESTART_FAILED,
} from '../../src/features/mission/correct-mission-start'
import { assessMissionClock, recordMissionClock, useMissionClockStore, type MissionClockProblem } from '../../src/features/mission/mission-clock-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { MissionRuntimeController } from '../../src/features/mission/start-mission-runtime'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { applyAppRuntimeController, clearAppRuntimeControllerForTest } from '../../src/features/runtime/app-runtime-controller'
import { EARLIER_TIMES_QUESTION } from '../../shared/mission-start-correction.mjs'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'

const START = '2026-08-20T11:00:00.000Z'
const MISSION = { id: 'mission-1', start_time: START }
const at = (time: string) => Date.parse(`2026-08-20T${time}Z`)
const BEHIND: MissionClockProblem = { state: 'behind', missionId: 'mission-1', startTime: START }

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

describe('laptop clock behind the mission start [audit B4]', () => {
  it('notices the clock moving back, and remembers the gap if nobody corrects it', () => {
    expect(assessMissionClock(null, MISSION, at('11:00:00'))).toBeNull()
    expect(assessMissionClock(null, MISSION, at('10:59:58'))).toBeNull()
    const behind = assessMissionClock(null, MISSION, at('10:00:00'))
    expect(behind).toEqual(BEHIND)
    expect(assessMissionClock(behind, MISSION, at('10:59:59'))).toBe(behind)
    const passed = assessMissionClock(behind, MISSION, at('11:00:00'))
    expect(passed).toMatchObject({ state: 'passed' })
    expect(assessMissionClock(passed, MISSION, at('12:00:00'))).toBe(passed)
    expect(assessMissionClock(behind, { ...MISSION, start_time: '2026-08-20T10:00:00.000Z' }, at('10:10:00'))).toBeNull()
    expect(assessMissionClock(behind, null, at('10:10:00'))).toBeNull()
  })

  it('never says Tracking OK while nothing is being recorded', () => {
    expect(headline(null).text).toBe('Tracking OK')
    const alarm = headline(BEHIND)
    expect(alarm).toMatchObject({ condition: 'clock', tone: 'alert', clockProblem: BEHIND, problems: ['Clock behind start'] })
    expect(alarm.alarm).toContain('positions are not being recorded')
  })

  it('stays named when another alarm leads, and offers the correction only in a running mission', () => {
    const map = headline(BEHIND, { mapUpdateFailed: true })
    expect(map).toMatchObject({ condition: 'map', clockProblem: BEHIND })
    expect(map.problems).toContain('Clock behind start')
    const paused = headline(BEHIND, { phase: 'paused' })
    expect(paused.condition).toBe('paused')
    expect(paused.problems).toContain('Clock behind start')
    expect(paused.alarm).toContain('resume, then correct the time in Tracking')
    expect(paused).not.toHaveProperty('clockProblem')
  })

  it('keeps saying positions are missing once the clock has passed the start', () => {
    const passed = headline({ ...BEHIND, state: 'passed' })
    expect(passed).toMatchObject({ condition: 'attention', problems: ['Early positions missing'] })
    expect(passed.issues[0]).toContain('were not recorded')
    // The time can still be corrected, and losing the connection must not hide the gap.
    expect(passed.clockProblem).toMatchObject({ state: 'passed' })
    const offline = headline({ ...BEHIND, state: 'passed' }, { phase: 'idle', status: {
      mode: 'idle', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
    } })
    expect(offline.problems).toContain('Early positions missing')
  })

  it('lets the saved problem decide, so a restart after the clock caught up still warns', () => {
    const saved = { ...MISSION, clock_moved_back: { affected: 'start' as const, first_time: START, label: null } }
    expect(assessMissionClock(null, saved, at('11:30:00'))).toEqual({ ...BEHIND, state: 'passed' })
    const people = { ...MISSION, start_time: '2026-08-20T10:00:00.000Z',
      clock_moved_back: { affected: 'people' as const, first_time: '2026-08-20T11:02:00.000Z', label: 'device 30' } }
    const problem = assessMissionClock(null, people, at('10:10:00'))
    expect(problem).toEqual({ state: 'behind', missionId: 'mission-1', startTime: '2026-08-20T11:02:00.000Z', people: { label: 'device 30' } })
    const alarm = headline(problem)
    expect(alarm).toMatchObject({ condition: 'clock', tone: 'alert', problems: ['Clock behind'] })
    expect(alarm.issues[0]).toContain('device 30')
    expect(renderToStaticMarkup(<TrackingDetails headline={alarm} onClose={() => undefined} />)).toContain('Real time device 30 was added')
  })

  it('stays red after the clock passes the start while someone added later is still not recorded', () => {
    const saved = { ...MISSION, clock_moved_back: { affected: 'start' as const, first_time: START, label: null } }
    const added = '2026-08-20T11:20:00.000Z'
    const roster = { activeMissionId: 'mission-1', membershipEvents: [], participants: [{
      id: 'p1', mission_team_id: null, traccar_device_id: '30', effective_from: added, added_at: added, removed_at: null }] } as never
    const waiting = assessMissionClock(null, saved, at('11:05:00'), roster)
    expect(waiting).toEqual({ ...BEHIND, stillAhead: { time: added, label: 'device 30' } })
    expect(assessMissionClock(waiting, saved, at('11:05:01'), roster)).toBe(waiting)
    const alarm = headline(waiting)
    expect(alarm).toMatchObject({ condition: 'clock', tone: 'alert', problems: ['Clock behind'] })
    expect(alarm.alarm).toContain('positions for some people may not be recorded')
    expect(alarm.issues[0]).toContain('device 30')
    // The time still to be corrected is the mission start.
    expect(renderToStaticMarkup(<TrackingDetails headline={alarm} onClose={() => undefined} />)).toContain('Real start time')
    expect(assessMissionClock(waiting, saved, at('11:20:00'), roster)).toEqual({ ...BEHIND, state: 'passed' })
  })

  it('says the saved note was damaged instead of claiming what was lost', () => {
    const problem = assessMissionClock(null, { ...MISSION, clock_moved_back: {
      affected: 'start', first_time: START, label: null, evidence_unreadable: true } }, at('11:30:00'))
    const shown = headline(problem)
    expect(shown).toMatchObject({ condition: 'attention', tone: 'warning', problems: ['Check mission start time'] })
    expect(shown.issues[0]).toMatch(/could not be read.*may be missing/u)
  })

  it('keeps a red alarm and a fetch button after a correction whose restart failed', () => {
    const alarm = headline({ ...BEHIND, state: 'restart' })
    expect(alarm).toMatchObject({ condition: 'refetch', tone: 'alert', problems: ['Positions not fetched'] })
    const shown = renderToStaticMarkup(<TrackingDetails headline={alarm} onClose={() => undefined} />)
    expect(shown).toContain('Fetch missing positions')
    expect(shown).not.toContain('Correct the mission start time')
  })

  it('tries again when the problem could not be saved', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const recordClockMovedBack = vi.fn().mockRejectedValueOnce(new Error('disk busy')).mockResolvedValue(undefined)
    useMissionStore.setState({ controller: { recordClockMovedBack } as unknown as MissionRuntimeController })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at('10:10:00'))
    try {
      recordMissionClock(null, at('10:10:00'))
      recordMissionClock(MISSION, at('10:10:00'))
      await vi.waitFor(() => expect(logged).toHaveBeenCalled())
      recordMissionClock(MISSION, at('10:10:01'))
      expect(recordClockMovedBack).toHaveBeenCalledTimes(1)
      recordMissionClock(MISSION, at('10:10:31'))
      expect(recordClockMovedBack).toHaveBeenCalledTimes(2)
      // A clock that jumps back in a running mission is checked at once.
      recordMissionClock(MISSION, at('09:10:31'))
      expect(recordClockMovedBack).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
      useMissionStore.setState({ controller: null })
      logged.mockRestore()
    }
  })

  it('saves the problem when the clock slides back slowly, or the mission controller was not ready yet', async () => {
    const recordClockMovedBack = vi.fn().mockResolvedValue(undefined)
    const controller = { recordClockMovedBack } as unknown as MissionRuntimeController
    const step = (nowMs: number) => {
      useMissionClockStore.getState().check(MISSION, nowMs)
      recordMissionClock(MISSION, nowMs)
    }
    try {
      recordMissionClock(null, 0)
      step(at('11:00:10'))
      useMissionStore.setState({ controller })
      step(at('11:00:11'))
      expect(recordClockMovedBack).toHaveBeenCalledTimes(1)
      for (let second = 1; second <= 10; second += 1) step(at('11:00:11') - second * 3_000)
      expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'behind' })
      expect(recordClockMovedBack.mock.calls.length).toBeGreaterThan(1)
    } finally {
      recordMissionClock(null, 0)
      useMissionStore.setState({ controller: null })
      useMissionClockStore.setState({ problem: null })
    }
  })

  it('offers to confirm the recorded time only once the clock has passed it', () => {
    const shown = (state: 'behind' | 'passed') => renderToStaticMarkup(
      <TrackingDetails headline={headline({ ...BEHIND, state })} onClose={() => undefined} />)
    expect(shown('behind')).not.toContain('The recorded time was right')
    expect(shown('passed')).toContain('The recorded time was right')
  })

  it('offers the correction in Tracking without inventing a time', () => {
    const shown = renderToStaticMarkup(<TrackingDetails headline={headline(BEHIND)} onClose={() => undefined} />)
    expect(shown).toContain('Correct the mission start time')
    expect(shown).toMatch(/type="datetime-local"[^>]*value=""/u)
    expect(renderToStaticMarkup(<TrackingDetails headline={headline(null)} onClose={() => undefined} />))
      .not.toContain('Correct the mission start time')
  })

  it('offers to move earlier times only after saying which, and only for the time that was refused', async () => {
    const save = vi.fn().mockRejectedValue(new Error(
      `Error invoking remote method 'x': Error: ${EARLIER_TIMES_QUESTION}, back to one saved at 2026-08-20T10:00:00.000Z.`))
    useMissionStore.setState({ controller: { correctMissionStart: save } as unknown as MissionRuntimeController })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const find = <Element extends HTMLElement>(id: string) => host.querySelector<Element>(`[data-testid="mission-start-correction-${id}"]`)
    const type = (id: string, value: string) => act(() => {
      const input = find<HTMLInputElement>(id)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    try {
      act(() => root.render(<MissionStartCorrection problem={{ ...BEHIND, people: { label: 'device 30' } }} />))
      type('time', '2026-08-20T11:04:00')
      type('name', 'Coordinator')
      expect(find('earlier')).toBeNull()
      await act(async () => find('save')!.click())
      expect(host.querySelector('[role="alert"]')!.textContent).toContain(EARLIER_TIMES_QUESTION)
      await act(async () => find('earlier')!.click())
      expect(save.mock.calls.map(([input]) => (input as { earlierTimesWrong?: boolean }).earlierTimesWrong)).toEqual([undefined, true])
      type('time', '2026-08-20T11:06:00')
      expect(find('earlier')).toBeNull()
      // An old message must not outlive the problem it was about.
      await act(async () => find('save')!.click())
      expect(host.querySelector('[role="alert"]')).not.toBeNull()
      act(() => root.render(<MissionStartCorrection problem={undefined} />))
      expect(host.querySelector('[role="alert"]')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      useMissionStore.setState({ controller: null })
    }
  })

  it('explains a refusal in plain words and local time', () => {
    const message = describeStartCorrectionError(new Error(
      "Error invoking remote method 'x': Error: The corrected start must be 2026-08-20T10:05:00.000Z or earlier."))
    expect(message).toMatch(/^The corrected start must be 20\/08\/2026, \d{2}:05:00 or earlier\.$/u)
  })
})

describe('saving the corrected start [audit B4]', () => {
  const calls: string[] = []
  let people: Partial<ReturnType<typeof useParticipantStore.getState>> = {}
  const reloadSettings = vi.fn()

  beforeEach(async () => {
    calls.length = 0
    people = {}
    useMissionClockStore.setState({ problem: null })
    reloadSettings.mockReset().mockImplementation(async () => { calls.push('restart tracking') })
    useMissionStore.setState({ controller: {
      correctMissionStart: async () => { calls.push('save'); return { id: 'mission-1', start_time: '2026-08-20T10:00:00.000Z' } },
    } as unknown as MissionRuntimeController })
    useParticipantStore.setState({ controller: {
      refreshMission: async () => {
        calls.push('reload people')
        useParticipantStore.setState({ activeMissionId: 'mission-1', boundariesLoaded: true, saving: false, error: null, ...people })
      },
    } as unknown as NonNullable<ReturnType<typeof useParticipantStore.getState>['controller']> })
    await applyAppRuntimeController({
      reloadSettings, isTrackingConnected: () => true, dispose: async () => undefined,
      retryParticipantHistory: async () => ({ kind: 'started', unfetchableDeviceCount: 0 }),
    })
  })

  afterEach(async () => {
    useMissionStore.setState({ controller: null })
    useParticipantStore.setState({ controller: null })
    await clearAppRuntimeControllerForTest()
  })

  const input = { startTime: '2026-08-20T10:00:00.000Z', correctedBy: 'Coordinator' }

  it('reloads people before restarting tracking, so the missing hour is fetched', async () => {
    await expect(correctMissionStart(input)).resolves.toBeNull()
    expect(calls).toEqual(['save', 'reload people', 'restart tracking'])
    expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: true })
  })

  it('says the start was saved when only the tracking restart failed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reloadSettings.mockRejectedValue(new Error('offline'))
    await expect(correctMissionStart(input)).resolves.toBe(TRACKING_RESTART_FAILED)
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'restart' })
    logged.mockRestore()
  })

  it.each([
    ['they were not loaded', { boundariesLoaded: false, error: 'read failed' }],
    ['another change to people was being saved', { saving: true }],
    ['another mission is open', { activeMissionId: 'mission-2' }],
  ])('does not restart on old people when %s', async (_name, state) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    people = state
    await expect(correctMissionStart(input)).resolves.toBe(TRACKING_RESTART_FAILED)
    expect(reloadSettings).not.toHaveBeenCalled()
    logged.mockRestore()
  })
})

describe('browser demo store [audit B4]', () => {
  afterEach(() => { resetBrowserHarnessStore(); vi.useRealTimers() })

  it('corrects the start with the same rules as the desktop store', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Fast clock' })
    await store.selectMissionParticipants({
      mission_id: mission.id, groups: [], devices: [{ traccar_device_id: '20' }], selected_by: 'Coordinator',
    })
    vi.setSystemTime('2026-08-20T10:10:00.000Z')
    const input = { mission_id: mission.id, start_time: '2026-08-20T10:00:00.000Z', corrected_by: 'Coordinator' }
    await expect(store.correctMissionStartTime({ ...input, start_time: '2026-08-20T10:30:00.000Z' })).rejects.toThrow(/or earlier/u)
    await expect(store.correctMissionStartTime(input)).resolves.toMatchObject({ start_time: input.start_time })
    expect(await store.listMissionParticipants(mission.id)).toEqual([
      expect.objectContaining({ effective_from: input.start_time, added_at: input.start_time }),
    ])
    expect((await store.listMissionEvents(mission.id)).map((event) => event.event_type)).toContain('mission_start_corrected')
  })

  it('remembers the problem past the recorded start, and corrects pauses', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    const store = getBrowserHarnessStore()
    const { id } = await store.createMission({ name: 'Fast clock' })
    vi.setSystemTime('2026-08-20T11:04:00.000Z')
    await store.pauseMission(id)
    vi.setSystemTime('2026-08-20T10:10:00.000Z')
    await store.resumeMission(id)
    expect(await store.recordMissionClockMovedBack(id)).toMatchObject({ clock_moved_back: { affected: 'start', first_time: START } })
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    const corrected = await store.correctMissionStartTime({ mission_id: id, start_time: '2026-08-20T10:00:00.000Z', corrected_by: 'Coordinator' })
    expect(corrected).toMatchObject({ paused_seconds: 360, trail_pauses: ['2026-08-20T10:04:00.000Z', '2026-08-20T10:10:00.000Z'] })
    expect(corrected).not.toHaveProperty('clock_moved_back')
  })
})
