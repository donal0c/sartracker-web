'use strict'

const {
  hasCorrectionAttachmentCustody,
  isOperationCorrectionAttachmentName,
} = require('./archive-correction-custody.cjs')
const {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  parseBoundedMissionEventDetails,
} = require('./archive-correction-unlock-event.cjs')
const { deriveArchiveLifecycleEventId } = require('./mission-finalization-boundary.cjs')
const { readMissionLiveReviewStorageState } = require('./mission-live-review-access.cjs')

const RECOVERY_KEY = 'archive_correction_attachment_recovery_failure'
const COMMIT_UNVERIFIED = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'

/**
 * Releases the commit-unverified block that earlier versions stored because they
 * could not read an unlock record above 64 KiB. Any other cause keeps the block.
 * The block stops every later correction and unlock, so the newest unlock is the
 * one it refers to. Returns whether the block was released.
 */
function releaseReverifiedCorrectionCommit(db, appendAuditEvent) {
  return db.transaction(() => {
    if (db.prepare('SELECT value FROM metadata WHERE key = ?').get(RECOVERY_KEY)?.value !== COMMIT_UNVERIFIED
      || hasCorrectionAttachmentCustody(db)) return false
    const event = readNewestOversizedUnlock(db)
    if (event === null || !ownsRestoredAttachments(event)) return false
    const { details } = event
    // Proven against the ordinary live-storage check, with the block set aside
    // inside this transaction. A failed proof puts it back unchanged.
    db.prepare('DELETE FROM metadata WHERE key = ?').run(RECOVERY_KEY)
    const status = db.prepare('SELECT status FROM missions WHERE id = ?').get(event.missionId)?.status
    if (status !== 'finished' || readMissionLiveReviewStorageState(db, event.missionId) !== 'live') {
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

/** Requires the unlock's operation to be the one that named every restored attachment. */
function ownsRestoredAttachments({ id, details }) {
  const {
    archive_correction_operation_id: operationId,
    attachment_reference_relocations: relocations,
    restored_from_archive_id: archiveId,
  } = details
  if (typeof operationId !== 'string' || typeof archiveId !== 'string'
    || id !== deriveArchiveLifecycleEventId(archiveId, 'mission-unlocked')) return false
  return relocations.length > 0 && relocations.every((relocation) =>
    isOperationCorrectionAttachmentName(relocation?.replacement?.attachment_path, operationId))
}

module.exports = { releaseReverifiedCorrectionCommit }
