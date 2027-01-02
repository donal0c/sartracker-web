// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GpxImportPanel } from '../../src/components/gpx-import-panel'
import { applyGpxController, applyGpxRuntime, beginGpxAction, recordGpxActionResult, useGpxStore } from '../../src/features/gpx/gpx-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { startGpxRuntime, type GpxImportOperationResult, type GpxRuntimeController } from '../../src/features/gpx/start-gpx-runtime'

const source = vi.hoisted(() => ({ chooseFilePaths: vi.fn(), chooseDirectoryPath: vi.fn(), listDirectoryPaths: vi.fn(),
  areaFolders: { list: vi.fn(), create: vi.fn(), check: vi.fn(), preview: vi.fn(), move: vi.fn() } }))
vi.mock('../../src/infrastructure/gpx-import-source/desktop-gpx-import-source', () => ({ createDesktopGpxImportSource: () => source }))
vi.mock('../../src/lib/desktop-runtime', () => ({ isElectronRuntimeAvailable: () => true }))
vi.mock('../../src/lib/tauri-runtime', () => ({ isTauriRuntimeAvailable: () => false }))

describe('GPX operator action results [DON-274]', () => {
  let host: HTMLDivElement
  let root: Root
  /** What the browser draws at the middle of the result line; jsdom has no layout of its own. */
  let onScreen: () => Element | null
  beforeEach(() => {
    vi.clearAllMocks()
    onScreen = statusLine
    document.elementFromPoint = () => onScreen()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useGpxStore.setState({ activeMissionId: 'mission-a', imports: [], outings: [], watchedDirectories: ['/tracks'], areaRoot: null, areaScanWarning: null,
      importIssues: [], importPageNumber: 1, hasMoreImports: false, loadingMoreImports: false,
      hasMoreImportIssues: false, importing: false, loading: false, error: null, controller: null, refusedChanges: [], actionResults: [] })
    useMissionStore.setState({ currentMission: null, phase: 'active' })
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  it('keeps recovery accessible after stopping all watches and requires a separate recorded decision [DON-536]', async () => {
    const refreshMission = vi.fn()
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { refreshMission } as unknown as GpxRuntimeController, watchedDirectories: [],
      pendingGpxMove: { token: 'challenge', source: '/tracks/A.gpx', target: '/tracks/SA1/A.gpx',
        root: '/tracks', holding: '/tracks/.sar-gpx-folder/original' } })
    source.areaFolders.move.mockResolvedValue({ token: 'challenge', target: '/tracks/SA1/A.gpx' })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    expect(host.textContent).toContain('/tracks/.sar-gpx-folder/original')
    await click('gpx-move-defer')
    expect(source.areaFolders.move).not.toHaveBeenCalled()
    await click('gpx-move-defer-confirm')
    expect(source.areaFolders.move).toHaveBeenCalledExactlyOnceWith({ action: 'defer', missionId: 'mission-a', token: 'challenge' })
    expect(refreshMission).toHaveBeenCalledWith('mission-a')
    act(() => useGpxStore.setState({ pendingGpxMove: null }))
  })

  it('only moves a selected alias after suggestion, preview and explicit confirmation [DON-536]', async () => {
    const refreshMission = vi.fn()
    const track = { canonicalPath: '/tracks/Original.gpx', paths: ['/tracks/Original.gpx', '/tracks/SA1-Team.gpx'],
      missingPaths: [], retired: false, revision: 3, displayName: 'Team', outingId: null }
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { refreshMission } as unknown as GpxRuntimeController, areaRoot: '/tracks', gpxSources: { a: track } })
    source.areaFolders.list.mockResolvedValue({ names: ['SA10', 'SA1'], incomplete: false })
    source.areaFolders.move.mockResolvedValue({ token: 'challenge', target: '/tracks/SA1/SA1-Team.gpx' })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-list')
    const select = host.querySelector('[data-testid="gpx-move-source"]') as HTMLSelectElement
    for (const flags of [{ unchecked: true }, { pendingPaths: ['/tracks/Original.gpx'] }, { unverifiable: true }]) {
      act(() => useGpxStore.setState({ gpxSources: { a: { ...track, ...flags } } }))
      expect(select.options.length).toBe(1)
      expect(host.textContent).toMatch(/rescan/i)
    }
    act(() => useGpxStore.setState({ gpxSources: { a: track }, heldGpxIds: ['a'] }))
    expect(select.options.length).toBe(1)
    expect(host.textContent).toMatch(/rescan/i)
    act(() => useGpxStore.setState({ heldGpxIds: [], statusUnavailable: true }))
    expect(select.options.length).toBe(1)
    act(() => useGpxStore.setState({ statusUnavailable: false }))
    await act(async () => { select.value = '/tracks/SA1-Team.gpx'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(host.textContent).toContain('Suggest SA1')
    expect(host.textContent).not.toContain('Suggest SA10')
    await click('gpx-move-suggest')
    expect(source.areaFolders.move).not.toHaveBeenCalled()
    await click('gpx-move-preview')
    expect(source.areaFolders.move).toHaveBeenCalledExactlyOnceWith({ action: 'preview', missionId: 'mission-a',
      root: '/tracks', source: '/tracks/SA1-Team.gpx', folder: 'SA1', id: 'a', revision: 3 })
    await click('gpx-move-cancel')
    expect(source.areaFolders.move).toHaveBeenCalledTimes(1)
    await click('gpx-move-preview')
    await click('gpx-move-confirm')
    expect(source.areaFolders.move).toHaveBeenLastCalledWith({ action: 'confirm', missionId: 'mission-a', token: 'challenge' })
    expect(refreshMission).toHaveBeenCalledWith('mission-a')
    act(() => useGpxStore.setState({ gpxSources: {}, areaRoot: null }))
  })

  it.each([
    { title: 'offers a descriptive folder', file: '/tracks/SA1-eoc.gpx', names: ['SA1-Reeks', 'SA10', 'SA1X'], offer: 'SA1-Reeks' },
    { title: 'refuses plain and descriptive matches', file: '/tracks/SA1-eoc.gpx', names: ['SA1', 'SA1-Reeks'] },
    { title: 'counts the folder already holding the file', file: '/tracks/SA1-Reeks/SA1-eoc.gpx', names: ['SA1', 'SA1-Reeks'] },
    { title: 'refuses a partial folder list', file: '/tracks/SA1-eoc.gpx', names: ['SA1'], incomplete: true },
    { title: 'refuses when the watched folder already matches', watched: '/tracks/SA1', file: '/tracks/SA1/SA1-eoc.gpx', names: ['SA1-Reeks'] },
  ])('$title and keeps manual choice, preview and confirmation [DON-536]', async ({ file, names, incomplete = false, offer, watched = '/tracks' }) => {
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { refreshMission: vi.fn() } as unknown as GpxRuntimeController, watchedDirectories: [watched], areaRoot: watched, gpxSources: {
      a: { canonicalPath: file, paths: [file], missingPaths: [], retired: false, revision: 3, displayName: 'Team', outingId: null } } })
    source.areaFolders.list.mockResolvedValue({ names, incomplete })
    source.areaFolders.move.mockResolvedValue({ token: 'challenge', target: watched + '/' + names[0] + '/SA1-eoc.gpx' })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot(watched)
    await click('gpx-area-list')
    const choose = (id: string, value: string) => act(async () => {
      const select = host.querySelector('[data-testid="' + id + '"]') as HTMLSelectElement
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await choose('gpx-move-source', file)
    const target = host.querySelector('[data-testid="gpx-move-target"]') as HTMLSelectElement
    expect(target.value).toBe('*')
    const suggest = host.querySelector('[data-testid="gpx-move-suggest"]')
    expect(suggest?.textContent).toBe(offer && 'Suggest ' + offer + ' from file name')
    if (offer) await click('gpx-move-suggest')
    else await choose('gpx-move-target', names[0])
    expect(target.value).toBe(names[0])
    expect(source.areaFolders.move).not.toHaveBeenCalled()
    await click('gpx-move-preview')
    expect(source.areaFolders.move).toHaveBeenCalledExactlyOnceWith({ action: 'preview', missionId: 'mission-a',
      root: watched, source: file, folder: names[0], id: 'a', revision: 3 })
    await click('gpx-move-confirm')
    expect(source.areaFolders.move).toHaveBeenLastCalledWith({ action: 'confirm', missionId: 'mission-a', token: 'challenge' })
    act(() => useGpxStore.setState({ gpxSources: {}, areaRoot: null }))
  })

  it('keeps disk-sync warnings separate from the watch and result messages [DON-536]', () => {
    useGpxStore.setState({ gpxSourceWarning: 'A retired track returned. Choose Restore.', areaScanWarning: 'Check the drive' })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(host.textContent).toContain('A retired track returned. Choose Restore.')
    expect(host.textContent).toContain('Check the drive')
    act(() => useGpxStore.setState({ gpxSourceWarning: null }))
  })

  it('distinguishes a partial scope from an individual GPX file import failure [DON-536]', async () => {
    const rescanWatchedDirectories = vi.fn().mockResolvedValue({ outcome: 'empty', imports: [], areaIncomplete: true, unchangedCount: 4 })
    useGpxStore.setState({ controller: { rescanWatchedDirectories } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-rescan-watches')
    expect(status()).toContain('Area scan incomplete')
    expect(status()).not.toContain('could not import 1 GPX file')
    expect(status()).toContain('4 unchanged')
  })

  it('disables area changes on recovery and rejects a repeatedly clicked watch after controller replacement [DON-536]', async () => {
    let finish!: (name: string) => void
    const addWatchedDirectory = vi.fn()
    source.areaFolders.list.mockResolvedValue({ names: ['SA1'], incomplete: false })
    source.areaFolders.check.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { addWatchedDirectory } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-list')
    const watch = host.querySelector('[data-testid="gpx-area-watch-SA1"]') as HTMLButtonElement
    act(() => { watch.click(); watch.click() })
    expect(source.areaFolders.check).toHaveBeenCalledOnce()
    act(() => useGpxStore.setState({ controller: { addWatchedDirectory } as unknown as GpxRuntimeController }))
    await act(async () => finish('/tracks/SA1'))
    expect(addWatchedDirectory).not.toHaveBeenCalled()
    act(() => useMissionStore.setState({ phase: 'recovery' }))
    expect(watch.disabled).toBe(true)
  })

  it('keeps name errors local and never turns a successful late create into a refusal [DON-536]', async () => {
    let finish!: (name: string) => void
    source.areaFolders.create.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: {} as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    const field = host.querySelector('[data-testid="gpx-area-name"]') as HTMLInputElement
    const setName = (name: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, name)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    setName('Á'.repeat(130))
    expect(host.textContent).toContain('255 bytes')
    expect((host.querySelector('[data-testid="gpx-area-create"]') as HTMLButtonElement).disabled).toBe(true)
    setName('SA2')
    const button = host.querySelector('[data-testid="gpx-area-create"]') as HTMLButtonElement
    act(() => { button.click(); button.click() })
    expect(source.areaFolders.create).toHaveBeenCalledOnce()
    await click('gpx-area-open')
    await act(async () => finish('/tracks/SA2'))
    expect(refusals()).toEqual([])
    expect(status()).toContain('Created SA2')
  })

  it('does not apply an awaited watch when the active mission becomes read-only or its controller changes [DON-536]', async () => {
    const addWatchedDirectory = vi.fn()
    let finish!: (name: string) => void
    source.areaFolders.list.mockResolvedValue({ names: ['SA1'], incomplete: false })
    source.areaFolders.check.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { addWatchedDirectory } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-list')
    await click('gpx-area-watch-SA1')
    act(() => useMissionStore.setState({ currentMission: { id: 'mission-a', status: 'finished' } as never }))
    await act(async () => finish('/tracks/SA1'))
    expect(addWatchedDirectory).not.toHaveBeenCalled()
    expect(refusals()).toEqual([])
    expect(status()).toContain('Watch cancelled')
  })

  it('drops a preview when switching roots, switching back or replacing the controller [DON-536]', async () => {
    const setAreaRoot = vi.fn()
    source.areaFolders.preview.mockResolvedValue({ files: 9, folders: 1, examples: ['Hill'] })
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ watchedDirectories: ['/tracks', '/archive'], controller: { setAreaRoot } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-preview')
    expect(host.textContent).toContain('9 GPX files')
    await selectAreaRoot('/archive')
    expect(host.querySelector('[data-testid="gpx-area-enable"]')).toBeNull()
    expect(host.textContent).not.toContain('9 GPX files')
    await selectAreaRoot('/tracks')
    expect(host.querySelector('[data-testid="gpx-area-enable"]')).toBeNull()
    await click('gpx-area-preview')
    act(() => useGpxStore.setState({ controller: { setAreaRoot } as unknown as GpxRuntimeController }))
    expect(host.querySelector('[data-testid="gpx-area-enable"]')).toBeNull()
    expect(setAreaRoot).not.toHaveBeenCalled()
  })

  it('offers an explicit flat-only choice for a recovered watch [DON-536]', async () => {
    const setAreaRoot = vi.fn(async () => useGpxStore.setState({ pendingAreaRoot: null }))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ pendingAreaRoot: '/tracks', controller: { setAreaRoot } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    expect(host.textContent).toContain('Keep main folder only')
    await click('gpx-area-decline')
    expect(setAreaRoot).toHaveBeenCalledWith(null)
    expect(host.textContent).not.toContain('Keep main folder only')
  })

  it('previews tree scope and requires a separate confirmation before watching current and future areas [DON-536]', async () => {
    const setAreaRoot = vi.fn(async (path: string | null) => useGpxStore.setState({ areaRoot: path }))
    source.areaFolders.preview.mockResolvedValue({ files: 9, folders: 3, examples: ['SA1', 'SA2', 'SA2/late'], warning: 'Incomplete links' })
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { setAreaRoot } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    expect(host.querySelector('[data-testid="gpx-area-enable"]')).toBeNull()
    await click('gpx-area-preview')
    expect(host.textContent).toContain('9 GPX files')
    expect(host.textContent).toContain('SA2/late')
    expect(host.textContent).toContain('Incomplete links')
    expect(setAreaRoot).not.toHaveBeenCalled()
    await click('gpx-area-enable')
    expect(setAreaRoot).toHaveBeenCalledWith('/tracks')
    await click('gpx-area-open')
    expect(host.textContent).toContain('Includes subfolders')
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-disable')
    expect(setAreaRoot).toHaveBeenCalledWith(null)
  })

  /** Choose a root explicitly. No row order may nominate the target of an on-disk write. */
  async function selectAreaRoot(path: string) {
    const select = host.querySelector('[data-testid="gpx-area-root"]') as HTMLSelectElement
    await act(async () => {
      select.value = path
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('shows a failed create beside its draft and keeps the entered name [DON-536]', async () => {
    source.areaFolders.create.mockRejectedValue(new Error('That name is already in use.'))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: {} as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    const field = host.querySelector('[data-testid="gpx-area-name"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'SA1')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('gpx-area-create')
    expect(field.value).toBe('SA1')
    expect(host.querySelector('[data-testid="gpx-area-error"]')?.textContent).toContain('already in use')
    expect(refusals()).toEqual([])
  })

  it('distinguishes sibling watches beside Remove even when their full paths have a long common prefix [DON-536]', () => {
    const rootPath = '/teams/long-shared-directory-name/received-tracks'
    useGpxStore.setState({ watchedDirectories: [rootPath + '/SA1', rootPath + '/SA10'] })
    act(() => root.render(createElement(GpxImportPanel)))
    const list = host.querySelector('[data-testid="gpx-watch-list"]')!
    expect([...list.querySelectorAll('p')].map(entry => entry.textContent)).toEqual([
      'SA1', rootPath + '/SA1', 'SA10', rootPath + '/SA10',
    ])
    expect(list.querySelector('.truncate')).toBeNull()
  })

  it('groups the current page by reported folder and requires an explicit watch even after creation [DON-536]', async () => {
    const addWatchedDirectory = vi.fn().mockResolvedValue({ outcome: 'empty', imports: [] })
    source.areaFolders.list.mockResolvedValue({ names: ['SA1'], incomplete: true })
    source.areaFolders.create.mockResolvedValue('/tracks/SA2')
    source.areaFolders.check.mockResolvedValue('/tracks/SA2')
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { addWatchedDirectory } as unknown as GpxRuntimeController,
      watchedDirectories: ['/tracks/SA1', '/tracks'],
      imports: ['/tracks/SA1/a.gpx', '/tracks/b.gpx', '/tracks2/SA1/else.gpx', '/tracks/SA2/Late/same.gpx'].map((source_path, i) => ({
        id: 'track-' + i, mission_id: 'mission-a', source_path, file_name: 'track.gpx', display_name: 'Team ' + i,
        geometry_json: '{"type":"MultiLineString","coordinates":[]}', metadata_json: null,
        imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z',
      })) })
    act(() => root.render(createElement(GpxImportPanel)))
    const list = host.querySelector('[data-testid="gpx-import-list"]')!
    expect(list.textContent).toMatch(/Team 0.*Team 1.*Team 2/)
    expect(list.textContent).not.toContain('Unallocated')
    expect(source.areaFolders.list).not.toHaveBeenCalled()
    await click('gpx-area-open')
    expect(host.querySelector('[data-testid="gpx-area-create"]')).toBeNull()
    await selectAreaRoot('/tracks')
    expect(list.textContent).toMatch(/Unallocated.*Team 1.*Team 2.*SA1.*Team 0/)
    expect([...list.querySelectorAll('h4')].map(heading => heading.textContent)).toEqual(['Unallocated', 'Folder · SA1', 'Folder · SA2/Late'])
    await click('gpx-area-list')
    expect(host.textContent).toContain('Some folders')
    const field = host.querySelector('[data-testid="gpx-area-name"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'SA2')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('gpx-area-create')
    expect(source.areaFolders.create).toHaveBeenCalledWith('mission-a', '/tracks', 'SA2')
    expect(addWatchedDirectory).not.toHaveBeenCalled()
    await click('gpx-area-watch-SA2')
    expect(addWatchedDirectory).toHaveBeenCalledWith('/tracks/SA2')
    act(() => { useGpxStore.setState({ watchedDirectories: ['/tracks/SA1'] }) })
    expect(host.querySelector('[data-testid="gpx-area-create"]')).toBeNull()
    expect(list.textContent).not.toContain('Unallocated')
    act(() => { useGpxStore.setState({ watchedDirectories: ['/tracks/SA1', '/tracks'] }) })
    expect(host.querySelector('[data-testid="gpx-area-create"]')).toBeNull()
  })

  it('does not watch a folder after switching away and back during its check [DON-536]', async () => {
    const addWatchedDirectory = vi.fn()
    let finish!: (path: string) => void
    source.areaFolders.list.mockResolvedValue({ names: ['SA1'], incomplete: false })
    source.areaFolders.check.mockImplementation(() => new Promise<string>(resolve => { finish = resolve }))
    useMissionStore.setState({ currentMission: { id: 'mission-a', name: 'Search', status: 'active' } as never })
    useGpxStore.setState({ controller: { addWatchedDirectory } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-area-open')
    await selectAreaRoot('/tracks')
    await click('gpx-area-list')
    await click('gpx-area-watch-SA1')
    act(() => {
      useGpxStore.setState({ activeMissionId: 'other' })
      useGpxStore.setState({ activeMissionId: 'mission-a' })
    })
    await act(async () => finish('/tracks/SA1'))
    expect(addWatchedDirectory).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Watch cancelled')
  })

  it('keeps a newer refused rescan status when an older import finishes', async () => {
    let finish: (value: GpxImportOperationResult) => void = () => { throw new Error('Import was not started') }
    const importPaths = vi.fn(() => new Promise<GpxImportOperationResult>((resolve) => { finish = resolve }))
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    useGpxStore.setState({ controller: { importPaths,
      rescanWatchedDirectories: vi.fn().mockResolvedValue({ outcome: 'refused', imports: [] }),
    } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-files')
    expect(importPaths).toHaveBeenCalledOnce()
    await click('gpx-rescan-watches')
    expect(status()).toContain('Retry after it finishes')
    await act(async () => { finish({ outcome: 'imported', imports: [{ id: 'a' }] }) })
    expect(status()).toContain('Retry after it finishes')
    expect(status()).not.toContain('found no new')
    expect(useGpxStore.getState().actionResults[0]?.tone).toBe('problem')
  })

  it('does not dispatch a held chooser selection into another mission', async () => {
    let choose: (paths: string[]) => void = () => { throw new Error('Chooser was not opened') }
    source.chooseFilePaths.mockImplementation(() => new Promise<string[]>((resolve) => { choose = resolve }))
    const importPaths = vi.fn().mockResolvedValue({ outcome: 'imported', imports: [{ id: 'a' }] })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-files')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-b' }))
    await act(async () => { choose(['/tracks/a.gpx']) })
    expect(importPaths).not.toHaveBeenCalled()
    expect(late()).toEqual([expect.stringContaining('mission changed')])
  })

  it('does not dispatch a folder read that finishes in another mission', async () => {
    let finishRead: (paths: string[]) => void = () => { throw new Error('Directory was not read') }
    source.chooseDirectoryPath.mockResolvedValue('/tracks')
    source.listDirectoryPaths.mockImplementation(() => new Promise<string[]>((resolve) => { finishRead = resolve }))
    const importPaths = vi.fn().mockResolvedValue({ outcome: 'imported', imports: [{ id: 'a' }] })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-folder')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-b' }))
    await act(async () => { finishRead(['/tracks/a.gpx']) })
    expect(importPaths).not.toHaveBeenCalled()
    expect(late()).toEqual([expect.stringContaining('mission changed')])
  })

  it('reports a failed watched-folder chooser without throwing from its error handler', async () => {
    source.chooseDirectoryPath.mockRejectedValue(new Error('Chooser unavailable'))
    useGpxStore.setState({ controller: {} as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-watch-folder')
    expect(status()).toContain('Chooser unavailable')
  })

  it('tells the operator when a retire or outing change was refused [audit B5]', async () => {
    const refusal = 'Nothing was changed. This track now shows Team1.gpx.'
    const track = { id: 'track-1', mission_id: 'mission-a', source_path: '/tracks/Current.gpx', file_name: 'Current.gpx',
      display_name: 'Current', geometry_json: '{"type":"MultiLineString","coordinates":[]}', metadata_json: null,
      imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z' }
    useGpxStore.setState({ imports: [track], outings: [{ id: 'outing-1', label: 'Outing 1' }] as never,
      controller: { deleteImport: vi.fn().mockRejectedValue(new Error(refusal)),
        assignImportToOuting: vi.fn().mockRejectedValue(new Error(refusal)) } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-list-track-1')
    expect(refusals()).toEqual([`GPX import Current was not retired. ${refusal}`])

    const actor = host.querySelector('[data-testid="gpx-outing-assigned-by"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(actor, 'Coordinator')
      actor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const outing = host.querySelector('[data-testid="gpx-import-outing-track-1"]') as HTMLSelectElement
    await act(async () => { outing.value = 'outing-1'; outing.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(refusals()).toEqual([`GPX import Current was not retired. ${refusal}`,
      `Current was not assigned to the outing. ${refusal}`])
  })

  it('keeps every refusal when another change succeeds or the panel closes while it is pending [audit B5]', async () => {
    const track = (id: string, name: string) => ({ id, mission_id: 'mission-a', source_path: `/tracks/${name}.gpx`,
      file_name: `${name}.gpx`, display_name: name, geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      metadata_json: null, imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z' })
    const refuse = new Map<string, (error: Error) => void>()
    const deleteImport = vi.fn(({ id }: { id: string }) => id === 'track-3' ? Promise.resolve(true)
      : new Promise<boolean>((_resolve, reject) => { refuse.set(id, reject) }))
    const updateImportColor = vi.fn().mockResolvedValue(undefined)
    useGpxStore.setState({ imports: [track('track-1', 'Current'), track('track-2', 'Team1'), track('track-3', 'Team2')],
      controller: { deleteImport, updateImportColor } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-list-track-1')
    await click('gpx-import-list-track-2')
    await click('gpx-import-list-track-3')
    await click('gpx-import-color-track-3-swatch-FF0000')
    expect(updateImportColor).toHaveBeenCalledOnce()
    await act(async () => { refuse.get('track-1')!(new Error('Moved.')) })
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.'])
    expect(status()).toContain('Retired GPX import Team2')

    act(() => root.render(null))
    await act(async () => { refuse.get('track-2')!(new Error('Moved.')) })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.', 'GPX import Team1 was not retired. Moved.'])

    await click('gpx-refused-changes-dismiss')
    expect(refusals()).toEqual([])
  })

  it('clears a colour refusal once that colour change succeeds [audit B5]', async () => {
    const track = { id: 'track-1', mission_id: 'mission-a', source_path: '/tracks/Current.gpx', file_name: 'Current.gpx',
      display_name: 'Current', geometry_json: '{"type":"MultiLineString","coordinates":[]}', metadata_json: null,
      imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z' }
    useGpxStore.setState({ imports: [track], controller: { deleteImport: vi.fn().mockRejectedValue(new Error('Moved.')),
      updateImportColor: vi.fn().mockRejectedValueOnce(new Error('Moved.')).mockResolvedValue(undefined) } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-list-track-1')
    await click('gpx-import-color-track-1-swatch-FF0000')
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.', 'The colour of Current was not changed. Moved.'])
    await click('gpx-import-color-track-1-swatch-FF0000')
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.'])
  })

  it('keeps a refusal with its own mission, through the real runtime [audit B5]', async () => {
    const track = (missionId: string, id: string) => ({ id, revision_sequence: 1, mission_id: missionId, source_path: `/${missionId}/${id}.gpx`,
      file_name: `${id}.gpx`, display_name: id, geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      metadata_json: null, imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z' })
    const stored = [track('mission-a', 'Current'), track('mission-a', 'Team1'), track('mission-b', 'Team9')]
    const refuse = new Map<string, () => void>()
    const controller = await startGpxRuntime({ applyRuntime: applyGpxRuntime, gpxStore: {
      listGpxImports: vi.fn(async (missionId: string) => stored.filter((entry) => entry.mission_id === missionId)),
      upsertGpxImport: vi.fn(),
      deleteGpxImport: vi.fn((id: string) => new Promise<boolean>((_resolve, reject) => { refuse.set(id, () => reject(new Error('Moved.'))) })),
    } })
    applyGpxController(controller)
    const open = async (missionId: string | null) => { await act(async () => { await controller.refreshMission(missionId) }) }
    const refuseRetire = async (id: string) => { await act(async () => { refuse.get(id)!() }) }
    act(() => root.render(createElement(GpxImportPanel)))
    await open('mission-a')
    await click('gpx-import-list-Current')
    await click('gpx-import-list-Team1')
    await refuseRetire('Current')
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.'])

    // One refusal is already shown and the other arrives after the switch; neither belongs to mission B.
    await open('mission-b')
    await refuseRetire('Team1')
    expect(refusals()).toEqual([])
    await click('gpx-import-list-Team9')
    await refuseRetire('Team9')
    expect(refusals()).toEqual(['GPX import Team9 was not retired. Moved.'])
    await click('gpx-refused-changes-dismiss')
    await open(null)
    expect(refusals()).toEqual([])

    await open('mission-a')
    expect(refusals()).toEqual(['GPX import Current was not retired. Moved.', 'GPX import Team1 was not retired. Moved.'])
    await click('gpx-refused-changes-dismiss')
    expect(refusals()).toEqual([])
  })

  it('keeps a colour refusal when the retry saved nothing [audit B5]', async () => {
    const track = { id: 'track-1', mission_id: 'mission-a', source_path: '/tracks/Current.gpx', file_name: 'Current.gpx',
      display_name: 'Current', geometry_json: '{"type":"MultiLineString","coordinates":[]}', metadata_json: null,
      imported_at: '2026-11-21T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z' }
    useGpxStore.setState({ imports: [track], controller: {
      updateImportColor: vi.fn().mockRejectedValueOnce(new Error('Moved.')).mockResolvedValue(null) } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-color-track-1-swatch-FF0000')
    await click('gpx-import-color-track-1-swatch-FF0000')
    expect(refusals()).toEqual(['The colour of Current was not changed. Moved.'])
  })

  it('keeps already-reported retired file problems visible on repeated scans [DON-533]', async () => {
    const rescanWatchedDirectories = vi.fn()
      .mockResolvedValueOnce({ outcome: 'empty', imports: [], retiredIssueCount: 1 })
      .mockResolvedValueOnce({ outcome: 'imported', imports: [{id: 'ok'}], retiredIssueCount: 2 })
      .mockResolvedValueOnce({ outcome: 'empty', imports: [], retiredCount: 1 })
    useGpxStore.setState({ controller: { rescanWatchedDirectories } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    for (const count of [1, 2]) {
      await click('gpx-rescan-watches')
      expect(statusLine()?.getAttribute('role')).toBe('alert')
      expect(status()).toContain(`${count} retired`)
      expect(status()).toContain('changed or unreadable')
    }
    await click('gpx-rescan-watches')
    expect(statusLine()?.getAttribute('role')).toBe('status')
    expect(status()).toContain('Skipped 1 retired')
  })

  it('separates duplicate files, skips and failures from the track count [DON-533]', async () => {
    const rescanWatchedDirectories = vi.fn().mockResolvedValue({
      outcome: 'imported', imports: [{ id: 'a' }, { id: 'a', duplicate: true }, { id: 'b', restored: true }],
      unchangedCount: 4, retiredCount: 1, failures: [{ fileName: 'bad.gpx', reason: 'Unreadable.' }],
    })
    useGpxStore.setState({ controller: { rescanWatchedDirectories } as unknown as GpxRuntimeController,
      watchedDirectories: ['/tracks'] })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-rescan-watches')
    expect(status()).toContain('3 GPX files')
    expect(status()).toContain('2 distinct tracks')
    expect(status()).toContain('1 duplicate')
    expect(status()).toContain('1 restored')
    expect(status()).toContain('4 unchanged')
    expect(status()).toContain('1 retired')
    expect(status()).toContain('1 file failed: bad.gpx')
  })

  it('shows a failed import as an alert and a clean one as success [DON-473]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    const importPaths = vi.fn()
      .mockRejectedValueOnce(new Error('Disk full.'))
      .mockResolvedValueOnce({ outcome: 'failed', imports: [], failures: [{ fileName: 'a.gpx', reason: 'Bad.' }] })
      .mockResolvedValueOnce({ outcome: 'imported', imports: [], failures: [{ fileName: 'a.gpx', reason: 'Bad.' }] })
      .mockResolvedValueOnce({ outcome: 'refused', imports: [] })
      .mockResolvedValueOnce({ outcome: 'imported', imports: [] })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    for (const text of ['Disk full.', 'could not import 1 GPX file', '1 file failed', 'was deferred']) {
      await click('gpx-import-files')
      expect(status()).toContain(text)
      expect(statusLine()?.getAttribute('role')).toBe('alert')
      expect(statusLine()?.className).toContain('text-rose-300')
      expect(statusLine()?.className).not.toContain('emerald')
    }
    await click('gpx-import-files')
    expect(statusLine()?.getAttribute('role')).toBe('status')
    expect(statusLine()?.className).toContain('text-emerald-300')
  })

  it('keeps a result with the mission it was for [DON-473]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    const importPaths = vi.fn().mockRejectedValueOnce(new Error('Disk full.')).mockResolvedValue({ outcome: 'imported', imports: [] })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-files')
    expect(status()).toContain('Disk full.')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-b' }))
    expect(statusLine()).toBeNull()
    await click('gpx-import-files')
    expect(status()).toContain('Imported 0 GPX files')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-a' }))
    expect(status()).toBe('GPX import failed: Disk full.')
  })

  it('still shows a folder import failure after a watched folder is removed meanwhile [DON-473]', async () => {
    let failRead: (error: Error) => void = () => { throw new Error('Directory was not read') }
    source.chooseDirectoryPath.mockResolvedValue('/slow-drive')
    source.listDirectoryPaths.mockImplementation(() => new Promise<string[]>((_resolve, reject) => { failRead = reject }))
    useGpxStore.setState({ controller: { removeWatchedDirectory: vi.fn() } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-folder')
    await click('gpx-watch-list--tracks')
    expect(status()).toBe('Stopped watching /tracks')
    await act(async () => { failRead(new Error('Drive removed.')) })
    expect(status()).toBe('GPX folder import failed: Drive removed.')
    expect(statusLine()?.getAttribute('role')).toBe('alert')
  })

  it('keeps a late failure apart from the open mission, and names its own [DON-473]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    const fail: ((error: Error) => void)[] = []
    const importPaths = vi.fn(() => new Promise<GpxImportOperationResult>((_resolve, reject) => { fail.push(reject) }))
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    const open = (id: string) => act(() => {
      useMissionStore.setState({ currentMission: { id, name: `Search ${id}` } as never })
      useGpxStore.setState({ activeMissionId: id })
    })
    open('mission-a')
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-files')
    open('mission-b')
    await click('gpx-import-files')
    await act(async () => { fail[1]!(new Error('Drive removed.')) })
    await act(async () => { fail[0]!(new Error('Disk full.')) })
    expect(status()).toBe('GPX import failed: Drive removed.')
    expect(late()).toEqual(['For mission “Search mission-a”: GPX import failed: Disk full.'])

    open('mission-c')
    expect(statusLine()).toBeNull()
    expect(late()).toEqual(['For mission “Search mission-a”: GPX import failed: Disk full.'])
    open('mission-b')
    expect(status()).toBe('GPX import failed: Drive removed.')
    await click('gpx-late-problem-dismiss')
    expect(late()).toEqual([])
    expect(status()).toBe('GPX import failed: Drive removed.')
    open('mission-a')
    expect(status()).toBe('GPX import failed: Disk full.')
    expect(late()).toEqual([])
  })

  it('keeps results when the panel closes, as it does on every mission change [DON-473]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    const fail: ((error: Error) => void)[] = []
    const importPaths = vi.fn(() => new Promise<GpxImportOperationResult>((_resolve, reject) => { fail.push(reject) }))
    const rescanWatchedDirectories = vi.fn().mockResolvedValue({ outcome: 'empty', imports: [] })
    useGpxStore.setState({ controller: { importPaths, rescanWatchedDirectories } as unknown as GpxRuntimeController })
    const panel = (open: boolean) => act(() => root.render(open ? createElement(GpxImportPanel) : null))
    panel(true)
    await click('gpx-import-files')
    panel(false)
    act(() => useGpxStore.setState({ activeMissionId: 'mission-b' }))
    await act(async () => { fail[0]!(new Error('Disk full.')) })
    panel(true)
    expect(statusLine()).toBeNull()
    expect(late()).toEqual(['For another mission: GPX import failed: Disk full.'])

    // An action from the closed panel must not replace a newer one from the reopened panel.
    await click('gpx-import-files')
    panel(false)
    panel(true)
    await click('gpx-rescan-watches')
    await act(async () => { fail[1]!(new Error('Drive removed.')) })
    expect(status()).toBe('Rescan found no new GPX files.')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-a' }))
    expect(status()).toBe('GPX import failed: Disk full.')
  })

  it('names the failed files itself instead of pointing at details of the open mission [DON-528]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    const failures = ['a', 'b', 'c', 'd'].map((name) => ({ fileName: `${name}.gpx`, reason: `Bad ${name}.` }))
    const finish: ((result: GpxImportOperationResult) => void)[] = []
    const importPaths = vi.fn(() => new Promise<GpxImportOperationResult>((resolve) => { finish.push(resolve) }))
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await click('gpx-import-files')
    act(() => useGpxStore.setState({ activeMissionId: 'mission-b',
      importIssues: [{ batch_id: 'b', file_name: 'second-mission.gpx', reason: 'Other.', recorded_at: '2026-11-21T10:00:00.000Z' } as never] }))
    await act(async () => { finish[0]!({ outcome: 'failed', imports: [], failures }) })
    expect(late()).toEqual(['For another mission: GPX import could not import 4 GPX files: a.gpx: Bad a; b.gpx: Bad b; c.gpx: Bad c; and 1 more.'])

    // Read before the open mission's own retained issues, so the two are not taken for one.
    const order = [...host.querySelectorAll('[data-testid="gpx-late-problem"], [data-testid="gpx-import-issues"]')]
    expect(order.map((entry) => entry.getAttribute('data-testid'))).toEqual(['gpx-late-problem', 'gpx-import-issues'])

    await click('gpx-import-files')
    await act(async () => { finish[1]!({ outcome: 'imported', imports: [{ id: 'x' }], failures: failures.slice(0, 1) }) })
    expect(status()).toBe('Imported 1 GPX file. 1 file failed: a.gpx: Bad a.')
  })

  it('stops showing a late problem elsewhere once it was seen in its own mission, through the real runtime [DON-528]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/a.gpx'])
    let finish: () => void = () => { throw new Error('Import was not started') }
    const controller = await startGpxRuntime({ applyRuntime: applyGpxRuntime, gpxStore: {
      listGpxImports: vi.fn(async () => []), upsertGpxImport: vi.fn(), deleteGpxImport: vi.fn(),
      importGpxEvidencePaths: vi.fn(() => new Promise((resolve) => { finish = () => resolve({ imports: [] } as never) })),
    } as never })
    applyGpxController(controller)
    const open = async (id: string) => { await act(async () => {
      useMissionStore.setState({ currentMission: { id, name: `Search ${id}` } as never })
      await controller.refreshMission(id)
    }) }
    const panel = (shown: boolean) => act(() => root.render(shown ? createElement(GpxImportPanel) : null))
    await open('mission-a')
    panel(true)
    await click('gpx-import-files')
    await open('mission-b')
    await act(async () => { finish() })
    expect(late()).toEqual([expect.stringContaining('For mission “Search mission-a”')])

    // Opening its mission is not enough: with the panel closed nobody has seen it yet.
    panel(false)
    await open('mission-a')
    await open('mission-c')
    panel(true)
    expect(late()).toHaveLength(1)
    await open('mission-a')
    expect(status()).toContain('mission changed')
    await open('mission-c')
    expect(late()).toEqual([])
    await open('mission-a')
    expect(status()).toContain('mission changed')
  })

  it('counts a problem as seen only once its line is on top on screen, not scrolled away or covered [DON-528]', () => {
    vi.useFakeTimers()
    const unseen = () => useGpxStore.getState().actionResults[0]?.unseen
    const settings = document.createElement('div')
    try {
      onScreen = () => settings
      act(() => root.render(createElement(GpxImportPanel)))
      act(() => recordGpxActionResult(beginGpxAction('mission-a', 'Search A'), { tone: 'problem', message: 'Disk full.' }))
      act(() => { vi.advanceTimersByTime(5000) })
      expect(unseen()).toBe(true)
      onScreen = () => null
      act(() => { vi.advanceTimersByTime(5000) })
      expect(unseen()).toBe(true)

      // The covering screen closes, with nothing else changing in the panel.
      onScreen = statusLine
      act(() => { vi.advanceTimersByTime(1000) })
      expect(unseen()).toBe(false)
      expect(status()).toBe('Disk full.')
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('says a coordinator name is too long before an outing is assigned [DON-478]', async () => {
    useGpxStore.setState({ outings: [{ id: 'outing-1', label: 'Outing 1' }] as never, imports: [{ id: 'track-1', mission_id: 'mission-a',
      source_path: '/tracks/Current.gpx', display_name: 'Current', metadata_json: null } as never] })
    act(() => root.render(createElement(GpxImportPanel)))
    const actor = host.querySelector('[data-testid="gpx-outing-assigned-by"]') as HTMLInputElement
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(actor, value)
      actor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const outing = () => host.querySelector('[data-testid="gpx-import-outing-track-1"]') as HTMLSelectElement
    await type('á'.repeat(61))
    expect(host.textContent).toMatch(/Coordinator name is too long to save.*122 of 120/)
    expect(outing().disabled).toBe(true)
    await type('á'.repeat(60))
    expect(outing().disabled).toBe(false)
  })

  /** Performs a real DOM click and drains the handler's settled microtasks. */
  async function click(testId: string): Promise<void> {
    await act(async () => {
      (host.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click()
      if (testId === 'gpx-area-open') await import('../../src/components/gpx-area-folders')
      await vi.dynamicImportSettled()
    })
  }
  /** Reads each refused change the operator can see. */
  function refusals(): (string | null)[] {
    return [...host.querySelectorAll('[data-testid="gpx-refused-change"]')].map((entry) => entry.textContent)
  }
  /** Reads the late problems of other missions. */
  function late(): (string | null | undefined)[] {
    return [...host.querySelectorAll('[data-testid="gpx-late-problem"] p')].map((entry) => entry.textContent)
  }
  /** Finds the status line itself, for its tone. */
  function statusLine(): Element | null { return host.querySelector('[data-testid="gpx-import-status"]') }
  /** Reads the rendered operator status rather than internal component state. */
  function status(): string { return host.querySelector('[data-testid="gpx-import-status"]')?.textContent ?? '' }
})
