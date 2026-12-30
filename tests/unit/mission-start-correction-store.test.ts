import { mkdtemp, rm } from 'node:fs/promises'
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
  | 'listTrackingHistoryCheckpoints' | 'correctMissionStartTime'>> & {
    readonly close: () => void
    readonly prepareClose: () => Promise<void>
    readonly info: () => Promise<{ readonly database_path: string }>
  }

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { readMissionReplayState } = require('../../electron/mission-replay-query.cjs')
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
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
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

  it('refuses once the clock has caught up, and while paused', async () => {
    const missionId = await startOnFastClock()
    await store.pauseMission(missionId)
    await expect(correct(missionId)).rejects.toThrow(/Resume the mission/u)
    await store.resumeMission(missionId)
    vi.setSystemTime('2026-08-20T11:30:00.000Z')
    await expect(correct(missionId)).rejects.toThrow(/no longer behind/u)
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
