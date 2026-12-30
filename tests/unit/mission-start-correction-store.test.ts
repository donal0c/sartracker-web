import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createParticipationScope } from '../../src/features/participants/participation-scope'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B4: a laptop clock one hour fast at Start, then corrected. Everything
// here runs against the real SQLite mission store.

type RealStore = Required<Pick<MissionStore,
  | 'createMission' | 'getMission' | 'pauseMission' | 'resumeMission' | 'finishMission' | 'listMissionEvents'
  | 'selectMissionParticipants' | 'addMissionParticipant' | 'listMissionParticipants'
  | 'recordGroupMembershipEvents' | 'listGroupMembershipEvents'
  | 'upsertParticipantBackfillCheckpoint' | 'listParticipantBackfillCheckpoints'
  | 'listTrackingHistoryCheckpoints' | 'correctMissionStartTime' | 'recordMissionClockMovedBack' | 'getActiveMission' | 'getRecoverableMission' | 'removeMissionParticipant'>> & {
    readonly close: () => void
    readonly prepareClose: () => Promise<void>
    readonly info: () => Promise<{ readonly database_path: string }>
  }

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { readMissionReplayState } = require('../../electron/mission-replay-query.cjs')
const { readCoverageDeviceUniverse } = require('../../electron/coverage-query.cjs')
const { hasUnreconciledCoverageHistory } = require('../../electron/coverage-history-completeness.cjs')
const { createTrailBoundaries } = require('../../shared/trail-path.mjs')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly participantFaultInjection?: { readonly afterMutation?: boolean }
  }) => RealStore
}

const FAST_START = '2026-08-20T11:00:00.000Z'
const TRUE_START = '2026-08-20T10:00:00.000Z'
const NOW = '2026-08-20T10:10:00.000Z'
const LOST_FIX = '2026-08-20T10:05:00.000Z'

let directory: string
let store: RealStore
const faults: { afterMutation?: boolean } = {}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FAST_START)
  delete faults.afterMutation
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-correction-'))
  store = createElectronMissionStore({ userDataPath: directory, participantFaultInjection: faults })
})

afterEach(async () => {
  vi.useRealTimers()
  await store.prepareClose()
  store.close()
  await rm(directory, { recursive: true, force: true })
})

/** Starts on the fast clock with one group and one device, then corrects the clock. */
async function startOnFastClock(): Promise<string> {
  const mission = await store.createMission({ name: 'Fast clock' })
  await store.selectMissionParticipants({
    mission_id: mission.id,
    groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11', '12'] }],
    devices: [{ traccar_device_id: '20' }],
    selected_by: 'Coordinator',
  })
  // A person added five minutes later, still on the fast clock.
  vi.setSystemTime('2026-08-20T11:05:00.000Z')
  await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
  vi.setSystemTime(NOW)
  return mission.id
}

async function readScope(missionId: string) {
  return createParticipationScope({
    participants: await store.listMissionParticipants(missionId),
    membershipEvents: await store.listGroupMembershipEvents(missionId),
    backfillCheckpoints: await store.listParticipantBackfillCheckpoints(missionId),
  })
}

/** Records every outstanding history window as fetched, as the running app does. */
async function completeHistory(missionId: string): Promise<void> {
  for (const row of await store.listParticipantBackfillCheckpoints(missionId)) {
    if (row.completed === 1) continue
    await store.upsertParticipantBackfillCheckpoint({ mission_id: missionId, traccar_device_id: row.traccar_device_id,
      window_from: row.window_from, window_to: row.window_to, reconciled_until: row.window_to, completed: true })
  }
}

const correct = (missionId: string, startTime = TRUE_START) => store.correctMissionStartTime({
  mission_id: missionId, start_time: startTime, corrected_by: 'Coordinator',
})

