'use strict'

const {
  TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX,
  parseJournalValue,
} = require('./archive-custody-journal.cjs')
const { deriveArchiveLifecycleEventId } = require('./mission-finalization-boundary.cjs')

const LEFTOVER_EVENT_KIND = 'cancelled-leftover'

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

/**
 * Lists copies proven to belong to a cancelled archive that was never registered.
 *
 * Damaged history, other causes and copies already dealt with are left out, so nothing uncertain
 * is ever offered for removal.
 */
function listCancelledArchiveLeftovers(db) {
  const rows = db.prepare(`SELECT key, value FROM metadata WHERE key GLOB ?
    AND value LIKE '%"state":"staging_retained"%'`).all(TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX + '*')
  return rows.flatMap(({ key, value }) => {
    let terminal
    try {
      terminal = parseJournalValue(value, 'terminal')
    } catch {
      return []
    }
    if (key !== TERMINAL_ARCHIVE_CUSTODY_JOURNAL_PREFIX + terminal.operationId
      || terminal.state !== 'staging_retained'
      || db.prepare('SELECT 1 FROM mission_events WHERE id = ?')
        .get(deriveLeftoverEventId(terminal.archiveId)) !== undefined
      || isArchiveRegistered(db, terminal)) return []
    const failure = readRequestFailure(db, terminal)
    return failure?.error_code === 'ARCHIVE_CANCELLED'
      && failure.custody_outcome === 'staging_retained'
      && failure.operation_id === terminal.operationId
      && failure.archive_id === terminal.archiveId
      ? [terminal]
      : []
  })
}

/** Returns whether any registered archive claims this operation, identity or file name. */
function isArchiveRegistered(db, terminal) {
  return db.prepare(`SELECT 1 FROM mission_archives
    WHERE id = ? OR creation_operation_id = ? OR relative_path = ?`)
    .get(terminal.archiveId, terminal.operationId, terminal.finalRelativePath) !== undefined
}

/**
 * Creates the one background pass that clears cancelled archive copies after startup.
 *
 * Each copy is read in full at most once: its outcome is recorded and it is then skipped. A pass
 * never starts while a mission is running, and a stopped pass resumes at the next start.
 */
function createCancelledArchiveLeftoverCleanup({ db, archiveCustodyJournal, recordOutcome }) {
  let active = null
  let controller = null

  /** Checks and clears each copy in turn. */
  async function run(signal) {
    if (db.prepare("SELECT 1 FROM missions WHERE status IN ('active', 'paused') LIMIT 1").get() !== undefined) return
    for (const terminal of listCancelledArchiveLeftovers(db)) {
      const outcome = await archiveCustodyJournal.removeRetainedStaging({ terminal, signal })
      db.transaction(() => recordOutcome({
        eventId: deriveLeftoverEventId(terminal.archiveId),
        terminal,
        outcome,
        removed: outcome === 'removed' || outcome === 'source_absent',
      })).immediate()
    }
  }

  return Object.freeze({
    /** Starts the pass once and returns when it has ended, however it ended. */
    start() {
      if (active !== null) return active
      controller = new AbortController()
      const { signal } = controller
      active = run(signal).catch((error) => {
        if (signal.aborted) return
        const code = typeof error?.code === 'string' ? error.code : 'ARCHIVE_CUSTODY_OPERATION_FAILED'
        console.error(`A copy left by a cancelled archive could not be cleared (${code}). It will be tried again at the next start.`)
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

module.exports = { createCancelledArchiveLeftoverCleanup, listCancelledArchiveLeftovers }
