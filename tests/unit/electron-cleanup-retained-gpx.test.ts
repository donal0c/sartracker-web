import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { assertReleaseResponsiveness } from '../support/release-responsiveness'

const require = createRequire(import.meta.url)
type RecordValue = Readonly<Record<string, unknown>>
type Store = {
  createMission: (input: RecordValue) => Promise<{ id: string }>
  finishMission: (missionId: string) => Promise<unknown>
  finalizeMission: (missionId: string, custody: RecordValue, context: RecordValue) => Promise<{ archive: { id: string } }>
  upsertDevicesBulk: (input: RecordValue) => Promise<unknown>
  persistTrackingPositionsBulk: (input: RecordValue) => Promise<unknown>
  startMissionCleanup: (input: RecordValue, context: RecordValue) => Promise<{ state: string }>
  prepareClose: () => Promise<void>
  close: () => void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (input: { userDataPath: string }) => Store
}
type Connection = {
  prepare: (sql: string) => {
    run: (...values: readonly unknown[]) => unknown
    pluck: () => { get: (...values: readonly unknown[]) => unknown; all: (...values: readonly unknown[]) => readonly unknown[] }
  }
  pragma: (sql: string) => unknown
  close: () => void
}
const Database = require('better-sqlite3') as new (file: string) => Connection

const DELETED_EVENTS = 1_000
const REVISIONS = 40
const REVISION_CHARACTERS = 1_048_576
const RECORDED_AT = '2026-08-30T10:00:00.000Z'
const CUSTODY = { passphrase: 'Four calm words 2026!', recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' }
const DEVICE = { device_id: 'tracker', name: 'Tracker', color: '#123456', status: 'online' }

it('saves every live position while the real worker cleans an upgraded store holding other-mission GPX [audit P5]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-cleanup-gpx-'))
  const databasePath = path.join(directory, 'mission-store.sqlite')
  let store = createElectronMissionStore({ userDataPath: directory })
  let cleanup: Promise<{ state: string }> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  try {
    const archived = await store.createMission({ name: 'Cleanup target' })
    withConnection(databasePath, (db) => db.prepare(`WITH RECURSIVE n(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${DELETED_EVENTS})
      INSERT INTO mission_events (
        id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
      ) SELECT 'recorded-' || i, ?, 'position_recorded', ?, '{}', ?, 'complete' FROM n`)
      .run(archived.id, RECORDED_AT, RECORDED_AT))
    await store.finishMission(archived.id)
    const finalized = await store.finalizeMission(archived.id, CUSTODY, {
      operationId: randomUUID(), onProgress: () => undefined,
    })
    const live = await store.createMission({ name: 'Live tracking mission' })
    await store.upsertDevicesBulk({ mission_id: live.id, devices: [DEVICE] })
    await store.prepareClose()
    store.close()

    // Return the store to schema 15, with GPX kept for the live mission.
    const retained = withConnection(databasePath, (db) => {
      insertRetainedGpx(db, live.id)
      db.prepare('DROP INDEX idx_gpx_revisions_audit_event').run()
      db.prepare('DROP INDEX idx_mission_object_versions_audit_event').run()
      db.prepare("UPDATE metadata SET value = '15' WHERE key = 'schema_version'").run()
      return readRetainedGpx(db)
    })
    expect(retained).toHaveLength(REVISIONS)
    store = createElectronMissionStore({ userDataPath: directory })

    let previousBeat = performance.now()
    let maximumHeartbeatGapMs = 0
    heartbeat = setInterval(() => {
      const now = performance.now()
      maximumHeartbeatGapMs = Math.max(maximumHeartbeatGapMs, now - previousBeat)
      previousBeat = now
    }, 10)
    let cleaning = true
    cleanup = store.startMissionCleanup({
      missionId: archived.id, archiveId: finalized.archive.id,
      slotType: 'passphrase', secret: CUSTODY.passphrase,
    }, { operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined })
    void cleanup.catch(() => undefined).finally(() => { cleaning = false })
    const submitted: string[] = []
    let slowestWriteMs = 0
    while (cleaning) {
      const id = `live-${String(submitted.length).padStart(6, '0')}`
      submitted.push(id)
      const startedAt = performance.now()
      await store.persistTrackingPositionsBulk({ mission_id: live.id, positions: [{
        device_id: DEVICE.device_id, source_position_id: id, lat: 52.1, lon: -9.2,
        timestamp: new Date(Date.parse(RECORDED_AT) + submitted.length * 1_000).toISOString(),
        timestamp_source: 'fix',
      }] })
      slowestWriteMs = Math.max(slowestWriteMs, performance.now() - startedAt)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    clearInterval(heartbeat)
    await expect(cleanup).resolves.toMatchObject({ state: 'completed' })
    assertReleaseResponsiveness(() => {
      expect(maximumHeartbeatGapMs).toBeLessThan(200)
      // Without the indexes one delete batch held a write for about 6 s here.
      expect(slowestWriteMs).toBeLessThan(2_000)
    })

    withConnection(databasePath, (db) => {
      expect(db.prepare('SELECT source_position_id FROM positions WHERE mission_id = ? ORDER BY source_position_id')
        .pluck().all(live.id)).toEqual(submitted)
      expect(db.prepare("SELECT COUNT(*) FROM mission_events WHERE event_type = 'position_recorded' AND mission_id = ?")
        .pluck().get(archived.id)).toBe(0)
      expect(readRetainedGpx(db)).toEqual(retained)
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_audit_event' ORDER BY name")
        .pluck().all()).toEqual(['idx_gpx_revisions_audit_event', 'idx_mission_object_versions_audit_event'])
      // An audit event behind a stored GPX revision still cannot be deleted.
      expect(() => db.prepare("DELETE FROM mission_events WHERE id = 'gpx-event-1'").run())
        .toThrow(/FOREIGN KEY constraint failed/u)
      expect(db.pragma('foreign_key_check')).toEqual([])
    })
  } finally {
    clearInterval(heartbeat)
    await cleanup?.catch(() => undefined)
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)

