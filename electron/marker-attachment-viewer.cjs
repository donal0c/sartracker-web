'use strict'

const { constants, realpathSync } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { MAX_ATTACHMENT_BYTES } = require('./archive-attachments.cjs')
const { createArchiveReviewDesktopOpener } = require('./archive-review-desktop-opener.cjs')

const OPEN_SAVED_MARKER_ATTACHMENT_CHANNEL = 'sartracker:open-saved-marker-attachment'
const HANDOFF_DEADLINE_MS = 10_000
const VIEWER_FAILURE = 'The photo viewer could not be opened. Check that this laptop has a default app for this photo format and try again.'
const UNSAFE_ATTACHMENT = 'The saved attachment could not be opened safely from this mission’s attachment folder.'
const MISSING_ATTACHMENT = 'The saved attachment file is missing from this laptop.'
const UNSUPPORTED_ATTACHMENT = 'This attachment is not a supported photo. Open a JPEG, PNG, WebP, HEIF, AVIF, GIF, TIFF or BMP photo from the marker.'
const STAGING_FAILURE = 'SAR Tracker could not prepare a viewing copy. Check available disk space and try again.'
const CHANGED_REFERENCE = 'The saved marker changed while opening its attachment. Reopen the marker and try again.'
const PHOTO_SIGNATURES = [
  ['.jpg', Buffer.from([0xff, 0xd8, 0xff])],
  ['.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['.gif', Buffer.from('GIF87a')],
  ['.gif', Buffer.from('GIF89a')],
  ['.tiff', Buffer.from('49492a00', 'hex')],
  ['.tiff', Buffer.from('4d4d002a', 'hex')],
  ['.bmp', Buffer.from('BM')],
]

/** Registers the marker-specific desktop request behind the trusted renderer boundary. */
function registerMarkerAttachmentOpenHandler({ ipcMain, validateIpcSender, viewer, onOpenFailure }) {
  ipcMain.handle(OPEN_SAVED_MARKER_ATTACHMENT_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    try {
      await viewer.open(input)
    } catch (error) {
      onOpenFailure?.()
      throw error
    }
  })
}

/** Opens only saved marker photos and owns the disposable viewer copies for this app run. */
function createMarkerAttachmentViewer({ userDataPath, missionStore, shell, platform, onCleanupFailure }) {
  // Resolve the profile directory once so a legitimate alias of the profile
  // works without accepting links below its mission or viewing directories.
  const profile = realpathSync(userDataPath)
  const viewRoot = path.join(profile, '.marker-attachment-views')
  const handoff = createArchiveReviewDesktopOpener({ shell, platform })
  let preparation = null
  let pending = null
  let closed = false

  /** Clears leftovers from an interrupted run before allowing another handoff. */
  function prepare() {
    preparation ??= fs.rm(viewRoot, { recursive: true, force: true }).catch((error) => {
      preparation = null
      throw error
    })
    return preparation
  }

  /** Resolves the latest saved reference in the current active or paused mission. */
  async function readAttachmentReference(missionId, markerId) {
    let activeMission
    try {
      activeMission = await missionStore.getActiveMission()
    } catch {
      throw new Error('SAR Tracker could not check the current mission. Reopen the marker and try again.')
    }
    if (activeMission?.id !== missionId) {
      throw new Error('Reopen the marker in the current mission and try again.')
    }

    const marker = await missionStore.getMarker(markerId).catch(() => null)
    if (marker?.mission_id !== missionId) {
      throw new Error('This marker is no longer saved in the current mission.')
    }
    if (typeof marker.attachment_path !== 'string' || marker.attachment_path === '') {
      throw new Error('This marker has no saved attachment.')
    }
    return marker.attachment_path
  }

  /** Stages one bounded read-only copy and hands it to the platform viewer. */
  async function openSavedPhoto({ missionId, markerId }) {
    const source = await readAttachmentReference(missionId, markerId)
    const directory = path.join(profile, 'missions', missionId, 'attachments')
    const storedDirectory = path.dirname(source)
    if (!path.isAbsolute(source) || path.normalize(source) !== source
      || (storedDirectory !== directory
        && storedDirectory !== path.resolve(userDataPath, 'missions', missionId, 'attachments'))) {
      throw new Error(UNSAFE_ATTACHMENT)
    }

    const bytes = await readPhoto(source, directory)
    const extension = photoExtension(bytes)
    if (extension === null) throw new Error(UNSUPPORTED_ATTACHMENT)

    let stage = null
    try {
      let file
      try {
        await prepare()
        await fs.mkdir(viewRoot, { recursive: true, mode: 0o700 })
        if (await fs.realpath(viewRoot) !== viewRoot) throw new Error(UNSAFE_ATTACHMENT)
        stage = await fs.mkdtemp(path.join(viewRoot, 'photo-'))
        file = path.join(stage, `attachment${extension}`)
        await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o400 })
      } catch {
        throw new Error(STAGING_FAILURE)
      }

      // The database and selected mission can change while disk IO is pending.
      // Recheck the saved reference immediately before handing off any bytes.
      const currentSource = await readAttachmentReference(missionId, markerId)
      if (closed || currentSource !== source) {
        throw new Error(CHANGED_REFERENCE)
      }
      await handoffPhoto(handoff, file)
    } catch (error) {
      if (stage !== null) {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => onCleanupFailure?.())
      }
      throw error
    }
  }

  return {
    prepare,
    /** Accepts only mission and marker identifiers, never a renderer-supplied path. */
    async open(input) {
      if (input === null || typeof input !== 'object'
        || Object.keys(input).sort().join(',') !== 'markerId,missionId'
        || !validId(input.missionId) || !validId(input.markerId)) {
        throw new Error('The attachment open request is invalid. Reopen the marker and try again.')
      }
      if (closed) throw new Error('SAR Tracker is closing. Open the attachment after restarting.')
      if (pending !== null) throw new Error('Another photo is opening. Wait a moment and try again.')

      pending = openSavedPhoto(input)
      try {
        await pending
      } finally {
        pending = null
      }
    },
    /** Waits for the in-flight request, then removes all copies from this run. */
    async close() {
      closed = true
      await pending?.catch(() => undefined)
      await fs.rm(viewRoot, { recursive: true, force: true })
    },
  }
}

