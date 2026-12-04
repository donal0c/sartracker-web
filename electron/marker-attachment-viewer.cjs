'use strict'

const { realpathSync } = require('node:fs')
const path = require('node:path')
const { createArchiveReviewDesktopOpener } = require('./archive-review-desktop-opener.cjs')
const { createMarkerAttachmentViewCache, readPinnedFile } = require('./marker-attachment-view-cache.cjs')

const OPEN_SAVED_MARKER_ATTACHMENT_CHANNEL = 'sartracker:open-saved-marker-attachment'
const HANDOFF_DEADLINE_MS = 10_000
const CLEANUP_DEADLINE_MS = 250
const VIEWER_FAILURE = 'The photo viewer could not be opened. Check that this laptop has a default app for this photo format and try again.'
const VIEWER_TIMEOUT = 'The photo viewer did not respond. Check whether it opened, then try again.'
const VIEWER_CLOSING = 'SAR Tracker is closing. Open the attachment after restarting.'
const UNSAFE_ATTACHMENT = 'The saved attachment could not be opened safely from this mission’s attachment folder.'
const MISSING_ATTACHMENT = 'The saved attachment file is missing from this laptop.'
const UNSUPPORTED_ATTACHMENT = 'This attachment is not a supported photo. Open a JPEG, PNG, WebP, HEIF, AVIF, GIF, TIFF or BMP photo from the marker.'
const STAGING_FAILURE = 'SAR Tracker could not prepare a viewing copy. Close the photo viewer, check available disk space and try again.'
const STAGING_FULL = 'SAR Tracker could not free a viewing copy. Close the photo viewer and try again.'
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
      if (error?.name !== 'AbortError') onOpenFailure?.()
      throw error
    }
  })
}

