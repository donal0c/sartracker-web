import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { createElectronMissionStore, CURRENT_SCHEMA_VERSION } = require('../../electron/mission-store.cjs') as {
  readonly CURRENT_SCHEMA_VERSION: number
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly outingFaultInjection?: { readonly afterMutation?: boolean }
  }) => ElectronOutingStore
}

type Outing = {
  readonly id: string
  readonly mission_id: string
  readonly label: string
  readonly started_at: string
  readonly ended_at: string | null
}

type ElectronOutingStore = {
  readonly close: () => void
  readonly info: () => Promise<{ readonly schema_version: number; readonly database_path: string }>
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<{ readonly id: string }>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly createOuting: (input: { readonly mission_id: string; readonly label: string; readonly started_at?: string }) => Promise<Outing>
  readonly endOuting: (input: { readonly mission_id: string; readonly outing_id: string; readonly ended_at?: string }) => Promise<Outing>
  readonly renameOuting: (input: { readonly mission_id: string; readonly outing_id: string; readonly label: string }) => Promise<Outing>
  readonly editOutingBoundaries: (input: { readonly mission_id: string; readonly outing_id: string; readonly label?: string; readonly started_at?: string; readonly ended_at?: string | null }) => Promise<Outing>
  readonly listOutings: (missionId: string) => Promise<readonly Outing[]>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string; readonly details_json: string | null }[]>
}

let stores: ElectronOutingStore[] = []
let directories: string[] = []

afterEach(async () => {
  for (const store of stores) store.close()
  stores = []
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })))
  directories = []
})

async function createStore(options: { readonly failAfterMutation?: boolean } = {}): Promise<ElectronOutingStore> {
  const directory = await mkdtemp(path.join(tmpdir(), 'sartracker-outings-'))
  directories.push(directory)
  const store = createElectronMissionStore({
    userDataPath: directory,
    ...(options.failAfterMutation === true
      ? { outingFaultInjection: { afterMutation: true } }
      : {}),
  })
  stores.push(store)
  return store
}

