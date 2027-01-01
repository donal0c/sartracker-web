const path = require('node:path')
const { Worker } = require('./mission-worker.cjs')
const { randomUUID } = require('node:crypto')
const {
  normalizeRawGpxPath,
  validateGpxImportEnvelope,
} = require('./gpx-import-envelope.cjs')

const DEFAULT_WORKER_PATH = path.join(__dirname, 'gpx-evidence-import-worker.cjs')
/**
 * How long the worker may stay silent before it is treated as stalled. The
 * worker reports after every write chunk and file, so a long silence means a
 * stall, never a large batch [DON-350] [M-36].
 */
const DEFAULT_INACTIVITY_TIMEOUT_MS = 120_000

/** Imports GPX source bytes and bulk points without Electron main-isolate transformation. */
function runGpxEvidenceImportInWorker(input) {
  const envelope = validateGpxImportEnvelope(input)
  const databasePath = normalizeRawGpxPath(input.databasePath, 'GPX database path')
  const foregroundWriterBuffer = input.foregroundWriterBuffer
    ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  if (!(foregroundWriterBuffer instanceof SharedArrayBuffer)
    || foregroundWriterBuffer.byteLength !== Int32Array.BYTES_PER_ELEMENT) {
    throw new Error('GPX foreground writer counter is invalid.')
  }
  if (input.signal?.aborted === true) return Promise.reject(createAbortError())
  const inactivityTimeoutMs = normalizeInactivityTimeout(input.inactivityTimeoutMs)
  const startedAt = performance.now()
  let resolveWorkerExit
  const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
  const result = new Promise((resolve, reject) => {
    let worker
    try {
      const workerPath = input.workerPath ?? DEFAULT_WORKER_PATH
      const workerData = {
        databasePath,
        foregroundWriterBuffer,
        missionId: envelope.missionId,
        paths: envelope.paths,
        ...(envelope.skipRetiredSources === true ? { skipRetiredSources: true } : {}),
        ...(envelope.areaScan === true ? { areaScan: true } : {}),
        batchId: input.batchId ?? randomUUID(),
        receiptsStarted: input.receiptsStarted === true,
        pauseAfter: normalizePauseAfter(input.faultInjection?.pauseAfter),
        pauseAtPathIndex: normalizePauseAtPathIndex(input.faultInjection?.pauseAtPathIndex),
      }
      worker = input.createWorker?.({ workerPath, workerData })
        ?? new Worker(workerPath, { workerData })
    } catch (error) {
      resolveWorkerExit()
      reject(error)
      return
    }
    const dispatchDurationMs = performance.now() - startedAt
    let completed = null
    let settled = false
    let timeout = null
    const cleanup = () => {
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', handleAbort)
    }
    const rejectOnce = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const terminateAndReject = (error) => {
      rejectOnce(error)
      void Promise.resolve(worker.terminate()).catch(() => undefined)
    }
    const handleAbort = () => terminateAndReject(createAbortError())
    /** Restarts the stall timer; any worker message proves it is still working. */
    const armWatchdog = () => {
      clearTimeout(timeout)
      if (settled) return
      timeout = setTimeout(() => {
        terminateAndReject(new Error(
          `GPX evidence import worker stopped responding for ${formatSeconds(inactivityTimeoutMs)} and was stopped.`,
        ))
      }, inactivityTimeoutMs)
    }
    armWatchdog()
    input.signal?.addEventListener('abort', handleAbort, { once: true })
    worker.on('message', (message) => {
      armWatchdog()
      if (message?.type === 'heartbeat') return
      if (message?.type === 'progress') {
        input.onProgress?.({ completed: message.completed, total: message.total })
      } else if (message?.type === 'complete' && Array.isArray(message.imports)
        && message.imports.length <= envelope.paths.length && Array.isArray(message.failures)
        && message.failures.length <= envelope.paths.length) {
        completed = { imports: message.imports, failures: message.failures }
      } else if (message?.type === 'error') {
        terminateAndReject(new Error(`GPX evidence import failed: ${String(message.message).slice(0, 500)}`))
      }
    })
    worker.once('error', rejectOnce)
    worker.once('exit', (code) => {
      resolveWorkerExit()
      cleanup()
      if (settled) return
      if (code === 0 && completed !== null) {
        settled = true
        resolve({ ...completed, dispatchDurationMs })
      } else {
        rejectOnce(new Error(`GPX evidence import worker exited with code ${code}.`))
      }
    })
  })
  Object.defineProperty(result, 'workerExited', { value: workerExited })
  return result
}

/** Limits forced-kill fault injection to the two durable receipt boundaries under test. */
function normalizePauseAfter(value) {
  return value === 'pending' || value === 'retained' ? value : null
}

/** Accepts only the durable receipt index the forced-kill harness targets. */
function normalizePauseAtPathIndex(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Bounds the stall window; tests may shorten it, production keeps the default. */
function normalizeInactivityTimeout(value) {
  if (value === undefined) return DEFAULT_INACTIVITY_TIMEOUT_MS
  if (!Number.isSafeInteger(value) || value < 100 || value > 30 * 60_000) {
    throw new Error('GPX import inactivity timeout is invalid.')
  }
  return value
}

/** Formats a timeout for operator-facing text. */
function formatSeconds(milliseconds) {
  return `${Math.round(milliseconds / 1000)} s`
}

function createAbortError() {
  const error = new Error('GPX evidence import worker was cancelled.')
  error.name = 'AbortError'
  return error
}

module.exports = { DEFAULT_INACTIVITY_TIMEOUT_MS, runGpxEvidenceImportInWorker }
