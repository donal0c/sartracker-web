import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { canonicalJson } = require('../../electron/archive-container.cjs')
const { startArchiveCustodyOperation } = require('../../electron/archive-custody-operation-runner.cjs')
const { listCancelledArchiveLeftovers } = require('../../electron/archive-cancelled-leftovers.cjs')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Readonly<Record<string, unknown>>) => MissionStore
}

type CustodyInput = { readonly ticket: { readonly action: string }; readonly workerPath?: string }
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

/** Leaves one real encrypted copy in staging after its archive stopped before publishing. */
async function leaveCopy(code: string | undefined, settle = true) {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-leftover-'))
  temporaryDirectories.add(userDataPath)
  const store = createElectronMissionStore({
    userDataPath,
    startArchiveCustodyOperation: (input: CustodyInput) => input.ticket.action === 'publish'
      ? refuse(code) : settle ? startArchiveCustodyOperation(input) : refuse(),
  })
  const { id } = await store.createMission({ name: 'Stopped archive' })
  await store.finishMission(id)
  await expect(store.finalizeMission(id, custody)).rejects.toThrow()
  await closeStore(store)
  const [record] = withDatabase(userDataPath, (database) => database.prepare(
    "SELECT value FROM metadata WHERE key = ? OR key GLOB 'archive_custody_operation:*'").all(ACTIVE_KEY))
    .map(({ value }: { value: string }) => JSON.parse(value))
  const archives = path.join(userDataPath, 'archives')
  const copy = path.join(archives, record.temporaryRelativePath)
  expect(existsSync(copy)).toBe(true)
  return { userDataPath, missionId: id, record, archives, copy }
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
async function restart(userDataPath: string, start = startArchiveCustodyOperation) {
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
  await leftoversSettled
  return { store, actions }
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
})

type Left = Awaited<ReturnType<typeof leaveCopy>>

describe('copies left by cancelled archives [DON-477]', () => {
  it('removes a proven cancelled copy once, with an audit event', async () => {
    const { userDataPath, missionId, record, copy } = await leaveCopy('ARCHIVE_CANCELLED')
    let { store, actions } = await restart(userDataPath)
    try {
      expect(existsSync(path.dirname(copy))).toBe(false)
      expect(actions).toEqual(['leftover_cleanup'])
      expect(readEvents(userDataPath, 'mission_archive_leftover_removed')).toEqual([{
        mission_id: missionId, archive_id: record.archiveId, operation_id: record.operationId, custody_outcome: 'removed',
      }])
      await expect(store.finalizeMission(missionId, custody)).resolves.toMatchObject({ archive: { status: 'verified' } })
      await closeStore(store)
      // Each copy is read in full at most once, so later starts do no custody work for it.
      ;({ store, actions } = await restart(userDataPath))
      expect(actions).toEqual([])
      expect(readEvents(userDataPath, 'mission_archive_leftover_removed')).toHaveLength(1)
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
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_removed')).toEqual([])
      expect(readLock(left.userDataPath)).toEqual({ locked: false, fenced: false })
      await closeStore(store)
      ;({ store, actions } = await restart(left.userDataPath))
      expect(actions).toEqual([])
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('records a cancelled copy that was already gone without claiming to have removed it', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    rmSync(path.dirname(left.copy), { recursive: true })
    const { store } = await restart(left.userDataPath)
    try {
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_removed'))
        .toMatchObject([{ custody_outcome: 'source_absent' }])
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
      expect(existsSync(left.copy)).toBe(false)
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
        }
      } }
      return { found: listCancelledArchiveLeftovers(counted).length, statements, rows }
    })
    expect(count()).toEqual({ found: 1, statements: 4, rows: 2 })
    withDatabase(left.userDataPath, (database) => {
      const insert = database.prepare(`INSERT INTO mission_events
        (id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness)
        VALUES (?, ?, 'marker_added', ?, NULL, ?, 'complete')`)
      const at = new Date().toISOString()
      database.transaction(() => {
        for (let index = 0; index < 500; index += 1) insert.run(`later-${index}`, left.missionId, at, at)
      })()
    })
    expect(count()).toEqual({ found: 1, statements: 4, rows: 2 })
  }, 60_000)

  it('never touches a copy whose archive stopped for another reason', async () => {
    const left = await leaveCopy(undefined)
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).toEqual([])
      expect(existsSync(left.copy)).toBe(true)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('never touches a copy whose archive is registered', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const { store: first } = await restart(left.userDataPath, () => refuse())
    await closeStore(first)
    withDatabase(left.userDataPath, (database) => {
      const columns = database.prepare('PRAGMA table_info(mission_archives)').all() as { name: string; type: string; notnull: number }[]
      const values: Record<string, unknown> = { id: left.record.archiveId, mission_id: left.missionId }
      database.pragma('ignore_check_constraints = ON')
      database.pragma('foreign_keys = OFF')
      const required = columns.filter(({ name, notnull }) => notnull === 1 || name in values)
      database.prepare(`INSERT INTO mission_archives (${required.map(({ name }) => name).join(', ')})
        VALUES (${required.map(() => '?').join(', ')})`)
        .run(...required.map(({ name, type }) => values[name] ?? (type === 'INTEGER' ? 1 : `fixture-${name}`)))
    })
    const { store, actions } = await restart(left.userDataPath)
    try {
      expect(actions).not.toContain('leftover_cleanup')
      expect(existsSync(left.copy)).toBe(true)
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
      expect(existsSync(left.copy)).toBe(true)
      await store.finishMission(running.id)
      await closeStore(store)
      ;({ store, actions } = await restart(left.userDataPath))
      expect(actions).toEqual(['leftover_cleanup'])
      expect(existsSync(left.copy)).toBe(false)
    } finally {
      await closeStore(store)
    }
  }, 60_000)

  it('finishes at the next start, without blocking archiving, when the removal stops part-way', async () => {
    const left = await leaveCopy('ARCHIVE_CANCELLED')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('SARTRACKER_TEST_CUSTODY_FAULT', 'die-before-directory-cleanup')
    let { store } = await restart(left.userDataPath, (input: CustodyInput) => startArchiveCustodyOperation({
      ...input, workerPath: path.join(__dirname, 'fixtures/archive-custody-fault-worker.cjs'),
    }))
    try {
      vi.unstubAllEnvs()
      expect(existsSync(left.copy)).toBe(false)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_removed')).toEqual([])
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('cancelled archive'))
      expect(readLock(left.userDataPath)).toEqual({ locked: false, fenced: false })
      await closeStore(store)
      ;({ store } = await restart(left.userDataPath))
      expect(existsSync(path.dirname(left.copy))).toBe(false)
      expect(readEvents(left.userDataPath, 'mission_archive_leftover_removed'))
        .toMatchObject([{ custody_outcome: 'source_absent' }])
    } finally {
      vi.unstubAllEnvs()
      logged.mockRestore()
      await closeStore(store)
    }
  }, 60_000)
})
