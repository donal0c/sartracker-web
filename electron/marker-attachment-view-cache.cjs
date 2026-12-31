'use strict'

const { createHash } = require('node:crypto')
const { constants } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { MAX_ATTACHMENT_BYTES } = require('./archive-attachments.cjs')

const DEFAULT_LIMITS = { maxEntries: 8, maxBytes: 64 * 1024 * 1024 }
// The directory name records its copy's file type and SHA-256, so a file another
// app saved there is never mistaken for the copy, even after a restart.
const STAGE_DIRECTORY_NAME = /^photo(\.[A-Za-z0-9_+-]{0,16})-([a-f0-9]{64})-[a-zA-Z0-9]{6}$/u
const LEGACY_DIRECTORY_NAME = /^photo-[a-zA-Z0-9]{6}$/u
// Left in a folder once other files have been seen in it. Nothing is deleted while
// they are there. Afterwards, even after a restart, only a file with the copy's
// exact bytes is.
const OTHER_FILES_NOTE = '.sar-tracker-other-files'
const UNSAFE_DIRECTORY = 'VIEW_DIRECTORY_UNSAFE'
const UNCHECKED_ROOT = 'VIEW_ROOT_UNCHECKED'

/** Keeps a bounded, least-recently-used cache of private disposable attachments. */
function createMarkerAttachmentViewCache({ profile, platform, stageLimits = DEFAULT_LIMITS, unlinkStageFile = fs.unlink }) {
  const root = path.join(profile, '.marker-attachment-views')
  const { maxEntries, maxBytes } = stageLimits
  const entries = new Map()
  // Directories that could not be cleared: files left by another app, or a copy
  // still held open by one.
  const retained = new Set()
  let storedBytes = 0
  let preparing = null

  /** Requires an app-owned directory at its canonical path, with private Unix permissions. */
  async function checkDirectory(directory) {
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || await fs.realpath(directory) !== directory
      || (platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw Object.assign(new Error('Viewing directory is not private.'), { code: UNSAFE_DIRECTORY })
    }
  }

  /**
   * Unlinks only the app's own copy, without altering its permissions or
   * following links. Nothing is deleted while any other file is in the folder: an
   * editor may be saving there, and could replace the copy just before it is
   * deleted. A file alone under the copy's name is the copy, edited or not, unless
   * other files have been beside it. Then only unchanged bytes prove it is.
   * Returns false when any file is kept.
   */
  async function removeStage(directory) {
    try {
      await checkDirectory(root)
      await checkDirectory(directory)
      const files = await fs.readdir(directory)
      const copy = stagedCopy(directory)
      let noted = files.includes(OTHER_FILES_NOTE)
      let othersRemain = files.some((file) => file !== copy?.name && file !== OTHER_FILES_NOTE)
      if (copy !== null) {
        if (othersRemain && !noted) {
          await noteOtherFiles(directory)
          noted = true
        }
        if (!othersRemain && files.includes(copy.name)) {
          const file = path.join(directory, copy.name)
          if (!noted || await hasDigest(file, directory, copy.sha256)) await unlinkStageFile(file).catch(ignoreMissing)
          else othersRemain = true
        }
      }
      if (othersRemain) return false
      return await removeEmptiedStage(directory, noted)
    } catch (error) {
      ignoreMissing(error)
    }
    return true
  }

  /**
   * Removes a folder left empty, or holding only the note. If that fails, the
   * folder stays noted or under a name that records no copy, so a file saved
   * into it later is never taken for the app's own.
   */
  async function removeEmptiedStage(directory, noted) {
    let removing = directory
    if (noted) {
      // Files under a name that records no copy are never deleted, so the note can go.
      removing = path.join(root, path.basename(directory).replace(/^photo\..*-/u, 'photo-'))
      await fs.rename(directory, removing)
      retained.add(removing)
      await fs.unlink(path.join(removing, OTHER_FILES_NOTE)).catch(ignoreMissing)
    }
    try {
      await fs.rmdir(removing)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        if (stagedCopy(removing) !== null) await noteOtherFiles(removing)
        // Another app saved a file here after the folder was listed.
        if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') return false
        throw error
      }
    }
    retained.delete(removing)
    return true
  }

  /** Records that a file in a viewing folder may belong to the operator or another app, whatever its name. */
  async function noteOtherFiles(directory) {
    await fs.writeFile(path.join(directory, OTHER_FILES_NOTE),
      'Files from another app have been in this folder. SAR Tracker deletes nothing here while they remain, and afterwards only its own unchanged viewing copy.\n',
      { flag: 'wx', mode: 0o600 }).catch((error) => {
      if (error?.code !== 'EEXIST') throw error
    })
  }

  /** Stops charging one copy to the cache. */
  function release(key) {
    const entry = entries.get(key)
    if (entry === undefined) return
    entries.delete(key)
    storedBytes -= entry.size
  }

  /** Charges a copy that is kept or cannot be removed yet, so repeated opens cannot exceed the limits. */
  async function chargeRetained(directory) {
    const copy = stagedCopy(directory)
    // The previous release's folders cannot increase, and the operator's own
    // files in them must not use up the room for viewing evidence.
    if (copy === null) return
    release(directory)
    let size
    try {
      size = (await fs.lstat(path.join(directory, copy.name))).size
    } catch (error) {
      // Only other apps' files are left, which SAR Tracker does not limit.
      if (error?.code === 'ENOENT') return
      // A copy that cannot be measured is charged as the largest one possible.
      size = MAX_ATTACHMENT_BYTES
    }
    entries.set(directory, { key: directory, directory, size })
    storedBytes += size
  }

  /** Clears copies left by a previous run, keeping files that another app saved beside them. */
  async function sweep() {
    let directories
    try {
      await checkDirectory(root)
      directories = await fs.readdir(root)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw Object.assign(new Error('The viewing directory could not be checked.', { cause: error }), { code: UNCHECKED_ROOT })
    }
    let failure
    for (const name of directories) {
      if (!STAGE_DIRECTORY_NAME.test(name) && !LEGACY_DIRECTORY_NAME.test(name)) continue
      const directory = path.join(root, name)
      try {
        if (await removeStage(directory)) continue
        failure ??= new Error('Files left by another app remain in the viewing directory.')
      } catch (error) {
        failure ??= error
      }
      await chargeRetained(directory)
      retained.add(directory)
    }
    if (failure !== undefined) throw failure
    await fs.rmdir(root).catch(ignoreMissing)
  }

  /** Runs the preceding-session sweep before accepting the first copy. */
  function prepare() {
    preparing ??= sweep().catch((error) => {
      preparing = null
      throw error
    })
    return preparing
  }

  /** Keeps copies that were not removed charged to the cache until they are. */
  async function discard(entry) {
    const cleared = await removeStage(entry.directory)
    release(entry.key)
    if (cleared) {
      retained.delete(entry.directory)
      return
    }
    retained.add(entry.directory)
    await chargeRetained(entry.directory)
  }

  /** Retries leftovers in case the other app or the operator has since released them. */
  async function retryRetained() {
    for (const directory of [...retained]) {
      await discard({ key: directory, directory }).catch(() => undefined)
    }
  }

  /** Clears a changed or unreadable copy, or sets it aside while another app holds it open. */
  async function supersede(entry) {
    try {
      await discard(entry)
    } catch (error) {
      if (error?.code === UNSAFE_DIRECTORY) throw error
      release(entry.key)
      retained.add(entry.directory)
      await chargeRetained(entry.directory)
    }
  }

  /** Makes room before writing, skipping kept or locked copies while another can be evicted. */
  async function reserve(size) {
    for (const entry of [...entries.values()]) {
      if (entries.size < maxEntries && storedBytes + size <= maxBytes) break
      try {
        await discard(entry)
      } catch {
        // A live desktop viewer may keep a Windows file open.
      }
    }
    if (entries.size >= maxEntries || storedBytes + size > maxBytes) {
      throw Object.assign(new Error('Viewing copy capacity is exhausted.'), { code: 'VIEW_CACHE_FULL' })
    }
  }

  return {
    prepare,
    /**
     * Reuses a copy only after verifying its bytes and identity. With an evidence
     * path, only that evidence can reuse it, because an editor may leave crop or
     * rotation files beside a copy. Without one, identical bytes share a copy.
     */
    async acquire(bytes, extension, signal, evidencePath = null) {
      // An editor can leave its own files beside an old copy. Those are kept and
      // reported at startup, but must not stop evidence being viewed.
      // A sweep still running must finish first, so every locked copy is counted.
      // Copies that cannot be counted could already fill the cache, so no more are added.
      if (preparing !== null || entries.size === 0) {
        await prepare().catch((error) => {
          if (error?.code === UNCHECKED_ROOT) throw error
        })
      }
      await retryRetained()
      signal.throwIfAborted()
      await fs.mkdir(root, { mode: 0o700 }).catch((error) => {
        if (error?.code !== 'EEXIST') throw error
      })
      await checkDirectory(root)
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const key = evidencePath ?? sha256
      const existing = entries.get(key)
      if (existing !== undefined) {
        let verified = false
        try {
          await checkDirectory(existing.directory)
          verified = (await readPinnedFile(existing.file, existing.directory, { singleLink: true, signal })).equals(bytes)
        } catch {
          signal.throwIfAborted()
        }
        if (verified) {
          entries.delete(key)
          entries.set(key, existing)
          return { entry: existing, created: false }
        }
        await supersede(existing)
      }
      await reserve(bytes.length)
      signal.throwIfAborted()
      const directory = await fs.mkdtemp(path.join(root, `photo${extension === '' ? '.' : extension}-${sha256}-`))
      const file = path.join(directory, `attachment${extension}`)
      const entry = { key, directory, file, size: bytes.length }
      entries.set(key, entry)
      storedBytes += entry.size
      try {
        // A Windows read-only attribute obstructs removal. Its copy is still a
        // separate file in the user's private profile and can be unlinked
        // without a permission change when the viewer releases it.
        await fs.writeFile(file, bytes, { flag: 'wx', mode: platform === 'win32' ? 0o600 : 0o400 })
      } catch (error) {
        await discard(entry).catch(() => undefined)
        throw error
      }
      return { entry, created: true }
    },
    discard,
    root,
    /** Names the viewing folder while it holds leftovers that could not be cleared. */
    retainedFolder: () => (retained.size === 0 ? null : root),
    /** Sweeps after the caller has stopped accepting new opens. */
    async close() {
      await preparing?.catch(() => undefined)
      await sweep()
    },
  }
}

