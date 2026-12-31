import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildMarkerSaveInput, createMarkerDraftAtCoordinate } from '../../src/features/markers/marker-draft'
import { fileFailureAdvice } from '../../src/features/mission-review/review-failure-store'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (options: { userDataPath: string }) => MissionStore & {
    close: () => void
    getLiveReviewMarker: (input: OpenInput) => Promise<unknown>
  }
}
const { createElectronFileSystem } = require('../../electron/file-system.cjs') as {
  createElectronFileSystem: (options: { userDataPath: string }) => {
    ingestMarkerAttachment: (input: unknown, store: MissionStore) => Promise<string>
  }
}
type OpenInput = { missionId: string; markerId: string }
type ReviewOpenInput = OpenInput & { attachmentPath: string }
type Bridge = {
  openSavedMarkerAttachment: (input: OpenInput) => Promise<void>
  openReviewedMarkerAttachment: (input: ReviewOpenInput) => Promise<{ retainedFolder: string | null }>
}
const { enumerateArchiveAttachments } = require('../../electron/archive-attachments.cjs') as {
  enumerateArchiveAttachments: (input: unknown) => readonly { sha256: string; custodyClass: string }[]
}
const Database = require('better-sqlite3') as new (file: string, options: unknown) => {
  close: () => void
  pragma: (statement: string) => unknown
  prepare: (statement: string) => { run: (...values: unknown[]) => unknown }
}
type Handler = (event: unknown, input: unknown) => Promise<unknown>
type Viewer = { prepare: () => Promise<void>; close: () => Promise<void> }

const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
/** Names a viewing folder of the photo, as a previous run would have left it. */
const leftoverFolder = (suffix: string) =>
  `photo.png-${createHash('sha256').update(photo).digest('hex')}-${suffix}`
const profiles: string[] = []
const stores: Array<() => void> = []

afterEach(async () => {
  stores.splice(0).reverse().forEach((close) => close())
  await Promise.all(profiles.splice(0).map((profile) => rm(profile, { recursive: true, force: true })))
})

/** Saves synthetic attachment bytes and the marker in the real SQLite profile. */
async function saveMarkerPhoto(fileName = 'evidence.png', bytes = photo) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-marker-view-'))
  profiles.push(userDataPath)
  return saveMissionPhoto(userDataPath, fileName, bytes)
}

/** Adds a mission with its own saved attachment to an existing profile. */
async function saveMissionPhoto(userDataPath: string, fileName = 'evidence.png', bytes = photo) {
  const store = createElectronMissionStore({ userDataPath })
  const mission = await store.createMission({ name: 'Synthetic photo mission' })
  const fileSystem = createElectronFileSystem({ userDataPath })
  const source = await fileSystem.ingestMarkerAttachment({
    missionId: mission.id,
    fileName,
    bytesBase64: bytes.toString('base64'),
  }, store)
  const draft = createMarkerDraftAtCoordinate(52.179337, -9.464944, 'clue')
  const marker = await store.upsertMarker(buildMarkerSaveInput({
    missionId: mission.id,
    displayOrder: 1,
    draft: { ...draft, name: 'Synthetic clue', attachmentPath: source },
  }))
  const events = await store.listMissionEvents(mission.id)
  store.close()
  return { userDataPath, missionId: mission.id, markerId: marker.id, source, events }
}

/** Exercises the main-process handler and real preload against a restarted store. */
async function reopen(userDataPath: string, options: Record<string, unknown> = {}, prepare = true) {
  const { createMarkerAttachmentViewer, registerMarkerAttachmentOpenHandler } =
    require('../../electron/marker-attachment-viewer.cjs') as {
      createMarkerAttachmentViewer: (options: unknown) => Viewer
      registerMarkerAttachmentOpenHandler: (options: unknown) => void
    }
  const missionStore = createElectronMissionStore({ userDataPath })
  stores.push(() => missionStore.close())
  const handlers = new Map<string, Handler>()
  const openExternal = vi.fn<(uri: string) => Promise<void>>().mockResolvedValue(undefined)
  const openPath = vi.fn<(file: string) => Promise<string>>().mockResolvedValue('')
  const validateIpcSender = vi.fn()
  const viewer = createMarkerAttachmentViewer({
    userDataPath, missionStore, platform: 'linux', shell: { openExternal, openPath },
    ...options,
  })
  if (prepare) await viewer.prepare()
  registerMarkerAttachmentOpenHandler({
    ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
    validateIpcSender, viewer,
  })
  let bridge: Bridge | undefined
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    process: { platform: 'linux' },
    TextEncoder,
    window: { addEventListener: () => undefined },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name: string, exposed: Bridge) => { bridge = exposed } },
      ipcRenderer: {
        invoke: async (name: string, input: unknown) => {
          const handler = handlers.get(name)
          if (handler === undefined) throw new Error(`No handler for ${name}`)
          return handler({}, structuredClone(input))
        },
        on: () => undefined,
        removeListener: () => undefined,
        send: () => undefined,
      },
    }),
  })
  if (bridge === undefined) throw new Error('Preload did not expose a bridge.')
  return { bridge, missionStore, openExternal, openPath, validateIpcSender, viewer }
}

