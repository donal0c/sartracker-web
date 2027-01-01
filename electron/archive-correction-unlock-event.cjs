'use strict'

const {
  ArchiveAttachmentError,
  normalizeRestoredAttachmentPath,
  readEventAttachment,
  readVersionState,
} = require('./archive-attachments.cjs')
const {
  createOperationAttachmentPathCheck,
  isCorrectionAttachmentNameFrom,
  isCorrectionAttachmentTargetName,
  readCorrectionAttachmentNameDigest,
} = require('./archive-correction-custody.cjs')

/** The stable reason given whenever photo or marker records contradict the mission history. */
const PHOTO_RECORDS_CONFLICT = 'ARCHIVE_PHOTO_RECORDS_CONFLICT'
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

const EVENT_TYPE_OF_OPERATION = Object.freeze({
  created: 'marker_created', updated: 'marker_updated', retired: 'marker_deleted',
})

/** Parses one bounded event object, allowing extra size only for a valid correction relocation ledger. */
function parseBoundedMissionEventDetails(eventType, detailsJson, missionId) {
  const parsed = parseBoundedEventAuthority(eventType, detailsJson)
  if (parsed === null) return null
  return parsed.oversized && !hasValidRelocationLedger(parsed.details, missionId) ? null : parsed.details
}

/** Reports whether an unlock record holds a complete, consistent relocation list of its own restore. */
function hasValidRelocationLedger({ attachment_reference_relocations: relocations, ...authority }, missionId) {
  return isCorrectionRelocationLedger(authority, relocations, missionId)
}

/**
 * Parses one bounded event object without judging a correction's photo list, so that a
 * reader can tell damaged photo records from a missing or damaged restore record.
 */
function parseBoundedEventAuthority(eventType, detailsJson) {
  if (typeof detailsJson !== 'string') return null
  const oversized = isOversizedMissionEvent(detailsJson)
  if (oversized && (eventType !== 'mission_unlocked'
    || Buffer.byteLength(detailsJson, 'utf8') > MAX_CORRECTION_UNLOCK_EVENT_BYTES)) return null
  let details
  try { details = JSON.parse(detailsJson) } catch { return null }
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null
  if (oversized) {
    const { attachment_reference_relocations: _relocations, ...authority } = details
    // Extra fields nested too deeply to serialize are malformed, not a reader failure.
    try { if (isOversizedMissionEvent(JSON.stringify(authority))) return null } catch { return null }
  }
  return { details, oversized }
}

/** Reports whether event details are above the limit for every event except a correction unlock. */
function isOversizedMissionEvent(detailsJson) {
  return Buffer.byteLength(detailsJson, 'utf8') > MAX_MISSION_EVENT_BYTES
}

