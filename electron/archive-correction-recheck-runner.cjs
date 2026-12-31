'use strict'

const path = require('node:path')

const { Worker } = require('./mission-worker.cjs')

/**
 * Starts the recheck of one saved correction outside the main thread, because it reads
 * every restored photo. Resolves with the proven unlock event ID, or null and the reason.
 * The caller owns `cancel` and `workerExited`, as for other archive work.
 */
function startArchiveCorrectionRecheck({ databasePath }) {
  const worker = new Worker(path.join(__dirname, 'archive-correction-recheck-worker.cjs'), {
    workerData: { databasePath },
  })
  let result = null
  const workerExited = new Promise((resolve) => { worker.once('exit', () => resolve()) })
  const completion = new Promise((resolve, reject) => {
    worker.once('message', (message) => { result = message })
    worker.once('error', reject)
    worker.once('exit', () => {
      if (result === null) reject(new Error('Archive correction recheck stopped before it finished.'))
      else resolve(result)
    })
  })
  return Object.assign(completion, { workerExited, cancel: () => { void worker.terminate().catch(() => undefined) } })
}

module.exports = { startArchiveCorrectionRecheck }
