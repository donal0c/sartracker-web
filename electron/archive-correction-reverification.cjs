'use strict'

const fs = require('node:fs')
const path = require('node:path')

const { enumerateArchiveAttachments, readArchiveAttachmentReferenceLedger } = require('./archive-attachments.cjs')
const {
  hasCorrectionAttachmentCustody,
  readCorrectionAttachmentNameDigest,
} = require('./archive-correction-custody.cjs')
const { readPathState } = require('./archive-correction-directory-capability.cjs')
const { assertCorrectionCanBeArchivedAgain } = require('./archive-correction-rearchive-limit.cjs')
const {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  matchesRestoredReferences,
  parseBoundedMissionEventDetails,
} = require('./archive-correction-unlock-event.cjs')
const { deriveArchiveLifecycleEventId } = require('./mission-finalization-boundary.cjs')
const { readMissionLiveReviewStorageState } = require('./mission-live-review-access.cjs')

const RECOVERY_KEY = 'archive_correction_attachment_recovery_failure'
const SUBJECT_KEY = 'archive_correction_commit_unverified_subject'
const COMMIT_UNVERIFIED = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'

/**
 * Reports whether a stored block could be the one that earlier versions left because they
 * could not read an unlock record above 64 KiB. Reads sizes only, so startup stays quick.
 */
function mayRecheckCorrectionCommit(db) {
  return isEarlierVersionBlock(db) && findNewestOversizedUnlock(db) !== null
}

/** Recognizes a block with no recorded subject and no attachment recovery pending. */
function isEarlierVersionBlock(db) {
  return db.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)?.value === COMMIT_UNVERIFIED
    && db.prepare('SELECT 1 FROM metadata WHERE key = ?').get(SUBJECT_KEY) === undefined
    && !hasCorrectionAttachmentCustody(db)
}

/**
 * Proves the saved correction against both its records and the restored photo files, and
 * that the mission can be archived again, which a restore now proves before it commits.
 * Every file is read in full, so this runs in a worker. Returns the proven unlock
 * event ID with the state of each file and their folder, or null when the records do not
 * agree. Missing or changed files and a mission too large to archive again throw.
 */
function proveCorrectionRestore(db, databasePath) {
  const event = readNewestOversizedUnlock(db)
  if (event === null || !provesCompletedRestore(db, event)) return null
  // Restored paths use the resolved folder, as the correction worker recorded them.
  const resolvedPath = path.join(fs.realpathSync(path.dirname(databasePath)), path.basename(databasePath))
  const source = { db, databasePath: resolvedPath, missionId: event.missionId }
  // Taken before any file is read, so a change at any later moment shows at release.
  // The folder comes last: a photo removed after its own comparison still changes the folder.
  const files = [
    ...readArchiveAttachmentReferenceLedger(source).map(({ sourcePath }) => sourcePath),
    path.join(path.dirname(resolvedPath), 'missions', event.missionId, 'attachments'),
  ].map((sourcePath) => ({ sourcePath, state: readPathState(sourcePath) }))
  const photos = enumerateArchiveAttachments(source)
  // Photos saved before version 2 custody have no stored digest, but every restored
  // name holds the start of the digest that the archive recorded.
  if (!photos.every(({ sourceRelativePath, sha256 }) =>
    readCorrectionAttachmentNameDigest(sourceRelativePath) === sha256.slice(0, 16))) return null
  assertCorrectionCanBeArchivedAgain(db, {
    missionId: event.missionId,
    entries: photos.map(({ sourceRelativePath, sha256, sizeBytes }) => ({
      targetName: sourceRelativePath, sha256, sizeBytes,
    })),
  })
  return { eventId: event.id, files }
}

/**
 * Releases the commit-unverified block that earlier versions stored because they
 * could not read an unlock record above 64 KiB. Any other cause keeps the block.
 * The unlock must be the one whose photo files proveCorrectionRestore has checked;
 * the records are checked again here, in the transaction which releases the block, and
 * every file must still be the one that was read, in a folder that has not changed.
 * Earlier versions did not record which mission the block was for. It was always a
 * finished mission, so every finished mission must prove live before release. This
 * version records its subject, and such a block is never released here because its
 * reader already accepts large unlock records. Returns whether the block was released,
 * and throws, leaving the block and the audit history as they were, when a file changed.
 */
