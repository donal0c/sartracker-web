import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (input: Readonly<Record<string, unknown>>) => MissionStore
}
const { assertMissionLiveReviewAvailable } = require('../../electron/mission-live-review-access.cjs') as {
  readonly assertMissionLiveReviewAvailable: (database: unknown, missionId: string) => void
}

type Row = Readonly<Record<string, unknown>>
interface MissionStore {
  readonly createMission: (input: Row) => Promise<{ readonly id: string }>
  readonly upsertMarker: (input: Row) => Promise<Row>
  readonly runMarkerAttachmentIngest: (missionId: string, write: () => Promise<string>) => Promise<string>
  readonly finishMission: (missionId: string) => Promise<Row>
  readonly finalizeMission: (missionId: string, custody: Row) => Promise<Row>
  readonly syncBackup: (trigger?: string) => Promise<unknown>
  readonly startMissionCleanup: (input: Row, context: Row) => Promise<Row>
  readonly getMission: (missionId: string) => Promise<Row>
  readonly unlockFinalizedMission: (input: Row) => Promise<Row>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const PHOTO_COUNT = 60
const OLD_READER_LIMIT_BYTES = 64 * 1024
const RECOVERY_KEY = 'archive_correction_attachment_recovery_failure'
const UNVERIFIED = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'
const CUSTODY = {
  passphrase: 'Many Photos Restore 2026!',
  recoveryCode: 'AB234-CD567-EF789-GH234-JK567-MN789-PR234-ST567',
}
const temporaryDirectories = new Set<string>()

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
  temporaryDirectories.clear()
})

/** Opens the real store with the real correction worker behind a Node IPC adapter. */
function openStore(userDataPath: string): MissionStore {
  return createElectronMissionStore({
    userDataPath,
    readAdminRoster: async () => ['Duty Admin'],
    createArchiveCorrectionUtilityProcess: (input: { readonly modulePath: string; readonly cwd: string }) => {
      const child = fork(
        path.join(process.cwd(), 'tests/fixtures/electron-utility-process-child.cjs'),
        [input.modulePath],
        { cwd: input.cwd, serialization: 'advanced', silent: true },
      ) as ReturnType<typeof fork> & { postMessage: (message: unknown) => void }
      child.postMessage = (message) => { child.send(message as object) }
      return child
    },
  })
}

/** Closes one store after its background work has settled. */
async function closeStore(store: MissionStore): Promise<void> {
  await store.prepareClose()
  store.close()
}

/** Runs one direct inspection or fixture edit against the closed or idle live database. */
function withDatabase<T>(userDataPath: string, execute: (database: InstanceType<typeof Database>) => T): T {
  const database = new Database(path.join(userDataPath, 'mission-store.sqlite'))
  try { return execute(database) } finally { database.close() }
}

/** Lists the archive-manifest references which name one attachment path. */
function referencesFor(userDataPath: string, missionId: string, attachmentPath: string) {
  return withDatabase(userDataPath, (database) => [
    ...database.prepare('SELECT id AS referenceId FROM markers WHERE mission_id = ? AND attachment_path = ?')
      .all(missionId, attachmentPath).map((row: Row) => ({ ...row, referenceKind: 'marker' })),
    ...database.prepare(`SELECT id AS referenceId FROM mission_object_versions
      WHERE mission_id = ? AND object_type = 'marker'
        AND json_extract(state_json, '$.attachment_path') = ?`)
      .all(missionId, attachmentPath).map((row: Row) => ({ ...row, referenceKind: 'marker_version' })),
    ...database.prepare(`SELECT id AS referenceId, event_type AS referenceKind FROM mission_events
      WHERE mission_id = ? AND event_type IN ('marker_attachment_ingested', 'marker_created', 'marker_updated')
        AND json_extract(details_json, '$.attachment_path') = ?`).all(missionId, attachmentPath),
  ])
}

