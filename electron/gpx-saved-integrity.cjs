const { createHash } = require('node:crypto')
const { MAX_GPX_SOURCE_BYTES } = require('./gpx-source-reader.cjs')
const { compactGpxDisplayGeometry } = require('./gpx-renderer-boundary.cjs')
const { parseGpxEvidence } = require('./gpx-evidence-parser.cjs')
const scalars = require('../shared/gpx-source-scalars.mjs')

/** Older imports have no gap count. Do not infer the fix quality from the coordinate itself. */
function savedPositionGapCount(metadata) {
  try {
    const count = JSON.parse(metadata)?.positionGapCount
    return Number.isSafeInteger(count) && count >= 0 ? count : null
  } catch {
    return null
  }
}

/**
 * Workers only. Reconstruct the display from the immutable source revision, never the watched
 * path, thinned geometry or mutable presentation. Keep original segment and point ordinals.
 */
function checkSavedGpx(database, id, revision, hash, needGeometry) {
  const unavailable = { unverified: true, bytes: 0 }
  if (!hash) return unavailable
  const row = database.prepare(`SELECT source.source_bytes_base64 AS bytes
    FROM gpx_import_revisions AS current JOIN gpx_import_revisions AS source
      ON source.import_id = current.import_id AND source.revision_sequence = current.source_revision_sequence
    WHERE current.import_id = ? AND current.revision_sequence = ? AND source.content_sha256 = ?
      AND length(CAST(source.source_bytes_base64 AS BLOB)) <= ?`)
    .get(id, revision, hash, Math.ceil(MAX_GPX_SOURCE_BYTES / 3) * 4)
  if (typeof row?.bytes !== 'string') return unavailable
  const bytes = Buffer.from(row.bytes, 'base64')
  unavailable.bytes = bytes.length
  if (bytes.length > MAX_GPX_SOURCE_BYTES || createHash('sha256').update(bytes).digest('hex') !== hash) return unavailable
  let parsed
  try {
    parsed = parseGpxEvidence(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'saved GPX', scalars, true)
  } catch {
    return unavailable
  }
  const rejected = parsed.rejections.filter(item => item.reason === 'no_fix' || item.reason === 'invalid_coordinates')
  const result = { bytes: bytes.length, exclusions: rejected.map(item => `${item.segment_index}:${item.point_index}`) }
  if (needGeometry && rejected.length > 0) {
    try {
      result.geometry = parsed.trackCount === 0 ? null : compactGpxDisplayGeometry(parsed.geometryJson)
    } catch {
      result.geometry = null
    }
  }
  return result
}

module.exports = { checkSavedGpx, savedPositionGapCount }
