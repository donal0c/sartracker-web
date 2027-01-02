import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { canonicalJson } = require('../../electron/archive-container.cjs')
const { startArchiveCustodyOperation } = require('../../electron/archive-custody-operation-runner.cjs')
const { readArchiveCleanupMembershipGeneration } = require('../../electron/archive-cleanup-membership.cjs')
const {
  ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY,
  createArchiveCustodyJournal,
} = require('../../electron/archive-custody-journal.cjs') as {
  readonly ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY: string
  readonly createArchiveCustodyJournal: (input: {
    readonly db: InstanceType<typeof Database>
    readonly archiveDirectory: string
    readonly runCustodyOperation?: (ticket: unknown) => Promise<unknown>
  }) => {
    readonly reconcileActive: () => Promise<{ state: string }>
    readonly planBuildingWithinTransaction: (
      input: Readonly<Record<string, unknown>>,
    ) => Readonly<Record<string, unknown>>
  }
}
const { startArchiveVerifyWorker } = require('../../electron/archive-verify-runner.cjs') as {
  readonly startArchiveVerifyWorker: (
    input: Readonly<Record<string, unknown>>,
  ) => ArchiveWorkerOperation
}
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly readAdminRoster?: () => Promise<readonly string[]>
    readonly archiveLifecycleFaultInjection?: {
      readonly afterRequestBeforeWorker?: boolean
      readonly afterPublishBeforeSeal?: boolean
    }
    readonly startArchiveCustodyOperation?: (input: CustodyOperationInput) => ArchiveWorkerOperation
    readonly startArchiveVerifyWorker?: (
      input: Readonly<Record<string, unknown>>,
    ) => ArchiveWorkerOperation
  }) => MissionStore
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))

type ArchiveWorkerOperation = Promise<Readonly<Record<string, unknown>>> & {
  readonly workerExited: Promise<void>
  readonly cancel: () => void
}

type CustodyOperationInput = {
  readonly ticket: { readonly action: string }
  readonly signal?: AbortSignal
  readonly workerPath?: string
  readonly cancelGraceMs?: number
  readonly onProgress?: (progress: CustodyProgress) => void
}

type CustodyProgress = {
  readonly phase: string
  readonly completed: number
  readonly total: number
}