describe('saved marker photo through Electron IPC [DON-394]', () => {
  it('resolves saved evidence after restart and hands Linux a disposable copy', async () => {
    const { userDataPath, missionId, markerId, source, events } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)

    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })

    expect(run.validateIpcSender).toHaveBeenCalledOnce()
    expect(run.openPath).not.toHaveBeenCalled()
    expect(run.openExternal).toHaveBeenCalledOnce()
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    expect(path.dirname(copy)).not.toBe(path.dirname(source))
    expect(path.extname(copy)).toBe('.png')
    expect(await readFile(copy)).toEqual(photo)
    if (process.platform !== 'win32') {
      expect((await stat(copy)).mode & 0o777).toBe(0o400)
      expect((await stat(path.dirname(copy))).mode & 0o777).toBe(0o700)
    }
    expect(await readFile(source)).toEqual(photo)
    expect((await run.missionStore.getMarker(markerId)).attachment_path).toBe(source)
    expect(await run.missionStore.listMissionEvents(missionId)).toEqual(events)

    await run.viewer.close()
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source)).toEqual(photo)
  })

  it('reports a missing photo and refuses unscoped requests, with no viewer launch', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId: 'other', markerId }))
      .rejects.toThrow(/current mission/i)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId, path: source } as OpenInput))
      .rejects.toThrow(/request is invalid/i)
    await rm(source)

    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/saved attachment file is missing/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it('distinguishes a missing marker from a store read failure', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId: 'absent' }))
      .rejects.toThrow(/^This marker is no longer saved/)
    const readMarker = vi.spyOn(run.missionStore, 'getLiveReviewMarker')
      .mockRejectedValueOnce(new Error('private database details'))
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/^SAR Tracker could not read the saved marker/)
    readMarker.mockRestore()
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it('uses the host desktop handoff with the production platform default', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const run = await reopen(userDataPath, { platform: undefined })
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    if (process.platform === 'linux') {
      expect(run.openExternal).toHaveBeenCalledWith(expect.stringMatching(/^file:/))
      expect(run.openPath).not.toHaveBeenCalled()
    } else {
      expect(run.openPath).toHaveBeenCalledWith(expect.stringMatching(/attachment\.png$/))
      expect(run.openExternal).not.toHaveBeenCalled()
    }
    await run.viewer.close()
  })

  it('refuses a saved marker reference outside the mission attachment folder', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    const externalPhoto = path.join(userDataPath, 'unrelated.png')
    await writeFile(externalPhoto, photo)
    const marker = await run.missionStore.getMarker(markerId)
    await run.missionStore.upsertMarker({ ...marker, attachment_path: externalPhoto })

    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/could not be opened safely/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    expect(await readFile(externalPhoto)).toEqual(photo)
    await run.viewer.close()
  })

  it('rejects a replaced symbolic link and non-photo content before desktop handoff', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto(
      'document.png', Buffer.from('Synthetic document with a photo suffix'),
    )
    const run = await reopen(userDataPath)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/supported photo/i)
    if (process.platform !== 'win32') {
      const unrelatedFile = path.join(userDataPath, 'unrelated.png')
      await writeFile(unrelatedFile, photo)
      await rm(source)
      await symlink(unrelatedFile, source)
      await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
        .rejects.toThrow(/could not be opened safely/i)
    }
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it('reports a desktop refusal without retaining the staged photo', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    run.openExternal.mockRejectedValueOnce(new Error('private system path'))
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/^The photo viewer could not be opened/i)
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source)).toEqual(photo)
    await run.viewer.close()
  })

  it('clears a viewing copy left by an interrupted run before serving requests', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const interrupted = await reopen(userDataPath)
    await interrupted.bridge.openSavedMarkerAttachment({ missionId, markerId })
    const copy = fileURLToPath(interrupted.openExternal.mock.calls[0]![0])
    const viewRoot = path.dirname(path.dirname(copy))
    expect(await readdir(viewRoot)).toHaveLength(1)

    const restarted = await reopen(userDataPath)
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    await restarted.viewer.close()
  })

  it('reuses verified identical bytes and replaces a modified viewing copy', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    const input = { missionId, markerId }
    await run.bridge.openSavedMarkerAttachment(input)
    await run.bridge.openSavedMarkerAttachment(input)
    const first = fileURLToPath(run.openExternal.mock.calls[0]![0])
    expect(fileURLToPath(run.openExternal.mock.calls[1]![0])).toBe(first)

    await rm(first)
    await writeFile(first, Buffer.alloc(photo.length))
    await run.bridge.openSavedMarkerAttachment(input)
    const verified = fileURLToPath(run.openExternal.mock.calls[2]![0])
    expect(verified).not.toBe(first)
    expect(await readFile(verified)).toEqual(photo)
    await expect(stat(first)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source)).toEqual(photo)
    await run.viewer.close()
  })

  it.each([
    { maxEntries: 2, maxBytes: 1_000 },
    { maxEntries: 8, maxBytes: (photo.length + 1) * 2 },
  ])('evicts the least recently used copy at the entry or byte limit ($maxEntries, $maxBytes)', async (stageLimits) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath, { stageLimits })
    const fileSystem = createElectronFileSystem({ userDataPath })
    const input = { missionId, markerId }
    const originalMarker = await run.missionStore.getMarker(markerId)
    const savedPaths = [source]
    await run.bridge.openSavedMarkerAttachment(input)
    const originalCopy = fileURLToPath(run.openExternal.mock.calls[0]![0])

    for (const suffix of [1, 2]) {
      const saved = await fileSystem.ingestMarkerAttachment({
        missionId,
        fileName: 'evidence.png',
        bytesBase64: Buffer.concat([photo, Buffer.from([suffix])]).toString('base64'),
      }, run.missionStore)
      savedPaths.push(saved)
      await run.missionStore.upsertMarker({ ...originalMarker, attachment_path: saved })
      await run.bridge.openSavedMarkerAttachment(input)
      if (suffix === 1) {
        await run.missionStore.upsertMarker(originalMarker)
        await run.bridge.openSavedMarkerAttachment(input)
        expect(fileURLToPath(run.openExternal.mock.calls[2]![0])).toBe(originalCopy)
      }
    }

    const evicted = fileURLToPath(run.openExternal.mock.calls[1]![0])
    await expect(stat(evicted)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(originalCopy)).toEqual(photo)
    const copies = [originalCopy, fileURLToPath(run.openExternal.mock.calls[3]![0])]
    expect(await readdir(path.dirname(path.dirname(originalCopy)))).toHaveLength(2)
    expect((await Promise.all(copies.map((file) => stat(file))))
      .reduce((total, file) => total + file.size, 0)).toBeLessThanOrEqual(stageLimits.maxBytes)
    for (const [index, saved] of savedPaths.entries()) {
      expect(await readFile(saved)).toEqual(index === 0 ? photo : Buffer.concat([photo, Buffer.from([index])]))
    }
    await run.viewer.close()
  })

  it('uses the Windows file handoff and keeps a locked copy charged until it can be unlinked', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    let lockedPath: string | undefined
    const removeStageFile = vi.fn(async (file: string) => {
      if (file === lockedPath) throw Object.assign(new Error('viewer is still using the file'), { code: 'EPERM' })
      await unlink(file)
    })
    const run = await reopen(userDataPath, {
      platform: 'win32',
      stageLimits: { maxEntries: 1, maxBytes: 1000 },
      unlinkStageFile: removeStageFile,
    })
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    const copy = run.openPath.mock.calls[0]![0]
    lockedPath = copy
    expect(run.openExternal).not.toHaveBeenCalled()
    if (process.platform !== 'win32') expect((await stat(copy)).mode & 0o777).toBe(0o600)
    const replacement = Buffer.concat([photo, Buffer.from([1])])
    const replacementPath = await createElectronFileSystem({ userDataPath }).ingestMarkerAttachment({
      missionId, fileName: 'replacement.png', bytesBase64: replacement.toString('base64'),
    }, run.missionStore)
    await run.missionStore.upsertMarker({
      ...await run.missionStore.getMarker(markerId), attachment_path: replacementPath,
    })
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/close.*photo viewer/i)
    expect(run.openPath).toHaveBeenCalledOnce()
    expect(await readFile(copy)).toEqual(photo)
    expect(await readFile(source)).toEqual(photo)

    lockedPath = undefined
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(removeStageFile).toHaveBeenCalledWith(copy)
    await run.viewer.close()
    expect(await readFile(replacementPath)).toEqual(replacement)
  })

  it('cancels a pending handoff during close and observes a later launcher rejection', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    let rejectHandoff: (reason: Error) => void = () => undefined
    run.openExternal.mockImplementationOnce(() => new Promise((_, reject) => { rejectHandoff = reject }))
    const opened = run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    const rejected = expect(opened).rejects.toThrow(/SAR Tracker is closing/i)
    await vi.waitFor(() => expect(run.openExternal).toHaveBeenCalledOnce())
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    await run.viewer.close()
    await rejected
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    rejectHandoff(new Error('late desktop error'))
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('defers a stalled deletion without retaining the shutdown waiter', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    let releaseDeletion: () => void = () => undefined
    const deletion = new Promise<void>((resolve) => { releaseDeletion = resolve })
    const cleanupFailure = vi.fn()
    const run = await reopen(userDataPath, {
      cleanupDeadlineMs: 20,
      onCleanupFailure: cleanupFailure,
      unlinkStageFile: async (file: string) => { await deletion; await unlink(file) },
    })
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    try {
      await run.viewer.close()
      expect(cleanupFailure).toHaveBeenCalledOnce()
      expect(await readFile(copy)).toEqual(photo)
    } finally {
      releaseDeletion()
    }
    await vi.waitFor(async () => {
      await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('distinguishes a viewer timeout from a launch failure and observes late rejection', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath, { handoffDeadlineMs: 20 })
    let rejectHandoff: (reason: Error) => void = () => undefined
    run.openExternal.mockImplementationOnce(() => new Promise((_, reject) => { rejectHandoff = reject }))

    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/^The photo viewer did not respond/)
    rejectHandoff(new Error('late desktop error'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(await readFile(source)).toEqual(photo)
    await run.viewer.close()
  })

  it.skipIf(process.platform === 'win32')('does not follow a replaced stage directory during reuse or cleanup', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const cleanupFailure = vi.fn()
    const run = await reopen(userDataPath, { onCleanupFailure: cleanupFailure })
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    const stage = path.dirname(fileURLToPath(run.openExternal.mock.calls[0]![0]))
    await rm(stage, { recursive: true })
    await symlink(path.dirname(source), stage)

    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/could not prepare a viewing copy/i)
    expect(run.openExternal).toHaveBeenCalledOnce()
    await run.viewer.close()
    expect(cleanupFailure).toHaveBeenCalledOnce()
    expect(await readFile(source)).toEqual(photo)
  })
})

