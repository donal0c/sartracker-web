'use strict'

const { parentPort, workerData } = require('node:worker_threads')

const Database = require('better-sqlite3')
const { proveCorrectionRestore } = require('./archive-correction-reverification.cjs')

/** Checks one saved correction and its photo files without writing to the live store. */
function runRecheck() {
  let database
  try {
    database = new Database(workerData.databasePath, { readonly: true, fileMustExist: true })
    parentPort.postMessage({ provenEventId: proveCorrectionRestore(database, workerData.databasePath), code: null })
  } catch (error) {
    parentPort.postMessage({
      provenEventId: null,
      code: typeof error?.code === 'string' ? error.code : 'ARCHIVE_CORRECTION_RECHECK_FAILED',
    })
  } finally {
    database?.close()
  }
}

runRecheck()