type MissionStore = {
  readonly createMission: (input: Readonly<Record<string, unknown>>) => Promise<{
    readonly id: string
  }>
  readonly finishMission: (missionId: string) => Promise<Readonly<Record<string, unknown>>>
  readonly finalizeMission: (
    missionId: string,
    credentials: typeof custody,
    context?: { readonly operationId: string; readonly onProgress: () => void },
  ) => Promise<{
    readonly mission: Readonly<Record<string, unknown>>
    readonly archive: Readonly<Record<string, unknown>>
  }>
  readonly unlockFinalizedMission: (
    input: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>
  readonly cancelMissionArchiveOperation: (operationId: string) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const custody = Object.freeze({
  passphrase: 'Four calm words 2026!',
  recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
})
const temporaryDirectories = new Set<string>()

/** Opens the durable mission database without changing its contents. */
function openDatabase(userDataPath: string, options: Readonly<Record<string, unknown>> = {}) {
  return new Database(path.join(userDataPath, 'mission-store.sqlite'), options)
}

/** Closes one store only after every owned worker has reached physical exit. */
async function closeStore(store: MissionStore | null) {
  if (store === null) return
  await store.prepareClose()
  store.close()
}

/** Runs the real custody worker with one filesystem boundary held or stopped. */
function startCustodyWithFault(input: CustodyOperationInput, fault: string): ArchiveWorkerOperation {
  process.env.SARTRACKER_TEST_CUSTODY_FAULT = fault
  try {
    return startArchiveCustodyOperation({
      ...input,
      workerPath: path.join(__dirname, 'fixtures/archive-custody-fault-worker.cjs'),
    })
  } finally {
    delete process.env.SARTRACKER_TEST_CUSTODY_FAULT
  }
}

/** Adds enough incompressible mission history for its archive to exceed several hash reports. */
function enlargeMission(userDataPath: string, missionId: string) {
  const db = openDatabase(userDataPath)
  try {
    const insert = db.prepare(`INSERT INTO mission_events (
      id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
    ) VALUES (?, ?, 'archive_size_fixture', ?, ?, ?, 'complete')`)
    const at = new Date().toISOString()
    db.transaction(() => {
      for (let index = 0; index < 300; index += 1) {
        insert.run(randomUUID(), missionId, at,
          JSON.stringify({ padding: randomBytes(30 * 1024).toString('base64') }), at)
      }
    })()
  } finally {
    db.close()
  }
}

/** Requires one settled failure, no lock left behind, and the exact encrypted copy where it was recorded. */
function expectSettledFailure(
  userDataPath: string, missionId: string, auditedCode: string, outcome: 'staging_retained' | 'quarantined',
  copyCleared = false,
) {
  const db = openDatabase(userDataPath, { readonly: true })
  try {
    expect(db.prepare('SELECT * FROM mission_finalization_fences').all()).toEqual([])
    expect(db.prepare(`SELECT value FROM metadata WHERE key IN (?, 'archive_custody_blocking_conflict')`)
      .all(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY)).toEqual([])
    expect(db.prepare(`SELECT mission_id, json_extract(details_json, '$.custody_outcome') outcome,
      json_extract(details_json, '$.error_code') code
      FROM mission_events WHERE event_type = 'mission_archive_failed'`).all())
      .toEqual([{ mission_id: missionId, outcome, code: auditedCode }])
    const settled = db.prepare(`SELECT value FROM metadata
      WHERE key GLOB 'archive_custody_operation:*'`).all()
      .map(({ value }: { value: string }) => JSON.parse(value))
      .find(({ state }: { state: string }) => state === outcome)
    const copyPath = path.join(userDataPath, 'archives', outcome === 'quarantined'
      ? settled.quarantine.relativePath : settled.temporaryRelativePath)
    if (copyCleared) {
      expect(readFileSync(copyPath)).toHaveLength(0)
      return
    }
    const kept = readFileSync(copyPath)
    expect(createHash('sha256').update(kept).digest('hex')).toBe(settled.receipt.ciphertextSha256)
  } finally {
    db.close()
  }
}

/** Inserts one exact journal-owned v2 request and its PR5 fence into a schema-v13 store. */
function insertJournalOwnedArchiveRequest(
  userDataPath: string,
  missionId: string,
  archiveKind: 'direct' | 'finalized_recovery',
) {
  const db = openDatabase(userDataPath)
  try {
    const requestedAt = archiveKind === 'direct'
      ? '2026-08-30T08:00:00.000Z'
      : '2026-08-30T08:01:00.000Z'
    const operationId = randomUUID()
    const archiveId = randomUUID()
    const requestEventId = randomUUID()
    let protectedFinalizationEpoch: number | null = null
    db.transaction(() => {
      if (archiveKind === 'finalized_recovery') {
        const finalizedEventId = randomUUID()
        db.prepare('UPDATE missions SET status = ? WHERE id = ?').run('finalized', missionId)
        db.prepare(`INSERT INTO mission_events (
          id, mission_id, event_type, timestamp, details_json,
          recorded_at, recording_completeness
        ) VALUES (?, ?, 'mission_finalized', ?, ?, ?, 'complete')`).run(
          finalizedEventId,
          missionId,
          '2026-08-30T07:59:00.000Z',
          JSON.stringify({ resulting_status: 'finalized', archive_id: randomUUID() }),
          '2026-08-30T07:59:00.000Z',
        )
        protectedFinalizationEpoch = Number(db.prepare(`SELECT rowid FROM mission_events
          WHERE id = ?`).get(finalizedEventId).rowid)
      }

      db.prepare(`INSERT INTO mission_finalization_fences (mission_id, requested_at)
        VALUES (?, ?)`).run(missionId, requestedAt)
      db.prepare(`INSERT INTO mission_events (
        id, mission_id, event_type, timestamp, details_json,
        recorded_at, recording_completeness
      ) VALUES (?, ?, 'mission_archive_requested', ?, ?, ?, 'complete')`).run(
        requestEventId,
        missionId,
        requestedAt,
        JSON.stringify({
          resulting_status: archiveKind === 'finalized_recovery' ? 'finalized' : 'finished',
          archive_id: archiveId,
          operation_id: operationId,
          archive_kind: archiveKind,
          archive_relative_path: `${archiveId}.sararch`,
          cleanup_membership_generation: readArchiveCleanupMembershipGeneration(db, missionId),
          previous_archive_id: null,
          previous_archive_sha256: null,
          protected_finalization_epoch: protectedFinalizationEpoch,
        }),
        requestedAt,
      )
      const requestEventRowid = Number(db.prepare(`SELECT rowid FROM mission_events
        WHERE id = ?`).get(requestEventId).rowid)
      createArchiveCustodyJournal({
        db,
        archiveDirectory: path.join(userDataPath, 'archives'),
      }).planBuildingWithinTransaction({
        operationId,
        archiveId,
        missionId,
        requestEventRowid,
        requestEventId,
        archiveKind,
        protectedFinalizationEpoch,
        previousArchiveId: null,
        previousArchiveSha256: null,
        fenceRequestedAt: requestedAt,
        createdAt: requestedAt,
        temporaryRelativePath: `.staging/${operationId}/${archiveId}.sararch.tmp`,
        finalRelativePath: `${archiveId}.sararch`,
      })
    }).immediate()
    return Object.freeze({ operationId, requestedAt })
  } finally {
    db.close()
  }
}

/** A distinct, well-formed operation claims the very same mission and fence time. */
function competingTerminalClaim(active: Readonly<Record<string, unknown>>, operationId: string) {
  const archiveId = randomUUID()
  return canonicalJson({
    ...active, operationId, archiveId, requestEventId: randomUUID(),
    requestEventRowid: Number(active.requestEventRowid) + 100,
    temporaryRelativePath: `.staging/${operationId}/${archiveId}.sararch.tmp`,
    finalRelativePath: `${archiveId}.sararch`,
    revision: 3, state: 'staging_removed', settledAt: active.updatedAt,
  })
}

afterEach(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
  temporaryDirectories.clear()
})

describe('archive custody lifecycle attacks', () => {
  it('survives process death at failure settlement twice, then verifies another mission and retries', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-crash-'))
    temporaryDirectories.add(userDataPath)
    const first = createElectronMissionStore({ userDataPath })
    const affected = await first.createMission({ name: 'Interrupted mission' })
    await first.finishMission(affected.id)
    const other = await first.createMission({ name: 'Independent mission' })
    await first.finishMission(other.id)
    await closeStore(first)

    for (const id of [affected.id, other.id]) {
      const child = spawnSync(process.execPath, [
        require.resolve('./fixtures/archive-fence-crash.cjs'), userDataPath, id,
      ], { encoding: 'utf8', timeout: 15_000 })
      expect(child.status, child.stderr).toBe(73)
      const db = openDatabase(userDataPath, { readonly: true })
      try {
        expect(db.prepare('SELECT mission_id FROM mission_finalization_fences').all())
          .toEqual([{ mission_id: affected.id }])
        expect(db.prepare(`SELECT key FROM metadata WHERE key GLOB 'archive_custody_operation:*'`)
          .all()).toEqual([])
        expect(JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
          .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)).toMatchObject({
          missionId: affected.id, state: 'staging_cleanup_planned',
        })
        expect(db.prepare(`SELECT id FROM mission_events WHERE event_type = 'mission_archive_failed'`)
          .all()).toEqual([])
      } finally {
        db.close()
      }
    }

    for (const id of [other.id, affected.id]) {
      const reopened = createElectronMissionStore({ userDataPath })
      try {
        await expect(reopened.finalizeMission(id, custody)).resolves.toMatchObject({
          mission: { id, status: 'finalized' }, archive: { status: 'verified' },
        })
      } finally {
        await closeStore(reopened)
      }
    }
    const db = openDatabase(userDataPath, { readonly: true })
    try {
      expect(db.prepare('SELECT * FROM mission_finalization_fences').all()).toEqual([])
      expect(db.prepare(`SELECT mission_id, json_extract(details_json, '$.custody_outcome') outcome
        FROM mission_events WHERE event_type = 'mission_archive_failed'`).all())
        .toEqual([{ mission_id: affected.id, outcome: 'staging_removed' }])
    } finally {
      db.close()
    }
  }, 60_000)

  it.each(['cancel', 'close'] as const)(
    'releases the mission and archiving after a %s part-way through the publish hash [audit B7]',
    async (interruption) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-publish-cancel-'))
      temporaryDirectories.add(userDataPath)
      const operationId = randomUUID()
      let armed = true
      let interrupted: Promise<unknown> | null = null
      let lastPublishProgress: CustodyProgress | null = null
      let store = createElectronMissionStore({
        userDataPath,
        startArchiveCustodyOperation: (input) => {
          if (!armed || input.ticket.action !== 'publish') return startArchiveCustodyOperation(input)
          armed = false
          return startCustodyWithFault({
            ...input,
            cancelGraceMs: 5_000,
            onProgress: (progress) => {
              lastPublishProgress = progress
              if (progress.phase !== 'hash' || interrupted !== null) return
              interrupted = interruption === 'cancel'
                ? store.cancelMissionArchiveOperation(operationId)
                : store.prepareClose()
            },
          }, 'hold-mid-hash')
        },
      })
      try {
        const affected = await store.createMission({ name: 'Cancelled seal' })
        enlargeMission(userDataPath, affected.id)
        await store.finishMission(affected.id)
        const other = await store.createMission({ name: 'Independent mission' })
        await store.finishMission(other.id)

        await expect(store.finalizeMission(affected.id, custody, {
          operationId, onProgress: () => undefined,
        })).rejects.toMatchObject({ code: 'ARCHIVE_CANCELLED' })
        await interrupted
        const reached = lastPublishProgress as CustodyProgress | null
        expect(reached).toMatchObject({ phase: 'hash' })
        expect(reached?.completed).toBeGreaterThan(0)
        expect(reached?.completed).toBeLessThan(reached?.total ?? 0)
        expectSettledFailure(userDataPath, affected.id, 'ARCHIVE_CANCELLED', 'staging_retained')

        await closeStore(store)
        store = createElectronMissionStore({ userDataPath })
        const db = openDatabase(userDataPath, { readonly: true })
        try {
          expect(db.prepare('SELECT status FROM missions WHERE id = ?').get(affected.id))
            .toEqual({ status: 'finished' })
        } finally {
          db.close()
        }
        for (const id of [other.id, affected.id]) {
          await expect(store.finalizeMission(id, custody)).resolves.toMatchObject({
            mission: { id, status: 'finalized' }, archive: { status: 'verified' },
          })
        }
        // The cancelled copy is cleared after a restart; its failure record stays [DON-477].
        await vi.waitFor(() => {
          expectSettledFailure(userDataPath, affected.id, 'ARCHIVE_CANCELLED', 'staging_retained', true)
        }, { timeout: 20_000 })
      } finally {
        await closeStore(store)
      }
    }, 60_000,
  )

  it.each([
    ['publishing fails before the final file exists', null, null, 'staging_retained'],
    ['publishing stops between link and unlink', 'die-after-link', null, 'staging_retained'],
    ['publishing stops before directory cleanup', 'die-before-directory-cleanup', null, 'quarantined'],
    ['recovery of an unpublished file stops', null, 'die-during-directory-sync', 'staging_retained'],
    ['quarantine of a final file stops', 'die-before-directory-cleanup', 'die-after-link', 'quarantined'],
  ] as const)('releases the mission and archiving after %s [audit B7]', async (
    _scenario, publishFault, quarantineFault, outcome,
  ) => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-publish-stop-'))
    temporaryDirectories.add(userDataPath)
    let armed = true
    let store = createElectronMissionStore({
      userDataPath,
      startArchiveCustodyOperation: (input) => {
        if (armed && input.ticket.action === 'publish') {
          if (publishFault !== null) return startCustodyWithFault(input, publishFault)
          return Object.assign(Promise.reject(new Error('simulated link failure')), {
            workerExited: Promise.resolve(), cancel: () => undefined,
          })
        }
        if (armed && quarantineFault !== null) return startCustodyWithFault(input, quarantineFault)
        return startArchiveCustodyOperation(input)
      },
    })
    try {
      const affected = await store.createMission({ name: 'Stopped seal' })
      await store.finishMission(affected.id)
      const other = await store.createMission({ name: 'Independent mission' })
      await store.finishMission(other.id)

      await expect(store.finalizeMission(affected.id, custody)).rejects.toMatchObject(
        quarantineFault !== null
          // The recovery failure keeps the reason that archiving first stopped [DON-477].
          ? { code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED', firstFailureCode: 'ARCHIVE_CREATE_FAILED' }
          : { message: expect.stringMatching(/simulated link failure|without valid completion/u) },
      )
      armed = false
      if (quarantineFault !== null) {
        await closeStore(store)
        store = createElectronMissionStore({ userDataPath })
      }
      for (const id of [other.id, affected.id]) {
        await expect(store.finalizeMission(id, custody)).resolves.toMatchObject({
          mission: { id, status: 'finalized' }, archive: { status: 'verified' },
        })
      }
      expectSettledFailure(userDataPath, affected.id, quarantineFault === null
        ? 'ARCHIVE_CREATE_FAILED' : 'ARCHIVE_CREATE_INTERRUPTED', outcome)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each(['immediately', 'after reopening'] as const)(
    'releases the mission %s when the drive refuses every hard link [audit B7]', async (recovery) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-no-links-'))
      temporaryDirectories.add(userDataPath)
      let stopBeforeRecovery = recovery === 'after reopening'
      let linksWork = false
      const startCustody = (input: CustodyOperationInput) => {
        if (linksWork) return startArchiveCustodyOperation(input)
        if (input.ticket.action === 'quarantine' && stopBeforeRecovery) {
          // The application stops before recovery could run.
          return Object.assign(Promise.reject(new Error('simulated stop')), {
            workerExited: Promise.resolve(), cancel: () => undefined,
          })
        }
        return startCustodyWithFault(input, 'refuse-links')
      }
      let store = createElectronMissionStore({ userDataPath, startArchiveCustodyOperation: startCustody })
      try {
        const affected = await store.createMission({ name: 'No hard links' })
        await store.finishMission(affected.id)
        const other = await store.createMission({ name: 'Independent mission' })
        await store.finishMission(other.id)
        await expect(store.finalizeMission(affected.id, custody)).rejects.toMatchObject(
          recovery === 'immediately'
            ? { message: expect.stringMatching(/failed safely/u) }
            : { code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED' },
        )
        stopBeforeRecovery = false
        await closeStore(store)
        store = createElectronMissionStore({ userDataPath, startArchiveCustodyOperation: startCustody })
        // Each attempt still fails visibly on this drive, but is never locked out by the last one.
        await expect(store.finalizeMission(other.id, custody)).rejects.toMatchObject({
          message: expect.stringMatching(/failed safely/u),
        })

        const db = openDatabase(userDataPath, { readonly: true })
        try {
          expect(db.prepare('SELECT * FROM mission_finalization_fences').all()).toEqual([])
          expect(db.prepare(`SELECT value FROM metadata WHERE key IN (?, 'archive_custody_blocking_conflict')`)
            .all(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY)).toEqual([])
          expect(db.prepare(`SELECT mission_id, json_extract(details_json, '$.custody_outcome') outcome
            FROM mission_events WHERE event_type = 'mission_archive_failed' ORDER BY rowid`).all())
            .toEqual([affected.id, other.id].map((id) => ({ mission_id: id, outcome: 'staging_retained' })))
          const retained = db.prepare(`SELECT value FROM metadata
            WHERE key GLOB 'archive_custody_operation:*'`).all()
            .map(({ value }: { value: string }) => JSON.parse(value))
          expect(retained).toHaveLength(2)
          for (const record of retained) {
            expect(record).toMatchObject({
              state: 'staging_retained', lastErrorCode: 'publish_not_completed',
            })
            const kept = readFileSync(path.join(userDataPath, 'archives', record.temporaryRelativePath))
            expect(createHash('sha256').update(kept).digest('hex')).toBe(record.receipt.ciphertextSha256)
          }
        } finally {
          db.close()
        }

        linksWork = true
        for (const id of [other.id, affected.id]) {
          await expect(store.finalizeMission(id, custody)).resolves.toMatchObject({
            mission: { id, status: 'finalized' }, archive: { status: 'verified' },
          })
        }
      } finally {
        await closeStore(store)
      }
    }, 60_000,
  )

  it('keeps an unexpected file beside a published archive visible as a conflict [audit B7]', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-publish-neighbour-'))
    temporaryDirectories.add(userDataPath)
    let unexpected = ''
    const store = createElectronMissionStore({
      userDataPath,
      startArchiveCustodyOperation: (input) => {
        if (input.ticket.action === 'publish') {
          return startCustodyWithFault(input, 'die-before-directory-cleanup')
        }
        const { archiveDirectory, stagingRelativePath } = input.ticket as unknown as {
          readonly archiveDirectory: string
          readonly stagingRelativePath: string
        }
        unexpected = path.join(archiveDirectory, path.dirname(stagingRelativePath), 'unexpected.txt')
        writeFileSync(unexpected, 'preserve me')
        return startArchiveCustodyOperation(input)
      },
    })
    try {
      const mission = await store.createMission({ name: 'Conflicted publish' })
      await store.finishMission(mission.id)
      await expect(store.finalizeMission(mission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
      const db = openDatabase(userDataPath, { readonly: true })
      try {
        const settled = JSON.parse(db.prepare(`SELECT value FROM metadata
          WHERE key GLOB 'archive_custody_operation:*'`).get().value)
        expect(settled).toMatchObject({ state: 'conflict', lastErrorCode: 'quarantine_changed' })
        const kept = readFileSync(path.join(userDataPath, 'archives', settled.finalRelativePath))
        expect(createHash('sha256').update(kept).digest('hex')).toBe(settled.receipt.ciphertextSha256)
      } finally {
        db.close()
      }
      expect(readFileSync(unexpected, 'utf8')).toBe('preserve me')
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['a kept staging file is replaced', 'replace-staging-during-directory-sync', 'changed'],
    ['a kept staging file is rewritten during the hash', 'rewrite-same-size-during-hash', 'changed'],
    ['the staging file was renamed', null, 'changed'],
    ['the final file of an interrupted publish is moved away',
      'move-linked-file-away-during-directory-sync', 'not_regular'],
    ['a missing staging file returns during the last checks', 'restore-staging-after-absence-checks', 'changed'],
  ] as const)('records a conflict and keeps every file when %s [audit B7]', async (_scenario, fault, outcome) => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-quarantine-replaced-'))
    temporaryDirectories.add(userDataPath)
    const store = createElectronMissionStore({
      userDataPath,
      startArchiveCustodyOperation: (input) => {
        if (input.ticket.action === 'publish') {
          return startCustodyWithFault(input, fault === 'move-linked-file-away-during-directory-sync'
            ? 'die-after-link' : 'refuse-links')
        }
        const { archiveDirectory, stagingRelativePath } = input.ticket as unknown as {
          readonly archiveDirectory: string
          readonly stagingRelativePath: string
        }
        const stagingPath = path.join(archiveDirectory, stagingRelativePath)
        if (fault === 'restore-staging-after-absence-checks') {
          renameSync(stagingPath, path.join(archiveDirectory, 'moved-aside'))
        }
        if (fault !== null) return startCustodyWithFault(input, fault)
        renameSync(stagingPath, path.join(path.dirname(stagingPath), 'renamed.tmp'))
        return startArchiveCustodyOperation(input)
      },
    })
    try {
      const mission = await store.createMission({ name: 'Replaced during recovery' })
      await store.finishMission(mission.id)
      await expect(store.finalizeMission(mission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
      const db = openDatabase(userDataPath, { readonly: true })
      try {
        const settled = JSON.parse(db.prepare(`SELECT value FROM metadata
          WHERE key GLOB 'archive_custody_operation:*'`).get().value)
        expect(settled).toMatchObject({ state: 'conflict', lastErrorCode: `quarantine_${outcome}` })
        expect(db.prepare('SELECT mission_id FROM mission_finalization_fences').all())
          .toEqual([{ mission_id: mission.id }])
        expect(db.prepare(`SELECT id FROM mission_events
          WHERE event_type = 'mission_archive_failed'`).all()).toEqual([])
        const archives = path.join(userDataPath, 'archives')
        const staging = path.join(archives, settled.temporaryRelativePath)
        const archivePath = fault === null ? path.join(path.dirname(staging), 'renamed.tmp') : staging
        if (fault === 'replace-staging-during-directory-sync') {
          expect(readFileSync(staging, 'utf8')).toBe('unrelated file')
        } else if (fault === 'rewrite-same-size-during-hash') {
          expect(existsSync(staging)).toBe(true)
        } else {
          expect(createHash('sha256').update(readFileSync(archivePath)).digest('hex'))
            .toBe(settled.receipt.ciphertextSha256)
        }
      } finally {
        db.close()
      }
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('keeps an unexpected staging file visible as a conflict when recovery resumes [audit B7]', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-quarantine-conflict-'))
    temporaryDirectories.add(userDataPath)
    const store = createElectronMissionStore({
      userDataPath,
      startArchiveCustodyOperation: (input) => input.ticket.action === 'publish'
        ? Object.assign(Promise.reject(new Error('simulated link failure')), {
            workerExited: Promise.resolve(), cancel: () => undefined,
          })
        : startCustodyWithFault(input, 'die-during-directory-sync'),
    })
    const mission = await store.createMission({ name: 'Conflicted seal' })
    await store.finishMission(mission.id)
    await expect(store.finalizeMission(mission.id, custody)).rejects.toMatchObject({
      code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
    })
    await closeStore(store)

    const db = openDatabase(userDataPath, { readonly: true })
    const active = JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
      .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)
    const unexpected = path.join(userDataPath, 'archives/.staging', active.operationId, 'unexpected.txt')
    writeFileSync(unexpected, 'preserve me')
    const reopened = createElectronMissionStore({ userDataPath })
    try {
      await expect(reopened.finalizeMission(mission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
      const settled = JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
        .get(`archive_custody_operation:${active.operationId}`).value)
      expect(settled).toMatchObject({ state: 'conflict', lastErrorCode: 'quarantine_changed' })
      expect(readFileSync(unexpected, 'utf8')).toBe('preserve me')
      expect(existsSync(path.join(userDataPath, 'archives', active.temporaryRelativePath))).toBe(true)
    } finally {
      db.close()
      await closeStore(reopened)
    }
  }, 60_000)

  it.each(['direct', 'finalized_recovery', 'finalized'] as const)(
    'repairs a proven pre-upgrade %s failure exactly once', async (kind) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-upgrade-'))
      temporaryDirectories.add(userDataPath)
      const initial = createElectronMissionStore({
        userDataPath, archiveLifecycleFaultInjection: { afterRequestBeforeWorker: true },
      })
      const affected = await initial.createMission({ name: 'Interrupted archive' })
      await initial.finishMission(affected.id)
      const control = await initial.createMission({ name: 'Independent mission' })
      await initial.finishMission(control.id)
      if (kind === 'finalized') {
        await expect(initial.finalizeMission(affected.id, custody)).rejects.toMatchObject({
          code: 'ARCHIVE_SIMULATED_INTERRUPTION',
        })
      }
      await closeStore(initial)
      if (kind !== 'finalized') insertJournalOwnedArchiveRequest(userDataPath, affected.id, kind)
      const db = openDatabase(userDataPath)
      try {
        // The previous release committed this transition alone.
        const journal = createArchiveCustodyJournal({
          db, archiveDirectory: path.join(userDataPath, 'archives'),
          runCustodyOperation: (ticket) => startArchiveCustodyOperation({ ticket }),
        })
        const { operationId } = JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
          .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)
        await expect(journal.reconcileActive()).resolves.toMatchObject({ state: 'staging_removed' })
        // A review and another mission's archive must not block recovery.
        const append = db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp,
          details_json, recorded_at, recording_completeness) VALUES (?, ?, ?, ?, '{}', ?, 'complete')`)
        const timestamp = new Date().toISOString()
        append.run(randomUUID(), affected.id, 'mission_archive_review_opened', timestamp, timestamp)
        append.run(randomUUID(), control.id, 'mission_archive_verified_v2', timestamp, timestamp)
        const reopened = createElectronMissionStore({ userDataPath })
        try {
          await expect(reopened.finalizeMission(control.id, custody)).resolves.toMatchObject({
            archive: { status: 'verified' },
          })
        } finally {
          await closeStore(reopened)
        }
        await closeStore(createElectronMissionStore({ userDataPath }))
        expect(db.prepare('SELECT * FROM mission_finalization_fences').all()).toEqual([])
        expect(db.prepare(`SELECT json_extract(details_json, '$.operation_id') operation_id
          FROM mission_events WHERE event_type = 'mission_archive_failed'`).all())
          .toEqual([{ operation_id: operationId }])
      } finally {
        db.close()
      }
    }, 30_000,
  )

  it.each([
    'absent', 'wrong id', 'duplicate request', 'damaged request', 'missing request',
    'contradictory registration', 'stripped to ZIP fields', 'second terminal claim',
  ] as const)(
    'protects an older fence when custody evidence is %s', async (damage) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-ambiguous-'))
      temporaryDirectories.add(userDataPath)
      const initial = createElectronMissionStore({ userDataPath })
      const mission = await initial.createMission({ name: 'Unresolved archive' })
      await initial.finishMission(mission.id)
      await closeStore(initial)
      const { operationId, requestedAt } = insertJournalOwnedArchiveRequest(userDataPath, mission.id, 'direct')
      const db = openDatabase(userDataPath)
      try {
        const journal = createArchiveCustodyJournal({
          db, archiveDirectory: path.join(userDataPath, 'archives'),
          runCustodyOperation: (ticket) => startArchiveCustodyOperation({ ticket }),
        })
        await journal.reconcileActive()
        const key = `archive_custody_operation:${operationId}`
        if (damage === 'absent') db.prepare('DELETE FROM metadata WHERE key = ?').run(key)
        if (damage === 'second terminal claim') {
          const other = randomUUID()
          db.prepare(`INSERT INTO metadata (key, value)
            SELECT ?, json_set(value, '$.operationId', ?) FROM metadata WHERE key = ?`)
            .run(`archive_custody_operation:${other}`, other, key)
        }
        if (damage === 'wrong id') {
          db.prepare("UPDATE metadata SET value = json_set(value, '$.requestEventId', ?) WHERE key = ?")
            .run(randomUUID(), key)
        }
        if (damage === 'duplicate request') {
          db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp,
            details_json, recorded_at, recording_completeness)
            VALUES (?, ?, 'mission_archive_requested', ?, '{"archive_kind":"direct","resulting_status":"finished"}', ?, 'complete')`)
            .run(randomUUID(), mission.id, requestedAt, requestedAt)
        }
        if (damage === 'damaged request') {
          db.prepare(`UPDATE mission_events SET details_json = '{"archive_id":'
            WHERE event_type = 'mission_archive_requested'`).run()
        }
        if (damage === 'missing request') {
          db.prepare("DELETE FROM mission_events WHERE event_type = 'mission_archive_requested'").run()
        }
        if (damage === 'contradictory registration') {
          db.prepare(`INSERT INTO mission_archives (id, mission_id, request_event_rowid,
            request_event_id, archive_kind, container_version, relative_path, created_at, status, slots_json)
            SELECT ?, mission_id, rowid, id, 'direct', 1, 'another.zip', timestamp, 'sealed', '[]'
            FROM mission_events WHERE event_type = 'mission_archive_requested'`).run(randomUUID())
        }
        if (damage === 'stripped to ZIP fields') {
          db.prepare(`UPDATE mission_events SET details_json = '{"archive_kind":"direct","resulting_status":"finished"}'
            WHERE event_type = 'mission_archive_requested'`).run()
        }
        const reopened = createElectronMissionStore({ userDataPath })
        try {
          await expect(reopened.finalizeMission(mission.id, custody)).rejects.toMatchObject({
            code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
          })
          expect(db.prepare('SELECT requested_at FROM mission_finalization_fences').all())
            .toEqual([{ requested_at: requestedAt }])
          expect(db.prepare("SELECT id FROM mission_events WHERE event_type = 'mission_archive_failed'")
            .all()).toEqual([])
        } finally {
          await closeStore(reopened)
        }
      } finally {
        db.close()
      }
    }, 30_000,
  )

  it.each([
    ...['{}', '[]', 'null', '{"requestEventId":5}', '{"requestEventId":""}',
      '{"requestEventId":"invalid"}'].map((value) => ['settled', value]),
    ['settled', 'same fence'], ['active', '{}'], ['active', 'same fence'], ['ZIP', '{}'],
    ['ZIP', 'mission_archived'], ['active', 'mission_unlocked'],
    ...['mission_archive_succeeded', 'mission_archived', 'mission_archive_supplement_recorded',
      'mission_archive_verified_v2', 'mission_archive_verification_failed_v2', 'mission_unlocked']
      .map((event) => ['settled', event]),
  ])('protects the %s request when competing evidence is %s', async (phase, evidence) => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-competing-claim-'))
    temporaryDirectories.add(userDataPath)
    const initial = createElectronMissionStore({ userDataPath })
    const mission = await initial.createMission({ name: 'Interrupted archive' })
    await initial.finishMission(mission.id)
    await closeStore(initial)
    const { requestedAt, operationId } = insertJournalOwnedArchiveRequest(userDataPath, mission.id, 'direct')
    const db = openDatabase(userDataPath)
    try {
      const active = JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
        .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)
      if (phase === 'ZIP') {
        db.prepare('DELETE FROM metadata WHERE key = ?').run(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY)
        db.prepare(`UPDATE mission_events SET details_json = '{"archive_kind":"direct","resulting_status":"finished"}'
          WHERE event_type = 'mission_archive_requested'`).run()
      } else if (phase === 'settled') {
        await createArchiveCustodyJournal({
          db, archiveDirectory: path.join(userDataPath, 'archives'),
          runCustodyOperation: (ticket) => startArchiveCustodyOperation({ ticket }),
        }).reconcileActive()
      }
      if (evidence.startsWith('mission_')) {
        // A later row can have the same timestamp. No registry backfill has happened yet.
        db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp,
          details_json, recorded_at, recording_completeness) VALUES (?, ?, ?, ?, ?, ?, 'complete')`)
          .run(randomUUID(), mission.id, evidence, requestedAt, JSON.stringify({
            archive_id: active.archiveId, archive_path: path.join(userDataPath, 'archives', 'old.zip'),
          }), requestedAt)
        expect(db.prepare('SELECT * FROM mission_archives').all()).toEqual([])
      } else {
        const other = randomUUID()
        const value = evidence === 'same fence'
          ? competingTerminalClaim(active, other)
          : evidence
        db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)')
          .run(`archive_custody_operation:${other}`, value)
      }
      const reopened = createElectronMissionStore({
        userDataPath, archiveLifecycleFaultInjection: { afterRequestBeforeWorker: true },
      })
      try {
        await expect(reopened.finalizeMission(mission.id, custody)).rejects.toMatchObject({
          code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
        })
        expect(db.prepare('SELECT requested_at FROM mission_finalization_fences').all())
          .toEqual([{ requested_at: requestedAt }])
        expect(db.prepare("SELECT id FROM mission_events WHERE event_type = 'mission_archive_failed'")
          .all()).toEqual([])
        if (phase === 'active') {
          expect(JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
            .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)).toMatchObject({ operationId })
        }
      } finally {
        await closeStore(reopened)
      }
    } finally {
      db.close()
    }
  })

  it.each(['direct', 'before epoch', 'with epoch'] as const)(
    'retains legacy ZIP interruption recovery for %s requests', async (variant) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-zip-'))
      temporaryDirectories.add(userDataPath)
      const initial = createElectronMissionStore({ userDataPath })
      const mission = await initial.createMission({ name: 'Interrupted ZIP' })
      await initial.finishMission(mission.id)
      await closeStore(initial)
      const db = openDatabase(userDataPath)
      try {
        const time = '2026-08-29T11:00:00.000Z'
        const details = variant === 'direct'
          ? { resulting_status: 'finished', archive_kind: 'direct' }
          : {
              resulting_status: 'finalized', archive_kind: 'finalized_recovery',
              replaces_archive_path: 'previous.zip',
              ...(variant === 'with epoch' ? { finalization_epoch: 2 } : {}),
            }
        db.prepare('UPDATE missions SET status = ? WHERE id = ?').run(details.resulting_status, mission.id)
        db.prepare('INSERT INTO mission_finalization_fences VALUES (?, ?)').run(mission.id, time)
        db.prepare(`INSERT INTO mission_events (id, mission_id, event_type, timestamp,
          details_json, recorded_at, recording_completeness)
          VALUES (?, ?, 'mission_archive_requested', ?, ?, ?, 'complete')`)
          .run(randomUUID(), mission.id, time, JSON.stringify(details), time)
        await closeStore(createElectronMissionStore({ userDataPath }))
        expect(db.prepare('SELECT * FROM mission_finalization_fences').all()).toEqual([])
        expect(JSON.parse(db.prepare(`SELECT details_json FROM mission_events
          WHERE event_type = 'mission_archive_failed'`).get().details_json)).toMatchObject(details)
      } finally {
        db.close()
      }
    },
  )

  it('keeps failure recovery retryable while a separate correction commit is unverified', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-correction-'))
    temporaryDirectories.add(userDataPath)
    const initial = createElectronMissionStore({
      userDataPath, archiveLifecycleFaultInjection: { afterRequestBeforeWorker: true },
    })
    const mission = await initial.createMission({ name: 'Interrupted before creation' })
    await initial.finishMission(mission.id)
    await expect(initial.finalizeMission(mission.id, custody)).rejects.toMatchObject({
      code: 'ARCHIVE_SIMULATED_INTERRUPTION',
    })
    await closeStore(initial)
    const db = openDatabase(userDataPath)
    try {
      const key = 'archive_correction_attachment_recovery_failure'
      const unverified = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(key, unverified)
      const blocked = createElectronMissionStore({ userDataPath })
      try {
        await vi.waitFor(() => {
          expect(db.prepare("SELECT value FROM metadata WHERE key = 'archive_custody_recovery_failure'")
            .get()).toEqual({ value: 'ARCHIVE_FINALIZATION_STORAGE_NOT_LIVE' })
        }, { timeout: 5000 })
        expect(db.prepare('SELECT value FROM metadata WHERE key = ?').get(key)).toEqual({ value: unverified })
        expect(db.prepare('SELECT mission_id FROM mission_finalization_fences').all())
          .toEqual([{ mission_id: mission.id }])
        expect(db.prepare('SELECT value FROM metadata WHERE key = ?')
          .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY)).toBeDefined()
      } finally {
        await closeStore(blocked)
      }
      // Remove only the injected blocker in this synthetic database.
      db.prepare('DELETE FROM metadata WHERE key = ? AND value = ?').run(key, unverified)
      const recovered = createElectronMissionStore({ userDataPath })
      try {
        await expect(recovered.finalizeMission(mission.id, custody)).resolves.toMatchObject({
          archive: { status: 'verified' },
        })
      } finally {
        await closeStore(recovered)
      }
    } finally {
      db.close()
    }
  }, 30_000)

  it.each(['missing', 'quarantined'] as const)(
    'retries a failed recovery write after the published file is %s', async (outcome) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-fence-write-'))
      temporaryDirectories.add(userDataPath)
      const initial = createElectronMissionStore({
        userDataPath, archiveLifecycleFaultInjection: { afterPublishBeforeSeal: true },
      })
      const mission = await initial.createMission({ name: 'Published archive' })
      await initial.finishMission(mission.id)
      await expect(initial.finalizeMission(mission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_SIMULATED_INTERRUPTION',
      })
      await closeStore(initial)
      const db = openDatabase(userDataPath)
      try {
        const readActive = () => JSON.parse(db.prepare('SELECT value FROM metadata WHERE key = ?')
          .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)
        const { operationId, finalRelativePath } = readActive()
        if (outcome === 'missing') unlinkSync(path.join(userDataPath, 'archives', finalRelativePath))
        db.exec(`CREATE TRIGGER refuse_seal BEFORE INSERT ON mission_archives
          BEGIN SELECT RAISE(ABORT, 'injected seal failure'); END;
          CREATE TRIGGER refuse_delete BEFORE DELETE ON mission_finalization_fences
          BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;`)
        const blocked = createElectronMissionStore({ userDataPath })
        try {
          await expect(blocked.finalizeMission(mission.id, custody)).rejects.toThrow(/custody recovery/iu)
          expect(readActive()).toMatchObject({ operationId, state: 'quarantine_planned' })
          expect(db.prepare('SELECT mission_id FROM mission_finalization_fences').all())
            .toEqual([{ mission_id: mission.id }])
          expect(db.prepare('SELECT key FROM metadata WHERE key = ?')
            .get(`archive_custody_operation:${operationId}`)).toBeUndefined()
        } finally {
          await closeStore(blocked)
        }
        db.exec('DROP TRIGGER refuse_seal; DROP TRIGGER refuse_delete;')
        const recovered = createElectronMissionStore({ userDataPath })
        try {
          await expect(recovered.finalizeMission(mission.id, custody)).resolves.toMatchObject({
            archive: { status: 'verified' },
          })
          expect(db.prepare(`SELECT json_extract(details_json, '$.custody_outcome') outcome
            FROM mission_events WHERE event_type = 'mission_archive_failed'`).all())
            .toEqual([{ outcome }])
        } finally {
          await closeStore(recovered)
        }
      } finally {
        db.close()
      }
    }, 30_000,
  )

  it('keeps a custody conflict as a durable global archive-lane blocker across restarts', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-custody-conflict-'))
    temporaryDirectories.add(userDataPath)
    let initial: MissionStore | null = createElectronMissionStore({
      userDataPath,
      archiveLifecycleFaultInjection: { afterRequestBeforeWorker: true },
    })
    const conflictedMission = await initial.createMission({ name: 'Conflicted custody mission' })
    await initial.finishMission(conflictedMission.id)
    const controlMission = await initial.createMission({ name: 'Global lane control mission' })
    await initial.finishMission(controlMission.id)
    await expect(initial.finalizeMission(conflictedMission.id, custody)).rejects.toMatchObject({
      code: 'ARCHIVE_SIMULATED_INTERRUPTION',
    })

    const interruptedDb = openDatabase(userDataPath)
    const active = JSON.parse(String(interruptedDb.prepare(`SELECT value FROM metadata
      WHERE key = ?`).get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value)) as {
      readonly operationId: string
      readonly fenceRequestedAt: string
    }
    interruptedDb.close()
    mkdirSync(path.join(userDataPath, 'archives', '.staging'), { recursive: true, mode: 0o700 })
    writeFileSync(
      path.join(userDataPath, 'archives', '.staging', active.operationId),
      'hostile non-directory custody state',
      { mode: 0o600 },
    )
    initial.close()
    initial = null

    let firstRestart: MissionStore | null = createElectronMissionStore({ userDataPath })
    try {
      await expect(firstRestart.finalizeMission(controlMission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
      const firstRestartDb = openDatabase(userDataPath, { readonly: true })
      try {
        expect(JSON.parse(String(firstRestartDb.prepare(`SELECT value FROM metadata
          WHERE key = ?`).get(`archive_custody_operation:${active.operationId}`).value)))
          .toMatchObject({ state: 'conflict', lastErrorCode: 'cleanup_not_regular' })
        expect(firstRestartDb.prepare(`SELECT requested_at FROM mission_finalization_fences
          WHERE mission_id = ?`).get(conflictedMission.id)).toEqual({
          requested_at: active.fenceRequestedAt,
        })
      } finally {
        firstRestartDb.close()
      }
    } finally {
      await closeStore(firstRestart)
      firstRestart = null
    }

    let secondRestart: MissionStore | null = createElectronMissionStore({
      userDataPath,
      archiveLifecycleFaultInjection: { afterRequestBeforeWorker: true },
    })
    try {
      await expect(secondRestart.finalizeMission(controlMission.id, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
      const secondRestartDb = openDatabase(userDataPath, { readonly: true })
      try {
        expect(secondRestartDb.prepare(`SELECT requested_at FROM mission_finalization_fences
          WHERE mission_id = ?`).get(conflictedMission.id)).toEqual({
          requested_at: active.fenceRequestedAt,
        })
      } finally {
        secondRestartDb.close()
      }
    } finally {
      await closeStore(secondRestart)
      secondRestart = null
    }
  }, 30_000)

  it.each(['direct', 'finalized_recovery'] as const)(
    'never migrates away a journal-owned %s archive request fence',
    async (archiveKind) => {
      const userDataPath = mkdtempSync(path.join(tmpdir(), `sartracker-${archiveKind}-fence-`))
      temporaryDirectories.add(userDataPath)
      const initial = createElectronMissionStore({ userDataPath })
      const mission = await initial.createMission({ name: `${archiveKind} fence mission` })
      await initial.finishMission(mission.id)
      await closeStore(initial)

      const fixture = insertJournalOwnedArchiveRequest(
        userDataPath,
        mission.id,
        archiveKind,
      )
      const reopened = createElectronMissionStore({ userDataPath })
      reopened.close()

      const db = openDatabase(userDataPath, { readonly: true })
      try {
        expect(db.prepare(`SELECT requested_at FROM mission_finalization_fences
          WHERE mission_id = ?`).get(mission.id)).toEqual({
          requested_at: fixture.requestedAt,
        })
        expect(JSON.parse(String(db.prepare(`SELECT value FROM metadata
          WHERE key = ?`).get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY).value))).toMatchObject({
          operationId: fixture.operationId,
          archiveKind,
          fenceRequestedAt: fixture.requestedAt,
        })
        expect(db.prepare(`SELECT COUNT(*) AS count FROM mission_events
          WHERE mission_id = ? AND event_type = 'mission_archive_failed'`).get(mission.id))
          .toEqual({ count: 0 })
      } finally {
        db.close()
      }
    },
  )

  it('blocks correction unlock until delayed verification commits a reviewable predecessor', async () => {
    const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-verify-epoch-'))
    temporaryDirectories.add(userDataPath)
    let signalProofReady: () => void = () => undefined
    let releaseProof: () => void = () => undefined
    const proofReady = new Promise<void>((resolve) => { signalProofReady = resolve })
    const holdProof = new Promise<void>((resolve) => { releaseProof = resolve })
    const delayedVerifier = (input: Readonly<Record<string, unknown>>) => {
      const physical = startArchiveVerifyWorker(input)
      const delayed = physical.then(async (proof) => {
        signalProofReady()
        await holdProof
        return proof
      }) as ArchiveWorkerOperation
      Object.defineProperties(delayed, {
        workerExited: { value: physical.workerExited },
        cancel: { value: () => physical.cancel() },
      })
      return delayed
    }

    let first: MissionStore | null = createElectronMissionStore({
      userDataPath,
      readAdminRoster: async () => ['Duty Admin'],
      startArchiveVerifyWorker: delayedVerifier,
    })
    let second: MissionStore | null = null
    let firstFinalization: ReturnType<MissionStore['finalizeMission']> | null = null
    try {
      const mission = await first.createMission({ name: 'Verification epoch race mission' })
      await first.finishMission(mission.id)
      firstFinalization = first.finalizeMission(mission.id, custody)
      await proofReady

      const sealedDb = openDatabase(userDataPath, { readonly: true })
      const firstArchiveId = String(sealedDb.prepare(`SELECT id FROM mission_archives
        WHERE mission_id = ? ORDER BY request_event_rowid DESC LIMIT 1`).get(mission.id).id)
      sealedDb.close()

      await expect(first.unlockFinalizedMission({
        mission_id: mission.id,
        admin_name: 'Duty Admin',
        reason: 'A correction requires a newer immutable archive epoch.',
      })).rejects.toThrow(/verification.*complete|verified archive/iu)

      releaseProof()
      await expect(firstFinalization).resolves.toMatchObject({
        archive: { id: firstArchiveId, status: 'verified' },
      })

      await expect(first.unlockFinalizedMission({
        mission_id: mission.id,
        admin_name: 'Duty Admin',
        reason: 'A correction requires a newer immutable archive epoch.',
      })).resolves.toMatchObject({ status: 'finished' })

      second = createElectronMissionStore({ userDataPath })
      const newerFinalization = await second.finalizeMission(mission.id, custody)
      expect(newerFinalization.archive.id).not.toBe(firstArchiveId)

      const finalDb = openDatabase(userDataPath, { readonly: true })
      try {
        expect(finalDb.prepare(`SELECT status, verified_at, verification_proof_json
          FROM mission_archives WHERE id = ?`).get(firstArchiveId)).toMatchObject({
          status: 'superseded',
          verified_at: expect.any(String),
          verification_proof_json: expect.any(String),
        })
      } finally {
        finalDb.close()
      }
    } finally {
      releaseProof()
      await firstFinalization?.catch(() => undefined)
      await closeStore(second)
      second = null
      await closeStore(first)
      first = null
    }
  }, 60_000)
})