/** Archives, cleans up and restores one mission holding many photo markers. */
async function restoreMissionWithManyPhotos(userDataPath: string, store: MissionStore) {
  const mission = await store.createMission({ name: 'Many photos correction' })
  const attachments = path.join(userDataPath, 'missions', mission.id, 'attachments')
  const staged = path.join(userDataPath, 'stage', 'attachments')
  mkdirSync(attachments, { recursive: true })
  mkdirSync(staged, { recursive: true })
  const photos = Array.from({ length: PHOTO_COUNT }, (_, index) => ({
    name: `photo-${index}.jpg`,
    livePath: path.join(attachments, `photo-${index}.jpg`),
    bytes: Buffer.from(`photo bytes ${index}`),
  }))
  for (const [index, photo] of photos.entries()) {
    await store.runMarkerAttachmentIngest(mission.id, async () => {
      writeFileSync(photo.livePath, photo.bytes, { mode: 0o600 })
      return photo.livePath
    })
    await store.upsertMarker({
      mission_id: mission.id,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      type: 'clue',
      name: `Photo ${index}`,
      lat: 52.1,
      lon: -9.1,
      irish_grid_e: 480000,
      irish_grid_n: 580000,
      display_order: index,
      attachment_path: photo.livePath,
    })
  }
  const mappings = photos.map((photo) => ({
    entryName: `attachments/${photo.name}`,
    sourceRelativePath: photo.name,
    sha256: createHash('sha256').update(photo.bytes).digest('hex'),
    sizeBytes: photo.bytes.length,
    references: referencesFor(userDataPath, mission.id, photo.livePath),
  }))
  await store.finishMission(mission.id)
  const finalized = await store.finalizeMission(mission.id, CUSTODY)
  const archiveId = (finalized.archive as { readonly id: string }).id
  await store.syncBackup('correction-fixture')
  const snapshotPath = path.join(userDataPath, 'snapshot.sqlite')
  copyFileSync(path.join(userDataPath, 'mission-store.backup.sqlite'), snapshotPath)
  await store.startMissionCleanup({
    missionId: mission.id, archiveId, slotType: 'passphrase', secret: CUSTODY.passphrase,
  }, {
    operationId: '41414141-4141-4141-8141-414141414141', reviewActivity: false, onProgress: () => undefined,
  })
  for (const photo of photos) {
    rmSync(photo.livePath, { force: true })
    writeFileSync(path.join(staged, photo.name), photo.bytes, { mode: 0o600 })
  }
  const identity = statSync(snapshotPath)
  const restored = await store.unlockFinalizedMission({
    mission_id: mission.id,
    archive_id: archiveId,
    snapshot_path: snapshotPath,
    snapshot_database_sha256: createHash('sha256').update(readFileSync(snapshotPath)).digest('hex'),
    snapshot_database_identity: { dev: identity.dev, ino: identity.ino, sizeBytes: identity.size },
    attachment_directory: staged,
    attachment_mappings: mappings,
    admin_name: 'Duty Admin',
    reason: 'Correct a mission with many photos.',
  })
  return { missionId: mission.id, archiveId, restored, referenceCount: mappings.flatMap((entry) => entry.references).length }
}

/** Creates one owned application-data folder, resolved because macOS links its temporary folder. */
function createUserDataPath(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), 'sartracker-many-photos-'))
  temporaryDirectories.add(directory)
  return directory
}

describe('archive correction for a mission with many photos [audit B8]', () => {
  it('returns the mission to live use, survives restart and can be archived again', async () => {
    const userDataPath = createUserDataPath()
    let store = openStore(userDataPath)
    try {
      const { missionId, restored, referenceCount } = await restoreMissionWithManyPhotos(userDataPath, store)
      expect(restored).toMatchObject({ status: 'finished', storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        const { details_json: details } = database.prepare(`SELECT details_json FROM mission_events
          WHERE mission_id = ? AND event_type = 'mission_unlocked'`).get(missionId)
        expect(Buffer.byteLength(details, 'utf8')).toBeGreaterThan(OLD_READER_LIMIT_BYTES)
        expect(JSON.parse(details).attachment_reference_relocations).toHaveLength(referenceCount)
        expect(() => assertMissionLiveReviewAvailable(database, missionId)).not.toThrow()
        expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toBeUndefined()
      })
      await closeStore(store)
      store = openStore(userDataPath)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      await store.finalizeMission(missionId, CUSTODY)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('releases a block left by an earlier version only when the saved correction proves itself', async () => {
    const userDataPath = createUserDataPath()
    let store = openStore(userDataPath)
    try {
      const { missionId, archiveId } = await restoreMissionWithManyPhotos(userDataPath, store)
      await closeStore(store)
      const operationId = withDatabase(userDataPath, (database) => {
        // Earlier versions could not read this unlock record and stored this blocker.
        database.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(RECOVERY_KEY, UNVERIFIED)
        const original = database.prepare(`SELECT json_extract(details_json, '$.archive_correction_operation_id') AS id
          FROM mission_events WHERE mission_id = ? AND event_type = 'mission_unlocked'`).get(missionId).id
        // A record naming another operation does not own the restored photo names.
        database.prepare(`UPDATE mission_events SET details_json = json_set(details_json,
          '$.archive_correction_operation_id', 'other-operation')
          WHERE mission_id = ? AND event_type = 'mission_unlocked'`).run(missionId)
        return original
      })
      store = openStore(userDataPath)
      await expect(store.getMission(missionId)).resolves.toMatchObject({
        storage_state: 'recovery_required', archive_recovery_code: UNVERIFIED,
      })
      await closeStore(store)
      withDatabase(userDataPath, (database) => {
        expect(database.prepare(`SELECT 1 FROM mission_events
          WHERE event_type = 'mission_archive_correction_reverified'`).get()).toBeUndefined()
        database.prepare(`UPDATE mission_events SET details_json = json_set(details_json,
          '$.archive_correction_operation_id', ?)
          WHERE mission_id = ? AND event_type = 'mission_unlocked'`).run(operationId, missionId)
      })
      store = openStore(userDataPath)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toBeUndefined()
        const events = database.prepare(`SELECT details_json FROM mission_events
          WHERE mission_id = ? AND event_type = 'mission_archive_correction_reverified'`).all(missionId)
        expect(events).toHaveLength(1)
        expect(JSON.parse(events[0].details_json)).toMatchObject({
          archive_id: archiveId, archive_correction_operation_id: operationId,
        })
      })
      await store.finalizeMission(missionId, CUSTODY)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)
})
