const { parentPort, threadId, workerData } = require('node:worker_threads')

const { assertReplayResultBounded } = require('./mission-replay-message-policy.cjs')
const { ArchiveReviewSourceError } = require('./archive-review-result-projection.cjs')
const { openMissionReplayDatabase } = require('./mission-replay-database.cjs')
const { enableGpxDisplay } = require('./gpx-replay-display.cjs')
const { enableBreadcrumbRemovalDisplay } = require('./breadcrumb-removals.cjs')
const { readReplayPagingDiagnostic } = require('./mission-replay-paging-diagnostic.cjs')
const {
  readMissionReplayObjectChunk,
  readMissionReplayFilterPage,
  readMissionReplayState,
  readMissionReplayTrackChunk,
} = require('./mission-replay-query.cjs')

if (parentPort === null) throw new Error('Mission replay worker requires a parent message port.')

/** Runs one read-only replay snapshot outside the Electron main isolate. */
function run() {
  let database
  try {
    database = openMissionReplayDatabase(workerData.databasePath, {
      archiveReview: workerData.archiveReview === true,
    })
    const display = enableGpxDisplay(database, workerData.gpxChecks)
    const removalClock = workerData.removalClock ?? new Map()
    enableBreadcrumbRemovalDisplay(database, removalClock)
    const archiveSessionDirectory = workerData.archiveReview === true ? workerData.archiveSessionDirectory : undefined
    const result = workerData.kind === 'chunk'
      ? readMissionReplayTrackChunk(database, workerData.query)
      : workerData.kind === 'objects'
        ? readMissionReplayObjectChunk(database, workerData.query, archiveSessionDirectory)
        : workerData.kind === 'filters'
          ? readMissionReplayFilterPage(database, workerData.query)
          : readMissionReplayState(database, workerData.query, archiveSessionDirectory)
    assertReplayResultBounded(result, workerData.query.trackLimit)
    parentPort.postMessage({ type: 'complete', workerThreadId: threadId, result, gpxChecks: display.additions, removalClock })
  } catch (error) {
    const diagnostic = readReplayPagingDiagnostic(error)
    parentPort.postMessage({
      type: 'error',
      name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ArchiveReviewSourceError ? { archiveReviewResultCode: error.code } : {}),
      ...(diagnostic === null ? {} : { replayPagingDiagnostic: diagnostic }),
    })
  } finally {
    database?.close()
    parentPort.close()
  }
}

run()
