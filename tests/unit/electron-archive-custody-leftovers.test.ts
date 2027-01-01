import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { canonicalJson } = require('../../electron/archive-container.cjs')
const { startArchiveCustodyOperation } = require('../../electron/archive-custody-operation-runner.cjs')
const { listRetainedCopyKeys, readCancelledArchiveLeftover } = require('../../electron/archive-cancelled-leftovers.cjs')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Readonly<Record<string, unknown>>) => MissionStore
}

type CustodyInput = {
  readonly ticket: { readonly action: string; readonly stagingRelativePath: string }
  readonly signal?: AbortSignal
  readonly workerPath?: string
}
interface MissionStore {
  readonly createMission: (input: Readonly<Record<string, unknown>>) => Promise<{ readonly id: string }>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly finalizeMission: (missionId: string, credentials: typeof custody) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const ACTIVE_KEY = 'archive_custody_active_operation'
const BLOCKER_KEY = 'archive_custody_blocking_conflict'
const FAILURE_KEY = 'archive_custody_recovery_failure'
const custody = Object.freeze({
  passphrase: 'Four calm words 2026!',
  recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
})
const temporaryDirectories = new Set<string>()

afterEach(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
  temporaryDirectories.clear()
})

/** Runs one direct inspection or fixture edit against the closed or idle mission database. */
function withDatabase<T>(userDataPath: string, execute: (database: InstanceType<typeof Database>) => T): T {
  const database = new Database(path.join(userDataPath, 'mission-store.sqlite'))
  try { return execute(database) } finally { database.close() }
}

/** Closes one store after its owned workers have ended. */
async function closeStore(store: MissionStore) {
  await store.prepareClose()
  store.close()
}

/** Refuses one custody step, as a cancelled or stopped worker would. */
function refuse(code?: string) {
  return Object.assign(Promise.reject(Object.assign(new Error('simulated stop'), code === undefined ? {} : { code })), {
    workerExited: Promise.resolve(), cancel: () => undefined,
  })
}

/** Leaves real encrypted copies in staging after their archives stopped before publishing. */
async function leaveCopy(code: string | undefined, settle = true, count = 1) {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-leftover-'))
  temporaryDirectories.add(userDataPath)
  const store = createElectronMissionStore({
    userDataPath,
    startArchiveCustodyOperation: (input: CustodyInput) => input.ticket.action === 'publish'
      ? refuse(code) : settle ? startArchiveCustodyOperation(input) : refuse(),
  })
  const { id } = await store.createMission({ name: 'Stopped archive' })
  await store.finishMission(id)
  for (let index = 0; index < count; index += 1) {
    await expect(store.finalizeMission(id, custody)).rejects.toThrow()
  }
  await closeStore(store)
  const records = withDatabase(userDataPath, (database) => database.prepare(
    "SELECT value FROM metadata WHERE key = ? OR key GLOB 'archive_custody_operation:*'").all(ACTIVE_KEY))
    .map(({ value }: { value: string }) => JSON.parse(value))
  const archives = path.join(userDataPath, 'archives')
  const copies = records.map((record: { temporaryRelativePath: string }) => path.join(archives, record.temporaryRelativePath))
  expect(copies.map((copy: string) => existsSync(copy))).toEqual(Array(count).fill(true))
  return { userDataPath, missionId: id, record: records[0], records, archives, copy: copies[0] as string, copies: copies as string[] }
}

/** Stores the exact lock that versions before the cancel fix wrote for an unpublished archive. */
async function lockAsEarlierVersion(lastErrorCode = 'quarantine_staging_only') {
  const left = await leaveCopy('ARCHIVE_CANCELLED', false)
  withDatabase(left.userDataPath, (database) => database.transaction(() => {
    const { operationId, archiveId, missionId } = left.record
    const settledAt = new Date().toISOString()
    const terminal = { ...left.record, revision: 4, state: 'conflict', updatedAt: settledAt, settledAt, lastErrorCode }
    const insert = database.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)')
    insert.run(`archive_custody_operation:${operationId}`, canonicalJson(terminal))
    insert.run(BLOCKER_KEY, canonicalJson({
      version: 1, operationId, archiveId, missionId, errorCode: lastErrorCode, observedAt: settledAt,
    }))
    insert.run(FAILURE_KEY, 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED')
    database.prepare('DELETE FROM metadata WHERE key = ?').run(ACTIVE_KEY)
  })())
  return left
}

