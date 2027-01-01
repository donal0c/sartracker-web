'use strict'

const {
  TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX,
  hasOtherArchiveCustodyClaim,
  parseJournalValue,
  readExactArchiveRequestDetails,
} = require('./archive-custody-journal.cjs')
const { deriveArchiveLifecycleEventId } = require('./mission-finalization-boundary.cjs')

const LEFTOVER_EVENT_KIND = 'cancelled-leftover'
const LEFTOVER_FAILURE_EVENT_KIND = 'cancelled-leftover-failed'

/** Returns the one audit identity that records what happened to a cancelled archive's copy. */
function deriveLeftoverEventId(archiveId) {
  return deriveArchiveLifecycleEventId(archiveId, LEFTOVER_EVENT_KIND)
}

/** Reads the first archive failure recorded after one exact request. */
function readRequestFailure(db, terminal) {
  const row = db.prepare(`SELECT details_json FROM mission_events
    WHERE +mission_id = ? AND rowid > ? AND event_type = 'mission_archive_failed'
    ORDER BY rowid LIMIT 1`).get(terminal.missionId, terminal.requestEventRowid)
  try {
    return row === undefined ? null : JSON.parse(row.details_json)
  } catch {
    return null
  }
}

/** Lists the records of archives that stopped and kept their copy. Nothing is proven about them yet. */
function listRetainedCopyKeys(db) {
  return db.prepare(`SELECT key FROM metadata WHERE key GLOB ?
    AND value LIKE '%"state":"staging_retained"%'`).all(TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX + '*')
    .map(({ key }) => key)
}

/**
 * Reads one copy only if it provably belongs to a cancelled archive that was never registered.
 *
 * Damaged history, other causes and copies already dealt with return null, so nothing uncertain is
 * ever offered for clearing. Call it immediately before clearing, never ahead of other custody work.
 */
function readCancelledArchiveLeftover(db, key) {
  const value = db.prepare('SELECT value FROM metadata WHERE key = ?').get(key)?.value
  let terminal
  try {
    terminal = parseJournalValue(value, 'terminal')
  } catch {
    return null
  }
  if (key !== TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX + terminal.operationId
    || terminal.state !== 'staging_retained'
    || db.prepare('SELECT 1 FROM mission_events WHERE id = ?')
      .get(deriveLeftoverEventId(terminal.archiveId)) !== undefined
    || isArchiveRegistered(db, terminal)
    // The checks for competing claims mean nothing unless the recorded request is the real one.
    || readExactArchiveRequestDetails(db, { ...terminal, requestedAt: terminal.fenceRequestedAt }) === null) return null
  const failure = readRequestFailure(db, terminal)
  return failure?.error_code === 'ARCHIVE_CANCELLED'
    && failure.custody_outcome === 'staging_retained'
    && failure.operation_id === terminal.operationId
    && failure.archive_id === terminal.archiveId
    && !hasOtherArchiveCustodyClaim(
      db, terminal.requestEventId, terminal.missionId, terminal.fenceRequestedAt, terminal)
    ? terminal
    : null
}

/** Returns whether any registered archive claims this request, operation, identity or file name. */
function isArchiveRegistered(db, terminal) {
  return db.prepare(`SELECT 1 FROM mission_archives
    WHERE id = ? OR creation_operation_id = ? OR relative_path = ? OR request_event_id = ?`)
    .get(terminal.archiveId, terminal.operationId, terminal.finalRelativePath, terminal.requestEventId) !== undefined
}

/**
 * Creates the one background pass that clears cancelled archive copies after startup.
 *
 * A copy whose check ends is recorded and then skipped. A copy that cannot be cleared is recorded
 * once, does not hold up the others and is tried again at the next start. A pass never starts while
 * a mission is running, and a stopped pass resumes at the next start.
 *
 * @param {object} input
 * @param {object} input.db main mission database connection.
 * @param {object} input.archiveCustodyJournal owner of the custody checks and clearing.
 * @param {(callback: () => unknown) => Promise<unknown>} input.runWrite runs one short transaction
 *   without blocking the app while another connection is writing.
 * @param {(eventId: string, missionId: string, eventType: string, details: object) => void} input.insertEvent
 */
function createCancelledArchiveLeftoverCleanup({ db, archiveCustodyJournal, runWrite, insertEvent }) {
  let active = null
  let controller = null

  /** Checks and clears one copy, then records what happened to it. */
  async function clear(terminal, signal) {
    const details = { archive_id: terminal.archiveId, operation_id: terminal.operationId }
    let outcome
    try {
      outcome = await archiveCustodyJournal.emptyRetainedStaging({ terminal, signal })
    } catch (error) {
      if (signal.aborted) return
      const code = readFailureCode(error)
      reportFailure(code)
      const eventId = deriveArchiveLifecycleEventId(terminal.archiveId, LEFTOVER_FAILURE_EVENT_KIND)
      await runWrite(() => {
        if (db.prepare('SELECT 1 FROM mission_events WHERE id = ?').get(eventId) !== undefined) return
        insertEvent(eventId, terminal.missionId, 'mission_archive_leftover_failed', { ...details, error_code: code })
      })
      return
    }
    await runWrite(() => insertEvent(
      deriveLeftoverEventId(terminal.archiveId),
      terminal.missionId,
      outcome === 'emptied' || outcome === 'source_absent'
        ? 'mission_archive_leftover_cleared' : 'mission_archive_leftover_kept',
      { ...details, custody_outcome: outcome },
    ))
  }

  /** Clears each copy in turn until none is left or the pass is stopped. */
  async function run(signal) {
    if (db.prepare("SELECT 1 FROM missions WHERE status IN ('active', 'paused') LIMIT 1").get() !== undefined) return
    for (const key of listRetainedCopyKeys(db)) {
      if (signal.aborted) return
      try {
        // Proven here, not for the whole list up front: a claim can arrive while another copy is checked.
        const terminal = readCancelledArchiveLeftover(db, key)
        if (terminal !== null) await clear(terminal, signal)
      } catch (error) {
        // The database could not be read or written. The next start finds the copy, or its absence, again.
        if (!signal.aborted) reportFailure(readFailureCode(error))
      }
    }
  }

  return Object.freeze({
    /** Starts the pass once and returns when it has ended, however it ended. */
    start() {
      if (active !== null) return active
      controller = new AbortController()
      const { signal } = controller
      active = run(signal).catch((error) => {
        if (!signal.aborted) reportFailure(readFailureCode(error))
      }).finally(() => {
        active = null
        controller = null
      })
      return active
    },
    /** Stops the pass and returns its completion, or null when nothing is running. */
    stop() {
      controller?.abort()
      return active
    },
    /** Returns whether the pass still owns custody work. */
    isActive: () => active !== null,
  })
}

/** Returns a stable code for one failure, without file paths or other system details. */
function readFailureCode(error) {
  return typeof error?.code === 'string' && /^(?:ARCHIVE|SQLITE)_[A-Z0-9_]{1,100}$/u.test(error.code)
    ? error.code : 'ARCHIVE_CUSTODY_OPERATION_FAILED'
}

/** Logs one failure for support. */
function reportFailure(code) {
  console.error(`A copy left by a cancelled archive could not be cleared or recorded (${code}). It will be tried again at the next start.`)
}

module.exports = { createCancelledArchiveLeftoverCleanup, listRetainedCopyKeys, readCancelledArchiveLeftover }
