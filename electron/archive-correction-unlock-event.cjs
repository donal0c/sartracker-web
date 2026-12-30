'use strict'

const { createOperationAttachmentPathCheck } = require('./archive-correction-custody.cjs')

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
function parseBoundedMissionEventDetails(eventType, detailsJson) {
  if (typeof detailsJson !== 'string') return null
  const size = Buffer.byteLength(detailsJson, 'utf8')
  const oversized = size > MAX_MISSION_EVENT_BYTES
  if (oversized && (eventType !== 'mission_unlocked' || size > MAX_CORRECTION_UNLOCK_EVENT_BYTES)) return null
  let details
  try { details = JSON.parse(detailsJson) } catch { return null }
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null
  if (oversized) {
    const { attachment_reference_relocations: relocations, ...authority } = details
    if (!isCorrectionRelocationLedger(authority, relocations)
      || Buffer.byteLength(JSON.stringify(authority), 'utf8') > MAX_MISSION_EVENT_BYTES) return null
  }
  return details
}

/** Requires a restore unlock whose ledger holds only distinct, well-formed relocations it made. */
function isCorrectionRelocationLedger(authority, relocations) {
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
      || !isOperationPath(replacement.attachment_path)) return false
    references.add(`${referenceKind}\0${referenceId}`)
  }
  return references.size === relocations.length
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
function summarizeOversizedCorrectionUnlock(event) {
  if (event?.event_type !== 'mission_unlocked' || typeof event.details_json !== 'string'
    || Buffer.byteLength(event.details_json, 'utf8') <= MAX_MISSION_EVENT_BYTES) return event
  const details = parseBoundedMissionEventDetails(event.event_type, event.details_json)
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
function serializeCorrectionUnlockDetails(details) {
  const document = JSON.stringify(details)
  if (parseBoundedMissionEventDetails('mission_unlocked', document) === null) {
    const error = new Error('Archive correction has too many attachment references to restore safely.')
    error.code = 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'
    throw error
  }
  return document
}

module.exports = {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  parseBoundedMissionEventDetails,
  serializeCorrectionUnlockDetails,
  summarizeOversizedCorrectionUnlock,
}
