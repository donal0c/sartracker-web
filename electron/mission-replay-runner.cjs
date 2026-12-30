const path = require('node:path')
const { Worker } = require('./mission-worker.cjs')
const { archiveReviewProjectionError } = require('./archive-review-result-projection.cjs')
const { normalizeReplayWorkerQuery } = require('./mission-replay-query.cjs')
const { assertReplayResultBounded } = require('./mission-replay-message-policy.cjs')
const { emitReplayPagingDiagnostic, REPLAY_PAGING_CHANGED_MESSAGE } = require('./mission-replay-paging-diagnostic.cjs')

const DEFAULT_WORKER_PATH = path.join(__dirname, 'mission-replay-worker.cjs')
/** How long a worker may take to exit after it was told to stop. */
const DEFAULT_STOP_GRACE_MS = 10_000

/**
 * Runs one cancellable replay read and terminates obsolete work promptly.
 *
 * A cancelled read settles only when its worker has exited, so a caller can tell
 * stopped work from work still running. `workerStopFailed` resolves with an error if
 * termination fails or the worker outlives the stop grace; it never settles otherwise.
 */
function runMissionReplayInWorker(input) {
  const normalizedQuery = normalizeReplayWorkerQuery(input.query, input.kind)
  if (input.signal?.aborted === true) return Promise.reject(createAbortError())
  let resolveWorkerExit
  const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
  let resolveStopFailed
  const workerStopFailed = new Promise((resolve) => { resolveStopFailed = resolve })
  const result = new Promise((resolve, reject) => {
    let worker
    try {
      const workerOptions = {
        workerData: {
          databasePath: input.databasePath,
          query: normalizedQuery,
          kind: input.kind,
          ...(input.archiveReview === true ? { archiveReview: true } : {}),
          ...(input.archiveReview === true && typeof input.archiveSessionDirectory === 'string'
            ? { archiveSessionDirectory: input.archiveSessionDirectory }
            : {}),
        },
      }
      worker = input.createWorker?.(workerOptions)
        ?? new Worker(input.workerPath ?? DEFAULT_WORKER_PATH, workerOptions)
    } catch (error) {
      resolveWorkerExit()
      reject(error)
      return
    }
    let settled = false
    let completed = null
    let cancellation = null
    let stopTimer = null
    const timeout = setTimeout(() => rejectAndTerminate(new Error('Mission replay worker timed out.')), 30_000)
    const cleanup = () => {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', handleAbort)
    }
    const stopWorker = () => {
      stopTimer = setTimeout(() => resolveStopFailed(createStopError('it is still running')),
        input.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)
      stopTimer.unref()
      void worker.terminate().catch((error) => resolveStopFailed(
        createStopError(safeMessage(error instanceof Error ? error.message : error)),
      ))
    }
    const rejectAndTerminate = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
      stopWorker()
    }
    const handleAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      cancellation = createAbortError()
      stopWorker()
    }
    input.signal?.addEventListener('abort', handleAbort, { once: true })
    worker.once('message', (message) => {
      if (settled) return
      const validationError = validateBoundedReplayMessage(message, normalizedQuery.trackLimit)
      if (validationError === null) {
        completed = message.result
      } else {
        // Emit from the main process before termination can discard worker output.
        if (message?.type === 'error' && message.message === REPLAY_PAGING_CHANGED_MESSAGE) {
          emitReplayPagingDiagnostic(message.replayPagingDiagnostic)
        }
        const archiveError = input.archiveReview === true && message?.type === 'error'
          ? archiveReviewProjectionError(message.archiveReviewResultCode)
          : null
        rejectAndTerminate(archiveError ?? new Error(`Mission replay worker failed: ${safeMessage(validationError)}`))
      }
    })
    worker.once('error', (error) => rejectAndTerminate(
      new Error(`Mission replay worker failed: ${safeMessage(error.message)}`),
    ))
    worker.once('exit', (code) => {
      clearTimeout(stopTimer)
      resolveWorkerExit()
      if (cancellation !== null) reject(cancellation)
      if (settled) return
      settled = true
      cleanup()
      if (code === 0 && completed !== null) resolve(completed)
      else reject(new Error(`Mission replay worker failed: exited with code ${code}.`))
    })
  })
  Object.defineProperty(result, 'workerExited', { value: workerExited })
  Object.defineProperty(result, 'workerStopFailed', { value: workerStopFailed })
  return result
}

function validateBoundedReplayMessage(message, trackLimit) {
  if (message?.type !== 'complete' || !Number.isInteger(message.workerThreadId)) {
    return message?.message ?? 'invalid worker response'
  }
  try {
    assertReplayResultBounded(message.result, trackLimit)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid bounded worker result'
  }
}

function createAbortError() {
  const error = new Error('Mission replay worker was cancelled.')
  error.name = 'AbortError'
  return error
}

/** Describes a worker that was told to stop but is not known to have exited. */
function createStopError(reason) {
  return new Error(`Mission replay worker could not be stopped: ${reason}.`)
}

/**
 * Resolves once a cancelled read has ended, or rejects when its worker could not be
 * stopped, so cancellation is never reported as successful while the work goes on.
 */
async function waitForReplayCancellation(completion, workerStopFailed) {
  const ended = completion.then(() => null, () => null)
  const stopError = await Promise.race(workerStopFailed === undefined ? [ended] : [ended, workerStopFailed])
  if (stopError !== null) throw stopError
}

function safeMessage(value) {
  return String(value ?? 'unknown error').replace(/[\r\n]+/gu, ' ').trim().slice(0, 500)
}

module.exports = { runMissionReplayInWorker, waitForReplayCancellation }
