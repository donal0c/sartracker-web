'use strict'

const MAX_MISSION_EVENT_BYTES = 64 * 1024
// The relocation ledger repeats full previous and replacement paths, so it is
// several times larger than the 4 MiB reference ledger it was built from. The
// correction worker checks this same bound before commit: no committed unlock
// can be too large for the readers.
const MAX_CORRECTION_UNLOCK_EVENT_BYTES = 16 * 1024 * 1024

/** Parses one bounded event object, allowing extra size only for an unlock's relocation ledger. */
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
    if (!Array.isArray(relocations)
      || Buffer.byteLength(JSON.stringify(authority), 'utf8') > MAX_MISSION_EVENT_BYTES) return null
  }
  return details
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
}
