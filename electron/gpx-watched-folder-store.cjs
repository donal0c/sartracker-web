'use strict'

/**
 * Per-mission watched GPX folders, kept on this machine so a watch survives a
 * restart [DON-337]. Folder paths are local to this computer, so they live in
 * the profile beside settings rather than in the mission database or archive.
 *
 * Writes are atomic (temp file, fsync, rename, directory fsync) and serialised.
 * Every change is first appended to an audit journal; the main file is then
 * replaced and copied to one atomic backup mirror. A file that cannot be read
 * (an I/O error) is never replaced. A file confirmed damaged is recovered
 * from the mirror when the mirror is good, and set aside before the next save
 * replaces it, so nothing is silently discarded.
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { areaFolderOperation } = require('./gpx-area-folders.cjs')

const WATCHED_FOLDERS_FILE_NAME = 'gpx-watched-folders.json'
const WATCHED_FOLDERS_BACKUP_FILE_NAME = 'gpx-watched-folders.backup.json'
const WATCHED_FOLDERS_AUDIT_FILE_NAME = 'gpx-watched-folders-audit.jsonl'
const WATCHED_FOLDERS_FILE_VERSION = 2
const MAX_WATCHED_FOLDERS_PER_MISSION = 50
const MAX_FOLDER_PATH_LENGTH = 4096
const MAX_MISSION_ID_LENGTH = 200

/**
 * Creates the watched-folder store for one profile directory.
 * @param {{ userDataPath: string }} options
 */