/** Runs the same custody proof that sealing runs over the real mission database. */
function proveSealable(userDataPath: string, missionId: string) {
  const databasePath = path.join(userDataPath, 'mission-store.sqlite')
  const db = new Database(databasePath, { readonly: true })
  try {
    return enumerateArchiveAttachments({ db, databasePath, missionId })
  } finally {
    db.close()
  }
}

describe('Mission Review attachment through Electron IPC [audit B3]', () => {
  it.each(['active', 'finished'])('keeps the original sealable after an editor saves over the copy of one %s mission', async (state) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    if (state === 'finished') await run.missionStore.finishMission(missionId)
    const events = await run.missionStore.listMissionEvents(missionId)

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    expect(run.validateIpcSender).toHaveBeenCalledOnce()
    const opened = fileURLToPath(run.openExternal.mock.calls[0]![0])
    await chmod(opened, 0o600)
    await writeFile(opened, 'rotated by an external editor')

    expect(await readFile(source)).toEqual(photo)
    expect(proveSealable(userDataPath, missionId)).toMatchObject([{ custodyClass: 'v2_digest' }])
    expect(await run.missionStore.listMissionEvents(missionId)).toEqual(events)

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    expect(await readFile(fileURLToPath(run.openExternal.mock.calls[1]![0]))).toEqual(photo)
    await run.viewer.close()
  })

  it.each([
    ['search-plan.pdf', '%PDF-1.7 synthetic', '.pdf'],
    // Starts with the BMP signature but must still open as text.
    ['BM-notes.txt', 'BM radio notes', '.txt'],
    ['notes', 'no file type', ''],
    ['odd. final version', 'unusable file type', ''],
  ])('opens and later clears a copy of the non-photo attachment %s', async (fileName, text, extension) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto(fileName, Buffer.from(text))
    const run = await reopen(userDataPath)

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })

    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    expect(copy).not.toBe(source)
    expect(path.basename(copy)).toBe(`attachment${extension}`)
    expect(await readFile(copy, 'utf8')).toBe(text)
    await run.viewer.close()
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source, 'utf8')).toBe(text)
  })

  it('keeps the file type when identical bytes were first opened as a photo', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto('evidence.dat')
    const run = await reopen(userDataPath)
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    const names = run.openExternal.mock.calls.map(([uri]) => path.basename(fileURLToPath(uri)))
    expect(names).toEqual(['attachment.png', 'attachment.dat'])
    await run.viewer.close()
  })

  it.each(['Review of another mission', 'the marker dialog'])('never shares a copy, or an editor file beside it, with one opened from %s', async (origin) => {
    const first = await saveMarkerPhoto()
    const { userDataPath, missionId, markerId, source } = first
    const run = await reopen(userDataPath)
    let reviewed = first
    if (origin === 'the marker dialog') {
      await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    } else {
      await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
      await run.missionStore.finishMission(missionId)
      reviewed = await saveMissionPhoto(userDataPath)
    }
    const earlier = fileURLToPath(run.openExternal.mock.calls[0]![0])
    // Some editors keep crop and rotation here and leave the photo unchanged.
    const companion = path.join(path.dirname(earlier), 'attachment.xmp')
    await writeFile(companion, 'crop and rotation')

    await run.bridge.openReviewedMarkerAttachment({
      missionId: reviewed.missionId, markerId: reviewed.markerId, attachmentPath: reviewed.source,
    })

    const copy = fileURLToPath(run.openExternal.mock.calls[1]![0])
    expect(await readdir(path.dirname(copy))).toEqual([path.basename(copy)])
    expect(await readFile(copy)).toEqual(photo)
    expect(await readFile(companion, 'utf8')).toBe('crop and rotation')
    expect(await readFile(source)).toEqual(photo)
    await run.viewer.close()
  })

  it('keeps folders holding operator files whole and says where they are, then clears its copies once those files are gone', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const viewRoot = path.join(realpathSync(userDataPath), '.marker-attachment-views')
    const kept: string[] = []
    const copies: string[] = []
    for (let launch = 0; launch < 3; launch += 1) {
      const cleanupFailure = vi.fn()
      const run = await reopen(userDataPath, { onCleanupFailure: cleanupFailure }, false)
      const opened = await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
      expect(opened.retainedFolder).toBe(launch === 0 ? null : viewRoot)
      const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
      expect(await readFile(copy)).toEqual(photo)
      copies.push(copy)
      // A converted export can take the same base name as the viewing copy.
      kept.push(path.join(path.dirname(copy), 'attachment.jpg'))
      await writeFile(kept[launch]!, 'saved by the operator')
      if (launch === 1) {
        await run.viewer.close()
        expect(cleanupFailure).toHaveBeenCalledOnce()
      }
    }
    const last = await reopen(userDataPath, {}, false)
    await expect(last.viewer.prepare()).rejects.toThrow(/left/i)
    for (const copy of copies) expect(await readFile(copy)).toEqual(photo)
    for (const file of kept) expect(await readFile(file, 'utf8')).toBe('saved by the operator')

    await Promise.all(kept.map((file) => rm(file)))
    expect((await last.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })).retainedFolder)
      .toBeNull()
    await last.viewer.close()
    await expect(stat(viewRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    ['closing and restarting', 'original.png'],
    ['eviction', 'original.png'],
    ['closing and restarting', 'notes.txt'],
  ])('keeps an export saved under the copy\'s own name beside another file, through %s with %s', async (trigger, other) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    const options = { stageLimits: { maxEntries: 1, maxBytes: 1000 } }
    const run = await reopen(userDataPath, options)
    await run.bridge.openReviewedMarkerAttachment(input)
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    const viewRoot = path.dirname(path.dirname(copy))
    const beside = path.join(path.dirname(copy), other)
    await rename(copy, beside)
    await writeFile(copy, 'edited export by the operator')

    if (trigger === 'eviction') {
      await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId })).rejects.toThrow(viewRoot)
    }
    await run.viewer.close()
    const restarted = await reopen(userDataPath, {}, false)
    await expect(restarted.viewer.prepare()).rejects.toThrow(/left/i)
    expect(await readFile(copy, 'utf8')).toBe('edited export by the operator')
    expect(await readFile(beside)).toEqual(photo)

    // Still protected once it is the only file left, and evidence can be viewed.
    await rm(beside)
    expect((await restarted.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBe(viewRoot)
    expect(await readFile(copy, 'utf8')).toBe('edited export by the operator')
    await restarted.viewer.close()
    expect(await readFile(copy, 'utf8')).toBe('edited export by the operator')
  })

  it.each(['closing', 'eviction'])('never deletes an export that replaces the copy during cleanup by %s while another file is beside it', async (trigger) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    const options = {
      stageLimits: { maxEntries: 1, maxBytes: 1000 },
      // An editor saves over the copy at the last moment before it is deleted.
      unlinkStageFile: async (file: string) => {
        await rm(file)
        await writeFile(file, 'edited export by the operator')
        await unlink(file)
      },
    }
    const run = await reopen(userDataPath, options)
    await run.bridge.openReviewedMarkerAttachment(input)
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    const beside = path.join(path.dirname(copy), 'notes.txt')
    await writeFile(beside, 'saved by the operator')

    if (trigger === 'eviction') {
      await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
        .rejects.toThrow(path.dirname(path.dirname(copy)))
    }
    await run.viewer.close()
    const restarted = await reopen(userDataPath, options, false)
    await expect(restarted.viewer.prepare()).rejects.toThrow(/left/i)
    // Cleanup never reached the deletion, so nothing could be replaced under it.
    expect(await readFile(copy)).toEqual(photo)
    expect(await readFile(beside, 'utf8')).toBe('saved by the operator')
    await restarted.viewer.close()
  })

  it.each([
    [0, 'retry'], [0, 'restart'],
    [25 * 1024 * 1024 + 1, 'retry'], [25 * 1024 * 1024 + 1, 'restart'],
  ] as const)('counts a retained export of %i bytes on %s without deleting it [DON-460]', async (size, when) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId }
    const reviewed = { ...input, attachmentPath: source }
    // The old charge would wrongly block an empty export or allow an oversized one.
    const options = { stageLimits: { maxEntries: 2, maxBytes: size === 0 ? photo.length : 2 * photo.length } }
    const first = await reopen(userDataPath)
    await first.bridge.openSavedMarkerAttachment(input)
    const copy = fileURLToPath(first.openExternal.mock.calls[0]![0])
    const root = path.dirname(path.dirname(copy))
    const beside = `${copy}.xmp`
    await writeFile(beside, 'editor settings')
    await first.viewer.close()
    expect(await readFile(beside, 'utf8')).toBe('editor settings')

    const run = await reopen(userDataPath, options, false)
    if (when === 'retry') await expect(run.viewer.prepare()).rejects.toThrow(/files left by another app/i)
    await rm(beside)
    await chmod(copy, 0o600)
    await truncate(copy, size)
    if (when === 'restart') await expect(run.viewer.prepare()).rejects.toThrow(/files left by another app/i)

    if (size === 0) {
      expect((await run.bridge.openReviewedMarkerAttachment(reviewed)).retainedFolder).toBe(root)
      expect(await readFile(fileURLToPath(run.openExternal.mock.calls[0]![0]))).toEqual(photo)
    } else {
      await expect(run.bridge.openReviewedMarkerAttachment(reviewed)).rejects.toThrow(root)
      expect(run.openExternal).not.toHaveBeenCalled()
    }
    expect((await stat(copy)).size).toBe(size)
    // Once the operator moves the export away the normal open must work again.
    const exported = path.join(userDataPath, 'export.png')
    await rename(copy, exported)
    expect((await run.bridge.openReviewedMarkerAttachment(reviewed)).retainedFolder).toBeNull()
    expect(await readFile(fileURLToPath(run.openExternal.mock.calls.at(-1)![0]))).toEqual(photo)
    await run.viewer.close()
    expect((await stat(exported)).size).toBe(size)
    expect(await readFile(source)).toEqual(photo)
  })

  it.each(['same session', 'after restart'])('stops at the storage limit when editors leave files beside edited copies, %s', async (when) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    const options = { stageLimits: { maxEntries: 2, maxBytes: 1000 } }
    let run = await reopen(userDataPath, options)
    const copies: string[] = []
    for (let copy = 0; copy < 2; copy += 1) {
      await run.bridge.openReviewedMarkerAttachment(input)
      copies.push(fileURLToPath(run.openExternal.mock.calls.at(-1)![0]))
      await chmod(copies[copy]!, 0o600)
      await writeFile(copies[copy]!, 'edited')
      await writeFile(`${copies[copy]!}.xmp`, 'crop and rotation')
      if (when === 'after restart') {
        await run.viewer.close()
        run = await reopen(userDataPath, options, false)
      }
    }
    const viewRoot = path.dirname(path.dirname(copies[0]!))
    await expect(run.bridge.openReviewedMarkerAttachment(input)).rejects.toThrow(viewRoot)
    for (const copy of copies) expect(await readFile(copy, 'utf8')).toBe('edited')

    // Clearing one folder, as the message asks, makes room again.
    await rm(path.dirname(copies[0]!), { recursive: true })
    expect((await run.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBe(viewRoot)
    await run.viewer.close()
  })

  it.each(['same session', 'after restart'])('never deletes an operator file that takes the name of a copy that is gone, %s', async (when) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    let run = await reopen(userDataPath)
    await run.bridge.openReviewedMarkerAttachment(input)
    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    const viewRoot = path.dirname(path.dirname(copy))
    const exported = path.join(path.dirname(copy), 'attachment.jpg')
    await writeFile(exported, 'saved by the operator')
    await rm(copy)
    /** Makes SAR Tracker retry its leftovers, in this run or after a restart. */
    const cleanUp = async () => {
      if (when === 'after restart') {
        await run.viewer.close()
        run = await reopen(userDataPath, {}, false)
      }
      return run.bridge.openReviewedMarkerAttachment(input)
    }
    expect((await cleanUp()).retainedFolder).toBe(viewRoot)

    await writeFile(copy, 'converted back by the operator')
    for (let pass = 0; pass < 2; pass += 1) {
      expect((await cleanUp()).retainedFolder).toBe(viewRoot)
      expect(await readFile(copy, 'utf8')).toBe('converted back by the operator')
      expect(await readFile(exported, 'utf8')).toBe('saved by the operator')
    }
    // Still protected once it is the only file left.
    await rm(exported)
    expect((await cleanUp()).retainedFolder).toBe(viewRoot)
    expect(await readFile(copy, 'utf8')).toBe('converted back by the operator')

    await rm(copy)
    expect((await cleanUp()).retainedFolder).toBeNull()
    await run.viewer.close()
    await expect(stat(viewRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32').each([
    ['after the operator moved their export out', true],
    ['with nothing else in it', false],
  ])('keeps a file saved under the old copy name when removing the folder failed, %s', async (_name, hasExport) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const first = await reopen(userDataPath)
    await first.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    const copy = fileURLToPath(first.openExternal.mock.calls[0]![0])
    const viewRoot = path.dirname(path.dirname(copy))
    const exported = path.join(path.dirname(copy), 'attachment.jpg')
    if (hasExport) {
      await writeFile(exported, 'saved by the operator')
      await first.viewer.close()
      await rm(exported)
    }

    // Files inside the folder can be deleted, but not the folder itself.
    await chmod(viewRoot, 0o500)
    try {
      const locked = await reopen(userDataPath, {}, false)
      await expect(locked.viewer.prepare()).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(viewRoot, 0o700)
    }
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(copy, 'new export by the operator')
    const restarted = await reopen(userDataPath, {}, false)
    await expect(restarted.viewer.prepare()).rejects.toThrow(/left/i)
    expect(await readFile(copy, 'utf8')).toBe('new export by the operator')

    await rm(copy)
    await restarted.viewer.prepare()
    await expect(stat(viewRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('still clears a locked copy once the operator file beside it is gone and the lock is released', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    let locked = true
    const options = {
      platform: 'win32',
      unlinkStageFile: async (file: string) => {
        if (locked) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
        await unlink(file)
      },
    }
    const first = await reopen(userDataPath, options)
    await first.bridge.openReviewedMarkerAttachment(input)
    const copy = first.openPath.mock.calls[0]![0]
    const exported = path.join(path.dirname(copy), 'attachment.jpg')
    await writeFile(exported, 'saved by the operator')
    await first.viewer.close()
    expect(await readFile(copy)).toEqual(photo)
    expect(await readFile(exported, 'utf8')).toBe('saved by the operator')

    await rm(exported)
    const second = await reopen(userDataPath, options, false)
    expect((await second.bridge.openReviewedMarkerAttachment(input)).retainedFolder).not.toBeNull()
    expect(await readFile(copy)).toEqual(photo)
    locked = false
    expect((await second.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBeNull()
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    await second.viewer.close()
  })

  it('never deletes a file from a previous release\'s folder, even once it is the only one left', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const viewRoot = path.join(realpathSync(userDataPath), '.marker-attachment-views')
    // The older directory name does not say which file was the copy, so any
    // photo in it could be the operator's own export.
    const exported = path.join(viewRoot, 'photo-aaaaaa', 'attachment.jpg')
    const notes = path.join(viewRoot, 'photo-aaaaaa', 'notes.txt')
    const lone = path.join(viewRoot, 'photo-bbbbbb', 'attachment.png')
    for (const file of [exported, notes, lone]) {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, 'saved by the operator')
    }
    await mkdir(path.join(viewRoot, 'photo-cccccc'), { mode: 0o700 })
    await chmod(viewRoot, 0o700)
    const input = { missionId, markerId, attachmentPath: source }
    // One place in the cache: the older folders must not use it up either.
    const options = { stageLimits: { maxEntries: 1, maxBytes: 1000 } }

    const first = await reopen(userDataPath, options, false)
    await expect(first.viewer.prepare()).rejects.toThrow(/left/i)
    expect((await readdir(viewRoot)).sort()).toEqual(['photo-aaaaaa', 'photo-bbbbbb'])
    await rm(notes)
    expect((await first.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBe(viewRoot)
    for (const file of [exported, lone]) expect(await readFile(file, 'utf8')).toBe('saved by the operator')
    await first.viewer.close()

    const second = await reopen(userDataPath, options, false)
    await expect(second.viewer.prepare()).rejects.toThrow(/left/i)
    expect((await second.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBe(viewRoot)
    for (const file of [exported, lone]) expect(await readFile(file, 'utf8')).toBe('saved by the operator')

    await Promise.all([exported, lone].map((file) => rm(file)))
    expect((await second.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBeNull()
    await second.viewer.close()
    await expect(stat(viewRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')('refuses to add a copy while the viewing folder cannot be listed', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const input = { missionId, markerId, attachmentPath: source }
    const viewRoot = path.join(realpathSync(userDataPath), '.marker-attachment-views')
    const interrupted = await reopen(userDataPath)
    await interrupted.bridge.openReviewedMarkerAttachment(input)
    const [existing] = await readdir(viewRoot)

    // Files can still be created and opened by path, but not counted.
    await chmod(viewRoot, 0o300)
    try {
      const run = await reopen(userDataPath, { stageLimits: { maxEntries: 1, maxBytes: 1000 } }, false)
      await expect(run.viewer.prepare()).rejects.toThrow()
      for (const open of [
        () => run.bridge.openReviewedMarkerAttachment(input),
        () => run.bridge.openSavedMarkerAttachment({ missionId, markerId }),
      ]) {
        await expect(open()).rejects.toThrow(`could not check its folder of viewing copies, so it did not open the attachment. Check that ${viewRoot} `)
      }
      expect(run.openExternal).not.toHaveBeenCalled()
      await chmod(viewRoot, 0o700)
      expect(await readdir(viewRoot)).toEqual([existing])

      expect((await run.bridge.openReviewedMarkerAttachment(input)).retainedFolder).toBeNull()
      expect(await readdir(viewRoot)).not.toContain(existing)
      await run.viewer.close()
    } finally {
      await chmod(viewRoot, 0o700).catch(() => undefined)
    }
  })

  it.skipIf(process.platform === 'win32').each([
    ['cannot be listed', 0o300],
    ['cannot be entered', 0o600],
    ['is no longer private', 0o755],
  ])('counts the stored size of a leftover copy whose folder %s', async (_name, mode) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const viewRoot = path.join(realpathSync(userDataPath), '.marker-attachment-views')
    const leftover = path.join(viewRoot, leftoverFolder('aaaaaa'))
    await mkdir(leftover, { recursive: true, mode: 0o700 })
    await writeFile(path.join(leftover, 'attachment.png'), photo)
    await chmod(viewRoot, 0o700)
    await chmod(leftover, mode)
    try {
      const run = await reopen(userDataPath, { stageLimits: { maxEntries: 8, maxBytes: photo.length * 2 - 1 } }, false)
      const input = { missionId, markerId, attachmentPath: source }
      await expect(run.bridge.openReviewedMarkerAttachment(input)).rejects.toThrow(`Files left from earlier viewing are in ${viewRoot}.`)
      expect(run.openExternal).not.toHaveBeenCalled()
      await chmod(leftover, 0o700)
      await run.bridge.openReviewedMarkerAttachment(input)
      expect(run.openExternal).toHaveBeenCalledOnce()
      await run.viewer.close()
    } finally {
      await chmod(leftover, 0o700).catch(() => undefined)
    }
  })

  it('waits for the startup sweep to count every locked copy before opening another', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const viewRoot = path.join(realpathSync(userDataPath), '.marker-attachment-views')
    for (const directory of [leftoverFolder('aaaaaa'), leftoverFolder('bbbbbb')]) {
      await mkdir(path.join(viewRoot, directory), { recursive: true, mode: 0o700 })
      await writeFile(path.join(viewRoot, directory, 'attachment.png'), photo)
    }
    await chmod(viewRoot, 0o700)
    let release: () => void = () => undefined
    const paused = new Promise<void>((resolve) => { release = resolve })
    const removeStageFile = vi.fn(async () => {
      if (removeStageFile.mock.calls.length === 2) await paused
      throw Object.assign(new Error('in use'), { code: 'EBUSY' })
    })
    const run = await reopen(userDataPath, {
      platform: 'win32', stageLimits: { maxEntries: 2, maxBytes: 1000 }, unlinkStageFile: removeStageFile,
    }, false)
    const prepared = expect(run.viewer.prepare()).rejects.toThrow()
    await vi.waitFor(() => expect(removeStageFile).toHaveBeenCalledTimes(2))
    const opened = expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }))
      .rejects.toThrow(/close any attachments/i)
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    await prepared
    await opened
    expect(run.openPath).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it('reopens a changed copy in the same session when an editor left its own file beside it', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    const input = { missionId, markerId, attachmentPath: source }
    await run.bridge.openReviewedMarkerAttachment(input)
    const first = fileURLToPath(run.openExternal.mock.calls[0]![0])
    await chmod(first, 0o600)
    await writeFile(first, 'edited')
    const sidecar = path.join(path.dirname(first), '.~lock.attachment.png#')
    await writeFile(sidecar, 'editor lock')

    const { retainedFolder } = await run.bridge.openReviewedMarkerAttachment(input)

    expect(await readFile(fileURLToPath(run.openExternal.mock.calls[1]![0]))).toEqual(photo)
    expect(retainedFolder).toBe(path.dirname(path.dirname(first)))
    // With another file beside it, the changed file could be the operator's own.
    expect(await readFile(first, 'utf8')).toBe('edited')
    expect(await readFile(sidecar, 'utf8')).toBe('editor lock')
    await run.viewer.close()
  })

  it.each(['same session', 'after restart'])('keeps locked changed copies charged to the storage limit, %s', async (when) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const locked = new Set<string>()
    const options = {
      platform: 'win32',
      stageLimits: { maxEntries: 2, maxBytes: 1000 },
      unlinkStageFile: async (file: string) => {
        if (locked.has(file)) throw Object.assign(new Error('in use'), { code: 'EBUSY' })
        await unlink(file)
      },
    }
    const input = { missionId, markerId, attachmentPath: source }
    let run = await reopen(userDataPath, options)
    /** Opens the evidence, then has an editor change and hold that copy. */
    const openAndLock = async () => {
      await run.bridge.openReviewedMarkerAttachment(input)
      const copy = run.openPath.mock.calls.at(-1)![0]
      expect(await readFile(copy)).toEqual(photo)
      await writeFile(copy, 'edited')
      locked.add(copy)
    }
    for (let copy = 0; copy < 2; copy += 1) {
      await openAndLock()
      if (when === 'after restart') run = await reopen(userDataPath, options, false)
    }
    await expect(run.bridge.openReviewedMarkerAttachment(input)).rejects.toThrow(/close any attachments/i)

    const [released] = locked
    locked.delete(released!)
    expect((await run.bridge.openReviewedMarkerAttachment(input)).retainedFolder).not.toBeNull()
    await expect(stat(released!)).rejects.toMatchObject({ code: 'ENOENT' })
    locked.clear()
    await run.viewer.close()
  })

  it('refuses an attachment replaced after Review loaded', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    const replacement = await createElectronFileSystem({ userDataPath }).ingestMarkerAttachment({
      missionId, fileName: 'replacement.png', bytesBase64: photo.toString('base64'),
    }, run.missionStore)
    const marker = await run.missionStore.getMarker(markerId)
    await run.missionStore.upsertMarker({ ...marker, attachment_path: replacement })

    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }))
      .rejects.toThrow(/changed since Review loaded.*Refresh Review/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: replacement })
    expect(run.openExternal).toHaveBeenCalledOnce()
    await run.viewer.close()
  })

  it.each([
    ['the same size', Buffer.from(photo).fill(0, photo.length - 4)],
    ['another size', Buffer.concat([photo, Buffer.from([1])])],
  ])('refuses evidence overwritten in place with %s and warns that it was altered', async (_name, altered) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await writeFile(source, altered)
    const input = { missionId, markerId, attachmentPath: source }

    await expect(run.bridge.openReviewedMarkerAttachment(input))
      .rejects.toThrow(/no longer matches.*recorded.*do not rely on it/i)
    // The Review notice recognises this refusal by its words, so both must agree [DON-481].
    const refusal: unknown = await run.bridge.openReviewedMarkerAttachment(input).catch((error: unknown) => error)
    expect(fileFailureAdvice((refusal as Error).message)).toMatch(/do not rely on.*leave it where it is/iu)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/no longer matches.*recorded.*do not rely on it/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    expect(await readFile(source)).toEqual(altered)
    expect(() => proveSealable(userDataPath, missionId)).toThrow(/custody digest/i)

    await writeFile(source, photo)
    await run.bridge.openReviewedMarkerAttachment(input)
    expect(run.openExternal).toHaveBeenCalledOnce()
    await run.viewer.close()
  })

  it.each(['marker', 'Review'])('stops %s if the saved identity changes during staging', async (entry) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    const read = run.missionStore.getLiveReviewMarker
    vi.spyOn(run.missionStore, 'getLiveReviewMarker').mockImplementationOnce(async (input) => {
      const saved = await read(input)
      const db = new Database(path.join(userDataPath, 'mission-store.sqlite'), {})
      try {
        db.prepare(`UPDATE mission_events SET details_json = json_set(details_json, '$.sha256', ?)
          WHERE event_type = 'marker_attachment_ingested'`).run('0'.repeat(64))
      } finally {
        db.close()
      }
      return saved
    })
    const opened = entry === 'marker'
      ? run.bridge.openSavedMarkerAttachment({ missionId, markerId })
      : run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    await expect(opened).rejects.toThrow(/changed/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
    expect(await readFile(source)).toEqual(photo)
  })

  it.each([0, 25 * 1024 * 1024 + 1])('warns both viewers about possible damage at %i bytes', async (size) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    await truncate(source, size)
    const run = await reopen(userDataPath)
    const refusal: unknown = await run.bridge
      .openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }).catch((error: unknown) => error)
    expect((refusal as Error).message).toMatch(/altered or damaged/i)
    // The Review notice must not tell the operator to retry this file [DON-481].
    expect(fileFailureAdvice((refusal as Error).message)).toMatch(/do not rely on.*leave it where it is/iu)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/altered or damaged/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
    expect((await stat(source)).size).toBe(size)
  })

  it.each([
    ['opens a historical path-only record', `json_object('attachment_path', json_extract(details_json, '$.attachment_path'))`, null],
    // No version ever saved such a record: before version 2 custody only the path was recorded [DON-470].
    ['refuses a custody record that has lost its version', `json_remove(details_json, '$.custody_version')`, /could not confirm/i],
    ['refuses a custody record that has lost its version and digest', `json_remove(details_json, '$.custody_version', '$.sha256')`, /could not confirm/i],
    ['refuses evidence whose recorded digest is damaged', `json_set(details_json, '$.sha256', 'damaged')`, /could not confirm/i],
  ])('%s', async (_name, details, message) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const db = new Database(path.join(userDataPath, 'mission-store.sqlite'), {})
    try {
      db.prepare(`UPDATE mission_events SET details_json = ${details} WHERE event_type = 'marker_attachment_ingested'`).run()
    } finally {
      db.close()
    }
    const run = await reopen(userDataPath)
    const opened = run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source })
    if (message === null) await opened
    else {
      const refusal: unknown = await opened.then(() => null, (error: unknown) => error)
      expect((refusal as Error).message).toMatch(message)
      expect(fileFailureAdvice((refusal as Error).message)).toMatch(/do not rely on.*leave it where it is/iu)
    }
    const markerOpen = run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    if (message === null) await markerOpen
    else await expect(markerOpen).rejects.toThrow(message)
    expect(run.openExternal).toHaveBeenCalledTimes(message === null ? 2 : 0)
    await run.viewer.close()
    expect(await readFile(source)).toEqual(photo)
    if (message === null) expect(proveSealable(userDataPath, missionId)).toMatchObject([{ custodyClass: 'legacy_path_only' }])
    else expect(() => proveSealable(userDataPath, missionId)).toThrow(/custody record/iu)
  })

  it('refuses a marker deleted after Review loaded', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await run.missionStore.deleteMarker(markerId)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }))
      .rejects.toThrow(/no longer saved in this mission/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it.each([
    ['correction recovery', `INSERT INTO metadata (key, value)
      VALUES ('archive_correction_attachment_recovery_failure', 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED')`,
    /Leave the mission files untouched/],
    ['a cleanup journal', `INSERT INTO mission_cleanup_journal
      (mission_id, archive_id, state, started_at, updated_at, progress_json)
      VALUES (@missionId, 'archive', 'in_progress', '2026-08-29T10:00:00.000Z', '2026-08-29T10:00:00.000Z', '{}')`,
    /Archive Cleanup/],
  ])('fails closed for a finished mission blocked by %s', async (_name, statement, message) => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await run.missionStore.finishMission(missionId)
    const db = new Database(path.join(userDataPath, 'mission-store.sqlite'), {})
    try {
      db.pragma('foreign_keys = OFF')
      const insert = db.prepare(statement)
      if (statement.includes('@missionId')) insert.run({ missionId })
      else insert.run()
    } finally {
      db.close()
    }
    await expect(run.missionStore.listMarkers(missionId)).rejects.toThrow(message)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }))
      .rejects.toThrow(message)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })

  it('refuses a marker from another mission, a renderer path and a missing file', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId: 'other', markerId, attachmentPath: source }))
      .rejects.toThrow(/no longer saved in this mission/i)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, path: source } as unknown as ReviewOpenInput))
      .rejects.toThrow(/request is invalid/i)
    await rm(source)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, attachmentPath: source }))
      .rejects.toThrow(/saved attachment file is missing/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })
})
