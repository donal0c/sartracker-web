import { describe, expect, it, vi } from 'vitest'

import {
  startGpxRuntime,
  type GpxRuntimeState,
  type GpxWatchedFolderStoreBoundary,
} from '../../src/features/gpx/start-gpx-runtime'

/** An in-memory stand-in for the main-process store, shared across "restarts". */
function createSavedWatches(initial: Record<string, readonly string[]> = {}) {
  const saved = new Map<string, readonly string[]>(Object.entries(initial))
  const store: GpxWatchedFolderStoreBoundary = {
    loadWatchedFolders: vi.fn(async (missionId: string) => ({ paths: saved.get(missionId) ?? [], warning: null })),
    saveWatchedFolders: vi.fn(async (missionId: string, paths: readonly string[]) => {
      saved.set(missionId, [...paths])
      return { backupWarning: null }
    }),
  }
  return { saved, store }
}

async function startRuntime(options: {
  readonly listGpxImports?: ReturnType<typeof vi.fn>
  readonly scanAreaTree?: (mission: string, root: string) => Promise<{ paths: readonly string[]; warning?: string }>
  readonly watchedFolderStore?: GpxWatchedFolderStoreBoundary
  readonly listWatchedDirectoryPaths?: (path: string) => Promise<{ paths: readonly string[]; omittedCount: number }>
  readonly importGpxEvidencePaths?: ReturnType<typeof vi.fn>
}) {
  let latest: GpxRuntimeState | null = null
  const importGpxEvidencePaths = options.importGpxEvidencePaths
    ?? vi.fn(async (input: { readonly paths: readonly string[] }) => ({
      imports: input.paths.map((path) => ({ id: `gpx:${path}` })),
      dispatchDurationMs: 1,
    }))
  const controller = await startGpxRuntime({
    gpxStore: {
      listGpxImports: options.listGpxImports ?? vi.fn().mockResolvedValue([]),
      upsertGpxImport: vi.fn(),
      deleteGpxImport: vi.fn(),
      importGpxEvidencePaths,
    },
    watchSource: {
      ...(options.scanAreaTree ? { scanAreaTree: options.scanAreaTree } : {}),
      listDirectoryFiles: vi.fn(),
      listWatchedDirectoryPaths: options.listWatchedDirectoryPaths
        ?? vi.fn(async () => ({ paths: [], omittedCount: 0 })),
    },
    ...(options.watchedFolderStore !== undefined ? { watchedFolderStore: options.watchedFolderStore } : {}),
    applyRuntime: (runtime) => { latest = runtime },
  })
  return { controller, importGpxEvidencePaths, state: () => latest as GpxRuntimeState | null }
}

