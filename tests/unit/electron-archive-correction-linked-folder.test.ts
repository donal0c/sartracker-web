import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (input: Readonly<Record<string, unknown>>) => MissionStore
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))

const { correctionPhotoRecordsMatch } = require('../../electron/archive-correction-unlock-event.cjs') as {
  readonly correctionPhotoRecordsMatch: (
    database: InstanceType<typeof Database>, missionId: string, unlockEventRowid: number,
    unlock: { readonly details: unknown; readonly oversized: boolean },
  ) => boolean
}

type Row = Readonly<Record<string, unknown>>
interface MissionStore {
  readonly createMission: (input: Row) => Promise<{ readonly id: string }>
  readonly upsertMarker: (input: Row) => Promise<Row>
  readonly runMarkerAttachmentIngest: (missionId: string, write: () => Promise<unknown>) => Promise<string>
  readonly finishMission: (missionId: string) => Promise<Row>
  readonly finalizeMission: (missionId: string, custody: Row) => Promise<Row>
  readonly syncBackup: (trigger?: string) => Promise<unknown>
  readonly startMissionCleanup: (input: Row, context: Row) => Promise<Row>
  readonly unlockFinalizedMission: (input: Row) => Promise<Row>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const CUSTODY = {
  passphrase: 'Linked Folder Restore 2026!',
  recoveryCode: 'AB234-CD567-EF789-GH234-JK567-MN789-PR234-ST567',
}
const temporaryDirectories = new Set<string>()

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
  temporaryDirectories.clear()
})

/** Creates application data below a linked folder, so its configured and resolved paths differ. */
function createLinkedProfile() {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), 'sartracker-linked-'))
  temporaryDirectories.add(directory)
  const real = path.join(directory, 'real-home', 'app-data')
  mkdirSync(real, { recursive: true })
  symlinkSync(path.dirname(real), path.join(directory, 'linked-home'), 'dir')
  return { real, linked: path.join(directory, 'linked-home', 'app-data') }
}

