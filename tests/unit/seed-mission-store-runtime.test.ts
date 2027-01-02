import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

import {
  assertBreadcrumbProgrammePositionScopeInvariants,
  assertBreadcrumbProgrammeSelectionInvariants,
  createBreadcrumbProgrammeCalibrationSample,
  generateMissionStoreFixture,
  restartCheckpointDayForPoll,
} from '../../build/seed-mission-store-runtime.js'
import { createFixturePlan, fieldShapeFix } from '../../build/seed-mission-store-lib.js'
import { FIELD_SHAPE_MISSION_NAME } from '../../build/seed-mission-store-runtime.js'
import {
  DEFAULT_STATIONARY_ATTENTION_CONFIG,
  evaluateStationaryAttention,
} from '../../src/features/tracking/stationary-attention'
import { distance, point } from '@turf/turf'

const require = createRequire(import.meta.url)
const { CURRENT_SCHEMA_VERSION, createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly CURRENT_SCHEMA_VERSION: number
  createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly readAdminRoster: () => Promise<readonly string[]>
  }) => {
    readonly close: () => void
    readonly getActiveMission: () => Promise<{ readonly id: string; readonly name: string } | null>
    readonly listDevices: (missionId: string) => Promise<readonly unknown[]>
    readonly countPositions: (missionId: string) => Promise<number>
  }
}
const Database = require('better-sqlite3')
const { readCoverageManifestSnapshot } = require('../../electron/coverage-query.cjs') as {
  readCoverageManifestSnapshot: (database: unknown, input: { missionId: string }) => { backfillIncomplete: boolean }
}

const tempPaths: string[] = []
// A schema change can alter the SQLite bytes even when the evidence plan
// and generator version are identical. Keep each reviewed fingerprint pinned.
const smallFixtureSha256BySchema = new Map([
  [13, 'fbf4f7e6fed1493b46349303ccdd096568eda5696d54bab17e6fa5b5e56fa00b'],
  [14, '5049a3e1b5b672de08105bbd76ab536810ac44b3d7465c34477ff20cbd8ea773'],
  // DON-400 adds only idx_positions_zero_pair. Every fixture table has identical rows.
  [15, 'fdc57123b3b19a7e869630e701df4fc527f1d686b67f3ff8990a24b6ea47f1fd'],
  // Schema 16 adds only the two audit-event lookup indexes. Rows are identical [audit P5].
  [16, 'c5171c47e69613bd9f68b88f7d41d705dff403c75d2b22b12a63dbcf84466ddc'],
  // Schema 17 adds nullable day links only, with no inferred assignments [DON-100].
  [17, '2395e9177d41df89c92d3d73ffec62b4e635b6da18391f7ff955d0ef272f05cd'],
  // Schema 18 adds only the breadcrumb removal lookup index. Rows are identical apart from the version itself.
  [18, '63cd40e1033c19d4b089611215961dc4ea479c21fb9173b6512b645ebacd72de'],
])

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(tempPaths.splice(0).map((tempPath) => rm(tempPath, { recursive: true, force: true })))
})

