import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (input: Readonly<Record<string, unknown>>) => MissionStore
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))
const {
  projectAttachmentEntryProofs, projectAttachmentManifest, readArchiveAttachmentReferenceLedger,
} = require('../../electron/archive-attachments.cjs') as {
  readonly projectAttachmentEntryProofs: (descriptors: readonly Row[]) => readonly Row[]
  readonly projectAttachmentManifest: (descriptors: readonly Row[]) => readonly Row[]
  readonly readArchiveAttachmentReferenceLedger: (input: Row) => readonly Row[]
}
const { computeArchiveGpxContentProof } = require('../../electron/archive-gpx-proof.cjs') as {
  readonly computeArchiveGpxContentProof: (database: unknown, missionId: string) => Row
}
const {
  assertMissionLiveReviewAvailable, readMissionLiveReviewStorageState,
} = require('../../electron/mission-live-review-access.cjs') as {
  readonly readMissionLiveReviewStorageState: (database: unknown, missionId: string) => string
  readonly assertMissionLiveReviewAvailable: (database: unknown, missionId: string) => void
}
const { proveCorrectionRestore, releaseReverifiedCorrectionCommit } = require('../../electron/archive-correction-reverification.cjs') as {
  readonly proveCorrectionRestore: (database: unknown, databasePath: string) => unknown
  readonly releaseReverifiedCorrectionCommit: (
    database: unknown, proof: unknown, appendAuditEvent: (...event: readonly unknown[]) => void) => boolean
}
const { Worker: NodeWorker } = require('node:worker_threads') as typeof import('node:worker_threads')
const nodeFs = require('node:fs') as typeof import('node:fs')

const { createArchiveReviewSessionManager } = require('../../electron/archive-review-sessions.cjs') as {
  readonly createArchiveReviewSessionManager: (options: Row) => ReviewManager
}

