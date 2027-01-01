const { parentPort, workerData } = require('node:worker_threads')
const { openMissionReplayDatabase } = require('./mission-replay-database.cjs')
const { checkSavedGpx } = require('./gpx-saved-integrity.cjs')

/** Recheck at most one bounded page. Never send source XML or full-resolution points to main. */
const database = openMissionReplayDatabase(workerData.databasePath, { archiveReview: true })
try {
  let bytesLeft = 16 * 1024 * 1024
  for (const { id, revision, hash } of workerData.sources) {
    if (bytesLeft <= 0) {
      parentPort.postMessage({ id, unverified: true })
      continue
    }
    const { geometry, exclusions, unverified, bytes } = checkSavedGpx(database, id, revision, hash, true)
    bytesLeft -= bytes
    parentPort.postMessage({ id, checked: true, geometry, positionGapCount: exclusions?.length, unverified })
  }
} finally {
  database.close()
}
