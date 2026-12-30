'use strict'

const fs = require('node:fs')
const path = require('node:path')

const {
  enumerateArchiveAttachments,
  readArchiveAttachmentReferenceLedger,
} = require('./archive-attachments.cjs')
const {
  hasCorrectionAttachmentCustody,
  isCorrectionAttachmentNameFrom,
  readCorrectionAttachmentNameDigest,
} = require('./archive-correction-custody.cjs')
const { assertCorrectionCanBeArchivedAgain } = require('./archive-correction-rearchive-limit.cjs')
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
 * event ID, or null when the records do not agree. Missing or changed files and a
 * mission too large to archive again throw.
 */
function proveCorrectionRestore(db, databasePath) {
  const event = readNewestOversizedUnlock(db)
  if (event === null || !matchesRestoredAttachments(db, event)) return null
  // Restored paths use the resolved folder, as the correction worker recorded them.
  const resolvedPath = path.join(fs.realpathSync(path.dirname(databasePath)), path.basename(databasePath))
  const photos = enumerateArchiveAttachments({ db, databasePath: resolvedPath, missionId: event.missionId })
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
  return event.id
}

/**
 * Releases the commit-unverified block that earlier versions stored because they
 * could not read an unlock record above 64 KiB. Any other cause keeps the block.
 * The unlock must be the one whose photo files proveCorrectionRestore has checked;
 * the records are checked again here, in the transaction which releases the block.
 * Earlier versions did not record which mission the block was for. It was always a
 * finished mission, so every finished mission must prove live before release. This
 * version records its subject, and such a block is never released here because its
 * reader already accepts large unlock records. Returns whether the block was released.
 */
function releaseReverifiedCorrectionCommit(db, provenEventId, appendAuditEvent) {
  return db.transaction(() => {
    if (!isEarlierVersionBlock(db)) return false
    const event = readNewestOversizedUnlock(db)
    if (event === null || event.id !== provenEventId || !matchesRestoredAttachments(db, event)) return false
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
  const details = parseBoundedMissionEventDetails('mission_unlocked', row?.details_json)
  return details === null ? null : { id: newest.id, missionId: newest.mission_id, details }
}

/**
 * Requires the unlock's relocation list to name exactly the photo references now in
 * the restored mission, each with the path it now holds. Relative paths must be present
 * exactly where the restore records them: on photo events with version 2 custody.
 * All references to one restored photo must also agree on the photo it came from.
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
    && hasConsistentSources(missionId, relocations)
    && relocations.every(({ referenceKind, referenceId, previous, replacement }) => {
      if (restoredPaths.get(`${referenceKind}\0${referenceId}`) !== replacement.attachment_path) return false
      const recordsRelativePath = referenceKind.startsWith('marker_') && referenceKind !== 'marker_version'
        && JSON.parse(readEvent.get(referenceId, missionId).details_json).custody_version === 2
      return [previous, replacement].every((side) => side.relative_path
        === (recordsRelativePath ? relativeAttachmentPath(missionId, side.attachment_path) : undefined))
    })
}

/**
 * Requires each restored photo to have one original, each original to have one restored
 * photo carrying its name, and all originals to share the mission's one photo folder.
 */
function hasConsistentSources(missionId, relocations) {
  const sources = new Map()
  const folders = new Set()
  for (const { previous, replacement } of relocations) {
    const source = previous.attachment_path
    const known = sources.get(replacement.attachment_path)
    if (known !== undefined && known !== source) return false
    if (known !== undefined) continue
    sources.set(replacement.attachment_path, source)
    const name = fileName(source)
    folders.add(source.slice(0, source.length - name.length))
    if (!isCorrectionAttachmentNameFrom(fileName(replacement.attachment_path), name)) return false
  }
  return new Set(sources.values()).size === sources.size && folders.size === 1
    && [...folders][0].replaceAll('\\', '/').endsWith(`/missions/${missionId}/attachments/`)
}

/** Returns the last part of a path written with either separator. */
function fileName(value) {
  return value.split(/[\\/]/u).at(-1)
}

/** Derives the mission-relative path that version 2 custody records for one full path. */
function relativeAttachmentPath(missionId, attachmentPath) {
  return `missions/${missionId}/attachments/${fileName(attachmentPath)}`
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