describe('generateMissionStoreFixture [DON-242]', () => {
  it.each([
    ['bcp-960k', 1], ['bcp-2m', 1],
    ['bcp-960k-paging', 0], ['bcp-2m-paging', 0], ['bcp-field-37gb', 0],
  ])('keeps the declared backfill readiness of %s explicit [DON-254]', async (preset, incomplete) => {
    const tempRoot = await makeTempRoot()
    const directory = path.join(tempRoot, 'cache')
    let checkpoints: { total: number; incomplete: number; inconsistent: number } | undefined
    let coverageIncomplete: boolean | undefined
    await expect(generateMissionStoreFixture({
      preset, outputPath: path.join(directory, 'source.sqlite'), force: true,
      progress: () => {
        const owned = readdirSync(directory).find((name) => name.startsWith('.seed-mission-store-'))
        if (owned === undefined) throw new Error('Owned generator database is missing.')
        const db = new Database(path.join(directory, owned, 'mission-store.sqlite'), { readonly: true })
        try {
          expect(db.prepare("SELECT value FROM metadata WHERE key='schema_version'").pluck().get())
            .toBe(String(CURRENT_SCHEMA_VERSION))
          expect(db.prepare('SELECT DISTINCT schema_version FROM missions').pluck().all())
            .toEqual([CURRENT_SCHEMA_VERSION])
          checkpoints = db.prepare(`SELECT COUNT(*) AS total,
            SUM(completed = 0) AS incomplete,
            SUM(completed = 1 AND reconciled_until IS NOT window_to) AS inconsistent
            FROM participant_backfill_checkpoints`).get()
          const missionId = db.prepare('SELECT mission_id FROM positions LIMIT 1').pluck().get()
          coverageIncomplete = readCoverageManifestSnapshot(db, { missionId }).backfillIncomplete
          expect(db.prepare('SELECT COUNT(*) FROM positions').pluck().get()).toBe(10_000)
          expect(db.prepare('SELECT COUNT(DISTINCT device_id) FROM positions').pluck().get()).toBe(100)
          expect(db.prepare('SELECT COUNT(*) FROM outings').pluck().get()).toBe(12)
        } finally { db.close() }
      },
      faultInjection: { afterPollBatches: 1 },
    })).rejects.toThrow(/Injected fixture generation interruption after poll batch/u)
    expect(checkpoints).toEqual({ total: 2, incomplete, inconsistent: 0 })
    expect(coverageIncomplete).toBe(incomplete === 1)
  }, 30_000)
  it('rejects an undersized cached field file even when its hash and preset identity match [DON-254]', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'small.sqlite')
    const generated = await generateMissionStoreFixture({ preset: 'small', outputPath, force: true })
    await writeFile(`${outputPath}.manifest.json`, JSON.stringify({
      ...generated.manifest, preset: 'bcp-field-37gb', generatorVersion: 6,
    }))
    await expect(generateMissionStoreFixture({ preset: 'bcp-field-37gb', outputPath }))
      .rejects.toThrow(/minimum.*3700000000/iu)
    await expect(sha256File(outputPath)).resolves.toBe(generated.manifest.database.sha256)
  }, 30_000)
  it('links synthetic historical position audit records to BCP fixes before a bounded interruption [DON-254]', async () => {
    const tempRoot = await makeTempRoot()
    const directory = path.join(tempRoot, 'cache')
    let observed: { positions: number; events: number; linkedPositions: number; unmatched: number; devices: number; outings: number } | undefined
    await expect(generateMissionStoreFixture({
      preset: 'bcp-field-37gb', outputPath: path.join(directory, 'field.sqlite'), force: true,
      progress: () => {
        const owned = readdirSync(directory).find((name) => name.startsWith('.seed-mission-store-'))
        if (owned === undefined) throw new Error('Owned generator database is missing.')
        const db = new Database(path.join(directory, owned, 'mission-store.sqlite'), { readonly: true })
        try {
          observed = {
            positions: db.prepare('SELECT COUNT(*) FROM positions').pluck().get(),
            events: db.prepare("SELECT COUNT(*) FROM mission_events WHERE event_type = 'position_recorded'").pluck().get(),
            linkedPositions: db.prepare("SELECT COUNT(DISTINCT json_extract(details_json, '$.position_id')) FROM mission_events WHERE event_type = 'position_recorded'").pluck().get(),
            unmatched: db.prepare(`SELECT COUNT(*) FROM mission_events e LEFT JOIN positions p
              ON p.id = json_extract(e.details_json, '$.position_id')
              AND p.mission_id = e.mission_id AND p.device_id = json_extract(e.details_json, '$.device_id')
              AND p.timestamp = e.timestamp AND p.timestamp = json_extract(e.details_json, '$.timestamp')
              WHERE e.event_type = 'position_recorded' AND (p.id IS NULL
                OR json_extract(e.details_json, '$.synthetic_fixture') IS NOT 1
                OR json_extract(e.details_json, '$.source') IS NOT p.source
                OR json_extract(e.details_json, '$.data_origin') IS NOT p.data_origin)`).pluck().get(),
            devices: db.prepare('SELECT COUNT(DISTINCT device_id) FROM positions').pluck().get(),
            outings: db.prepare('SELECT COUNT(*) FROM outings').pluck().get(),
          }
        } finally { db.close() }
      },
      faultInjection: { afterPollBatches: 1 },
    })).rejects.toThrow(/Injected fixture generation interruption after poll batch/u)
    expect(observed).toEqual({ positions: 10_000, events: 10_000, linkedPositions: 10_000, unmatched: 0, devices: 100, outings: 12 })
  }, 30_000)
  it('atomically generates a reusable synthetic store that opens through the real adapter', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'cache', 'mission-store.sqlite')
    const copyToPath = path.join(tempRoot, 'run', 'user-data', 'mission-store.sqlite')

    const generated = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      copyToPath,
      force: false,
      progress: () => undefined,
    })

    expect(generated.reused).toBe(false)
    expect(generated.manifest.syntheticDataOnly).toBe(true)
    expect(generated.manifest.preset).toBe('small')
    expect(generated.manifest.database.bytes).toBeGreaterThanOrEqual(8 * 1024 * 1024)
    expect(generated.manifest.rows.byTable.devices).toBe(32)
    expect(generated.manifest.rows.byTable.positions).toBeGreaterThan(0)
    expect(generated.manifest.rows.byEventType.device_updated).toBeGreaterThan(0)
    expect(generated.manifest.bytes.byTable.positions).toBeGreaterThan(0)
    expect(generated.manifest.bytes.byTable.mission_events).toBeGreaterThan(0)
    expect(generated.manifest.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(generated.manifest.database.sha256).toBe(
      smallFixtureSha256BySchema.get(generated.manifest.schemaVersion),
    )
    const fixtureDatabase = new Database(outputPath, { readonly: true })
    try {
      // Additive request metadata changes the deterministic database bytes, not evidence rows.
      expect(fixtureDatabase.prepare("SELECT sql FROM sqlite_master WHERE name='idx_positions_zero_pair'").pluck().get())
        .toContain('WHERE lat = 0 AND lon = 0')
      expect(fixtureDatabase.prepare("SELECT tbl_name FROM sqlite_master WHERE name='idx_mission_events_breadcrumb_removals'").pluck().get())
        .toBe('mission_events')
      expect(fixtureDatabase.prepare('PRAGMA table_info(tracking_history_checkpoints)').all())
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'requested_from', notnull: 0 }),
          expect.objectContaining({ name: 'requested_until', notnull: 0 }),
        ]))
      // Train D adds roster provenance and a derived page fence; existing
      // evidence rows remain byte-for-byte equivalent when projected on old columns.
      expect(fixtureDatabase.prepare('PRAGMA table_info(mission_participants)').all())
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'starting_member_device_ids_json', type: 'TEXT', notnull: 0 }),
        ]))
      expect(fixtureDatabase.prepare('PRAGMA table_info(mission_replay_generations)').all())
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'search_operations_generation', type: 'INTEGER', notnull: 1, dflt_value: '0' }),
        ]))
    } finally { fixtureDatabase.close() }
    await expect(sha256File(outputPath)).resolves.toBe(generated.manifest.database.sha256)
    await expect(sha256File(copyToPath)).resolves.toBe(generated.manifest.database.sha256)

    const copiedUserDataPath = path.dirname(copyToPath)
    const store = createElectronMissionStore({
      userDataPath: copiedUserDataPath,
      readAdminRoster: async () => [],
    })
    try {
      const activeMission = await store.getActiveMission()
      expect(activeMission?.name).toBe('SYNTHETIC FIELD-SCALE VALIDATION MISSION')
      expect(await store.listDevices(activeMission!.id)).toHaveLength(32)
      expect(await store.countPositions(activeMission!.id)).toBe(
        generated.manifest.rows.byTable.positions,
      )
    } finally {
      store.close()
    }

    const originalStat = await stat(outputPath)
    const reused = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      force: false,
      progress: () => undefined,
    })
    expect(reused.reused).toBe(true)
    expect((await stat(outputPath)).mtimeMs).toBe(originalStat.mtimeMs)
  }, 30_000)

  it('preserves an existing known-good fixture when forced regeneration is interrupted', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'cache', 'mission-store.sqlite')
    const first = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      force: false,
      progress: () => undefined,
    })

    await expect(
      generateMissionStoreFixture({
        preset: 'small',
        outputPath,
        force: true,
        progress: () => undefined,
        faultInjection: { afterPollBatches: 1 },
      }),
    ).rejects.toThrow(/Injected fixture generation interruption/u)

    await expect(sha256File(outputPath)).resolves.toBe(first.manifest.database.sha256)
    const manifest = JSON.parse(
      await readFile(`${outputPath}.manifest.json`, 'utf8'),
    ) as typeof first.manifest
    expect(manifest.database.sha256).toBe(first.manifest.database.sha256)

    await expect(
      generateMissionStoreFixture({
        preset: 'small',
        outputPath,
        force: true,
        progress: () => undefined,
        faultInjection: { afterDatabaseSwap: true },
      }),
    ).rejects.toThrow(/Injected fixture replacement interruption/u)

    const recovered = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      force: false,
      progress: () => undefined,
    })
    expect(recovered.reused).toBe(true)
    expect(recovered.manifest.database.sha256).toBe(first.manifest.database.sha256)
    await expect(sha256File(outputPath)).resolves.toBe(first.manifest.database.sha256)
  }, 30_000)

  it('reuses a checksum-valid legacy v2 preset cache without regeneration', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'cache', 'mission-store.sqlite')
    const generated = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      force: false,
      progress: () => undefined,
    })
    const manifestPath = `${outputPath}.manifest.json`
    await writeFile(manifestPath, `${JSON.stringify({
      ...generated.manifest,
      generatorVersion: 2,
    }, null, 2)}\n`, 'utf8')
    const originalStat = await stat(outputPath)

    const reused = await generateMissionStoreFixture({
      preset: 'small',
      outputPath,
      force: false,
      progress: () => undefined,
    })

    expect(reused.reused).toBe(true)
    expect(reused.manifest.generatorVersion).toBe(2)
    expect((await stat(outputPath)).mtimeMs).toBe(originalStat.mtimeMs)
  }, 30_000)

  it('starts the PR5 qualification fixture on the current schema before a bounded interruption', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'cache', 'breadcrumb-pr5.sqlite')

    await expect(generateMissionStoreFixture({
      preset: 'bcp-960k',
      outputPath,
      force: true,
      progress: () => undefined,
      faultInjection: { afterPollBatches: 1 },
    })).rejects.toThrow(/Injected fixture generation interruption after poll batch/u)
  }, 30_000)
})