describe('watched GPX folders survive a restart [DON-337]', () => {
  it('clears the drive check error on a successful local read after the last watch is removed', async () => {
    const { store } = createSavedWatches({ m: ['/a'] })
    const readGpxSources = vi.fn().mockResolvedValueOnce({ version: '1', missingGpxIds: ['a'], gpxSourceWarning: 'Missing.' })
      .mockRejectedValueOnce(new Error('Drive removed')).mockResolvedValue({ version: '1' })
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    await controller.rescanWatchedDirectories()
    expect(state()?.gpxSourceWarning).toContain('Drive removed')
    controller.removeWatchedDirectory('/a')
    await vi.waitFor(() => expect(readGpxSources).toHaveBeenCalledTimes(3))
    expect(state()?.gpxSourceWarning).toBe('Missing.')
    expect(state()?.missingGpxIds).toEqual(['a'])
  })

  it('keeps the session copy and clears only a transient source error when status has not changed', async () => {
    const { store } = createSavedWatches({ m: ['/a'] })
    const readGpxSources = vi.fn().mockResolvedValueOnce({ version: '1', statusUnavailable: true, missingGpxIds: [],
      gpxSourceWarning: 'Newer release required.' }).mockRejectedValueOnce(new Error('Drive removed'))
      .mockResolvedValue({ version: '1' })
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    await controller.selectTracks!('m', [], [], ['a'])
    await controller.rescanWatchedDirectories()
    expect(state()?.gpxSourceWarning).toContain('Drive removed')
    const receipt = await controller.rescanWatchedDirectories(undefined, 'manual')
    expect(state()?.savedCopies).toEqual(['a'])
    expect(state()?.gpxSourceWarning).toBe('Newer release required.')
    expect(receipt.areaIncomplete).toBeFalsy()
    expect(receipt.outcome).toBe('empty')
  })

  it('reports the confirmed folder independently while another folder still needs a decision', async () => {
    const { store } = createSavedWatches({ m: ['/a', '/b'] })
    const a = { root: '/a', identity: 'a' }, b = { root: '/b', identity: 'b' }
    const readGpxSources = vi.fn().mockResolvedValueOnce({ version: '1', unconfirmedGpxFolders: [a,b] })
      .mockResolvedValue({ version: '2', unconfirmedGpxFolders: [b], missingGpxIds: ['lost'] })
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    const confirmed = await controller.rescanWatchedDirectories(undefined, 'manual', 'a')
    expect(confirmed.outcome).toBe('empty')
    expect(confirmed.areaIncomplete).toBeFalsy()
    expect(state()?.unconfirmedGpxFolders).toEqual([b])
    expect(state()?.missingGpxIds).toEqual(['lost'])
    expect((await controller.rescanWatchedDirectories(undefined, 'manual')).areaIncomplete).toBeFalsy()
  })

  it('opens the saved snapshot immediately even when the automatic drive scan wins the startup race', async () => {
    const { store } = createSavedWatches({ m: ['/drop'] })
    let finish!: () => void
    const readGpxSources = vi.fn((_id, complete) => complete ? new Promise(resolve => {
      finish = () => resolve({ version: 'b', missingGpxIds: ['lost'] })
    }) : Promise.resolve({ version: 'a', gpxSources: {}, missingGpxIds: [] }))
    let release!: () => void
    const listGpxImports = vi.fn(() => new Promise(resolve => { release = () => resolve([]) }))
    const { controller, state } = await startRuntime({ listGpxImports, watchedFolderStore: Object.assign(store, { readGpxSources }) })
    let opened = false
    const opening = controller.refreshMission('m').then(() => { opened = true })
    await vi.waitFor(() => expect(state()?.watchResumePending).toBe(true))
    const disk = controller.resumeWatchedDirectories()
    await vi.waitFor(() => expect(finish).toBeDefined())
    release()
    try {
      await vi.waitFor(() => expect(opened).toBe(true), { timeout: 200 })
      expect(state()?.gpxSources).toEqual({})
    } finally { finish(); await Promise.all([opening, disk]) }
    expect(state()?.missingGpxIds).toEqual(['lost'])
  })

  it('keeps recovery controls but rejects stale source proof when a pending scan fails [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/drop'] })
    const readGpxSources = vi.fn().mockResolvedValue({ version: 'a', gpxSources: {}, missingGpxIds: ['lost'] })
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    const pendingGpxMove = { token: 't', root: '/drop', source: '/drop/a.gpx', target: '/drop/A/a.gpx' }
    readGpxSources.mockResolvedValue({ version: '', pendingGpxMove, sourceReadError: 'GPX watches changed. Move incomplete.' })
    await expect(controller.rescanWatchedDirectories()).resolves.toMatchObject({ outcome: 'failed' })
    expect(state()?.gpxSources).toBeUndefined()
    expect(state()?.pendingGpxMove).toEqual(pendingGpxMove)
    expect(state()?.gpxSourceWarning).toContain('watches changed')
    expect(state()?.missingGpxIds).toEqual(['lost'])
    readGpxSources.mockResolvedValue({ version: 'a', gpxSources: {}, missingGpxIds: ['lost'], pendingGpxMove: null })
    await controller.rescanWatchedDirectories()
    expect(state()?.gpxSources).toEqual({})
    expect(state()?.pendingGpxMove).toBeNull()
  })

  it('keeps the newer-release explanation without instructing the operator to retry a scan', async () => {
    const { store } = createSavedWatches()
    const readGpxSources = vi.fn().mockRejectedValue(new Error('GPX source status requires a newer release.'))
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    expect(state()?.gpxSourceWarning).toContain('newer release')
    expect(state()?.gpxSourceWarning).not.toMatch(/rescan/i)
  })

  it('does not let a presentation refresh cancel an in-flight complete presence scan', async () => {
    const { store } = createSavedWatches({ m: ['/drop'] })
    let finish!: () => void
    const readGpxSources = vi.fn().mockResolvedValue({ version: 'a', missingGpxIds: [] })
    const { controller, state } = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }) })
    await controller.refreshMission('m')
    readGpxSources.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ version: 'b', missingGpxIds: ['lost'] })
    }))
    const scan = controller.rescanWatchedDirectories()
    await vi.waitFor(() => expect(finish).toBeDefined())
    readGpxSources.mockResolvedValue({ version: 'b', missingGpxIds: ['lost'] })
    let opened = false
    const refresh = controller.refreshMission('m').then(() => { opened = true })
    try { await vi.waitFor(() => expect(opened).toBe(true), { timeout: 200 }) } finally { finish() }
    expect(await scan).toMatchObject({ outcome: 'empty' })
    await refresh
    expect(state()?.missingGpxIds).toEqual(['lost'])
  })

  it('only confirms absences after every watched location succeeds and drops late mission results [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/drop', '/other'] })
    const readGpxSources = vi.fn().mockResolvedValue({ version: 'a', gpxSources: {}, missingGpxIds: [], returnedRetiredGpxIds: [] })
    const listing = vi.fn().mockResolvedValue({ paths: [], omittedCount: 0 })
    const runtime = await startRuntime({ watchedFolderStore: Object.assign(store, { readGpxSources }), listWatchedDirectoryPaths: listing })
    await runtime.controller.refreshMission('m')
    expect(runtime.state()?.missingGpxIds).toEqual([])
    listing.mockResolvedValueOnce({ paths: [], omittedCount: 1 })
    await runtime.controller.resumeWatchedDirectories()
    listing.mockRejectedValueOnce(new Error('Disconnected'))
    await runtime.controller.rescanWatchedDirectories()
    expect(readGpxSources.mock.calls.some(([, complete]) => complete)).toBe(false)
    readGpxSources.mockResolvedValueOnce({ version: 'b', gpxSources: {}, missingGpxIds: ['one'], returnedRetiredGpxIds: [] })
    await runtime.controller.rescanWatchedDirectories()
    expect(readGpxSources.mock.calls.at(-1)?.[1]).toBe(true)
    expect(runtime.state()?.missingGpxIds).toEqual(['one'])
    const prior = runtime.state()?.missingGpxIds
    readGpxSources.mockResolvedValueOnce({ version: 'b' })
    await runtime.controller.rescanWatchedDirectories()
    expect(runtime.state()?.missingGpxIds).toBe(prior)
    readGpxSources.mockRejectedValueOnce(new Error('Drive changed'))
    await runtime.controller.rescanWatchedDirectories()
    expect(runtime.state()?.missingGpxIds).toBe(prior)
    expect(runtime.state()?.gpxSourceWarning).toContain('Drive changed')
    let finish!: () => void
    readGpxSources.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ version: 'c', gpxSources: {}, missingGpxIds: ['old'] })
    }))
    const held = runtime.controller.rescanWatchedDirectories()
    await vi.waitFor(() => expect(finish).toBeDefined())
    await runtime.controller.refreshMission('b')
    await runtime.controller.refreshMission('m')
    finish()
    await held
    expect(runtime.state()?.missingGpxIds).toEqual([])
  })

  it.each(['switch', 'reenable'])('keeps one tree read across %s and drops stale paths [DON-536]', async action => {
    const { store } = createSavedWatches()
    vi.mocked(store.loadWatchedFolders).mockResolvedValue({ paths: ['/drop'], areaRoot: '/drop', warning: null })
    let finish!: () => void
    const scanAreaTree = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ paths: ['/drop/A/stale.gpx'] })
    })).mockResolvedValue({ paths: ['/drop/A/current.gpx'] })
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    const held = runtime.controller.resumeWatchedDirectories()
    await vi.waitFor(() => expect(finish).toBeDefined())
    if (action === 'switch') await runtime.controller.refreshMission('other')
    else {
      await runtime.controller.setAreaRoot!(null)
      await runtime.controller.setAreaRoot!('/drop')
    }
    const next = runtime.controller.resumeWatchedDirectories()
    const calls = scanAreaTree.mock.calls.length
    finish()
    await expect(held).resolves.toMatchObject({ outcome: 'stale' })
    expect(calls).toBe(1)
    await expect(next).resolves.toMatchObject({ outcome: 'refused' })
    expect(runtime.importGpxEvidencePaths).not.toHaveBeenCalled()
    await runtime.controller.rescanWatchedDirectories()
    expect(runtime.importGpxEvidencePaths).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      missionId: action === 'switch' ? 'other' : 'm', paths: ['/drop/A/current.gpx'],
    }))
  })

  it('propagates refusal if a manual import starts while a tree read is in flight [DON-536]', async () => {
    const { store } = createSavedWatches()
    vi.mocked(store.loadWatchedFolders).mockResolvedValue({ paths: ['/drop'], areaRoot: '/drop', warning: null })
    let finishScan!: () => void
    let finishImport!: () => void
    const scanAreaTree = vi.fn(() => new Promise<{ paths: string[] }>(resolve => {
      finishScan = () => resolve({ paths: ['/drop/A/held.gpx'] })
    }))
    const worker = vi.fn(() => new Promise(resolve => { finishImport = () => resolve({ imports: [] }) }))
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree, importGpxEvidencePaths: worker })
    await runtime.controller.refreshMission('m')
    const scan = runtime.controller.rescanWatchedDirectories(undefined, 'manual')
    const manual = runtime.controller.importPaths(['/other.gpx'])
    finishScan()
    await expect(scan).resolves.toMatchObject({ outcome: 'refused', imports: [] })
    expect(runtime.state()?.areaScanWarning).toMatch(/busy/i)
    expect(worker).toHaveBeenCalledTimes(1)
    finishImport()
    await manual
    expect(runtime.state()?.areaScanWarning).toMatch(/busy/i)
  })

  it('keeps a recovered scope warning through unrelated saves until explicitly resolved [DON-536]', async () => {
    const { store } = createSavedWatches()
    vi.mocked(store.loadWatchedFolders).mockResolvedValue({ paths: ['/drop'], warning: null, pendingAreaRoot: '/drop' })
    const scanAreaTree = vi.fn()
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    await runtime.controller.resumeWatchedDirectories()
    await runtime.controller.addWatchedDirectory('/other')
    expect(scanAreaTree).not.toHaveBeenCalled()
    expect(runtime.state()?.areaScanWarning).toContain('/drop')
    await runtime.controller.setAreaRoot!(null)
    expect(runtime.state()?.areaScanWarning).toBeNull()
    expect(runtime.state()?.pendingAreaRoot).toBeNull()
  })

  it.each(['disable', 'remove'])('stops after the admitted chunk on %s and frees the importer [DON-536]', async action => {
    const { store } = createSavedWatches({ m: ['/drop'] })
    let finish!: () => void
    const worker = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ imports: [{ id: 'admitted' }] })
    })).mockResolvedValue({ imports: [] })
    const scanAreaTree = vi.fn().mockResolvedValue({ paths: Array.from({ length: 201 }, (_, i) => '/drop/A/' + i + '.gpx') })
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree, importGpxEvidencePaths: worker })
    await runtime.controller.refreshMission('m')
    await runtime.controller.setAreaRoot!('/drop')
    const publish = vi.fn()
    const scan = runtime.controller.rescanWatchedDirectories(publish)
    await vi.waitFor(() => expect(finish).toBeDefined())
    if (action === 'remove') runtime.controller.removeWatchedDirectory('/drop')
    else await runtime.controller.setAreaRoot!(null)
    finish()
    await expect(scan).resolves.toMatchObject({ outcome: 'stale' })
    expect(worker).toHaveBeenCalledOnce()
    expect(publish).not.toHaveBeenCalled()
    expect(runtime.state()?.importing).toBe(false)
    expect(runtime.state()?.error).toMatch(/stopped/i)
  })

  it('does not overlap tree scans when another watch is listed first [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/other', '/drop'] })
    let finish!: () => void
    const scanAreaTree = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ paths: [] })
    })).mockResolvedValue({ paths: [] })
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    await runtime.controller.setAreaRoot!('/drop')
    const first = runtime.controller.rescanWatchedDirectories()
    const second = runtime.controller.rescanWatchedDirectories(undefined, 'manual')
    await vi.waitFor(() => expect(finish).toBeDefined())
    finish()
    await first
    await expect(second).resolves.toMatchObject({ outcome: 'refused' })
    expect(scanAreaTree).toHaveBeenCalledOnce()
  })

  it('restores a pending area scan and keeps an unrelated watch change in sync while enabling [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/drop'] })
    let finish!: () => void
    vi.mocked(store.saveWatchedFolders).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ backupWarning: null })
    }))
    const scanAreaTree = vi.fn().mockResolvedValue({ paths: [] })
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    const save = runtime.controller.setAreaRoot!('/drop')
    await vi.waitFor(() => expect(finish).toBeDefined())
    const add = runtime.controller.addWatchedDirectory('/unrelated')
    finish()
    await Promise.all([save, add])
    expect(runtime.state()?.areaRoot).toBe('/drop')
    expect(runtime.state()?.watchedDirectories).toEqual(['/drop', '/unrelated'])
    expect(runtime.state()?.areaScanWarning).toContain('pending')
    await runtime.controller.resumeWatchedDirectories()
    expect(scanAreaTree).toHaveBeenCalledOnce()
  })

  it('only expands a confirmed watch and keeps incomplete scan warnings until the tree succeeds [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/drop', '/other'] })
    const scanAreaTree = vi.fn().mockResolvedValueOnce({ paths: ['/drop/SA1/a.gpx'], warning: 'Incomplete links' })
      .mockRejectedValueOnce(new Error('Drive removed'))
      .mockResolvedValue({ paths: ['/drop/SA1/month/b.gpx'] })
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    await runtime.controller.resumeWatchedDirectories()
    expect(scanAreaTree).not.toHaveBeenCalled()
    await runtime.controller.setAreaRoot!('/drop')
    expect(runtime.state()?.areaRoot).toBe('/drop')
    expect(store.saveWatchedFolders).toHaveBeenCalledWith('m', ['/drop', '/other'], '/drop')
    const result = await runtime.controller.rescanWatchedDirectories()
    expect(runtime.state()?.areaScanWarning).toContain('Incomplete links')
    expect(result.failures).toBeUndefined()
    expect(result).toHaveProperty('areaIncomplete', true)
    expect(runtime.importGpxEvidencePaths).toHaveBeenCalledWith({
      missionId: 'm', paths: ['/drop/SA1/a.gpx'], skipRetiredSources: true, areaScan: true,
    })
    await runtime.controller.rescanWatchedDirectories()
    expect(runtime.state()?.areaScanWarning).toContain('Drive removed')
    await expect(runtime.controller.addWatchedDirectory('/drop/SA1')).rejects.toThrow(/already included/i)
    await runtime.controller.rescanWatchedDirectories()
    expect(runtime.state()?.areaScanWarning).toBeNull()
    expect(runtime.importGpxEvidencePaths).toHaveBeenCalledWith({
      missionId: 'm', paths: ['/drop/SA1/month/b.gpx'], skipRetiredSources: true, areaScan: true,
    })
    await runtime.controller.setAreaRoot!(null)
    await runtime.controller.rescanWatchedDirectories()
    expect(scanAreaTree).toHaveBeenCalledTimes(3)
  })

  it('refuses overlap, an unsaved scope or an old scan after stopping or switching [DON-536]', async () => {
    const { store } = createSavedWatches({ m: ['/drop', '/drop/SA1'] })
    let finish!: (paths: { paths: string[] }) => void
    const scanAreaTree = vi.fn(() => new Promise<{ paths: string[] }>(resolve => { finish = resolve }))
    const runtime = await startRuntime({ watchedFolderStore: store, scanAreaTree })
    await runtime.controller.refreshMission('m')
    await expect(runtime.controller.setAreaRoot!('/drop')).rejects.toThrow(/separate watch/i)
    runtime.controller.removeWatchedDirectory('/drop/SA1')
    await runtime.controller.setAreaRoot!('/drop')
    const held = runtime.controller.rescanWatchedDirectories()
    await expect(runtime.controller.rescanWatchedDirectories()).resolves.toMatchObject({ outcome: 'refused' })
    await runtime.controller.setAreaRoot!(null)
    finish({ paths: ['/drop/SA1/a.gpx'] })
    await expect(held).resolves.toMatchObject({ outcome: 'stale' })
    expect(runtime.importGpxEvidencePaths).not.toHaveBeenCalled()
    vi.mocked(store.saveWatchedFolders).mockRejectedValueOnce(new Error('Disk full'))
    await expect(runtime.controller.setAreaRoot!('/drop')).rejects.toThrow(/disk full/i)
    expect(runtime.state()?.areaRoot).toBeNull()
  })

  it('saves a new watch for the mission and restores it when the mission opens after a restart', async () => {
    const { saved, store } = createSavedWatches()
    const before = await startRuntime({ watchedFolderStore: store })
    await before.controller.refreshMission('mission-1')
    await before.controller.addWatchedDirectory('/field/drop')
    expect(saved.get('mission-1')).toEqual(['/field/drop'])

    // Restart: a new runtime with the same saved list and a new file in the folder.
    const after = await startRuntime({
      watchedFolderStore: store,
      listWatchedDirectoryPaths: vi.fn(async () => ({ paths: ['/field/drop/new.gpx'], omittedCount: 0 })),
    })
    await after.controller.refreshMission('mission-1')
    expect(after.state()?.watchedDirectories).toEqual(['/field/drop'])
    expect(after.state()?.watchNotice).toEqual({
      tone: 'resumed',
      message: 'Resumed watching 1 folder saved for this mission. New GPX files there will import automatically.',
    })
    expect(after.state()?.watchResumePending).toBe(true)

    // The bridge scans the resumed watch once; the new file imports.
    await expect(after.controller.resumeWatchedDirectories()).resolves.toMatchObject({ outcome: 'imported' })
    expect(after.importGpxEvidencePaths).toHaveBeenCalledWith({
      missionId: 'mission-1',
      paths: ['/field/drop/new.gpx'],
      skipRetiredSources: true,
    })
    expect(after.state()?.watchResumePending).toBe(false)
    // A second resume call does nothing.
    await expect(after.controller.resumeWatchedDirectories()).resolves.toEqual({ outcome: 'empty', imports: [] })
  })

  it('keeps watches per mission: another mission opens with none', async () => {
    const { store } = createSavedWatches({ 'mission-1': ['/field/drop'] })
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-2')
    expect(runtime.state()?.watchedDirectories).toEqual([])
    expect(runtime.state()?.watchNotice).toBeNull()
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/drop'])
  })

  it('forgets a removed watch so it does not come back after a restart', async () => {
    const { saved, store } = createSavedWatches({ 'mission-1': ['/field/a', '/field/b'] })
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    runtime.controller.removeWatchedDirectory('/field/a')
    await vi.waitFor(() => expect(saved.get('mission-1')).toEqual(['/field/b']))
  })

  it('says plainly when a resumed folder cannot be opened, and keeps it listed', async () => {
    const { store } = createSavedWatches({ 'mission-1': ['/media/usb/drop'] })
    const runtime = await startRuntime({
      watchedFolderStore: store,
      listWatchedDirectoryPaths: vi.fn(async () => {
        throw new Error("Error invoking remote method 'sartracker:list-watched-gpx-directory-paths': Error: GPX watch directory was not found: /media/usb/drop")
      }),
    })
    await runtime.controller.refreshMission('mission-1')
    await expect(runtime.controller.resumeWatchedDirectories()).resolves.toMatchObject({ outcome: 'failed' })
    expect(runtime.state()?.watchedDirectories).toEqual(['/media/usb/drop'])
    expect(runtime.state()?.error).toBe(
      'Watched folder /media/usb/drop could not be opened: GPX watch directory was not found: /media/usb/drop. New GPX files there are not being imported. Reconnect the folder or drive and press Rescan Watches, or remove it from Watched Folders.',
    )
  })

  it('warns that nothing is watched when the saved list cannot be loaded', async () => {
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockRejectedValue(new Error(
        "Error invoking remote method 'sartracker:load-watched-gpx-folders': Error: Saved watched GPX folders could not be read: the file is damaged.",
      )),
      saveWatchedFolders: vi.fn().mockResolvedValue({ backupWarning: null }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual([])
    expect(runtime.state()?.watchNotice).toEqual({
      tone: 'problem',
      message: 'Watched folders saved for this mission could not be loaded, so none are being watched: Saved watched GPX folders could not be read: the file is damaged. Add them again with Watch Folder.',
    })
    // A later successful save clears the warning.
    await runtime.controller.addWatchedDirectory('/field/drop')
    expect(runtime.state()?.watchNotice).toBeNull()
  })

  it('warns that a new watch will be forgotten after a restart when it cannot be saved', async () => {
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockResolvedValue({ paths: [], warning: null }),
      saveWatchedFolders: vi.fn().mockRejectedValue(new Error('Disk full.')),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    await runtime.controller.addWatchedDirectory('/field/drop')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/drop'])
    expect(runtime.state()?.watchNotice).toEqual({
      tone: 'problem',
      message: 'The watched folder list could not be saved: Disk full. The folder is watched now but will be forgotten after a restart; choose it again with Watch Folder to retry saving.',
    })
  })

  it('does not apply saved watches that arrive after the mission changed', async () => {
    let releaseLoad: (paths: readonly string[]) => void = () => undefined
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockImplementationOnce(() => new Promise((resolve) => { releaseLoad = (paths) => resolve({ paths, warning: null }) }))
        .mockResolvedValue({ paths: [], warning: null }),
      saveWatchedFolders: vi.fn().mockResolvedValue({ backupWarning: null }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    const first = runtime.controller.refreshMission('mission-1')
    await runtime.controller.refreshMission('mission-2')
    releaseLoad(['/field/mission-1-only'])
    await first
    expect(runtime.state()?.activeMissionId).toBe('mission-2')
    expect(runtime.state()?.watchedDirectories).toEqual([])
  })

  it('saves the restored folders too when a folder is added while restoration is still loading [review]', async () => {
    const saved = new Map<string, readonly string[]>([['mission-1', ['/field/a']]])
    let releaseLoad: () => void = () => undefined
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn(() => new Promise<{ paths: readonly string[]; warning: null }>((resolve) => {
        releaseLoad = () => resolve({ paths: saved.get('mission-1') ?? [], warning: null })
      })),
      saveWatchedFolders: vi.fn(async (missionId: string, paths: readonly string[]) => { saved.set(missionId, [...paths]); return { backupWarning: null } }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    const opening = runtime.controller.refreshMission('mission-1')
    await vi.waitFor(() => expect(store.loadWatchedFolders).toHaveBeenCalled())
    const adding = runtime.controller.addWatchedDirectory('/field/b')
    releaseLoad()
    await Promise.all([opening, adding])
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/a', '/field/b'])
    expect(saved.get('mission-1')).toEqual(['/field/a', '/field/b'])
  })

  it('retries the save when the operator chooses an already watched folder after a failed save [review]', async () => {
    const saved = new Map<string, readonly string[]>()
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockResolvedValue({ paths: [], warning: null }),
      saveWatchedFolders: vi.fn()
        .mockRejectedValueOnce(new Error('Disk full.'))
        .mockImplementation(async (missionId: string, paths: readonly string[]) => { saved.set(missionId, [...paths]); return { backupWarning: null } }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    await runtime.controller.addWatchedDirectory('/field/drop')
    expect(runtime.state()?.watchNotice?.tone).toBe('problem')
    await runtime.controller.addWatchedDirectory('/field/drop')
    expect(store.saveWatchedFolders).toHaveBeenCalledTimes(2)
    expect(saved.get('mission-1')).toEqual(['/field/drop'])
    expect(runtime.state()?.watchNotice).toBeNull()
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/drop'])
  })

  it('says when saved watches were restored from the backup copy [review]', async () => {
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockResolvedValue({
        paths: ['/field/drop'],
        warning: 'The saved watched-folder list was damaged or missing and was restored from its backup copy. Check the Watched Folders list.',
      }),
      saveWatchedFolders: vi.fn().mockResolvedValue({ backupWarning: null }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/drop'])
    expect(runtime.state()?.watchNotice).toEqual({
      tone: 'problem',
      message: 'Resumed watching 1 folder saved for this mission. New GPX files there will import automatically. The saved watched-folder list was damaged or missing and was restored from its backup copy. Check the Watched Folders list.',
    })
  })

  it('keeps edits queued before a mission switch for the mission they belong to [review round 2]', async () => {
    const saved = new Map<string, readonly string[]>([['mission-1', ['/field/a', '/field/b']]])
    let releaseFirstSave: () => void = () => undefined
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn(async (missionId: string) => ({ paths: saved.get(missionId) ?? [], warning: null })),
      saveWatchedFolders: vi.fn()
        .mockImplementationOnce((missionId: string, paths: readonly string[]) => new Promise<{ backupWarning: null }>((resolve) => {
          releaseFirstSave = () => { saved.set(missionId, [...paths]); resolve({ backupWarning: null }) }
        }))
        .mockImplementation(async (missionId: string, paths: readonly string[]) => { saved.set(missionId, [...paths]); return { backupWarning: null } }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    const adding = runtime.controller.addWatchedDirectory('/field/c')
    await vi.waitFor(() => expect(store.saveWatchedFolders).toHaveBeenCalledTimes(1))
    // The removal is queued behind the held save, then the operator switches mission.
    runtime.controller.removeWatchedDirectory('/field/a')
    await runtime.controller.refreshMission('mission-2')
    releaseFirstSave()
    await adding
    await vi.waitFor(() => expect(saved.get('mission-1')).toEqual(['/field/b', '/field/c']))
    expect(runtime.state()?.watchedDirectories).toEqual([])

    // Reopening mission 1 does not bring the removed folder back.
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/b', '/field/c'])
    expect(saved.get('mission-2')).toBeUndefined()
  })

  it('shows a save that failed after the switch when that mission opens again [review round 2]', async () => {
    let failFirstSave: () => void = () => undefined
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn().mockResolvedValue({ paths: [], warning: null }),
      saveWatchedFolders: vi.fn()
        .mockImplementationOnce(() => new Promise<{ backupWarning: null }>((_resolve, reject) => { failFirstSave = () => reject(new Error('Disk full.')) }))
        .mockResolvedValue({ backupWarning: null }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    const adding = runtime.controller.addWatchedDirectory('/field/drop')
    await vi.waitFor(() => expect(store.saveWatchedFolders).toHaveBeenCalledTimes(1))
    await runtime.controller.refreshMission('mission-2')
    failFirstSave()
    await adding
    // Not shown on mission 2, which it does not concern.
    expect(runtime.state()?.watchNotice).toBeNull()
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/drop'])
    expect(runtime.state()?.watchNotice).toEqual({
      tone: 'problem',
      message: 'The watched folder list could not be saved: Disk full. The folder is watched now but will be forgotten after a restart; choose it again with Watch Folder to retry saving.',
    })
  })

  it('shows a backup warning that arrived after the switch when that mission reopens, until a backup succeeds [review round 4]', async () => {
    const saved = new Map<string, readonly string[]>([['mission-1', ['/field/a']]])
    let finishFirstSave: () => void = () => undefined
    const backupWarning = 'The watched-folder list was saved, but its backup copy could not be updated: EISDIR.'
    const store: GpxWatchedFolderStoreBoundary = {
      loadWatchedFolders: vi.fn(async (missionId: string) => ({ paths: saved.get(missionId) ?? [], warning: null })),
      saveWatchedFolders: vi.fn()
        .mockImplementationOnce((missionId: string, paths: readonly string[]) => new Promise<{ backupWarning: string }>((resolve) => {
          finishFirstSave = () => { saved.set(missionId, [...paths]); resolve({ backupWarning }) }
        }))
        .mockImplementation(async (missionId: string, paths: readonly string[]) => {
          saved.set(missionId, [...paths])
          return { backupWarning: null }
        }),
    }
    const runtime = await startRuntime({ watchedFolderStore: store })
    await runtime.controller.refreshMission('mission-1')
    const adding = runtime.controller.addWatchedDirectory('/field/b')
    await vi.waitFor(() => expect(store.saveWatchedFolders).toHaveBeenCalledTimes(1))
    await runtime.controller.refreshMission('mission-2')
    finishFirstSave()
    await adding
    expect(runtime.state()?.watchNotice).toBeNull()

    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchedDirectories).toEqual(['/field/a', '/field/b'])
    expect(runtime.state()?.watchNotice).toEqual({
      tone: 'problem',
      message: 'Resumed watching 2 folders saved for this mission. New GPX files there will import automatically. The watched-folder list was saved, but its backup copy could not be updated: EISDIR. The folder will still be watched after a restart. Check the disk and free space; the backup is retried on the next change.',
    })

    // A later save that updates the backup clears it, now and on the next reopen.
    runtime.controller.removeWatchedDirectory('/field/b')
    await vi.waitFor(() => expect(runtime.state()?.watchNotice).toBeNull())
    await runtime.controller.refreshMission('mission-2')
    await runtime.controller.refreshMission('mission-1')
    expect(runtime.state()?.watchNotice?.tone).toBe('resumed')
  })
})
