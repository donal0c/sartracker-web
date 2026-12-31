const path = require('node:path')
const { createHash } = require('node:crypto')
const { parentPort, threadId, workerData } = require('node:worker_threads')

const Database = require('better-sqlite3')
const { SaxesParser } = require('saxes')
const {
  RETIRED_GPX_CHANGED_MESSAGE,
  finishGpxImportBatch,
  readRetiredGpxSource,
  recordGpxImportFailure,
  recordGpxImportSourceReceipt,
  retainGpxImportSourceBytes,
  startGpxImportBatch,
  upsertGpxEvidenceChunked,
} = require('./mission-store.cjs')
const { readBoundedGpxSource } = require('./gpx-source-reader.cjs')
const { waitForForegroundWrites } = require('./foreground-write-priority.cjs')
const {
  normalizeRawGpxPath,
  validateGpxImportEnvelope,
} = require('./gpx-import-envelope.cjs')

if (parentPort === null) throw new Error('GPX evidence worker requires a parent message port.')

async function run() {
  let database
  /**
   * Reports that the worker is alive, then waits outside every GPX transaction
   * while foreground writes are admitted. The runner treats silence as a stall,
   * so a large batch is never mistaken for a hung one [DON-350] [M-36].
   */
  const beforeWrite = () => {
    postHeartbeat()
    return waitForForegroundWrites(workerData.foregroundWriterBuffer)
  }
  try {
    const envelope = validateGpxImportEnvelope(workerData)
    const databasePath = normalizeRawGpxPath(workerData.databasePath, 'GPX database path')
    const scalarParsers = await import('../shared/gpx-source-scalars.mjs')
    await beforeWrite()
    database = new Database(databasePath)
    database.pragma('foreign_keys = ON')
    requireDurableGpxWrites(database)
    const imports = []
    const failures = []
    if (workerData.receiptsStarted !== true) {
      startGpxImportBatch(database, {
        batchId: workerData.batchId,
        missionId: envelope.missionId,
        totalFiles: envelope.paths.length,
      })
    }
    for (const [index, sourcePath] of envelope.paths.entries()) {
      let normalizedPath = sourcePath
      let sourceBytes = null
      postHeartbeat()
      try {
        normalizedPath = validatePath(sourcePath)
        if (workerData.receiptsStarted !== true) {
          await beforeWrite()
          recordGpxImportSourceReceipt(database, {
            batchId: workerData.batchId,
            missionId: envelope.missionId,
            sourcePath: normalizedPath,
            fileName: path.basename(normalizedPath),
          })
        }
        pauseForForcedKill('pending', index)
        sourceBytes = await readBoundedGpxSource(normalizedPath)
        const contentSha256 = createHash('sha256').update(sourceBytes).digest('hex')
        // A watched scan reaches a retired path only when its bytes changed.
        // Refuse before parsing, so malformed new bytes give the same one issue.
        if (envelope.skipRetiredSources === true) {
          const retired = readRetiredGpxSource(database, envelope.missionId, normalizedPath)
          if (retired !== undefined && retired.content_sha256 !== contentSha256) {
            throw new Error(RETIRED_GPX_CHANGED_MESSAGE)
          }
        }
        const sourceBytesBase64 = sourceBytes.toString('base64')
        await beforeWrite()
        retainGpxImportSourceBytes(database, {
          batchId: workerData.batchId,
          missionId: envelope.missionId,
          sourcePath: normalizedPath,
          contentSha256,
          sourceBytesBase64,
        })
        pauseForForcedKill('retained', index)
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes)
        const parsed = parseGpxEvidence(decoded, path.basename(normalizedPath), scalarParsers)
        const stored = await upsertGpxEvidenceChunked(database, {
          mission_id: envelope.missionId,
          source_path: normalizedPath,
          file_name: path.basename(normalizedPath),
          display_name: path.basename(normalizedPath).replace(/\.[^.]+$/u, ''),
          geometry_json: parsed.geometryJson,
          metadata_json: JSON.stringify({
            trackCount: parsed.trackCount,
            pointCount: parsed.points.length,
            rejectionCount: parsed.rejections.length,
            timingClass: parsed.timingClass,
            workerParsed: true,
          }),
          content_sha256: contentSha256,
          source_bytes_base64: sourceBytesBase64,
          timing_class: parsed.timingClass,
          points: parsed.points,
          rejections: parsed.rejections,
          // Only a deliberate import brings a retired track back [DON-309].
          restore_retired: envelope.skipRetiredSources !== true,
        }, 25, {
          batchId: workerData.batchId,
          missionId: envelope.missionId,
          sourcePath: normalizedPath,
        }, beforeWrite)
        imports.push({
          id: stored.id,
          mission_id: stored.mission_id,
          source_path: stored.source_path,
          file_name: stored.file_name,
          display_name: stored.display_name,
          content_sha256: stored.content_sha256,
          timing_class: stored.timing_class,
          outing_id: stored.outing_id,
          revision_sequence: stored.revision_sequence,
          imported_at: stored.imported_at,
          updated_at: stored.updated_at,
          ...(stored.separated_from_import_id === undefined
            ? {} : { separated_from_import_id: stored.separated_from_import_id }),
        })
      } catch (error) {
        const reason = error instanceof TypeError && /encoded data/u.test(error.message)
          ? 'GPX source is not valid UTF-8.'
          : error instanceof Error ? error.message : String(error)
        await beforeWrite()
        recordGpxImportFailure(database, {
          batchId: workerData.batchId,
          missionId: envelope.missionId,
          sourcePath: normalizedPath,
          fileName: path.basename(normalizedPath),
          contentSha256: sourceBytes === null ? null : createHash('sha256').update(sourceBytes).digest('hex'),
          sourceBytesBase64: sourceBytes === null ? null : sourceBytes.toString('base64'),
          reason,
          rejections: Array.isArray(error?.gpxRejections) ? error.gpxRejections : [],
          dedupeRepeatedFailure: envelope.skipRetiredSources === true,
        })
        failures.push({ sourcePath: normalizedPath, reason })
      }
      parentPort.postMessage({ type: 'progress', completed: index + 1, total: envelope.paths.length })
    }
    await beforeWrite()
    finishGpxImportBatch(database, workerData.batchId, envelope.missionId)
    parentPort.postMessage({ type: 'complete', workerThreadId: threadId, imports, failures })
  } catch (error) {
    parentPort.postMessage({
      type: 'error',
      name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    database?.close()
    parentPort.close()
  }
}

/** FULL is connection-local. Check this writer before even the first receipt [DON-432]. */
function requireDurableGpxWrites(database) {
  try {
    const journal = database.pragma('journal_mode = WAL', { simple: true })
    database.pragma('synchronous = FULL')
    const synchronous = database.pragma('synchronous', { simple: true })
    if (journal === 'wal' && synchronous === 2) return
    throw new Error(`Unexpected SQLite settings (journal=${journal}, synchronous=${synchronous}).`)
  } catch (error) {
    console.error('GPX storage check failed.', error)
    throw new Error('SAR Tracker cannot confirm safe storage for this import. Keep the original GPX files and check the disk before retrying.')
  }
}

/** Parses ordered GPX evidence with explicit point/segment rejection provenance. */
function parseGpxEvidence(contents, fileName, scalarParsers) {
  const parser = new SaxesParser({ xmlns: true })
  const segments = []
  const points = []
  const rejections = []
  let trackName = null
  let trackPointStart = 0
  let segmentIndex = -1
  let pointIndex = -1
  let segmentPoints = null
  let point = null
  let capture = null
  let capturedText = ''
  const frames = []
  let namespace = null

  // Throw immediately: saxes must never recover into a partially accepted document.
  parser.on('error', () => { throw new Error(`GPX file could not be parsed: ${fileName}`) })
  parser.on('doctype', () => { throw new Error('GPX document type is not supported.') })
  parser.on('opentag', (tag) => {
    const parent = frames.at(-1)
    if (capture !== null) {
      const field = { 'track-name': 'name', elevation: 'ele', timestamp: 'time' }[capture]
      throw new Error(`GPX ${field} must be a single text value.`)
    }
    if (parent === undefined) {
      if (tag.local !== 'gpx' || !['', 'http://www.topografix.com/GPX/1/0', 'http://www.topografix.com/GPX/1/1'].includes(tag.uri)) {
        throw new Error('GPX document root is not supported.')
      }
      namespace = tag.uri
    }
    const expectedParent = { trk: 'gpx', trkseg: 'trk', trkpt: 'trkseg', name: 'trk', ele: 'trkpt', time: 'trkpt' }
    const name = tag.uri === namespace && (parent === undefined || parent.name === expectedParent[tag.local])
      ? tag.local : null
    const opaqueExtension = parent?.opaqueExtension === true || tag.local === 'extensions'
    if (!opaqueExtension && ['trk', 'trkseg', 'trkpt'].includes(tag.local) && name === null) {
      throw new Error(`GPX ${tag.uri !== namespace ? 'namespace_mismatch' : 'non_canonical_structure'}: ${tag.local}.`)
    }
    if (['name', 'ele', 'time'].includes(name)) {
      if (parent.scalars.has(name)) throw new Error(`GPX ${name} must be a single text value.`)
      parent.scalars.add(name)
    }
    frames.push({ name, scalars: new Set(), opaqueExtension })
    if (name === 'trk') { trackName = null; trackPointStart = points.length }
    if (name === 'trkseg') {
      segmentIndex += 1
      pointIndex = -1
      segmentPoints = []
    }
    if (name === 'trkpt') {
      pointIndex += 1
      point = { latSource: attributeValue(tag.attributes.lat), lonSource: attributeValue(tag.attributes.lon), elevationSource: null, timestampSource: null }
    }
    if (name === 'name' && point === null && segmentPoints === null) beginCapture('track-name')
    if (name === 'ele' && point !== null) beginCapture('elevation')
    if (name === 'time' && point !== null) beginCapture('timestamp')
  })
  parser.on('text', (value) => { if (capture !== null) capturedText += value })
  parser.on('cdata', (value) => { if (capture !== null) capturedText += value })
  parser.on('closetag', () => {
    const { name } = frames.pop()
    if (name === 'name' && capture === 'track-name') {
      trackName = capturedText.trim() || null
      endCapture()
    }
    if (name === 'ele' && capture === 'elevation' && point !== null) {
      point.elevationSource = capturedText.trim()
      endCapture()
    }
    if (name === 'time' && capture === 'timestamp' && point !== null) {
      point.timestampSource = capturedText.trim()
      endCapture()
    }
    if (name === 'trkpt' && point !== null && segmentPoints !== null) {
      const parsedPoint = normalizePoint(
        point,
        trackName,
        segmentIndex,
        pointIndex,
        rejections,
        scalarParsers,
      )
      if (parsedPoint !== null) {
        points.push(parsedPoint)
        segmentPoints.push([parsedPoint.lon, parsedPoint.lat])
      }
      point = null
    }
    if (name === 'trkseg' && segmentPoints !== null) {
      if (segmentPoints.length >= 2) segments.push(segmentPoints)
      else rejections.push({ kind: 'segment', segment_index: segmentIndex, point_index: null, reason: 'insufficient_segment_points', source_value: String(segmentPoints.length) })
      segmentPoints = null
    }
    if (name === 'trk') {
      for (let index = trackPointStart; index < points.length; index += 1) points[index].track_name = trackName
    }
  })
  try {
    parser.write(contents).close()
  } catch (error) {
    throw withGpxRejections(error, rejections)
  }
  if (segments.length === 0) {
    throw withGpxRejections(
      new Error('GPX file does not contain any track segments.'),
      rejections,
    )
  }
  const dated = points.filter((entry) => entry.timestamp !== null).length
  return {
    geometryJson: JSON.stringify({ type: 'MultiLineString', coordinates: segments }),
    trackCount: segments.length,
    points,
    rejections,
    timingClass: dated === 0 ? 'undated' : dated === points.length ? 'fully_dated' : 'partially_dated',
  }

  function beginCapture(nextCapture) { capture = nextCapture; capturedText = '' }
  function endCapture() { capture = null; capturedText = '' }
}

/** Adds already-observed parser rejections to a source-level failure without changing its reason. */
function withGpxRejections(error, rejections) {
  const failure = error instanceof Error ? error : new Error(String(error))
  failure.gpxRejections = rejections.map((entry) => ({ ...entry }))
  return failure
}

function normalizePoint(source, trackName, segmentIndex, pointIndex, rejections, scalarParsers) {
  const lat = scalarParsers.parseGpxDecimal(source.latSource)
  const lon = scalarParsers.parseGpxDecimal(source.lonSource)
  if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_coordinates', source_value: `lat=${source.latSource ?? ''};lon=${source.lonSource ?? ''}` })
    return null
  }
  const elevation = scalarParsers.parseGpxDecimal(source.elevationSource)
  if (source.elevationSource !== null && elevation === null) rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_elevation', source_value: source.elevationSource })
  const timestamp = scalarParsers.parseExplicitGpxTimestamp(source.timestampSource)
  if (source.timestampSource !== null && timestamp === null) rejections.push({ kind: 'point', segment_index: segmentIndex, point_index: pointIndex, reason: 'invalid_timestamp', source_value: source.timestampSource })
  return { segment_index: segmentIndex, point_index: pointIndex, track_name: trackName, lat, lon, elevation, timestamp }
}

function attributeValue(value) {
  if (typeof value === 'string') return value
  return typeof value?.value === 'string' ? value.value : null
}

function validatePath(value) {
  const normalized = normalizeRawGpxPath(value, 'GPX evidence worker path')
  if (!path.isAbsolute(normalized) || path.extname(normalized).toLowerCase() !== '.gpx') {
    throw new Error('GPX evidence worker path is invalid.')
  }
  return path.normalize(normalized)
}

/** Tells the runner this worker is still making progress. */
function postHeartbeat() {
  parentPort.postMessage({ type: 'heartbeat' })
}

/** Holds the worker at one durable boundary until the forced-kill harness terminates the process. */
function pauseForForcedKill(phase, index) {
  if (workerData.pauseAfter !== phase) return
  if (workerData.pauseAtPathIndex !== null && workerData.pauseAtPathIndex !== undefined
    && workerData.pauseAtPathIndex !== index) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}

run()

module.exports = { parseGpxEvidence }
