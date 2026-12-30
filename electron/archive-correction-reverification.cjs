'use strict'

const { readArchiveAttachmentReferenceLedger } = require('./archive-attachments.cjs')
const { hasCorrectionAttachmentCustody } = require('./archive-correction-custody.cjs')
const {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  parseBoundedMissionEventDetails,
} = require('./archive-correction-unlock-event.cjs')
const { deriveArchiveLifecycleEventId } = require('./mission-finalization-boundary.cjs')
const { readMissionLiveReviewStorageState } = require('./mission-live-review-access.cjs')

const RECOVERY_KEY = 'archive_correction_attachment_recovery_failure'
const SUBJECT_KEY = 'archive_correction_commit_unverified_subject'
const COMMIT_UNVERIFIED = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'

/**
 * Releases the commit-unverified block that earlier versions stored because they
 * could not read an unlock record above 64 KiB. Any other cause keeps the block.
 * Earlier versions did not record which mission the block was for. It was always a
 * finished mission, so every finished mission must prove live before release. This
 * version records its subject, and such a block is never released here because its
 * reader already accepts large unlock records. Returns whether the block was released.
 */
function releaseReverifiedCorrectionCommit(db, appendAuditEvent) {
  return db.transaction(() => {
    if (db.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)?.value !== COMMIT_UNVERIFIED
      || db.prepare('SELECT 1 FROM metadata WHERE key = ?').get(SUBJECT_KEY) !== undefined
      || hasCorrectionAttachmentCustody(db)) return false
    const event = readNewestOversizedUnlock(db)
    if (event === null || !matchesRestoredAttachments(db, event)) return false
    const { details } = event
    // Proven against the ordinary live-storage check, with the block set aside
    // inside this transaction. A failed proof puts it back unchanged.
    db.prepare('DELETE FROM metadata WHERE key = ?').run(RECOVERY_KEY)
    const finished = db.prepare("SELECT id FROM missions WHERE status = 'finished'").all()
    if (!finished.some(({ id }) => id === event.missionId)
      || !finished.every(({ id }) => readMissionLiveReviewStorageState(db, id) === 'live')) {
      db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(RECOVERY_KEY, COMMIT_UNVERIFIED)
      return false
    }
    appendAuditEvent(event.missionId, 'mission_archive_correction_reverified', {
      archive_id: details.restored_from_archive_id,
      archive_correction_operation_id: details.archive_correction_operation_id,
      unlock_event_id: event.id,
      released_recovery_code: COMMIT_UNVERIFIED,
      resulting_status: 'finished',
      storage_state: 'live',
    })
    return true
  }).immediate()
}

/** Reads the newest unlock only when its size is what earlier versions rejected. */
function readNewestOversizedUnlock(db) {
  const newest = db.prepare(`SELECT rowid AS event_rowid, id, mission_id,
      length(CAST(details_json AS BLOB)) AS size_bytes
    FROM mission_events WHERE event_type = 'mission_unlocked' ORDER BY rowid DESC LIMIT 1`).get()
  if (newest === undefined || !(newest.size_bytes > MAX_MISSION_EVENT_BYTES)
    || newest.size_bytes > MAX_CORRECTION_UNLOCK_EVENT_BYTES) return null
  const row = db.prepare('SELECT details_json FROM mission_events WHERE rowid = ?').get(newest.event_rowid)
  const details = parseBoundedMissionEventDetails('mission_unlocked', row?.details_json)
  return details === null ? null : { id: newest.id, missionId: newest.mission_id, details }
}

/**
 * Requires the unlock's relocation list to name exactly the photo references now in
 * the restored mission, each with the path it now holds. Relative paths must be present
 * exactly where the restore records them: on photo events with version 2 custody.
 */
function matchesRestoredAttachments(db, { id, missionId, details }) {
  if (id !== deriveArchiveLifecycleEventId(details.restored_from_archive_id, 'mission-unlocked')) return false
  const restoredPaths = new Map()
  for (const record of readArchiveAttachmentReferenceLedger({ db, missionId, restored: true })) {
    for (const { referenceKind, referenceId } of record.references) {
      restoredPaths.set(`${referenceKind}\0${referenceId}`, record.sourcePath)
    }
  }
  const readEvent = db.prepare('SELECT details_json FROM mission_events WHERE id = ? AND mission_id = ?')
  const relocations = details.attachment_reference_relocations
  return relocations.length === restoredPaths.size
    && relocations.every(({ referenceKind, referenceId, previous, replacement }) => {
      if (restoredPaths.get(`${referenceKind}\0${referenceId}`) !== replacement.attachment_path) return false
      const recordsRelativePath = referenceKind.startsWith('marker_') && referenceKind !== 'marker_version'
        && JSON.parse(readEvent.get(referenceId, missionId).details_json).custody_version === 2
      return [previous, replacement].every((side) => side.relative_path
        === (recordsRelativePath ? relativeAttachmentPath(missionId, side.attachment_path) : undefined))
    })
}

/** Derives the mission-relative path that version 2 custody records for one full path. */
function relativeAttachmentPath(missionId, attachmentPath) {
  return `missions/${missionId}/attachments/${attachmentPath.split(/[\\/]/u).at(-1)}`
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

module.exports = { recordCorrectionCommitUnverified, releaseReverifiedCorrectionCommit }