/** Runs one block on its own connection with foreign keys enforced. */
function withConnection<T>(databasePath: string, work: (db: Connection) => T): T {
  const db = new Database(databasePath)
  try {
    db.pragma('foreign_keys = ON')
    return work(db)
  } finally {
    db.close()
  }
}

/** Stores synthetic GPX revisions, each pointing at its own audit event. */
function insertRetainedGpx(db: Connection, missionId: string): void {
  db.prepare(`INSERT INTO gpx_track_imports (
    id, mission_id, source_path, file_name, display_name, geometry_json, imported_at, updated_at
  ) VALUES ('gpx', ?, '/synthetic.gpx', 'synthetic.gpx', 'Synthetic', '{}', ?, ?)`)
    .run(missionId, RECORDED_AT, RECORDED_AT)
  const event = db.prepare(`INSERT INTO mission_events (
    id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
  ) VALUES (?, ?, 'gpx_imported', ?, '{}', ?, 'complete')`)
  const revision = db.prepare(`INSERT INTO gpx_import_revisions (
    id, mission_id, import_id, revision_sequence, source_revision_sequence, source_bytes_base64,
    source_path, file_name, display_name, geometry_json, timing_class, completeness, recorded_at,
    audit_event_id
  ) VALUES (?, ?, 'gpx', ?, ?, ?, '/synthetic.gpx', 'synthetic.gpx', 'Synthetic', '{}',
    'undated', 'complete', ?, ?)`)
  const source = 'A'.repeat(REVISION_CHARACTERS)
  for (let sequence = 1; sequence <= REVISIONS; sequence += 1) {
    event.run(`gpx-event-${sequence}`, missionId, RECORDED_AT, RECORDED_AT)
    revision.run(`gpx-revision-${sequence}`, missionId, sequence, sequence, source, RECORDED_AT, `gpx-event-${sequence}`)
  }
}

/** Reads each revision with its audit link and stored source length. */
function readRetainedGpx(db: Connection): readonly unknown[] {
  return db.prepare(`SELECT id || ':' || audit_event_id || ':' || length(source_bytes_base64)
    FROM gpx_import_revisions ORDER BY id`).pluck().all()
}
