import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import { asTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { restoreMissionArchiveForReview } = require('../../electron/archive-restore.cjs')
const { runMissionReplayInWorker } = require('../../electron/mission-replay-runner.cjs')
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any

const START = Date.parse('2026-12-01T08:00:00.000Z')
const CUSTODY = { passphrase: 'Breadcrumb Round Trip 2026!', recoveryCode: 'AB234-CD567-EF789-GH234-JK567-MN789-PR234-ST567' }
/** What opening an archive for review needs from its ticket. */
const REVIEW_FIELDS = ['archiveId', 'archiveKind', 'archiveRelativePath', 'missionId', 'requestEventRowid', 'requestEventId', 'creationOperationId',
  'protectedFinalizationEpoch', 'createdAt', 'containerVersion', 'schemaVersion', 'inventoryVersion', 'ciphertextSha256', 'headerSha256', 'sizeBytes',
  'frameCount', 'manifestSha256', 'entryCount', 'tableCount', 'previousArchiveSha256']
const directories: string[] = []
const stores: Any[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const store of stores.splice(0)) {
    await store.prepareClose().catch(() => undefined)
    store.close()
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Opens the real store with the real correction worker behind a Node IPC adapter. */
function openStore(userDataPath: string): Any {
  const store = createElectronMissionStore({
    userDataPath,
    breadcrumbRemovalWorkerPath: path.join(process.cwd(), 'tests/fixtures/held-breadcrumb-removal-worker.cjs'),
    readAdminRoster: async () => ['Duty Admin'],
    createArchiveCorrectionUtilityProcess: (input: { readonly modulePath: string; readonly cwd: string }) => {
      const child = fork(path.join(process.cwd(), 'tests/fixtures/electron-utility-process-child.cjs'), [input.modulePath],
        { cwd: input.cwd, serialization: 'advanced', silent: true }) as Any
      child.postMessage = (message: unknown) => { child.send(message) }
      return child
    },
  })
  stores.push(store)
  return store
}

/** Reads rows from a closed or idle database file. */
function read(file: string, sql: string, ...values: unknown[]) {
  const database = new Database(file, { readonly: true })
  try { return database.prepare(sql).all(...values) } finally { database.close() }
}

it('carries a removal through finish, archive, cleanup and an authorised correction, which can put it back', async () => {
  const userDataPath = mkdtempSync(path.join(realpathSync(tmpdir()), 'sar-crumb-archive-'))
  directories.push(userDataPath)
  const live = path.join(userDataPath, 'mission-store.sqlite')
  const store = openStore(userDataPath)
  const { id: missionId } = await store.createMission({ name: 'Crumb archive', start_time: new Date(START).toISOString() })
  await store.upsertDevice({ mission_id: missionId, device_id: 'a', name: 'Person a', color: '#123456', status: 'online' })
  await store.addPositionsBulk({ mission_id: missionId, positions: [-9.70, -9.699, -9.60, -9.698].map((lon, minute) => ({
    source_position_id: `a-${minute}`, device_id: 'a', lat: 52, lon, timestamp_source: 'fix',
    timestamp: new Date(START + minute * 60_000).toISOString(),
  })) })
  const click = { missionId, mode: 'points', points: [{ lon: -9.6, lat: 52, radiusMetres: 20 }] }
  const preview = await store.previewBreadcrumbRemoval(click)
  const { removalId } = await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'Drive to the site' })
  const positions = read(live, 'SELECT * FROM positions ORDER BY id')
  const audit = () => read(live, "SELECT * FROM mission_events WHERE event_type LIKE 'breadcrumbs_%' ORDER BY rowid")
  const removal = audit()
  expect(removal).toHaveLength(2)

  // Finished: no change is possible without the existing correction route.
  await store.finishMission(missionId)
  await expect(store.restoreBreadcrumbRemoval({ missionId, removalId })).rejects.toThrow(/finished/u)
  const archiveId = (await store.finalizeMission(missionId, CUSTODY)).archive.id as string
  await expect(store.restoreBreadcrumbRemoval({ missionId, removalId })).rejects.toThrow()
  await expect(store.previewBreadcrumbRemoval(click)).rejects.toThrow()
  await store.syncBackup('breadcrumb-fixture')
  const snapshotPath = path.join(userDataPath, 'snapshot.sqlite')
  copyFileSync(path.join(userDataPath, 'mission-store.backup.sqlite'), snapshotPath)
  // The backup holds the removal and every position it hides.
  expect(read(snapshotPath, 'SELECT * FROM positions ORDER BY id')).toEqual(positions)
  expect(read(snapshotPath, "SELECT * FROM mission_events WHERE event_type LIKE 'breadcrumbs_%' ORDER BY rowid")).toEqual(removal)

  // Cleanup reopens and checks the sealed archive before it clears anything.
  // A removal read that has already started must finish first.
  const hold = path.join(userDataPath, 'hold-removal-reader')
  writeFileSync(hold, '')
  const reading = store.readBreadcrumbRemovals(missionId).then(() => 'read', (error: Error) => error.message)
  const cleanup = store.startMissionCleanup({ missionId, archiveId, slotType: 'passphrase', secret: CUSTODY.passphrase },
    { operationId: randomUUID(), reviewActivity: false, onProgress: () => undefined })
  const first = await Promise.race([cleanup.then(() => 'cleaned'), new Promise(resolve => setTimeout(() => resolve('waiting'), 8_000))])
  expect(first).toBe('waiting')
  expect(read(live, 'SELECT * FROM positions')).toHaveLength(4)
  rmSync(hold)
  expect(await reading).toMatch(/cleanup is starting/u)
  await cleanup
  expect(read(live, 'SELECT * FROM positions')).toEqual([])
  expect(audit()).toEqual(removal)

  const stage = path.join(userDataPath, 'stage', 'attachments')
  mkdirSync(stage, { recursive: true })
  const identity = statSync(snapshotPath)
  await asTwoAdmins(() => store.unlockFinalizedMission({
    mission_id: missionId, archive_id: archiveId, snapshot_path: snapshotPath,
    snapshot_database_sha256: createHash('sha256').update(readFileSync(snapshotPath)).digest('hex'),
    snapshot_database_identity: { dev: identity.dev, ino: identity.ino, sizeBytes: identity.size },
    attachment_directory: stage, attachment_mappings: [], reason: 'Put a breadcrumb back.',
  }))
  expect(read(live, 'SELECT * FROM positions ORDER BY id')).toEqual(positions)
  expect(await store.readBreadcrumbRemovals(missionId)).toMatchObject({
    hiddenCount: 1, unreadableCount: 0, removals: [{ id: removalId, readable: true, reason: 'Drive to the site' }],
  })

  // Approving the restore approved nothing else: each change needs both admins again.
  await expect(store.restoreBreadcrumbRemoval({ missionId, removalId })).rejects.toThrow(/until two admins approve/u)
  expect(audit()).toEqual(removal)
  await asTwoAdmins(() => store.restoreBreadcrumbRemoval({ missionId, removalId }))
  const again = await store.previewBreadcrumbRemoval(click)
  await expect(store.confirmBreadcrumbRemoval({ missionId, token: again.token, reason: 'Second look' })).rejects.toThrow(/until two admins approve/u)
  await asTwoAdmins(() => store.confirmBreadcrumbRemoval({ missionId, token: again.token, reason: 'Second look' }))
  expect((await store.readBreadcrumbRemovals(missionId)).hiddenCount).toBe(1)
  expect(audit().map((row: { event_type: string }) => row.event_type)).toEqual([
    'breadcrumbs_removed', 'breadcrumbs_removed_part', 'breadcrumbs_restored', 'breadcrumbs_removed', 'breadcrumbs_removed_part',
  ])
  expect(read(live, 'SELECT * FROM positions ORDER BY id')).toEqual(positions)
}, 120_000)

