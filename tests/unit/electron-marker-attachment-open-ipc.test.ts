import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
type Bridge = { openSavedMarkerAttachment: (input: OpenInput) => Promise<void> }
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
async function saveMarkerPhoto() {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-marker-view-'))
  profiles.push(userDataPath)
  const store = createElectronMissionStore({ userDataPath })
  const mission = await store.createMission({ name: 'Synthetic photo mission' })
  const fileSystem = createElectronFileSystem({ userDataPath })
  const source = await fileSystem.ingestMarkerAttachment({
    missionId: mission.id,
    fileName: 'evidence.png',
    bytesBase64: photo.toString('base64'),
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
async function reopen(userDataPath: string) {
  const { createMarkerAttachmentViewer, registerMarkerAttachmentOpenHandler } =
    require('../../electron/marker-attachment-viewer.cjs') as {
      createMarkerAttachmentViewer: (options: unknown) => Viewer
      registerMarkerAttachmentOpenHandler: (options: unknown) => void
    }
  const missionStore = createElectronMissionStore({ userDataPath })
  stores.push(() => missionStore.close())
  const handlers = new Map<string, Handler>()
  const openExternal = vi.fn<(uri: string) => Promise<void>>().mockResolvedValue(undefined)
  const openPath = vi.fn(async () => '')
  const validateIpcSender = vi.fn()
  const viewer = createMarkerAttachmentViewer({
    userDataPath, missionStore, platform: 'linux', shell: { openExternal, openPath },
  })
  await viewer.prepare()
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
})
