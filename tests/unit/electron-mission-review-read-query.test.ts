import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { deriveArchiveLifecycleEventId } = require(
  '../../electron/mission-finalization-boundary.cjs',
) as {
  readonly deriveArchiveLifecycleEventId: (archiveId: string, kind: string) => string
}
const { readMissionReviewSummary } = require(
  '../../electron/mission-review-read-query.cjs',
) as {
  readonly readMissionReviewSummary: (
    database: unknown,
    input: {
      readonly missionId: string
      readonly includeTelemetry: boolean
      readonly auditLimit: number
    },
  ) => {
    readonly auditEvents: readonly { readonly id: string; readonly event_type: string }[]
    readonly breadcrumbCount: number
    readonly correctionAuthorized: boolean
  }
}

describe('mission-review read query [DON-251]', () => {
  it('returns an exact bounded newest-first audit page and scalar breadcrumb count', () => {
    const database = createDatabase()
    seedPositionRows(database, 12_345)
    const insertEvent = database.prepare(`
      INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
      VALUES (?, 'mission-1', ?, ?, NULL)
    `)
    insertEvent.run('older', 'mission_created', '2026-08-20T08:00:00.000Z')
    insertEvent.run('tie-first', 'marker_created', '2026-08-20T09:00:00.000Z')
    insertEvent.run('telemetry', 'position_recorded', '2026-08-20T10:00:00.000Z')
    insertEvent.run('tie-second', 'drawing_created', '2026-08-20T09:00:00.000Z')

    const result = readMissionReviewSummary(database, {
      missionId: 'mission-1',
      includeTelemetry: false,
      auditLimit: 2,
    })

    expect(result.breadcrumbCount).toBe(12_345)
    expect(result.auditEvents.map((event) => event.id)).toEqual([
      'tie-second',
      'tie-first',
    ])
    expect(result.auditEvents).toHaveLength(2)
    database.close()
  })

  it('preserves the telemetry toggle and timestamp/rowid tie-breaking', () => {
    const database = createDatabase()
    const insertEvent = database.prepare(`
      INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
      VALUES (?, 'mission-1', ?, '2026-08-20T10:00:00.000Z', NULL)
    `)
    insertEvent.run('telemetry-first', 'position_recorded')
    insertEvent.run('operator-middle', 'marker_created')
    insertEvent.run('telemetry-last', 'device_updated')

    const result = readMissionReviewSummary(database, {
      missionId: 'mission-1',
      includeTelemetry: true,
      auditLimit: 3,
    })

    expect(result.auditEvents.map((event) => event.id)).toEqual([
      'telemetry-last',
      'operator-middle',
      'telemetry-first',
    ])
    database.close()
  })

  it('reports durable correction authorization when lifecycle events are outside the audit page', () => {
    const database = createDatabase()
    const archiveId = '11111111-1111-4111-8111-111111111111'
    database.prepare("UPDATE missions SET status = 'finished' WHERE id = 'mission-1'").run()
    const insertEvent = database.prepare(`
      INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
      VALUES (?, 'mission-1', ?, ?, ?)
    `)
    insertEvent.run(
      deriveArchiveLifecycleEventId(archiveId, 'mission-finalized'),
      'mission_finalized',
      '2026-08-20T08:00:00.000Z',
      JSON.stringify({
        archive_id: archiveId,
        archive_path: `/test-archives/${archiveId}.sararch`,
        archive_relative_path: `${archiveId}.sararch`,
        cleanup_membership_generation: 0,
        container_version: 2,
        resulting_status: 'finalized',
      }),
    )
    database.prepare(`INSERT INTO mission_archives (
      id, mission_id, request_event_rowid, protected_finalization_epoch,
      archive_kind, container_version, status
    ) VALUES (?, 'mission-1', 1, NULL, 'finalized', 2, 'verified')`).run(archiveId)
    insertEvent.run(
      deriveArchiveLifecycleEventId(archiveId, 'mission-unlocked'),
      'mission_unlocked',
      '2026-08-20T08:01:00.000Z',
      JSON.stringify({ admin_name: 'Duty Admin', reason: 'Correct retained evidence.' }),
    )
    const insertNewerEvents = database.transaction(() => {
      for (let index = 0; index < 505; index += 1) {
        insertEvent.run(
          `newer-${index}`,
          'marker_updated',
          '2026-08-20T08:02:00.000Z',
          null,
        )
      }
    })
    insertNewerEvents()

    const result = readMissionReviewSummary(database, {
      missionId: 'mission-1',
      includeTelemetry: false,
      auditLimit: 501,
    })

    expect(result.auditEvents).toHaveLength(501)
    expect(result.auditEvents.some((event) => event.event_type === 'mission_finalized')).toBe(false)
    expect(result.auditEvents.some((event) => event.event_type === 'mission_unlocked')).toBe(false)
    expect(result.correctionAuthorized).toBe(true)
    database.close()
  })

  it('reads audit and count from one WAL snapshot during a concurrent commit', () => {
    const fixtureDirectory = mkdtempSync(path.join(tmpdir(), 'mission-review-snapshot-'))
    const databasePath = path.join(fixtureDirectory, 'fixture.sqlite')
    const writer = createDatabase(databasePath)
    const reader = new Database(databasePath)
    writer.pragma('journal_mode = WAL')
    reader.pragma('journal_mode = WAL')
    seedPositionRows(writer, 1)
    writer.prepare(`
      INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
      VALUES ('initial-event', 'mission-1', 'mission_created', '2026-08-20T08:00:00.000Z', NULL)
    `).run()
    let committedDuringRead = false
    const instrumentedReader = {
      prepare: (query: string) => {
        const statement = reader.prepare(query)
        if (!query.includes('FROM mission_events')) {
          return statement
        }
        return {
          get: (...parameters: readonly unknown[]) => statement.get(...parameters),
          all: (...parameters: readonly unknown[]) => {
            const rows = statement.all(...parameters)
            writer.prepare(`
              INSERT INTO positions (id, mission_id, device_id, timestamp)
              VALUES ('concurrent-position', 'mission-1', 'device-1', '2026-08-20T09:00:00.000Z')
            `).run()
            committedDuringRead = true
            return rows
          },
        }
      },
      transaction: (callback: () => unknown) => reader.transaction(callback),
    }

    const result = readMissionReviewSummary(instrumentedReader, {
      missionId: 'mission-1',
      includeTelemetry: false,
      auditLimit: 10,
    })

    expect(committedDuringRead).toBe(true)
    expect(result.breadcrumbCount).toBe(1)
    expect(writer.prepare('SELECT COUNT(*) FROM positions').pluck().get()).toBe(2)
    reader.close()
    writer.close()
    rmSync(fixtureDirectory, { recursive: true, force: true })
  })

  it('rejects malformed or unbounded query inputs', () => {
    const database = createDatabase()

    for (const input of [
      { missionId: '', includeTelemetry: false, auditLimit: 1 },
      { missionId: 'mission-1', includeTelemetry: false, auditLimit: 0 },
      { missionId: 'mission-1', includeTelemetry: false, auditLimit: 5_002 },
      { missionId: 'mission-1', includeTelemetry: 'yes', auditLimit: 1 },
    ]) {
      expect(() => readMissionReviewSummary(database, input as never)).toThrow()
    }
    database.close()
  })
})

function createDatabase(filePath = ':memory:') {
  const database = new Database(filePath)
  database.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    INSERT OR IGNORE INTO missions (id, status) VALUES ('mission-1', 'finalized');
    CREATE TABLE IF NOT EXISTS mission_cleanup_journal (
      mission_id TEXT PRIMARY KEY,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_positions_mission_device_timestamp
      ON positions(mission_id, device_id, timestamp);
    CREATE TABLE IF NOT EXISTS mission_events (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      details_json TEXT
    );
    CREATE TABLE IF NOT EXISTS mission_archives (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      request_event_rowid INTEGER NOT NULL,
      protected_finalization_epoch INTEGER,
      archive_kind TEXT NOT NULL,
      container_version INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mission_archives_custody
      ON mission_archives(mission_id, request_event_rowid DESC, id DESC);
  `)
  return database
}

function seedPositionRows(database: ReturnType<typeof createDatabase>, count: number): void {
  const insert = database.prepare(`
    INSERT INTO positions (id, mission_id, device_id, timestamp)
    VALUES (?, 'mission-1', 'device-1', ?)
  `)
  database.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      insert.run(`position-${index}`, new Date(Date.UTC(2026, 7, 20, 8, 0, index)).toISOString())
    }
  })()
}