/** Requires a restore unlock whose ledger holds only distinct, consistent relocations it made. */
function isCorrectionRelocationLedger(authority, relocations, missionId) {
  if (![authority.archive_correction_operation_id, authority.restored_from_archive_id]
    .every((value) => typeof value === 'string' && IDENTIFIER.test(value))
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
 * photo carrying its name, and each side to use one attachment folder of this mission,
 * written as the archive reader itself requires. Behind a linked folder, earlier versions
 * restored photos under the resolved folder while new photos used the configured one, so
 * photos from an earlier restore and photos the app saved may each have their own [DON-477].
 * The mission history must then account for both: see provesPreviousFolders.
 */
function hasConsistentPaths(missionId, relocations) {
  const sources = new Map()
  const previousFolders = { restored: new Set(), saved: new Set() }
  const replacementFolders = new Set()
  for (const { previous, replacement } of relocations) {
    const source = previous.attachment_path
    const known = sources.get(replacement.attachment_path)
    if (known !== undefined && known !== source) return false
    if (known !== undefined) continue
    if (![source, replacement.attachment_path].every((value) => isArchivedPath(value, missionId))) return false
    sources.set(replacement.attachment_path, source)
    previousFolders[isCorrectionAttachmentTargetName(fileName(source)) ? 'restored' : 'saved'].add(folderOf(source))
    replacementFolders.add(folderOf(replacement.attachment_path))
    if (!isCorrectionAttachmentNameFrom(fileName(replacement.attachment_path), fileName(source))) return false
  }
  return new Set(sources.values()).size === sources.size
    && Object.values(previousFolders).every((folders) => folders.size <= 1) && replacementFolders.size === 1
}

/**
 * Requires two different previous folders to be ones that the mission history recorded. Each
 * photo from an earlier restore must have exactly the path that restore saved, and the photos the
 * app saved must be in the folder used by this restore or in one an earlier restore read from.
 */
function provesPreviousFolders(database, missionId, unlockEventRowid, relocations) {
  const restored = new Set()
  let savedFolder = null
  for (const { previous: { attachment_path: photo } } of relocations) {
    if (isCorrectionAttachmentTargetName(fileName(photo))) restored.add(photo)
    else savedFolder = folderOf(photo)
  }
  if (savedFolder === null || [...restored].every((photo) => folderOf(photo) === savedFolder)) return true
  let isSavedFolderKnown = folderOf(relocations[0].replacement.attachment_path) === savedFolder
  for (const { details_json: detailsJson } of database.prepare(`SELECT details_json FROM mission_events
    WHERE mission_id = ? AND event_type = 'mission_unlocked' AND rowid < ? ORDER BY rowid DESC`)
    .iterate(missionId, unlockEventRowid)) {
    const earlier = parseBoundedMissionEventDetails('mission_unlocked', detailsJson, missionId)
      ?.attachment_reference_relocations
    if (!Array.isArray(earlier)) continue
    for (const relocation of earlier) {
      if (!isRelocatedPath(relocation?.previous) || !isRelocatedPath(relocation.replacement)) continue
      restored.delete(relocation.replacement.attachment_path)
      isSavedFolderKnown ||= folderOf(relocation.previous.attachment_path) === savedFolder
    }
  }
  return restored.size === 0 && isSavedFolderKnown
}

/** Applies the archive reader's own rule for a photo path recorded on any platform. */
function isArchivedPath(value, missionId) {
  try { return normalizeRestoredAttachmentPath(value, missionId) === value } catch { return false }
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
 * Requires the relocation list to be exactly the photo references the mission held when
 * the restore committed: none missing, invented or naming another photo. Versions and
 * events are append-only, so records added by later edits are told apart by their audit
 * event, which follows the unlock. Each stored record is read by the archive reader's own
 * rules, so evidence it would refuse is refused here even when the list omits it too.
 * Each recorded attachment ID must also be the one that the photo was first saved under.
 */
function matchesRestoredReferences(database, missionId, unlockEventRowid, relocations) {
  let restored
  try {
    restored = readRestoredReferences(database, missionId, unlockEventRowid)
  } catch (error) {
    if (error instanceof ArchiveAttachmentError) return false
    throw error
  }
  return restored.size === relocations.length
    && relocations.every(({ referenceKind, referenceId, replacement }) => {
      const reference = restored.get(`${referenceKind}\0${referenceId}`)
      return reference !== undefined && reference.photo === replacement.attachment_path
        && reference.relativePath === (replacement.relative_path ?? null)
    })
    && matchesSavedAttachmentIds(database, missionId, unlockEventRowid, relocations)
    && provesPreviousFolders(database, missionId, unlockEventRowid, relocations)
}

/**
 * Reports whether the photo and marker records that a restore left behind agree with its
 * unlock record, whatever the record's size. A mission without photos has an empty list,
 * so only a sound list of photos can explain an oversized record.
 */
function correctionPhotoRecordsMatch(database, missionId, unlockEventRowid, { details, oversized }) {
  const { attachment_reference_relocations: relocations = [] } = details
  return Array.isArray(relocations)
    && ((relocations.length === 0 && !oversized) || hasValidRelocationLedger(details, missionId))
    && matchesRestoredReferences(database, missionId, unlockEventRowid, relocations)
}

/**
 * Requires each version 2 custody record to hold the attachment ID that begins the name its
 * photo was first saved under. A photo whose first name cannot be traced is refused.
 */
function matchesSavedAttachmentIds(database, missionId, unlockEventRowid, relocations) {
  const ingested = relocations.filter(({ referenceKind }) => referenceKind === 'marker_attachment_ingested')
  const savedNames = readSavedPhotoNames(database, missionId, unlockEventRowid,
    ingested.map(({ previous }) => fileName(previous.attachment_path)))
  const readDetails = database.prepare('SELECT details_json FROM mission_events WHERE id = ? AND mission_id = ?')
  return ingested.every(({ referenceId, previous }) => {
    const details = JSON.parse(readDetails.get(referenceId, missionId).details_json)
    return details.custody_version !== 2
      || savedNames.get(fileName(previous.attachment_path)).startsWith(`${details.attachment_id}-`)
  })
}

/**
 * Finds the name each photo was first saved under. Every restore renames the photo and cuts
 * its earlier name short, but its unlock event keeps that name in full, so the earlier
 * unlocks are followed back, newest first. A name that cannot be followed stays a restored one.
 */
function readSavedPhotoNames(database, missionId, unlockEventRowid, names) {
  const savedNames = new Map(names.map((name) => [name, name]))
  if (!names.some(isCorrectionAttachmentTargetName)) return savedNames
  for (const { details_json: detailsJson } of database.prepare(`SELECT details_json FROM mission_events
    WHERE mission_id = ? AND event_type = 'mission_unlocked' AND rowid < ? ORDER BY rowid DESC`)
    .iterate(missionId, unlockEventRowid)) {
    const relocations = parseBoundedMissionEventDetails('mission_unlocked', detailsJson, missionId)
      ?.attachment_reference_relocations
    if (!Array.isArray(relocations)) continue
    const previousNames = new Map()
    for (const relocation of relocations) {
      if (!isRelocatedPath(relocation?.previous) || !isRelocatedPath(relocation.replacement)) continue
      const name = fileName(relocation.replacement.attachment_path)
      const previousName = fileName(relocation.previous.attachment_path)
      if (isCorrectionAttachmentNameFrom(name, previousName)) previousNames.set(name, previousName)
    }
    for (const [name, current] of savedNames) savedNames.set(name, previousNames.get(current) ?? current)
  }
  return savedNames
}

/**
 * Reads each photo reference as the restore left it, keyed by its kind and record ID.
 * Throws ArchiveAttachmentError for a record that the archive reader would refuse, and
 * for a marker whose current photo, saved versions and audit events disagree or are not
 * linked: the app writes all three together, so a gap could put a photo at the wrong location.
 * The marker's position and removed state must also be those of its latest saved version.
 * A recorded marker that no longer exists is refused too, because it would be missing from the map.
 * Events keep the order they were written in, because cleanup and restore leave them in place.
 */
function readRestoredReferences(database, missionId, unlockEventRowid) {
  const references = new Map()
  const add = (kind, id, photo, relativePath) => {
    if (photo !== undefined && photo !== null && photo !== '') references.set(`${kind}\0${id}`, { photo, relativePath })
  }
  const markerEvents = new Map()
  // Photos named by events that no saved version is linked to: those older than a legacy baseline.
  const unversionedPhotos = new Map()
  const versionedMarkers = new Set()
  // Markers that the records say must still exist, less those found below.
  const missingMarkers = new Set()
  for (const event of database.prepare(`SELECT rowid AS position, id, event_type, details_json, rowid > ? AS follows,
      id IN (SELECT audit_event_id FROM mission_object_versions
        WHERE mission_id = ? AND object_type = 'marker' AND audit_event_id IS NOT NULL) AS versioned
    FROM mission_events WHERE mission_id = ? AND (event_type IN ('marker_created', 'marker_updated', 'marker_deleted')
      OR (event_type = 'marker_attachment_ingested' AND rowid < ?)) ORDER BY rowid`)
    .iterate(unlockEventRowid, missionId, missionId, unlockEventRowid)) {
    const { details, custody } = readEventAttachment(event.event_type, event.details_json, missionId)
    const photo = details.attachment_path
    if (event.event_type !== 'marker_attachment_ingested') {
      markerEvents.set(event.id, {
        type: event.event_type, markerId: details.marker_id, photo, position: event.position, follows: event.follows === 1,
      })
      // Early versions deleted a marker outright and kept only its events. Any saved version requires it again below.
      if (event.event_type === 'marker_deleted') missingMarkers.delete(details.marker_id)
      else missingMarkers.add(details.marker_id)
      if (event.versioned === 1) {
        versionedMarkers.add(details.marker_id)
      } else {
        // Once the app saves versions of a marker, each later edit saves one too.
        if (event.follows === 1 || versionedMarkers.has(details.marker_id)) throw contradictoryMarkerError()
        if (photo !== undefined) unversionedPhotos.set(details.marker_id, photo)
      }
    } else if (custody === undefined && !hasExactKeys(details, 'attachment_path')) {
      // Before version 2 custody the app recorded only the path, so any other field here is
      // what remains of a damaged version 2 record, not a photo saved without custody.
      throw new ArchiveAttachmentError(
        'ARCHIVE_ATTACHMENT_INVALID', 'Restored photo custody record is incomplete.')
    } else if (custody !== undefined
      && readCorrectionAttachmentNameDigest(fileName(photo)) !== custody.sha256.slice(0, 16)) {
      // The restored name holds the start of the digest that the archive proved for this photo.
      throw new ArchiveAttachmentError(
        'ARCHIVE_ATTACHMENT_INVALID', 'Restored photo custody record contradicts the restored photo name.')
    }
    if (event.follows === 0) {
      add(event.event_type, event.id, photo, details.custody_version === 2 ? details.relative_path : null)
    }
  }
  // A marker edited after the restore keeps its restored photo in the version before the edit.
  const restoredPhotos = new Map()
  const latestPhotos = new Map()
  const latestStates = new Map()
  const latestPositions = new Map()
  const editedMarkers = new Set()
  for (const version of database.prepare(`SELECT id, object_id AS marker_id, operation, completeness, audit_event_id, state_json
    FROM mission_object_versions WHERE mission_id = ? AND object_type = 'marker'
    ORDER BY object_id, version_sequence`).iterate(missionId)) {
    missingMarkers.add(version.marker_id)
    const state = readVersionState(version.state_json)
    const photo = state.attachment_path
    const event = markerEvents.get(version.audit_event_id)
    const isFirst = !latestPhotos.has(version.marker_id)
    // Only the first record of an older marker has no audit event of its own.
    const isBaseline = isFirst && version.operation === 'legacy_baseline'
      && version.completeness === 'legacy_baseline' && version.audit_event_id === null
    let expected
    if (isBaseline) {
      expected = unversionedPhotos.has(version.marker_id) ? unversionedPhotos.get(version.marker_id) : photo
    } else {
      // Without a baseline, every audit event of the marker has its own saved version.
      if (isFirst && unversionedPhotos.has(version.marker_id)) throw contradictoryMarkerError()
      requireSameValue(event?.type, EVENT_TYPE_OF_OPERATION[version.operation] ?? 'none')
      requireSameValue(event.markerId, version.marker_id)
      // Versions must follow the order of their events, or an earlier photo could pass as the latest.
      if (event.position < (latestPositions.get(version.marker_id) ?? 0)) throw contradictoryMarkerError()
      latestPositions.set(version.marker_id, event.position)
      // Removing a marker keeps its photo, and its audit event names none.
      expected = version.operation === 'retired' ? latestPhotos.get(version.marker_id) : event.photo
    }
    // The baseline of a marker too large to copy says so and holds no photo of its own.
    const isSummary = isBaseline && state.legacy_state_omitted === true && photo === undefined
    if (!isSummary) requireSameValue(expected, photo)
    latestPhotos.set(version.marker_id, expected)
    latestStates.set(version.marker_id, {
      isBaseline, isRetired: version.operation === 'retired', lat: state.lat, lon: state.lon,
      irish_grid_e: state.irish_grid_e, irish_grid_n: state.irish_grid_n, retired_at: state.retired_at,
    })
    if (event?.follows === true) {
      editedMarkers.add(version.marker_id)
    } else {
      restoredPhotos.set(version.marker_id, photo)
      add('marker_version', version.id, photo, null)
    }
  }
  for (const marker of database.prepare(`SELECT id, attachment_path AS photo, lat, lon,
      irish_grid_e, irish_grid_n, retired_at FROM markers WHERE mission_id = ?`)
    .iterate(missionId)) {
    missingMarkers.delete(marker.id)
    // Every marker has a saved version before its mission can be archived.
    if (!latestPhotos.has(marker.id)) throw contradictoryMarkerError()
    const latest = latestPhotos.get(marker.id)
    // Undefined means a summarised baseline with no earlier event, so nothing recorded its photo.
    if (latest !== undefined) requireSameValue(latest, marker.photo)
    requireSavedPlacement(latestStates.get(marker.id), marker)
    add('marker', marker.id, editedMarkers.has(marker.id) ? restoredPhotos.get(marker.id) : marker.photo, null)
  }
  // The app retires a marker with saved versions and keeps its row, so a missing row is damage.
  if (missingMarkers.size > 0) throw contradictoryMarkerError()
  return references
}

/** Requires two records of one marker to hold the same value, treating every form of none as equal. */
function requireSameValue(left, right) {
  if ((left || null) !== (right || null)) throw contradictoryMarkerError()
}

/**
 * Requires a marker to be where its latest saved version puts it, in both coordinate systems
 * that Review shows, and removed only if that version says so. Every version the app saves
 * holds all these fields. Only the baseline of an older marker may lack one, which then
 * proves nothing either way.
 */
function requireSavedPlacement(saved, marker) {
  for (const field of ['lat', 'lon', 'irish_grid_e', 'irish_grid_n', 'retired_at']) {
    if (saved.isBaseline && saved[field] === undefined) continue
    if (saved[field] !== marker[field]) throw contradictoryMarkerError()
  }
  if (!saved.isBaseline && saved.isRetired !== (marker.retired_at !== null)) throw contradictoryMarkerError()
}

/** Builds the refusal for a marker whose photo records are incomplete or disagree. */
function contradictoryMarkerError() {
  return new ArchiveAttachmentError(
    'ARCHIVE_ATTACHMENT_INVALID', 'Restored marker photo records are incomplete or contradict each other.')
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
    throw correctionReferencesError('Archive correction attachment references are too many or inconsistent to restore safely.')
  }
  return document
}

/**
 * Refuses, before commit, an unlock of any size whose stored photo records its readers would
 * later reject. Both use one check, so a restore can never commit and then not open.
 */
function assertCorrectionUnlockReadable(database, missionId, unlockEventRowid) {
  const { details_json: detailsJson } = database.prepare('SELECT details_json FROM mission_events WHERE rowid = ?')
    .get(unlockEventRowid)
  const unlock = { details: JSON.parse(detailsJson), oversized: isOversizedMissionEvent(detailsJson) }
  if (!correctionPhotoRecordsMatch(database, missionId, unlockEventRowid, unlock)) {
    const error = new Error('Archived photo or marker records are incomplete or do not match the mission history.')
    error.code = PHOTO_RECORDS_CONFLICT
    throw error
  }
}

/** Builds the refusal that makes the correction worker remove its photo copies. */
function correctionReferencesError(message) {
  const error = new Error(message)
  error.code = 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'
  return error
}

module.exports = {
  assertCorrectionUnlockReadable,
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  PHOTO_RECORDS_CONFLICT,
  correctionPhotoRecordsMatch,
  hasValidRelocationLedger,
  matchesRestoredReferences,
  parseBoundedEventAuthority,
  parseBoundedMissionEventDetails,
  provesPreviousFolders,
  serializeCorrectionUnlockDetails,
  summarizeOversizedCorrectionUnlock,
}