function createGpxWatchedFolderStore(options) {
  const filePath = path.join(options.userDataPath, WATCHED_FOLDERS_FILE_NAME)
  const backupPath = path.join(options.userDataPath, WATCHED_FOLDERS_BACKUP_FILE_NAME)
  const auditPath = path.join(options.userDataPath, WATCHED_FOLDERS_AUDIT_FILE_NAME)
  let queue = Promise.resolve()
  let readingTree = false
  let watchRevision = 0

  /**
   * Runs one operation after every earlier one has settled.
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  function serialise(operation) {
    const result = queue.then(operation, operation)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * Reads the main file, falling back to the mirror only when the main file is
   * confirmed damaged (or missing while a mirror exists).
   * @returns {Promise<{ status: 'ok', missions: Record<string, { paths: string[], updatedAt?: string }>, recoveredFromBackup: boolean, mainDamaged: boolean } | { status: 'damaged' | 'newer' | 'unreadable', message: string }>}
   */
  async function readCurrent() {
    const main = await readWatchedFoldersFile(filePath)
    if (main.status === 'ok' && !main.missing) return { status: 'ok', missions: main.missions, recoveredFromBackup: false, mainDamaged: false }
    if (main.status === 'newer' || main.status === 'unreadable') return main
    const backup = await readWatchedFoldersFile(backupPath)
    // An unreadable mirror might be the only good copy, and a newer one belongs
    // to a newer SAR Tracker: never overwrite either.
    if (backup.status === 'unreadable' || backup.status === 'newer') return backup
    if (backup.status === 'ok' && !backup.missing) {
      // The backup may predate a stop. A repair by any mission must leave
      // every recovered recursive scope suspended, including the other missions.
      for (const entry of Object.values(backup.missions)) {
        if (entry.areaRoot) {
          entry.pendingAreaRoot = entry.areaRoot
          delete entry.areaRoot
        }
      }
      return { status: 'ok', missions: backup.missions, recoveredFromBackup: true, mainDamaged: main.status === 'damaged' }
    }
    if (main.status === 'ok') return { status: 'ok', missions: main.missions, recoveredFromBackup: false, mainDamaged: false }
    return main
  }

  return {
    watchRevision: () => watchRevision,
    readingTree: () => readingTree,
    /** A write requires this mission's exact saved watch, not a generic readable path. */
    areaFolder: async (action, mission, root, name) => {
      const missionId = readMissionId(mission)
      const file = await serialise(readCurrent)
      if (file.status !== 'ok') throw new Error(file.message)
      if (!file.missions[missionId]?.paths.includes(root)) {
        throw new Error('Save this watched folder for the mission first.')
      }
      if (action === 'scan' && file.missions[missionId].areaRoot !== root) {
        throw new Error('Enable scanning subfolders for this mission first.')
      }
      if (action === 'scan' || action === 'preview') {
        // The traversal is independent of the settings queue. Refuse rather
        // than queue an authorised read that could be revoked while waiting.
        if (readingTree) throw new Error('A GPX subfolder check is in progress. Try again when it finishes.')
        readingTree = true
        try {
          return await areaFolderOperation({ action, root, userDataPath: options.userDataPath })
        } finally {
          readingTree = false
        }
      }
      const attemptId = randomUUID()
      return areaFolderOperation({
        action, root, name, userDataPath: options.userDataPath,
        record: (event) => appendLineDurably(auditPath, {
          at: new Date().toISOString(), event, attemptId, missionId, root, name,
        }),
      })
    },
    /**
     * Returns the folders saved for a mission; none when nothing was saved.
     * `warning` says when they were recovered from the backup mirror.
     * @param {unknown} missionId
     * @returns {Promise<{ paths: string[], warning?: string }>}
     */
    loadWatchedGpxFolders: (missionId) => serialise(async () => {
      const id = readMissionId(missionId)
      const file = await readCurrent()
      if (file.status !== 'ok') throw new Error(file.message)
      const paths = [...(file.missions[id]?.paths ?? [])]
      const areaRoot = file.missions[id]?.areaRoot
      const pendingAreaRoot = file.missions[id]?.pendingAreaRoot
      return {
        paths,
        ...(areaRoot ? { areaRoot } : {}),
        ...(pendingAreaRoot ? { pendingAreaRoot } : {}),
        ...(file.recoveredFromBackup ? { warning: 'The saved watched-folder list was damaged or missing and was restored from its backup copy. Check the Watched Folders list.' } : {}),
      }
    }),
    /**
     * Replaces the folders saved for a mission. An empty list forgets them.
     * `warning` says when the list was saved but its backup copy was not.
     * @param {unknown} input
     * @returns {Promise<{ paths: string[], warning?: string }>}
     */
    saveWatchedGpxFolders: (input) => serialise(async () => {
      const { missionId, paths } = readSaveInput(input)
      const file = await readCurrent()
      if (file.status === 'newer') throw new Error(file.message)
      // A readable main file does not make a newer mirror safe to overwrite.
      const backup = await readWatchedFoldersFile(backupPath)
      if (backup.status === 'newer') throw new Error(backup.message)
      if (file.status === 'unreadable') {
        throw new Error(`The saved watched-folder list could not be read, so nothing was changed: ${file.reason}.`)
      }
      const previous = file.status === 'ok' ? (file.missions[missionId]?.paths ?? []) : []
      const previousRoot = file.status === 'ok' ? file.missions[missionId]?.areaRoot : undefined
      const pending = file.status === 'ok' ? file.missions[missionId]?.pendingAreaRoot : undefined
      const pendingAreaRoot = input.areaRoot === undefined && paths.includes(pending) ? pending : undefined
      if (pending && input.areaRoot && input.areaRoot !== pending) throw new Error('Review the recovered folder first.')
      const areaRoot = input.areaRoot === undefined
        ? (paths.includes(previousRoot) ? previousRoot : undefined)
        : readAreaRoot(input.areaRoot, paths)
      if (areaRoot && !previous.includes(areaRoot)) throw new Error('Save this watched folder before including subfolders.')
      if (areaRoot) readAreaRoot(areaRoot, paths)
      // Null-prototype maps: a mission id such as "__proto__" stays an ordinary key.
      const next = Object.assign(Object.create(null), file.status === 'ok' ? file.missions : {})
      if (paths.length === 0) {
        delete next[missionId]
      } else {
        next[missionId] = { paths, updatedAt: new Date().toISOString(), ...(areaRoot ? { areaRoot } : {}),
          ...(pendingAreaRoot ? { pendingAreaRoot } : {}) }
      }
      const attemptId = randomUUID()
      const request = {
        at: new Date().toISOString(),
        event: 'gpx_watched_folders_change_requested',
        attemptId,
        missionId,
        added: paths.filter((entry) => !previous.includes(entry)),
        removed: previous.filter((entry) => !paths.includes(entry)),
        ...(previousRoot !== areaRoot ? { previousAreaRoot: previousRoot ?? null, areaRoot: areaRoot ?? null } : {}),
        ...(pending && !pendingAreaRoot ? { resolvedPendingAreaRoot: pending } : {}),
        ...(file.status === 'damaged' ? { previousFile: 'damaged_set_aside' } : {}),
        ...(file.status === 'ok' && file.recoveredFromBackup ? { previousFile: 'restored_from_backup' } : {}),
      }
      // The request is recorded before anything is replaced (no record, no
      // change), and its outcome after: changed, or failed with the reason.
      try {
        await appendLineDurably(auditPath, request)
      } catch (error) {
        throw new Error(`The watched-folder change record could not be written, so the list was not changed: ${describeError(error)}.`)
      }
      /** @param {Record<string, unknown>} fields */
      const recordOutcome = (fields) => appendLineDurably(auditPath, { at: new Date().toISOString(), attemptId, missionId, ...fields })
      const version = Object.values(next).some(entry => entry.areaRoot || entry.pendingAreaRoot) ? WATCHED_FOLDERS_FILE_VERSION : 1
      const payload = { version, missions: next }
      try {
        if (file.status === 'damaged' || (file.status === 'ok' && file.mainDamaged)) await keepDamagedCopy(filePath)
        await writeJsonDurably(filePath, payload)
        watchRevision++
      } catch (error) {
        await recordOutcome({ event: 'gpx_watched_folders_change_failed', reason: describeError(error) }).catch(() => undefined)
        throw error
      }
      await recordOutcome({ event: 'gpx_watched_folders_changed' }).catch(() => undefined)
      try {
        await writeJsonDurably(backupPath, payload)
      } catch (error) {
        // The list itself is saved; only its mirror is behind.
        await recordOutcome({ event: 'gpx_watched_folders_backup_failed', reason: describeError(error) }).catch(() => undefined)
        return { paths: [...paths], warning: `The watched-folder list was saved, but its backup copy could not be updated: ${describeError(error)}.` }
      }
      return { paths: [...paths] }
    }),
  }
}

