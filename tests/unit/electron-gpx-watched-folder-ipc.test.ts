import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { areaGroups } from '../../src/features/gpx/gpx-area-groups'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { startGpxRuntime, type GpxRuntimeState } from '../../src/features/gpx/start-gpx-runtime'
import { createElectronGpxWatchedFolderStore } from '../../src/infrastructure/gpx-watched-folders/electron-gpx-watched-folder-store'

const require = createRequire(import.meta.url)
const { registerGpxEvidenceImportHandler } = require('../../electron/gpx-evidence-import-ipc.cjs') as {
  registerGpxEvidenceImportHandler: (options: unknown) => void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (options: { userDataPath: string; gpxMoveAfterLink?: () => Promise<void> }) => MissionStore & {
    prepareClose: () => Promise<void>
    close: () => void
  }
}

type Handler = (event: unknown, ...args: unknown[]) => unknown
type Listing = { readonly paths: readonly string[]; readonly omittedCount: number }
type FileSystem = {
  readonly chooseGpxDirectoryPath: () => Promise<string | null>
  readonly listWatchedGpxDirectoryPaths: (directoryPath: string) => Promise<Listing>
  readonly assertWatchableGpxDirectory: (directoryPath: string) => void
  readonly restoreWatchedGpxDirectory: (directoryPath: string) => void
}

const { createElectronFileSystem } = require('../../electron/file-system.cjs') as {
  readonly createElectronFileSystem: (options: unknown) => FileSystem
}
const { createGpxWatchedFolderStore } = require('../../electron/gpx-watched-folder-store.cjs') as {
  readonly createGpxWatchedFolderStore: (options: { readonly userDataPath: string }) => unknown
}
const { registerGpxWatchedFolderHandlers } = require('../../electron/gpx-watched-folder-ipc.cjs') as {
  readonly registerGpxWatchedFolderHandlers: (options: unknown) => void
}

type Bridge = {
  moveGpxFile: (request: unknown) => Promise<{ token: string; target: string }>
  readGpxSources: (mission: string, complete?: boolean, version?: string, scope?: string, confirm?: string) => Promise<import('../../src/features/gpx/gpx-source-state').GpxSourceState & { version: string }>
  missionStore: {
    importGpxEvidencePaths: (input: unknown) => Promise<{ imports: unknown[]; failures: { reason: string }[] }>
  }
  readonly previewGpxAreaTree: (missionId: string, root: string) => Promise<{ folders: number; files: number; warning?: string; examples: string[] }>
  readonly scanGpxAreaTree: (missionId: string, root: string) => Promise<{ paths: string[]; warning?: string }>
  readonly listGpxAreaFolders: (missionId: string, root: string) => Promise<{ names: string[]; incomplete: boolean }>
  readonly createGpxAreaFolder: (missionId: string, root: string, name: string) => Promise<string>
  readonly checkGpxAreaFolder: (missionId: string, root: string, name: string) => Promise<string>
  readonly chooseGpxDirectoryPath: () => Promise<string | null>
  readonly loadWatchedGpxFolders: (missionId: string) => Promise<{ readonly paths: readonly string[]; readonly warning?: string }>
  readonly saveWatchedGpxFolders: (input: unknown) => Promise<{ readonly paths: readonly string[]; readonly warning?: string }>
}

const directories: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

/**
 * Starts one "app run": a fresh main-process file system, store and handlers on
 * the same profile, reached through the real sandboxed preload.
 */
function startAppRun(userDataPath: string, chosenDirectory: string | null, logged: unknown[] = [], missionStore?: unknown) {
  const handlers = new Map<string, Handler>()
  const fileSystem = createElectronFileSystem({
    userDataPath,
    dialog: { showOpenDialog: async () => ({ canceled: chosenDirectory === null, filePaths: chosenDirectory === null ? [] : [chosenDirectory] }) },
    shell: {},
    getBrowserWindow: () => null,
  })
  handlers.set('sartracker:choose-gpx-directory-path', () => fileSystem.chooseGpxDirectoryPath())
  if (missionStore) registerGpxEvidenceImportHandler({
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
    channel: 'sartracker:mission-store:import-gpx-evidence-paths',
    validateIpcSender: () => undefined, fileSystem, missionStore,
  })
  registerGpxWatchedFolderHandlers({
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
    validateIpcSender: () => undefined,
    watchedFolderStore: createGpxWatchedFolderStore({ userDataPath }), missionStore, userDataPath,
    fileSystem,
    logEvent: async (entry: unknown) => { logged.push(entry) },
  })
  let bridge: Bridge | undefined
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    process: { platform: 'linux' },
    TextEncoder,
    require: (specifier: string) => {
      if (specifier !== 'electron') throw new Error(`Sandboxed preload cannot require ${specifier}.`)
      return {
        contextBridge: { exposeInMainWorld: (_name: string, exposed: Bridge) => { bridge = exposed } },
        ipcRenderer: {
          invoke: async (channel: string, ...args: unknown[]) => {
            const handler = handlers.get(channel)
            if (handler === undefined) throw new Error(`No handler for ${channel}`)
            // Electron structured-clones IPC arguments.
            return await handler({}, ...args.map((arg) => structuredClone(arg)))
          },
          on: () => undefined,
          removeListener: () => undefined,
          send: () => undefined,
        },
      }
    },
    window: { addEventListener: () => undefined },
  })
  if (bridge === undefined) throw new Error('Preload did not expose a bridge.')
  return { bridge, fileSystem }
}

