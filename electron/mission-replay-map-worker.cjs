const { parentPort, threadId, workerData } = require('node:worker_threads')

const { assertReplayResultBounded } = require('./mission-replay-message-policy.cjs')
const { openMissionReplayDatabase } = require('./mission-replay-database.cjs')
const { readReplayPagingDiagnostic } = require('./mission-replay-paging-diagnostic.cjs')
const {
  hasMissionReplayEvidenceChanged,
  readMissionReplayObjectChunk,
  readMissionReplayTrackChunk,
} = require('./mission-replay-query.cjs')

if (parentPort === null) throw new Error('Mission replay map worker requires a parent message port.')

let database = null
let snapshotStartedAt = 0

/** Ends the pinned read snapshot so SQLite can checkpoint past it. */
function releaseSnapshot() {
  if (database?.inTransaction === true) database.exec('COMMIT')
}

/**
 * Pins one read snapshot across pages, replacing it once it reaches its age
 * limit. A replacement is safe because every page rechecks the generation and
 * eligible counts it continues from, and refuses if either moved.
 */
function pinSnapshot() {
  if (database.inTransaction && performance.now() - snapshotStartedAt >= workerData.snapshotLimitMs) {
    releaseSnapshot()
  }
  if (!database.inTransaction) {
    database.exec('BEGIN')
    snapshotStartedAt = performance.now()
  }
}

/** Reads one bounded map page, or compares the finished load with current evidence. */
function readMapRequest(kind, query) {
  database ??= openMissionReplayDatabase(workerData.databasePath)
  if (kind === 'finish') {
    releaseSnapshot()
    return {
      missionId: query.missionId,
      selectedTime: query.selectedTime,
      evidenceChanged: hasMissionReplayEvidenceChanged(database, query),
    }
  }
  pinSnapshot()
  return kind === 'chunk'
    ? readMissionReplayTrackChunk(database, query)
    : readMissionReplayObjectChunk(database, query)
}

parentPort.on('message', (message) => {
  if (message.type === 'close') {
    database?.close()
    parentPort.close()
    return
  }
  try {
    const result = readMapRequest(message.kind, message.query)
    assertReplayResultBounded(result, message.query.trackLimit)
    parentPort.postMessage({ type: 'complete', workerThreadId: threadId, result })
  } catch (error) {
    const diagnostic = readReplayPagingDiagnostic(error)
    parentPort.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      ...(diagnostic === null ? {} : { replayPagingDiagnostic: diagnostic }),
    })
  }
})
