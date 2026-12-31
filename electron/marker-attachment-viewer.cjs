'use strict'

const { createHash } = require('node:crypto')
const { realpathSync } = require('node:fs')
const path = require('node:path')
const { createArchiveReviewDesktopOpener } = require('./archive-review-desktop-opener.cjs')
const { createMarkerAttachmentViewCache, readPinnedFile } = require('./marker-attachment-view-cache.cjs')

const OPEN_SAVED_MARKER_ATTACHMENT_CHANNEL = 'sartracker:open-saved-marker-attachment'
const OPEN_REVIEWED_MARKER_ATTACHMENT_CHANNEL = 'sartracker:open-reviewed-marker-attachment'
const HANDOFF_DEADLINE_MS = 10_000
const CLEANUP_DEADLINE_MS = 250
const VIEWER_CLOSING = 'SAR Tracker is closing. Open the attachment after restarting.'
const UNSAFE_ATTACHMENT = 'The saved attachment could not be opened safely from this mission’s attachment folder.'
const MISSING_ATTACHMENT = 'The saved attachment file is missing from this laptop.'
const ALTERED_ATTACHMENT = 'This attachment no longer matches the copy recorded when it was saved, so it has been altered or damaged since. SAR Tracker did not open it. Do not rely on it as evidence. Leave the file where it is, and compare it with the original photo or file if someone still has it.'
const UNCONFIRMED_ATTACHMENT = 'SAR Tracker could not confirm that this attachment is unchanged, because its saved integrity record is damaged. It was not opened. Leave the mission files where they are and report this.'
const UNSUPPORTED_ATTACHMENT = 'This attachment is not a supported photo. Open a JPEG, PNG, WebP, HEIF, AVIF, GIF, TIFF or BMP photo from the marker.'
/** Operator wording for a photo opened from its marker during the current mission. */
const MARKER_WORDS = {
  viewerFailure: 'The photo viewer could not be opened. Check that this laptop has a default app for this photo format and try again.',
  viewerTimeout: 'The photo viewer did not respond. Check whether it opened, then try again.',
  stagingFailure: 'SAR Tracker could not prepare a viewing copy. Close the photo viewer, check available disk space and try again.',
  stagingFull: 'SAR Tracker could not free a viewing copy. Close the photo viewer and try again.',
  changedReference: 'The saved marker changed while opening its attachment. Reopen the marker and try again.',
  markerReadFailure: 'SAR Tracker could not read the saved marker. Reopen the marker and try again.',
  markerGone: 'This marker is no longer saved in the current mission.',
}
/** Operator wording for any attachment opened from Mission Review. */
const REVIEW_WORDS = {
  viewerFailure: 'The attachment could not be opened. Check that this laptop has a default app for this type of file and try again.',
  viewerTimeout: 'The app for this attachment did not respond. Check whether it opened, then try again.',
  stagingFailure: 'SAR Tracker could not prepare a viewing copy. Close any attachments you have open, check available disk space and try again.',
  stagingFull: 'SAR Tracker could not free a viewing copy. Close any attachments you have open and try again.',
  changedReference: 'This marker’s saved attachment has changed since Review loaded. Refresh Review and try again.',
  markerReadFailure: 'SAR Tracker could not read the saved marker. Refresh Review and try again.',
  markerGone: 'This marker is no longer saved in this mission. Refresh Review and try again.',
}
// Live Review's own refusals already tell the operator what to do next.
const REVIEW_BLOCKED_CODES = new Set([
  'MISSION_REVIEW_ARCHIVE_REQUIRED',
  'MISSION_REVIEW_CLEANUP_IN_PROGRESS',
  'MISSION_REVIEW_CORRECTION_RECOVERY_REQUIRED',
])
const SAVED_EXTENSION = /^\.[A-Za-z0-9_+-]{1,16}$/u
const PHOTO_SIGNATURES = [
  ['.jpg', Buffer.from([0xff, 0xd8, 0xff])],
  ['.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['.gif', Buffer.from('GIF87a')],
  ['.gif', Buffer.from('GIF89a')],
  ['.tiff', Buffer.from('49492a00', 'hex')],
  ['.tiff', Buffer.from('4d4d002a', 'hex')],
  ['.bmp', Buffer.from('BM')],
]

/** Registers the marker and Mission Review desktop requests behind the trusted renderer boundary. */
function registerMarkerAttachmentOpenHandler({ ipcMain, validateIpcSender, viewer, onOpenFailure }) {
  /** Runs one viewer request and records any failure other than app shutdown. */
  const handle = (channel, open) => ipcMain.handle(channel, async (event, input) => {
    validateIpcSender(event)
    try {
      return await open(input)
    } catch (error) {
      if (error?.name !== 'AbortError') onOpenFailure?.()
      throw error
    }
  })
  handle(OPEN_SAVED_MARKER_ATTACHMENT_CHANNEL, (input) => viewer.open(input))
  handle(OPEN_REVIEWED_MARKER_ATTACHMENT_CHANNEL, (input) => viewer.openReviewed(input))
}

/**
 * Opens saved marker attachments and owns the disposable viewer copies for this
 * app run. The original evidence path is never handed to another application.
 */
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

  /** Requires the marker's mission to be the current active or paused one. */
  async function requireCurrentMission(missionId) {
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
  }

  /** Reads the marker under the same storage gate and deleted-marker rule as the rest of live Review. */
  async function readReviewedReference({ missionId, markerId, displayedPath, words }) {
    signal.throwIfAborted()
    let saved
    try {
      saved = await missionStore.getLiveReviewMarker({ missionId, markerId })
    } catch (error) {
      signal.throwIfAborted()
      if (REVIEW_BLOCKED_CODES.has(error?.code)) throw new Error(error.message)
      if (error?.code === 'ARCHIVE_ATTACHMENT_INVALID') throw new Error(UNCONFIRMED_ATTACHMENT)
      throw new Error(error?.code === 'MISSION_REVIEW_MISSION_NOT_FOUND' ? words.markerGone : words.markerReadFailure)
    }
    signal.throwIfAborted()
    if (saved === null) throw new Error(words.markerGone)
    const { marker, custody } = saved
    // Never show evidence other than the attachment the operator is looking at.
    if (marker.attachment_path !== displayedPath) throw new Error(words.changedReference)
    return { source: marker.attachment_path, custody }
  }

  /** Resolves the latest saved reference for a marker in the current mission. */
  async function readSavedReference({ missionId, markerId, words }) {
    await requireCurrentMission(missionId)
    signal.throwIfAborted()
    let marker
    try {
      marker = await missionStore.getMarker(markerId)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.message !== `Marker not found: ${markerId}`) {
        throw new Error(words.markerReadFailure)
      }
    }
    signal.throwIfAborted()
    if (marker?.mission_id !== missionId) {
      throw new Error(words.markerGone)
    }
    if (typeof marker.attachment_path !== 'string' || marker.attachment_path === '') {
      throw new Error('This marker has no saved attachment.')
    }
    return { source: marker.attachment_path, custody: null }
  }

  /** Stages one bounded disposable copy and hands it to the platform viewer. */
  async function openSavedAttachment(request) {
    const { missionId, review, words } = request
    const readReference = review ? readReviewedReference : readSavedReference
    const { source, custody } = await readReference(request)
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
    // Evidence saved before digests were recorded has nothing to compare with.
    if (custody !== null && (bytes.length !== custody.sizeBytes
      || createHash('sha256').update(bytes).digest('hex') !== custody.sha256)) {
      throw new Error(ALTERED_ATTACHMENT)
    }
    const extension = review ? reviewExtension(source, bytes) : photoExtension(bytes)
    if (extension === null) throw new Error(UNSUPPORTED_ATTACHMENT)

    let copy
    try {
      copy = await stages.acquire(bytes, extension, signal, review ? source : null)
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'VIEW_ROOT_UNCHECKED') {
        throw new Error(`SAR Tracker could not check its folder of viewing copies, so it did not open the attachment. Check that ${stages.root} is a normal folder that only your user account can open, then try again.`)
      }
      if (error?.code !== 'VIEW_CACHE_FULL') throw new Error(words.stagingFailure)
      const leftovers = stages.retainedFolder()
      throw new Error(leftovers === null ? words.stagingFull
        : `${words.stagingFull} Files left from earlier viewing are in ${leftovers}. If closing them does not help, move anything you need out of that folder, then delete the rest.`)
    }

    try {
      // The database and selected mission can change while disk IO is pending.
      // Recheck the saved reference immediately before handing off any bytes.
      const { source: currentSource } = await readReference(request)
      if (currentSource !== source) {
        throw new Error(words.changedReference)
      }
      await handoffAttachment(handoff, copy.entry.file, signal, handoffDeadlineMs, words)
    } catch (error) {
      if (copy.created && !signal.aborted) {
        await stages.discard(copy.entry).catch(() => onCleanupFailure?.())
      }
      throw error
    }
  }

  /**
   * Accepts mission and marker identifiers. Review also states the attachment it
   * is showing, which is only compared with the saved one and never opened.
   */
  async function openOne(input, review) {
    if (input === null || typeof input !== 'object'
      || Object.keys(input).sort().join(',') !== (review ? 'attachmentPath,markerId,missionId' : 'markerId,missionId')
      || !validId(input.missionId) || !validId(input.markerId)
      || (review && (typeof input.attachmentPath !== 'string' || input.attachmentPath === ''))) {
      throw new Error(`The attachment open request is invalid. ${review ? 'Refresh Review' : 'Reopen the marker'} and try again.`)
    }
    signal.throwIfAborted()
    if (pending !== null) throw new Error('Another attachment is opening. Wait a moment and try again.')

    pending = openSavedAttachment({
      missionId: input.missionId,
      markerId: input.markerId,
      displayedPath: input.attachmentPath,
      review,
      words: review ? REVIEW_WORDS : MARKER_WORDS,
    })
    try {
      await pending
    } finally {
      pending = null
    }
  }

  return {
    prepare: stages.prepare,
    cancelOpens,
    /** Opens a saved photo from the current mission's marker. */
    open: (input) => openOne(input, false),
    /**
     * Opens a saved attachment of any type from live Mission Review, finished
     * missions included, and names the folder holding any uncleared leftovers.
     */
    async openReviewed(input) {
      await openOne(input, true)
      return { retainedFolder: stages.retainedFolder() }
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

/**
 * Keeps the saved file type so documents open in the same app as before. Bytes
 * decide only when the saved name has no usable type: a text file can begin
 * with a photo signature.
 */
function reviewExtension(source, bytes) {
  const saved = path.extname(source)
  return SAVED_EXTENSION.test(saved) ? saved : photoExtension(bytes) ?? ''
}

/** Bounds the desktop acknowledgement, which can settle before the attachment is drawn. */
async function handoffAttachment(handoff, file, signal, deadlineMs, words) {
  signal.throwIfAborted()
  let timer
  let abort
  const timeout = new Error(words.viewerTimeout)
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
    if (typeof result === 'string' && result !== '') throw new Error(words.viewerFailure)
  } catch (error) {
    signal.throwIfAborted()
    if (error === timeout) throw error
    throw new Error(words.viewerFailure)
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