describe('watched GPX folders through IPC across a restart [DON-337]', () => {
  it('moves only a confirmed alias and refuses stale previews and occupied destinations [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id: missionId } = await db.createMission({ name: 'Alias move' })
      const { bridge, fileSystem } = startAppRun(profile, root, [], db)
      const original = path.join(root, 'first.gpx')
      const source = path.join(root, 'SA1-Fána.gpx')
      const target = path.join(root, 'SA1', path.basename(source))
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await mkdir(path.dirname(target))
      await writeFile(original, bytes)
      await writeFile(source, bytes)
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      await bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [original, source] })
      const [id] = Object.keys((await bridge.readGpxSources(missionId)).gpxSources!)
      const input = { missionId, root, source, folder: 'SA1', id, revision: 1 }
      const preview = () => bridge.moveGpxFile({ ...input, action: 'preview' })
      const confirm = (token: string) => bridge.moveGpxFile({ missionId, action: 'confirm', token })
      const refresh = () => bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))
      const changes = (db as unknown as { gpxMoves: { generation(): number } }).gpxMoves
      const before = changes.generation()
      await expect(preview()).rejects.toThrow(/rescan/i)
      expect(changes.generation()).toBe(before)
      await rename(original, original + '.away')
      expect((await refresh()).gpxSources![id!]!.pendingPaths).toEqual([original])
      await expect(preview()).rejects.toThrow(/rescan/i)
      await rename(original + '.away', original)
      await refresh()
      await rename(source, source + '.away')
      expect((await refresh()).gpxSources![id!]!.missingPaths).toEqual([source])
      await rename(source + '.away', source)
      await expect(preview()).rejects.toThrow(/rescan/i)
      const clean = await refresh()
      // Exercise defence in depth with inconsistent summary/row signals.
      // Real IPC sets unchecked for every held ID, as the repair test verifies.
      const nativeMoves = (db as unknown as { gpxMoves: { run(...args: unknown[]): Promise<{ token: string }> } }).gpxMoves
      const watches = createGpxWatchedFolderStore({ userDataPath: profile })
      const sender = {}
      const run = (action: string, status: object, token?: string) =>
        nativeMoves.run({ ...input, action, token }, watches, sender, fileSystem, async () => ({ ...clean, ...status }))
      for (const flags of [{ heldGpxIds: [id] }, { statusUnavailable: true }]) {
        await expect(run('preview', flags)).rejects.toThrow(/rescan/i)
        const accepted = await run('preview', {})
        await expect(run('confirm', flags, accepted.token)).rejects.toThrow(/rescan/i)
        await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      const first = await preview()
      expect(first.target).toBe(target)
      expect(changes.generation()).toBe(before)
      await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
      await writeFile(target, 'collision')
      await expect(confirm(first.token)).rejects.toThrow(/in use|exists/i)
      expect(await readFile(target, 'utf8')).toBe('collision')
      await rm(target)
      await expect(confirm(first.token)).rejects.toThrow(/preview/i)
      const replaced = await preview()
      await rename(source, source + '.kept')
      await writeFile(source, bytes)
      await expect(confirm(replaced.token)).rejects.toThrow(/changed/i)
      const renamed = await preview()
      await rename(path.dirname(target), path.dirname(target) + '-other')
      await mkdir(path.dirname(target))
      await expect(confirm(renamed.token)).rejects.toThrow(/changed/i)
      const revoked = await preview()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: null })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      await expect(confirm(revoked.token)).rejects.toThrow(/changed|preview/i)
      await confirm((await preview()).token)
      await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(target, 'utf8')).toBe(bytes)
      expect(await readFile(original, 'utf8')).toBe(bytes)
      const moved = (await bridge.readGpxSources(missionId)).gpxSources!
      expect(Object.keys(moved)).toEqual([id])
      expect(moved[id!]).toMatchObject({ canonicalPath: original, paths: [original, target], displayName: 'first' })
      expect(moved[id!]?.unchecked).toBe(true)
      await expect(bridge.moveGpxFile({ ...input, action: 'preview', source: target, folder: '' })).rejects.toThrow(/rescan/i)
      await refresh()
      const back = await bridge.moveGpxFile({ ...input, action: 'preview', source: target, folder: '' })
      expect(back.target).toBe(source)
      const native = require('node:fs/promises') as typeof import('node:fs/promises')
      const denySync = vi.spyOn(native, 'open').mockRejectedValueOnce(Object.assign(new Error('Unsupported'), { code: 'ENOTSUP' }))
      try {
        await expect(bridge.moveGpxFile({ ...input, action: 'preview', source: target, folder: '' })).rejects.toThrow(/copy.*rescan/i)
      } finally { denySync.mockRestore() }
      const retry = await bridge.moveGpxFile({ ...input, action: 'preview', source: target, folder: '' })
      const refuseLink = vi.spyOn(native, 'link').mockRejectedValueOnce(Object.assign(new Error('Unsupported'), { code: 'ENOTSUP' }))
      try {
        await expect(confirm(retry.token)).rejects.toThrow(/copy.*rescan/i)
      } finally { refuseLink.mockRestore() }
      expect(await readFile(target, 'utf8')).toBe(bytes)
      await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await bridge.readGpxSources(missionId)).pendingGpxMove).toBeNull()
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it.each([true, false])('preserves actual hidden-day membership and area links through a move (shared %s) [DON-536]', async shared => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    let during: () => Promise<void>
    let db = createElectronMissionStore({ userDataPath: profile, gpxMoveAfterLink: async () => during() })
    try {
      const { id: missionId } = await db.createMission({ name: 'Day move' })
      let { bridge } = startAppRun(profile, root, [], db)
      const [a, b] = [path.join(root, 'SA1'), path.join(root, 'SA2')] as const
      const source = path.join(a, 'Team.gpx')
      const target = path.join(b, path.basename(source))
      const alias = path.join(b, 'Copy.gpx')
      const later = path.join(root, 'Later.gpx')
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await mkdir(a)
      await mkdir(b)
      await writeFile(source, bytes)
      await writeFile(alias, shared ? bytes : bytes.replace('52.1', '52.4'))
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      const scan = (paths: string[]) => bridge.missionStore.importGpxEvidencePaths({ missionId, paths, skipRetiredSources: true })
      const read = () => bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))
      await scan([source, alias])
      const records = (await read()).gpxSources!
      const id = Object.keys(records).find(key => records[key]!.canonicalPath === source)!
      const monday = await db.createOuting!({ mission_id: missionId, label: 'Monday' })
      await db.assignGpxImportToOuting!({ import_id: id, outing_id: monday.id, expected_source_path: source, expected_revision_sequence: 1 })
      for (const [index, folder] of [a, b].entries()) {
        const area = await db.upsertDrawing({ mission_id: missionId, type: 'search_area', name: index ? 'Tuesday' : 'Monday',
          display_order: index, geometry_json: '{"type":"Polygon","coordinates":[]}' })
        await db.saveGpxAreaLink!({ missionId, folder, drawingId: area.id, expected: null })
      }
      const links = await db.listGpxAreaLinks!(missionId)
      expect(links).toHaveLength(2)
      const map = async (hidden: boolean) => (await db.listGpxMapProjectionPage!({
        missionId, selection: JSON.stringify({ ids: [], days: hidden ? [monday.id] : [] }),
      })).entries.filter(item => item.id === id)
      expect(await map(true)).toHaveLength(0)
      expect(areaGroups(records, [root]).get(shared ? 'shared' : a)).toEqual([id])
      const { token } = await bridge.moveGpxFile({ missionId, root, source, folder: 'SA2', id, revision: (await read()).gpxSources![id!]!.revision, action: 'preview' })
      let concurrent: Promise<unknown> | undefined
      during = async () => {
        if (shared) throw new Error('Interrupted')
        await writeFile(later, bytes.replace('52.1', '52.6'))
        concurrent = bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [later] })
      }
      const confirmation = bridge.moveGpxFile({ missionId, action: 'confirm', token })
      if (shared) {
        await expect(confirmation).rejects.toThrow(/interrupted/i)
        await db.prepareClose()
        db.close()
        db = createElectronMissionStore({ userDataPath: profile })
        bridge = startAppRun(profile, null, [], db).bridge
        await bridge.loadWatchedGpxFolders(missionId)
        const state = await read()
        expect(state.gpxSourceWarning).toMatch(/move incomplete/i)
        expect(state.missingGpxIds).toEqual([])
        expect(Object.keys(state.gpxSources!)).toEqual([id])
        await bridge.moveGpxFile({ missionId, action: 'resume', token })
      } else {
        await confirmation
        await expect(concurrent).resolves.toMatchObject({ failures: [], imports: [expect.anything()] })
      }
      await scan([alias, target])
      const state = await read()
      expect(state.gpxSources![id!]!.outingId).toBe(monday.id)
      expect(state.missingGpxIds).toEqual([])
      const groups = areaGroups(state.gpxSources!, [root])
      expect(groups.get('shared')).toEqual([])
      expect(groups.get(b)?.filter(key => key === id)).toEqual([id])
      expect(await map(true)).toHaveLength(0)
      expect(await map(false)).toHaveLength(1)
      expect(await db.listGpxAreaLinks!(missionId)).toEqual(links)
      expect(await readFile(target, 'utf8')).toBe(bytes)
      if (shared) expect(await readFile(alias, 'utf8')).toBe(bytes)
    } finally { await db.prepareClose(); db.close() }
  })

  it.each(['rename', 'unlink', 'reoccupied'] as const)('protects the captured bytes when a sync tool swaps a file at %s [DON-536]', async step => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id: missionId } = await db.createMission({ name: 'Sync race' })
      const { bridge } = startAppRun(profile, root, [], db)
      const source = path.join(root, 'A.gpx')
      const target = path.join(root, 'SA1', 'A.gpx')
      await mkdir(path.dirname(target))
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await writeFile(source, bytes)
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      await bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [source] })
      const [id] = Object.keys((await bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))).gpxSources!)
      const { token } = await bridge.moveGpxFile({ missionId, root, source, folder: 'SA1', id, revision: 1, action: 'preview' })
      const native = require('node:fs/promises') as typeof import('node:fs/promises')
      const unlink = native.unlink
      const performRename = native.rename
      const fault = step !== 'unlink'
        ? vi.spyOn(native, 'rename').mockImplementation(async (file, to) => {
          if (file === source) { await unlink(source); await writeFile(source, 'replacement') }
          await performRename(file, to)
          if (file === source && step === 'reoccupied') await writeFile(source, 'newer', { flag: 'wx' })
        })
        : vi.spyOn(native, 'unlink').mockImplementation(async file => {
          if (String(file).endsWith('/original')) { await unlink(target); await writeFile(target, 'replacement') }
          return unlink(file)
        })
      try {
        await expect(bridge.moveGpxFile({ missionId, action: 'confirm', token })).rejects.toThrow(/changed/i)
      } finally { fault.mockRestore() }
      const state = await bridge.readGpxSources(missionId)
      expect(state.gpxSourceWarning).toContain('.sar-gpx-')
      if (step === 'rename') {
        expect(await readFile(source, 'utf8')).toBe('replacement')
        await expect(readFile(state.pendingGpxMove!.holding!)).rejects.toMatchObject({ code: 'ENOENT' })
      } else if (step === 'reoccupied') {
        expect(await readFile(source, 'utf8')).toBe('newer')
        expect(await readFile(state.pendingGpxMove!.holding!, 'utf8')).toBe('replacement')
      } else expect(await readFile(state.pendingGpxMove!.holding!, 'utf8')).toBe(bytes)
      expect(await readFile(target, 'utf8')).toBe(step === 'unlink' ? 'replacement' : bytes)
    } finally { await db.prepareClose(); db.close() }
  })

  it('allows Finish only after the interrupted move is resolved or explicitly deferred [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    let during: () => Promise<void>
    let db = createElectronMissionStore({ userDataPath: profile, gpxMoveAfterLink: async () => during() })
    try {
      const { id: missionId } = await db.createMission({ name: 'Finish with GPX' })
      const { bridge } = startAppRun(profile, root, [], db)
      const source = path.join(root, 'A.gpx')
      await mkdir(path.join(root, 'SA1'))
      await writeFile(source, '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>')
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      await bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [source] })
      const [id] = Object.keys((await bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))).gpxSources!)
      const { token } = await bridge.moveGpxFile({ missionId, root, source, folder: 'SA1', id, revision: 1, action: 'preview' })
      during = async () => {
        await expect(db.finishMission(missionId)).rejects.toThrow(/move/i)
        throw new Error('Interrupted')
      }
      await expect(bridge.moveGpxFile({ missionId, action: 'confirm', token })).rejects.toThrow(/interrupted/i)
      await expect(db.finishMission(missionId)).rejects.toThrow(/move/i)
      await db.prepareClose()
      db.close()
      db = createElectronMissionStore({ userDataPath: profile, gpxMoveAfterLink: async () => during() })
      const reopen = startAppRun(profile, null, [], db).bridge
      await reopen.loadWatchedGpxFolders(missionId)
      const mirrors = (await readdir(profile)).filter(name => /^gpx-presence-.*\.json(\.backup)?$/u.test(name))
      expect(mirrors).toHaveLength(2)
      for (const name of mirrors) await writeFile(path.join(profile, name), '{broken')
      const damaged = await reopen.readGpxSources(missionId)
      const scope = JSON.stringify([[root], root])
      const repaired = await reopen.readGpxSources(missionId, true, '', scope, damaged.repairToken!)
      expect(repaired.heldGpxIds).toEqual([id])
      await reopen.moveGpxFile({ missionId, action: 'defer', token })
      await rm(path.join(root, 'SA1', 'A.gpx'))
      const afterDecision = await reopen.readGpxSources(missionId)
      expect(afterDecision.heldGpxIds).toEqual([id])
      expect(afterDecision.gpxSources![id!]!.unchecked).toBe(true)
      const preview = () => reopen.moveGpxFile({ missionId, root, source, folder: 'SA1', id, revision: 1, action: 'preview' })
      await expect(preview()).rejects.toThrow(/rescan/i)
      await expect(readFile(path.join(root, 'SA1', 'A.gpx'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await reopen.readGpxSources(missionId, true, '', scope)).heldGpxIds).toEqual([])
      await expect(preview()).resolves.toMatchObject({ target: path.join(root, 'SA1', 'A.gpx') })
      const second = path.join(root, 'B.gpx')
      await writeFile(second, (await readFile(source, 'utf8')).replace('52.1', '52.4'))
      await reopen.missionStore.importGpxEvidencePaths({ missionId, paths: [second] })
      const rows = (await reopen.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))).gpxSources!
      const nextId = Object.keys(rows).find(key => rows[key]!.canonicalPath === second)
      const another = await reopen.moveGpxFile({ missionId, root, source: second, folder: 'SA1', id: nextId, revision: 1, action: 'preview' })
      await expect(reopen.moveGpxFile({ missionId, action: 'confirm', token: another.token })).rejects.toThrow(/interrupted/i)
      await reopen.saveWatchedGpxFolders({ missionId, paths: [] })
      await rename(root, root + '-offline')
      directories.push(root + '-offline')
      await reopen.moveGpxFile({ missionId, action: 'defer', token: another.token })
      await db.prepareClose()
      db.close()
      db = createElectronMissionStore({ userDataPath: profile })
      const next = startAppRun(profile, null, [], db).bridge
      const warning = (await next.readGpxSources(missionId)).gpxSourceWarning
      expect(warning).toMatch(/manual recovery/i)
      expect(warning).toContain(source)
      expect(warning).toContain(second)
      await expect(db.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
      await expect(db.createMissionArchive!(missionId)).resolves.toMatchObject({ mission_id: missionId })
    } finally { await db.prepareClose(); db.close() }
  })

  it('holds a move across restart and never removes a replaced source [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    let checkBusy: () => Promise<void>
    let db = createElectronMissionStore({ userDataPath: profile, gpxMoveAfterLink: async () => {
      await checkBusy()
      throw new Error('Interrupted')
    } })
    try {
      const { id: missionId } = await db.createMission({ name: 'Pending move' })
      const { bridge } = startAppRun(profile, root, [], db)
      checkBusy = async () => {
        await expect(bridge.scanGpxAreaTree(missionId, root)).rejects.toThrow(/move in progress/i)
      }
      const source = path.join(root, 'SA1-A.gpx')
      const target = path.join(root, 'SA1', path.basename(source))
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await mkdir(path.dirname(target))
      await writeFile(source, bytes)
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      const alias = path.join(root, 'second-copy.gpx')
      await writeFile(alias, bytes)
      await bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [source, alias] })
      const [id] = Object.keys((await bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))).gpxSources!)
      const { token } = await bridge.moveGpxFile({ missionId, root, source, folder: 'SA1', id, revision: 1, action: 'preview' })
      await expect(bridge.moveGpxFile({ missionId, action: 'confirm', token })).rejects.toThrow(/interrupted/i)
      await db.prepareClose()
      db.close()
      db = createElectronMissionStore({ userDataPath: profile })
      const logged: unknown[] = []
      const next = startAppRun(profile, null, logged, db).bridge
      await next.loadWatchedGpxFolders(missionId)
      expect((await next.readGpxSources(missionId)).gpxSourceWarning).toMatch(/move.*incomplete/i)
      const failed = await next.readGpxSources(missionId, true, '', 'wrong scope')
      expect(failed).toMatchObject({ sourceReadError: expect.stringMatching(/watches changed/i), pendingGpxMove: { token } })
      expect(JSON.stringify(logged)).toContain('gpx_source_presence_failed')
      expect(JSON.stringify(logged)).not.toContain(root)
      const mirror = path.join(profile, (await readdir(profile)).find(name => /^gpx-presence-.*\.json$/u.test(name))!)
      await writeFile(mirror, '{')
      const failedStatus = await next.readGpxSources(missionId)
      expect(failedStatus).toMatchObject({
        statusUnavailable: true, pendingGpxMove: { token }, gpxSourceWarning: expect.stringMatching(/move incomplete/i),
        repairToken: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      const scope = JSON.stringify([[root], root])
      expect(await next.readGpxSources(missionId, true, failedStatus.version, scope)).toEqual({ version: failedStatus.version })
      const repaired = await next.readGpxSources(missionId, true, failedStatus.version, scope, failedStatus.repairToken!)
      expect(repaired).toMatchObject({ statusUnavailable: false, repairToken: null, pendingGpxMove: { token },
        heldGpxIds: [id], gpxSourceWarning: expect.stringMatching(/move incomplete/i) })
      expect(await next.readGpxSources(missionId, true, repaired.version, scope)).toEqual({ version: repaired.version })
      expect(await readFile(source, 'utf8')).toBe(bytes)
      expect(await readFile(target, 'utf8')).toBe(bytes)
      const other = path.join(root, 'NewTeam.gpx')
      await writeFile(other, bytes.replace('52.1', '52.4'))
      const scan = (paths: string[]) => next.missionStore.importGpxEvidencePaths({ missionId, paths, skipRetiredSources: true })
      const refresh = () => next.readGpxSources(missionId, true, '', JSON.stringify([[root], root]))
      expect(await scan([target])).toMatchObject({ deferredPaths: [target], imports: [], failures: [] })
      expect(await scan([source, target, alias, other])).toMatchObject({
        deferredPaths: [source, target, alias], imports: [expect.anything()], failures: [],
      })
      const newId = Object.keys((await refresh()).gpxSources!).find(key => key !== id)
      await rm(other)
      expect((await refresh()).missingGpxIds).toEqual([newId])
      await writeFile(other, bytes.replace('52.1', '52.4'))
      expect((await refresh()).missingGpxIds).toEqual([])
      expect((await next.missionStore.importGpxEvidencePaths({ missionId, paths: [alias] })).failures[0]?.reason).toMatch(/move/i)
      await rm(target)
      await rename(source, source + '.saved')
      await writeFile(source, 'replacement')
      await expect(next.moveGpxFile({ missionId, action: 'resume', token })).rejects.toThrow(/changed/i)
      expect(await readFile(source, 'utf8')).toBe('replacement')
      await rm(source)
      await rename(source + '.saved', source)
      const native = require('node:fs/promises') as typeof import('node:fs/promises')
      const originalStat = native.lstat
      const failAfterMkdir = vi.spyOn(native, 'lstat').mockImplementation((async (file, options) => {
        if (String(file).includes('.sar-gpx-')) throw new Error('Crash before journalling')
        return originalStat(file, options)
      }) as typeof native.lstat)
      try {
        await expect(next.moveGpxFile({ missionId, action: 'resume', token })).rejects.toThrow(/journalling/i)
      } finally { failAfterMkdir.mockRestore() }
      const refuseCleanup = vi.spyOn(native, 'unlink').mockRejectedValueOnce(new Error('Crash before cleanup'))
      try {
        await expect(next.moveGpxFile({ missionId, action: 'resume', token })).rejects.toThrow(/cleanup/i)
      } finally { refuseCleanup.mockRestore() }
      expect(await readFile(target, 'utf8')).toBe(bytes)
      expect((await next.readGpxSources(missionId)).pendingGpxMove?.token).toBe(token)
      await rename(path.dirname(target), path.dirname(target) + '-other')
      await mkdir(path.dirname(target))
      await expect(next.moveGpxFile({ missionId, action: 'resume', token })).rejects.toThrow(/changed/i)
      await rm(path.dirname(target), { recursive: true })
      await rename(path.dirname(target) + '-other', path.dirname(target))
      // A watch preflight can have started before Resume, then publish just
      // as recovery is removing its temporary name. It must wait, not abort recovery.
      let started!: () => void
      let release!: () => void
      const checking = new Promise<void>(resolve => { started = resolve })
      const held = new Promise<void>(resolve => { release = resolve })
      const stat = native.stat
      const pause = vi.spyOn(native, 'stat').mockImplementation((async (file, options) => {
        if (file === other) {
          started()
          await held
          throw new Error('Simulate file needing verification in worker')
        }
        return stat(file, options)
      }) as typeof native.stat)
      const unlink = native.unlink
      const crossing = vi.spyOn(native, 'unlink').mockImplementation(async file => {
        if (String(file).endsWith('/original')) {
          release()
          await new Promise(resolve => setImmediate(resolve))
        }
        await unlink(file)
      })
      const inflight = scan([other])
      try {
        await checking
        await next.moveGpxFile({ missionId, action: 'resume', token })
      } finally {
        release()
        pause.mockRestore()
        crossing.mockRestore()
        expect((await inflight).failures).toEqual([])
      }
      const state = await next.readGpxSources(missionId)
      expect(state.gpxSourceWarning).toMatch(/GPX files unverified/i)
      expect(state.pendingGpxMove).toBeNull()
      expect(state.heldGpxIds).toEqual([id])
      expect(await refresh()).toMatchObject({ heldGpxIds: [], pendingGpxMove: null, gpxSourceWarning: null })
      expect(state.gpxSources![id!]!.paths).toEqual([target, alias])
      expect(await readFile(target, 'utf8')).toBe(bytes)
      expect((await native.stat(target)).nlink).toBe(1)
      await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it('preserves both damaged files and holds unverified losses through restart until exact bytes return', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-rebuild-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-rebuild-folder-'))
    directories.push(profile, root)
    const file = path.join(root, 'absent.gpx')
    const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
    const { bridge } = startAppRun(profile, root, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'one', source_path: file, display_name: 'Saved',
        content_sha256: createHash('sha256').update(bytes).digest('hex'), alias: null, retired_at: null, revision_sequence: 1, outing_id: null }],
    })
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root] })
    const status = path.join(profile, 'gpx-presence-' + createHash('sha256').update('m').digest('hex') + '.json')
    await writeFile(status, '{bad-main')
    await writeFile(status + '.backup', '{bad-backup')
    const check = (confirm?: string) => bridge.readGpxSources('m', true, '', JSON.stringify([[root], null]), confirm)
    const before = await check()
    expect(before.statusUnavailable).toBe(true)
    expect(before.repairToken).toMatch(/^[a-f0-9]{64}$/)
    expect(await readFile(status, 'utf8')).toBe('{bad-main')
    const repaired = await check(before.repairToken!)
    expect(repaired.statusUnavailable).toBe(false)
    expect(repaired.unconfirmedGpxFolders).toHaveLength(1)
    expect(repaired.missingGpxIds).toEqual([])
    expect(repaired.heldGpxIds).toEqual(['one'])
    expect(repaired.gpxSourceWarning).not.toContain('may still appear')
    expect((await bridge.readGpxSources('m')).heldGpxIds).toEqual(['one'])
    const damaged = (await readdir(profile)).filter(name => name.includes('.damaged-'))
    expect((await Promise.all(damaged.map(name => readFile(path.join(profile, name), 'utf8')))).sort()).toEqual(['{bad-backup', '{bad-main'])
    await writeFile(file, 'different')
    await expect(check()).rejects.toThrow(/changed/)
    await writeFile(file, bytes)
    expect((await check()).heldGpxIds).toEqual([])
    await writeFile(status, '{"version":2}')
    expect((await check(before.repairToken!)).repairToken).toBeFalsy()
    expect(await readFile(status, 'utf8')).toBe('{"version":2}')
  })

  it('keeps fingerprint-free legacy tracks visible with a warning after repair and a fresh app run', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-legacy-'))
    directories.push(profile)
    const start = () => startAppRun(profile, profile, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'legacy', source_path: path.join(profile, 'legacy.gpx'), display_name: 'Saved',
        content_sha256: null, alias: null, retired_at: null, revision_sequence: 1, outing_id: null }],
    }).bridge
    const bridge = start()
    const file = path.join(profile, 'gpx-presence-' + createHash('sha256').update('m').digest('hex') + '.json')
    await writeFile(file, '{bad-main')
    const before = await bridge.readGpxSources('m')
    const repaired = await bridge.readGpxSources('m', true, '', JSON.stringify([[], null]), before.repairToken!)
    for (const result of [repaired, await start().readGpxSources('m')]) {
      expect(result.heldGpxIds).toEqual([])
      expect(result.missingGpxIds).toEqual([])
      expect(result.unverifiedGpxCount).toBe(1)
      expect(result.gpxSourceWarning).toContain('lack file fingerprints')
      expect(result.gpxSources?.legacy?.unverifiable).toBe(true)
    }
  })

  it.each(['already', 'during', 'legacy during'])('excludes retired tracks from first-scan warnings (%s)', async when => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-retired-'))
    directories.push(profile)
    let first = when !== 'already'
    const { bridge } = startAppRun(profile, profile, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => {
        const retired = first ? null : 'retired'
        first = false
        return [{ id: 'one', source_path: path.join(profile, 'bad.gpx'), display_name: 'Saved',
          content_sha256: when === 'legacy during' ? null : 'a'.repeat(64), alias: null, retired_at: retired, revision_sequence: 1, outing_id: null }]
      },
    })
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [profile] })
    const result = await bridge.readGpxSources('m', true, '', JSON.stringify([[profile], null]))
    expect(result).toMatchObject({ unconfirmedGpxFolders: [], unverifiedGpxCount: 0,
      gpxSourceWarning: null, gpxSources: { one: { retired: true } } })
    expect((await bridge.readGpxSources('m')).gpxSourceWarning).toBeNull()
  })

  it('reads one consistent snapshot when reopening between durable presence and backup writes', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-mirror-'))
    directories.push(profile)
    const { bridge } = startAppRun(profile, null, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'one', source_path: '/saved/a.gpx', display_name: 'Saved',
        content_sha256: 'a'.repeat(64), alias: null, retired_at: null, revision_sequence: 1, outing_id: null }],
    })
    const native = require('node:fs/promises') as typeof import('node:fs/promises')
    const move = native.rename
    let release!: () => void
    const hook = vi.spyOn(native, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('.json.backup')) await new Promise<void>(resolve => { release = resolve })
      await move(from, to)
    })
    try {
      const scan = bridge.readGpxSources('m', true, '', JSON.stringify([[], null]))
      await vi.waitFor(() => expect(release).toBeDefined())
      const reopening = bridge.readGpxSources('m').catch(() => null)
      await new Promise(resolve => setTimeout(resolve, 25))
      release()
      expect(await reopening).toEqual(await scan)
    } finally { release?.(); hook.mockRestore() }
  })

  it('marks a manual alias as unchecked when the only watched path disappears', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-copy-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-watched-'))
    directories.push(profile, root)
    const file = path.join(root, 'gone.gpx')
    const manual = path.join(profile, 'unchecked.gpx')
    const { bridge } = startAppRun(profile, root, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'one', source_path: file, display_name: 'Saved',
        content_sha256: 'a'.repeat(64), alias: manual, retired_at: null, revision_sequence: 1, outing_id: null }],
    })
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'old', paths: [root] })
    const scan = () => bridge.readGpxSources('old', true, '', JSON.stringify([[root], null]))
    await writeFile(file, 'fixture')
    await scan()
    await rm(file)
    const result = await scan()
    expect(result.gpxSources?.one).toMatchObject({ missingPaths: [file], uncheckedPaths: [manual] })
    expect(result.missingGpxIds).toEqual([])
    expect(result.unverifiedGpxCount).toBe(1)
  })

  it('keeps a verified watched copy distinct from a held unwatched alias after repair [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-copy-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-watched-'))
    directories.push(profile, root)
    const file = path.join(root, 'watched.gpx')
    const alias = path.join(profile, 'unchecked.gpx')
    const { bridge } = startAppRun(profile, root, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'one', source_path: file, display_name: 'Saved',
        content_sha256: createHash('sha256').update('fixture').digest('hex'), alias, retired_at: null,
        revision_sequence: 1, outing_id: null }],
    })
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'old', paths: [root] })
    await writeFile(file, 'fixture')
    await writeFile(path.join(profile, 'gpx-presence-' + createHash('sha256').update('old').digest('hex') + '.json'), '{broken')
    const damaged = await bridge.readGpxSources('old')
    const repaired = await bridge.readGpxSources('old', true, '', JSON.stringify([[root], null]), damaged.repairToken!)
    expect(repaired.gpxSources?.one?.uncheckedPaths).toEqual([alias])
    expect(repaired.heldGpxIds).toEqual([])
  })

  it('retains the saved catalogue as unverified and never rewrites an unsupported status file', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-newer-'))
    directories.push(profile)
    const { bridge } = startAppRun(profile, null, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => [] },
      readGpxSourceRows: () => [{ id: 'one', source_path: '/saved/a.gpx', display_name: 'Saved',
        content_sha256: 'a'.repeat(64), alias: null, retired_at: null, revision_sequence: 1, outing_id: null }],
    })
    const file = path.join(profile, 'gpx-presence-' + createHash('sha256').update('m').digest('hex') + '.json')
    await writeFile(file, '{"version":2}')
    for (const complete of [false, true]) {
      const state = await bridge.readGpxSources('m', complete, '', JSON.stringify([[], null]))
      expect(state).toMatchObject({ statusUnavailable: true, unverifiedGpxCount: 1,
        gpxSources: { one: { unchecked: true } }, missingGpxIds: [] })
      expect(state.gpxSourceWarning).toContain('newer release')
      expect(await readFile(file, 'utf8')).toBe('{"version":2}')
      expect(await readdir(profile)).not.toContain(path.basename(file) + '.backup')
    }
  })

  it('warns for legacy tracks without fingerprints and allows presentation-only revisions during a scan', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-legacy-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-empty-'))
    directories.push(profile, root)
    let revision = 0
    const { bridge } = startAppRun(profile, root, [], {
      gpxMoves: { unfinished: () => null, manualRecovery: () => null },
      readGpxSourceRows: () => [{ id: 'legacy', source_path: path.join(root, 'old.gpx'), display_name: 'Old',
        content_sha256: null, alias: null, retired_at: null, revision_sequence: ++revision,
        outing_id: revision === 1 ? null : 'Monday' }],
    })
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'old', paths: [root] })
    const result = await bridge.readGpxSources('old', true, '', JSON.stringify([[root], null]))
    expect(result.gpxSources?.legacy).toMatchObject({ unverifiable: true, revision: 2, outingId: 'Monday' })
    expect(result.gpxSourceWarning).toContain('lack file fingerprints')
    expect(result.missingGpxIds).toEqual([])
    expect(result.unconfirmedGpxFolders).toEqual([])
  })

  it('shows first-seen absence until explicit verification and never applies old confirmation to a newly absent file', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-upgrade-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-empty-watch-'))
    directories.push(profile, root)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id } = await db.createMission({ name: 'Before upgrade' })
      const { bridge } = startAppRun(profile, root, [], db)
      const scope = JSON.stringify([[root], null])
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId: id, paths: [root] })
      const file = path.join(root, 'gone.gpx')
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await writeFile(file, bytes)
      await bridge.missionStore.importGpxEvidencePaths({ missionId: id, paths: [file] })
      await rm(file)
      const beforeScan = await bridge.readGpxSources(id)
      expect(beforeScan.gpxSourceWarning).toMatch(/unverified/i)
      expect(beforeScan.unconfirmedGpxFolders).toEqual([])
      const pending = await bridge.readGpxSources(id, true, '', scope)
      const [track] = Object.keys(pending.gpxSources!)
      expect(pending.missingGpxIds).toEqual([])
      expect(pending.gpxSourceWarning).toMatch(/unverified/i)
      expect(pending.gpxSources![track!]).toMatchObject({ pendingPaths: [file] })
      const next = startAppRun(profile, root, [], db).bridge
      await next.loadWatchedGpxFolders(id)
      const check = (confirm?: string) => next.readGpxSources(id, true, '', scope, confirm)
      expect((await next.readGpxSources(id)).unconfirmedGpxFolders).toEqual(pending.unconfirmedGpxFolders)
      expect((await check()).missingGpxIds).toEqual([])
      const second = path.join(root, 'second.gpx')
      await writeFile(second, bytes.replace('52.1', '52.2'))
      await next.missionStore.importGpxEvidencePaths({ missionId: id, paths: [second] })
      await rm(second)
      const result = await check(pending.unconfirmedGpxFolders![0]!.identity)
      expect(result.missingGpxIds).toEqual([track])
      expect(result.unconfirmedGpxFolders).toHaveLength(1)
      await writeFile(second, 'wrong')
      await expect(check()).rejects.toThrow(/changed/i)
      await writeFile(second, bytes.replace('52.1', '52.2'))
      expect((await check()).unconfirmedGpxFolders).toEqual([])
      await writeFile(file, bytes)
      expect((await check()).missingGpxIds).toEqual([])
    } finally { await db.prepareClose(); db.close() }
  })

  it('requires a current location decision on a replacement and preserves confirmed loss on replug [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-drive-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-mounted-'))
    directories.push(profile, root, root + '-old', root + '-replacement')
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id } = await db.createMission({ name: 'Synthetic returned volume' })
      const { bridge } = startAppRun(profile, root, [], db)
      const scope = JSON.stringify([[root], null])
      const scan = (confirm?: string) => bridge.readGpxSources(id, true, '', scope, confirm)
      await bridge.chooseGpxDirectoryPath()
      await bridge.saveWatchedGpxFolders({ missionId: id, paths: [root] })
      const file = path.join(root, 'track.gpx')
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await writeFile(file, bytes)
      await bridge.missionStore.importGpxEvidencePaths({ missionId: id, paths: [file] })
      const initial = scan()
      await expect(scan()).rejects.toThrow(/in progress/)
      const [track] = Object.keys((await initial).gpxSources!)
      await rename(root, root + '-old')
      await mkdir(root)
      const replacement = await scan()
      expect(replacement.missingGpxIds).toEqual([])
      const previousIdentity = replacement.unconfirmedGpxFolders![0]!.identity
      await rename(root, root + '-replacement')
      await mkdir(root)
      await expect(scan(previousIdentity)).rejects.toThrow(/changed again/)
      const next = startAppRun(profile, null, [], db).bridge
      await next.loadWatchedGpxFolders(id)
      expect((await next.readGpxSources(id)).unconfirmedGpxFolders).toEqual(replacement.unconfirmedGpxFolders)
      const latest = await next.readGpxSources(id, true, '', scope)
      expect(latest.missingGpxIds).toEqual([])
      expect((await next.readGpxSources(id, true, '', scope, latest.unconfirmedGpxFolders![0]!.identity)).missingGpxIds).toEqual([track])
      await rm(root, { recursive: true })
      await rename(root + '-replacement', root)
      const result = await next.readGpxSources(id, true, '', scope)
      expect(result.missingGpxIds).toEqual([track])
      expect(result.unconfirmedGpxFolders).toEqual([])
      await writeFile(file, bytes)
      expect((await next.readGpxSources(id, true, '', scope)).missingGpxIds).toEqual([])
    } finally { await db.prepareClose(); db.close() }
  })

  it('repairs an empty presence snapshot from its mirror but refuses future versions', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-empty-'))
    directories.push(profile)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id } = await db.createMission({ name: 'Empty' })
      const { bridge } = startAppRun(profile, profile, [], db)
      const digest = (text: string) => createHash('sha256').update(text).digest('hex')
      const file = path.join(profile, 'gpx-presence-' + digest(id) + '.json')
      const scan = () => bridge.readGpxSources(id, true, '', JSON.stringify([[], null]))
      await writeFile(file + '.backup', JSON.stringify({ version: 1, check: digest('{}'), entries: {} }))
      await writeFile(file, '{')
      vi.stubGlobal('sartrackerElectron', bridge)
      const applyRuntime = vi.fn()
      const listGpxMapProjectionPage = vi.fn().mockResolvedValue({
        entries: [], nextCursor: null, truncated: false, totalActive: 0, undrawn: [],
      })
      const runtime = await startGpxRuntime({ applyRuntime,
        gpxStore: { listGpxImports: vi.fn().mockResolvedValue([]), upsertGpxImport: vi.fn(),
          deleteGpxImport: vi.fn(), listGpxMapProjectionPage },
        watchedFolderStore: createElectronGpxWatchedFolderStore(),
      })
      await runtime.refreshMission(id)
      expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ watchedDirectories: [], statusUnavailable: true })
      expect(JSON.parse(listGpxMapProjectionPage.mock.lastCall?.[0].selection)).toEqual({ only: true, ids: [], days: [] })
      listGpxMapProjectionPage.mockClear()
      await expect(runtime.rescanWatchedDirectories(undefined, 'manual')).resolves.toMatchObject({ mapRetry: 'refreshed' })
      expect(listGpxMapProjectionPage).toHaveBeenCalledOnce()
      expect(applyRuntime.mock.lastCall?.[0].statusUnavailable).toBe(true)
      await runtime.rescanWatchedDirectories(undefined, 'manual', applyRuntime.mock.lastCall?.[0].repairToken)
      expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ gpxSourceWarning: null, mapCountScope: 'mission' })
      await expect(bridge.readGpxSources(id)).resolves.toMatchObject({ missingGpxIds: [] })
      await writeFile(file, '{"version":2}')
      await expect(scan()).resolves.toMatchObject({ statusUnavailable: true, gpxSourceWarning: expect.stringMatching(/newer release/) })
      expect(await readFile(file, 'utf8')).toBe('{"version":2}')
      await writeFile(file, '{"version":"unknown"}')
      await expect(scan()).resolves.toMatchObject({ statusUnavailable: true, gpxSourceWarning: expect.stringMatching(/unsupported/i) })
      expect(await readFile(file, 'utf8')).toBe('{"version":"unknown"}')
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it.each([true, false])('keeps both identities after a copy changes (original changed %s) and watches are removed and re-added [DON-536]', async (originalChanged) => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id: missionId } = await db.createMission({ name: 'Split copy' })
      const { bridge } = startAppRun(profile, root, [], db)
      const save = (paths: string[]) => bridge.saveWatchedGpxFolders({ missionId, paths })
      const read = () => bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], null]))
      const one = path.join(root, 'first.gpx')
      const two = path.join(root, 'second.gpx')
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      await bridge.chooseGpxDirectoryPath()
      await save([root])
      await writeFile(one, bytes)
      await writeFile(two, bytes)
      const scan = () => bridge.missionStore.importGpxEvidencePaths({ missionId, paths: [one, two], skipRetiredSources: true })
      await scan()
      const [original] = Object.keys((await read()).gpxSources!)
      await writeFile(originalChanged ? one : two, bytes.replace('52.1', '52.2'))
      expect((await scan()).failures).toEqual([])
      const rows = (await read()).gpxSources!
      const changed = Object.keys(rows).find(id => id !== original)!
      expect(rows[original!]!.paths).toEqual([originalChanged ? two : one])
      expect(rows[changed]!.paths).toEqual([originalChanged ? one : two])
      await rm(one)
      await rm(two)
      expect((await read()).missingGpxIds?.slice().sort()).toEqual([original, changed].sort())
      const status = (await readdir(profile)).find(name => /^gpx-presence-.*\.json$/u.test(name))!
      await writeFile(path.join(profile, status), '{')
      await expect(bridge.readGpxSources(missionId)).resolves.toMatchObject({
        statusUnavailable: true, gpxSourceWarning: expect.stringMatching(/damaged/),
      })
      const token = (await read()).repairToken!
      await bridge.readGpxSources(missionId, true, '', JSON.stringify([[root], null]), token)
      expect((await read()).missingGpxIds?.slice().sort()).toEqual([original, changed].sort())
      expect((await readdir(profile)).some(name => name.startsWith(status + '.damaged-'))).toBe(true)
      await save([])
      expect((await bridge.readGpxSources(missionId)).missingGpxIds?.slice().sort()).toEqual([original, changed].sort())
      await expect(read()).rejects.toThrow(/watches changed/i)
      const other = await mkdtemp(path.join(tmpdir(), 'gpx-other-'))
      directories.push(other)
      const sibling = startAppRun(profile, other, [], db).bridge
      await sibling.chooseGpxDirectoryPath()
      await sibling.saveWatchedGpxFolders({ missionId, paths: [other] })
      const third = path.join(other, 'third.gpx')
      await writeFile(third, bytes.replace('52.1', '52.3'))
      await sibling.missionStore.importGpxEvidencePaths({ missionId, paths: [third], skipRetiredSources: true })
      const retained = await sibling.readGpxSources(missionId, true, '', JSON.stringify([[other], null]))
      expect(Object.keys(retained.gpxSources!)).toHaveLength(3)
      expect(retained.missingGpxIds?.slice().sort()).toEqual([original, changed].sort())
      await save([root])
      expect((await read()).missingGpxIds?.slice().sort()).toEqual([original, changed].sort())
      await writeFile(originalChanged ? two : one, bytes)
      await save([root])
      expect((await read()).missingGpxIds).toEqual([changed])
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it('only hides after all recorded paths disappear, remembers verified absences, and flags retired returns [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root, root + '-offline')
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id } = await db.createMission({ name: 'Synthetic sources' })
      const { bridge } = startAppRun(profile, root, [], db)
      const read = (mission: string, complete = false, version = '') => bridge.readGpxSources(mission, complete, version, JSON.stringify([[root], root]))
      await bridge.chooseGpxDirectoryPath()
      const bytes = '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>'
      const one = path.join(root, 'SA1-A.gpx')
      const two = path.join(root, 'SA2', 'Á.gpx')
      await mkdir(path.dirname(two))
      await writeFile(one, bytes)
      await writeFile(two, bytes)
      await bridge.missionStore.importGpxEvidencePaths({ missionId: id, paths: [one, two] })
      const manual = await read(id)
      const keys = Object.keys(manual.gpxSources!)
      expect(keys).toHaveLength(1)
      const track = keys[0]!
      expect(manual.gpxSources![track]).toMatchObject({ canonicalPath: one, paths: [one, two], missingPaths: [], retired: false, outingId: null })
      await bridge.saveWatchedGpxFolders({ missionId: id, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId: id, paths: [root], areaRoot: root })
      await expect(bridge.readGpxSources(id, true)).rejects.toThrow(/watches changed/i)
      const baseline = await read(id, true)
      await expect(read(id, true, baseline.version)).resolves.toEqual({ version: baseline.version })
      await rm(one)
      const partial = await read(id, true)
      expect(partial.missingGpxIds).toEqual([])
      expect(partial.gpxSources![track]!.missingPaths).toEqual([one])
      await rename(root, root + '-offline')
      await mkdir(root)
      const replacement = await read(id, true)
      expect(replacement.missingGpxIds).toEqual([])
      expect(replacement.gpxSourceWarning).toMatch(/changed/i)
      expect(replacement.unconfirmedGpxFolders?.[0]?.root).toBe(root)
      await rm(root, { recursive: true })
      await expect(read(id, true)).rejects.toThrow(/drive|unavailable/i)
      expect((await read(id)).missingGpxIds).toEqual([])
      await rename(root + '-offline', root)
      await rm(two)
      expect((await read(id, true)).missingGpxIds).toEqual([track])
      const next = startAppRun(profile, null, [], db).bridge
      const afterRestart = (complete = false) => next.readGpxSources(id, complete, '', JSON.stringify([[root], root]))
      await next.loadWatchedGpxFolders(id)
      expect((await afterRestart()).missingGpxIds).toEqual([track])
      await rename(root, root + '-offline')
      await mkdir(root)
      expect((await afterRestart(true)).missingGpxIds).toEqual([track])
      await rm(root, { recursive: true })
      await rename(root + '-offline', root)
      await writeFile(one, 'wrong bytes')
      await expect(afterRestart(true)).rejects.toThrow(/changed/i)
      expect((await afterRestart()).missingGpxIds).toEqual([track])
      await writeFile(one, bytes)
      expect((await afterRestart(true)).missingGpxIds).toEqual([])
      await db.deleteGpxImport(track, one, 1)
      expect((await afterRestart(true)).returnedRetiredGpxIds).toEqual([])
      await rm(one)
      await afterRestart(true)
      await writeFile(one, bytes)
      const returned = await afterRestart(true)
      expect(returned.returnedRetiredGpxIds).toEqual([track])
      expect(returned.gpxSources![track]?.retired).toBe(true)
      expect((await read(id)).returnedRetiredGpxIds).toEqual([track])
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it.each(['scan', 'preview'])('keeps watch changes available while a %s holds the single tree reader [DON-536]', async action => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    for (const missionId of ['a', 'b']) {
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
    }
    const native = require('node:fs/promises') as typeof import('node:fs/promises')
    const open = native.opendir
    let resume!: () => void
    const held = vi.spyOn(native, 'opendir').mockImplementationOnce(async directory => {
      await new Promise<void>(resolve => { resume = resolve })
      return open(directory)
    })
    try {
      const read = action === 'scan' ? bridge.scanGpxAreaTree('a', root) : bridge.previewGpxAreaTree('a', root)
      await vi.waitFor(() => expect(resume).toBeDefined())
      await bridge.saveWatchedGpxFolders({ missionId: 'a', paths: [root], areaRoot: null })
      await expect(bridge.loadWatchedGpxFolders('b')).resolves.toMatchObject({ areaRoot: root })
      await expect(bridge.scanGpxAreaTree('a', root)).rejects.toThrow(/enable/i)
      await expect(bridge.scanGpxAreaTree('b', root)).rejects.toThrow(/in progress/i)
      await expect(bridge.previewGpxAreaTree('b', root)).rejects.toThrow(/in progress/i)
      expect(held).toHaveBeenCalledTimes(1)
      resume()
      await read
      await expect(bridge.scanGpxAreaTree('a', root)).rejects.toThrow(/enable/i)
      await expect(bridge.scanGpxAreaTree('b', root)).resolves.toMatchObject({ paths: [] })
    } finally {
      resume?.()
      held.mockRestore()
    }
  })

  it('imports a nested GPX through preload, real IPC validation and worker, retaining the area check [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const db = createElectronMissionStore({ userDataPath: profile })
    try {
      const { id: missionId } = await db.createMission({ name: 'Synthetic area' })
      const { bridge } = startAppRun(profile, root, [], db)
      await bridge.chooseGpxDirectoryPath()
      const area = path.join(root, 'Cnoc Árd')
      await mkdir(area)
      await writeFile(path.join(area, 'Éire.gpx'), '<gpx version="1.1"><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="52.1" lon="-9"/></trkseg></trk></gpx>')
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.previewGpxAreaTree(missionId, root)
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
      const reopened = startAppRun(profile, null, [], db).bridge
      await reopened.loadWatchedGpxFolders(missionId)
      const { paths } = await reopened.scanGpxAreaTree(missionId, root)
      expect(paths.map(file => file.normalize())).toEqual([path.join(area, 'Éire.gpx')])
      const scan = (paths: string[]) => reopened.missionStore.importGpxEvidencePaths({ missionId, paths, areaScan: true, skipRetiredSources: true })
      const result = await scan(paths)
      expect(result.failures).toEqual([])
      expect(result.imports).toHaveLength(1)
      await symlink(area, path.join(root, 'redirect'), 'junction')
      const refused = await scan([path.join(root, 'redirect', path.basename(paths[0]!))])
      expect(refused.failures[0]?.reason).toMatch(/link/i)
      expect(refused.imports).toHaveLength(0)
    } finally {
      await db.prepareClose()
      db.close()
    }
  })

  it('keeps recovery visible and scanning off for every mission until confirmed or declined [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    for (const missionId of ['a', 'b']) {
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root] })
      await bridge.saveWatchedGpxFolders({ missionId, paths: [root], areaRoot: root })
    }
    await writeFile(path.join(profile, 'gpx-watched-folders.json'), '{')
    await bridge.saveWatchedGpxFolders({ missionId: 'a', paths: [root] })
    const next = startAppRun(profile, null).bridge
    for (const mission of ['b', 'a']) {
      const saved = await next.loadWatchedGpxFolders(mission)
      expect(saved).not.toHaveProperty('areaRoot')
      expect(saved).toHaveProperty('pendingAreaRoot', root)
      await expect(next.scanGpxAreaTree(mission, root)).rejects.toThrow(/enable/i)
    }
    await next.saveWatchedGpxFolders({ missionId: 'a', paths: [root], areaRoot: null })
    await next.previewGpxAreaTree('b', root)
    await next.saveWatchedGpxFolders({ missionId: 'b', paths: [root], areaRoot: root })
    const restart = startAppRun(profile, null).bridge
    await expect(restart.loadWatchedGpxFolders('a')).resolves.toEqual({ paths: [root] })
    await expect(restart.loadWatchedGpxFolders('b')).resolves.toEqual({ paths: [root], areaRoot: root })
  })

  it('checks time between empty directories and caps the GPX list at 2000 [DON-536]', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(root)
    await mkdir(path.join(root, 'Hill'))
    const module = { exports: {} as { scanAreaTree: (root: string, preview: boolean) => Promise<{warning?: string; paths: string[]}> } }
    const now = vi.fn().mockReturnValue(0)
    runInNewContext(readFileSync('electron/gpx-area-scan.cjs', 'utf8'), { require, module, process, Buffer, performance: { now } })
    for (let i = 0; i < 2001; i += 50) {
      await Promise.all(Array.from({ length: Math.min(50, 2001 - i) }, (_, j) => writeFile(path.join(root, (i+j) + '.gpx'), '')))
    }
    const capped = await module.exports.scanAreaTree(root, false)
    expect(capped.paths).toHaveLength(2000)
    expect(capped.warning).toMatch(/file/i)
    const empty = path.join(root, 'Hill')
    await mkdir(path.join(empty, 'A'))
    now.mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(16000)
    expect((await module.exports.scanAreaTree(empty, false)).warning).toMatch(/time/i)
  })

  it('previews a dedicated tree and finds later nested arrivals without escaping links or duplicating watches [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    const child = path.join(root, 'SA1')
    await mkdir(child)
    const direct = path.join(root, 'same.gpx')
    const nested = path.join(child, 'same.gpx')
    await writeFile(direct, 'one')
    await writeFile(nested, 'two')
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root] })
    await expect(bridge.previewGpxAreaTree('m', root)).resolves.toMatchObject({ folders: 1, files: 2, examples: ['SA1'] })
    await expect(bridge.scanGpxAreaTree('m', root)).rejects.toThrow(/enable/i)
    await expect(bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root, child], areaRoot: root })).rejects.toThrow(/separate watch/i)
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root], areaRoot: root })
    const restarted = startAppRun(profile, null).bridge
    await expect(restarted.loadWatchedGpxFolders('m')).resolves.toMatchObject({ paths: [root], areaRoot: root })
    await expect(restarted.scanGpxAreaTree('other', root)).rejects.toThrow(/watch/i)
    await expect(restarted.scanGpxAreaTree('m', root)).resolves.toMatchObject({ paths: [direct, nested] })
    await mkdir(path.join(child, 'later'))
    const later = path.join(child, 'later', 'arrival.GPX')
    await writeFile(later, 'three')
    await symlink(profile, path.join(root, 'escape'), 'junction')
    await symlink(root, path.join(child, 'cycle'), 'junction')
    const partial = await restarted.scanGpxAreaTree('m', root)
    expect(partial.paths).toEqual([direct, nested, later])
    expect(partial.warning).toMatch(/incomplete.*link/i)
    await restarted.saveWatchedGpxFolders({ missionId: 'm', paths: [root], areaRoot: null })
    await expect(restarted.scanGpxAreaTree('m', root)).rejects.toThrow(/enable/i)
    expect(await readFile(direct, 'utf8')).toBe('one')
  })

  it('bounds recursive scans and reports a partial result at the depth limit [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root] })
    await mkdir(path.join(root, 'a/b/c/d/e/f/g/h/i'), { recursive: true })
    await expect(bridge.previewGpxAreaTree('m', root)).resolves.toMatchObject({ folders: 8, warning: expect.stringMatching(/depth/i) })
  })

  it('confirms Windows creation without opening a directory handle and keeps both collision and audit errors [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const chosen = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, chosen)
    const fs = await import('node:fs/promises')
    const root = await fs.realpath(chosen)
    const open = vi.fn().mockRejectedValue(new Error('Directory handle refused'))
    const module = { exports: {} as { areaFolderOperation: (input: unknown) => Promise<string> } }
    runInNewContext(readFileSync('electron/gpx-area-folders.cjs', 'utf8'), {
      module, Buffer, process: { platform: 'win32' },
      require: (specifier: string) => specifier === 'node:fs/promises' ? { ...fs, open,
        opendir: async () => [{ isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false, name: 'possibly child' }],
      } : createRequire(path.resolve('electron/gpx-area-folders.cjs'))(specifier),
    })
    const record = vi.fn(async (event: string) => {
      if (event === 'gpx_area_folder_failed') throw new Error('Audit unavailable')
    })
    const input = { root, name: 'SA1', action: 'create', userDataPath: profile, record }
    await expect(module.exports.areaFolderOperation(input)).resolves.toBe(path.join(root, 'SA1'))
    expect(open).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledWith('gpx_area_folder_created')
    await expect(module.exports.areaFolderOperation(input)).rejects.toThrow(/already in use.*record/i)
    await expect(module.exports.areaFolderOperation({ ...input, action: 'list' })).resolves.toMatchObject({ incomplete: true })
    const count = record.mock.calls.length
    await expect(module.exports.areaFolderOperation({ ...input, name: 'Á'.repeat(130) })).rejects.toThrow(/255 bytes/)
    expect(record.mock.calls).toHaveLength(count)
  })

  it('leaves storage untouched on an audit refusal or missing volume [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root] })
    const audit = path.join(profile, 'gpx-watched-folders-audit.jsonl')
    await rm(audit)
    await mkdir(audit)
    await expect(bridge.createGpxAreaFolder('m', root, 'SA1')).rejects.toThrow(/change record/i)
    expect(await readdir(root)).toEqual([])
    await rm(root, { recursive: true })
    await expect(bridge.listGpxAreaFolders('m', root)).rejects.toThrow(/reconnect/i)
    await expect(bridge.createGpxAreaFolder('m', root, 'SA1')).rejects.toThrow(/reconnect/i)
    await expect(readdir(root)).rejects.toThrow()
    expect((await bridge.loadWatchedGpxFolders('m')).paths).toEqual([root])
  })

  it('only offers direct folders and never adds watches without selection [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    await expect(bridge.createGpxAreaFolder('m', root, 'SA1')).rejects.toThrow(/watch/i)
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root] })
    await expect(bridge.listGpxAreaFolders('other', root)).rejects.toThrow(/watch/i)
    await mkdir(path.join(root, 'SA1', 'nested'), { recursive: true })
    await writeFile(path.join(root, 'unallocated.gpx'), '<gpx/>')
    await expect(bridge.createGpxAreaFolder('m', root, 'SA2')).resolves.toBe(path.join(root, 'SA2'))
    expect(await readdir(path.join(root, 'SA2'))).toEqual([])
    await expect(bridge.listGpxAreaFolders('m', root)).resolves.toEqual({ names: ['SA1', 'SA2'], incomplete: false })
    for (const name of ['SA1', '..', '../out', 'a/b', 'a\\b', ' hidden', 'x.', '.secret']) {
      await expect(bridge.createGpxAreaFolder('m', root, name)).rejects.toThrow()
    }
    expect(await readdir(path.join(root, 'SA1'))).toEqual(['nested'])
    expect(await readFile(path.join(profile, 'gpx-watched-folders-audit.jsonl'), 'utf8')).toContain('gpx_area_folder_created')
    const next = startAppRun(profile, null)
    await expect(next.bridge.loadWatchedGpxFolders('m')).resolves.toEqual({ paths: [root] })
    const child = await next.bridge.checkGpxAreaFolder('m', root, 'SA2')
    await next.bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root, child] })
    expect((await startAppRun(profile, null).bridge.loadWatchedGpxFolders('m')).paths).toEqual([root, child])
    await writeFile(path.join(child, 'new.gpx'), '<gpx/>')
    expect((await next.fileSystem.listWatchedGpxDirectoryPaths(child)).paths).toEqual([path.join(child, 'new.gpx')])
    await next.bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [child] })
    const last = startAppRun(profile, null)
    expect((await last.bridge.loadWatchedGpxFolders('m')).paths).toEqual([child])
    expect((await last.fileSystem.listWatchedGpxDirectoryPaths(child)).paths).toEqual([path.join(child, 'new.gpx')])
  })

  it('reports partial discovery and refuses replaced folders, private storage and removed roots [DON-536]', async () => {
    const profile = await mkdtemp(path.join(tmpdir(), 'gpx-profile-'))
    const root = await mkdtemp(path.join(tmpdir(), 'gpx-drop-'))
    directories.push(profile, root)
    const { bridge } = startAppRun(profile, root)
    await bridge.chooseGpxDirectoryPath()
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root, profile] })
    await expect(bridge.createGpxAreaFolder('m', profile, 'SA1')).rejects.toThrow()
    await symlink(profile, path.join(root, 'SA1'), 'junction')
    await expect(bridge.listGpxAreaFolders('m', root)).resolves.toEqual({ names: [], incomplete: true })
    await expect(bridge.checkGpxAreaFolder('m', root, 'SA1')).rejects.toThrow()
    const outside = await mkdtemp(path.join(tmpdir(), 'gpx-other-'))
    directories.push(outside)
    await mkdir(path.join(outside, 'nested'))
    await symlink(outside, path.join(root, 'link'), 'junction')
    const indirect = path.join(root, 'link', 'nested')
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [root, indirect] })
    await expect(bridge.createGpxAreaFolder('m', indirect, 'unintended')).rejects.toThrow()
    expect(await readdir(path.join(outside, 'nested'))).toEqual([])
    await Promise.all(Array.from({ length: 101 }, (_, i) => mkdir(path.join(root, 'area-' + i))))
    const result = await bridge.listGpxAreaFolders('m', root)
    expect(result.incomplete).toBe(true)
    expect(result.names).toHaveLength(100)
    await bridge.saveWatchedGpxFolders({ missionId: 'm', paths: [] })
    await expect(bridge.checkGpxAreaFolder('m', root, 'area-1')).rejects.toThrow(/watch/i)
  })

  it('saves a chosen folder, and after a restart re-allows it so new files can be listed', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-profile-'))
    const dropDirectory = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-drop-'))
    directories.push(userDataPath, dropDirectory)

    const firstRun = startAppRun(userDataPath, dropDirectory)
    await expect(firstRun.bridge.chooseGpxDirectoryPath()).resolves.toBe(dropDirectory)
    await firstRun.bridge.saveWatchedGpxFolders({ missionId: 'mission-1', paths: [dropDirectory] })

    // Restart: nothing is allowed until the mission's saved watches are loaded.
    const secondRun = startAppRun(userDataPath, null)
    await expect(secondRun.fileSystem.listWatchedGpxDirectoryPaths(dropDirectory)).rejects.toThrow(/allowed/u)
    await expect(secondRun.bridge.loadWatchedGpxFolders('mission-1')).resolves.toEqual({ paths: [dropDirectory] })

    await writeFile(path.join(dropDirectory, 'after-restart.gpx'), '<gpx/>')
    const listing = await secondRun.fileSystem.listWatchedGpxDirectoryPaths(dropDirectory)
    expect(listing.paths).toEqual([path.join(dropDirectory, 'after-restart.gpx')])
  })

  it('refuses to save a folder the operator never chose, so the renderer cannot widen file access', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-profile-'))
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-elsewhere-'))
    directories.push(userDataPath, elsewhere)
    await mkdir(path.join(elsewhere, 'nested'))

    const run = startAppRun(userDataPath, null)
    await expect(run.bridge.saveWatchedGpxFolders({ missionId: 'mission-1', paths: [elsewhere] }))
      .rejects.toThrow(/not under an allowed/u)
    const afterRestart = startAppRun(userDataPath, null)
    await expect(afterRestart.bridge.loadWatchedGpxFolders('mission-1')).resolves.toEqual({ paths: [] })
  })

  it('logs a structured warning for every failed load or save, without folder paths [DON-337 review]', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-profile-'))
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-elsewhere-'))
    directories.push(userDataPath, elsewhere)
    const logged: unknown[] = []
    const run = startAppRun(userDataPath, null, logged)
    await expect(run.bridge.saveWatchedGpxFolders({ missionId: 'mission-1', paths: [elsewhere] })).rejects.toThrow()
    await writeFile(path.join(userDataPath, 'gpx-watched-folders.json'), '{broken', 'utf8')
    await expect(run.bridge.loadWatchedGpxFolders('mission-1')).rejects.toThrow(/could not be read/u)
    expect(logged).toEqual([
      { level: 'warn', event: 'gpx_watched_folders_save_failed', fields: { folderCount: 1, reason: expect.stringMatching(/not under an allowed/u) } },
      { level: 'warn', event: 'gpx_watched_folders_load_failed', fields: { reason: expect.stringMatching(/damaged/u) } },
    ])
    expect(JSON.stringify(logged)).not.toContain(elsewhere)
  })

  it('rejects malformed requests in the preload before they reach the main process', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-profile-'))
    directories.push(userDataPath)
    const run = startAppRun(userDataPath, null)
    expect(() => run.bridge.saveWatchedGpxFolders({ missionId: 'mission-1', paths: 'nope' })).toThrow(/invalid/u)
    expect(() => run.bridge.saveWatchedGpxFolders({ missionId: '', paths: [] })).toThrow(/Mission id is invalid/u)
    expect(() => run.bridge.loadWatchedGpxFolders('x'.repeat(201))).toThrow(/Mission id is invalid/u)
  })

  it('tells the operator when the list saved but its backup copy could not be updated [review round 3]', async () => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-profile-'))
    const dropDirectory = await mkdtemp(path.join(tmpdir(), 'sartracker-watch-drop-'))
    directories.push(userDataPath, dropDirectory)
    const logged: unknown[] = []
    const { bridge } = startAppRun(userDataPath, dropDirectory, logged)
    await bridge.saveWatchedGpxFolders({ missionId: 'mission-1', paths: [] })
    // The backup copy can no longer be replaced: a non-empty folder stands in its place.
    const backupPath = path.join(userDataPath, 'gpx-watched-folders.backup.json')
    await rm(backupPath)
    await mkdir(path.join(backupPath, 'blocker'), { recursive: true })

    // The real adapter and runtime, over the real preload, handlers and store.
    vi.stubGlobal('sartrackerElectron', bridge)
    let latest: GpxRuntimeState | null = null
    const runtime = await startGpxRuntime({
      gpxStore: {
        listGpxImports: vi.fn().mockResolvedValue([]),
        upsertGpxImport: vi.fn(),
        deleteGpxImport: vi.fn(),
        importGpxEvidencePaths: vi.fn(async () => ({ imports: [], dispatchDurationMs: 1 })),
      },
      watchSource: { listDirectoryFiles: vi.fn(), listWatchedDirectoryPaths: vi.fn(async () => ({ paths: [], omittedCount: 0 })) },
      watchedFolderStore: createElectronGpxWatchedFolderStore(),
      applyRuntime: (state) => { latest = state },
    })
    await runtime.refreshMission('mission-1')
    await expect(bridge.chooseGpxDirectoryPath()).resolves.toBe(dropDirectory)
    await runtime.addWatchedDirectory(dropDirectory)

    const state = latest as GpxRuntimeState | null
    expect(state?.watchedDirectories).toEqual([dropDirectory])
    expect(state?.watchNotice?.tone).toBe('problem')
    expect(state?.watchNotice?.message).toMatch(/^The watched-folder list was saved, but its backup copy could not be updated: .+ The folder will still be watched after a restart\. Check the disk and free space; the backup is retried on the next change\.$/u)
    await expect(readFile(path.join(userDataPath, 'gpx-watched-folders.json'), 'utf8')).resolves.toContain(JSON.stringify(dropDirectory))
    expect(logged).toContainEqual({ level: 'warn', event: 'gpx_watched_folders_backup_failed', fields: { folderCount: 1, reason: expect.any(String) } })
    expect(JSON.stringify(logged)).not.toContain(dropDirectory)
  })
})