describe('Electron outing store', () => {
  it('preserves adjacent fixes and time history on rename and commits combined edits atomically [DON-417]', async () => {
    const store = await createStore()
    const start = '2026-10-25T01:30:42.123Z'
    const join = '2026-10-25T01:30:54.987Z'
    const { id: mission_id } = await store.createMission({ name: 'Autumn', start_time: start })
    const first = await store.createOuting({ mission_id, label: 'First', started_at: start })
    const key = { mission_id, outing_id: first.id }
    await store.endOuting({ ...key, ended_at: join })
    const second = await store.createOuting({ mission_id, label: 'Second', started_at: join })
    const db = new (require('better-sqlite3'))((await store.info()).database_path)
    const { readOutingFixSummary } = require('../../electron/outing-fix-summary-query.cjs')
    try {
      db.prepare(`INSERT INTO devices (id, mission_id, device_id, name, color, status)
        VALUES ('row', ?, 'radio', 'Radio', '#123456', 'online')`).run(mission_id)
      const insert = db.prepare(`INSERT INTO positions (
        id, mission_id, device_id, lat, lon, timestamp, data_origin, received_at,
        source_kind, timestamp_source, timestamp_provenance_recorded_at
      ) VALUES (?, ?, 'radio', 52, -9.7, ?, 'live', ?, 'traccar', 'fix', ?)`)
      for (const time of [start, '2026-10-25T01:30:54.986Z', join]) {
        insert.run(time, mission_id, time, time, time)
      }
      const snapshot = () => ({
        fixes: readOutingFixSummary(db, { missionId: mission_id }),
        coverage: db.prepare('SELECT * FROM coverage_invalidations').all(),
        times: db.prepare("SELECT * FROM mission_events WHERE event_type != 'outing_renamed'").all(),
      })
      const before = snapshot()
      expect(before.fixes).toMatchObject({
        outings: [{ outing_id: first.id, accepted_fix_count: 2 }, { outing_id: second.id, accepted_fix_count: 1 }],
        unassigned_accepted_fix_count: 0,
      })
      await store.renameOuting({ ...key, label: 'Renamed' })
      expect(snapshot()).toEqual(before)
      expect(await store.listOutings(mission_id)).toMatchObject([
        { label: 'Renamed', started_at: start, ended_at: join }, second,
      ])
      const events = await store.listMissionEvents(mission_id)
      expect(events.filter(event => event.event_type === 'outing_renamed')).toHaveLength(1)
      const correction = { ...key, label: 'Corrected', started_at: '2026-10-25T01:30:43.123Z' }
      await expect(store.editOutingBoundaries({ ...correction, ended_at: '2026-10-25T01:30:54.988Z' }))
        .rejects.toThrow(/overlap/i)
      db.exec(`CREATE TRIGGER reject_name BEFORE UPDATE OF label ON outings
        BEGIN SELECT RAISE(ABORT, 'name write failed'); END`)
      await expect(store.editOutingBoundaries(correction)).rejects.toThrow('name write failed')
      expect(snapshot()).toEqual(before)
      expect(await store.listMissionEvents(mission_id)).toEqual(events)
      expect((await store.listOutings(mission_id))[0]).toMatchObject({ label: 'Renamed', started_at: start, ended_at: join })
      db.exec('DROP TRIGGER reject_name')
      expect(await store.editOutingBoundaries(correction)).toMatchObject({
        label: correction.label, started_at: correction.started_at, ended_at: join,
      })
      const after = await store.listMissionEvents(mission_id)
      expect(after.filter(event => event.event_type === 'outing_renamed')).toHaveLength(2)
      expect(after.filter(event => event.event_type === 'outing_boundaries_edited')).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('migrates additively to schema v10 and manages audited adjacent outings', async () => {
    const store = await createStore()
    await expect(store.info()).resolves.toMatchObject({ schema_version: CURRENT_SCHEMA_VERSION })
    const mission = await store.createMission({
      name: 'Mountain search',
      start_time: '2026-08-20T08:00:00.000Z',
    })

    const first = await store.createOuting({
      mission_id: mission.id,
      label: 'Outing 1',
      started_at: '2026-08-20T09:00:00.000Z',
    })
    await store.endOuting({
      mission_id: mission.id,
      outing_id: first.id,
      ended_at: '2026-08-20T11:00:00.000Z',
    })
    const second = await store.createOuting({
      mission_id: mission.id,
      label: 'Outing 2',
      started_at: '2026-08-20T11:00:00.000Z',
    })
    await store.renameOuting({ mission_id: mission.id, outing_id: second.id, label: 'Night search' })

    await expect(store.listOutings(mission.id)).resolves.toMatchObject([
      { id: first.id, label: 'Outing 1', ended_at: '2026-08-20T11:00:00.000Z' },
      { id: second.id, label: 'Night search', ended_at: null },
    ])
    const eventTypes = (await store.listMissionEvents(mission.id)).map((event) => event.event_type)
    expect(eventTypes).toEqual(expect.arrayContaining([
      'outing_started',
      'outing_ended',
      'outing_renamed',
    ]))
    const databasePath = (await store.info()).database_path
    const database = new (require('better-sqlite3'))(databasePath, { readonly: true })
    try {
      expect(database.prepare(`SELECT reason, subject_outing_id, old_started_at,
        old_ended_at, new_started_at, new_ended_at, drained_at
        FROM coverage_invalidations ORDER BY created_at, rowid`).all()).toEqual([
        expect.objectContaining({ reason: 'outing_created', subject_outing_id: first.id, old_started_at: null }),
        expect.objectContaining({ reason: 'outing_ended', subject_outing_id: first.id, old_ended_at: null, new_ended_at: '2026-08-20T11:00:00.000Z' }),
        expect.objectContaining({ reason: 'outing_created', subject_outing_id: second.id, old_started_at: null }),
      ])
      expect(database.prepare('SELECT change_seq FROM coverage_missions WHERE mission_id = ?').get(mission.id))
        .toEqual({ change_seq: 3 })
    } finally {
      database.close()
    }
  })

  it('refuses overlap, invalid boundaries, and mutations after mission finish without partial audit', async () => {
    const store = await createStore()
    const mission = await store.createMission({
      name: 'Boundary search',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const first = await store.createOuting({
      mission_id: mission.id,
      label: 'Morning',
      started_at: '2026-08-20T09:00:00.000Z',
    })
    await store.endOuting({ mission_id: mission.id, outing_id: first.id, ended_at: '2026-08-20T11:00:00.000Z' })
    const second = await store.createOuting({
      mission_id: mission.id,
      label: 'Afternoon',
      started_at: '2026-08-20T11:00:00.000Z',
    })

    await expect(store.editOutingBoundaries({
      mission_id: mission.id,
      outing_id: first.id,
      ended_at: '2026-08-20T11:30:00.000Z',
    })).rejects.toThrow(/overlap.*Afternoon/i)
    await expect(store.createOuting({
      mission_id: mission.id,
      label: 'Invalid',
      started_at: '2026-08-20T07:59:59.000Z',
    })).rejects.toThrow(/mission start/i)

    await store.endOuting({ mission_id: mission.id, outing_id: second.id, ended_at: '2026-08-20T12:00:00.000Z' })
    await store.finishMission(mission.id)
    await expect(store.createOuting({
      mission_id: mission.id,
      label: 'Too late',
      started_at: '2026-08-20T12:00:00.000Z',
    })).rejects.toThrow(/finished|finalized|read-only/i)
    expect((await store.listMissionEvents(mission.id)).filter((event) => event.event_type === 'outing_boundaries_edited')).toHaveLength(0)
  })

  it('rolls back both the outing and its audit event when the transaction fails', async () => {
    const store = await createStore({ failAfterMutation: true })
    const mission = await store.createMission({
      name: 'Rollback search',
      start_time: '2026-08-20T08:00:00.000Z',
    })

    await expect(store.createOuting({
      mission_id: mission.id,
      label: 'Outing 1',
      started_at: '2026-08-20T09:00:00.000Z',
    })).rejects.toThrow(/Injected outing transaction failure/)
    await expect(store.listOutings(mission.id)).resolves.toEqual([])
    expect((await store.listMissionEvents(mission.id)).filter((event) => event.event_type === 'outing_started')).toHaveLength(0)
    const database = new (require('better-sqlite3'))((await store.info()).database_path, { readonly: true })
    try {
      expect(database.prepare('SELECT * FROM coverage_invalidations').all()).toEqual([])
      expect(database.prepare('SELECT * FROM coverage_missions').all()).toEqual([])
    } finally {
      database.close()
    }
  })
})
