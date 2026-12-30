'use strict'

const {
  createOperationAttachmentPathCheck,
  isCorrectionAttachmentNameFrom,
} = require('./archive-correction-custody.cjs')

const MAX_MISSION_EVENT_BYTES = 64 * 1024
// The relocation ledger repeats full previous and replacement paths, so it is
// several times larger than the 4 MiB reference ledger it was built from. The
// correction worker checks this same bound before commit: no committed unlock
// can be too large for the readers.
const MAX_CORRECTION_UNLOCK_EVENT_BYTES = 16 * 1024 * 1024
const MAX_ATTACHMENT_PATH_BYTES = 4_096
const IDENTIFIER = /^[A-Za-z0-9_-]{1,200}$/u
const REFERENCE_KINDS = new Set([
  'marker', 'marker_version',
  'marker_attachment_ingested', 'marker_created', 'marker_updated', 'marker_deleted',
])

/** Parses one bounded event object, allowing extra size only for a valid correction relocation ledger. */
function parseBoundedMissionEventDetails(eventType, detailsJson, missionId) {
  if (typeof detailsJson !== 'string') return null
  const oversized = isOversizedMissionEvent(detailsJson)
  if (oversized && (eventType !== 'mission_unlocked'
    || Buffer.byteLength(detailsJson, 'utf8') > MAX_CORRECTION_UNLOCK_EVENT_BYTES)) return null
  let details
  try { details = JSON.parse(detailsJson) } catch { return null }
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null
  if (oversized) {
    const { attachment_reference_relocations: relocations, ...authority } = details
    if (!isCorrectionRelocationLedger(authority, relocations, missionId)) return null
    // Extra fields nested too deeply to serialize are malformed, not a reader failure.
    try { if (isOversizedMissionEvent(JSON.stringify(authority))) return null } catch { return null }
  }
  return details
}

/** Reports whether event details are above the limit for every event except a correction unlock. */
function isOversizedMissionEvent(detailsJson) {
  return Buffer.byteLength(detailsJson, 'utf8') > MAX_MISSION_EVENT_BYTES
}

/** Requires a restore unlock whose ledger holds only distinct, consistent relocations it made. */
function isCorrectionRelocationLedger(authority, relocations, missionId) {
  if (!IDENTIFIER.test(authority.archive_correction_operation_id ?? '')
    || !IDENTIFIER.test(authority.restored_from_archive_id ?? '')
    || authority.resulting_status !== 'finished' || authority.storage_state !== 'live'
    || !Array.isArray(relocations) || relocations.length < 1) return false
  const isOperationPath = createOperationAttachmentPathCheck(authority.archive_correction_operation_id)
  const references = new Set()
  for (const relocation of relocations) {
    if (!hasExactKeys(relocation, 'previous,referenceId,referenceKind,replacement')) return false
    const { previous, referenceId, referenceKind, replacement } = relocation
    if (!REFERENCE_KINDS.has(referenceKind) || !isBoundedText(referenceId, 200)
      || !isRelocatedPath(previous) || !isRelocatedPath(replacement)
      || Object.keys(previous).length !== Object.keys(replacement).length
      || !isOperationPath(replacement.attachment_path)
      || ![previous, replacement].every((side) => side.relative_path === undefined
        || side.relative_path === relativeAttachmentPath(missionId, side.attachment_path))) return false
    references.add(`${referenceKind}\0${referenceId}`)
  }
  return references.size === relocations.length && hasConsistentPaths(missionId, relocations)
}

/**
 * Requires each restored photo to have one original, each original to have one restored
 * photo carrying its name, and each side to use one attachment folder of this mission.
 */