/** Opens the store, waits for startup recovery and leftover cleanup to end, and reports the custody steps it ran. */
async function restart(
  userDataPath: string,
  start = startArchiveCustodyOperation,
  during: (store: MissionStore) => Promise<unknown> = async () => undefined,
) {
  const actions: string[] = []
  let settled = () => {}
  const leftoversSettled = new Promise<void>((resolve) => { settled = resolve })
  const store = createElectronMissionStore({
    userDataPath,
    startArchiveCustodyOperation: (input: CustodyInput) => {
      actions.push(input.ticket.action)
      return start(input)
    },
    onArchiveLeftoverCleanupSettled: () => settled(),
  })
  await during(store)
  await leftoversSettled
  return { store, actions }
}

/** Runs one custody step in the real worker with the fault chosen through the environment. */
function startWithFaultWorker(input: CustodyInput) {
  return startArchiveCustodyOperation({
    ...input, workerPath: path.join(__dirname, 'fixtures/archive-custody-fault-worker.cjs'),
  })
}

/** Reads the contents of every file below the archive folder, wherever a copy may have been moved. */
function readArchiveFiles(archives: string) {
  return readdirSync(archives, { recursive: true }).map((name) => path.join(archives, String(name)))
    .filter((candidate) => statSync(candidate).isFile()).map((file) => readFileSync(file, 'utf8'))
}

/** Lists the audit events of one kind with their details. */
function readEvents(userDataPath: string, eventType: string) {
  return withDatabase(userDataPath, (database) => database.prepare(
    'SELECT mission_id, details_json FROM mission_events WHERE event_type = ?').all(eventType))
    .map(({ mission_id, details_json }: { mission_id: string; details_json: string }) => ({
      mission_id, ...JSON.parse(details_json),
    }))
}

/** Reads whether archiving is still locked, and whether a request is still fenced. */
function readLock(userDataPath: string) {
  return withDatabase(userDataPath, (database) => ({
    locked: database.prepare('SELECT 1 FROM metadata WHERE key IN (?, ?)').all(BLOCKER_KEY, FAILURE_KEY).length > 0,
    fenced: database.prepare('SELECT 1 FROM mission_finalization_fences').all().length > 0,
  }))
}