/** Opens only saved marker photos and owns the disposable viewer copies for this app run. */
function createMarkerAttachmentViewer({
  userDataPath,
  missionStore,
  shell,
  platform = process.platform,
  handoffDeadlineMs = HANDOFF_DEADLINE_MS,
  cleanupDeadlineMs = CLEANUP_DEADLINE_MS,
  stageLimits,
  unlinkStageFile,
  onCleanupFailure,
}) {
  // Resolve the profile directory once so a legitimate alias of the profile
  // works without accepting links below its mission or viewing directories.
  const profile = realpathSync(userDataPath)
  const stages = createMarkerAttachmentViewCache({ profile, platform, stageLimits, unlinkStageFile })
  const handoff = createArchiveReviewDesktopOpener({ shell, platform })
  const shutdown = new AbortController()
  const { signal } = shutdown
  let pending = null
  let closing = null

  /** Stops new lookups and releases an in-progress desktop handoff wait. */
  function cancelOpens() {
    shutdown.abort(Object.assign(new Error(VIEWER_CLOSING), { name: 'AbortError' }))
  }

  /** Resolves the latest saved reference in the current active or paused mission. */
  async function readAttachmentReference(missionId, markerId) {
    signal.throwIfAborted()
    let activeMission
    try {
      activeMission = await missionStore.getActiveMission()
    } catch {
      signal.throwIfAborted()
      throw new Error('SAR Tracker could not check the current mission. Reopen the marker and try again.')
    }
    signal.throwIfAborted()
    if (activeMission?.id !== missionId) {
      throw new Error('Reopen the marker in the current mission and try again.')
    }

    let marker
    try {
      marker = await missionStore.getMarker(markerId)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.message !== `Marker not found: ${markerId}`) {
        throw new Error('SAR Tracker could not read the saved marker. Reopen the marker and try again.')
      }
    }
    signal.throwIfAborted()
    if (marker?.mission_id !== missionId) {
      throw new Error('This marker is no longer saved in the current mission.')
    }
    if (typeof marker.attachment_path !== 'string' || marker.attachment_path === '') {
      throw new Error('This marker has no saved attachment.')
    }
    return marker.attachment_path
  }

  /** Stages one bounded disposable copy and hands it to the platform viewer. */
  async function openSavedPhoto({ missionId, markerId }) {
    const source = await readAttachmentReference(missionId, markerId)
    const directory = path.join(profile, 'missions', missionId, 'attachments')
    const storedDirectory = path.dirname(source)
    if (!path.isAbsolute(source) || path.normalize(source) !== source
      || (storedDirectory !== directory
        && storedDirectory !== path.resolve(userDataPath, 'missions', missionId, 'attachments'))) {
      throw new Error(UNSAFE_ATTACHMENT)
    }

    let bytes
    try {
      bytes = await readPinnedFile(source, directory, { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new Error(error?.code === 'ENOENT' ? MISSING_ATTACHMENT : UNSAFE_ATTACHMENT)
    }
    const extension = photoExtension(bytes)
    if (extension === null) throw new Error(UNSUPPORTED_ATTACHMENT)

    let copy
    try {
      copy = await stages.acquire(bytes, extension, signal)
    } catch (error) {
      signal.throwIfAborted()
      throw new Error(error?.code === 'VIEW_CACHE_FULL' ? STAGING_FULL : STAGING_FAILURE)
    }

    try {
      // The database and selected mission can change while disk IO is pending.
      // Recheck the saved reference immediately before handing off any bytes.
      const currentSource = await readAttachmentReference(missionId, markerId)
      if (currentSource !== source) {
        throw new Error(CHANGED_REFERENCE)
      }
      await handoffPhoto(handoff, copy.entry.file, signal, handoffDeadlineMs)
    } catch (error) {
      if (copy.created && !signal.aborted) {
        await stages.discard(copy.entry).catch(() => onCleanupFailure?.())
      }
      throw error
    }
  }

  return {
    prepare: stages.prepare,
    cancelOpens,
    /** Accepts only mission and marker identifiers, never a renderer-supplied path. */
    async open(input) {
      if (input === null || typeof input !== 'object'
        || Object.keys(input).sort().join(',') !== 'markerId,missionId'
        || !validId(input.missionId) || !validId(input.markerId)) {
        throw new Error('The attachment open request is invalid. Reopen the marker and try again.')
      }
      signal.throwIfAborted()
      if (pending !== null) throw new Error('Another photo is opening. Wait a moment and try again.')

      pending = openSavedPhoto(input)
      try {
        await pending
      } finally {
        pending = null
      }
    },
    /** Stops new reads and gives disposable cleanup a bounded shutdown window. */
    close() {
      cancelOpens()
      closing ??= finishCleanup((async () => {
        await pending?.catch(() => undefined)
        await stages.close()
      })(), cleanupDeadlineMs, onCleanupFailure)
      return closing
    },
  }
}

/** Accepts the same filename-safe mission identifiers as attachment ingest. */
function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(value)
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
async function handoffPhoto(handoff, file, signal, deadlineMs) {
  signal.throwIfAborted()
  let timer
  let abort
  const timeout = new Error(VIEWER_TIMEOUT)
  try {
    const result = await Promise.race([
      handoff(file),
      new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
        timer = setTimeout(() => reject(timeout), deadlineMs)
      }),
    ])
    if (typeof result === 'string' && result !== '') throw new Error(VIEWER_FAILURE)
  } catch (error) {
    signal.throwIfAborted()
    if (error === timeout) throw error
    throw new Error(VIEWER_FAILURE)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

/** Allows shutdown to proceed if cleanup has to be retried on the next launch. */
async function finishCleanup(cleanup, deadlineMs, onCleanupFailure) {
  let timer
  try {
    const completed = await Promise.race([
      cleanup.then(() => true, () => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), deadlineMs) }),
    ])
    if (!completed) onCleanupFailure?.()
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { createMarkerAttachmentViewer, registerMarkerAttachmentOpenHandler }
