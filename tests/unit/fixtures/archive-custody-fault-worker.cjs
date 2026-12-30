'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { workerData } = require('node:worker_threads')

// Runs the real custody worker with one filesystem boundary controlled, so a test can hold or
// stop it at an exact point. The fault is chosen per worker start through the environment.
const fault = process.env.SARTRACKER_TEST_CUSTODY_FAULT
const cancellationFlag = new Int32Array(workerData.cancellationBuffer)
const realReadSync = fs.readSync
const damageDuringSync = /^(refuse-links-and-)?(replace|remove|rewrite|expose)-staging-during-directory-sync$/u.exec(fault)

/** Ends this worker thread immediately, as process death would at the same instruction. */
function die() {
  process.exit(9)
}

/** Wraps one filesystem call used by the worker. */
function wrap(name, replacement) {
  const real = fs[name].bind(fs)
  fs[name] = (...args) => replacement(real, ...args)
}

/** Fails every hard link, as some drives and network shares do. */
function refuseLinks(occupyFinal) {
  wrap('linkSync', () => {
    const { archiveDirectory, finalRelativePath } = workerData.ticket
    if (occupyFinal) {
      fs.writeFileSync(path.join(archiveDirectory, finalRelativePath), 'unrelated file', { mode: 0o600 })
    }
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
  })
}

/** Changes the staging file once, when the worker first syncs a directory. */
function damageStagingDuringDirectorySync(damage) {
  const stagingPath = path.join(workerData.ticket.archiveDirectory, workerData.ticket.stagingRelativePath)
  let armed = true
  wrap('fsyncSync', (real, descriptor) => {
    if (armed && fs.fstatSync(descriptor).isDirectory()) {
      armed = false
      if (damage === 'replace' || damage === 'remove') fs.unlinkSync(stagingPath)
      if (damage === 'replace' || damage === 'rewrite') {
        fs.writeFileSync(stagingPath, 'unrelated file', { mode: 0o600 })
      }
      if (damage === 'expose') fs.chmodSync(stagingPath, 0o644)
    }
    return real(descriptor)
  })
}

/** Overwrites the staging file in place, keeping its size and whole-second modified time. */
function rewriteStagingSameSize() {
  const stagingPath = path.join(workerData.ticket.archiveDirectory, workerData.ticket.stagingRelativePath)
  const { atime, mtime, size } = fs.statSync(stagingPath)
  fs.writeFileSync(stagingPath, Buffer.alloc(size, 1))
  fs.utimesSync(stagingPath, atime, mtime)
}

/** Runs one action just after the first call of a filesystem function that matches. */
function onceAfter(name, matches, action) {
  let armed = true
  wrap(name, (real, ...args) => {
    const result = real(...args)
    if (armed && matches(...args)) {
      armed = false
      action()
    }
    return result
  })
}

/** Renames the freshly linked file out of custody, leaving its other hard link in staging. */
function moveLinkedFileAway() {
  const { archiveDirectory, finalRelativePath, targetRelativePath } = workerData.ticket
  const linked = [targetRelativePath, finalRelativePath]
    .map((relativePath) => path.join(archiveDirectory, relativePath))
    .find((candidate) => fs.existsSync(candidate))
  fs.renameSync(linked, path.join(archiveDirectory, 'moved-away'))
}

const isDirectoryDescriptor = (descriptor) => fs.fstatSync(descriptor).isDirectory()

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
  refuseLinks(fault === 'refuse-links-and-occupy-final')
} else if (damageDuringSync !== null) {
  if (damageDuringSync[1] !== undefined) refuseLinks(false)
  damageStagingDuringDirectorySync(damageDuringSync[2])
} else if (fault === 'refuse-links-and-rewrite-same-size-during-hash') {
  refuseLinks(false)
  onceAfter('readSync', () => true, rewriteStagingSameSize)
} else if (fault === 'refuse-links-and-rewrite-same-size-during-directory-sync') {
  refuseLinks(false)
  onceAfter('fsyncSync', isDirectoryDescriptor, rewriteStagingSameSize)
} else if (fault === 'move-linked-file-away-during-directory-sync') {
  onceAfter('fsyncSync', isDirectoryDescriptor, moveLinkedFileAway)
} else if (fault === 'replace-target-after-link') {
  wrap('linkSync', (real, source, target) => {
    real(source, target)
    fs.unlinkSync(target)
    fs.writeFileSync(target, 'unrelated file', { mode: 0o600 })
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