/** Accepts the same filename-safe mission identifiers as attachment ingest. */
function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(value)
}

/** Reads a pinned, size-bounded file and gives the operator a path-free error. */
async function readPhoto(source, directory) {
  let handle
  try {
    const expected = await fs.lstat(source)
    if (!expected.isFile() || path.dirname(await fs.realpath(source)) !== directory
      || expected.size < 1 || expected.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(UNSAFE_ATTACHMENT)
    }
    handle = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const actual = await handle.stat()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino
      || actual.size !== expected.size) {
      throw new Error(UNSAFE_ATTACHMENT)
    }
    const bytes = Buffer.alloc(actual.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error(UNSAFE_ATTACHMENT)
      offset += bytesRead
    }
    const afterRead = await handle.stat()
    if (afterRead.size !== actual.size || afterRead.mtimeMs !== actual.mtimeMs
      || afterRead.ctimeMs !== actual.ctimeMs) throw new Error(UNSAFE_ATTACHMENT)
    return bytes
  } catch (error) {
    throw new Error(error?.code === 'ENOENT' ? MISSING_ATTACHMENT : UNSAFE_ATTACHMENT)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Uses raster signatures to choose the staged extension without trusting the upload name. */
function photoExtension(bytes) {
  const signature = PHOTO_SIGNATURES.find(([, prefix]) => bytes.subarray(0, prefix.length).equals(prefix))
  if (signature !== undefined) return signature[0]
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return '.webp'
  if (bytes.toString('ascii', 4, 8) !== 'ftyp') return null
  const brand = bytes.toString('ascii', 8, 12)
  if (brand === 'avif' || brand === 'avis') return '.avif'
  if (brand === 'heic' || brand === 'heix') return '.heic'
  return brand === 'mif1' ? '.heif' : null
}

/** Bounds the desktop acknowledgement, which can settle before the photo is drawn. */
async function handoffPhoto(handoff, file) {
  let timer
  try {
    const result = await Promise.race([
      handoff(file),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(VIEWER_FAILURE)), HANDOFF_DEADLINE_MS)
      }),
    ])
    if (typeof result === 'string' && result !== '') throw new Error(VIEWER_FAILURE)
  } catch {
    throw new Error(VIEWER_FAILURE)
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { createMarkerAttachmentViewer, registerMarkerAttachmentOpenHandler }
