'use strict'

const CHECK_TIMEOUT_MS = 5 * 60 * 1000

/** Serialize native work. Only the latest request may wait or return a result. */
function createMapCheckQueue(check) {
  let running = null
  let waiting = null

  /** Reject callers immediately, but retain the running slot until cleanup finishes. */
  function cancel(job, message, keepHash = false) {
    if (!job) return
    const error = new Error(message)
    if (!keepHash) {
      clearTimeout(job.timer)
      job.hash.abort(error)
    }
    job.controller.abort(error)
    job.reject(error)
    if (waiting === job) waiting = null
  }

  /** Drain a single slot so repeated movement cannot create a backlog of workers. */
  async function drain() {
    if (running) return
    while (waiting) {
      running = waiting
      waiting = null
      try {
        const result = await check(running.input, running.controller.signal, running.hash.signal)
        running.controller.signal.throwIfAborted()
        running.resolve(result)
      } catch (error) {
        running.reject(error)
      } finally {
        clearTimeout(running.timer)
        running = null
      }
    }
  }

  return {
    submit(input) {
      const message = 'A newer view was requested. Check View again if needed.'
      cancel(waiting, message)
      cancel(running, message, true)
      return new Promise((resolve, reject) => {
        const job = { input, resolve, reject, controller: new AbortController(), hash: new AbortController() }
        job.timer = setTimeout(() => cancel(job, 'Offline map check timed out. Check View again.'), CHECK_TIMEOUT_MS)
        job.timer.unref()
        waiting = job
        void drain()
      })
    },
    invalidate() {
      const message = 'Official map package changed during the check. Check View again.'
      cancel(waiting, message)
      cancel(running, message)
    },
  }
}

module.exports = { createMapCheckQueue }
