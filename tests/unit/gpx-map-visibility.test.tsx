// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GpxImportPanel } from '../../src/components/gpx-import-panel'
import { GpxMapCoverageNotice } from '../../src/components/gpx-map-coverage-notice'
import { describeGpxMapVisibility } from '../../src/features/gpx/gpx-map-visibility'
import { useGpxStore } from '../../src/features/gpx/gpx-store'
import { startGpxRuntime, type GpxImportOperationResult, type GpxRuntimeController } from '../../src/features/gpx/start-gpx-runtime'
import { GPX_TRACKS_GROUP_NODE_ID, getGpxImportFeatureNodeId, getGpxImportLayerNodeId } from '../../src/features/layers/layer-catalog-ids'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import { findCatalogNode } from '../../src/features/layers/layer-catalog-tree'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { queueLayerSubtreeVisibility } from '../../src/features/layers/layer-subtree-visibility'
import { describeVisibilitySaveFailure, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { GpxTrackImport } from '../../src/infrastructure/mission-store/tauri-mission-store'

const source = vi.hoisted(() => ({ chooseFilePaths: vi.fn(), chooseDirectoryPath: vi.fn(), listDirectoryPaths: vi.fn() }))
vi.mock('../../src/infrastructure/gpx-import-source/desktop-gpx-import-source', () => ({ createDesktopGpxImportSource: () => source }))
vi.mock('../../src/lib/desktop-runtime', () => ({ isElectronRuntimeAvailable: () => true }))
vi.mock('../../src/lib/tauri-runtime', () => ({ isTauriRuntimeAvailable: () => false }))

function track(id: string): GpxTrackImport {
  return {
    id, mission_id: 'mission-a', source_path: `/tracks/${id}.gpx`, file_name: `${id}.gpx`, display_name: `Track ${id}`,
    geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-9.1,52.1]]]}', metadata_json: null,
  } as GpxTrackImport
}

describe('GPX track map visibility [DON-319]', () => {
  it('says whether a track is drawn, from the same state the map uses', () => {
    expect(describeGpxMapVisibility('a', { gpxTracks: true }, [])).toBe('on_map')
    expect(describeGpxMapVisibility('a', { gpxTracks: true }, ['a'])).toBe('track_hidden')
    expect(describeGpxMapVisibility('a', { gpxTracks: false }, [])).toBe('group_hidden')
  })
})

