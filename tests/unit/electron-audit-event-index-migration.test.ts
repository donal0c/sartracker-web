import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore, CURRENT_SCHEMA_VERSION } = require('../../electron/mission-store.cjs') as {
  readonly CURRENT_SCHEMA_VERSION: number
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => {
    readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
    readonly upsertMarker: (input: Readonly<Record<string, unknown>>) => Promise<unknown>
    readonly info: () => Promise<{ readonly database_path: string; readonly schema_version: number }>
    readonly close: () => void
  }
}

const AUDIT_INDEXES = [
  'idx_gpx_revisions_audit_event',
  'idx_mission_object_versions_audit_event',
]
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0)
    .map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('audit event index migration [audit P5]', () => {
  it('upgrades a released schema-15 store without reading its GPX into an index or changing its evidence', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-audit-index-'))
    temporaryDirectories.push(userDataPath)
    const store = createElectronMissionStore({ userDataPath })
    const mission = await store.createMission({ name: 'Released store' })
    await store.upsertMarker({
      mission_id: mission.id, type: 'clue', name: 'Retained clue', display_order: 0,
      lat: 52.06, lon: -9.5, irish_grid_e: 497000, irish_grid_n: 590000,
    })
    const databasePath = (await store.info()).database_path
    store.close()
    expect(readAuditIndexes(databasePath)).toEqual(AUDIT_INDEXES)

    const released = new Database(databasePath)
    let before: unknown
    try {
      for (const name of AUDIT_INDEXES) released.exec(`DROP INDEX IF EXISTS ${name}`)
      insertGpxRevision(released, mission.id)
      released.prepare("UPDATE metadata SET value = '15' WHERE key = 'schema_version'").run()
      before = readEvidence(released)
    } finally {
      released.close()
    }

    const upgraded = createElectronMissionStore({ userDataPath })
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(18)
      expect((await upgraded.info()).schema_version).toBe(18)
    } finally {
      upgraded.close()
    }
    // Building them here would read every stored GPX file inside the startup
    // deadline. Cleanup builds them instead.
    expect(readAuditIndexes(databasePath)).toEqual([])
    const inspection = new Database(databasePath, { readonly: true })
    try {
      expect(inspection.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").pluck().get())
        .toBe('18')
      expect(readEvidence(inspection)).toEqual(before)
      expect(inspection.pragma('integrity_check', { simple: true })).toBe('ok')
    } finally {
      inspection.close()
    }
  })
})

describe('breadcrumb removal index migration', () => {
  it('gives the index its own store version, so a build that cannot archive it refuses the store at once', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-removal-index-'))
    temporaryDirectories.push(userDataPath)
    const store = createElectronMissionStore({ userDataPath })
    await store.createMission({ name: 'Schema 17 store' })
    const databasePath = (await store.info()).database_path
    store.close()
    const earlier = new Database(databasePath)
    let before: unknown
    try {
      earlier.exec('DROP INDEX idx_mission_events_breadcrumb_removals')
      earlier.prepare("UPDATE metadata SET value = '17' WHERE key = 'schema_version'").run()
      before = readLayoutAndRows(earlier)
    } finally {
      earlier.close()
    }

    createElectronMissionStore({ userDataPath }).close()
    const upgraded = new Database(databasePath)
    try {
      expect(upgraded.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").pluck().get()).toBe('18')
      expect(upgraded.prepare("SELECT tbl_name FROM sqlite_master WHERE name = 'idx_mission_events_breadcrumb_removals'").pluck().get())
        .toBe('mission_events')
      // Nothing else in the store may move with the version.
      upgraded.exec('DROP INDEX idx_mission_events_breadcrumb_removals')
      expect(readLayoutAndRows(upgraded)).toEqual(before)
      expect(upgraded.pragma('integrity_check', { simple: true })).toBe('ok')
    } finally {
      upgraded.close()
    }
  })
})

/** Every stored definition, and every row apart from the store version and startup's own bookkeeping times. */
function readLayoutAndRows(database: typeof Database) {
  const layout = database.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all() as
    { readonly type: string; readonly name: string }[]
  return { layout, rows: layout.filter(({ type, name }) => type === 'table' && name !== 'metadata' && !name.startsWith('sqlite_'))
    .map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()]) }
}

/** Lists the audit-event indexes present in a closed store. */
function readAuditIndexes(databasePath: string): unknown {
  const database = new Database(databasePath, { readonly: true })
  try {
    return database.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'index' AND name LIKE '%_audit_event' ORDER BY name`).pluck().all()
  } finally {
    database.close()
  }
}

/** Stores one GPX revision that points at an existing audit event. */
function insertGpxRevision(database: typeof Database, missionId: string) {
  const recordedAt = '2026-08-30T10:00:00.000Z'
  database.prepare(`INSERT INTO gpx_track_imports (
    id, mission_id, source_path, file_name, display_name, geometry_json, imported_at, updated_at
  ) VALUES ('gpx', ?, '/synthetic.gpx', 'synthetic.gpx', 'Synthetic', '{}', ?, ?)`)
    .run(missionId, recordedAt, recordedAt)
  database.prepare(`INSERT INTO gpx_import_revisions (
    id, mission_id, import_id, revision_sequence, source_revision_sequence, source_bytes_base64,
    source_path, file_name, display_name, geometry_json, timing_class, completeness, recorded_at,
    audit_event_id
  ) VALUES ('gpx-revision', ?, 'gpx', 1, 1, ?, '/synthetic.gpx', 'synthetic.gpx', 'Synthetic', '{}',
    'undated', 'complete', ?, (SELECT id FROM mission_events ORDER BY rowid LIMIT 1))`)
    .run(missionId, 'A'.repeat(50_000), recordedAt)
}

/** Reads the retained evidence and audit rows that the upgrade must leave alone. */
function readEvidence(database: typeof Database) {
  const versions = database.prepare('SELECT * FROM mission_object_versions ORDER BY id').all()
  const revisions = database.prepare('SELECT * FROM gpx_import_revisions ORDER BY id').all()
  expect(versions).not.toEqual([])
  expect(revisions).toHaveLength(1)
  return { versions, revisions, events: database.prepare('SELECT * FROM mission_events ORDER BY rowid').all() }
}
