'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { workerData } = require('node:worker_threads')

// Runs the real custody worker with one filesystem boundary controlled, so a test can hold or
// stop it at an exact point. The fault is chosen per worker start through the environment.
const fault = process.env.SARTRACKER_TEST_CUSTODY_FAULT
const cancellationFlag = new Int32Array(workerData.cancellationBuffer)
const realReadSync = fs.readSync
const damageDuringSync = /^(replace|remove|rewrite|expose)-staging-during-directory-sync$/u.exec(fault)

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
function refuseLinks() {
  wrap('linkSync', () => {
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

/** Runs one action just after the first matching filesystem call, whether or not it succeeded. */
function onceAfter(name, matches, action) {
  let armed = true
  wrap(name, (real, ...args) => {
    try {
      return real(...args)
    } finally {
      if (armed && matches(...args)) {
        armed = false
        action()
      }
    }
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

/** Swaps the staging file for an unrelated one during the first other-name check after a directory sync. */
function replaceStagingDuringFinalTargetCheck() {
  const { archiveDirectory, finalRelativePath, stagingRelativePath, targetRelativePath } = workerData.ticket
  const stagingPath = path.join(archiveDirectory, stagingRelativePath)
  const otherPaths = [finalRelativePath, targetRelativePath]
    .map((relativePath) => path.join(archiveDirectory, relativePath))
  let synced = false
  onceAfter('fsyncSync', isDirectoryDescriptor, () => { synced = true })
  onceAfter('lstatSync', (candidate) => synced && otherPaths.includes(candidate), () => {
    fs.renameSync(stagingPath, path.join(archiveDirectory, 'moved-aside'))
    fs.writeFileSync(stagingPath, 'unrelated file', { mode: 0o600 })
  })
}

/** Puts a file at the staging path only after recovery has first found staging empty. */
function restoreStagingDuringAbsenceChecks(origin) {
  const { archiveDirectory, finalRelativePath, stagingRelativePath } = workerData.ticket
  const stagingPath = path.join(archiveDirectory, stagingRelativePath)
  const finalPath = path.join(archiveDirectory, finalRelativePath)
  if (origin === 'final') {
    let armed = true
    wrap('lstatSync', (real, candidate, ...args) => {
      if (armed && candidate === finalPath) {
        armed = false
        fs.renameSync(finalPath, stagingPath)
      }
      return real(candidate, ...args)
    })
    return
  }
  let finalChecked = false
  onceAfter('lstatSync', (candidate) => candidate === finalPath, () => { finalChecked = true })
  // The quarantine path is checked straight after the final path.
  onceAfter('lstatSync', (candidate) => finalChecked
    && candidate.startsWith(path.join(archiveDirectory, 'quarantine')), () => {
    fs.renameSync(path.join(archiveDirectory, 'moved-aside'), stagingPath)
  })
}

/** Fails one read of the staging file or its folder, as a drive that drops out for a moment would. */
function failOneStagingRead(step) {
  const stagingPath = path.join(workerData.ticket.archiveDirectory, workerData.ticket.stagingRelativePath)
  const failedPath = step === 'folder' ? path.dirname(stagingPath) : stagingPath
  let armed = step !== 'recheck'
  if (step === 'recheck') onceAfter('readSync', () => true, () => { armed = true })
  wrap(step === 'open' ? 'openSync' : 'lstatSync', (real, candidate, ...args) => {
    if (armed && candidate === failedPath) {
      armed = false
      throw Object.assign(new Error('input/output error'), { code: 'EIO' })
    }
    return real(candidate, ...args)
  })
}

/** Writes unrelated contents just before staging is opened for writing, in a new file unless `inPlace`. */
function changeStagingBeforeWriteOpen(contents, inPlace = false) {
  const { archiveDirectory, stagingRelativePath } = workerData.ticket
  const stagingPath = path.join(archiveDirectory, stagingRelativePath)
  let armed = true
  wrap('openSync', (real, candidate, flags, ...args) => {
    if (armed && candidate === stagingPath && (flags & fs.constants.O_RDWR) !== 0) {
      armed = false
      if (!inPlace) fs.renameSync(stagingPath, path.join(archiveDirectory, 'moved-aside'))
      fs.writeFileSync(stagingPath, contents, { mode: 0o600 })
    }
    return real(candidate, flags, ...args)
  })
}

/** Runs one action just before the copy's bytes are destroyed, whichever call destroys them. */
function beforeDestruction(action) {
  let armed = true
  for (const name of ['ftruncateSync', 'unlinkSync']) {
    wrap(name, (real, ...args) => {
      if (armed) {
        armed = false
        action(...args)
      }
      return real(...args)
    })
  }
}

/** Swaps the copy, wherever it is then, for an unrelated file at the last instant before it is destroyed. */
function replaceStagingAtDestruction(target) {
  const { archiveDirectory, stagingRelativePath } = workerData.ticket
  const currentPath = typeof target === 'string' ? target : path.join(archiveDirectory, stagingRelativePath)
  fs.renameSync(currentPath, path.join(archiveDirectory, 'moved-aside'))
  fs.writeFileSync(currentPath, 'unrelated file', { mode: 0o600 })
}

const failedStagingRead = /^fail-one-staging-(folder|inspection|open|recheck)$/u.exec(fault)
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
} else if (fault === 'occupy-final-during-directory-sync') {
  onceAfter('fsyncSync', isDirectoryDescriptor, () => {
    const { archiveDirectory, finalRelativePath } = workerData.ticket
    fs.writeFileSync(path.join(archiveDirectory, finalRelativePath), 'unrelated file', { mode: 0o600 })
  })
} else if (failedStagingRead !== null) {
  failOneStagingRead(failedStagingRead[1])
} else if (fault === 'replace-staging-after-last-hash') {
  changeStagingBeforeWriteOpen('unrelated file')
} else if (fault === 'empty-staging-after-last-hash') {
  changeStagingBeforeWriteOpen('')
} else if (fault === 'rewrite-staging-before-write-open') {
  changeStagingBeforeWriteOpen('unrelated file', true)
} else if (fault === 'replace-staging-at-destruction') {
  beforeDestruction(replaceStagingAtDestruction)
} else if (fault === 'die-after-emptying') {
  onceAfter('ftruncateSync', () => true, die)
} else if (fault === 'die-before-destruction') {
  beforeDestruction(die)
} else if (fault === 'refuse-links') {
  refuseLinks()
} else if (damageDuringSync !== null) {
  damageStagingDuringDirectorySync(damageDuringSync[1])
} else if (fault === 'rewrite-same-size-during-directory-sync') {
  onceAfter('fsyncSync', isDirectoryDescriptor, rewriteStagingSameSize)
} else if (fault === 'rewrite-same-size-during-hash') {
  onceAfter('readSync', () => true, rewriteStagingSameSize)
} else if (fault === 'replace-staging-during-final-target-check') {
  replaceStagingDuringFinalTargetCheck()
} else if (fault === 'restore-staging-after-absence-checks') {
  restoreStagingDuringAbsenceChecks('moved-aside')
} else if (fault === 'return-final-to-staging-during-absence-checks') {
  restoreStagingDuringAbsenceChecks('final')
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
} else if (fault === 'die-during-directory-sync') {
  onceAfter('fsyncSync', isDirectoryDescriptor, die)
} else if (fault === 'die-before-directory-cleanup') {
  wrap('rmdirSync', die)
} else {
  throw new Error('Unknown archive custody test fault.')
}

require('../../../electron/archive-custody-operation-worker.cjs')
