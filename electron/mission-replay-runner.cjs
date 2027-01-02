const path = require('node:path')
const { Worker } = require('./mission-worker.cjs')
const { createRemovalClockMemory } = require('./breadcrumb-removal-clock.cjs')
const { archiveReviewProjectionError } = require('./archive-review-result-projection.cjs')
const { normalizeReplayWorkerQuery } = require('./mission-replay-query.cjs')
const { assertReplayResultBounded } = require('./mission-replay-message-policy.cjs')
const { emitReplayPagingDiagnostic, REPLAY_PAGING_CHANGED_MESSAGE } = require('./mission-replay-paging-diagnostic.cjs')

const DEFAULT_WORKER_PATH = path.join(__dirname, 'mission-replay-worker.cjs')

// Only source identities and excluded ordinals cross between one-shot workers. Never XML or positions.
let lastDatabase
const checkedSources = new Map()
let checkedPoints = 0
const removalClocks = createRemovalClockMemory()

/** Reuse the last database's verified ordinals for subsequent pages and the map worker. */
function replayGpxChecks(databasePath) {
  if (lastDatabase !== databasePath) {
    lastDatabase = databasePath
    checkedSources.clear()
    checkedPoints = 0
  }
  return checkedSources.size ? { gpxChecks: checkedSources } : {}
}

/** Bound both empty receipts and large sets of rejected points. */
function rememberGpxChecks(databasePath, checks) {
  if (lastDatabase !== databasePath || !(checks instanceof Map)) return
  for (const [key, check] of checks) {
    const points = check.exclusions?.length ?? 0
    if (points > 8192) continue
    if (checkedSources.has(key)) {
      checkedPoints -= checkedSources.get(key).exclusions?.length ?? 0
      checkedSources.delete(key)
    }
    while (checkedSources.size >= 512 || checkedPoints + points > 8192) {
      const first = checkedSources.keys().next().value
      checkedPoints -= checkedSources.get(first).exclusions?.length ?? 0
      checkedSources.delete(first)
    }
    checkedSources.set(key, check)
    checkedPoints += points
  }
}

/** Runs one cancellable replay read and terminates obsolete work promptly. */
function runMissionReplayInWorker(input) {
  const normalizedQuery = normalizeReplayWorkerQuery(input.query, input.kind)
  if (input.signal?.aborted === true) return Promise.reject(createAbortError())
  let resolveWorkerExit
  const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
  const result = new Promise((resolve, reject) => {
    let worker
    try {
      const workerOptions = {
        workerData: {
          databasePath: input.databasePath,
          ...replayGpxChecks(input.databasePath),
          ...removalClocks.give(input.databasePath, normalizedQuery.missionId),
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
    const timeout = setTimeout(() => rejectAndTerminate(new Error('Mission replay worker timed out.')), 30_000)
    const cleanup = () => {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', handleAbort)
    }
    const rejectAndTerminate = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
      void worker.terminate().catch(() => undefined)
    }
    const handleAbort = () => rejectAndTerminate(createAbortError())
    input.signal?.addEventListener('abort', handleAbort, { once: true })
    worker.once('message', (message) => {
      if (settled) return
      const validationError = validateBoundedReplayMessage(message, normalizedQuery.trackLimit)
      if (validationError === null) {
        rememberGpxChecks(input.databasePath, message.gpxChecks)
        removalClocks.keep(input.databasePath, normalizedQuery.missionId, message.removalClock)
        completed = message.result
      } else {
        // Emit from the main process before termination can discard worker output.
        reportPagingFailure(message)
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
      resolveWorkerExit()
      if (settled) return
      settled = true
      cleanup()
      if (code === 0 && completed !== null) resolve(completed)
      else reject(new Error(`Mission replay worker failed: exited with code ${code}.`))
    })
  })
  Object.defineProperty(result, 'workerExited', { value: workerExited })
  return result
}

/** Emits the opt-in diagnostic for a page refused because evidence changed. */
function reportPagingFailure(message) {
  if (message?.type === 'error' && message.message === REPLAY_PAGING_CHANGED_MESSAGE) {
    emitReplayPagingDiagnostic(message.replayPagingDiagnostic)
  }
}

/** Returns why a worker message is unusable, or null when its result is within bounds. */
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

function safeMessage(value) {
  return String(value ?? 'unknown error').replace(/[\r\n]+/gu, ' ').trim().slice(0, 500)
}

module.exports = {
  removalClocks,
  replayGpxChecks,
  createAbortError,
  reportPagingFailure,
  runMissionReplayInWorker,
  safeMessage,
  validateBoundedReplayMessage,
}