/**
 * Reads and checks the file. A missing file is an empty store. An I/O error
 * is "unreadable" (the file may be fine, so it must not be replaced); only
 * contents that parse wrongly are "damaged".
 * @param {string} filePath
 * @returns {Promise<{ status: 'ok', missing: boolean, missions: Record<string, { paths: string[], updatedAt?: string }> } | { status: 'damaged' | 'newer', message: string } | { status: 'unreadable', message: string, reason: string }>}
 */
async function readWatchedFoldersFile(filePath) {
  let contents
  try {
    contents = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'ok', missing: true, missions: Object.create(null) }
    const reason = `the file could not be opened (${describeError(error)})`
    return {
      status: 'unreadable',
      reason,
      message: `Saved watched GPX folders could not be read: ${reason}. No folders are being watched for this mission. Check the profile folder's permissions or disk, then reopen the mission; until then new watches cannot be saved.`,
    }
  }
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    return { status: 'damaged', message: damagedMessage('the file is damaged') }
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.version !== 'number') {
    return { status: 'damaged', message: damagedMessage('the file is damaged') }
  }
  if (parsed.version > WATCHED_FOLDERS_FILE_VERSION) {
    return {
      status: 'newer',
      message: 'Saved watched GPX folders were written by a newer version of SAR Tracker and were left unchanged. Update SAR Tracker, or add the folders again with Watch Folder.',
    }
  }
  if (![1, WATCHED_FOLDERS_FILE_VERSION].includes(parsed.version) || typeof parsed.missions !== 'object' || parsed.missions === null) {
    return { status: 'damaged', message: damagedMessage('the file is damaged') }
  }
  /** @type {Record<string, { paths: string[], updatedAt?: string }>} */
  const missions = Object.create(null)
  for (const [missionId, entry] of Object.entries(parsed.missions)) {
    try {
      const paths = readPaths(entry && entry.paths)
      missions[missionId] = typeof entry.updatedAt === 'string' ? { paths, updatedAt: entry.updatedAt } : { paths }
      if (parsed.version >= 2 && entry.areaRoot !== undefined) missions[missionId].areaRoot = readAreaRoot(entry.areaRoot, paths)
      if (parsed.version >= 2 && entry.pendingAreaRoot !== undefined) {
        // A separate child watch is allowed while recursive scanning is suspended.
        if (missions[missionId].areaRoot || !paths.includes(entry.pendingAreaRoot)) throw new Error('Invalid recovered watch.')
        missions[missionId].pendingAreaRoot = entry.pendingAreaRoot
      }
    } catch {
      return { status: 'damaged', message: damagedMessage('the file is damaged') }
    }
  }
  return { status: 'ok', missing: false, missions }
}

