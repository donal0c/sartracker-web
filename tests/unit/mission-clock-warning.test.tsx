import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrackingDetails } from '../../src/components/workspace/workspace-chrome'
import { getBrowserHarnessStore, resetBrowserHarnessStore } from '../../src/features/browser-validation/browser-harness-store'
import {
  correctMissionStart,
  describeStartCorrectionError,
  TRACKING_RESTART_FAILED,
} from '../../src/features/mission/correct-mission-start'
import { assessMissionClock, type MissionClockProblem } from '../../src/features/mission/mission-clock-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { MissionRuntimeController } from '../../src/features/mission/start-mission-runtime'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { applyAppRuntimeController, clearAppRuntimeControllerForTest } from '../../src/features/runtime/app-runtime-controller'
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
    expect(alarm).toMatchObject({ condition: 'clock', tone: 'alert', startCorrectable: true, problems: ['Clock behind start'] })
    expect(alarm.alarm).toContain('positions are not being recorded')
  })

  it('stays named when another alarm leads, and offers the correction only in a running mission', () => {
    const map = headline(BEHIND, { mapUpdateFailed: true })
    expect(map).toMatchObject({ condition: 'map', startCorrectable: true })
    expect(map.problems).toContain('Clock behind start')
    const paused = headline(BEHIND, { phase: 'paused' })
    expect(paused.condition).toBe('paused')
    expect(paused.problems).toContain('Clock behind start')
    expect(paused).not.toHaveProperty('startCorrectable')
  })

  it('keeps saying positions are missing once the clock has passed the start', () => {
    const passed = headline({ ...BEHIND, state: 'passed' })
    expect(passed).toMatchObject({ condition: 'attention', problems: ['Early positions missing'] })
    expect(passed.issues[0]).toContain('were not recorded')
  })

  it('offers the correction in Tracking without inventing a time', () => {
    const shown = renderToStaticMarkup(<TrackingDetails headline={headline(BEHIND)} onClose={() => undefined} />)
    expect(shown).toContain('Correct the mission start time')
    expect(shown).toMatch(/type="datetime-local"[^>]*value=""/u)
    expect(renderToStaticMarkup(<TrackingDetails headline={headline(null)} onClose={() => undefined} />))
      .not.toContain('Correct the mission start time')
  })

  it('explains a refusal in plain words and local time', () => {
    const message = describeStartCorrectionError(new Error(
      "Error invoking remote method 'x': Error: The corrected start must be 2026-08-20T10:05:00.000Z or earlier."))
    expect(message).toMatch(/^The corrected start must be 20\/08\/2026, \d{2}:05:00 or earlier\.$/u)
  })
})

describe('saving the corrected start [audit B4]', () => {
  const calls: string[] = []
  const reloadSettings = vi.fn()

  beforeEach(async () => {
    calls.length = 0
    reloadSettings.mockReset().mockImplementation(async () => { calls.push('restart tracking') })
    useMissionStore.setState({ controller: {
      correctMissionStart: async () => { calls.push('save'); return { id: 'mission-1' } },
    } as unknown as MissionRuntimeController })
    useParticipantStore.setState({ controller: {
      refreshMission: async () => { calls.push('reload people') },
    } as unknown as NonNullable<ReturnType<typeof useParticipantStore.getState>['controller']> })
    await applyAppRuntimeController({
      reloadSettings, isTrackingConnected: () => true, dispose: async () => undefined,
      retryParticipantHistory: async () => ({ kind: 'unavailable', reason: 'test' }),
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
})