/** Opens the real store with the real correction worker behind a Node IPC adapter. */
function openStore(userDataPath: string): MissionStore {
  return createElectronMissionStore({
    userDataPath,
    readAdminRoster: async () => ['Duty Admin'],
    createArchiveCorrectionUtilityProcess: (input: { readonly modulePath: string; readonly cwd: string }) => {
      const child = fork(
        path.join(process.cwd(), 'tests/fixtures/electron-utility-process-child.cjs'), [input.modulePath],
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

/** Runs one direct inspection or fixture edit against the live database. */
function withDatabase<T>(userDataPath: string, execute: (database: InstanceType<typeof Database>) => T): T {
  const database = new Database(path.join(userDataPath, 'mission-store.sqlite'))
  try { return execute(database) } finally { database.close() }
}

/** Saves one photo the way the app does, and places it on a new marker. */
async function addPhoto(store: MissionStore, userDataPath: string, missionId: string, index: number) {
  const attachments = path.join(userDataPath, 'missions', missionId, 'attachments')
  mkdirSync(attachments, { recursive: true })
  const attachmentId = randomUUID()
  const name = `${attachmentId}-photo-${index}.jpg`
  const bytes = Buffer.from(`photo bytes ${index}`)
  const attachmentPath = path.join(attachments, name)
  await store.runMarkerAttachmentIngest(missionId, async () => {
    writeFileSync(attachmentPath, bytes, { mode: 0o600 })
    return {
      attachmentPath,
      custody: {
        custody_version: 2, attachment_id: attachmentId, size_bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        relative_path: `missions/${missionId}/attachments/${name}`, display_name: `photo-${index}.jpg`,
      },
    }
  })
  await store.upsertMarker({
    mission_id: missionId, id: randomUUID(), type: 'clue', name: `Photo ${index}`,
    lat: 52.1 + index / 1_000, lon: -9.1, irish_grid_e: 480_000 + index, irish_grid_n: 580_000,
    display_order: index, attachment_path: attachmentPath,
  })
}

/** Lists each marker photo with its bytes, in display order. */
function readPhotos(userDataPath: string, missionId: string) {
  return withDatabase(userDataPath, (database) => database.prepare(
    'SELECT attachment_path FROM markers WHERE mission_id = ? ORDER BY display_order').all(missionId))
    .map(({ attachment_path: value }: { attachment_path: string }) => ({
      folder: path.dirname(value), path: value, bytes: readFileSync(value, 'utf8'),
    }))
}

/** Archives, cleans up and restores one finished mission through its linked folder. */
async function archiveAndRestore(store: MissionStore, userDataPath: string, missionId: string) {
  const photos = readPhotos(userDataPath, missionId)
  const mappings = withDatabase(userDataPath, (database) => photos.map((photo: { path: string; bytes: string }) => ({
    entryName: `attachments/${path.basename(photo.path)}`,
    sourceRelativePath: path.basename(photo.path),
    sha256: createHash('sha256').update(photo.bytes).digest('hex'),
    sizeBytes: Buffer.byteLength(photo.bytes),
    references: [
      ...database.prepare(`SELECT id AS referenceId, 'marker' AS referenceKind FROM markers
        WHERE mission_id = ? AND attachment_path = ?`).all(missionId, photo.path),
      ...database.prepare(`SELECT id AS referenceId, 'marker_version' AS referenceKind FROM mission_object_versions
        WHERE mission_id = ? AND object_type = 'marker' AND json_extract(state_json, '$.attachment_path') = ?`)
        .all(missionId, photo.path),
      ...database.prepare(`SELECT id AS referenceId, event_type AS referenceKind FROM mission_events
        WHERE mission_id = ? AND event_type IN ('marker_attachment_ingested', 'marker_created', 'marker_updated')
          AND json_extract(details_json, '$.attachment_path') = ?`).all(missionId, photo.path),
    ],
  })))
  const archiveId = ((await store.finalizeMission(missionId, CUSTODY)).archive as { readonly id: string }).id
  await store.syncBackup('linked-folder-fixture')
  const stage = path.join(userDataPath, 'stage', archiveId, 'attachments')
  mkdirSync(stage, { recursive: true })
  const snapshotPath = path.join(userDataPath, `snapshot-${archiveId}.sqlite`)
  copyFileSync(path.join(userDataPath, 'mission-store.backup.sqlite'), snapshotPath)
  await store.startMissionCleanup(
    { missionId, archiveId, slotType: 'passphrase', secret: CUSTODY.passphrase },
    { operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined },
  )
  for (const photo of photos) {
    rmSync(photo.path, { force: true })
    writeFileSync(path.join(stage, path.basename(photo.path)), photo.bytes, { mode: 0o600 })
  }
  const identity = statSync(snapshotPath)
  return store.unlockFinalizedMission({
    mission_id: missionId, archive_id: archiveId, snapshot_path: snapshotPath,
    snapshot_database_sha256: createHash('sha256').update(readFileSync(snapshotPath)).digest('hex'),
    snapshot_database_identity: { dev: identity.dev, ino: identity.ino, sizeBytes: identity.size },
    attachment_directory: stage, attachment_mappings: mappings,
    admin_name: 'Duty Admin', reason: 'Correct a mission on a linked folder.',
  })
}

/** Rewrites every saved photo path to the resolved folder, as earlier versions restored them. */
function storeResolvedPhotoPaths(userDataPath: string, linked: string, real: string): void {
  withDatabase(userDataPath, (database) => database.transaction(() => {
    database.prepare('UPDATE markers SET attachment_path = replace(attachment_path, ?, ?)').run(linked, real)
    database.prepare('UPDATE mission_object_versions SET state_json = replace(state_json, ?, ?)').run(linked, real)
    database.prepare('UPDATE mission_events SET details_json = replace(details_json, ?, ?)').run(linked, real)
  })())
}

/** Checks the newest restore record after moving some of its previous photo paths to another folder. */
function checkMovedPreviousPaths(userDataPath: string, missionId: string, isMoved: (name: string) => boolean): boolean {
  return withDatabase(userDataPath, (database) => {
    const row = database.prepare(`SELECT rowid AS position, details_json FROM mission_events
      WHERE mission_id = ? AND event_type = 'mission_unlocked' ORDER BY rowid DESC LIMIT 1`).get(missionId)
    const details = JSON.parse(row.details_json)
    for (const { previous } of details.attachment_reference_relocations) {
      const name = path.basename(previous.attachment_path)
      if (isMoved(name)) previous.attachment_path = path.join('/unrelated/missions', missionId, 'attachments', name)
    }
    return correctionPhotoRecordsMatch(database, missionId, row.position, { details, oversized: false })
  })
}

describe('archiving a restored mission again behind a linked folder [DON-477]', () => {
  it('saves restored photos under the folder the app uses and archives the mission again', async () => {
    const { linked } = createLinkedProfile()
    const store = openStore(linked)
    try {
      const { id } = await store.createMission({ name: 'Linked folder' })
      await addPhoto(store, linked, id, 0)
      await addPhoto(store, linked, id, 1)
      await store.finishMission(id)
      await expect(archiveAndRestore(store, linked, id)).resolves.toMatchObject({ status: 'finished' })
      const folder = path.join(linked, 'missions', id, 'attachments')
      expect(readPhotos(linked, id)).toMatchObject([
        { folder, bytes: 'photo bytes 0' }, { folder, bytes: 'photo bytes 1' },
      ])
      await expect(store.finalizeMission(id, CUSTODY)).resolves.toMatchObject({
        mission: { status: 'finalized' }, archive: { status: 'verified' },
      })
    } finally {
      await closeStore(store)
    }
  }, 120_000)

  it('archives and restores again a mission restored by an earlier version, with a photo added since', async () => {
    const { linked, real } = createLinkedProfile()
    let store = openStore(linked)
    try {
      const { id } = await store.createMission({ name: 'Restored earlier' })
      await addPhoto(store, linked, id, 0)
      await store.finishMission(id)
      await archiveAndRestore(store, linked, id)
      await closeStore(store)
      storeResolvedPhotoPaths(linked, linked, real)
      store = openStore(linked)
      await addPhoto(store, linked, id, 1)
      expect(new Set(readPhotos(linked, id).map(({ folder }: { folder: string }) => folder)).size).toBe(2)
      await expect(archiveAndRestore(store, linked, id)).resolves.toMatchObject({ status: 'finished' })
      expect(readPhotos(linked, id).map(({ bytes }: { bytes: string }) => bytes))
        .toEqual(['photo bytes 0', 'photo bytes 1'])
      // Two previous folders are accepted only as this mission's own history recorded them.
      expect(checkMovedPreviousPaths(linked, id, () => false)).toBe(true)
      expect(checkMovedPreviousPaths(linked, id, (name) => name.startsWith('correction-'))).toBe(false)
      expect(checkMovedPreviousPaths(linked, id, (name) => !name.startsWith('correction-'))).toBe(false)
      await expect(store.finalizeMission(id, CUSTODY)).resolves.toMatchObject({ archive: { status: 'verified' } })
    } finally {
      await closeStore(store)
    }
  }, 120_000)
})