function releaseReverifiedCorrectionCommit(db, proof, appendAuditEvent) {
  return db.transaction(() => {
    if (!isEarlierVersionBlock(db)) return false
    const event = readNewestOversizedUnlock(db)
    if (event === null || event.id !== proof.eventId || !provesCompletedRestore(db, event)) return false
    const { details } = event
    // Proven against the ordinary live-storage check, with the block set aside
    // inside this transaction. A failed proof puts it back unchanged.
    db.prepare('DELETE FROM metadata WHERE key = ?').run(RECOVERY_KEY)
    const finished = db.prepare("SELECT id FROM missions WHERE status = 'finished'").all()
    if (!finished.some(({ id }) => id === event.missionId)
      || !finished.every(({ id }) => isProvenLive(db, id))) {
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(RECOVERY_KEY, COMMIT_UNVERIFIED)
      return false
    }
    appendAuditEvent(event.missionId, 'mission_archive_correction_confirmed', {
      archive_id: details.restored_from_archive_id,
      archive_correction_operation_id: details.archive_correction_operation_id,
      unlock_event_id: event.id,
      released_recovery_code: COMMIT_UNVERIFIED,
      resulting_status: 'finished',
      storage_state: 'live',
    })
    // Last, so that only the commit itself follows the check. Throwing undoes everything above.
    if (!proof.files.every(({ sourcePath, state }) => state !== null && readPathState(sourcePath) === state)) {
      throw new Error('A restored photo or its folder changed after it was checked.')
    }
    return true
  }).immediate()
}

/** Finds the newest unlock only when its size is what earlier versions rejected. */
function findNewestOversizedUnlock(db) {
  const newest = db.prepare(`SELECT rowid AS event_rowid, id, mission_id,
      length(CAST(details_json AS BLOB)) AS size_bytes
    FROM mission_events WHERE event_type = 'mission_unlocked' ORDER BY rowid DESC LIMIT 1`).get()
  return newest !== undefined && newest.size_bytes > MAX_MISSION_EVENT_BYTES
    && newest.size_bytes <= MAX_CORRECTION_UNLOCK_EVENT_BYTES ? newest : null
}

/** Reads and validates the unlock record found above. */
function readNewestOversizedUnlock(db) {
  const newest = findNewestOversizedUnlock(db)
  if (newest === null) return null
  const row = db.prepare('SELECT details_json FROM mission_events WHERE rowid = ?').get(newest.event_rowid)
  const details = parseBoundedMissionEventDetails('mission_unlocked', row?.details_json, newest.mission_id)
  return details === null ? null : {
    id: newest.id, eventRowid: Number(newest.event_rowid), missionId: newest.mission_id, details,
  }
}

/**
 * Requires the unlock to follow a completed cleanup of the archive it restored, and its
 * relocation list to be exactly the photo references the restore left in the mission.
 * The ordinary live-storage check alone would accept a mission whose cleanup journal is
 * gone, because it then looks like one that was never cleaned up.
 */
function provesCompletedRestore(db, { id, eventRowid, missionId, details }) {
  return id === deriveArchiveLifecycleEventId(details.restored_from_archive_id, 'mission-unlocked')
    && db.prepare(`SELECT 1 FROM mission_cleanup_journal
      WHERE mission_id = ? AND archive_id = ? AND state = 'completed'`)
      .get(missionId, details.restored_from_archive_id) !== undefined
    && matchesRestoredReferences(db, missionId, eventRowid, details.attachment_reference_relocations)
}

/** Reports whether a mission is live and still has the journal of any cleanup it completed. */
function isProvenLive(db, missionId) {
  return readMissionLiveReviewStorageState(db, missionId) === 'live'
    && db.prepare(`SELECT 1 FROM mission_events
      WHERE mission_id = @missionId AND event_type = 'mission_cleanup_completed'
        AND NOT EXISTS (SELECT 1 FROM mission_cleanup_journal WHERE mission_id = @missionId)
      LIMIT 1`).get({ missionId }) === undefined
}

/** Persists a commit-unverified block together with the correction it refers to. */
function recordCorrectionCommitUnverified(db, { missionId, archiveId, operationId }) {
  const write = db.prepare(`INSERT INTO metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
  db.transaction(() => {
    write.run(RECOVERY_KEY, COMMIT_UNVERIFIED)
    write.run(SUBJECT_KEY, JSON.stringify({ missionId, archiveId, operationId }))
  }).immediate()
}

module.exports = {
  mayRecheckCorrectionCommit,
  proveCorrectionRestore,
  recordCorrectionCommitUnverified,
  releaseReverifiedCorrectionCommit,
}
