import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

type Row = Readonly<Record<string, unknown>>
type ReplayState = {
  readonly missionLifecycle: {
    readonly state: string
    readonly event_type: string
    readonly timestamp: string
    readonly possible_states?: readonly string[]
  } | null
  readonly limitations: readonly { readonly code: string; readonly message: string; readonly count?: number }[]
}
type Store = {
  createMission(input: Row): Promise<{ readonly id: string }>
  pauseMission(id: string): Promise<unknown>
  resumeMission(id: string): Promise<unknown>
  holdMissionForRecovery(id: string): Promise<unknown>
  resumeRecoveredMission(id: string): Promise<unknown>
  finishMission(id: string): Promise<{ readonly finish_time: string }>
  readMissionReplay(input: Row): Promise<ReplayState>
  readMissionReview(input: Row): Promise<{ readonly finishKnownAt?: string }>
  info(): Promise<{ readonly database_path: string }>
  prepareClose(): Promise<void>
  close(): void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { readonly userDataPath: string }): Store
}
const { backfillLegacyEventProvenance } = require('../../electron/mission-event-provenance-backfill.cjs') as {
  backfillLegacyEventProvenance(db: InstanceType<typeof Database>, migrationTime: string): { readonly remaining: number }
}

const at = (time: string) => `2026-08-27T${time}:00.000Z`
const WARNING = 'mission_clock_put_back'

