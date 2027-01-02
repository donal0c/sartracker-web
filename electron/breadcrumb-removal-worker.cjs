'use strict'

const { parentPort, workerData } = require('node:worker_threads')

const Database = require('better-sqlite3')
const { previewBreadcrumbRemoval, readBreadcrumbRemovalState } = require('./breadcrumb-removal-query.cjs')
const { readRemovalUndo } = require('./breadcrumb-removals.cjs')

const READS = {
  preview: previewBreadcrumbRemoval,
  state: readBreadcrumbRemovalState,
  undo: readRemovalUndo,
}

if (parentPort === null) throw new Error('Breadcrumb removal worker requires a parent port.')

/** Runs one read-only removal query outside the Electron main isolate. */
function run() {
  let database
  try {
    database = new Database(workerData.databasePath, { readonly: true, fileMustExist: true })
    database.pragma('query_only = ON')
    const result = READS[workerData.kind](database, workerData.query)
    parentPort.postMessage({ type: 'complete', result })
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  } finally {
    database?.close()
    parentPort.close()
  }
}

run()
