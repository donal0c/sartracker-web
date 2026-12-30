import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildMarkerSaveInput, createMarkerDraftAtCoordinate } from '../../src/features/markers/marker-draft'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (options: { userDataPath: string }) => MissionStore & { close: () => void }
}
const { createElectronFileSystem } = require('../../electron/file-system.cjs') as {
  createElectronFileSystem: (options: { userDataPath: string }) => {
    ingestMarkerAttachment: (input: unknown, store: MissionStore) => Promise<string>
  }
}
type OpenInput = { missionId: string; markerId: string }
type Bridge = {
  openSavedMarkerAttachment: (input: OpenInput) => Promise<void>
  openReviewedMarkerAttachment: (input: OpenInput) => Promise<void>
}
const { enumerateArchiveAttachments } = require('../../electron/archive-attachments.cjs') as {
  enumerateArchiveAttachments: (input: unknown) => readonly { sha256: string; custodyClass: string }[]
}
const Database = require('better-sqlite3') as new (file: string, options: unknown) => { close: () => void }
type Handler = (event: unknown, input: unknown) => Promise<void>
type Viewer = { prepare: () => Promise<void>; close: () => Promise<void> }

const photo = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)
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
          await handler({}, structuredClone(input))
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
    const readMarker = vi.spyOn(run.missionStore, 'getMarker')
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
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await writeFile(source, 'Synthetic document with a photo suffix')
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
    await writeFile(source, replacement)
    await expect(run.bridge.openSavedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/close.*photo viewer/i)
    expect(run.openPath).toHaveBeenCalledOnce()
    expect(await readFile(copy)).toEqual(photo)
    expect(await readFile(source)).toEqual(replacement)

    lockedPath = undefined
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(removeStageFile).toHaveBeenCalledWith(copy)
    await run.viewer.close()
    expect(await readFile(source)).toEqual(replacement)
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

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId })
    expect(run.validateIpcSender).toHaveBeenCalledOnce()
    const opened = fileURLToPath(run.openExternal.mock.calls[0]![0])
    await chmod(opened, 0o600)
    await writeFile(opened, 'rotated by an external editor')

    expect(await readFile(source)).toEqual(photo)
    expect(proveSealable(userDataPath, missionId)).toMatchObject([{ custodyClass: 'v2_digest' }])
    expect(await run.missionStore.listMissionEvents(missionId)).toEqual(events)

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId })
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

    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId })

    const copy = fileURLToPath(run.openExternal.mock.calls[0]![0])
    expect(copy).not.toBe(source)
    expect(path.basename(copy)).toBe(`attachment${extension}`)
    expect(await readFile(copy, 'utf8')).toBe(text)
    await run.viewer.close()
    await expect(stat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(source, 'utf8')).toBe(text)
  })

  it('keeps the file type when identical bytes were first opened as a photo', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto('evidence.dat')
    const run = await reopen(userDataPath)
    await run.bridge.openSavedMarkerAttachment({ missionId, markerId })
    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId })
    const names = run.openExternal.mock.calls.map(([uri]) => path.basename(fileURLToPath(uri)))
    expect(names).toEqual(['attachment.png', 'attachment.dat'])
    await run.viewer.close()
  })

  it('still opens evidence when an editor left its own file beside an earlier copy', async () => {
    const { userDataPath, missionId, markerId } = await saveMarkerPhoto()
    const interrupted = await reopen(userDataPath)
    await interrupted.bridge.openReviewedMarkerAttachment({ missionId, markerId })
    const editorFile = path.join(
      path.dirname(fileURLToPath(interrupted.openExternal.mock.calls[0]![0])), 'attachment-rotated.png',
    )
    await writeFile(editorFile, 'saved by the operator')

    const cleanupFailure = vi.fn()
    const run = await reopen(userDataPath, { onCleanupFailure: cleanupFailure }, false)
    await run.bridge.openReviewedMarkerAttachment({ missionId, markerId })
    expect(await readFile(fileURLToPath(run.openExternal.mock.calls[0]![0]))).toEqual(photo)
    expect(await readFile(editorFile, 'utf8')).toBe('saved by the operator')
    await run.viewer.close()
    expect(cleanupFailure).toHaveBeenCalledOnce()
  })

  it('refuses a marker from another mission, a renderer path and a missing file', async () => {
    const { userDataPath, missionId, markerId, source } = await saveMarkerPhoto()
    const run = await reopen(userDataPath)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId: 'other', markerId }))
      .rejects.toThrow(/no longer saved in this mission/i)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId, path: source } as OpenInput))
      .rejects.toThrow(/request is invalid/i)
    await rm(source)
    await expect(run.bridge.openReviewedMarkerAttachment({ missionId, markerId }))
      .rejects.toThrow(/saved attachment file is missing/i)
    expect(run.openExternal).not.toHaveBeenCalled()
    await run.viewer.close()
  })
})
