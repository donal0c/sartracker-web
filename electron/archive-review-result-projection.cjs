'use strict'

const path = require('node:path')

const MAX_SCRUB_DEPTH = 32
const MAX_SCRUB_NODES = 1_000_000

/** Stable archive-review source failure. */
class ArchiveReviewSourceError extends Error {
  /** Creates a typed non-reflective read-source failure. */
  constructor(code, message) {
    super(message)
    this.name = 'ArchiveReviewSourceError'
    this.code = code
  }
}

/** Recreates only recognized privacy projection failures from an archive worker. */
function archiveReviewProjectionError(code) {
  if (code === 'ARCHIVE_REVIEW_RESULT_INVALID') {
    return new ArchiveReviewSourceError(code, 'Archived evidence contains an invalid JSON envelope.')
  }
  if (code === 'ARCHIVE_REVIEW_RESULT_LIMIT') {
    return new ArchiveReviewSourceError(code, 'Archived evidence exceeds the safe Review projection limit; no partial result was displayed.')
  }
  return null
}

/** Returns true for path-bearing fields whose private directory components must not cross IPC. */
function isPortableEvidencePathKey(key) {
  return typeof key === 'string' && /(?:path|directory)$/iu.test(key)
}

/** Removes private paths from one JSON-encoded archive evidence envelope. */
function scrubJsonEnvelope(value, sessionDirectory, context, depth) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw archiveReviewProjectionError('ARCHIVE_REVIEW_RESULT_INVALID')
  }
  return JSON.stringify(scrubSessionPaths(parsed, sessionDirectory, null, context, depth + 1))
}

/** Refuses partial evidence when the privacy projection exceeds its structural budget. */
function resultProjectionLimit() {
  return archiveReviewProjectionError('ARCHIVE_REVIEW_RESULT_LIMIT')
}

/** Removes any private or app-owned restored-session path from a result projection. */
function scrubSessionPaths(
  value,
  sessionDirectory,
  key = null,
  context = { remainingNodes: MAX_SCRUB_NODES, seen: new WeakSet() },
  depth = 0,
) {
  if (depth > MAX_SCRUB_DEPTH || context.remainingNodes < 1) throw resultProjectionLimit()
  context.remainingNodes -= 1
  if (typeof value === 'string') {
    if (typeof key === 'string' && (key.endsWith('_json') || key.endsWith('Json'))) {
      return scrubJsonEnvelope(value, sessionDirectory, context, depth)
    }
    if (isPortableEvidencePathKey(key)) {
      return portableBasename(value)
    }
    if (value === sessionDirectory || value.startsWith(`${sessionDirectory}${path.sep}`)) {
      return null
    }
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > context.remainingNodes) throw resultProjectionLimit()
    return value.map((entry) => scrubSessionPaths(
      entry,
      sessionDirectory,
      key,
      context,
      depth + 1,
    ))
  }
  if (value !== null && typeof value === 'object') {
    if (context.seen.has(value)) throw resultProjectionLimit()
    context.seen.add(value)
    const entries = Object.entries(value)
    if (entries.length > context.remainingNodes) throw resultProjectionLimit()
    const result = Object.fromEntries(entries.map(([childKey, child]) => [
      childKey,
      scrubSessionPaths(child, sessionDirectory, childKey, context, depth + 1),
    ]))
    context.seen.delete(value)
    return result
  }
  return value
}

/** Returns one portable filename from a historical absolute attachment path. */
function portableBasename(value) {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/u, '')
  const basename = normalized.split('/').at(-1)
  return basename === undefined || basename === '' || /^[a-z]:$/iu.test(basename)
    ? null
    : basename
}

/** Identifies line drawings whose optional bearing metadata can be absent. */
function isArchiveBearingDrawing(drawing) {
  return drawing?.type === 'line' || drawing?.type === 'bearing_line'
}

/** Withholds unreadable optional metadata on typed lines before the privacy projection. */
function omitUnreadableBearingMetadata(drawing) {
  if (!isArchiveBearingDrawing(drawing) || typeof drawing.metadata_json !== 'string') return drawing
  try {
    JSON.parse(drawing.metadata_json)
    return drawing
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { ...drawing, metadata_json: null }
  }
}

module.exports = {
  ArchiveReviewSourceError,
  archiveReviewProjectionError,
  isArchiveBearingDrawing,
  omitUnreadableBearingMetadata,
  portableBasename,
  scrubSessionPaths,
}