it('seals a store upgraded from an earlier release, and its archive still shows what was removed and that the clock went back', async () => {
  const userDataPath = mkdtempSync(path.join(realpathSync(tmpdir()), 'sar-crumb-upgraded-'))
  directories.push(userDataPath)
  const live = path.join(userDataPath, 'mission-store.sqlite')
  let store = openStore(userDataPath)
  const { id: missionId } = await store.createMission({ name: 'Upgraded', start_time: new Date(START).toISOString() })
  await store.upsertDevice({ mission_id: missionId, device_id: 'a', name: 'Person a', color: '#123456', status: 'online' })
  await store.addPositionsBulk({ mission_id: missionId, positions: [-9.70, -9.60].map((lon, minute) => ({
    source_position_id: `a-${minute}`, device_id: 'a', lat: 52, lon, timestamp_source: 'fix',
    timestamp: new Date(START + minute * 60_000).toISOString(),
  })) })
  await store.prepareClose()
  store.close()
  const earlier = new Database(live)
  // The last release, whose upgraded stores never received this index.
  earlier.exec("DROP INDEX idx_mission_events_replay; UPDATE metadata SET value = '15' WHERE key = 'schema_version'")
  earlier.close()
  store = openStore(userDataPath)
  await store.resumeMission(missionId).catch(() => undefined)
  const preview = await store.previewBreadcrumbRemoval({ missionId, mode: 'points', points: [{ lon: -9.6, lat: 52, radiusMetres: 20 }] })
  const { removalId } = await store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: 'Drive to the site' })
  const [{ timestamp: removedAt }] = read(live, "SELECT timestamp FROM mission_events WHERE event_type = 'breadcrumbs_removed'")
  // The laptop clock goes back an hour, and the breadcrumbs are put back before it is corrected.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(removedAt) - 3_600_000 })
  await store.restoreBreadcrumbRemoval({ missionId, removalId })
  vi.useRealTimers()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(read(live, "SELECT name FROM sqlite_master WHERE name = 'idx_mission_events_replay'")).toEqual([])
  await store.finishMission(missionId)
  const { archive } = await store.finalizeMission(missionId, CUSTODY)
  const ticket = store.issueMissionArchiveReviewTicket(archive.id)
  const { sessionDirectory } = await restoreMissionArchiveForReview({
    request: { ...Object.fromEntries(REVIEW_FIELDS.map(field => [field, ticket[field]])), operationId: randomUUID(), sessionId: randomUUID(), slotType: 'passphrase',
      archiveDirectory: path.join(userDataPath, 'archives'), reviewRoot: path.join(userDataPath, 'archive-review') },
    secretBytes: Buffer.from(CUSTODY.passphrase, 'utf8'), cancellationFlag: new Int32Array(new SharedArrayBuffer(4)),
  })
  const databasePath = path.join(sessionDirectory, 'mission-store.sqlite')
  const replay = async (selectedTime: string) => {
    const shown = await runMissionReplayInWorker({ databasePath, archiveReview: true, archiveSessionDirectory: sessionDirectory, kind: 'state',
      query: { missionId, selectedTime, trackLimit: 10, objectLimit: 10 } })
    return [shown.tracks.map((row: Any) => [row.lon, row.map_removal ?? 'shown']).sort(),
      shown.limitations.filter((row: Any) => row.code.startsWith('breadcrumb_removal')).map((row: Any) => [row.code, row.count])]
  }
  const warning = [['breadcrumb_removal_clock_put_back', 1]]
  // Asked twice, because the second worker is given what the first one learned.
  for (let seek = 0; seek < 2; seek += 1) {
    expect(await replay(removedAt)).toEqual([[[-9.6, 'removed'], [-9.7, 'shown']], warning])
    expect(await replay(new Date().toISOString())).toEqual([[[-9.6, 'shown'], [-9.7, 'shown']], warning])
  }
}, 60_000)