type Row = Readonly<Record<string, unknown>>
/** The archive session boundary that the restore-for-correction IPC handler uses. */
interface ReviewManager {
  readonly sweepStartup: () => Promise<void>
  readonly open: (input: Row) => Promise<{ readonly sessionId: string }>
  readonly read: (input: Row) => Promise<Row>
  readonly close: (input: Row) => Promise<void>
  readonly beginCorrectionSnapshotUse: (input: Row) => {
    readonly snapshotPromise: Promise<Row>
    readonly lease: { readonly release: () => void }
  }
  readonly completeCorrectionSnapshot: (input: Row) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
}
interface MissionStore {
  readonly createMission: (input: Row) => Promise<{ readonly id: string }>
  readonly upsertMarker: (input: Row) => Promise<Row>
  readonly deleteMarker: (markerId: string) => Promise<unknown>
  readonly runMarkerAttachmentIngest: (missionId: string, write: () => Promise<unknown>) => Promise<string>
  readonly finishMission: (missionId: string) => Promise<Row>
  readonly finalizeMission: (missionId: string, custody: Row) => Promise<Row>
  readonly syncBackup: (trigger?: string) => Promise<unknown>
  readonly startMissionCleanup: (input: Row, context: Row) => Promise<Row>
  readonly getMission: (missionId: string) => Promise<Row>
  readonly listMissions: () => Promise<readonly Row[]>
  readonly unlockFinalizedMission: (input: Row) => Promise<Row>
  readonly readMissionReview: (input: Row) => Promise<{ readonly auditEvents: readonly Row[] }>
  readonly readMissionReplay: (input: Row) => Promise<{ readonly missionLifecycle: Row }>
  readonly issueMissionArchiveReviewTicket: (archiveId: string) => Row
  readonly recordMissionArchiveReviewOpened: (input: Row) => string
  readonly recordMissionArchiveReviewClosed: (input: Row) => string
  readonly recordMissionArchiveReviewMutationDenied: (input: Row) => string
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

interface AttachmentMapping {
  readonly references: { readonly referenceId: string; readonly referenceKind: string }[]
}

interface Relocation {
  readonly referenceKind: string
  readonly referenceId: string
  readonly previous: Row
  readonly replacement: Row
}

const PHOTO_COUNT = 60
/** Few enough that the unlock record stays below 64 KiB. */
const FEW_PHOTOS = 5
const REFERENCE_LEDGER_LIMIT_BYTES = 4 * 1024 * 1024
const MANIFEST_LIMIT_BYTES = 4 * 1024 * 1024
const OLD_READER_LIMIT_BYTES = 64 * 1024
const RECOVERY_KEY = 'archive_correction_attachment_recovery_failure'
const SUBJECT_KEY = 'archive_correction_commit_unverified_subject'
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
function openStore(userDataPath: string, correctionWorker?: string): MissionStore {
  return createElectronMissionStore({
    userDataPath,
    readAdminRoster: async () => ['Duty Admin'],
    createArchiveCorrectionUtilityProcess: (input: { readonly modulePath: string; readonly cwd: string }) => {
      const child = fork(
        path.join(process.cwd(), 'tests/fixtures/electron-utility-process-child.cjs'),
        [correctionWorker !== undefined && path.basename(input.modulePath) === 'archive-correction-worker.cjs'
          ? correctionWorker : input.modulePath],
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

/** Creates one active mission holding many photo markers. */
async function createMissionWithManyPhotos(userDataPath: string, store: MissionStore, photoCount = PHOTO_COUNT) {
  const mission = await store.createMission({ name: 'Many photos correction' })
  const markerPrefix = randomUUID().slice(0, 8)
  const attachments = path.join(userDataPath, 'missions', mission.id, 'attachments')
  mkdirSync(attachments, { recursive: true })
  // Even photos carry the version 2 custody the app records now; odd ones predate it.
  const photos = Array.from({ length: photoCount }, (_, index) => {
    const attachmentId = index % 2 === 0 ? randomUUID() : null
    const name = `${attachmentId === null ? '' : `${attachmentId}-`}photo-${index}.jpg`
    const bytes = Buffer.from(`photo bytes ${index}`)
    return {
      name, bytes, livePath: path.join(attachments, name),
      custody: attachmentId === null ? null : {
        custody_version: 2, attachment_id: attachmentId, size_bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        relative_path: `missions/${mission.id}/attachments/${name}`, display_name: `photo-${index}.jpg`,
      },
    }
  })
  const inputs: Row[] = []
  for (const [index, photo] of photos.entries()) {
    await store.runMarkerAttachmentIngest(mission.id, async () => {
      writeFileSync(photo.livePath, photo.bytes, { mode: 0o600 })
      return photo.custody === null ? photo.livePath : { attachmentPath: photo.livePath, custody: photo.custody }
    })
    const input = {
      mission_id: mission.id,
      id: `${markerPrefix}-0000-4000-8000-${String(index).padStart(12, '0')}`,
      type: 'clue',
      name: `Photo ${index}`,
      // Every marker has its own position, so that exchanged locations would be noticed.
      lat: 52.1 + index / 1_000,
      lon: -9.1 - index / 1_000,
      irish_grid_e: 480_000 + index,
      irish_grid_n: 580_000 + index,
      display_order: index,
      attachment_path: photo.livePath,
    }
    await store.upsertMarker(input)
    inputs.push(input)
  }
  // The last two markers exchanged photos and changed back, so each archived history holds real edits.
  const [first, second] = inputs.slice(-2)
  for (const [marker, other] of [[first, second], [second, first]]) {
    await store.upsertMarker({ ...marker, attachment_path: other?.attachment_path })
    await store.upsertMarker({ ...marker })
  }
  return { mission, attachments, photos }
}

/** Archives and cleans up one mission holding many photo markers, returning its restore request. */
async function archiveMissionWithManyPhotos(
  userDataPath: string,
  store: MissionStore,
  editSnapshot: (database: InstanceType<typeof Database>, mappings: readonly AttachmentMapping[]) => void = () => undefined,
  photoCount = PHOTO_COUNT,
) {
  const { mission, attachments, photos } = await createMissionWithManyPhotos(userDataPath, store, photoCount)
  return { attachments, ...await archivePreparedMission(userDataPath, store, mission, photos, editSnapshot) }
}

/** Archives and cleans up one prepared mission, returning its restore request. */
async function archivePreparedMission(
  userDataPath: string,
  store: MissionStore,
  mission: { readonly id: string },
  photos: readonly { readonly name: string; readonly bytes: Buffer; readonly livePath: string }[],
  editSnapshot: (database: InstanceType<typeof Database>, mappings: readonly AttachmentMapping[]) => void = () => undefined,
) {
  const staged = path.join(userDataPath, 'stage', mission.id, 'attachments')
  mkdirSync(staged, { recursive: true })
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
  const snapshotPath = path.join(userDataPath, `snapshot-${mission.id}.sqlite`)
  copyFileSync(path.join(userDataPath, 'mission-store.backup.sqlite'), snapshotPath)
  await store.startMissionCleanup({
    missionId: mission.id, archiveId, slotType: 'passphrase', secret: CUSTODY.passphrase,
  }, {
    operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined,
  })
  for (const photo of photos) {
    rmSync(photo.livePath, { force: true })
    writeFileSync(path.join(staged, photo.name), photo.bytes, { mode: 0o600 })
  }
  const snapshot = new Database(snapshotPath)
  try { editSnapshot(snapshot, mappings) } finally { snapshot.close() }
  const identity = statSync(snapshotPath)
  const request = {
    mission_id: mission.id,
    archive_id: archiveId,
    snapshot_path: snapshotPath,
    snapshot_database_sha256: createHash('sha256').update(readFileSync(snapshotPath)).digest('hex'),
    snapshot_database_identity: { dev: identity.dev, ino: identity.ino, sizeBytes: identity.size },
    attachment_directory: staged,
    attachment_mappings: mappings,
    admin_name: 'Duty Admin',
    reason: 'Correct a mission with many photos.',
  }
  return {
    missionId: mission.id, archiveId, request,
    referenceCount: mappings.flatMap((entry) => entry.references).length,
  }
}

/**
 * Adds marker versions until the archived reference ledger is just within its limit less
 * the given room, and proves that the archive reader still accepts it.
 */
function fillReferenceLedger(database: InstanceType<typeof Database>, mappings: readonly AttachmentMapping[], room: number) {
  const template = database.prepare(`SELECT * FROM mission_object_versions
    WHERE object_type = 'marker' AND json_extract(state_json, '$.attachment_path') IS NOT NULL LIMIT 1`).get()
  const mapping = mappings.find(({ references }) => references.some(({ referenceId }) => referenceId === template.id))
  const paths = database.prepare('SELECT attachment_path AS value FROM markers WHERE mission_id = ?').all(template.mission_id)
  const used = mappings.flatMap(({ references }) => references)
    .reduce((total, { referenceId }) => total + Buffer.byteLength(referenceId, 'utf8') + 128, 0)
    + paths.reduce((total: number, { value }: { value: string }) => total + Buffer.byteLength(value, 'utf8'), 0)
    + (PHOTO_COUNT / 2) * 512
  const count = Math.floor((REFERENCE_LEDGER_LIMIT_BYTES - room - used) / 328)
  const columns = Object.keys(template)
  const insert = database.prepare(`INSERT INTO mission_object_versions (${columns.join(', ')})
    VALUES (${columns.map((column) => `@${column}`).join(', ')})`)
  // References are spread over mappings of at most 10,000 each by moving the photo they name.
  database.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const id = `filler-${index}-`.padEnd(200, 'x')
      const target = index < 9_000 ? mapping : mappings.find((candidate) => candidate !== mapping)
      // Each belongs to the marker that holds the photo, as every version the app writes does.
      const marker = database.prepare('SELECT * FROM markers WHERE id = ?')
        .get(target?.references.find(({ referenceKind }) => referenceKind === 'marker')?.referenceId)
      const created = target?.references.find(({ referenceKind }) => referenceKind === 'marker_created')?.referenceId
      insert.run({
        ...template, id, object_id: marker.id, audit_event_id: created, version_sequence: 1_000 + index,
        state_json: JSON.stringify({
          ...JSON.parse(template.state_json), attachment_path: marker.attachment_path, lat: marker.lat, lon: marker.lon,
          irish_grid_e: marker.irish_grid_e, irish_grid_n: marker.irish_grid_n,
        }),
      })
      target?.references.push({ referenceId: id, referenceKind: 'marker_version' })
    }
  })()
  expect(readArchiveAttachmentReferenceLedger({ db: database, missionId: template.mission_id, restored: true }))
    .toHaveLength(PHOTO_COUNT)
}

/** Measures the photo and GPX parts of the manifest for the mission in one snapshot. */
function measureManifest(database: InstanceType<typeof Database>, missionId: string): number {
  const descriptors = readArchiveAttachmentReferenceLedger({ db: database, missionId, restored: true })
    .map((record, index) => ({
      attachmentId: 'a'.repeat(39), custodyClass: 'legacy_path_only', sha256: 'b'.repeat(64), sizeBytes: 14,
      references: record.references, sourceRelativePath: record.sourceRelativePath,
      entryName: `attachments/${String(index + 1).padStart(8, '0')}-${String(record.sourceRelativePath)}`,
    }))
  return Buffer.byteLength(JSON.stringify([
    projectAttachmentManifest(descriptors), projectAttachmentEntryProofs(descriptors),
    computeArchiveGpxContentProof(database, missionId),
  ]), 'utf8')
}

/** Adds one recorded GPX import failure to the batch that fillGpxProof creates. */
function addGpxFailure(database: InstanceType<typeof Database>, missionId: string, prefix: string): void {
  database.prepare(`INSERT INTO gpx_import_failures (
    id, batch_id, mission_id, source_path, file_name, reason, recorded_at) VALUES (?, 'batch', ?, 'x', 'x', 'x', ?)`)
    .run(prefix.padEnd(900, 'x'), missionId, '2026-01-01T00:00:00.000Z')
}

/** Adds recorded GPX import failures until the archived manifest parts reach the given size. */
function fillGpxProof(database: InstanceType<typeof Database>, targetBytes: number): void {
  const missionId = database.prepare('SELECT id FROM missions').get().id
  const time = '2026-01-01T00:00:00.000Z'
  database.prepare(`INSERT INTO gpx_import_batches (id, mission_id, status, total_files, started_at, updated_at, finished_at)
    VALUES ('batch', ?, 'completed_with_failures', 1, ?, ?, ?)`).run(missionId, time, time, time)
  const add = (index: number) => addGpxFailure(database, missionId, `failure-${index}-`)
  const empty = measureManifest(database, missionId)
  add(0)
  const count = Math.floor((targetBytes - empty) / (measureManifest(database, missionId) - empty + 1))
  database.transaction(() => { for (let index = 1; index < count; index += 1) add(index) })()
  const reached = measureManifest(database, missionId)
  expect(reached).toBeLessThanOrEqual(targetBytes)
  expect(reached).toBeGreaterThan(targetBytes - 8 * 1024)
}

/** Reads the mission once the startup recheck has finished, whatever its result. */
async function getRecheckedMission(store: MissionStore, missionId: string): Promise<Row> {
  let mission = await store.getMission(missionId)
  await vi.waitFor(async () => {
    mission = await store.getMission(missionId)
    expect(mission.storage_state === 'recovery_required' && mission.archive_recovery_code === undefined).toBe(false)
  }, { timeout: 30_000, interval: 20 })
  return mission
}

/** Archives, cleans up and restores one mission holding many photo markers. */
async function restoreMissionWithManyPhotos(userDataPath: string, store: MissionStore) {
  const archived = await archiveMissionWithManyPhotos(userDataPath, store)
  return { ...archived, restored: await store.unlockFinalizedMission(archived.request) }
}

/** Stores the block that earlier versions left, which named no mission. */
function storeEarlierVersionBlock(userDataPath: string): void {
  withDatabase(userDataPath, (database) => database
    .prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(RECOVERY_KEY, UNVERIFIED))
}

/** Alters the recorded attachment ID of one version 2 photo, returning the ID it held. */
function alterAttachmentId(userDataPath: string, alter: (id: string) => string): string {
  return withDatabase(userDataPath, (database) => {
    const { id, value } = database.prepare(`SELECT id, json_extract(details_json, '$.attachment_id') AS value
      FROM mission_events WHERE event_type = 'marker_attachment_ingested'
        AND json_extract(details_json, '$.custody_version') = 2 ORDER BY rowid LIMIT 1`).get()
    expect(alter(value)).not.toBe(value)
    database.prepare("UPDATE mission_events SET details_json = json_set(details_json, '$.attachment_id', ?) WHERE id = ?")
      .run(alter(value), id)
    return String(value)
  })
}

/** Rewrites the relocation list of the one stored unlock record. */
function editRelocations(userDataPath: string, edit: (relocations: Relocation[]) => unknown[]): void {
  withDatabase(userDataPath, (database) => {
    const { id, details_json: json } = database.prepare(
      "SELECT id, details_json FROM mission_events WHERE event_type = 'mission_unlocked'").get()
    const details = JSON.parse(json)
    details.attachment_reference_relocations = edit(details.attachment_reference_relocations)
    const edited = JSON.stringify(details)
    expect(Buffer.byteLength(edited, 'utf8')).toBeGreaterThan(OLD_READER_LIMIT_BYTES)
    database.prepare('UPDATE mission_events SET details_json = ? WHERE id = ?').run(edited, id)
  })
}

/** Replaces the first relocation of one kind, which must exist. */
function editFirst(
  relocations: Relocation[], matches: (entry: Relocation) => boolean, edit: (entry: Relocation) => unknown,
): unknown[] {
  const index = relocations.findIndex(matches)
  expect(index).toBeGreaterThanOrEqual(0)
  return relocations.map((entry, position) => (position === index ? edit(entry) : entry))
}

/** Restarts the store and requires the block to remain with no confirmation event. */
async function expectBlockKept(userDataPath: string, missionId: string): Promise<void> {
  const store = openStore(userDataPath)
  try {
    await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({
      storage_state: 'recovery_required', archive_recovery_code: UNVERIFIED,
    })
  } finally {
    await closeStore(store)
  }
  withDatabase(userDataPath, (database) => {
    expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toEqual({ value: UNVERIFIED })
    expect(database.prepare(`SELECT 1 FROM mission_events
      WHERE event_type = 'mission_archive_correction_confirmed'`).get()).toBeUndefined()
  })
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
        database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(RECOVERY_KEY, UNVERIFIED)
        const original = database.prepare(`SELECT json_extract(details_json, '$.archive_correction_operation_id') AS id
          FROM mission_events WHERE mission_id = ? AND event_type = 'mission_unlocked'`).get(missionId).id
        // A record naming another operation does not own the restored photo names.
        database.prepare(`UPDATE mission_events SET details_json = json_set(details_json,
          '$.archive_correction_operation_id', 'other-operation')
          WHERE mission_id = ? AND event_type = 'mission_unlocked'`).run(missionId)
        return original
      })
      store = openStore(userDataPath)
      await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({
        storage_state: 'recovery_required', archive_recovery_code: UNVERIFIED,
      })
      await closeStore(store)
      withDatabase(userDataPath, (database) => {
        expect(database.prepare(`SELECT 1 FROM mission_events
          WHERE event_type = 'mission_archive_correction_confirmed'`).get()).toBeUndefined()
        database.prepare(`UPDATE mission_events SET details_json = json_set(details_json,
          '$.archive_correction_operation_id', ?)
          WHERE mission_id = ? AND event_type = 'mission_unlocked'`).run(operationId, missionId)
      })
      // Closing during the check keeps the block for the next start.
      await closeStore(openStore(userDataPath))
      withDatabase(userDataPath, (database) => expect(database.prepare('SELECT value FROM metadata WHERE key = ?')
        .get(RECOVERY_KEY)).toEqual({ value: UNVERIFIED }))
      store = openStore(userDataPath)
      // The block still holds while the photos are read, shown as recovery in progress.
      const checking = await store.getMission(missionId)
      expect(checking).toMatchObject({ storage_state: 'recovery_required' })
      expect(checking).not.toHaveProperty('archive_recovery_code')
      await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toBeUndefined()
        const events = database.prepare(`SELECT details_json FROM mission_events
          WHERE mission_id = ? AND event_type = 'mission_archive_correction_confirmed'`).all(missionId)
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

  it('restores from the real archive, archives again, opens that archive and checks photo IDs through four restores', async () => {
    const userDataPath = createUserDataPath()
    let store = openStore(userDataPath)
    const manager = createArchiveReviewSessionManager({
      reviewRoot: path.join(userDataPath, 'archive-review'),
      archiveDirectory: path.join(userDataPath, 'archives'),
      registry: {
        issueReviewTicket: (archiveId: string) => store.issueMissionArchiveReviewTicket(archiveId),
        recordReviewOpened: (input: Row) => store.recordMissionArchiveReviewOpened(input),
        recordReviewClosed: (input: Row) => store.recordMissionArchiveReviewClosed(input),
        recordReviewMutationDenied: (input: Row) => store.recordMissionArchiveReviewMutationDenied(input),
      },
    })
    const senderId = 7
    const openArchive = async (archiveId: string, operationId: string) => (await manager.open({
      senderId, secret: CUSTODY.passphrase,
      request: { archiveId, containerVersion: 2, operationId, slotType: 'passphrase' },
    })).sessionId
    try {
      await manager.sweepStartup()
      const { mission: { id: missionId }, photos } = await createMissionWithManyPhotos(userDataPath, store)
      const readMarkers = () => withDatabase(userDataPath, (database) => database.prepare(`SELECT id, name, lat, lon,
        irish_grid_e, irish_grid_n FROM markers WHERE mission_id = ? ORDER BY display_order`).all(missionId))
      const readPhotos = () => withDatabase(userDataPath, (database) => database.prepare(
        'SELECT attachment_path FROM markers WHERE mission_id = ? ORDER BY display_order').all(missionId))
        .map(({ attachment_path: value }: Row) => readFileSync(String(value)))
      const readEvents = () => withDatabase(userDataPath, (database) => database.prepare(
        'SELECT id, event_type, timestamp FROM mission_events WHERE mission_id = ? ORDER BY rowid').all(missionId))
      const markers = readMarkers()
      await store.finishMission(missionId)
      let archiveId = ((await store.finalizeMission(missionId, CUSTODY)).archive as { readonly id: string }).id
      for (let cycle = 1; cycle <= 4; cycle += 1) {
        const events = readEvents()
        await store.startMissionCleanup({
          missionId, archiveId, slotType: 'passphrase', secret: CUSTODY.passphrase,
        }, { operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined })
        expect(readMarkers()).toEqual([])

        const operationId = randomUUID()
        const sessionId = await openArchive(archiveId, operationId)
        const use = manager.beginCorrectionSnapshotUse({
          senderId, sessionId, operationId, archiveId, cancel: () => undefined,
        })
        const snapshot = await use.snapshotPromise
        await expect(store.unlockFinalizedMission({
          mission_id: missionId, archive_id: archiveId, operation_id: operationId,
          snapshot_path: snapshot.snapshotPath, snapshot_database_identity: snapshot.databaseIdentity,
          snapshot_database_sha256: snapshot.databaseSha256, attachment_directory: snapshot.attachmentDirectory,
          attachment_mappings: snapshot.attachmentMappings, admin_name: 'Duty Admin', reason: `Correction ${cycle}.`,
        })).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
        await manager.completeCorrectionSnapshot({ senderId, sessionId, operationId, archiveId, lease: use.lease })
        expect(readMarkers()).toEqual(markers)
        expect(readPhotos()).toEqual(photos.map(({ bytes }) => bytes))
        expect(readEvents()).toEqual(expect.arrayContaining(events))
        if (cycle >= 3) {
          // By now the stored names have lost the end of each ID, and then all of it.
          await closeStore(store)
          storeEarlierVersionBlock(userDataPath)
          const attachmentId = alterAttachmentId(userDataPath, (id) => (cycle === 3
            ? `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}` : randomUUID()))
          await expectBlockKept(userDataPath, missionId)
          alterAttachmentId(userDataPath, () => attachmentId)
          // The third restore's block is lifted here, so that the fourth can show that none was confirmed.
          if (cycle === 3) withDatabase(userDataPath, (database) => database.prepare('DELETE FROM metadata WHERE key = ?').run(RECOVERY_KEY))
          store = openStore(userDataPath)
          await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
        }

        archiveId = ((await store.finalizeMission(missionId, CUSTODY)).archive as { readonly id: string }).id
        const reviewId = await openArchive(archiveId, randomUUID())
        const read = (method: string, input: Row) => manager.read({
          senderId, sessionId: reviewId, method, args: [{ missionId, ...input }, `${method}-${cycle}`],
        })
        const review = await read('readMissionReview', { includeTelemetry: false, auditLimit: 5_001 })
        const unlocks = (review.auditEvents as readonly Row[]).filter(({ event_type: type }) => type === 'mission_unlocked')
        expect(unlocks).toHaveLength(cycle)
        for (const unlock of unlocks) {
          expect(JSON.parse(String(unlock.details_json)).attachment_reference_relocation_count)
            .toBeGreaterThanOrEqual(PHOTO_COUNT * 4)
        }
        const replay = await read('readMissionReplay', {
          selectedTime: new Date().toISOString(), timezone: 'Europe/Dublin', trackLimit: 1, objectLimit: 1,
        })
        expect(replay.totalObjectCount).toBe(PHOTO_COUNT)
        await manager.close({ senderId, sessionId: reviewId })
      }
    } finally {
      await manager.prepareClose()
      await closeStore(store)
    }
  }, 240_000)

  it('keeps an earlier block when the restored mission could not be archived again', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId } = await (async () => {
      const archived = await archiveMissionWithManyPhotos(userDataPath, store, (snapshot, mappings) => {
        fillReferenceLedger(snapshot, mappings, PHOTO_COUNT * 100)
        fillGpxProof(snapshot, MANIFEST_LIMIT_BYTES - 200 * 1024)
      })
      await store.unlockFinalizedMission(archived.request)
      return archived
    })().finally(() => closeStore(store))
    // Earlier versions committed restores without this limit; the extra evidence recreates one.
    withDatabase(userDataPath, (database) => database.transaction(() => {
      for (let index = 0; index < 250; index += 1) addGpxFailure(database, missionId, `extra-${index}-`)
    })())
    storeEarlierVersionBlock(userDataPath)
    await expectBlockKept(userDataPath, missionId)
    // The same mission is released once it fits.
    withDatabase(userDataPath, (database) => database
      .prepare("DELETE FROM gpx_import_failures WHERE id LIKE 'extra-%'").run())
    const reopened = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(reopened, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
    } finally {
      await closeStore(reopened)
    }
  }, 120_000)

  it('opens Review and Replay when the unlock record is larger than either result limit', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      // Extra marker versions, really in the mission, and longer original paths enlarge the list.
      // Each copies the latest version of its marker, so that the history keeps its order.
      const latest = withDatabase(userDataPath, (database) => new Set(database.prepare(`SELECT id, MAX(version_sequence)
        FROM mission_object_versions WHERE object_type = 'marker' GROUP BY object_id`).all().map(({ id }: Row) => id)))
      let count = 0
      const added: { readonly source: string; readonly id: string }[] = []
      editRelocations(userDataPath, (relocations) => {
        const versions = relocations.filter(({ referenceId }) => latest.has(referenceId))
        const copies = Math.ceil((9 * 1024 * 1024) / (versions.length * 3_000))
        const enlarged = [...relocations, ...Array.from({ length: copies }, (_, copy) => versions.map((relocation) => {
          const id = `${relocation.referenceId}-${copy}`
          added.push({ source: relocation.referenceId, id })
          return { ...relocation, referenceId: id }
        })).flat()].map((relocation) => ({
          ...relocation, previous: {
            ...relocation.previous, attachment_path: `/${'p'.repeat(3_000)}${String(relocation.previous.attachment_path)}`,
          },
        }))
        count = enlarged.length
        return enlarged
      })
      withDatabase(userDataPath, (database) => database.transaction(() => {
        const read = database.prepare('SELECT * FROM mission_object_versions WHERE id = ?')
        for (const [index, { source, id }] of added.entries()) {
          const row = { ...read.get(source), id, version_sequence: 1_000 + index }
          database.prepare(`INSERT INTO mission_object_versions (${Object.keys(row).join(', ')})
            VALUES (${Object.keys(row).map((column) => `@${column}`).join(', ')})`).run(row)
        }
      })())
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      const review = await store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })
      const unlock = review.auditEvents.find((event) => event.event_type === 'mission_unlocked')
      expect(JSON.parse(String(unlock?.details_json))).toMatchObject({
        admin_name: 'Duty Admin', storage_state: 'live', attachment_reference_relocation_count: count,
      })
      const replay = await store.readMissionReplay({
        missionId, selectedTime: new Date().toISOString(), trackLimit: 1_000,
      })
      expect(replay.missionLifecycle).toMatchObject({ event_type: 'mission_unlocked', state: 'finished' })
      expect(JSON.parse(String(replay.missionLifecycle.details_json)))
        .toMatchObject({ attachment_reference_relocation_count: count })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('keeps an earlier block when the saved photo references are damaged or incomplete', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    let original: Relocation[] = []
    const relativePath = (value: unknown) => `missions/${missionId}/attachments/${path.basename(String(value))}`
    const hasRelativePaths = (entry: Relocation) => entry.replacement.relative_path !== undefined
    const withRelativePaths = ({ previous, replacement, ...entry }: Relocation) => ({
      ...entry,
      previous: { ...previous, relative_path: relativePath(previous.attachment_path) },
      replacement: { ...replacement, relative_path: relativePath(replacement.attachment_path) },
    })
    const damage: readonly ((relocations: Relocation[]) => unknown[])[] = [
      // Several entries replaced by copies of another legitimate entry.
      (relocations) => relocations.map((entry, index) => (index < 5 ? relocations[10] : entry)),
      // One restored reference missing from the list.
      (relocations) => relocations.slice(1),
      // Two entries whose restored paths were exchanged.
      ([first, ...rest]) => {
        const last = rest.at(-1) as Relocation
        return [{ ...first, replacement: { ...first?.replacement, attachment_path: last.replacement.attachment_path } }, ...rest]
      },
      // Both relative paths removed from one photo whose record holds version 2 custody.
      (relocations) => editFirst(relocations, hasRelativePaths, ({ previous, replacement, ...entry }) => ({
        ...entry,
        previous: { attachment_path: previous.attachment_path },
        replacement: { attachment_path: replacement.attachment_path },
      })),
      // An earlier relative path naming another file than the earlier full path.
      (relocations) => editFirst(relocations, hasRelativePaths, (entry) => ({
        ...entry, previous: { ...entry.previous, relative_path: `missions/${missionId}/attachments/other.jpg` },
      })),
      // Relative paths invented for a marker, which never records one.
      (relocations) => editFirst(relocations, ({ referenceKind }) => referenceKind === 'marker', withRelativePaths),
      // Relative paths invented for a photo saved before version 2 custody.
      (relocations) => editFirst(relocations, (entry) => entry.referenceKind === 'marker_attachment_ingested'
        && !hasRelativePaths(entry), withRelativePaths),
      // One marker said to come from another photo, unlike its version and ingestion event.
      (relocations) => editFirst(relocations, ({ referenceKind }) => referenceKind === 'marker', (entry) => ({
        ...entry, previous: relocations.find(({ referenceKind, previous }) => referenceKind === 'marker'
          && previous.attachment_path !== entry.previous.attachment_path)?.previous,
      })),
      // Every reference to one photo said to come from a file with another name, then another folder.
      ...[(value: string) => value.replace(/photo-1\.jpg$/u, 'other.jpg'), (value: string) => `/elsewhere${value}`]
        .map((rename) => (relocations: Relocation[]) => relocations.map((entry) => (
          String(entry.previous.attachment_path).endsWith('/photo-1.jpg')
            ? { ...entry, previous: { attachment_path: rename(String(entry.previous.attachment_path)) } } : entry))),
      // Every original moved to a folder that no archive accepts.
      (relocations) => relocations.map((entry) => ({
        ...entry, previous: { ...entry.previous, attachment_path: `../data${String(entry.previous.attachment_path)}` },
      })),
    ]
    editRelocations(userDataPath, (relocations) => { original = relocations; return relocations })
    for (const apply of damage) {
      editRelocations(userDataPath, () => apply(original))
      await expectBlockKept(userDataPath, missionId)
    }
    // The undamaged list, with its relative paths, releases the same block.
    editRelocations(userDataPath, () => original)
    const reopened = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(reopened, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
    } finally {
      await closeStore(reopened)
    }
  }, 120_000)

  it('keeps an earlier block when version 2 photo custody has lost its version', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    let eventId = ''
    // The list agrees with the damaged record, as if the photo predated version 2 custody.
    editRelocations(userDataPath, (relocations) => editFirst(relocations,
      ({ replacement }) => replacement.relative_path !== undefined, ({ previous, replacement, ...entry }) => {
        eventId = entry.referenceId
        return {
          ...entry, previous: { attachment_path: previous.attachment_path },
          replacement: { attachment_path: replacement.attachment_path },
        }
      }))
    withDatabase(userDataPath, (database) => database.prepare(`UPDATE mission_events
      SET details_json = json_remove(details_json, '$.custody_version') WHERE id = ?`).run(eventId))
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  it('keeps an earlier block when version 2 photo custody names another attachment ID', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    alterAttachmentId(userDataPath, () => randomUUID())
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  it.each([
    ['large', PHOTO_COUNT], ['small', 5],
  ])('refuses, before commit, to restore a %s archive whose photo custody names another attachment ID', async (_label, photoCount) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(
        userDataPath, store, undefined, photoCount)
      const attachmentId = alterAttachmentId(userDataPath, () => randomUUID())
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({ code: 'ARCHIVE_PHOTO_RECORDS_CONFLICT' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'archived' })
      expect(readdirSync(attachments).filter((name) => name.startsWith('correction-'))).toEqual([])
      alterAttachmentId(userDataPath, () => attachmentId)
      await expect(store.unlockFinalizedMission(request)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      const size = withDatabase(userDataPath, (database) => Number(database.prepare(`SELECT
        length(CAST(details_json AS BLOB)) AS size FROM mission_events WHERE event_type = 'mission_unlocked'`).get().size))
      expect(size > OLD_READER_LIMIT_BYTES).toBe(photoCount === PHOTO_COUNT)
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('refuses, before commit, to restore a large archive whose photo custody has lost its version', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(userDataPath, store)
      // Audit events stay in the live store through cleanup, so the restore meets the record there.
      withDatabase(userDataPath, (database) => {
        const { id } = database.prepare(`SELECT id FROM mission_events
          WHERE event_type = 'marker_attachment_ingested' AND json_extract(details_json, '$.custody_version') = 2 LIMIT 1`).get()
        database.prepare(`UPDATE mission_events
          SET details_json = json_remove(details_json, '$.custody_version') WHERE id = ?`).run(id)
      })
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({ code: 'ARCHIVE_PHOTO_RECORDS_CONFLICT' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'archived' })
      expect(readdirSync(attachments).filter((name) => name.startsWith('correction-'))).toEqual([])
      withDatabase(userDataPath, (database) => {
        expect(database.prepare("SELECT key FROM metadata WHERE key LIKE 'archive_correction%'").all()).toEqual([])
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('keeps an earlier block while a restored photo is missing or changed', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId, attachments } = await restoreMissionWithManyPhotos(userDataPath, store)
      .finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    const restored = readdirSync(attachments).filter((name) => name.startsWith('correction-'))
    expect(restored).toHaveLength(PHOTO_COUNT)
    const withCustody = path.join(attachments, String(restored.find((name) => !/^correction-[^-]+-[^-]+-photo-/u.test(name))))
    const withoutCustody = path.join(attachments, String(restored.find((name) => /^correction-[^-]+-[^-]+-photo-/u.test(name))))

    const aside = path.join(userDataPath, 'aside.jpg')
    renameSync(withCustody, aside)
    await expectBlockKept(userDataPath, missionId)
    renameSync(aside, withCustody)
    for (const photo of [withCustody, withoutCustody]) {
      const original = readFileSync(photo)
      writeFileSync(photo, Buffer.alloc(original.length, 'x'))
      await expectBlockKept(userDataPath, missionId)
      writeFileSync(photo, original)
    }
    // The same block is released once every photo is present and unchanged.
    const reopened = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(reopened, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
    } finally {
      await closeStore(reopened)
    }
  }, 120_000)

  /** Swaps a photo for another file with the same size and times, as a careful copy would leave. */
  function replacePhoto(photo: string, aside: string): void {
    renameSync(photo, aside)
    const { size, atime, mtime } = statSync(aside)
    writeFileSync(photo, Buffer.alloc(size, 'x'), { mode: 0o600 })
    utimesSync(photo, atime, mtime)
  }

  it.each<readonly [string, (photo: string, aside: string) => void]>([
    ['removed', renameSync], ['replaced', replacePhoto],
  ])('keeps an earlier block when a photo is %s after the recheck has passed it', async (_label, change) => {
    const userDataPath = createUserDataPath()
    let store = openStore(userDataPath)
    const { missionId, attachments } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    const photo = path.join(attachments, String(readdirSync(attachments).find((name) => name.startsWith('correction-'))))
    const aside = path.join(userDataPath, 'aside.jpg')
    // Changes the photo between the worker's successful result and the store acting on it.
    const results: unknown[] = []
    const original = NodeWorker.prototype.emit
    const emit = vi.spyOn(NodeWorker.prototype, 'emit').mockImplementation(function (this: unknown, ...event: unknown[]) {
      const [name, message] = event as [string, Row | undefined]
      if (name === 'message' && message !== undefined && 'code' in message && results.length === 0) {
        results.push(message.code)
        change(photo, aside)
      }
      return Reflect.apply(original, this, event) as boolean
    })
    store = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({
        storage_state: 'recovery_required', archive_recovery_code: UNVERIFIED,
      })
    } finally {
      await closeStore(store)
      emit.mockRestore()
    }
    expect(results).toEqual([null])
    withDatabase(userDataPath, (database) => {
      expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toEqual({ value: UNVERIFIED })
      expect(database.prepare("SELECT 1 FROM mission_events WHERE event_type = 'mission_archive_correction_confirmed'")
        .get()).toBeUndefined()
    })
    // Returning the original photo lets the next start prove and release the correction.
    rmSync(photo, { force: true })
    renameSync(aside, photo)
    store = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(store, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it.each([
    ['removed', 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'],
    // The app never deletes a file it did not write, so recovery stays required and visible.
    ['replaced', 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'],
    ['overwritten in place', 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'],
    ['removed and its hidden copy replaced by a shorter file', 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'],
    ['removed and its hidden copy replaced by a longer file', 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'],
    ['removed while its custody is cleared', 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'],
    ['removed during the final check', 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'],
    ['moved away with its folder', 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'],
  ])('refuses, before commit, a restore whose photo is %s after it was copied and checked', async (change, code) => {
    const userDataPath = createUserDataPath()
    let store = openStore(userDataPath, path.resolve('tests/fixtures/change-photo-before-correction-unlock.cjs'))
    vi.stubEnv('SARTRACKER_TEST_PHOTO_CHANGE', change)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(userDataPath, store)
      // A recovery that also fails must not hide the problem that stopped the restore [DON-477].
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({
        code,
        ...(code === 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'
          ? { firstFailureCode: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID' } : {}),
      })
      expect(readdirSync(request.attachment_directory)).toContain('photo-changed')
      expect((await store.getMission(missionId)).status).toBe('finalized')
      withDatabase(userDataPath, (database) => {
        expect(database.prepare("SELECT 1 FROM mission_events WHERE event_type = 'mission_unlocked'").get()).toBeUndefined()
        expect(database.prepare("SELECT key FROM metadata WHERE key LIKE 'archive_correction%'").all().length > 0)
          .toBe(code === 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED')
      })
      if (code === 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID') {
        expect(readdirSync(attachments).filter((name) => name.includes('correction-'))).toEqual([])
        return
      }
      // The file the app cannot vouch for survives a restart, which still asks for recovery.
      const changedFiles = () => readdirSync(attachments).filter((name) => name.includes('correction-'))
        .map((name) => [name, readFileSync(path.join(attachments, name), 'utf8')])
      const before = changedFiles()
      expect(before.some(([, bytes]) => /^x+$/u.test(String(bytes)))).toBe(true)
      await closeStore(store)
      store = openStore(userDataPath)
      await vi.waitFor(() => withDatabase(userDataPath, (database) => {
        expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY))
          .toEqual({ value: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED' })
      }), { timeout: 30_000, interval: 20 })
      expect((await store.getMission(missionId)).storage_state).toBe('recovery_required')
      expect(changedFiles()).toEqual(before)
    } finally {
      vi.unstubAllEnvs()
      await closeStore(store)
    }
  }, 120_000)

  /** Requires a changed photo to keep the block and to undo the confirmation event written before it was seen. */
  function expectReleaseRefused(database: InstanceType<typeof Database>, proof: unknown, whileConfirming: () => void = () => undefined): void {
    let written = 0
    expect(() => releaseReverifiedCorrectionCommit(database, proof, (missionId, eventType, details) => {
      written += Number(database.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json)
        VALUES (?, ?, ?, ?, ?)`).run(randomUUID(), missionId, eventType, new Date().toISOString(), JSON.stringify(details)).changes)
      whileConfirming()
    })).toThrow('A restored photo or its folder changed after it was checked.')
    expect(written).toBe(1)
    expect(database.prepare("SELECT 1 FROM mission_events WHERE event_type = 'mission_archive_correction_confirmed'")
      .get()).toBeUndefined()
    expect(database.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)).toEqual({ value: UNVERIFIED })
  }

  it('keeps an earlier block when a photo already read is replaced while the others are still being checked', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { attachments } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    const photo = path.join(attachments, String(readdirSync(attachments).filter((name) => name.startsWith('correction-')).sort()[0]))
    withDatabase(userDataPath, (database) => {
      const closeSync = nodeFs.closeSync
      // The recheck closes each photo once it has read it, in name order.
      const close = vi.spyOn(nodeFs, 'closeSync').mockImplementationOnce((descriptor) => {
        closeSync(descriptor)
        replacePhoto(photo, path.join(userDataPath, 'aside.jpg'))
      })
      let proof: unknown
      try {
        proof = proveCorrectionRestore(database, path.join(userDataPath, 'mission-store.sqlite'))
      } finally {
        close.mockRestore()
      }
      expect(proof).not.toBeNull()
      expect(readFileSync(photo, 'utf8')).toMatch(/^x+$/u)
      expectReleaseRefused(database, proof)
    })
  }, 120_000)

  it('keeps an earlier block when a photo is removed after the final check has passed it', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { attachments } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    const photos = readdirSync(attachments).filter((name) => name.startsWith('correction-')).sort()
      .map((name) => path.join(attachments, name))
    withDatabase(userDataPath, (database) => {
      const proof = proveCorrectionRestore(database, path.join(userDataPath, 'mission-store.sqlite'))
      expect(proof).not.toBeNull()
      const lstatSync = nodeFs.lstatSync
      let removed = false
      const lstat = vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((file: string, options: object) => {
        if (file === photos.at(-1) && !removed) {
          removed = true
          rmSync(String(photos[0]))
        }
        return lstatSync(file, options)
      }) as typeof nodeFs.lstatSync)
      try {
        expectReleaseRefused(database, proof)
      } finally {
        lstat.mockRestore()
      }
      expect(removed).toBe(true)
    })
  }, 120_000)

  it.each<readonly [string, (photo: string) => void]>([
    ['removed', rmSync], ['overwritten in place', (photo) => writeFileSync(photo, Buffer.alloc(statSync(photo).size, 'x'))],
  ])('keeps an earlier block when a photo is %s while the confirmation is being written', async (_label, change) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { attachments } = await restoreMissionWithManyPhotos(userDataPath, store).finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)
    const photo = path.join(attachments, String(readdirSync(attachments).find((name) => name.startsWith('correction-'))))
    withDatabase(userDataPath, (database) => {
      const proof = proveCorrectionRestore(database, path.join(userDataPath, 'mission-store.sqlite'))
      expect(proof).not.toBeNull()
      expectReleaseRefused(database, proof, () => { change(photo) })
    })
  }, 120_000)

  it('keeps an earlier block when the record of a completed cleanup is missing', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId, otherId } = await (async () => {
      const { missionId: restoredId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const { id } = await store.createMission({ name: 'Other mission' })
      await store.finishMission(id)
      return { missionId: restoredId, otherId: id }
    })().finally(() => closeStore(store))
    storeEarlierVersionBlock(userDataPath)

    // Without the cleanup journal and its guard, ordinary reads take the mission for one never cleaned up.
    const { journal, guard } = withDatabase(userDataPath, (database) => {
      const key = `archive_cleanup_guard_v1:${createHash('sha256').update(missionId).digest('hex')}`
      const removed = {
        journal: database.prepare('SELECT * FROM mission_cleanup_journal WHERE mission_id = ?').get(missionId) as Row,
        guard: database.prepare('SELECT key, value FROM metadata WHERE key = ?').get(key) as Row,
      }
      expect(database.prepare('DELETE FROM metadata WHERE key = ?').run(key).changes).toBe(1)
      expect(database.prepare('DELETE FROM mission_cleanup_journal WHERE mission_id = ?').run(missionId).changes).toBe(1)
      return removed
    })
    await expectBlockKept(userDataPath, missionId)
    withDatabase(userDataPath, (database) => {
      database.prepare(`INSERT INTO mission_cleanup_journal (${Object.keys(journal).join(', ')})
        VALUES (${Object.keys(journal).map((column) => `@${column}`).join(', ')})`).run(journal)
      database.prepare('INSERT INTO metadata (key, value) VALUES (@key, @value)').run(guard)
      // The block names no mission, so another finished mission with this gap also keeps it.
      database.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json, recorded_at,
        recording_completeness) VALUES ('other-cleanup', ?, 'mission_cleanup_completed', @time, '{}', @time, 'complete')`)
        .run(otherId, { time: '2026-01-01T00:00:00.000Z' })
    })
    await expectBlockKept(userDataPath, missionId)

    // The same block is released once every proof is back.
    withDatabase(userDataPath, (database) => database
      .prepare("DELETE FROM mission_events WHERE id = 'other-cleanup'").run())
    const reopened = openStore(userDataPath)
    try {
      await expect(getRecheckedMission(reopened, missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
    } finally {
      await closeStore(reopened)
    }
  }, 120_000)

  it('keeps a block that may belong to another mission', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { missionId, otherId } = await (async () => {
      const restored = await restoreMissionWithManyPhotos(userDataPath, store)
      const other = await archiveMissionWithManyPhotos(userDataPath, store)
      return { missionId: restored.missionId, otherId: other.missionId }
    })().finally(() => closeStore(store))
    // The other restore changed the mission state without a readable unlock record.
    withDatabase(userDataPath, (database) => database
      .prepare("UPDATE missions SET status = 'finished' WHERE id = ?").run(otherId))
    storeEarlierVersionBlock(userDataPath)
    await expectBlockKept(userDataPath, missionId)

    // This version records the subject of a block, which startup never releases.
    withDatabase(userDataPath, (database) => {
      database.prepare("UPDATE missions SET status = 'finalized' WHERE id = ?").run(otherId)
      database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)')
        .run(SUBJECT_KEY, JSON.stringify({ missionId: otherId }))
    })
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  it('reports a refused oversized restore, removes its photo copies and leaves archive work available', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(userDataPath, store, (snapshot) => {
        snapshot.prepare('UPDATE markers SET attachment_path = ? WHERE id = (SELECT MIN(id) FROM markers)')
          .run(`/${'x'.repeat(17 * 1024 * 1024)}`)
      })
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({
        code: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID',
      })
      expect(readdirSync(attachments).filter((name) => name.includes('correction-'))).toEqual([])
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'archived' })
      withDatabase(userDataPath, (database) => {
        expect(database.prepare("SELECT key FROM metadata WHERE key LIKE 'archive_correction%'").all()).toEqual([])
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it.each([
    ['references', (snapshot: InstanceType<typeof Database>, mappings: readonly AttachmentMapping[]) =>
      fillReferenceLedger(snapshot, mappings, 0)],
    ['manifest, which also holds GPX evidence,', (snapshot: InstanceType<typeof Database>, mappings: readonly AttachmentMapping[]) => {
      fillReferenceLedger(snapshot, mappings, PHOTO_COUNT * 100)
      fillGpxProof(snapshot, MANIFEST_LIMIT_BYTES - 16 * 1024)
    }],
  ])('refuses a restore whose longer photo names would push its %s past the limit', async (_label, fill) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(
        userDataPath, store, fill)
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({
        code: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID',
      })
      expect(readdirSync(attachments).filter((name) => name.includes('correction-'))).toEqual([])
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'archived' })
      withDatabase(userDataPath, (database) => {
        expect(database.prepare("SELECT key FROM metadata WHERE key LIKE 'archive_correction%'").all()).toEqual([])
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('archives again a restored mission whose photo references and GPX evidence stay just within the limit', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, request } = await archiveMissionWithManyPhotos(
        userDataPath, store, (snapshot, mappings) => {
          fillReferenceLedger(snapshot, mappings, PHOTO_COUNT * 100)
          fillGpxProof(snapshot, MANIFEST_LIMIT_BYTES - 200 * 1024)
        })
      await expect(store.unlockFinalizedMission(request)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      await store.finalizeMission(missionId, CUSTODY)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('refuses a restored mission whose large photo list contradicts itself, but accepts later photo edits', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      let original: Relocation[] = []
      editRelocations(userDataPath, (relocations) => { original = relocations; return relocations })
      const isKind = (kind: string) => ({ referenceKind }: Relocation) => referenceKind === kind
      const invent = (entry: Relocation) => ({ ...entry, referenceId: 'invented' })
      const damage: readonly unknown[][] = [
        editFirst(original, isKind('marker'), (entry) => ({
          ...entry, previous: { attachment_path: `/elsewhere${String(entry.previous.attachment_path)}` },
        })),
        ...['marker', 'marker_version', 'marker_attachment_ingested'].map((kind) => editFirst(original, isKind(kind), invent)),
        // One reference of each kind missing from the list, which stays above 64 KiB.
        ...['marker', 'marker_version', 'marker_created', 'marker_attachment_ingested'].map((kind) => {
          const missing = original.find(isKind(kind))
          return original.filter((entry) => entry !== missing)
        }),
        // Both relative paths removed from one photo whose record holds version 2 custody.
        editFirst(original, ({ replacement }) => replacement.relative_path !== undefined, ({ previous, replacement, ...entry }) => ({
          ...entry, previous: { attachment_path: previous.attachment_path },
          replacement: { attachment_path: replacement.attachment_path },
        })),
        // Two real records of one kind listed against each other's photos.
        ...['marker', 'marker_version', 'marker_created', 'marker_attachment_ingested'].map((kind) => {
          const [first, second] = original.filter((entry) => isKind(kind)(entry)
            && (kind !== 'marker_attachment_ingested' || entry.replacement.relative_path !== undefined))
          return original.map((entry) => (entry === first ? { ...entry, referenceId: second?.referenceId }
            : entry === second ? { ...entry, referenceId: first?.referenceId } : entry))
        }),
      ]
      for (const damaged of damage) {
        editRelocations(userDataPath, () => damaged)
        await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
        await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).rejects.toThrow()
      }
      // Stored evidence and the list damaged together, so that the two still agree.
      const custodyEntry = original.find(({ replacement }) => replacement.relative_path !== undefined) as Relocation
      const legacyEntry = original.find((entry) => isKind('marker_attachment_ingested')(entry)
        && entry.replacement.relative_path === undefined) as Relocation
      const createdEntry = original.find(isKind('marker_created')) as Relocation
      const versionEntry = original.find(isKind('marker_version')) as Relocation
      const without = (removed: Relocation) => original.filter((entry) => entry !== removed)
      const withoutRelativePaths = original.map((entry) => (entry !== custodyEntry ? entry : {
        ...entry, previous: { attachment_path: entry.previous.attachment_path },
        replacement: { attachment_path: entry.replacement.attachment_path },
      }))
      const removeField = (field: string) => (json: string) => {
        const { [field]: removed, ...rest } = JSON.parse(json) as Row
        expect(removed).toBeDefined()
        return JSON.stringify(rest)
      }
      const combined: readonly (readonly [string, Relocation, (json: string) => string, unknown[]])[] = [
        ['version 2 custody without its relative path', custodyEntry, removeField('relative_path'), withoutRelativePaths],
        ['version 2 custody without its digest', custodyEntry, removeField('sha256'), original],
        ['version 2 custody whose digest differs from the restored photo name', custodyEntry, (json) => {
          const details = JSON.parse(json) as Row
          const digest = String(details.sha256)
          return JSON.stringify({ ...details, sha256: `${digest.startsWith('0') ? '1' : '0'}${digest.slice(1)}` })
        }, original],
        ['version 2 custody whose attachment ID differs from the photo name', custodyEntry,
          (json) => JSON.stringify({ ...JSON.parse(json) as Row, attachment_id: randomUUID() }), original],
        ['version 2 custody without its version', custodyEntry, removeField('custody_version'), withoutRelativePaths],
        ['an ingestion event without its photo', legacyEntry, removeField('attachment_path'), without(legacyEntry)],
        ['a corrupt event', createdEntry, () => '{', without(createdEntry)],
        ['a corrupt marker version', versionEntry, () => '{', without(versionEntry)],
      ]
      for (const [label, { referenceKind, referenceId }, damageRecord, list] of combined) {
        const [table, column] = referenceKind === 'marker_version'
          ? ['mission_object_versions', 'state_json'] : ['mission_events', 'details_json']
        const stored = withDatabase(userDataPath, (database) => String(database
          .prepare(`SELECT ${column} AS json FROM ${table} WHERE id = ?`).get(referenceId).json))
        const write = (json: string) => withDatabase(userDataPath, (database) => database
          .prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(json, referenceId))
        write(damageRecord(stored))
        editRelocations(userDataPath, () => list)
        expect((await store.getMission(missionId)).storage_state, label).toBe('photo_records_conflict')
        await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 }), label)
          .rejects.toThrow()
        await expect(store.readMissionReplay({
          missionId, selectedTime: new Date().toISOString(), trackLimit: 1_000,
        }), label).rejects.toThrow()
        write(stored)
      }
      editRelocations(userDataPath, () => original)
      const markers = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 3').all(missionId)) as Row[]

      // Edits after the restore add records which name restored photos but were never in the list.
      await store.upsertMarker({ ...markers[2], name: 'Renamed after the restore' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      await store.upsertMarker({ ...markers[0], attachment_path: null })
      await store.deleteMarker(String(markers[1]?.id))
      withDatabase(userDataPath, (database) => expect(database.prepare('SELECT retired_at FROM markers WHERE id = ?')
        .get(markers[1]?.id).retired_at).not.toBeNull())
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).resolves.toBeDefined()
      // An edited marker must still have been listed.
      editRelocations(userDataPath, () => original.filter(({ referenceKind, referenceId }) =>
        referenceKind !== 'marker' || referenceId !== markers[2]?.id))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  /** Exchanges the photos of two markers in the named records and in the matching list entries. */
  function exchangePhotos(userDataPath: string, markers: readonly Row[], kinds: readonly string[]): void {
    const [first, second] = markers
    const other = new Map([[first?.attachment_path, second?.attachment_path], [second?.attachment_path, first?.attachment_path]])
    const exchanged: Relocation[] = []
    editRelocations(userDataPath, (relocations) => {
      const previous = new Map(relocations.map((entry) => [entry.replacement.attachment_path, entry.previous.attachment_path]))
      return relocations.map((entry) => {
        const photo = other.get(entry.replacement.attachment_path)
        if (photo === undefined || !kinds.includes(entry.referenceKind)) return entry
        const moved = { ...entry, previous: { attachment_path: previous.get(photo) }, replacement: { attachment_path: photo } }
        exchanged.push(moved)
        return moved
      })
    })
    expect(exchanged).toHaveLength(kinds.length * 2)
    withDatabase(userDataPath, (database) => {
      for (const { referenceKind, referenceId, replacement } of exchanged) {
        database.prepare(referenceKind === 'marker'
          ? 'UPDATE markers SET attachment_path = ? WHERE id = ?'
          : "UPDATE mission_object_versions SET state_json = json_set(state_json, '$.attachment_path', ?) WHERE id = ?")
          .run(replacement.attachment_path, referenceId)
      }
    })
  }

  /** Turns the first saved version of each marker into the baseline recorded for older missions. */
  function makeLegacyBaselines(database: InstanceType<typeof Database>, markers: readonly Row[]): void {
    for (const { id } of markers) {
      expect(database.prepare(`UPDATE mission_object_versions SET operation = 'legacy_baseline',
        completeness = 'legacy_baseline', audit_event_id = NULL
        WHERE object_type = 'marker' AND object_id = ? AND version_sequence = 1`).run(id).changes).toBe(1)
    }
  }

  const VERSIONS_OF = "object_type = 'marker' AND object_id = ?"

  /** Adds the flag of a baseline too large to copy, without removing the photo that the version holds. */
  function markSummarised(database: InstanceType<typeof Database>, markers: readonly Row[]): void {
    for (const { id } of markers) {
      expect(database.prepare(`UPDATE mission_object_versions
        SET state_json = json_set(state_json, '$.legacy_state_omitted', json('true')) WHERE ${VERSIONS_OF}`).run(id).changes).toBe(1)
    }
  }

  it.each<readonly [string, readonly string[], (database: InstanceType<typeof Database>, markers: readonly Row[]) => void]>([
    ['unlike their saved versions', ['marker'], () => undefined],
    ['unlike their audit events', ['marker', 'marker_version'], () => undefined],
    ['and their versions have lost their audit links', ['marker', 'marker_version'], (database, markers) => {
      for (const { id } of markers) {
        database.prepare(`UPDATE mission_object_versions SET audit_event_id = NULL WHERE ${VERSIONS_OF}`).run(id)
      }
    }],
    ['and their versions link to another kind of event', ['marker', 'marker_version'], (database, markers) => {
      const other = database.prepare("SELECT id FROM mission_events WHERE event_type = 'marker_attachment_ingested'").get()
      for (const { id } of markers) {
        database.prepare(`UPDATE mission_object_versions SET audit_event_id = ? WHERE ${VERSIONS_OF}`).run(other.id, id)
      }
    }],
    ['and their legacy baselines are unlike their earlier audit events', ['marker', 'marker_version'], makeLegacyBaselines],
    ['and their legacy baselines still link to the contradicting audit events', ['marker', 'marker_version'], (database, markers) => {
      for (const { id } of markers) {
        expect(database.prepare(`UPDATE mission_object_versions SET operation = 'legacy_baseline',
          completeness = 'legacy_baseline' WHERE ${VERSIONS_OF} AND audit_event_id IS NOT NULL`).run(id).changes).toBe(1)
      }
    }],
    ['only in saved versions marked as summarised', ['marker_version'], markSummarised],
    ['only in legacy baselines marked as summarised', ['marker_version'], (database, markers) => {
      makeLegacyBaselines(database, markers)
      markSummarised(database, markers)
    }],
    ['and they have no saved version', ['marker'], (database, markers) => {
      for (const { id } of markers) database.prepare(`DELETE FROM mission_object_versions WHERE ${VERSIONS_OF}`).run(id)
    }],
  ])('refuses a large restore, and keeps an earlier block, when two markers hold exchanged photos %s', async (_label, kinds, damage) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    let missionId = ''
    try {
      ({ missionId } = await restoreMissionWithManyPhotos(userDataPath, store))
      const markers = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 4').all(missionId)) as Row[]
      // A legitimate edit elsewhere, and one which really exchanges two photos, keep the mission live.
      await store.upsertMarker({ ...markers[2], attachment_path: markers[3]?.attachment_path })
      await store.upsertMarker({ ...markers[3], attachment_path: markers[2]?.attachment_path })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      const exchanged = markers.slice(0, 2)
      exchangePhotos(userDataPath, exchanged, kinds)
      withDatabase(userDataPath, (database) => damage(database, exchanged))
      if (!kinds.includes('marker_version')) {
        // The list names only the versions which are still stored.
        const stored = withDatabase(userDataPath, (database) => new Set(database
          .prepare('SELECT id FROM mission_object_versions').all().map(({ id }: Row) => id)))
        editRelocations(userDataPath, (relocations) => relocations.filter(({ referenceKind, referenceId }) =>
          referenceKind !== 'marker_version' || stored.has(referenceId)))
      }
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).rejects.toThrow()
      await expect(store.readMissionReplay({
        missionId, selectedTime: new Date().toISOString(), trackLimit: 1_000,
      })).rejects.toThrow()
    } finally {
      await closeStore(store)
    }
    storeEarlierVersionBlock(userDataPath)
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  /** Removes one marker, optionally with its saved versions, and the list entries for what was removed. */
  function removeMarker(userDataPath: string, markerId: unknown, withVersions: boolean): void {
    const removed = new Set([markerId])
    withDatabase(userDataPath, (database) => {
      expect(database.prepare('DELETE FROM markers WHERE id = ?').run(markerId).changes).toBe(1)
      if (!withVersions) return
      for (const { id } of database.prepare(`SELECT id FROM mission_object_versions WHERE ${VERSIONS_OF}`).all(markerId)) removed.add(id)
      database.prepare(`DELETE FROM mission_object_versions WHERE ${VERSIONS_OF}`).run(markerId)
    })
    editRelocations(userDataPath, (relocations) => relocations.filter(({ referenceId }) => !removed.has(referenceId)))
  }

  it.each([
    ['its saved versions and audit events remain', false],
    ['only its audit events remain', true],
  ])('refuses a large restore, and keeps an earlier block, when a marker is missing but %s', async (_label, withVersions) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    let missionId = ''
    try {
      ({ missionId } = await restoreMissionWithManyPhotos(userDataPath, store))
      const marker = withDatabase(userDataPath, (database) => database
        .prepare('SELECT id FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 1').get(missionId))
      removeMarker(userDataPath, marker.id, withVersions)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).rejects.toThrow()
    } finally {
      await closeStore(store)
    }
    storeEarlierVersionBlock(userDataPath)
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  it('accepts a large restore holding the audit events of a marker that an early version deleted outright', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      // Before saved versions existed, a deletion removed the marker and kept only its audit events.
      const marker = withDatabase(userDataPath, (database) => database
        .prepare('SELECT id FROM markers WHERE mission_id = ? ORDER BY display_order DESC LIMIT 1').get(missionId))
      removeMarker(userDataPath, marker.id, true)
      let eventId = ''
      withDatabase(userDataPath, (database) => {
        eventId = database.prepare(`SELECT id FROM mission_events WHERE event_type = 'marker_updated'
          AND json_extract(details_json, '$.marker_id') = ? ORDER BY rowid DESC LIMIT 1`).get(marker.id).id
        database.prepare(`UPDATE mission_events SET event_type = 'marker_deleted',
          details_json = json_remove(details_json, '$.attachment_path') WHERE id = ?`).run(eventId)
      })
      editRelocations(userDataPath, (relocations) => relocations.filter(({ referenceId }) => referenceId !== eventId))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('accepts a large restore of an older mission whose markers have legacy baselines, before and after an edit', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const markers = withDatabase(userDataPath, (database) => {
        const all = database.prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order').all(missionId) as Row[]
        makeLegacyBaselines(database, all)
        return all
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      await store.upsertMarker({ ...markers[0], attachment_path: null })
      await store.deleteMarker(String(markers[1]?.id))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('refuses two markers whose photos and saved edits after a large restore are exchanged unlike the audit events', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const [first, second] = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 2').all(missionId)) as Row[]
      await store.upsertMarker({ ...first, name: 'First renamed' })
      await store.upsertMarker({ ...second, name: 'Second renamed' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        for (const [marker, other] of [[first, second], [second, first]]) {
          database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?').run(other?.attachment_path, marker?.id)
          database.prepare(`UPDATE mission_object_versions SET state_json = json_set(state_json, '$.attachment_path', ?)
            WHERE ${VERSIONS_OF} AND version_sequence = 2`).run(other?.attachment_path, marker?.id)
        }
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('refuses two markers returned to their earlier photos when only the audit events still record the exchange', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const [first, second] = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 2').all(missionId)) as Row[]
      await store.upsertMarker({ ...first, attachment_path: second?.attachment_path })
      await store.upsertMarker({ ...second, attachment_path: first?.attachment_path })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        for (const marker of [first, second]) {
          database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?').run(marker?.attachment_path, marker?.id)
          expect(database.prepare(`DELETE FROM mission_object_versions WHERE ${VERSIONS_OF} AND version_sequence = 2`)
            .run(marker?.id).changes).toBe(1)
        }
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  /** Gives two saved versions of one marker each other's place in its history. */
  function swapVersionOrder(database: InstanceType<typeof Database>, markerId: unknown, one: number, other: number): void {
    const move = database.prepare(`UPDATE mission_object_versions SET version_sequence = ? WHERE ${VERSIONS_OF} AND version_sequence = ?`)
    for (const [to, from] of [[-1, one], [one, other], [other, -1]]) expect(move.run(to, markerId, from).changes).toBe(1)
  }

  // Each case edits photo A to the named photos after the restore, then damages the saved versions.
  it.each<readonly [string, readonly string[], string, (database: InstanceType<typeof Database>, marker: Row) => void]>([
    ['its last two edits are saved in the wrong order', ['B', 'C'], 'B',
      (database, { id }) => swapVersionOrder(database, id, 2, 3)],
    ['its restored version is saved after its only edit', ['B'], 'A',
      (database, { id }) => swapVersionOrder(database, id, 1, 2)],
    ['it has a legacy baseline and its last edit has no saved version', ['B', 'A'], 'B', (database, marker) => {
      makeLegacyBaselines(database, [marker])
      expect(database.prepare(`DELETE FROM mission_object_versions WHERE ${VERSIONS_OF} AND version_sequence = 3`)
        .run(marker.id).changes).toBe(1)
    }],
  ])('refuses a large restore, and keeps an earlier block, when a marker shows an earlier photo because %s', async (_label, edits, shown, damage) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    let missionId = ''
    try {
      ({ missionId } = await restoreMissionWithManyPhotos(userDataPath, store))
      const markers = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 3').all(missionId)) as Row[]
      const marker = markers[0] as Row
      const photos = new Map(['A', 'B', 'C'].map((name, index) => [name, markers[index]?.attachment_path]))
      for (const name of edits) await store.upsertMarker({ ...marker, attachment_path: photos.get(name) })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        damage(database, marker)
        database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?').run(photos.get(shown), marker.id)
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).rejects.toThrow()
    } finally {
      await closeStore(store)
    }
    storeEarlierVersionBlock(userDataPath)
    await expectBlockKept(userDataPath, missionId)
  }, 120_000)

  it('refuses a large restore when edits made before archiving are saved in the wrong order', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const [marker, other] = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order DESC LIMIT 2').all(missionId)) as Row[]
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        swapVersionOrder(database, marker?.id, 2, 3)
        database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?').run(other?.attachment_path, marker?.id)
      })
      // The list agrees with the wrong photo, so only the order of the audit events contradicts it.
      editRelocations(userDataPath, (relocations) => {
        const source = relocations.find(({ referenceKind, referenceId }) => referenceKind === 'marker' && referenceId === other?.id)
        return editFirst(relocations, ({ referenceKind, referenceId }) => referenceKind === 'marker' && referenceId === marker?.id,
          (entry) => ({ ...entry, previous: source?.previous, replacement: source?.replacement }))
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('keeps a large restore live when the clock steps back between two photo edits', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const [marker, other] = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 2').all(missionId)) as Row[]
      const start = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: start + 3_600_000 })
      await store.upsertMarker({ ...marker, attachment_path: other?.attachment_path })
      vi.setSystemTime(start)
      await store.upsertMarker({ ...marker, attachment_path: marker?.attachment_path })
      vi.useRealTimers()
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
    } finally {
      vi.useRealTimers()
      await closeStore(store)
    }
  }, 120_000)

  it('refuses a marker edited after a large restore whose current photo is not the one its last edit saved', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const [first, second] = withDatabase(userDataPath, (database) => database
        .prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order LIMIT 2').all(missionId)) as Row[]
      await store.upsertMarker({ ...first, name: 'Renamed after the restore' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?')
        .run(second?.attachment_path, first?.id))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('accepts a large restore holding a marker whose oversized original was only summarised in its history', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      let versionId = ''
      editRelocations(userDataPath, (relocations) => relocations.filter((entry) => {
        if (versionId !== '' || entry.referenceKind !== 'marker_version') return true
        versionId = entry.referenceId
        return false
      }))
      // The form that the legacy baseline stores when a marker is too large to copy.
      withDatabase(userDataPath, (database) => database.prepare(`UPDATE mission_object_versions
        SET operation = 'legacy_baseline', completeness = 'legacy_baseline', audit_event_id = NULL,
          state_json = json_object('id', object_id, 'mission_id', mission_id, 'legacy_state_omitted', json('true'))
        WHERE id = ?`).run(versionId))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('keeps other missions listed when a large unlock holds a malformed operation identifier', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      const { id: otherId } = await store.createMission({ name: 'Other mission' })
      withDatabase(userDataPath, (database) => database.prepare(`UPDATE mission_events SET details_json = json_set(
        details_json, '$.archive_correction_operation_id', json('{"toString":null}')) WHERE event_type = 'mission_unlocked'`).run())
      const missions = await store.listMissions()
      expect(missions.find(({ id }) => id === missionId)).toMatchObject({ storage_state: 'cleanup_in_progress' })
      expect(missions.find(({ id }) => id === otherId)).toMatchObject({ storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it.each([
    ['a correction whose list holds arbitrary text', 'photo_records_conflict', { }],
    ['an ordinary unlock', 'cleanup_in_progress', {
      archive_correction_operation_id: undefined, restored_from_archive_id: undefined, storage_state: undefined,
    }],
  ])('does not treat a mission as live from %s above 64 KiB', async (_label, expected, overrides) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithManyPhotos(userDataPath, store)
      withDatabase(userDataPath, (database) => {
        const { id, details_json: json } = database.prepare(
          "SELECT id, details_json FROM mission_events WHERE event_type = 'mission_unlocked'").get()
        database.prepare('UPDATE mission_events SET details_json = ? WHERE id = ?').run(JSON.stringify({
          ...JSON.parse(json), ...overrides, attachment_reference_relocations: ['x'.repeat(OLD_READER_LIMIT_BYTES)],
        }), id)
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: expected })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  /** Archives, cleans up and restores a mission whose unlock record stays below 64 KiB. */
  async function restoreMissionWithFewPhotos(userDataPath: string, store: MissionStore) {
    const archived = await archiveMissionWithManyPhotos(userDataPath, store, undefined, FEW_PHOTOS)
    const restored = await store.unlockFinalizedMission(archived.request)
    expect(restored).toMatchObject({ status: 'finished', storage_state: 'live' })
    withDatabase(userDataPath, (database) => expect(Number(database.prepare(`SELECT
      length(CAST(details_json AS BLOB)) AS size FROM mission_events WHERE event_type = 'mission_unlocked'`).get().size))
      .toBeLessThan(OLD_READER_LIMIT_BYTES))
    return archived
  }

  /** Removes the custody version from one version 2 photo record. */
  function removeCustodyVersion(database: InstanceType<typeof Database>): void {
    expect(database.prepare(`UPDATE mission_events SET details_json = json_remove(details_json, '$.custody_version')
      WHERE id = (SELECT id FROM mission_events WHERE event_type = 'marker_attachment_ingested'
        AND json_extract(details_json, '$.custody_version') = 2 ORDER BY rowid LIMIT 1)`).run().changes).toBe(1)
  }

  /** Edits the relocation list of a small unlock record in place. */
  function editSmallList(database: InstanceType<typeof Database>, sql: string): void {
    expect(database.prepare(`UPDATE mission_events SET details_json = ${sql}
      WHERE event_type = 'mission_unlocked'`).run().changes).toBe(1)
  }

  const FIRST_MARKER = '(SELECT id FROM markers ORDER BY display_order LIMIT 1)'

  /** Edits the latest saved version of the first marker. */
  function editLatestVersion(database: InstanceType<typeof Database>, state: string): void {
    expect(database.prepare(`UPDATE mission_object_versions SET state_json = ${state} WHERE id = (
      SELECT id FROM mission_object_versions WHERE object_type = 'marker' AND object_id = ${FIRST_MARKER}
      ORDER BY version_sequence DESC LIMIT 1)`).run().changes).toBe(1)
  }

  it.each<readonly [string, (database: InstanceType<typeof Database>) => void]>([
    ['its list names a photo record that does not exist', (database) => editSmallList(database,
      "json_set(details_json, '$.attachment_reference_relocations[0].referenceId', 'invented')")],
    ['its list is not a list', (database) => editSmallList(database,
      "json_set(details_json, '$.attachment_reference_relocations', 'damaged')")],
    ['its list holds an empty entry', (database) => editSmallList(database,
      "json_set(details_json, '$.attachment_reference_relocations[0]', json('null'))")],
    ['its list is missing', (database) => editSmallList(database,
      "json_remove(details_json, '$.attachment_reference_relocations')")],
    ['two markers hold each other\'s photos', (database) => {
      const [first, second] = database.prepare('SELECT id, attachment_path FROM markers ORDER BY display_order LIMIT 2').all()
      const update = database.prepare('UPDATE markers SET attachment_path = ? WHERE id = ?')
      update.run(second.attachment_path, first.id)
      update.run(first.attachment_path, second.id)
    }],
    ['a marker has moved', (database) => {
      database.prepare(`UPDATE markers SET lat = lat + 0.01 WHERE id = ${FIRST_MARKER}`).run()
    }],
    ['only the ITM easting of a marker has changed', (database) => {
      database.prepare(`UPDATE markers SET irish_grid_e = irish_grid_e + 1000 WHERE id = ${FIRST_MARKER}`).run()
    }],
    ['only the ITM northing of a marker has changed', (database) => {
      database.prepare(`UPDATE markers SET irish_grid_n = irish_grid_n + 1000 WHERE id = ${FIRST_MARKER}`).run()
    }],
    ...['lat', 'lon', 'irish_grid_e', 'irish_grid_n'].map((field) => [
      `a marker has moved and its saved version has lost its ${field}`, (database: InstanceType<typeof Database>) => {
        editLatestVersion(database, `json_remove(state_json, '$.${field}')`)
        database.prepare(`UPDATE markers SET ${field} = ${field} + 1 WHERE id = ${FIRST_MARKER}`).run()
      }] as const),
    ['the saved version of a marker has lost its removed state', (database) => {
      editLatestVersion(database, "json_remove(state_json, '$.retired_at')")
    }],
    ['a marker is marked as removed', (database) => {
      database.prepare(`UPDATE markers SET retired_at = '2026-12-31T00:00:00.000Z' WHERE id = ${FIRST_MARKER}`).run()
    }],
    ['a photo record has lost its custody version', removeCustodyVersion],
  ])('does not open a small restore as normal when %s, and says what is wrong [DON-470]', async (_label, damage) => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      withDatabase(userDataPath, damage)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
      const refusal = withDatabase(userDataPath, (database) => {
        try { assertMissionLiveReviewAvailable(database, missionId) } catch (error) { return error as Error }
        return null
      })
      expect(refusal).toMatchObject({ code: 'MISSION_REVIEW_PHOTO_RECORDS_CONFLICT' })
      expect(refusal?.message).toMatch(/photo or marker records do not match.*nothing was changed.*contact support/iu)
      expect(refusal?.message).not.toMatch(/cleanup/iu)
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).rejects.toThrow()
      await expect(store.finalizeMission(missionId, CUSTODY)).rejects.toMatchObject({ code: 'ARCHIVE_PHOTO_RECORDS_CONFLICT' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('still opens a small restore of an older mission whose records legitimately lack later fields [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      // Odd photos already hold only a path, as records did before version 2 custody.
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      const markers = withDatabase(userDataPath, (database) => {
        const all = database.prepare('SELECT * FROM markers WHERE mission_id = ? ORDER BY display_order').all(missionId) as Row[]
        makeLegacyBaselines(database, all)
        // The oldest baselines were saved before these fields existed.
        database.prepare(`UPDATE mission_object_versions
          SET state_json = json_remove(state_json, '$.retired_at', '$.lat', '$.lon', '$.irish_grid_e', '$.irish_grid_n') WHERE object_id = ?`).run(all[2]?.id)
        return all
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      await store.upsertMarker({ ...markers[0], lat: 52.5, attachment_path: null })
      await store.deleteMarker(String(markers[1]?.id))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      await expect(store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 500 })).resolves.toBeDefined()
      await store.finalizeMission(missionId, CUSTODY)
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'live' })
      // Damage found after the mission is archived again gives the same reason, not cleanup.
      withDatabase(userDataPath, (database) => database.prepare('UPDATE markers SET lat = 10 WHERE id = ?').run(markers[3]?.id))
      await expect(store.getMission(missionId)).resolves
        .toMatchObject({ status: 'finalized', storage_state: 'photo_records_conflict' })
      await expect(store.unlockFinalizedMission({ mission_id: missionId, admin_name: 'Duty Admin', reason: 'Correct one marker.' }))
        .rejects.toMatchObject({ code: 'ARCHIVE_PHOTO_RECORDS_CONFLICT' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('opens a restored mission that never had photos, with or without an empty photo list [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const mission = await store.createMission({ name: 'No photos' })
      await store.upsertMarker({
        mission_id: mission.id, id: randomUUID(), type: 'clue', name: 'No photo', lat: 52.1, lon: -9.1,
        irish_grid_e: 480_000, irish_grid_n: 580_000, display_order: 0,
      })
      const { request } = await archivePreparedMission(userDataPath, store, mission, [])
      await expect(store.unlockFinalizedMission(request)).resolves.toMatchObject({ status: 'finished', storage_state: 'live' })
      withDatabase(userDataPath, (database) => editSmallList(database,
        "json_remove(details_json, '$.attachment_reference_relocations')"))
      await expect(store.getMission(mission.id)).resolves.toMatchObject({ storage_state: 'live' })
      // Only a list of photos can make this record large, so one padded past the limit is damaged.
      for (const list of [undefined, []]) {
        withDatabase(userDataPath, (database) => {
          const { id, details_json: json } = database.prepare(
            "SELECT id, details_json FROM mission_events WHERE event_type = 'mission_unlocked'").get()
          database.prepare('UPDATE mission_events SET details_json = ? WHERE id = ?').run(JSON.stringify({
            ...JSON.parse(json), attachment_reference_relocations: list,
          }) + ' '.repeat(OLD_READER_LIMIT_BYTES), id)
        })
        await expect(store.getMission(mission.id)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
      }
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('does not show a removed marker again when its saved removal has lost its time [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      await store.deleteMarker(withDatabase(userDataPath, (database) => String(database.prepare(FIRST_MARKER.slice(1, -1)).get().id)))
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      withDatabase(userDataPath, (database) => {
        editLatestVersion(database, "json_set(state_json, '$.retired_at', NULL)")
        database.prepare(`UPDATE markers SET retired_at = NULL WHERE id = ${FIRST_MARKER}`).run()
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'photo_records_conflict' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('keeps a small restore open when the app refuses to edit a marker that history only summarised [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      const marker = withDatabase(userDataPath, (database) => {
        const row = database.prepare(`SELECT * FROM markers WHERE id = ${FIRST_MARKER}`).get() as Row
        const version = database.prepare(`SELECT id, audit_event_id FROM mission_object_versions
          WHERE object_type = 'marker' AND object_id = ?`).get(row.id)
        // The form that the legacy baseline stores when a marker is too large to copy.
        database.prepare(`UPDATE mission_object_versions
          SET operation = 'legacy_baseline', completeness = 'legacy_baseline', audit_event_id = NULL,
            state_json = json_object('id', object_id, 'mission_id', mission_id, 'legacy_state_omitted', json('true'))
          WHERE id = ?`).run(version.id)
        const index = JSON.parse(database.prepare(`SELECT details_json FROM mission_events
          WHERE event_type = 'mission_unlocked'`).get().details_json).attachment_reference_relocations
          .findIndex(({ referenceId }: Relocation) => referenceId === version.id)
        expect(index).toBeGreaterThanOrEqual(0)
        editSmallList(database, `json_remove(details_json, '$.attachment_reference_relocations[${index}]')`)
        return row
      })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
      await expect(store.upsertMarker({ ...marker, name: 'Renamed' })).rejects.toThrow('cannot be changed or retired')
      await expect(store.deleteMarker(String(marker.id))).rejects.toThrow('cannot be changed or retired')
      await expect(store.getMission(missionId)).resolves.toMatchObject({ storage_state: 'live' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('does not compare the photo records on a write, and compares them once for the Review reads after it [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const prepared = vi.spyOn(Database.prototype as { prepare: (sql: string) => unknown }, 'prepare')
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      const marker = withDatabase(userDataPath, (database) =>
        database.prepare(`SELECT * FROM markers WHERE id = ${FIRST_MARKER}`).get() as Row)
      const comparisons = () => prepared.mock.calls
        .filter(([sql]) => sql.includes('attachment_path AS photo')).length
      expect(comparisons()).toBeGreaterThan(0)
      prepared.mockClear()
      for (let index = 0; index < 10; index += 1) await store.upsertMarker({ ...marker, name: `Renamed ${index}` })
      expect(comparisons()).toBe(0)
      await store.listMarkers(missionId)
      await store.listDrawings(missionId)
      await store.listLayerCatalogMetadata(missionId)
      expect(comparisons()).toBe(1)
    } finally {
      prepared.mockRestore()
      await closeStore(store)
    }
  }, 120_000)

  it('refuses a small restore before commit when the photo records contradict each other, changing nothing [DON-468]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId, attachments, request } = await archiveMissionWithManyPhotos(userDataPath, store, undefined, FEW_PHOTOS)
      withDatabase(userDataPath, removeCustodyVersion)
      await expect(store.unlockFinalizedMission(request)).rejects.toMatchObject({ code: 'ARCHIVE_PHOTO_RECORDS_CONFLICT' })
      await expect(store.getMission(missionId)).resolves.toMatchObject({ status: 'finalized', storage_state: 'archived' })
      expect(readdirSync(attachments).filter((name) => name.includes('correction-'))).toEqual([])
      withDatabase(userDataPath, (database) => {
        expect(database.prepare("SELECT key FROM metadata WHERE key LIKE 'archive_correction%'").all()).toEqual([])
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('refuses Archive & Lock when a photo record has lost its custody version [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { mission } = await createMissionWithManyPhotos(userDataPath, store, FEW_PHOTOS)
      withDatabase(userDataPath, removeCustodyVersion)
      await store.finishMission(mission.id)
      await expect(store.finalizeMission(mission.id, CUSTODY)).rejects.toMatchObject({ code: 'ARCHIVE_ATTACHMENT_INVALID' })
      await expect(store.getMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('compares the photo records once while nothing is written, and again after any change [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      withDatabase(userDataPath, (database) => {
        const prepare = database.prepare.bind(database)
        let comparisons = 0
        database.prepare = (sql: string) => {
          if (sql.includes('FROM markers WHERE mission_id')) comparisons += 1
          return prepare(sql)
        }
        const read = () => readMissionLiveReviewStorageState(database, missionId)
        for (let index = 0; index < 20; index += 1) expect(read()).toBe('live')
        database.transaction(() => { for (let index = 0; index < 20; index += 1) expect(read()).toBe('live') })()
        expect(comparisons).toBe(1)
        // A result read inside a transaction that is undone must not outlive it.
        expect(() => database.transaction(() => {
          prepare(`UPDATE markers SET lat = lat + 0.01 WHERE id = ${FIRST_MARKER}`).run()
          expect(read()).toBe('photo_records_conflict')
          throw new Error('undo')
        })()).toThrow('undo')
        expect(read()).toBe('live')
        // Another connection's change is noticed too.
        withDatabase(userDataPath, (other) => other.prepare(
          `UPDATE markers SET lat = lat + 0.01 WHERE id = ${FIRST_MARKER}`).run())
        expect(read()).toBe('photo_records_conflict')
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)
  it('does not keep a result for a restore record that another connection changed while it was being checked [DON-470]', async () => {
    const userDataPath = createUserDataPath()
    const store = openStore(userDataPath)
    const { prototype } = Database as { prototype: { prepare: (sql: string) => { get: (...values: unknown[]) => Row } } }
    const { prepare } = prototype
    try {
      const { missionId } = await restoreMissionWithFewPhotos(userDataPath, store)
      let changed = false
      // Changes the photo list just after the store has read the unlock record that holds it.
      vi.spyOn(prototype, 'prepare').mockImplementation(function (this: unknown, sql: string) {
        const statement = prepare.call(this, sql)
        if (changed || !sql.includes('FROM mission_events WHERE id = ?')) return statement
        return {
          get: (...values: unknown[]) => {
            const row = statement.get(...values)
            if (!changed && row?.event_type === 'mission_unlocked') {
              changed = true
              withDatabase(userDataPath, (other) => editSmallList(other,
                "json_set(details_json, '$.attachment_reference_relocations[0].referenceId', 'invented')"))
            }
            return row
          },
        }
      })
      await store.listMissions()
      expect(changed).toBe(true)
      for (let index = 0; index < 3; index += 1) {
        const missions = await store.listMissions()
        expect(missions.find(({ id }) => id === missionId)).toMatchObject({ storage_state: 'photo_records_conflict' })
        await expect(store.listMarkers(missionId)).rejects.toMatchObject({ code: 'MISSION_REVIEW_PHOTO_RECORDS_CONFLICT' })
      }
    } finally {
      vi.restoreAllMocks()
      await closeStore(store)
    }
  }, 120_000)
})
