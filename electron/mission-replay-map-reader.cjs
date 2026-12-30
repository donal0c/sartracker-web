const path = require('node:path')
const { Worker } = require('./mission-worker.cjs')
const {
  createAbortError,
  reportPagingFailure,
  safeMessage,
  validateBoundedReplayMessage,
} = require('./mission-replay-runner.cjs')

const DEFAULT_WORKER_PATH = path.join(__dirname, 'mission-replay-map-worker.cjs')
const PAGE_TIMEOUT_MS = 30_000
// The worker releases its snapshot at this age, so live writes can checkpoint past it.
const SNAPSHOT_LIMIT_MS = 15_000
// Closes the worker when the renderer stops asking for pages. Shorter limits would
// drop the pinned evidence whenever drawing one page is slow.
const IDLE_LIMIT_MS = SNAPSHOT_LIMIT_MS
// After a comparison no snapshot is held; only a repeat comparison may follow.
const FINISHED_IDLE_LIMIT_MS = 2_000

/**
 * Serves the pages of one Replay map load from one worker, one read-only
 * connection and one snapshot pinned from the seek onwards. The reader closes
 * itself after a failure, a cancellation or an idle period, and the worker drops
 * the snapshot at the first comparison or its age limit, whichever comes first.
 *
 * @param {object} input
 * @param {string} input.databasePath
 * @param {Promise<unknown>} [input.ready] Settles when an earlier worker has exited.
 * @param {number} [input.snapshotLimitMs]
 * @param {number} [input.idleLimitMs]
 * @param {(options: object) => object} [input.createWorker]
 */
function createMissionReplayMapReader(input) {
  let resolveWorkerExit
  const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
  let worker = null
  let pending = null
  let retired = false
  let timer = null

  /** Replaces the only lifetime timer, which always leads to the worker exiting. */
  const setTimer = (callback, delayMs) => {
    clearTimeout(timer)
    timer = setTimeout(callback, delayMs)
  }

  /** Detaches and returns the outstanding page so it can settle exactly once. */
  const takePending = () => {
    const page = pending
    pending = null
    page?.signal?.removeEventListener('abort', page.abort)
    return page
  }

  /** Stops the worker immediately and rejects the outstanding page. */
  const terminate = (error) => {
    retired = true
    clearTimeout(timer)
    takePending()?.reject(error)
    if (worker === null) resolveWorkerExit()
    else void worker.terminate().catch(() => undefined)
  }

  /** Lets an outstanding page finish, then closes the connection and worker. */
  const retire = () => {
    if (retired) return
    retired = true
    if (worker === null) {
      if (pending === null) resolveWorkerExit()
      return
    }
    worker.postMessage({ type: 'close' })
    if (pending === null) setTimer(() => terminate(createAbortError()), PAGE_TIMEOUT_MS)
  }

  /** Settles one page and decides whether the worker can serve another. */
  const handleMessage = (message) => {
    const page = takePending()
    if (page === null) return
    const failure = validateBoundedReplayMessage(message, page.query.trackLimit)
    if (retired) setTimer(() => terminate(createAbortError()), PAGE_TIMEOUT_MS)
    else if (failure !== null) retire()
    else setTimer(retire, page.kind === 'finish' ? FINISHED_IDLE_LIMIT_MS : input.idleLimitMs ?? IDLE_LIMIT_MS)
    if (failure === null) {
      page.resolve(message.result)
      return
    }
    reportPagingFailure(message)
    page.reject(new Error(`Mission replay worker failed: ${safeMessage(failure)}`))
  }

  /** Starts the worker for the first page of this load. */
  const startWorker = () => {
    const options = { workerData: {
      databasePath: input.databasePath,
      snapshotLimitMs: input.snapshotLimitMs ?? SNAPSHOT_LIMIT_MS,
    } }
    worker = input.createWorker?.(options) ?? new Worker(DEFAULT_WORKER_PATH, options)
    worker.on('message', handleMessage)
    worker.once('error', (error) => terminate(
      new Error(`Mission replay worker failed: ${safeMessage(error.message)}`),
    ))
    worker.once('exit', (code) => {
      retired = true
      clearTimeout(timer)
      takePending()?.reject(new Error(`Mission replay worker failed: exited with code ${code}.`))
      resolveWorkerExit()
    })
  }

  /** Sends the outstanding page once no other Replay worker is running. */
  const sendPending = () => {
    const page = pending
    if (page === null) return
    try {
      if (worker === null) startWorker()
      setTimer(() => terminate(new Error('Mission replay worker timed out.')), PAGE_TIMEOUT_MS)
      worker.postMessage({ type: 'read', kind: page.kind, query: page.query })
      if (retired) worker.postMessage({ type: 'close' })
    } catch (error) {
      terminate(error)
    }
  }

  return Object.freeze({
    /** Settles after the worker has physically exited and released its connection. */
    workerExited,
    /** Reports that a later page must use a new reader. */
    get retired() { return retired },
    /** Reports that a page is outstanding, so an overlapping read needs its own reader. */
    get busy() { return pending !== null },
    retire,
    /** Reads one validated page; the caller must wait for it before asking for another. */
    read({ query, kind, signal }) {
      if (signal?.aborted === true) return Promise.reject(createAbortError())
      if (retired || pending !== null) {
        return Promise.reject(new Error('Mission replay map reader is not available.'))
      }
      return new Promise((resolve, reject) => {
        const abort = () => terminate(createAbortError())
        pending = { query, kind, signal, resolve, reject, abort }
        signal?.addEventListener('abort', abort, { once: true })
        clearTimeout(timer)
        if (worker === null) void Promise.resolve(input.ready).then(sendPending)
        else sendPending()
      })
    },
  })
}

module.exports = { createMissionReplayMapReader }
