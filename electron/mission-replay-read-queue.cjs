'use strict'

/** Explains why a Replay read was refused while an earlier worker is still alive. */
function createReplayBlockedError() {
  const error = new Error(
    'An earlier Replay request has not stopped yet, so this one was not started. Wait a moment, then try again. Do not restart SAR Tracker to clear this: it may not be able to finish closing until that request ends.',
  )
  error.code = 'MISSION_REPLAY_WORKER_NOT_STOPPED'
  return error
}

/**
 * Caps Mission Replay at one physical worker. The slot follows physical exit, so a
 * worker that could not be stopped keeps it: waiting and new reads are then refused
 * with an error instead of waiting silently, until that worker really exits.
 */
function createMissionReplayReadQueue(runReplay) {
  let workerTail = Promise.resolve()
  let workerNotStopped = false
  const waiting = new Set()

  /** Waits for the previous worker to exit, unless it is known not to be stopping. */
  function waitForWorkerSlot(previousWorker) {
    if (workerNotStopped) return Promise.reject(createReplayBlockedError())
    return new Promise((resolve, reject) => {
      waiting.add(reject)
      void previousWorker.then(() => {
        waiting.delete(reject)
        resolve()
      })
    })
  }

  return Object.freeze({
    /** Queues one read and exposes its physical exit and any failure to stop it. */
    run(input) {
      const previousWorker = workerTail
      let exited = false
      let resolveWorkerExit
      let resolveStopFailed
      const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
      const workerStopFailed = new Promise((resolve) => { resolveStopFailed = resolve })
      workerTail = previousWorker.then(() => workerExited)

      /** Frees the slot; only the worker holding it can have marked it as not stopped. */
      const release = () => {
        exited = true
        workerNotStopped = false
        resolveWorkerExit()
      }
      const result = waitForWorkerSlot(previousWorker).then(() => {
        let operation
        try {
          operation = runReplay(input)
        } catch (error) {
          release()
          throw error
        }
        void operation.workerStopFailed?.then((error) => {
          if (exited) return
          workerNotStopped = true
          resolveStopFailed(error)
          for (const refuse of waiting) refuse(createReplayBlockedError())
          waiting.clear()
        })
        void Promise.resolve(operation.workerExited ?? operation).then(release, release)
        return operation
      }, (error) => {
        // Refused before a worker started, so the slot still belongs to the earlier read.
        resolveWorkerExit()
        throw error
      })
      Object.defineProperty(result, 'workerExited', { value: workerExited })
      Object.defineProperty(result, 'workerStopFailed', { value: workerStopFailed })
      return result
    },
  })
}

module.exports = { createMissionReplayReadQueue }