describe('correcting a mission start recorded by a fast clock [audit B4]', () => {
  it('lets every fix from the lost hour back into the record', async () => {
    const missionId = await startOnFastClock()
    const before = await readScope(missionId)
    expect(before.operationalDeviceIdsAt(NOW)).toEqual(['11', '12', '20', '30'])
    expect(before.includesAt('20', LOST_FIX)).toBe(false)

    await expect(correct(missionId)).resolves.toMatchObject({ id: missionId, status: 'active', start_time: TRUE_START })

    const after = await readScope(missionId)
    for (const deviceId of ['11', '12', '20']) {
      expect(after.includesAt(deviceId, TRUE_START)).toBe(true)
      expect(after.includesAt(deviceId, LOST_FIX)).toBe(true)
      expect(after.includesAt(deviceId, NOW)).toBe(true)
    }
    // Added five minutes after Start, so the window opens five minutes after the true start.
    expect(after.includesAt('30', '2026-08-20T10:04:59.999Z')).toBe(false)
    expect(after.includesAt('30', LOST_FIX)).toBe(true)
    expect(after.historicalDeviceIdsThrough(NOW)).toEqual(['11', '12', '20', '30'])
  })

  it('reconciles history windows, coverage and replay with the new start', async () => {
    const missionId = await startOnFastClock()
    const { database_path } = await store.info()
    const db = new Database(database_path)
    const replayGeneration = () => db.prepare('SELECT * FROM mission_replay_generations WHERE mission_id = ?').get(missionId)
    try {
      db.prepare(`INSERT INTO devices (id, mission_id, device_id, name, color, status) VALUES ('d20', ?, '20', 'Twenty', '#fff', 'online')`).run(missionId)
      db.prepare(`INSERT INTO tracking_history_checkpoints (mission_id, device_id, history_from, reconciled_until, updated_at)
        VALUES (?, '20', ?, ?, ?)`).run(missionId, FAST_START, FAST_START, FAST_START)
      const generationBefore = replayGeneration()

      await correct(missionId)

      expect(await store.listTrackingHistoryCheckpoints(missionId)).toEqual([])
      expect(replayGeneration()).not.toEqual(generationBefore)
      for (const checkpoint of await store.listParticipantBackfillCheckpoints(missionId)) {
        expect(checkpoint.window_from >= TRUE_START && checkpoint.window_to <= NOW).toBe(true)
        expect(checkpoint.reconciled_until).toBe(checkpoint.window_from)
      }
      const replay = readMissionReplayState(db, {
        missionId, selectedTime: NOW, timezone: 'Europe/Dublin', trackOffset: 0, trackLimit: 10,
      })
      expect(replay.missionLifecycle).toMatchObject({ event_type: 'mission_start_corrected', state: 'active' })
      expect(replay.participants).toHaveLength(3)
    } finally {
      db.close()
    }
    // Fetching starts over from the true times, so Finish waits for everyone's missed positions.
    const windows = (await store.listParticipantBackfillCheckpoints(missionId)).filter((row) => row.completed === 0)
    expect(windows.map((row) => [row.traccar_device_id, row.window_from, row.window_to])).toEqual([
      ['11', TRUE_START, NOW], ['12', TRUE_START, NOW], ['20', TRUE_START, NOW], ['30', LOST_FIX, NOW],
    ])
    await expect(store.finishMission(missionId)).rejects.toThrow(/history backfill checkpoint\(s\) are incomplete/u)
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it.each([
    ['before the problem was saved', NOW, false],
    ['while it is saved', NOW, true],
    ['after the clock passed the start', '2026-08-20T11:30:00.000Z', true],
  ])('refuses to finish uncorrected, %s', async (_name, time, saved) => {
    const missionId = await startOnFastClock()
    if (saved) await store.recordMissionClockMovedBack(missionId)
    vi.setSystemTime(time)
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).rejects.toThrow(/clock moved back .* correct the time/u)
    await store.pauseMission(missionId)
    await expect(store.finishMission(missionId)).rejects.toThrow(/clock moved back/u)
    await store.resumeMission(missionId)
    await correct(missionId)
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it('lets a right start be confirmed when the clock was only wrong for a while afterwards', async () => {
    const missionId = await startOnFastClock()
    await store.recordMissionClockMovedBack(missionId)
    // Until the clock is put right, the recorded start cannot be confirmed.
    await expect(correct(missionId, FAST_START)).rejects.toThrow(/must be earlier/u)
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    const people = (await store.listMissionParticipants(missionId)).map((row) => [row.effective_from, row.added_at])
    const confirmed = await correct(missionId, FAST_START)
    expect(confirmed.start_time).toBe(FAST_START)
    expect(confirmed).not.toHaveProperty('clock_moved_back')
    expect((await store.listMissionParticipants(missionId)).map((row) => [row.effective_from, row.added_at])).toEqual(people)
    const audit = (await store.listMissionEvents(missionId)).find((event) => event.event_type === 'mission_start_corrected')!
    expect(JSON.parse(audit.details_json!)).toMatchObject({ recorded_time_confirmed: true, offset_ms: 0, corrected_by: 'Coordinator' })
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it('finds a group selected on the fast clock with a start typed by hand', async () => {
    const start = '2026-08-20T09:30:00.000Z'
    const mission = await store.createMission({ name: 'Backdated', start_time: start })
    await store.selectMissionParticipants({ mission_id: mission.id, devices: [], selected_by: 'Coordinator',
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11', '12'] }] })
    vi.setSystemTime(NOW)
    // The old window asked for times that had not happened, so its answer proves nothing.
    await completeHistory(mission.id)
    const marked = await store.recordMissionClockMovedBack(mission.id)
    expect(marked.clock_moved_back).toEqual({ affected: 'people', first_time: FAST_START, label: 'Team A' })
    const [event] = await store.listGroupMembershipEvents(mission.id)
    vi.setSystemTime('2026-08-20T10:20:00.000Z')
    await store.recordGroupMembershipEvents({ mission_id: mission.id, events: [{
      mission_team_id: event!.mission_team_id, traccar_device_id: '12', change: 'left', observed_at: '2026-08-20T10:20:00.000Z',
    }] })
    vi.setSystemTime('2026-08-20T10:30:00.000Z')
    await correct(mission.id)

    const scope = await readScope(mission.id)
    expect(scope.includesAt('12', '2026-08-20T10:19:00.000Z')).toBe(true)
    expect(scope.includesAt('12', '2026-08-20T10:25:00.000Z')).toBe(false)
    expect(scope.includesAt('12', '2026-08-20T11:05:00.000Z')).toBe(false)
    expect((await store.listParticipantBackfillCheckpoints(mission.id)).map((row) =>
      [row.traccar_device_id, row.window_from, row.window_to, row.completed]).sort()).toEqual([
      ['11', start, TRUE_START, 0], ['11', TRUE_START, '2026-08-20T10:30:00.000Z', 0],
      ['12', start, TRUE_START, 0], ['12', TRUE_START, '2026-08-20T10:19:59.999Z', 0],
    ])
  })

  it.each([false, true])('lets the mission finish when the clock moved back between Start and choosing people, saved first: %s', async (savedFirst) => {
    const mission = await store.createMission({ name: 'Start race' })
    vi.setSystemTime('2026-08-20T10:00:00.500Z')
    if (savedFirst) await store.recordMissionClockMovedBack(mission.id)
    await store.selectMissionParticipants({ mission_id: mission.id, selected_by: 'Coordinator',
      devices: [{ traccar_device_id: '20' }],
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11', '12'] }] })
    vi.setSystemTime(NOW)
    await expect(store.finishMission(mission.id)).rejects.toThrow(/clock moved back/u)
    if (!savedFirst) await store.recordMissionClockMovedBack(mission.id)
    // People were chosen before the recorded start, so it cannot be confirmed as right.
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await expect(correct(mission.id, FAST_START)).rejects.toThrow(/cannot be confirmed/u)
    await correct(mission.id)
    expect((await store.listParticipantBackfillCheckpoints(mission.id)).filter((row) => row.window_from === TRUE_START)
      .map((row) => [row.traccar_device_id, row.window_to]).sort()).toEqual(
      ['11', '12', '20'].map((id) => [id, '2026-08-20T10:00:00.500Z']))
    await completeHistory(mission.id)
    await expect(store.finishMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
  })

  it('will not move people past something saved after the clock moved back', async () => {
    const mission = await store.createMission({ name: 'Later write', start_time: '2026-08-20T09:30:00.000Z' })
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '40', confirmed_by: 'Coordinator' })
    await store.recordMissionClockMovedBack(mission.id)
    vi.setSystemTime('2026-08-20T10:08:00.000Z')
    await store.recordMissionClockMovedBack(mission.id)
    vi.setSystemTime('2026-08-20T10:04:00.000Z')
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '41', confirmed_by: 'Coordinator' })
    await expect(correct(mission.id, '2026-08-20T10:06:00.000Z')).rejects.toThrow(/must be 2026-08-20T10:04:00.000Z or earlier/u)
    await expect(correct(mission.id, '2026-08-20T10:03:00.000Z')).resolves.not.toHaveProperty('clock_moved_back')
  })

  it('counts a pause correction once when the clock has to be corrected a second time', async () => {
    const { id } = await store.createMission({ name: 'Two corrections' })
    vi.setSystemTime('2026-08-20T11:04:00.000Z')
    await store.pauseMission(id)
    vi.setSystemTime(NOW)
    await store.resumeMission(id)
    await expect(correct(id)).resolves.toMatchObject({ paused_seconds: 360 })

    // The clock jumps ahead again and is put right again.
    vi.setSystemTime('2026-08-20T11:40:00.000Z')
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '40', confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T10:50:00.000Z')
    await expect(correct(id, '2026-08-20T10:40:00.000Z')).resolves.toMatchObject({ start_time: TRUE_START, paused_seconds: 360 })
    expect(await store.listMissionParticipants(id)).toEqual([expect.objectContaining({ added_at: '2026-08-20T10:40:00.000Z' })])
  })

  it('reads the running state in replay after the clock passes the old start again', async () => {
    const missionId = await startOnFastClock()
    await correct(missionId)
    vi.setSystemTime('2026-08-20T10:30:00.000Z')
    await store.pauseMission(missionId)
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    const db = new Database((await store.info()).database_path, { readonly: true })
    try {
      // The start event still carries 11:00 from the fast clock; it must not undo the 10:30 pause.
      expect(readMissionReplayState(db, {
        missionId, selectedTime: '2026-08-20T11:20:00.000Z', timezone: 'Europe/Dublin', trackOffset: 0, trackLimit: 10,
      }).missionLifecycle).toMatchObject({ state: 'paused', timestamp: '2026-08-20T10:30:00.000Z' })
    } finally {
      db.close()
    }
  })

  it('records who changed what, and leaves the earlier audit events as they were', async () => {
    const missionId = await startOnFastClock()
    const earlier = await store.listMissionEvents(missionId)
    await correct(missionId)
    const events = await store.listMissionEvents(missionId)
    expect(events).toEqual(expect.arrayContaining(earlier.map((event) => expect.objectContaining({
      id: event.id, timestamp: event.timestamp, details_json: event.details_json,
    }))))
    const audit = events.find((event) => event.event_type === 'mission_start_corrected')!
    expect(audit.timestamp).toBe(NOW)
    expect(JSON.parse(audit.details_json!)).toMatchObject({
      previous_start_time: FAST_START, start_time: TRUE_START, offset_ms: 3_600_000, corrected_by: 'Coordinator',
      previous_participants: expect.arrayContaining([expect.objectContaining({ effective_from: FAST_START })]),
    })
  })

  it('keeps each group roster exact when membership changed while the clock was behind', async () => {
    const missionId = await startOnFastClock()
    const [member] = await store.listGroupMembershipEvents(missionId)
    await store.recordGroupMembershipEvents({ mission_id: missionId, events: [{
      mission_team_id: member!.mission_team_id, traccar_device_id: '13', change: 'member', observed_at: NOW,
    }] })
    await correct(missionId)
    const group = (await store.listMissionParticipants(missionId)).find((row) => row.kind === 'group')
    expect(group).toMatchObject({ effective_from: TRUE_START, backfill_member_count: 2 })
    expect((await readScope(missionId)).includesAt('13', '2026-08-20T10:10:30.000Z')).toBe(true)
  })

  it.each([
    ['a start after the evidence allows', '2026-08-20T10:06:00.000Z', /must be 2026-08-20T10:05:00\.000Z or earlier/u],
    ['a start that is not earlier', FAST_START, /must be earlier than the recorded start/u],
    ['a start more than 48 hours ago', '2026-08-18T10:00:00.000Z', /48 hours/u],
    ['an invalid time', 'soon', /valid date and time/u],
  ])('refuses %s and changes nothing', async (_name, startTime, message) => {
    const missionId = await startOnFastClock()
    const before = [await store.getMission(missionId), await store.listMissionParticipants(missionId)]
    await expect(correct(missionId, startTime)).rejects.toThrow(message)
    expect([await store.getMission(missionId), await store.listMissionParticipants(missionId)]).toEqual(before)
  })

  it('refuses while paused, and when no saved time was ever ahead of the clock', async () => {
    const missionId = await startOnFastClock()
    await store.pauseMission(missionId)
    await expect(correct(missionId)).rejects.toThrow(/Resume the mission/u)
    await store.resumeMission(missionId)
    const steady = await store.createMission({ name: 'Steady clock' }).catch(() => null)
    expect(steady).toBeNull()
    await correct(missionId)
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await expect(correct(missionId, '2026-08-20T09:00:00.000Z')).rejects.toThrow(/not behind any saved mission time/u)
  })

  it('remembers the clock moved back, once, and still corrects it after the clock passes the start', async () => {
    const missionId = await startOnFastClock()
    const marked = await store.recordMissionClockMovedBack(missionId)
    expect(marked.clock_moved_back).toEqual({ affected: 'start', first_time: FAST_START, label: null })
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await store.recordMissionClockMovedBack(missionId)
    // Added on the right clock, at a time the fast clock had also shown.
    await store.addMissionParticipant({ mission_id: missionId, kind: 'device', ref: '40', confirmed_by: 'Coordinator' })
    expect((await store.listMissionEvents(missionId)).filter((event) => event.event_type === 'mission_clock_moved_back')).toHaveLength(1)
    await expect(store.getRecoverableMission()).resolves.toMatchObject({ clock_moved_back: { first_time: FAST_START } })

    const corrected = await correct(missionId)
    expect(corrected.start_time).toBe(TRUE_START)
    expect(corrected).not.toHaveProperty('clock_moved_back')
    const scope = await readScope(missionId)
    expect(scope.includesAt('20', LOST_FIX)).toBe(true)
    expect(scope.includesAt('40', '2026-08-20T11:29:59.000Z')).toBe(false)
    expect(scope.includesAt('40', '2026-08-20T11:30:01.000Z')).toBe(true)
  })

  it('writes no marker while the clock is right', async () => {
    const mission = await store.createMission({ name: 'Right clock' })
    vi.setSystemTime('2026-08-20T11:00:10.000Z')
    expect(await store.recordMissionClockMovedBack(mission.id)).not.toHaveProperty('clock_moved_back')
    expect((await store.listMissionEvents(mission.id)).map((event) => event.event_type)).not.toContain('mission_clock_moved_back')
  })

  it('refuses a late answer for a history window the correction replaced', async () => {
    const missionId = await startOnFastClock()
    const before = await store.listParticipantBackfillCheckpoints(missionId)
    await correct(missionId)
    await expect(store.upsertParticipantBackfillCheckpoint({
      mission_id: missionId, traccar_device_id: before[0]!.traccar_device_id, window_from: FAST_START,
      window_to: FAST_START, reconciled_until: FAST_START, completed: true,
    })).rejects.toThrow(/replaced when the mission times were corrected/u)
    expect((await store.listParticipantBackfillCheckpoints(missionId)).every((row) => row.window_from < FAST_START)).toBe(true)
  })

  it('names and corrects people added on the fast clock when the start itself was typed correctly', async () => {
    const mission = await store.createMission({ name: 'Backdated', start_time: TRUE_START })
    vi.setSystemTime('2026-08-20T11:02:00.000Z')
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
    vi.setSystemTime(NOW)
    expect((await readScope(mission.id)).includesAt('30', '2026-08-20T10:08:00.000Z')).toBe(false)
    const marked = await store.recordMissionClockMovedBack(mission.id)
    expect(marked.clock_moved_back).toEqual({ affected: 'people', first_time: '2026-08-20T11:02:00.000Z', label: 'device 30' })

    await expect(correct(mission.id, '2026-08-20T09:30:00.000Z')).rejects.toThrow(/before the mission start/u)
    const corrected = await correct(mission.id, '2026-08-20T10:02:00.000Z')
    expect(corrected.start_time).toBe(TRUE_START)
    expect(corrected).not.toHaveProperty('clock_moved_back')
    const scope = await readScope(mission.id)
    expect(scope.includesAt('30', '2026-08-20T10:01:59.000Z')).toBe(false)
    expect(scope.includesAt('30', '2026-08-20T10:08:00.000Z')).toBe(true)
  })

  it('cuts the trail, counts the pause and replays the state at the true times', async () => {
    const mission = await store.createMission({ name: 'Paused on the fast clock' })
    const { id } = mission
    await store.selectMissionParticipants({ mission_id: id, groups: [], devices: [{ traccar_device_id: '20' }], selected_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T11:02:00.000Z')
    await store.pauseMission(id)
    vi.setSystemTime('2026-08-20T11:03:00.000Z')
    await store.resumeMission(id)
    vi.setSystemTime('2026-08-20T11:04:00.000Z')
    await store.pauseMission(id)
    vi.setSystemTime(NOW)
    await store.resumeMission(id)
    const corrected = await correct(id)
    // 10:02 to 10:03, then 10:04 to 10:10.
    expect(corrected.paused_seconds).toBe(60 + 360)
    expect(corrected.trail_pauses).toEqual(['10:02', '10:03', '10:04', '10:10'].map((time) => `2026-08-20T${time}:00.000Z`))
    const db = new Database((await store.info()).database_path, { readonly: true })
    const stateAt = (time: string) => readMissionReplayState(db, {
      missionId: id, selectedTime: `2026-08-20T${time}:00.000Z`, timezone: 'Europe/Dublin', trackOffset: 0, trackLimit: 10,
    }).missionLifecycle
    try {
      expect(stateAt('10:01')).toMatchObject({ state: 'active', timestamp: TRUE_START })
      expect(stateAt('10:05')).toMatchObject({ state: 'paused', timestamp: '2026-08-20T10:04:00.000Z' })
      expect(stateAt('10:10')).toMatchObject({ state: 'active' })
    } finally {
      db.close()
    }
  })

  it('still blocks Finish after a restart when the problem could not be saved until the clock had caught up', async () => {
    const missionId = await startOnFastClock()
    const { database_path } = await store.info()
    const sql = (statement: string) => {
      const db = new Database(database_path)
      try { db.exec(statement) } finally { db.close() }
    }
    const reopen = async () => {
      await store.prepareClose()
      store.close()
      store = createElectronMissionStore({ userDataPath: directory })
    }
    sql(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON mission_events
      WHEN NEW.event_type = 'mission_clock_moved_back' BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END`)
    await expect(store.recordMissionClockMovedBack(missionId)).rejects.toThrow(/synthetic disk failure/u)
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await expect(store.recordMissionClockMovedBack(missionId)).rejects.toThrow(/synthetic disk failure/u)
    await store.addMissionParticipant({ mission_id: missionId, kind: 'device', ref: '40', confirmed_by: 'Coordinator' })
    sql('DROP TRIGGER synthetic_failure')
    await reopen()
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).rejects.toThrow(/clock moved back/u)

    // What the app does when it opens the mission again.
    expect((await store.recordMissionClockMovedBack(missionId)).clock_moved_back).toMatchObject({ affected: 'start', first_time: FAST_START })
    await reopen()
    await expect(store.getRecoverableMission()).resolves.toMatchObject({ clock_moved_back: { first_time: FAST_START } })
    await expect(correct(missionId)).resolves.toMatchObject({ start_time: TRUE_START })
    // Added after the clock caught up, so that time was right.
    expect((await store.listMissionParticipants(missionId)).find((row) => row.traccar_device_id === '40'))
      .toMatchObject({ added_at: '2026-08-20T11:30:00.000Z' })
    await expect(store.finishMission(missionId)).rejects.toThrow(/are incomplete/u)
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it('gives someone added after the clock caught up a history window that can complete', async () => {
    const missionId = await startOnFastClock()
    await store.recordMissionClockMovedBack(missionId)
    const added = '2026-08-20T11:30:00.000Z'
    vi.setSystemTime(added)
    await store.addMissionParticipant({ mission_id: missionId, kind: 'device', ref: '40', confirmed_by: 'Coordinator' })
    await store.addMissionParticipant({ mission_id: missionId, kind: 'device', ref: '41', effective_from: FAST_START, confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T11:40:00.000Z')
    await correct(missionId)
    const windows = await store.listParticipantBackfillCheckpoints(missionId)
    expect(windows.filter((row) => row.window_to < row.window_from)).toEqual([])
    expect(windows.filter((row) => row.traccar_device_id === '40').map((row) => [row.window_from, row.window_to, row.completed])).toEqual([[added, added, 1]])
    expect(windows.find((row) => row.traccar_device_id === '41' && row.window_from === TRUE_START)).toMatchObject({ window_to: added, completed: 0 })
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it('corrects someone who joined an earlier group on the fast clock, and waits only for their history', async () => {
    const started = '2026-08-20T09:00:00.000Z'
    vi.setSystemTime(started)
    const { id } = await store.createMission({ name: 'Late member' })
    await store.selectMissionParticipants({ mission_id: id, devices: [], selected_by: 'Coordinator',
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['20'] }] })
    const teamId = (await store.listGroupMembershipEvents(id))[0]!.mission_team_id
    vi.setSystemTime(FAST_START)
    await store.recordGroupMembershipEvents({ mission_id: id, events: [{
      mission_team_id: teamId, traccar_device_id: '12', change: 'member', observed_at: FAST_START }] })
    vi.setSystemTime('2026-08-20T10:15:00.000Z')
    expect((await store.recordMissionClockMovedBack(id)).clock_moved_back).toMatchObject({ affected: 'people', first_time: FAST_START })

    await expect(correct(id, TRUE_START)).resolves.toMatchObject({ start_time: started })
    expect((await store.listMissionParticipants(id))[0]).toMatchObject({ effective_from: started, added_at: started })
    const scope = await readScope(id)
    expect([scope.includesAt('12', '2026-08-20T09:59:59.000Z'), scope.includesAt('12', LOST_FIX)]).toEqual([false, true])
    expect((await store.listParticipantBackfillCheckpoints(id)).filter((row) => row.completed === 0)
      .map((row) => [row.traccar_device_id, row.window_from, row.window_to])).toEqual([['12', TRUE_START, '2026-08-20T10:15:00.000Z']])
    await expect(store.finishMission(id)).rejects.toThrow(/are incomplete/u)
    await completeHistory(id)
    await expect(store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  })

  it('asks before moving times saved earlier that nothing proves were wrong', async () => {
    vi.setSystemTime(TRUE_START)
    const { id } = await store.createMission({ name: 'Right start' })
    vi.setSystemTime(LOST_FIX)
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T11:06:00.000Z')
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
    vi.setSystemTime(NOW)
    const guess = '2026-08-20T10:04:00.000Z'
    const times = async () => [(await store.getMission(id)).start_time,
      ...(await store.listMissionParticipants(id)).map((row) => row.added_at)]
    const before = await times()
    await expect(correct(id, guess)).rejects.toThrow(
      /^Earlier times in this mission would have to move too, back to one saved at 2026-08-20T10:00:00\.000Z\..* enter a time after 2026-08-20T10:05:00\.000Z\.$/u)
    expect(await times()).toEqual(before)

    await correct(id, '2026-08-20T10:06:00.000Z')
    expect(await times()).toEqual([TRUE_START, LOST_FIX, '2026-08-20T10:06:00.000Z'])
    // Someone added on the right clock was recorded all along, so only device 30 is fetched again.
    expect((await store.listParticipantBackfillCheckpoints(id)).filter((row) => row.completed === 0).map((row) => row.traccar_device_id)).toEqual(['30'])
  })

  it('moves earlier times too once the coordinator says they were wrong', async () => {
    vi.setSystemTime(TRUE_START)
    const { id } = await store.createMission({ name: 'Fast from the start' })
    vi.setSystemTime('2026-08-20T10:45:00.000Z')
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T10:20:00.000Z')
    const moved = await store.correctMissionStartTime({ mission_id: id, start_time: '2026-08-20T09:45:00.000Z',
      corrected_by: 'Coordinator', earlier_times_wrong: true })
    expect(moved.start_time).toBe('2026-08-20T09:00:00.000Z')
    const audit = (await store.listMissionEvents(id)).find((event) => event.event_type === 'mission_start_corrected')!
    expect(JSON.parse(audit.details_json!)).toMatchObject({ earlier_times_confirmed_wrong: true })
  })

  it('keeps someone who left out of replay and trail windows after the clock passes the time they joined at', async () => {
    const missionId = await startOnFastClock()
    await store.recordMissionClockMovedBack(missionId)
    const teamId = (await store.listGroupMembershipEvents(missionId))[0]!.mission_team_id
    const left = '2026-08-20T10:20:00.000Z'
    vi.setSystemTime(left)
    await store.recordGroupMembershipEvents({ mission_id: missionId, events: [{
      mission_team_id: teamId, traccar_device_id: '12', change: 'left', observed_at: left }] })
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await correct(missionId, FAST_START)
    const db = new Database((await store.info()).database_path, { readonly: true })
    try {
      expect(readMissionReplayState(db, { missionId, selectedTime: '2026-08-20T11:30:00.000Z', timezone: 'Europe/Dublin',
        trackOffset: 0, trackLimit: 10 }).groupMembership.map((row: { traccar_device_id: string }) => row.traccar_device_id)).toEqual(['11'])
      expect(readCoverageDeviceUniverse(db, missionId)).toEqual(['11', '20', '30'])
    } finally {
      db.close()
    }
    const events = await store.listGroupMembershipEvents(missionId)
    const group = (await store.listMissionParticipants(missionId)).filter((row) => row.kind === 'group')
    const { key } = createTrailBoundaries([], [], [{ ...group[0]!, effective_from: TRUE_START }], events, [
      { traccar_device_id: '12', window_from: TRUE_START, window_to: left }])
    // One closed window. A second one, open from 11:00, would leave two cuts.
    expect(JSON.parse(key)).toEqual([[], [['12', [Date.parse(left)]]]])
  })

  it('explains why someone cannot be removed while the clock is behind the time they were added', async () => {
    const missionId = await startOnFastClock()
    const device = (await store.listMissionParticipants(missionId)).find((row) => row.traccar_device_id === '20')!
    const remove = () => store.removeMissionParticipant({ mission_id: missionId, participant_id: device.id, removed_by: 'Coordinator' })
    await expect(remove()).rejects.toThrow(/clock is earlier .* correct the time first/u)
    await correct(missionId)
    await expect(remove()).resolves.toMatchObject({ removed_at: NOW })
  })

  it('moves a chosen history start that would otherwise fall after the person was added, and can still finish', async () => {
    vi.setSystemTime('2026-08-20T09:00:00.000Z')
    const { id } = await store.createMission({ name: 'Chosen history start' })
    const chosen = '2026-08-20T10:30:00.000Z'
    vi.setSystemTime('2026-08-20T11:10:00.000Z')
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '30', effective_from: chosen, confirmed_by: 'Coordinator' })
    await store.addMissionParticipant({ mission_id: id, kind: 'group', effective_from: chosen, confirmed_by: 'Coordinator',
      ref: { traccar_group_id: '101', name: 'Team A', member_device_ids: ['11'] } })
    vi.setSystemTime('2026-08-20T10:40:00.000Z')
    await store.recordMissionClockMovedBack(id)
    // The same chosen time, on the right clock, stays as it is.
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '31', effective_from: chosen, confirmed_by: 'Coordinator' })
    await correct(id, '2026-08-20T10:10:00.000Z')
    const people = new Map((await store.listMissionParticipants(id)).map((row) => [row.traccar_device_id ?? 'group', row]))
    for (const key of ['30', 'group']) {
      expect(people.get(key)).toMatchObject({ effective_from: '2026-08-20T09:30:00.000Z', added_at: '2026-08-20T10:10:00.000Z' })
    }
    expect(people.get('31')).toMatchObject({ effective_from: chosen, added_at: '2026-08-20T10:40:00.000Z' })
    expect((await store.listParticipantBackfillCheckpoints(id)).filter((row) => row.traccar_device_id === '31')
      .map((row) => [row.window_from, row.window_to])).toEqual([[chosen, '2026-08-20T10:40:00.000Z']])
    await completeHistory(id)
    await expect(store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  })

  it('leaves alone someone removed on the right clock before the problem was saved', async () => {
    const [started, added, removed] = ['09:00', '09:05', '09:40'].map((time) => `2026-08-20T${time}:00.000Z`)
    vi.setSystemTime(started!)
    const { id } = await store.createMission({ name: 'Removed later' })
    vi.setSystemTime(added!)
    const first = await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T10:30:00.000Z')
    await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
    vi.setSystemTime(removed!)
    await store.removeMissionParticipant({ mission_id: id, participant_id: first.id, removed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T09:41:00.000Z')
    await expect(correct(id, '2026-08-20T09:30:00.000Z')).resolves.toMatchObject({ start_time: started })
    expect((await store.listMissionParticipants(id)).map((row) => [row.added_at, row.removed_at])).toEqual([
      [added, removed], ['2026-08-20T09:30:00.000Z', null]])
  })

  it('keeps the full history window of someone added at the very time the fast clock had also shown', async () => {
    const missionId = await startOnFastClock()
    await store.recordMissionClockMovedBack(missionId)
    const added = '2026-08-20T11:05:00.000Z'
    vi.setSystemTime(added)
    await store.addMissionParticipant({ mission_id: missionId, kind: 'device', ref: '41', effective_from: FAST_START, confirmed_by: 'Coordinator' })
    vi.setSystemTime('2026-08-20T11:40:00.000Z')
    await correct(missionId)
    expect((await store.listParticipantBackfillCheckpoints(missionId)).filter((row) => row.traccar_device_id === '41' && row.window_from === TRUE_START)
      .map((row) => row.window_to)).toEqual([added])
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  })

  it.each(['device', 'group'] as const)('leaves no gap in the history of a %s added again after the clock moved back, and can still finish', async (kind) => {
    const { id } = await store.createMission({ name: 'Added twice' })
    const at = (time: string) => vi.setSystemTime(`2026-08-20T${time}:00.000Z`)
    // Member 12 has left by the second time, but the earlier part of its history is still required.
    const add = (members: readonly string[]) => store.addMissionParticipant({ mission_id: id, effective_from: FAST_START, confirmed_by: 'Coordinator',
      ...(kind === 'device' ? { kind, ref: '20' } : { kind, ref: { traccar_group_id: '101', name: 'Team A', member_device_ids: members } }) })
    at('11:01')
    const first = await add(['20', '12'])
    at('11:10')
    await store.removeMissionParticipant({ mission_id: id, participant_id: first.id, removed_by: 'Coordinator' })
    at('10:15')
    await store.recordMissionClockMovedBack(id)
    at('11:30')
    await add(['20'])
    at('11:40')
    await correct(id)
    const scope = await readScope(id)
    for (const time of ['10:00', '10:29', '10:30', '11:00', '11:29', '11:39']) expect(scope.includesAt('20', `2026-08-20T${time}:00.000Z`)).toBe(true)
    await completeHistory(id)
    await expect(store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  })

  it('discards only history cursors that ran ahead of the clock', async () => {
    vi.setSystemTime('2026-08-20T09:00:00.000Z')
    const { id } = await store.createMission({ name: 'Radio gone from Traccar' })
    const db = new Database((await store.info()).database_path)
    try {
      const saved = '2026-08-20T09:30:00.000Z'
      for (const [device, until] of [['20', saved], ['30', '2026-08-20T11:02:00.000Z']]) {
        db.prepare(`INSERT INTO devices (id, mission_id, device_id, name, color, status) VALUES (?, ?, ?, ?, '#fff', 'online')`).run(`d${device}`, id, device, device)
        db.prepare(`INSERT INTO tracking_history_checkpoints (mission_id, device_id, history_from, reconciled_until, requested_from, requested_until, updated_at)
          VALUES (?, ?, '2026-08-20T09:00:00.000Z', ?, '2026-08-20T09:00:00.000Z', ?, ?)`).run(id, device, until, until, until)
      }
      vi.setSystemTime('2026-08-20T11:02:00.000Z')
      await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
      vi.setSystemTime(NOW)
      await correct(id, '2026-08-20T10:02:00.000Z')
      expect((await store.listTrackingHistoryCheckpoints(id)).map((row) => row.device_id)).toEqual(['20'])
      expect(hasUnreconciledCoverageHistory(db, id, ['20', '30'])).toBe(true)
      // Once device 30 is fetched again nothing is left open for the radio Traccar no longer lists.
      db.prepare(`INSERT INTO tracking_history_checkpoints (mission_id, device_id, history_from, reconciled_until, requested_from, requested_until, updated_at)
        VALUES (?, '30', '2026-08-20T09:00:00.000Z', ?, '2026-08-20T09:00:00.000Z', ?, ?)`).run(id, NOW, NOW, NOW)
      expect(hasUnreconciledCoverageHistory(db, id, ['20', '30'])).toBe(false)
    } finally {
      db.close()
    }
  })

  it.each([
    ['corrected', TRUE_START], ['confirmed', FAST_START],
  ])('warns and blocks Finish when the kept problem cannot be read, until the time is %s', async (_name, time) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const missionId = await startOnFastClock()
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    const reopen = () => { store = createElectronMissionStore({ userDataPath: directory }) }
    reopen()
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).rejects.toThrow(/clock moved back/u)
    expect((await store.recordMissionClockMovedBack(missionId)).clock_moved_back)
      .toEqual({ affected: 'start', first_time: FAST_START, label: null, evidence_unreadable: true })
    // The warning is now in the mission record, so it no longer depends on the damaged file.
    await store.prepareClose()
    store.close()
    reopen()
    await expect(store.getRecoverableMission()).resolves.toMatchObject({ clock_moved_back: { evidence_unreadable: true } })
    await expect(correct(missionId, time)).resolves.toMatchObject({ start_time: time })
    // Nothing shows who was affected, so everyone's history is fetched again and no added time is moved.
    expect(new Set((await store.listParticipantBackfillCheckpoints(missionId)).filter((row) => row.completed === 0)
      .map((row) => row.traccar_device_id))).toEqual(new Set(['11', '12', '20', '30']))
    expect((await store.listMissionParticipants(missionId)).find((row) => row.traccar_device_id === '30')!.added_at).toBe('2026-08-20T11:05:00.000Z')
    expect((await readScope(missionId)).includesAt('30', '2026-08-20T11:02:00.000Z')).toBe(true)
    const replay = async (at: string) => {
      const db = new Database((await store.info()).database_path)
      try { return readMissionReplayState(db, { missionId, selectedTime: at, timezone: 'Europe/Dublin', trackOffset: 0, trackLimit: 10 }).missionLifecycle?.state ?? null } finally { db.close() }
    }
    // Replay runs from the start the coordinator gave.
    expect(await replay('2026-08-20T10:30:00.000Z')).toBe(time === TRUE_START ? 'active' : null)
    expect(await replay('2026-08-20T11:15:00.000Z')).toBe('active')
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
    logged.mockRestore()
  })

  it('fetches everyone again from the mission start when the kept problem cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const at = (time: string) => `2026-08-20T${time}:00.000Z`
    const mission = await store.createMission({ name: 'Backdated', start_time: at('09:00') })
    await store.selectMissionParticipants({ mission_id: mission.id, selected_by: 'Coordinator', devices: [{ traccar_device_id: '20' }],
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11'] }] })
    const teamId = (await store.listMissionParticipants(mission.id)).find((row) => row.kind === 'group')!.mission_team_id!
    vi.setSystemTime(at('11:05'))
    // Really 10:05: one person added, and one who joined the group.
    const late = await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '30', confirmed_by: 'Coordinator' })
    await store.recordGroupMembershipEvents({ mission_id: mission.id, events: [
      { mission_team_id: teamId, traccar_device_id: '12', change: 'member', observed_at: at('11:05') }] })
    // Every window is "complete", but the clock was asking Traccar for times that had not happened.
    await completeHistory(mission.id)
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime(at('11:30'))
    store = createElectronMissionStore({ userDataPath: directory })
    await store.removeMissionParticipant({ mission_id: mission.id, participant_id: late.id, removed_by: 'Coordinator' })
    await store.recordMissionClockMovedBack(mission.id)
    vi.setSystemTime(at('11:40'))
    await correct(mission.id, at('09:00'))

    const windows = await store.listParticipantBackfillCheckpoints(mission.id)
    expect(windows.map((row) => [row.traccar_device_id, row.window_from, row.window_to, row.completed]).sort()).toEqual([
      ['11', at('09:00'), at('11:40'), 0], ['12', at('09:00'), at('11:40'), 0],
      ['20', at('09:00'), at('11:40'), 0], ['30', at('09:00'), '2026-08-20T11:29:59.999Z', 0]])
    const scope = await readScope(mission.id)
    for (const device of ['11', '12', '20', '30']) expect(scope.includesAt(device, LOST_FIX)).toBe(true)
    expect(scope.includesAt('30', at('11:35'))).toBe(false)
    await completeHistory(mission.id)
    await expect(store.finishMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
    logged.mockRestore()
  })

  it('keeps out the time between leaving and joining again when the kept problem cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const at = (time: string) => `2026-08-20T${time}:00.000Z`
    const lastMomentBefore = (time: string) => new Date(Date.parse(at(time)) - 1).toISOString()
    const mission = await store.createMission({ name: 'Left and came back', start_time: at('09:00') })
    vi.setSystemTime(at('11:01'))
    await store.selectMissionParticipants({ mission_id: mission.id, selected_by: 'Coordinator', devices: [],
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11', '12', '13'] }] })
    const team = (await store.listMissionParticipants(mission.id))[0]!
    const observe = async (device: string, change: 'member' | 'left', time: string) => await store.recordGroupMembershipEvents({ mission_id: mission.id,
      events: [{ mission_team_id: team.mission_team_id!, traccar_device_id: device, change, observed_at: at(time) }] })
    await observe('12', 'left', '11:10')
    await observe('12', 'member', '11:30')
    await observe('13', 'left', '11:10')
    // The team is removed, then added again without device 13.
    vi.setSystemTime(at('11:40'))
    await store.removeMissionParticipant({ mission_id: mission.id, participant_id: team.id, removed_by: 'Coordinator' })
    vi.setSystemTime(at('12:00'))
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'group', confirmed_by: 'Coordinator',
      ref: { traccar_group_id: '101', name: 'Team A', member_device_ids: ['11', '12'] } })
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime(at('12:10'))
    store = createElectronMissionStore({ userDataPath: directory })
    await correct(mission.id, at('09:00'))
    expect((await store.listParticipantBackfillCheckpoints(mission.id)).map((row) => [row.traccar_device_id, row.window_from, row.window_to]).sort()).toEqual([
      ['11', at('09:00'), lastMomentBefore('11:40')], ['11', at('12:00'), at('12:10')],
      ['12', at('09:00'), lastMomentBefore('11:10')], ['12', at('11:30'), lastMomentBefore('11:40')], ['12', at('12:00'), at('12:10')],
      ['13', at('09:00'), lastMomentBefore('11:10')]])
    const scope = await readScope(mission.id)
    expect(['11:09', '11:20', '11:35', '11:50', '12:05'].map((time) => scope.includesAt('12', at(time)))).toEqual([true, false, true, false, true])
    await completeHistory(mission.id)
    await expect(store.finishMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
    logged.mockRestore()
  })

  it.each([
    ['confirmed', FAST_START], ['corrected', TRUE_START],
  ])('lets a mission older than 48 hours finish after a damaged problem once its start is %s', async (_name, time) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const missionId = await startOnFastClock()
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime('2026-08-22T13:00:00.000Z')
    store = createElectronMissionStore({ userDataPath: directory })
    await expect(store.finishMission(missionId)).rejects.toThrow(/clock moved back/u)
    await expect(correct(missionId, '2026-08-18T10:59:00.000Z')).rejects.toThrow(/48 hours/u)
    await expect(correct(missionId, time)).resolves.toMatchObject({ start_time: time })
    await completeHistory(missionId)
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
    logged.mockRestore()
  })

  it('ends a recovery window at the corrected departure again when the time is corrected twice', async () => {
    const at = (time: string) => `2026-08-20T${time}:00.000Z`
    const mission = await store.createMission({ name: 'Corrected twice', start_time: at('09:00') })
    vi.setSystemTime(at('09:05'))
    await store.selectMissionParticipants({ mission_id: mission.id, selected_by: 'Coordinator', devices: [],
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['11'] }] })
    const teamId = (await store.listMissionParticipants(mission.id))[0]!.mission_team_id!
    const observe = async (device: string, change: 'member' | 'left', time: string) => {
      vi.setSystemTime(at(time))
      await store.recordGroupMembershipEvents({ mission_id: mission.id, events: [
        { mission_team_id: teamId, traccar_device_id: device, change, observed_at: at(time) }] })
    }
    const windowOf12 = async () => (await store.listParticipantBackfillCheckpoints(mission.id))
      .filter((row) => row.traccar_device_id === '12').map((row) => [row.window_from, row.window_to])
    await observe('12', 'member', '11:05')
    await observe('12', 'left', '11:10')
    vi.setSystemTime(at('10:20'))
    await correct(mission.id, at('10:05'))
    expect(await windowOf12()).toEqual([[at('10:05'), '2026-08-20T10:09:59.999Z']])
    await observe('13', 'member', '10:30')
    vi.setSystemTime(at('10:12'))
    await store.correctMissionStartTime({ mission_id: mission.id, start_time: at('10:05'), corrected_by: 'Coordinator', earlier_times_wrong: true })
    expect(await windowOf12()).toEqual([[at('09:40'), '2026-08-20T09:44:59.999Z']])
  })

  it('rolls everything back when the write fails part way', async () => {
    const missionId = await startOnFastClock()
    const read = async () => [await store.getMission(missionId), await store.listMissionParticipants(missionId),
      await store.listGroupMembershipEvents(missionId), await store.listParticipantBackfillCheckpoints(missionId),
      await store.listMissionEvents(missionId)]
    const before = await read()
    faults.afterMutation = true
    await expect(correct(missionId)).rejects.toThrow()
    delete faults.afterMutation
    expect(await read()).toEqual(before)
  })
})
