const { parentPort, workerData } = require('node:worker_threads')
const Database = require('better-sqlite3')

// Instrument only this worker isolate. Observe the actual writer, since another
// connection to the same file can report a different synchronous level.
const pragma = Database.prototype.pragma
const transaction = Database.prototype.transaction
Database.prototype.pragma = function simulateUnavailableSetting(statement, options) {
  if (workerData.refuse === 'exception' && /^synchronous/iu.test(statement)) {
    throw new Error('Simulated SQLite failure')
  }
  if (workerData.refuse === 'full' && /^synchronous\s*=/iu.test(statement)) {
    return pragma.call(this, 'synchronous = NORMAL', options)
  }
  if (workerData.refuse === 'wal' && /^journal_mode/iu.test(statement)) {
    return options?.simple ? 'delete' : [{ journal_mode: 'delete' }]
  }
  return pragma.call(this, statement, options)
}
Database.prototype.transaction = function observeWriter(...args) {
  parentPort.postMessage({
    type: 'writer',
    journal: pragma.call(this, 'journal_mode', { simple: true }),
    synchronous: pragma.call(this, 'synchronous', { simple: true }),
  })
  return transaction.apply(this, args)
}

require('../../electron/gpx-evidence-import-worker.cjs')