describe('archive locks left by earlier versions [DON-477]', () => {
  it('releases a proven unpublished archive, keeps its copy and lets the mission be archived', async () => {
    const { userDataPath, missionId, record, copy } = await lockAsEarlierVersion()
    const before = readFileSync(copy)
    let { store } = await restart(userDataPath)
    try {
      expect(readLock(userDataPath)).toEqual({ locked: false, fenced: false })
      expect(readFileSync(copy).equals(before)).toBe(true)
      expect(readEvents(userDataPath, 'mission_archive_failed')).toMatchObject([{
        mission_id: missionId, archive_id: record.archiveId, custody_outcome: 'staging_retained',
        // The old lock did not record why the archive stopped, so no reason is invented.
        error_code: 'ARCHIVE_CREATE_INTERRUPTED',
      }])
      expect(readEvents(userDataPath, 'mission_archive_lock_released')).toEqual([{
        mission_id: missionId, archive_id: record.archiveId, operation_id: record.operationId,
        released_error_code: 'quarantine_staging_only', custody_outcome: 'staging_retained',
      }])
      await expect(store.finalizeMission(missionId, custody)).resolves.toMatchObject({ archive: { status: 'verified' } })
      await closeStore(store)
      ;({ store } = await restart(userDataPath))
      expect(readEvents(userDataPath, 'mission_archive_lock_released')).toHaveLength(1)
      expect(existsSync(copy)).toBe(true)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['the copy was changed', 'quarantine_staging_only', ({ copy }: Left) => {
      writeFileSync(copy, Buffer.alloc(statSync(copy).size, 1))
    }],
    ['the copy moved to the published name', 'quarantine_staging_only', ({ copy, archives, record }: Left) => {
      renameSync(copy, path.join(archives, record.finalRelativePath))
    }],
    ['the copy is gone', 'quarantine_staging_only', ({ copy }: Left) => { unlinkSync(copy) }],
    ['another file is beside the copy', 'quarantine_staging_only', ({ copy }: Left) => {
      writeFileSync(path.join(path.dirname(copy), 'unexpected'), 'x')
    }],
    ['the lock has another cause', 'quarantine_changed', () => undefined],
  ] as const)('stays locked and moves nothing when %s', async (_reason, code, change) => {
    const left = await lockAsEarlierVersion(code)
    change(left)
    const listFiles = () => readdirSync(left.archives, { recursive: true }).map(String).sort()
    const files = listFiles()
    const { store } = await restart(left.userDataPath)
    try {
      expect(readLock(left.userDataPath)).toEqual({ locked: true, fenced: true })
      expect(listFiles()).toEqual(files)
      expect(readEvents(left.userDataPath, 'mission_archive_lock_released')).toEqual([])
      await expect(store.finalizeMission(left.missionId, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('stays locked, and still answers, when the active archive record beside the lock is unreadable', async () => {
    const left = await lockAsEarlierVersion()
    withDatabase(left.userDataPath, (database) => database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)')
      .run(ACTIVE_KEY, '{not json'))
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).toEqual([])
      expect(readLock(left.userDataPath)).toEqual({ locked: true, fenced: true })
      await expect(store.finalizeMission(left.missionId, custody)).rejects.toMatchObject({
        code: 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
      })
    } finally {
      await closeStore(store)
    }
  }, 60_000)
})

type Left = Awaited<ReturnType<typeof leaveCopy>>

/** Registers an archive that shares only the given fields with a cancelled one, through its own connection. */
function claimInRegistry(left: Left, claim: Record<string, unknown>) {
  withDatabase(left.userDataPath, (database) => {
    const columns = database.prepare('PRAGMA table_info(mission_archives)').all() as { name: string; type: string; notnull: number }[]
    const values: Record<string, unknown> = { mission_id: left.missionId, ...claim }
    database.pragma('ignore_check_constraints = ON')
    database.pragma('foreign_keys = OFF')
    const required = columns.filter(({ name, notnull }) => notnull === 1 || name in values)
    database.prepare(`INSERT INTO mission_archives (${required.map(({ name }) => name).join(', ')})
      VALUES (${required.map(() => '?').join(', ')})`)
      .run(...required.map(({ name, type }) => values[name] ?? (type === 'INTEGER' ? 1 : `fixture-${name}`)))
  })
}

describe('copies left by cancelled archives [DON-477]', () => {
  it('clears a proven cancelled copy once, with an audit event', async () => {
    const { userDataPath, missionId, record, copy } = await leaveCopy('ARCHIVE_CANCELLED')
    let { store, actions } = await restart(userDataPath)
    try {
      expect(statSync(copy).size).toBe(0)
      expect(actions).toEqual(['leftover_cleanup'])
      expect(readEvents(userDataPath, 'mission_archive_leftover_cleared')).toEqual([{
        mission_id: missionId, archive_id: record.archiveId, operation_id: record.operationId, custody_outcome: 'emptied',
      }])
      await expect(store.finalizeMission(missionId, custody)).resolves.toMatchObject({ archive: { status: 'verified' } })
      await closeStore(store)
      // Each copy is read in full at most once, so later starts do no custody work for it.
      ;({ store, actions } = await restart(userDataPath))
      expect(actions).toEqual([])
      expect(readEvents(userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(1)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['was changed', 'changed', ({ copy }: Left) => {
      const { atime, mtime, size } = statSync(copy)
      writeFileSync(copy, Buffer.alloc(size, 1))
      utimesSync(copy, atime, mtime)
    }],
    ['has another file beside it', 'changed', ({ copy }: Left) => {
      writeFileSync(path.join(path.dirname(copy), 'unexpected'), 'x')
    }],
    ['has a second name', 'not_regular', ({ copy, archives }: Left) => { linkSync(copy, path.join(archives, 'second')) }],
    ['shares its published name with a file', 'unexpected_final', ({ archives, record }: Left) => {
      writeFileSync(path.join(archives, record.finalRelativePath), 'x')
    }],
  ] as const)('keeps a cancelled copy that %s and says so once', async (_state, outcome, change) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    change(left)
    const before = readFileSync(left.copy)
    let { store, actions } = await restart(left.userDataPath)
    try {
      expect(readFileSync(left.copy).equals(before)).toBe(true)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toMatchObject([{ custody_outcome: outcome }])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      expect(readLock(left.userDataPath)).toEqual({ locked: false, fenced: false })
      await closeStore(store)
      ;({ store, actions } = await restart(left.userDataPath))
      expect(actions).toEqual([])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('keeps a cancelled copy that is rewritten while it is being checked', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'rewrite-same-size-during-hash')
    const { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      expect(statSync(left.copy).size).toBeGreaterThan(0)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toMatchObject([{ custody_outcome: 'changed' }])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['a file', 'replace-staging-after-last-hash', 'unrelated file', 'changed'],
    ['an empty file', 'empty-staging-after-last-hash', '', 'not_regular'],
  ])('keeps %s that replaces a cancelled copy after it was read', async (_kind, fault, contents, outcome) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', fault)
    const { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      expect(readFileSync(left.copy, 'utf8')).toBe(contents)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toMatchObject([{ custody_outcome: outcome }])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await closeStore(store)
    }
  }, 60_000)

  it('never destroys a file that takes the place of the copy at the last instant', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'replace-staging-at-destruction')
    const { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      // Only the proven copy's own bytes are gone, wherever that file was moved.
      expect(readArchiveFiles(left.archives).sort()).toEqual(['', 'unrelated file'])
      expect(readFileSync(left.copy, 'utf8')).toBe('unrelated file')
    } finally {
      vi.unstubAllEnvs()
      await closeStore(store)
    }
  }, 60_000)

  it.each(['folder', 'inspection', 'open', 'recheck'])(
    'clears an unchanged copy at the next start after one failed drive read (%s)', async (step) => {
      const left = await leaveCopy('ARCHIVE_CANCELLED')
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', `fail-one-staging-${step}`)
      let { store } = await restart(left.userDataPath, startWithFaultWorker)
      try {
        vi.unstubAllEnvs()
        expect(statSync(left.copy).size).toBeGreaterThan(0)
        // A drive that could not be read says nothing about the copy, so no mismatch is claimed.
        expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toEqual([])
        expect(readEvents(left.userDataPath, 'mission_archive_leftover_failed')).toHaveLength(1)
        await closeStore(store)
        ;({ store } = await restart(left.userDataPath))
        expect(statSync(left.copy).size).toBe(0)
        expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toMatchObject([{ custody_outcome: 'emptied' }])
      } finally {
        vi.unstubAllEnvs()
        logged.mockRestore()
        await closeStore(store)
      }
    }, 60_000)

  it('records a copy that cannot be cleared once, and still clears the others', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED', true, 2)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let failing: string | undefined
    const start = (input: CustodyInput) => {
      failing ??= input.ticket.stagingRelativePath
      return input.ticket.stagingRelativePath === failing ? refuse('EIO') : startArchiveCustodyOperation(input)
    }
    let { store } = await restart(left.userDataPath, start)
    try {
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath, start))
      expect(left.copies.filter((copy) => statSync(copy).size > 0)).toEqual([path.join(left.archives, failing as string)])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(1)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_failed')).toMatchObject([{
        mission_id: left.missionId, error_code: 'ARCHIVE_CUSTODY_OPERATION_FAILED',
      }])
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath))
      expect(left.copies.filter((copy) => statSync(copy).size > 0)).toEqual([])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(2)
    } finally {
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)

  it('stops when a mission starts and leaves the remaining copies for the next start', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED', true, 2)
    let checking = () => {}
    const checkStarted = new Promise<void>((resolve) => { checking = resolve })
    let missionStarted = () => {}
    const running = new Promise<void>((resolve) => { missionStarted = resolve })
    /** Holds each check until the mission runs, then finishes it unless it was cancelled. */
    const start = (input: CustodyInput) => {
      checking()
      const checked = running.then(() => {
        if (input.signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'ARCHIVE_CANCELLED' })
        return startArchiveCustodyOperation(input)
      })
      return Object.assign(checked, { workerExited: checked.then(() => undefined, () => undefined), cancel: () => undefined })
    }
    const { store, actions } = await restart(left.userDataPath, start, async (opened) => {
      await checkStarted
      await opened.createMission({ name: 'Live callout' })
      missionStarted()
    })
    try {
      expect(actions).toEqual(['leftover_cleanup'])
      expect(left.copies.every((copy) => statSync(copy).size > 0)).toBe(true)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_failed')).toEqual([])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('waits for another database writer without freezing the app', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const other = new Database(path.join(left.userDataPath, 'mission-store.sqlite'))
    let longestGap = 0
    let last = performance.now()
    const heartbeat = setInterval(() => {
      longestGap = Math.max(longestGap, performance.now() - last)
      last = performance.now()
    }, 10)
    const start = (input: CustodyInput) => {
      const operation = startArchiveCustodyOperation(input)
      other.exec('BEGIN IMMEDIATE')
      void operation.workerExited.then(() => setTimeout(() => other.exec('ROLLBACK'), 300))
      return operation
    }
    const { store } = await restart(left.userDataPath, start)
    clearInterval(heartbeat)
    try {
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(1)
      expect(longestGap).toBeLessThan(2_000)
    } finally {
      other.close()
      await closeStore(store)
    }
  }, 60_000)

  it('records a cancelled copy that was already gone without claiming to have cleared it', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    rmSync(path.dirname(left.copy), { recursive: true })
    const { store } = await restart(left.userDataPath)
    try {
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared'))
        .toMatchObject([{ custody_outcome: 'source_absent' }])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('does not report a copy that was renamed inside its folder as gone', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const renamed = path.join(path.dirname(left.copy), 'renamed')
    renameSync(left.copy, renamed)
    const { store } = await restart(left.userDataPath)
    try {
      expect(statSync(renamed).size).toBeGreaterThan(0)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toMatchObject([{ custody_outcome: 'changed' }])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('clears a cancelled copy after its mission was archived, without disturbing that archive', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const start = (input: CustodyInput) => input.ticket.action === 'leftover_cleanup'
      ? refuse() : startArchiveCustodyOperation(input)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let { store } = await restart(left.userDataPath, start)
    logged.mockRestore()
    try {
      const { archive } = await store.finalizeMission(left.missionId, custody) as { archive: { id: string } }
      const sealed = path.join(left.archives, `${archive.id}.sararch`)
      const bytes = readFileSync(sealed)
      /** Reads the registered archive and the mission it protects. */
      const readArchive = () => withDatabase(left.userDataPath, (database) => ({
        archive: database.prepare('SELECT * FROM mission_archives').all()
          // Every start already re-dates its own file availability check.
          .map((row: Record<string, unknown>) => ({ ...row, last_reconciled_at: null })),
        mission: database.prepare('SELECT * FROM missions').all(),
      }))
      const registered = readArchive()
      expect(registered.archive).toMatchObject([{ id: archive.id, status: 'verified' }])
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath))
      expect(statSync(left.copy).size).toBe(0)
      expect(readFileSync(sealed).equals(bytes)).toBe(true)
      expect(readArchive()).toEqual(registered)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('runs a fixed number of queries per copy at startup, whatever the mission size', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    /** Counts the statements run and the rows returned while listing removable copies. */
    const count = () => withDatabase(left.userDataPath, (database) => {
      let statements = 0
      let rows = 0
      const counted = { prepare: (sql: string) => {
        const statement = database.prepare(sql)
        return {
          get: (...values: unknown[]) => { statements += 1; const row = statement.get(...values); rows += row === undefined ? 0 : 1; return row },
          all: (...values: unknown[]) => { statements += 1; const found = statement.all(...values); rows += found.length; return found },
          iterate: (...values: unknown[]) => { statements += 1; const found = statement.all(...values); rows += found.length; return found },
        }
      } }
      return { found: listRetainedCopyKeys(counted).filter((key: string) => readCancelledArchiveLeftover(counted, key) !== null).length, statements, rows }
    })
    expect(count()).toEqual({ found: 1, statements: 7, rows: 5 })
    withDatabase(left.userDataPath, (database) => {
      const insert = database.prepare(`INSERT INTO mission_events
        (id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness)
        VALUES (?, ?, 'marker_added', ?, NULL, ?, 'complete')`)
      const at = new Date().toISOString()
      database.transaction(() => {
        for (let index = 0; index < 500; index += 1) insert.run(`later-${index}`, left.missionId, at, at)
      })()
    })
    expect(count()).toEqual({ found: 1, statements: 7, rows: 5 })
  }, 60_000)

  it('never touches a copy whose archive stopped for another reason', async () => {
    const left = await leaveCopy(undefined)
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).toEqual([])
      expect(statSync(left.copy).size).toBeGreaterThan(0)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['archive identity', 'id', 'archiveId'],
    ['operation', 'creation_operation_id', 'operationId'],
    ['file name', 'relative_path', 'finalRelativePath'],
    ['original request', 'request_event_id', 'requestEventId'],
  ])('never touches a copy when a registered archive claims its %s', async (_claim, column, field) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const { store: first } = await restart(left.userDataPath, () => refuse())
    await closeStore(first)
    claimInRegistry(left, { [column]: left.record[field] })
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).not.toContain('leftover_cleanup')
      expect(statSync(left.copy).size).toBeGreaterThan(0)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('never touches a copy when another archive record claims its original request', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    withDatabase(left.userDataPath, (database) => {
      const key = `archive_custody_operation:${left.record.operationId}`
      const { value } = database.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string }
      const operationId = '11111111-1111-4111-8111-111111111111'
      const archiveId = '22222222-2222-4222-8222-222222222222'
      database.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(
        `archive_custody_operation:${operationId}`,
        value.replaceAll(left.record.operationId, operationId).replaceAll(left.record.archiveId, archiveId),
      )
    })
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).not.toContain('leftover_cleanup')
      expect(statSync(left.copy).size).toBeGreaterThan(0)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['original request', 'request_event_id', 'requestEventId'],
    ['operation', 'creation_operation_id', 'operationId'],
  ])('keeps a waiting copy when its %s is claimed while another copy is checked', async (_claim, column, field) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED', true, 2)
    const contents = new Map(left.copies.map((copy) => [copy, readFileSync(copy)]))
    let waiting: string | undefined
    const { store, actions } = await restart(left.userDataPath, (input) => {
      const operation = startArchiveCustodyOperation(input)
      if (waiting === undefined) {
        const index = left.copies.findIndex((copy) => !copy.endsWith(input.ticket.stagingRelativePath))
        waiting = left.copies[index] as string
        claimInRegistry(left, { [column]: left.records[index][field] })
      }
      return operation
    })
    try {
      expect(actions).toEqual(['leftover_cleanup'])
      expect(readFileSync(waiting as string).equals(contents.get(waiting as string) as Buffer)).toBe(true)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(1)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['request identity', 'requestEventId', '11111111-1111-4111-8111-111111111111', true],
    ['request position', 'requestEventRowid', 1, false],
    ['request time', 'fenceRequestedAt', '2020-01-01T00:00:00.000Z', false],
  ])('never touches a copy whose record has the wrong %s', async (_kind, field, wrong, claimed) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const before = readFileSync(left.copy)
    withDatabase(left.userDataPath, (database) => database.prepare('UPDATE metadata SET value = ? WHERE key = ?')
      .run(canonicalJson({ ...left.record, [field]: wrong }), `archive_custody_operation:${left.record.operationId}`))
    if (claimed) claimInRegistry(left, { request_event_id: left.record.requestEventId })
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).not.toContain('leftover_cleanup')
      expect(readFileSync(left.copy).equals(before)).toBe(true)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('waits for the next start while a mission is running', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const { store: first } = await restart(left.userDataPath, () => refuse())
    const running = await first.createMission({ name: 'Live callout' })
    await closeStore(first)
    let { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).toEqual([])
      expect(statSync(left.copy).size).toBeGreaterThan(0)
      await store.finishMission(running.id)
      await closeStore(store)
      ;({ store, actions } = await restart(left.userDataPath))
      expect(actions).toEqual(['leftover_cleanup'])
      expect(statSync(left.copy).size).toBe(0)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('never reports a surviving copy as cleared after a stop and a recreated folder', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-before-destruction')
    let { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      vi.unstubAllEnvs()
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      await closeStore(store)
      // Another program puts back the original folder, if it is missing, before the next start.
      mkdirSync(path.dirname(left.copy), { recursive: true, mode: 0o700 })
      ;({ store } = await restart(left.userDataPath))
      expect(readArchiveFiles(left.archives).join('')).toBe('')
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)

  it('clears the copy at the next start when clearing stops just before the copy is emptied', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-before-destruction')
    let { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      vi.unstubAllEnvs()
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath))
      expect(statSync(left.copy).size).toBe(0)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toMatchObject([{ custody_outcome: 'emptied' }])
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)

  it('finishes at the next start, without blocking archiving, when clearing stops before it is recorded', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-after-emptying')
    let { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      vi.unstubAllEnvs()
      expect(statSync(left.copy).size).toBe(0)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('cancelled archive'))
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_failed')).toHaveLength(1)
      expect(readLock(left.userDataPath)).toEqual({ locked: false, fenced: false })
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath))
      expect(statSync(left.copy).size).toBe(0)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared'))
        .toMatchObject([{ custody_outcome: 'emptied' }])
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)

  it.each([
    ['just before the emptied file is opened', 'rewrite-staging-before-write-open'],
    ['while the emptied file is being saved', 'rewrite-staging-during-directory-sync'],
  ])('never reports a copy as cleared when its bytes return %s', async (_moment, fault) => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-after-emptying')
    let { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      expect(statSync(left.copy).size).toBe(0)
      const { ino } = statSync(left.copy)
      await closeStore(store)
      vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', fault)
      ;({ store } = await restart(left.userDataPath, startWithFaultWorker))
      expect(readFileSync(left.copy, 'utf8')).toBe('unrelated file')
      expect(statSync(left.copy).ino).toBe(ino)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toMatchObject([{ custody_outcome: 'changed' }])
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)

  it('reports an emptied copy as kept when another file has appeared in its folder', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-after-emptying')
    let { store } = await restart(left.userDataPath, startWithFaultWorker)
    try {
      vi.unstubAllEnvs()
      await closeStore(store)
      const other = path.join(path.dirname(left.copy), 'other-file')
      writeFileSync(other, 'unrelated file')
      ;({ store } = await restart(left.userDataPath))
      expect(readFileSync(other, 'utf8')).toBe('unrelated file')
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_cleared')).toEqual([])
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_kept')).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)
})
