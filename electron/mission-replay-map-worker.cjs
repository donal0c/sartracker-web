const { parentPort, threadId, workerData } = require('node:worker_threads')

const { assertReplayResultBounded } = require('./mission-replay-message-policy.cjs')
const { openMissionReplayDatabase } = require('./mission-replay-database.cjs')
const { enableGpxDisplay } = require('./gpx-replay-display.cjs')
const { enableBreadcrumbRemovalDisplay } = require('./breadcrumb-removals.cjs')
const { readReplayPagingDiagnostic } = require('./mission-replay-paging-diagnostic.cjs')
const {
  hasMissionReplayEvidenceChanged,
  readMissionReplayObjectChunk,
  readMissionReplayState,
  readMissionReplayTrackChunk,
} = require('./mission-replay-query.cjs')

if (parentPort === null) throw new Error('Mission replay map worker requires a parent message port.')

let database = null
const removalClock = workerData.removalClock ?? new Map()
let snapshotStartedAt = 0
let snapshotTimer = null

/** Ends the pinned read snapshot so SQLite can checkpoint past it. */
function releaseSnapshot() {
  clearTimeout(snapshotTimer)
  if (database?.inTransaction === true) database.exec('COMMIT')
}

/**
 * Pins one read snapshot across pages. It is dropped at its age limit even if no
 * page is asked for, and the next page then pins a new one. A replacement is safe
 * because every page rechecks the generation and eligible counts it continues
 * from, and refuses if either moved.
 */
function pinSnapshot() {
  if (database.inTransaction && performance.now() - snapshotStartedAt >= workerData.snapshotLimitMs) {
    releaseSnapshot()
  }
  if (!database.inTransaction) {
    database.exec('BEGIN')
    snapshotStartedAt = performance.now()
    snapshotTimer = setTimeout(releaseSnapshot, workerData.snapshotLimitMs)
  }
}

/** Reads the seek or one bounded map page, or compares the load with current evidence. */
function readMapRequest(kind, query) {
  if (!database) {
    database = openMissionReplayDatabase(workerData.databasePath)
    enableGpxDisplay(database, workerData.gpxChecks)
    enableBreadcrumbRemovalDisplay(database, removalClock)
  }
  if (kind === 'finish') {
    releaseSnapshot()
    return {
      missionId: query.missionId,
      selectedTime: query.selectedTime,
      evidenceChanged: hasMissionReplayEvidenceChanged(database, query),
    }
  }
  pinSnapshot()
  if (kind === 'state') return readMissionReplayState(database, query)
  return kind === 'chunk'
    ? readMissionReplayTrackChunk(database, query)
    : readMissionReplayObjectChunk(database, query)
}

parentPort.on('message', (message) => {
  if (message.type === 'close') {
    releaseSnapshot()
    database?.close()
    parentPort.close()
    return
  }
  try {
    const result = readMapRequest(message.kind, message.query)
    assertReplayResultBounded(result, message.query.trackLimit)
    parentPort.postMessage({ type: 'complete', workerThreadId: threadId, result, removalClock })
  } catch (error) {
    const diagnostic = readReplayPagingDiagnostic(error)
    parentPort.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      ...(diagnostic === null ? {} : { replayPagingDiagnostic: diagnostic }),
    })
  }
})