describe('restartCheckpointDayForPoll [DON-242]', () => {
  it('marks exact accumulated day boundaries without resetting the mission', () => {
    const plan = createFixturePlan('mission-5d')

    expect(restartCheckpointDayForPoll(plan, 17_279)).toBeNull()
    expect(restartCheckpointDayForPoll(plan, 17_280)).toBe(1)
    expect(restartCheckpointDayForPoll(plan, 34_560)).toBe(2)
    expect(restartCheckpointDayForPoll(plan, 69_120)).toBe(4)
    expect(restartCheckpointDayForPoll(plan, 86_400)).toBeNull()
  })

  it('keeps the field-scale checkpoint schedule through day fourteen', () => {
    const plan = createFixturePlan('field')

    expect(restartCheckpointDayForPoll(plan, 172_800)).toBe(10)
    expect(restartCheckpointDayForPoll(plan, 241_920)).toBe(14)
  })
})

describe('breadcrumb programme fixture calibration [DON-272]', () => {
  it('rejects a direct participant already covered by an active selected group', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE devices (
          mission_id TEXT NOT NULL, device_id TEXT NOT NULL
        );
        CREATE TABLE mission_participants (
          id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, kind TEXT NOT NULL,
          traccar_device_id TEXT, mission_team_id TEXT, removed_at TEXT
        );
        CREATE TABLE mission_group_membership_events (
          id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, mission_team_id TEXT NOT NULL,
          traccar_device_id TEXT NOT NULL, change TEXT NOT NULL,
          observed_at TEXT NOT NULL, sequence INTEGER NOT NULL
        );
        INSERT INTO devices VALUES ('mission-1', 'device-1');
        INSERT INTO mission_participants VALUES
          ('group-participant', 'mission-1', 'group', NULL, 'team-1', NULL),
          ('direct-participant', 'mission-1', 'device', 'device-1', NULL, NULL);
        INSERT INTO mission_group_membership_events VALUES
          ('membership-1', 'mission-1', 'team-1', 'device-1', 'member',
           '2026-08-20T08:00:00.000Z', 1);
      `)

      expect(() =>
        assertBreadcrumbProgrammeSelectionInvariants(db, 'mission-1')).toThrow(
        /direct participant.*selected group/iu,
      )
      db.prepare("DELETE FROM mission_participants WHERE kind = 'device'").run()
      expect(() =>
        assertBreadcrumbProgrammeSelectionInvariants(db, 'mission-1')).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('rejects accepted fixture positions outside participation-at-fix-time', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE mission_participants (
          mission_id TEXT NOT NULL, kind TEXT NOT NULL, traccar_device_id TEXT,
          mission_team_id TEXT, effective_from TEXT NOT NULL, removed_at TEXT
        );
        CREATE TABLE mission_group_membership_events (
          mission_id TEXT NOT NULL, mission_team_id TEXT NOT NULL,
          traccar_device_id TEXT NOT NULL, change TEXT NOT NULL,
          observed_at TEXT NOT NULL, sequence INTEGER NOT NULL
        );
        CREATE TABLE positions (
          mission_id TEXT NOT NULL, device_id TEXT NOT NULL, timestamp TEXT NOT NULL
        );
        INSERT INTO mission_participants VALUES
          ('mission-1', 'device', 'device-1', NULL, '2026-08-20T09:00:00.000Z', NULL);
        INSERT INTO positions VALUES
          ('mission-1', 'device-1', '2026-08-20T09:30:00.000Z'),
          ('mission-1', 'device-1', '2026-08-20T08:59:00.000Z');
      `)

      expect(() => assertBreadcrumbProgrammePositionScopeInvariants(
        db,
        'mission-1',
        1,
      )).toThrow(/position.*outside.*participation|participation.*fix/i)

      db.prepare("DELETE FROM positions WHERE timestamp < '2026-08-20T09:00:00.000Z'").run()
      expect(() => assertBreadcrumbProgrammePositionScopeInvariants(
        db,
        'mission-1',
        1,
      )).not.toThrow()
    } finally {
      db.close()
    }
  })

  it('emits the shipped stationary attention cases and near misses', () => {
    const attention = createBreadcrumbProgrammeCalibrationSample('bcp-960k', 0, 1_000, 1_014)
    const slowWalker = createBreadcrumbProgrammeCalibrationSample('bcp-960k', 1, 1_000, 1_014)
    const jitterNearMiss = createBreadcrumbProgrammeCalibrationSample('bcp-960k', 2, 1_000, 1_014)
    const outlierInsideRun = createBreadcrumbProgrammeCalibrationSample('bcp-960k', 3, 1_000, 1_014)

    expect(evaluateStationaryAttention(attention, DEFAULT_STATIONARY_ATTENTION_CONFIG).state).toBe('attention')
    expect(evaluateStationaryAttention(slowWalker, DEFAULT_STATIONARY_ATTENTION_CONFIG).state).toBe('none')
    expect(evaluateStationaryAttention(jitterNearMiss, DEFAULT_STATIONARY_ATTENTION_CONFIG).state).toBe('none')
    expect(evaluateStationaryAttention(outlierInsideRun, DEFAULT_STATIONARY_ATTENTION_CONFIG).state).toBe('attention')
  })

  it('keeps movement and accuracy distributions calibrated to observed field evidence', () => {
    const sample = createBreadcrumbProgrammeCalibrationSample('bcp-960k', 10, 0, 1_000)
    const displacements = sample.slice(1).map((fix, index) => distance(
      point([sample[index]!.lon, sample[index]!.lat]),
      point([fix.lon, fix.lat]),
      { units: 'meters' },
    )).sort((left, right) => left - right)
    const accuracies = Array.from({ length: 100 }, (_, deviceIndex) =>
      createBreadcrumbProgrammeCalibrationSample('bcp-960k', deviceIndex, 500, 501)[0]!.accuracy ?? 0,
    ).sort((left, right) => left - right)

    expect(displacements[Math.floor(displacements.length / 2)]).toBeGreaterThanOrEqual(32)
    expect(displacements[Math.floor(displacements.length / 2)]).toBeLessThanOrEqual(36)
    expect(accuracies[Math.floor(accuracies.length / 2)]).toBe(3.8)
    expect(accuracies[Math.floor(accuracies.length * 0.9)]).toBe(10)
  })
})