function hasConsistentPaths(missionId, relocations) {
  const sources = new Map()
  const previousFolders = new Set()
  const replacementFolders = new Set()
  for (const { previous, replacement } of relocations) {
    const source = previous.attachment_path
    const known = sources.get(replacement.attachment_path)
    if (known !== undefined && known !== source) return false
    if (known !== undefined) continue
    sources.set(replacement.attachment_path, source)
    previousFolders.add(folderOf(source))
    replacementFolders.add(folderOf(replacement.attachment_path))
    if (!isCorrectionAttachmentNameFrom(fileName(replacement.attachment_path), fileName(source))) return false
  }
  return new Set(sources.values()).size === sources.size
    && [previousFolders, replacementFolders].every((folders) => folders.size === 1
      && [...folders][0].replaceAll('\\', '/').endsWith(`/missions/${missionId}/attachments/`))
}

/** Returns the last part of a path written with either separator. */
function fileName(value) {
  return value.split(/[\\/]/u).at(-1)
}

/** Returns a path up to and including its last separator. */
function folderOf(value) {
  return value.slice(0, value.length - fileName(value).length)
}

/** Derives the mission-relative path that version 2 custody records for one full path. */
function relativeAttachmentPath(missionId, attachmentPath) {
  return `missions/${missionId}/attachments/${fileName(attachmentPath)}`
}

/**
 * Requires every relocated reference to name a record this mission holds. Versions and
 * events are append-only and a deleted marker is only marked retired, so later photo
 * edits and deletions still pass.
 */
function namesMissionEvidence(database, missionId, relocations) {
  const marker = database.prepare('SELECT 1 FROM markers WHERE id = ? AND mission_id = ?')
  const version = database.prepare(`SELECT 1 FROM mission_object_versions
    WHERE id = ? AND mission_id = ? AND object_type = 'marker'`)
  const event = database.prepare('SELECT 1 FROM mission_events WHERE id = ? AND mission_id = ? AND event_type = ?')
  return relocations.every(({ referenceKind, referenceId }) => {
    if (referenceKind === 'marker') return marker.get(referenceId, missionId) !== undefined
    if (referenceKind === 'marker_version') return version.get(referenceId, missionId) !== undefined
    return event.get(referenceId, missionId, referenceKind) !== undefined
  })
}

/** Accepts the path fields recorded for one side of a relocation. */
function isRelocatedPath(value) {
  return (hasExactKeys(value, 'attachment_path')
      || (hasExactKeys(value, 'attachment_path,relative_path')
        && isBoundedText(value.relative_path, MAX_ATTACHMENT_PATH_BYTES)))
    && isBoundedText(value.attachment_path, MAX_ATTACHMENT_PATH_BYTES)
}

/** Accepts one plain object with exactly the named keys. */
function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === keys
}

/** Accepts one non-empty string within a byte limit. */
function isBoundedText(value, maximumBytes) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= maximumBytes
}

/**
 * Replaces an oversized relocation ledger with its entry count for Review and Replay,
 * whose results are size-limited. The stored event is unchanged, and any record that
 * is not a valid oversized correction is returned as it is.
 */
function summarizeOversizedCorrectionUnlock(event, missionId) {
  if (event?.event_type !== 'mission_unlocked' || typeof event.details_json !== 'string'
    || !isOversizedMissionEvent(event.details_json)) return event
  const details = parseBoundedMissionEventDetails(event.event_type, event.details_json, missionId)
  if (details === null) return event
  const { attachment_reference_relocations: relocations, ...authority } = details
  return {
    ...event,
    details_json: JSON.stringify({
      ...authority,
      attachment_reference_relocation_count: relocations.length,
    }),
  }
}

/** Serializes an unlock audit record, refusing one its readers would later reject. */
function serializeCorrectionUnlockDetails(details, missionId) {
  const document = JSON.stringify(details)
  if (parseBoundedMissionEventDetails('mission_unlocked', document, missionId) === null) {
    const error = new Error('Archive correction attachment references are too many or inconsistent to restore safely.')
    error.code = 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'
    throw error
  }
  return document
}

module.exports = {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  isOversizedMissionEvent,
  namesMissionEvidence,
  parseBoundedMissionEventDetails,
  serializeCorrectionUnlockDetails,
  summarizeOversizedCorrectionUnlock,
}
