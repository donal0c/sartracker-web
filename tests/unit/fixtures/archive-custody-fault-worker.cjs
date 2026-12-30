'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { workerData } = require('node:worker_threads')

// Runs the real custody worker with one filesystem boundary controlled, so a test can hold or
// stop it at an exact point. The fault is chosen per worker start through the environment.
const fault = process.env.SARTRACKER_TEST_CUSTODY_FAULT
const cancellationFlag = new Int32Array(workerData.cancellationBuffer)
const realReadSync = fs.readSync

/** Ends this worker thread immediately, as process death would at the same instruction. */
function die() {
  process.exit(9)
}

/** Wraps one filesystem call used by the worker. */
function wrap(name, replacement) {
  const real = fs[name].bind(fs)
  fs[name] = (...args) => replacement(real, ...args)
}

if (fault === 'hold-mid-hash') {
  // Real hashing runs past the first progress report, then waits for the real cancellation flag.
  fs.readSync = (descriptor, buffer, offset, length, position) => {
    if (position > 8 * 1024 * 1024) {
      const deadline = Date.now() + 20_000
      while (Atomics.load(cancellationFlag, 0) === 0) {
        if (Date.now() > deadline) die()
        Atomics.wait(cancellationFlag, 0, 0, 5)
      }
    }
    return realReadSync(descriptor, buffer, offset, length, position)
  }
} else if (fault === 'occupy-target-before-move') {
  const occupy = (real, source, target) => {
    fs.writeFileSync(target, 'unrelated file', { mode: 0o600, flag: 'wx' })
    return real(source, target)
  }
  wrap('linkSync', occupy)
  wrap('renameSync', occupy)
} else if (fault === 'refuse-links' || fault === 'refuse-links-and-occupy-final') {
  // Some drives and network shares do not support hard links at all.
  wrap('linkSync', () => {
    const { archiveDirectory, finalRelativePath } = workerData.ticket
    if (fault === 'refuse-links-and-occupy-final') {
      fs.writeFileSync(path.join(archiveDirectory, finalRelativePath), 'unrelated file', { mode: 0o600 })
    }
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
  })
} else if (fault === 'replace-staging-during-directory-sync') {
  const stagingPath = path.join(workerData.ticket.archiveDirectory, workerData.ticket.stagingRelativePath)
  let armed = true
  wrap('fsyncSync', (real, descriptor) => {
    if (armed && fs.fstatSync(descriptor).isDirectory()) {
      armed = false
      fs.unlinkSync(stagingPath)
      fs.writeFileSync(stagingPath, 'unrelated file', { mode: 0o600 })
    }
    return real(descriptor)
  })
} else if (fault === 'die-after-link') {
  wrap('linkSync', (real, ...args) => {
    real(...args)
    die()
  })
} else if (fault === 'die-before-directory-cleanup') {
  wrap('rmdirSync', die)
} else {
  throw new Error('Unknown archive custody test fault.')
}

require('../../../electron/archive-custody-operation-worker.cjs')
