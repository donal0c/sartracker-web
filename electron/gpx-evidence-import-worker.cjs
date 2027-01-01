const path = require('node:path')
const { createHash } = require('node:crypto')
const { parentPort, threadId, workerData } = require('node:worker_threads')

const Database = require('better-sqlite3')
const { parseGpxEvidence } = require('./gpx-evidence-parser.cjs')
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
        sourceBytes = await readBoundedGpxSource(normalizedPath, envelope.areaScan)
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
          new_track_color: '#FF0000',
          metadata_json: JSON.stringify({
            trackCount: parsed.trackCount,
            pointCount: parsed.points.length,
            rejectionCount: parsed.rejections.length,
            timingClass: parsed.timingClass,
            workerParsed: true,
            positionGapCount: parsed.positionGapCount,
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
          ...(stored.duplicate ? { duplicate: true } : {}),
          ...(stored.restored ? { restored: true } : {}),
          positionGapCount: parsed.positionGapCount,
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
          : error instanceof Error && error.message.startsWith('The same retained GPX bytes cannot change evidence fields')
            ? 'The saved GPX evidence differs from this reading of the same file. The original is unchanged. Check the saved track for gaps.'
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