describe('Replay mission state after the laptop clock is put back [audit V5]', () => {
  let userDataPath: string
  let store: Store
  let missionId: string

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at('10:00'))
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-lifecycle-'))
    store = createElectronMissionStore({ userDataPath })
    missionId = (await store.createMission({ name: 'Clock put back' })).id
  })

  afterEach(async () => {
    vi.useRealTimers()
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  /** Runs one real store transition with the laptop clock at the given time. */
  const step = async (time: string, action: 'pauseMission' | 'resumeMission' | 'finishMission'
    | 'holdMissionForRecovery' | 'resumeRecoveredMission') => {
    vi.setSystemTime(at(time))
    await store[action](missionId)
  }
  /** Reads Replay with the laptop clock well past every event. */
  const replayAt = async (selectedTime: string) => {
    vi.setSystemTime(at('20:00'))
    return store.readMissionReplay({ missionId, selectedTime, trackLimit: 10 })
  }
  const warningIn = (replay: ReplayState) => replay.limitations.find(({ code }) => code === WARNING)
  /** Adds or changes raw events that the store API cannot produce. */
  const editEvents = async (edit: (db: InstanceType<typeof Database>) => void) => {
    const db = new Database((await store.info()).database_path)
    try { edit(db) } finally { db.close() }
  }

  it('shows a mission resumed on the corrected clock as active, not still paused', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    const replay = await replayAt(at('12:15'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'active', event_type: 'mission_resumed', timestamp: at('11:30') })
    expect(replay.missionLifecycle).not.toHaveProperty('possible_states')
    // Both clock readings, in Irish time, so the operator can choose a later time.
    expect(warningIn(replay)).toMatchObject({ count: 1,
      message: expect.stringMatching(/13:00:00\.000 GMT\+01:00 at Pause.*12:30:00\.000 GMT\+01:00 at Resume.*later than 27\/08\/2026, 13:00:00\.000/u) })
  })

  it('shows a mission paused on the corrected clock as paused, not still active', async () => {
    await step('12:00', 'pauseMission')
    await step('12:10', 'resumeMission')
    await step('11:40', 'pauseMission')
    expect((await replayAt(at('12:15'))).missionLifecycle).toMatchObject({ state: 'paused', timestamp: at('11:40') })
    // Both runs of the clock had the mission paused at this time.
    expect((await replayAt(at('12:05'))).missionLifecycle).toMatchObject({ state: 'paused' })
  })

  it('names both states when a repeated clock time had two', async () => {
    await step('12:00', 'pauseMission')
    await step('12:10', 'resumeMission')
    await step('11:40', 'pauseMission')
    const replay = await replayAt(at('11:45'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'uncertain', possible_states: ['active', 'paused'] })
    expect(warningIn(replay)).toBeDefined()
  })

  it('counts a migrated start, whose own save time is unknown, among the possible states', async () => {
    await step('12:00', 'pauseMission')
    await step('12:10', 'resumeMission')
    await step('11:40', 'pauseMission')
    // The migration ran at 11:00, so the start was already known throughout the first 11:45.
    await editEvents((db) => db.prepare(`UPDATE mission_events SET recorded_at = ?, recording_completeness = 'legacy_baseline'
      WHERE event_type = 'mission_created'`).run(at('11:00')))
    expect((await replayAt(at('11:45'))).missionLifecycle)
      .toMatchObject({ state: 'uncertain', possible_states: ['active', 'paused'] })
    expect((await replayAt(at('12:05'))).missionLifecycle).toMatchObject({ state: 'paused' })
  })

  it('tells apart two clock readings in the same second and gives a cutoff that works', async () => {
    vi.setSystemTime('2026-08-27T12:00:00.900Z')
    await store.pauseMission(missionId)
    vi.setSystemTime('2026-08-27T12:00:00.100Z')
    await store.resumeMission(missionId)
    const message = warningIn(await replayAt(at('12:15')))!.message
    expect(message).toContain('It read 27/08/2026, 13:00:00.900 GMT+01:00 at Pause, then 27/08/2026, 13:00:00.100 GMT+01:00 at Resume.')
    expect(message).toContain('choose a time later than 27/08/2026, 13:00:00.900 GMT+01:00.')
    // The cutoff itself is still ambiguous; one millisecond later is the last saved state.
    expect((await replayAt('2026-08-27T12:00:00.900Z')).missionLifecycle).toMatchObject({ state: 'uncertain' })
    const after = (await replayAt('2026-08-27T12:00:00.901Z')).missionLifecycle
    expect(after).toMatchObject({ state: 'active' })
    expect(after).not.toHaveProperty('possible_states')
  })

  it('gives migrated missions a cutoff at which their last saved state is already known', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    await step('12:30', 'finishMission')
    // An older app saved no record times. Run the real migration over such rows at 13:00.
    await editEvents((db) => {
      db.exec('UPDATE mission_events SET recorded_at = NULL, recording_completeness = NULL')
      db.prepare(`INSERT OR REPLACE INTO legacy_event_provenance_backfill_state
        (table_name, scanned_through_id, scan_target_id, updated_at)
        VALUES ('mission_events', NULL, (SELECT CAST(MAX(rowid) AS TEXT) FROM mission_events), ?)`).run(at('13:00'))
      expect(backfillLegacyEventProvenance(db, at('13:00'))).toEqual({ remaining: 0 })
    })
    // None of these records was available to Replay before the migration.
    const early = await replayAt(at('12:31'))
    expect(early.missionLifecycle).toBeNull()
    expect(warningIn(early)!.message).toContain('choose a time later than 27/08/2026, 14:00:00.000 GMT+01:00.')
    const after = (await replayAt('2026-08-27T13:00:00.001Z')).missionLifecycle
    expect(after).toMatchObject({ state: 'finished' })
    expect(after).not.toHaveProperty('possible_states')
  })

  it('does not push the cutoff to a migration or typed start the last saved state does not depend on', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    // A start typed for a later time, migrated before the live changes: the cutoff must not be a future time.
    await editEvents((db) => db.prepare(`UPDATE mission_events SET timestamp = ?, recorded_at = ?,
      recording_completeness = 'legacy_baseline' WHERE event_type = 'mission_created'`).run(at('23:00'), at('11:00')))
    expect(warningIn(await replayAt(at('12:15')))!.message).toContain('later than 27/08/2026, 13:00:00.000 GMT+01:00.')
    expect((await replayAt('2026-08-27T12:00:00.001Z')).missionLifecycle).toMatchObject({ state: 'active' })
  })

  it('keeps warning at times outside the recorded overlap, where the exact correction is unknown', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    for (const time of ['10:15', '18:00']) expect(warningIn(await replayAt(at(time)))).toBeDefined()
  })

  it('handles the clock being put back twice and a finish on the corrected clock', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    await step('11:50', 'pauseMission')
    await step('11:20', 'finishMission')
    const replay = await replayAt(at('12:30'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'finished', timestamp: at('11:20') })
    expect(warningIn(replay)).toMatchObject({ count: 2 })
  })

  it('handles an automatic recovery hold lifted on the corrected clock', async () => {
    await step('12:00', 'holdMissionForRecovery')
    await step('11:30', 'resumeRecoveredMission')
    expect((await replayAt(at('12:15'))).missionLifecycle).toMatchObject({ state: 'active' })
  })

  it('reports an ordinary mission exactly and without a clock warning', async () => {
    await step('11:00', 'pauseMission')
    await step('11:10', 'resumeMission')
    await step('12:00', 'finishMission')
    for (const [time, state] of [['10:30', 'active'], ['11:05', 'paused'], ['11:10', 'active'], ['12:30', 'finished']] as const) {
      const replay = await replayAt(at(time))
      expect(replay.missionLifecycle).toMatchObject({ state })
      expect(replay.missionLifecycle).not.toHaveProperty('possible_states')
      expect(warningIn(replay)).toBeUndefined()
    }
  })

  it('does not mistake a typed future start time for a clock change', async () => {
    await step('10:05', 'finishMission')
    vi.setSystemTime(at('10:10'))
    missionId = (await store.createMission({ name: 'Typed start', start_time: at('13:00') })).id
    await step('10:30', 'pauseMission')
    const replay = await replayAt(at('14:00'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'paused' })
    expect(warningIn(replay)).toBeUndefined()
  })

  it('makes no clock claim from a migrated start time that was never a clock reading', async () => {
    await step('11:00', 'pauseMission')
    await editEvents((db) => db.prepare(`UPDATE mission_events SET recorded_at = ?, recording_completeness = 'legacy_baseline',
      timestamp = CASE event_type WHEN 'mission_created' THEN ? ELSE timestamp END WHERE mission_id = ?`)
      .run(at('13:00'), at('11:30'), missionId))
    const replay = await replayAt(at('14:00'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'paused' })
    expect(warningIn(replay)).toBeUndefined()
  })

  it('compares migrated times as instants whatever their written form', async () => {
    await step('11:00', 'pauseMission')
    await step('11:10', 'resumeMission')
    // The same second written by the earlier app, then by this one: not a clock change.
    await editEvents((db) => {
      const write = db.prepare(`UPDATE mission_events SET timestamp = ?, recorded_at = ?,
        recording_completeness = 'legacy_baseline' WHERE event_type = ?`)
      write.run('2026-08-27T11:00:00.100000+00:00', at('13:00'), 'mission_paused')
      write.run('2026-08-27T11:00:00.100Z', at('13:00'), 'mission_resumed')
    })
    const replay = await replayAt(at('14:00'))
    expect(replay.missionLifecycle).toMatchObject({ state: 'active' })
    expect(warningIn(replay)).toBeUndefined()
  })

  it('opens a finished mission once its finish is known, and never claims it was known earlier', async () => {
    await step('12:00', 'finishMission')
    const finish = at('12:00')
    const known = '2026-08-27T12:00:00.001Z'
    await editEvents((db) => db.prepare(`UPDATE mission_events SET recorded_at = ?
      WHERE event_type = 'mission_finished'`).run(known))
    expect((await replayAt(finish)).missionLifecycle).toMatchObject({ state: 'active' })
    expect((await replayAt(known)).missionLifecycle).toMatchObject({ state: 'finished' })
    const review = { missionId, includeTelemetry: false, auditLimit: 1 }
    expect((await store.readMissionReview(review)).finishKnownAt).toBe(known)
    // A migrated finish has no original save time, so none is offered.
    await editEvents((db) => db.prepare(`UPDATE mission_events SET recording_completeness = 'legacy_baseline'
      WHERE event_type = 'mission_finished'`).run())
    expect(await store.readMissionReview(review)).not.toHaveProperty('finishKnownAt')
  })

  it('leaves every recorded event time as saved', async () => {
    await step('12:00', 'pauseMission')
    await step('11:30', 'resumeMission')
    await replayAt(at('12:15'))
    await editEvents((db) => expect(db.prepare(`SELECT event_type, timestamp, recorded_at FROM mission_events
      WHERE event_type IN ('mission_created', 'mission_paused', 'mission_resumed') ORDER BY rowid`).raw().all()).toEqual([
      ['mission_created', at('10:00'), at('10:00')],
      ['mission_paused', at('12:00'), at('12:00')],
      ['mission_resumed', at('11:30'), at('11:30')],
    ]))
  })
})