describe('field-shape fixture through the production store [DON-338]', () => {
  const { hasUnreconciledCoverageHistory } = require('../../electron/coverage-history-completeness.cjs') as {
    hasUnreconciledCoverageHistory: (database: unknown, missionId: string, deviceIds: readonly string[]) => boolean
  }

  it('writes one 25,000-fix device with its dropout and late block, history reconciled and backfill complete', async () => {
    const tempRoot = await makeTempRoot()
    const outputPath = path.join(tempRoot, 'field-trail-25k.sqlite')
    const generated = await generateMissionStoreFixture({ preset: 'field-trail-25k', outputPath, force: true })
    expect(generated.manifest).toMatchObject({
      generatorVersion: 7,
      syntheticDataOnly: true,
      preset: 'field-trail-25k',
      workload: { mode: 'field-shape', realPositionRows: 25_000, deviceCount: 1 },
      scenario: { syntheticCoordinatesOnly: true, acceptedPositionCount: 25_000 },
    })
    const plan = createFixturePlan('field-trail-25k')
    const db = new Database(outputPath, { readonly: true })
    try {
      const mission = db.prepare('SELECT id, name, status, start_time FROM missions').all()
      expect(mission).toEqual([expect.objectContaining({ name: FIELD_SHAPE_MISSION_NAME, status: 'active', start_time: '2026-01-10T06:00:00.000Z' })])
      const missionId = mission[0].id as string
      const rows = db.prepare(`SELECT source_position_id, lat, lon, timestamp, timestamp_source
        FROM positions WHERE mission_id = ? ORDER BY timestamp`).all(missionId) as { source_position_id: string, lat: number, lon: number, timestamp: string, timestamp_source: string }[]
      expect(rows).toHaveLength(25_000)
      for (const index of [0, 8_999, 9_000, 15_000, 24_999]) {
        const expected = fieldShapeFix(plan, 0, index)
        expect(rows[index]).toEqual({ source_position_id: expected.sourcePositionId, lat: expected.lat, lon: expected.lon, timestamp: expected.timestamp, timestamp_source: 'fix' })
      }
      // The late block arrived after every newer fix: it holds the last 600 rowids.
      const lastWritten = db.prepare('SELECT source_position_id FROM positions WHERE mission_id = ? ORDER BY rowid DESC LIMIT 600')
        .pluck().all(missionId) as string[]
      expect(lastWritten.every((id) => fieldShapeFix(plan, 0, Number(id) % 10_000_000).late)).toBe(true)
      expect(readCoverageManifestSnapshot(db, { missionId }).backfillIncomplete).toBe(false)
      expect(hasUnreconciledCoverageHistory(db, missionId, ['7001'])).toBe(false)
      expect(db.prepare("SELECT COUNT(*) FROM mission_participants WHERE mission_id = ? AND kind = 'device'").pluck().get(missionId)).toBe(1)
    } finally { db.close() }
    await expect(sha256File(outputPath)).resolves.toBe(generated.manifest.database.sha256)
    // A verified cache is reused rather than regenerated.
    await expect(generateMissionStoreFixture({ preset: 'field-trail-25k', outputPath })).resolves.toMatchObject({ reused: true })
  }, 120_000)
})

async function makeTempRoot(): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises')
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'sartracker-seed-store-'))
  tempPaths.push(tempRoot)
  return tempRoot
}

async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256').update(await readFile(filePath)).digest('hex')
}