/**
 * Reads the app's own copy's name and SHA-256 from its directory name. Returns
 * null for the previous release's directories, which do not record them: any
 * file there could be the operator's own export, so only an empty one is ever
 * removed.
 */
function stagedCopy(directory) {
  const match = STAGE_DIRECTORY_NAME.exec(path.basename(directory))
  if (match === null) return null
  const [, extension, sha256] = match
  return { name: extension === '.' ? 'attachment' : `attachment${extension}`, sha256 }
}

/**
 * Checks whether a file still has the bytes the app wrote. A link, a missing
 * file or one of an impossible size does not. A file that cannot be read
 * rejects, so its copy stays counted and is retried.
 */
async function hasDigest(file, directory, sha256) {
  let bytes
  try {
    bytes = await readPinnedFile(file, directory)
  } catch (error) {
    if (error?.code !== undefined && error.code !== 'ENOENT' && error.code !== 'ATTACHMENT_SIZE_INVALID') throw error
    return false
  }
  return createHash('sha256').update(bytes).digest('hex') === sha256
}

/** Reads a pinned regular file without following its leaf or exceeding the evidence size limit. */
async function readPinnedFile(file, directory, { singleLink = false, signal } = {}) {
  const expected = await fs.lstat(file)
  if (!expected.isFile() || path.dirname(await fs.realpath(file)) !== directory) {
    throw new Error('The photo is outside the expected path.')
  }
  if (expected.size < 1 || expected.size > MAX_ATTACHMENT_BYTES) {
    throw Object.assign(new Error('Invalid attachment size.'), { code: 'ATTACHMENT_SIZE_INVALID' })
  }
  signal?.throwIfAborted()
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const actual = await handle.stat()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino
      || actual.size !== expected.size || (singleLink && actual.nlink !== 1)) {
      throw new Error('The photo changed before it could be read.')
    }
    const bytes = Buffer.alloc(actual.size)
    let offset = 0
    while (offset < bytes.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error('The photo changed while it was being read.')
      offset += bytesRead
    }
    const afterRead = await handle.stat()
    if (afterRead.size !== actual.size || afterRead.mtimeMs !== actual.mtimeMs
      || afterRead.ctimeMs !== actual.ctimeMs) throw new Error('The photo changed while it was being read.')
    return bytes
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** Allows a staged file or directory already removed by the viewer to stay absent. */
function ignoreMissing(error) {
  if (error?.code !== 'ENOENT') throw error
}

module.exports = { createMarkerAttachmentViewCache, readPinnedFile }
