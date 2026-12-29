'use strict'

const fs = require('node:fs')
const path = require('node:path')

const DATABASE_FILE_NAME = 'mission-store.sqlite'
// Linux statfs value observed on the Docker Desktop Mac host share where the
// WAL shared-memory file shrank during concurrent reads [DON-437]. Do not
// infer this from VM status, the path name or a generic FUSE/overlay mount.
const FAKEOWNER_MAGIC = 0x6a656a63

/** Returns the refusal for the live database only, never for import or export paths. */
function liveStorageFailure(userDataPath) {
  if (process.platform !== 'linux') return null
  try {
    if (!usesHostShare(userDataPath)) return null
  } catch {
    // Disappearing mounts, dangling links and failed probes are not proof of
    // a share. Stop before SQLite can follow a link and create its target.
    return storageError('SAR Tracker could not check the storage for mission recording.')
  }
  return storageError('SAR Tracker cannot safely record missions in this shared folder.')
}

/** Give the operator a safe next step without disclosing paths or filesystem errors. */
function storageError(reason) {
  return Object.assign(new Error(reason), {
    code: 'ERR_SARTRACKER_LIVE_STORAGE',
    operatorMessage: reason + ' The mission database was not opened.\n\n' +
      'Preserve the entire data folder. Do not move or delete files. Ask your maintainer to check the profile and set up recording on the local disk before restarting.',
  })
}

/** Follow profile links and inspect separate file mounts and SQLite's resolved sidecar paths. */
function usesHostShare(userDataPath) {
  if (fs.statfsSync(userDataPath).type === FAKEOWNER_MAGIC) return true
  const database = path.join(userDataPath, DATABASE_FILE_NAME)
  const entry = fs.lstatSync(database, { throwIfNoEntry: false })
  const target = entry?.isSymbolicLink() ? fs.realpathSync.native(database) : database
  if (entry && fs.statfsSync(target).type === FAKEOWNER_MAGIC) return true
  if (target !== database && fs.statfsSync(path.dirname(target)).type === FAKEOWNER_MAGIC) return true
  for (const suffix of ['-shm', '-wal', '-journal']) {
    const sidecar = target + suffix
    if (fs.lstatSync(sidecar, { throwIfNoEntry: false }) &&
        fs.statfsSync(sidecar).type === FAKEOWNER_MAGIC) return true
  }
  return false
}

module.exports = { DATABASE_FILE_NAME, liveStorageFailure }
