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
  it('upgrades a released schema-15 store without changing its recorded evidence', async () => {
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

    const released = new Database(databasePath)
    let before: unknown
    try {
      for (const name of AUDIT_INDEXES) released.exec(`DROP INDEX IF EXISTS ${name}`)
      released.prepare("UPDATE metadata SET value = '15' WHERE key = 'schema_version'").run()
      before = readEvidence(released)
    } finally {
      released.close()
    }

    const upgraded = createElectronMissionStore({ userDataPath })
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(16)
      expect((await upgraded.info()).schema_version).toBe(16)
    } finally {
      upgraded.close()
    }
    const inspection = new Database(databasePath, { readonly: true })
    try {
      expect(inspection.prepare(`SELECT name FROM sqlite_master
        WHERE type = 'index' AND name LIKE '%_audit_event' ORDER BY name`).pluck().all())
        .toEqual(AUDIT_INDEXES)
      expect(inspection.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").pluck().get())
        .toBe('16')
      expect(readEvidence(inspection)).toEqual(before)
      expect(inspection.pragma('integrity_check', { simple: true })).toBe('ok')
    } finally {
      inspection.close()
    }
  })
})

/** Reads the retained versions and audit rows that the upgrade must leave alone. */
function readEvidence(database: typeof Database) {
  const versions = database.prepare('SELECT * FROM mission_object_versions ORDER BY id').all()
  expect(versions).not.toEqual([])
  return { versions, events: database.prepare('SELECT * FROM mission_events ORDER BY rowid').all() }
}
