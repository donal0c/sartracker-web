'use strict'

const { createHash } = require('node:crypto')
const { constants } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { MAX_ATTACHMENT_BYTES } = require('./archive-attachments.cjs')

const DEFAULT_LIMITS = { maxEntries: 8, maxBytes: 64 * 1024 * 1024 }
const STAGE_DIRECTORY_NAME = /^photo-[a-zA-Z0-9]{6}$/u
const STAGE_FILE_NAME = /^attachment(?:\.[A-Za-z0-9_+-]{1,16})?$/u

/** Keeps a bounded, least-recently-used cache of private disposable attachments. */
function createMarkerAttachmentViewCache({ profile, platform, stageLimits = DEFAULT_LIMITS, unlinkStageFile = fs.unlink }) {
  const root = path.join(profile, '.marker-attachment-views')
  const { maxEntries, maxBytes } = stageLimits
  const entries = new Map()
  let storedBytes = 0
  let preparing = null

  /** Requires an app-owned directory at its canonical path, with private Unix permissions. */
  async function checkDirectory(directory) {
    const stat = await fs.lstat(directory)
    if (!stat.isDirectory() || await fs.realpath(directory) !== directory
      || (platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw new Error('Viewing directory is not private.')
    }
  }

  /** Unlinks only a recognized disposable file, without altering its permissions or following links. */
  async function removeStage(directory) {
    try {
      await checkDirectory(root)
      await checkDirectory(directory)
      const files = await fs.readdir(directory)
      if (files.length > 1 || files.some((file) => !STAGE_FILE_NAME.test(file))) {
        throw new Error('Unexpected contents in the viewing directory.')
      }
      if (files.length === 1) {
        await unlinkStageFile(path.join(directory, files[0])).catch(ignoreMissing)
      }
      await fs.rmdir(directory)
    } catch (error) {
      ignoreMissing(error)
    }
  }

  /** Clears only recognized copies, including those left by a previous interrupted run. */
  async function sweep() {
    let directories
    try {
      await checkDirectory(root)
      directories = await fs.readdir(root)
    } catch (error) {
      ignoreMissing(error)
      return
    }
    let failure
    for (const name of directories) {
      if (!STAGE_DIRECTORY_NAME.test(name)) continue
      try {
        await removeStage(path.join(root, name))
      } catch (error) {
        failure ??= error
      }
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

  /** Keeps failed or locked removals charged to the cache until actually removed. */
  async function discard(entry) {
    await removeStage(entry.directory)
    entries.delete(entry.key)
    storedBytes -= entry.size
  }

  /** Makes room before writing, skipping locked copies while another can be evicted. */
  async function reserve(size) {
    for (const entry of entries.values()) {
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
    /** Reuses a copy only after verifying its bytes and identity. */
    async acquire(bytes, extension, signal) {
      // An editor can leave its own files beside an old copy. Those are kept and
      // reported at startup, but must not stop evidence being viewed.
      if (entries.size === 0) await prepare().catch(() => undefined)
      signal.throwIfAborted()
      await fs.mkdir(root, { mode: 0o700 }).catch((error) => {
        if (error?.code !== 'EEXIST') throw error
      })
      await checkDirectory(root)
      // Identical bytes saved under another file type need their own copy to open
      // in the right app.
      const key = `${createHash('sha256').update(bytes).digest('hex')}${extension}`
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
        await discard(existing)
      }
      await reserve(bytes.length)
      signal.throwIfAborted()
      const directory = await fs.mkdtemp(path.join(root, 'photo-'))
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
    /** Sweeps after the caller has stopped accepting new opens. */
    async close() {
      await preparing?.catch(() => undefined)
      await sweep()
    },
  }
}

/** Reads a pinned regular file without following its leaf or exceeding the evidence size limit. */
async function readPinnedFile(file, directory, { singleLink = false, signal } = {}) {
  const expected = await fs.lstat(file)
  if (!expected.isFile() || path.dirname(await fs.realpath(file)) !== directory
    || expected.size < 1 || expected.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('The photo is outside the expected path or size.')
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
