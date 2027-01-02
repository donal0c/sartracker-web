'use strict'

const path = require('node:path')

const { Worker } = require('./mission-worker.cjs')

const WORKER_PATH = path.join(__dirname, 'breadcrumb-removal-worker.cjs')
const TIMEOUT_MS = 60_000

/**
 * Runs breadcrumb removal reads off the main thread, one of each kind at a
 * time. Every returned promise carries `workerExited`, so cleanup and shutdown
 * can wait for the reader itself, not only its answer.
 */
function createBreadcrumbRemovalRunner({ databasePath, workerPath = WORKER_PATH }) {
  const lanes = new Map()
  const active = new Set()
  let closing = false

  /** Starts one worker and settles only once it has gone. */
  function start(task) {
    if (task.cancelled !== null) return Promise.resolve(task.reject(task.cancelled))
    return new Promise(done => {
      let worker
      let result = null
      let failure = null
      try {
        worker = new Worker(workerPath, { workerData: { databasePath, kind: task.kind, query: task.query } })
      } catch (error) {
        task.reject(error)
        done()
        return
      }
      const stop = error => {
        failure ??= error
        void worker.terminate().catch(() => undefined)
      }
      const timeout = setTimeout(() => stop(new Error('Reading breadcrumbs took too long. Try fewer people or a shorter time.')), TIMEOUT_MS)
      task.stop = stop
      worker.once('message', message => {
        if (message?.type === 'complete') result = { value: message.result }
        else failure ??= new Error(String(message?.message ?? 'Breadcrumbs could not be read.').slice(0, 500))
      })
      worker.once('error', error => { failure ??= error })
      worker.once('exit', () => {
        clearTimeout(timeout)
        if (failure !== null) task.reject(failure)
        else if (result !== null) task.resolve(result.value)
        else task.reject(new Error('Breadcrumbs could not be read. Try again.'))
        done()
      })
    })
  }

  /** Queues one read behind the last of its kind. */
  function run(kind, query) {
    const task = { kind, query, cancelled: closing ? closingError() : null, stop: null, started: false }
    const answer = new Promise((resolve, reject) => Object.assign(task, { resolve, reject }))
    const workerExited = (lanes.get(kind) ?? Promise.resolve()).then(() => {
      task.started = true
      return start(task)
    }).finally(() => active.delete(task))
    lanes.set(kind, workerExited)
    active.add(task)
    task.promise = Object.defineProperty(answer, 'workerExited', { value: workerExited })
    return task
  }

  /** Stops a read whose answer is no longer wanted, whether or not it has started. */
  function cancel(task, error) {
    task.cancelled ??= error
    task.stop?.(error)
  }

  return {
    run,
    cancel,
    /** Finds a read that has not started, so its answer will still be current. */
    findQueued: (kind, missionId) => [...active].find(task => task.kind === kind && !task.started &&
      task.cancelled === null && task.query.missionId === missionId),
    /** Refuses new reads and stops the rest. */
    close() {
      closing = true
      for (const task of active) cancel(task, closingError())
    },
  }
}

/** Shutdown already treats an abort as expected. */
function closingError() {
  return Object.assign(new Error('The mission store is closing. Breadcrumbs were not read.'), { name: 'AbortError' })
}

module.exports = { createBreadcrumbRemovalRunner }