/** Starts the real catalog and hydration path with a controllable commit boundary. */
async function startCatalog() {
  const saved = new Map<string, readonly LayerCatalogMetadataEntry[]>()
  for (const missionId of ['mission-a', 'mission-b']) {
    saved.set(missionId, [
      { missionId, nodeId: GPX_TRACKS_GROUP_NODE_ID, parentNodeId: 'root:mission-catalog', nodeKind: 'group',
        isVisible: false, isFavorite: false, alias: null, displayOrder: 1, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z' },
      { missionId, nodeId: getGpxImportFeatureNodeId('b'), parentNodeId: getGpxImportLayerNodeId('b'), nodeKind: 'feature_item',
        isVisible: false, isFavorite: false, alias: null, displayOrder: 2, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z' },
    ])
  }
  const commit = async (input: PatchLayerCatalogMetadataInput) => {
    const result = applyLayerCatalogPatches(saved.get(input.missionId) ?? [], input, '2026-04-11T10:00:00.000Z')
    saved.set(input.missionId, result.entries)
    return result.changed
  }
  const patchMetadata = vi.fn(commit)
  const listMetadata = vi.fn(async (missionId: string) => saved.get(missionId) ?? [])
  const catalog = await startLayerCatalogRuntime({
    layerCatalogStore: { listMetadata, patchMetadata },
    applyRuntime: useLayerCatalogStore.getState().applyRuntime,
  })
  useLayerCatalogStore.getState().applyController(catalog)
  const refresh = (gpxImports = [track('a'), track('b')], missionId = 'mission-a') =>
    catalog.refreshCatalog({ missionId, devices: [], markers: [], drawings: [], helicopters: [], gpxImports, measurements: [] })
  await refresh()
  return { saved, commit, patchMetadata, listMetadata, refresh, reload: catalog.forceRefresh, controller: catalog, setNodeVisibility: catalog.setNodeVisibility }
}

function openMission(id: string) {
  useMissionStore.setState({ currentMission: { id } as never })
  useGpxStore.setState({ activeMissionId: id })
}

function publishImport(trackId: string, projected = [track('a'), track('b'), track(trackId)]): GpxImportOperationResult {
  useGpxStore.setState({ imports: projected, mapImports: projected, mapImportTotal: projected.length })
  return { outcome: 'imported', imports: [{ ...track(trackId), imported_at: new Date().toISOString() }] }
}

describe('GPX panel shows when tracks are hidden on the map [DON-319]', () => {
  let host: HTMLDivElement
  let root: Root
  let catalog: Awaited<ReturnType<typeof startCatalog>>

  beforeEach(async () => {
    useGpxStore.setState(useGpxStore.getInitialState(), true)
    vi.clearAllMocks()
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.elementFromPoint = () => host.querySelector('[data-testid="gpx-import-status"]')
    document.body.append(host)
    root = createRoot(host)
    useGpxStore.setState({ activeMissionId: 'mission-a', imports: [track('a'), track('b')], actionResults: [],
      mapImports: [track('a'), track('b')], mapImportTotal: 2, mapCountScope: 'mission', mapCoverageNotice: null, outings: [], watchedDirectories: [],
      importIssues: [], importPageNumber: 1, hasMoreImports: false, loadingMoreImports: false,
      hasMoreImportIssues: false, importing: false, loading: false, error: null, controller: null })
    openMission('mission-a')
    useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
    catalog = await startCatalog()
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useMissionStore.setState({ currentMission: null })
    useLayerCatalogStore.setState(useLayerCatalogStore.getInitialState())
  })

  const text = (testId: string) => host.querySelector(`[data-testid="${testId}"]`)?.textContent ?? ''
  const button = (testId: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!
  const layersGroup = () => findCatalogNode(useLayerCatalogStore.getState().root, GPX_TRACKS_GROUP_NODE_ID)?.isVisible

  it('keeps saved copy status alongside actual visibility and map read failures', async () => {
    const saved = { ...track('a'), outing_id: 'Monday' }
    useGpxStore.setState({ missingGpxIds: ['a'], savedCopies: ['a'], imports: [saved],
      mapImports: [], mapCountScope: 'stale' })
    act(() => root.render(createElement(GpxImportPanel)))
    const status = () => text('gpx-map-visibility-a')
    expect(status()).toContain('Saved copy enabled')
    expect(status()).toContain('Not drawn on map. The map did not refresh.')
    act(() => useGpxStore.setState({ mapCountScope: 'mission' }))
    expect(status()).toContain('Not drawn')
    act(() => useGpxStore.setState({ omittedDays: ['Monday'] }))
    expect(status()).toContain('Day hidden')
    act(() => useGpxStore.setState({ omittedDays: [], omittedTracks: ['a'] }))
    expect(status()).toContain('Filtered')
    act(() => useGpxStore.setState({ omittedTracks: [], mapImports: [saved] }))
    expect(status()).toContain('Hidden on map')
    await act(async () => { await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true) })
    expect(status()).toContain('On map')
    expect(status()).toContain('Saved copy enabled')
  })

  it('shows unverified location and saved copy warnings together', () => {
    useGpxStore.setState({ savedCopies: ['a'], unverifiedGpxCount: 1,
      unconfirmedGpxFolders: [{ root: '/drop', identity: 'other' }] })
    act(() => root.render(createElement(GpxMapCoverageNotice)))
    expect(text('gpx-map-coverage-notice')).toContain('GPX files unverified')
    expect(text('gpx-map-coverage-notice')).toContain('Saved GPX copies enabled')
  })

  it('does not claim a new or revised track is drawn while the map read waits or fails [DON-533]', async () => {
    await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true)
    const original = { ...track('a'), revision_sequence: 1 }
    const changed = [{ ...original, revision_sequence: 2 }, { ...track('c'), revision_sequence: 1 }]
    let rejectRead!: (error: Error) => void
    let readStarted!: () => void
    const pending = new Promise<void>(resolve => { readStarted = resolve })
    const listGpxMapProjectionPage = vi.fn()
      .mockResolvedValueOnce({ entries: [original], nextCursor: null, totalActive: 1, truncated: false })
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; readStarted() }))
      .mockRejectedValueOnce(new Error('Still busy'))
      .mockResolvedValue({ entries: changed, nextCursor: null, totalActive: 2, truncated: false })
    const runtime = await startGpxRuntime({
      gpxStore: {
        listGpxImports: vi.fn().mockResolvedValueOnce([original]).mockResolvedValue(changed),
        listGpxMapProjectionPage, upsertGpxImport: vi.fn(), deleteGpxImport: vi.fn(),
        importGpxEvidencePaths: vi.fn().mockResolvedValue({ imports: changed, failures: [], dispatchDurationMs: 1 }),
      },
      applyRuntime: useGpxStore.getState().applyRuntime,
    })
    await runtime.refreshMission('mission-a')
    useGpxStore.getState().applyController(runtime)
    act(() => root.render(createElement(GpxImportPanel)))
    expect(text('gpx-map-visibility-a')).toBe('On map')
    let result!: Promise<GpxImportOperationResult>
    await act(async () => { result = runtime.importPaths(changed.map(row => row.source_path)); await pending })
    for (const id of ['a','c']) expect(text(`gpx-map-visibility-${id}`)).toContain('Checking map')
    await act(async () => { rejectRead(new Error('Busy')); await result })
    expect(text('gpx-map-visibility-a')).toContain('different version')
    expect(text('gpx-map-visibility-c')).toContain('Not drawn')
    expect(button('gpx-rescan-watches').textContent).toBe('Retry GPX map')
    await act(async () => { button('gpx-rescan-watches').click(); await vi.dynamicImportSettled() })
    expect(text('gpx-import-status')).toContain('Map not refreshed')
    expect(text('gpx-map-visibility-c')).toContain('Not drawn')
    await act(async () => { button('gpx-rescan-watches').click(); await vi.dynamicImportSettled() })
    expect(text('gpx-import-status')).toContain('GPX map refreshed')
    for (const id of ['a','c']) expect(text(`gpx-map-visibility-${id}`)).toBe('On map')
  })

  it('allows showing only a verified unchanged hidden track when the rest of the map is stale [DON-533]', async () => {
    const known = { ...track('a'), revision_sequence: 2, content_sha256: 'a'.repeat(64) }
    const unknown = { ...track('b'), revision_sequence: 2 }
    useGpxStore.setState({ imports: [known,unknown], mapImports: [known,unknown], mapCountScope: 'stale' })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(button('gpx-show-on-map-b')).toBeNull()
    expect(button('gpx-show-on-map-a')?.disabled).toBe(false)
    await act(async () => { button('gpx-show-on-map-a').click() })
    expect(text('gpx-map-visibility-a')).toBe('On map')
    expect(text('gpx-import-summary')).toContain('out of date')
  })

  it('distinguishes a final page of 20 from all 45 active tracks and avoids stale totals [DON-533]', () => {
    const tracks = Array.from({ length: 45 }, (_, i) => track(String(i)))
    useGpxStore.setState({ imports: tracks.slice(25), mapImports: tracks, mapImportTotal: 45,
      importPageNumber: 2, mapCountScope: 'mission' })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(text('gpx-import-summary')).toContain('45 active tracks · 0 on map, 45 hidden in Layers')
    expect(text('gpx-import-summary')).toContain('Page 2 · 20 tracks on this page')
    act(() => useGpxStore.setState({ mapCountScope: 'stale' }))
    expect(text('gpx-import-summary')).toContain('Map counts out of date')
    expect(text('gpx-import-summary')).not.toContain('45 active')
    act(() => useGpxStore.setState({ mapCountScope: 'page', mapImports: tracks.slice(25), mapImportTotal: 20 }))
    expect(text('gpx-import-summary')).not.toContain('20 active')
  })

  it('shows a restore refusal and refreshes the list without opening a file [DON-323]', async () => {
    const row = { ...track('c'), retired_at: '2026-10-01T10:00:00Z', revision_sequence: 1 }
    const list = vi.fn().mockResolvedValue({ entries: [row], nextCursor: null })
    const restore = vi.fn().mockRejectedValueOnce(new Error('Mission locked'))
    useGpxStore.setState({ controller: { retiredTracks: { list, restore } } as unknown as GpxRuntimeController, returnedRetiredGpxIds: ['c'] })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(list).not.toHaveBeenCalled()
    await act(async () => button('gpx-retired-toggle').click())
    await act(async () => { await vi.dynamicImportSettled() })
    expect(text('gpx-retired-list')).toContain('/tracks/c.gpx')
    expect(text('gpx-retired-list')).toContain('File returned')
    expect(restore).not.toHaveBeenCalled()
    await act(async () => button('gpx-restore-c').click())
    expect(text('gpx-retired-list')).toContain('Mission locked')
    expect(restore).toHaveBeenCalledWith(row)
    expect(list).toHaveBeenCalledTimes(2)
    expect(text('gpx-import-status')).not.toContain('Restored')
    list.mockResolvedValue({ entries: [], nextCursor: null })
    await act(async () => button('gpx-restore-c').click())
    expect(text('gpx-retired-list')).toContain('No retired tracks')
    expect(text('gpx-import-status')).toContain('Restored GPX track Track c')
    expect(source.chooseFilePaths).not.toHaveBeenCalled()
  })

  it('counts tracks on the map honestly and marks each hidden one', () => {
    act(() => root.render(createElement(GpxImportPanel)))

    expect(text('gpx-import-panel')).toContain('2 listed · 0 on map, 2 hidden in Layers')
    expect(text('gpx-import-panel')).not.toContain('2 shown')
    expect(text('gpx-map-visibility-a')).toContain('Hidden on map')
    expect(text('gpx-map-visibility-b')).toContain('Hidden on map')
  })

  it('holds the display while saving, reports refusal, then shows only the chosen track on retry [DON-411]', async () => {
    const before = catalog.saved.get('mission-a')
    let refuse!: (error: Error) => void
    catalog.patchMetadata.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject }))
    act(() => root.render(createElement(GpxImportPanel)))

    await act(async () => { button('gpx-show-on-map-b').click() })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-import-summary')).toContain('0 on map')
    expect(layersGroup()).toBe(false)
    expect(button('gpx-show-on-map-b').disabled).toBe(true)
    const failure = new Error('disk unavailable')
    await act(async () => { refuse(failure) })
    expect(catalog.saved.get('mission-a')).toBe(before)
    expect(layersGroup()).toBe(false)
    expect(text('gpx-import-summary')).toContain('0 on map')
    expect(text('gpx-visibility-error')).toBe(describeVisibilitySaveFailure(failure))
    expect(button('gpx-show-on-map-b').disabled).toBe(false)

    await act(async () => { button('gpx-show-on-map-b').click() })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(2)
    await act(async () => { await catalog.reload() })
    expect(layersGroup()).toBe(true)
    expect(text('gpx-map-visibility-a')).toContain('Hidden on map')
    expect(text('gpx-map-visibility-b')).toBe('On map')
    expect(text('gpx-visibility-error')).toBe('')
  })

  it('waits for the fresh drawable tracks in Layers and shows the batch in one save [DON-411]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx', '/tracks/d.gpx'])
    const tracks = [track('a'), track('b'), track('c'), track('d')]
    const importPaths = vi.fn(async () => {
      useGpxStore.setState({ imports: tracks.slice(0, 3), mapImports: tracks, mapImportTotal: 5 })
      const importedAt = new Date().toISOString()
      return { outcome: 'imported', imports: [...tracks.slice(2), track('undrawable')].map((entry) => ({ ...entry, imported_at: importedAt })) }
    })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))

    await act(async () => { button('gpx-import-files').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(layersGroup()).toBe(false)

    act(() => root.render(null))
    await act(async () => { await catalog.refresh(tracks) })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-import-summary')).toContain('2 on map, 2 hidden in Layers')
    expect(text('gpx-map-visibility-c')).toBe('On map')
    expect(text('gpx-visibility-error')).toBe('')
  })

  it('coalesces a file import and a rescan waiting for the same catalog refresh [DON-411]', async () => {
    const tracks = [track('a'), track('b'), track('c'), track('d')]
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      importPaths: async () => publishImport('c'),
      rescanWatchedDirectories: async () => publishImport('d', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()

    await act(async () => { await catalog.refresh(tracks) })

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-c')).toBe('On map')
    expect(text('gpx-map-visibility-d')).toBe('On map')
    expect(text('gpx-map-visibility-a')).toContain('Hidden on map')
    expect(text('gpx-map-visibility-b')).toContain('Hidden on map')
  })

  it('keeps waiting for a later track while an earlier fresh track is saving [DON-411]', async () => {
    const first = [track('a'), track('b'), track('c')]
    const all = [...first, track('d')]
    let finishSave!: () => void
    catalog.patchMetadata.mockImplementationOnce((input) => new Promise((resolve) => {
      finishSave = () => { void catalog.commit(input).then(resolve) }
    }))
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      importPaths: async () => publishImport('c', first),
      rescanWatchedDirectories: async () => publishImport('d', all),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => { await catalog.refresh(first) })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)

    await act(async () => { button('gpx-rescan-watches').click() })
    await act(async () => { await catalog.refresh(all) })
    expect(text('gpx-import-summary')).toContain('0 on map')
    await act(async () => { finishSave() })

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-c')).toBe('On map')
    expect(text('gpx-map-visibility-d')).toBe('On map')
    expect(text('gpx-map-visibility-a')).toContain('Hidden on map')
  })

  it('keeps a track already imported by a rescan of several folders [DON-411]', async () => {
    const tracks = [track('a'), track('b'), track('c'), track('d')]
    let finishRescan!: (result: GpxImportOperationResult) => void
    const rescanPending = new Promise<GpxImportOperationResult>((resolve) => { finishRescan = resolve })
    let firstFolder!: GpxImportOperationResult
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    useGpxStore.setState({ watchedDirectories: ['/tracks', '/second'], controller: {
      importPaths: async () => publishImport('c', tracks),
      rescanWatchedDirectories: async (folderImported?: (result: GpxImportOperationResult) => void) => {
        firstFolder = publishImport('d')
        folderImported?.(firstFolder)
        return await rescanPending
      },
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-rescan-watches').click() })
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => { await catalog.refresh(tracks) })
    expect(text('gpx-map-visibility-c')).toBe('On map')
    const firstFolderWhileRescanning = text('gpx-map-visibility-d')

    await act(async () => { finishRescan(firstFolder) })
    expect(firstFolderWhileRescanning).toBe('On map')
    expect(text('gpx-map-visibility-d')).toBe('On map')
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
  })

  it('can show an earlier rescan track whose map projection only recovers at completion [DON-411]', async () => {
    let finishRescan!: (result: GpxImportOperationResult) => void
    const rescanPending = new Promise<GpxImportOperationResult>((resolve) => { finishRescan = resolve })
    let firstFolder!: GpxImportOperationResult
    useGpxStore.setState({ watchedDirectories: ['/tracks', '/second'], controller: {
      rescanWatchedDirectories: async (folderImported?: (result: GpxImportOperationResult) => void) => {
        firstFolder = { outcome: 'imported', imports: [{ ...track('c'), imported_at: new Date().toISOString() }] }
        folderImported?.(firstFolder)
        return await rescanPending
      },
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()

    await act(async () => {
      const tracks = [track('a'), track('b'), track('c')]
      useGpxStore.setState({ imports: tracks, mapImports: tracks, mapImportTotal: tracks.length })
      await catalog.refresh(tracks)
      finishRescan(firstFolder)
    })
    expect(text('gpx-map-visibility-c')).toBe('On map')
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting fresh tracks when a manual reveal is already queued ahead of them [DON-411]', async () => {
    const tracks = [track('a'), track('b'), track('c'), track('d')]
    let finishRead!: (entries: readonly LayerCatalogMetadataEntry[]) => void
    catalog.listMetadata.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve }))
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      importPaths: async () => publishImport('c'),
      rescanWatchedDirectories: async () => publishImport('d', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    let refresh!: Promise<void>
    await act(async () => {
      button('gpx-show-on-map-b').click()
      refresh = catalog.refresh(tracks)
    })
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()

    await act(async () => {
      finishRead(catalog.saved.get('mission-a') ?? [])
      await refresh
    })

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-a')).toContain('Hidden on map')
    for (const id of ['b', 'c', 'd']) expect(text(`gpx-map-visibility-${id}`)).toBe('On map')
  })

  it('respects a real Layers hide queued ahead of automatic GPX display [DON-411]', async () => {
    await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true)
    const tracks = [track('a'), track('b'), track('c')]
    await catalog.refresh(tracks)
    catalog.patchMetadata.mockClear()
    let finishHide!: () => void
    catalog.patchMetadata.mockImplementationOnce((input) => new Promise((resolve) => {
      finishHide = () => { void catalog.commit(input).then(resolve) }
    }))
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    useGpxStore.setState({ controller: {
      importPaths: async () => publishImport('c', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    let hide!: Promise<void>
    await act(async () => {
      hide = queueLayerSubtreeVisibility({
        readMissionId: () => 'mission-a',
        readRoot: () => useLayerCatalogStore.getState().root,
        controller: catalog.controller,
        nodeId: getGpxImportFeatureNodeId('c'),
        visible: false,
        revealAncestors: true,
      })
    })
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => {
      finishHide()
      await hide
    })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-c')).toContain('Hidden on map')
  })

  it('keeps waiting for a missing fresh track when the displayed catalog error is stale [DON-411]', async () => {
    const tracks = [track('a'), track('b'), track('c')]
    useLayerCatalogStore.setState({ error: 'earlier read error' })
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      rescanWatchedDirectories: async () => publishImport('c', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()

    await act(async () => { await catalog.refresh(tracks) })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-c')).toBe('On map')
  })

  it('reports a refused Layers read and shows the fresh track when Layers recovers [DON-411]', async () => {
    const tracks = [track('a'), track('b'), track('c')]
    catalog.listMetadata.mockRejectedValueOnce(new Error('database is locked'))
    await expect(catalog.refresh(tracks)).rejects.toThrow('database is locked')
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      rescanWatchedDirectories: async () => publishImport('c', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(text('gpx-visibility-error')).toContain('the layer list could not be read: database is locked')

    await act(async () => { await catalog.reload() })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-c')).toBe('On map')
    expect(text('gpx-visibility-error')).toBe('')
  })

  it('keeps a save warning when a fresh import is already visible and needs no write [DON-411]', async () => {
    await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true)
    const tracks = [track('a'), track('b'), track('c')]
    await catalog.refresh(tracks)
    catalog.patchMetadata.mockClear()
    const failure = new Error('disk unavailable')
    catalog.patchMetadata.mockRejectedValueOnce(failure)
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: {
      rescanWatchedDirectories: async () => publishImport('c', tracks),
    } as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-show-on-map-b').click() })
    expect(text('gpx-visibility-error')).toBe(describeVisibilitySaveFailure(failure))

    await act(async () => { button('gpx-rescan-watches').click() })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-visibility-error')).toBe(describeVisibilitySaveFailure(failure))
  })

  it('waits for the incoming mission catalog before enabling Show on map [DON-411]', async () => {
    openMission('mission-b')
    const incoming = [{ ...track('b'), mission_id: 'mission-b' }]
    useGpxStore.setState({ imports: incoming, mapImports: incoming, mapImportTotal: 1 })
    act(() => root.render(createElement(GpxImportPanel)))
    expect(host.querySelector('[data-testid="gpx-show-on-map-b"]:enabled')).toBeNull()
    await act(async () => { button('gpx-show-on-map-b').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(text('gpx-visibility-error')).toBe('')

    let finishRead!: (entries: readonly LayerCatalogMetadataEntry[]) => void
    catalog.listMetadata.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve }))
    let refresh!: Promise<void>
    await act(async () => { refresh = catalog.refresh(incoming, 'mission-b') })
    expect(host.querySelector('[data-testid="gpx-show-on-map-b"]:enabled')).toBeNull()
    await act(async () => {
      finishRead(catalog.saved.get('mission-b') ?? [])
      await refresh
    })
    expect(button('gpx-show-on-map-b').disabled).toBe(false)
  })

  it('keeps already visible tracks on when the chosen track is shown [DON-411]', async () => {
    await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true)
    catalog.patchMetadata.mockClear()
    act(() => root.render(createElement(GpxImportPanel)))
    expect(text('gpx-map-visibility-a')).toBe('On map')

    await act(async () => { button('gpx-show-on-map-b').click() })

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(text('gpx-map-visibility-a')).toBe('On map')
    expect(text('gpx-map-visibility-b')).toBe('On map')
  })

  it('does not open the group when the chosen track is missing from the catalog [DON-411]', async () => {
    await catalog.refresh([track('a')])
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-show-on-map-b').click() })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(layersGroup()).toBe(false)
    expect(text('gpx-import-summary')).toContain('0 on map')
    expect(text('gpx-visibility-error')).toContain('the track is not ready in Layers')
    expect(text('gpx-visibility-error')).toMatch(/could not be saved.*Try again/u)
  })

  it('does not publish an in-flight reply to another mission [DON-411]', async () => {
    let finish!: () => void
    catalog.patchMetadata.mockImplementationOnce((input) => new Promise((resolve) => {
      finish = () => { void catalog.commit(input).then(resolve) }
    }))
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-show-on-map-b').click() })
    await act(async () => {
      openMission('mission-b')
      await catalog.refresh([], 'mission-b')
      finish()
    })
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(catalog.patchMetadata.mock.calls[0]?.[0].missionId).toBe('mission-a')
    expect(layersGroup()).toBe(false)
    expect(text('gpx-visibility-error')).toBe('')
  })

  it('drops a fresh import waiting for Layers when the mission switches [DON-411]', async () => {
    source.chooseFilePaths.mockResolvedValue(['/tracks/c.gpx'])
    const c = track('c')
    const importPaths = vi.fn(async () => {
      useGpxStore.setState({ mapImports: [c], mapImportTotal: 1 })
      return { outcome: 'imported', imports: [{ ...c, imported_at: new Date().toISOString() }] }
    })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-import-files').click() })
    await act(async () => {
      openMission('mission-b')
      await catalog.refresh([{ ...c, mission_id: 'mission-b' }], 'mission-b')
    })
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(layersGroup()).toBe(false)
    expect(text('gpx-visibility-error')).toBe('')
  })

  it('does not re-enable a hidden duplicate even if its timestamp is in the future [DON-533]', async () => {
    catalog.patchMetadata.mockClear()
    source.chooseFilePaths.mockResolvedValue(['/tracks/copy.gpx'])
    const importPaths = vi.fn().mockResolvedValue({
      outcome: 'imported', imports: [{ ...track('a'), duplicate: true, imported_at: '2099-01-01T10:00:00Z' }],
    })
    useGpxStore.setState({ controller: { importPaths } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))
    await act(async () => { button('gpx-import-files').click() })
    expect(text('gpx-import-status')).toContain('1 duplicate')
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(layersGroup()).toBe(false)
  })

  it('never re-shows a track hidden just after it was imported', async () => {
    await catalog.setNodeVisibility(GPX_TRACKS_GROUP_NODE_ID, true)
    catalog.patchMetadata.mockClear()
    const rescanWatchedDirectories = vi.fn(async () => ({
      outcome: 'imported', imports: [{ ...track('b'), imported_at: new Date().toISOString() }],
    }))
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: { rescanWatchedDirectories } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="gpx-rescan-watches"]')?.click() })
    await act(async () => undefined)

    expect(useLayerVisibilityStore.getState().hiddenGpxImportIds).toContain('b')
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
  })

  it('does not un-hide tracks when a rescan returns existing ones, on any page', async () => {
    // GPX Tracks deliberately off, and 'b' individually hidden.
    useLayerVisibilityStore.setState({
      groupVisibility: { ...useLayerVisibilityStore.getState().groupVisibility, gpxTracks: false },
      hiddenGpxImportIds: ['b'],
    })
    // Existing tracks, including one on another page ('z'), come back from a rescan.
    const old = '2026-09-30T10:00:00.000Z'
    const rescanWatchedDirectories = vi.fn().mockResolvedValue({ outcome: 'imported', imports: [
      { ...track('a'), imported_at: old }, { ...track('b'), imported_at: old }, { ...track('z'), imported_at: old },
    ] })
    useGpxStore.setState({ watchedDirectories: ['/tracks'], controller: { rescanWatchedDirectories } as unknown as GpxRuntimeController })
    act(() => root.render(createElement(GpxImportPanel)))

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="gpx-rescan-watches"]')?.click() })
    await act(async () => undefined)

    expect(useLayerVisibilityStore.getState().groupVisibility.gpxTracks).toBe(false)
    expect(useLayerVisibilityStore.getState().hiddenGpxImportIds).toContain('b')
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
  })
})