/** @param {string} reason */
function damagedMessage(reason) {
  return `Saved watched GPX folders could not be read: ${reason}. No folders are being watched for this mission; add them again with Watch Folder.`
}

/**
 * Keeps an unreadable file beside the new one for diagnosis.
 * @param {string} filePath
 */
async function keepDamagedCopy(filePath) {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  try {
    await fs.rename(filePath, `${filePath}.damaged-${stamp}`)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
  }
}

/**
 * Appends one JSON line and flushes it, so a recorded change survives a crash.
 * @param {string} filePath
 * @param {unknown} entry
 */
async function appendLineDurably(filePath, entry) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const handle = await fs.open(filePath, 'a')
  try {
    await handle.appendFile(`${JSON.stringify(entry)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Writes JSON so a crash leaves either the old file or the new one, never half of either.
 * @param {string} filePath
 * @param {unknown} payload
 */
async function writeJsonDurably(filePath, payload) {
  const directory = path.dirname(filePath)
  await fs.mkdir(directory, { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const handle = await fs.open(tempPath, 'w')
  try {
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
  await handle.close()
  try {
    await fs.rename(tempPath, filePath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
  await syncDirectory(directory)
}

/**
 * Flushes the rename to disk where the platform allows opening a directory.
 * @param {string} directory
 */
async function syncDirectory(directory) {
  if (process.platform === 'win32') return
  const handle = await fs.open(directory, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** @param {unknown} input */
function readSaveInput(input) {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Watched GPX folders request is invalid.')
  }
  return { missionId: readMissionId(input.missionId), paths: readPaths(input.paths) }
}

/** Only a saved watch may be widened. Never import the same child through two watches. */
function readAreaRoot(value, paths) {
  if (value === null) return undefined
  if (typeof value !== 'string' || !paths.includes(value)) throw new Error('Choose a watched folder.')
  if (paths.some(entry => {
    if (entry === value) return false
    const relative = path.relative(value, entry)
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
  })) {
    throw new Error('Stop the separate watch on the child folder first. Saved tracks will stay in the mission.')
  }
  return value
}

/** @param {unknown} value */
function readMissionId(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_MISSION_ID_LENGTH) {
    throw new Error('Watched GPX folders request has an invalid mission.')
  }
  return value
}

/**
 * Validates a folder list: absolute local paths, no duplicates, bounded.
 * @param {unknown} value
 * @returns {string[]}
 */
function readPaths(value) {
  if (!Array.isArray(value) || value.length > MAX_WATCHED_FOLDERS_PER_MISSION) {
    throw new Error(`Watched GPX folders must be a list of at most ${MAX_WATCHED_FOLDERS_PER_MISSION} folders.`)
  }
  const paths = []
  for (const entry of value) {
    if (
      typeof entry !== 'string'
      || entry.length === 0
      || entry.length > MAX_FOLDER_PATH_LENGTH
      || entry.includes('\u0000')
      || !(path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry))
    ) {
      throw new Error('Watched GPX folders must be absolute folder paths.')
    }
    if (!paths.includes(entry)) paths.push(entry)
  }
  return paths
}

/** @param {unknown} error */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

module.exports = {
  writeJsonDurably,
  appendLineDurably,
  createGpxWatchedFolderStore,
  WATCHED_FOLDERS_FILE_NAME,
  WATCHED_FOLDERS_BACKUP_FILE_NAME,
  WATCHED_FOLDERS_AUDIT_FILE_NAME,
  MAX_WATCHED_FOLDERS_PER_MISSION,
}
