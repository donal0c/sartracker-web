import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  GPX_TRACKS_GROUP_NODE_ID,
  getBreadcrumbDeviceFeatureNodeId,
  getDeviceFeatureNodeId,
  getGpxImportFeatureNodeId,
  getGpxImportLayerNodeId,
  MAP_TOOLS_GROUP_NODE_ID,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
  TRACKING_DEVICES_LAYER_NODE_ID,
  TRACKING_GROUP_NODE_ID,
} from '../../src/features/layers/layer-catalog-ids'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { queueLayerSubtreeVisibility, setLayerSubtreeVisibility, StaleLayerVisibilityChangeError } from '../../src/features/layers/layer-subtree-visibility'
import { currentVisibilitySaveError, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'

const SEARCH_AREAS = 'layer:drawings:search-area'
const area = (id: string) => `feature:drawing:${id}`

const device = (id: string) => ({
  id: `device-${id}`, mission_id: 'mission-1', device_id: id, name: `Team ${id}`,
  color: '#38bdf8', last_seen: '2026-04-10T10:00:00.000Z', status: 'online' as const,
})
const drawing = (id: string) => ({
  id, mission_id: 'mission-1', type: 'search_area', name: `Sector ${id}`, description: null, color: null,
  geometry_json: '{"type":"Polygon","coordinates":[]}', display_order: 1, created_at: '2026-04-10T10:00:00.000Z',
  updated_at: '2026-04-10T10:00:00.000Z',
})
const gpxTrack = (id: string) => ({
  id, mission_id: 'mission-1', source_path: `/t/${id}.gpx`, file_name: `${id}.gpx`, display_name: `Track ${id}`,
  geometry_json: '{}', metadata_json: null,
})

const PARENT: Readonly<Record<string, readonly [string | null, LayerCatalogMetadataEntry['nodeKind']]>> = {
  [TRACKING_GROUP_NODE_ID]: [null, 'group'],
  [TRACKING_DEVICES_LAYER_NODE_ID]: [TRACKING_GROUP_NODE_ID, 'layer'],
  [TRACKING_BREADCRUMBS_LAYER_NODE_ID]: [TRACKING_GROUP_NODE_ID, 'layer'],
  [SEARCH_AREAS]: [MAP_TOOLS_GROUP_NODE_ID, 'layer'],
  [GPX_TRACKS_GROUP_NODE_ID]: [null, 'group'],
}
function savedRow(nodeId: string, isVisible: boolean): LayerCatalogMetadataEntry {
  const [parentNodeId, nodeKind] = PARENT[nodeId]
    ?? (nodeId.startsWith('feature:device:') ? [TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item']
      : nodeId.startsWith('feature:drawing:') ? [SEARCH_AREAS, 'feature_item']
        : nodeId.startsWith('layer:gpx:') ? [GPX_TRACKS_GROUP_NODE_ID, 'layer']
          : nodeId.startsWith('feature:gpx:') ? [`layer:gpx:${nodeId.slice('feature:gpx:'.length)}`, 'feature_item']
            : [null, 'feature_item'])
  return {
    missionId: 'mission-1', nodeId, parentNodeId, nodeKind, alias: null, isFavorite: false, isVisible,
    displayOrder: 10, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z',
  }
}

/**
 * The real catalog runtime over an in-memory store. Each atomic write is held
 * until released and can be made to fail; the map store is hydrated from what
 * the runtime publishes, as the app does.
 */
async function heldCatalog(options: {
  readonly initial?: ReadonlyArray<readonly [string, boolean]>
  readonly devices?: readonly string[]
  readonly drawings?: readonly string[]
  readonly gpx?: readonly string[]
  readonly failWhen?: (input: PatchLayerCatalogMetadataInput) => boolean
} = {}) {
  let entries: readonly LayerCatalogMetadataEntry[] = (options.initial ?? [[TRACKING_DEVICES_LAYER_NODE_ID, false]])
    .map(([nodeId, isVisible]) => savedRow(nodeId, isVisible))
  const pending: Array<() => void> = []
  const devices = (options.devices ?? ['1', '2']).map(device)
  const gpx = (options.gpx ?? []).map(gpxTrack)
  let holdReads = false
  let failReads = false
  let reads = 0
  let catalogLoading = false
  const heldReads: Array<{ readonly resolve: () => void; readonly reject: (error: Error) => void }> = []
  let catalogError: string | null = null
  let root = null as unknown as Parameters<typeof setLayerSubtreeVisibility>[0]['root']
  const patchMetadata = vi.fn((input: PatchLayerCatalogMetadataInput) => new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => {
    pending.push(() => {
      if (options.failWhen?.(input) === true) { reject(new Error('disk unavailable')); return }
      const result = applyLayerCatalogPatches(entries, input, '2026-04-10T11:00:00.000Z')
      entries = result.entries
      resolve(result.changed)
    })
  }))
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: () => (reads += 1, holdReads)
        ? new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => { heldReads.push({ resolve: () => resolve(entries), reject }) })
        : failReads ? Promise.reject(new Error('database is locked')) : Promise.resolve(entries),
      patchMetadata,
    },
    applyRuntime: (runtime) => {
      root = runtime.root
      catalogError = runtime.error
      catalogLoading = runtime.loading
      useLayerVisibilityStore.getState().hydrateCatalogVisibility(runtime.missionId, runtime.root)
    },
  })
  const refresh = () => controller.refreshCatalog({
    missionId: 'mission-1', devices: devices as never, markers: [], drawings: (options.drawings ?? []).map(drawing) as never,
    helicopters: [], gpxImports: gpx as never, measurements: [],
  })
  await refresh()
  const releaseAll = async () => {
    for (let round = 0; round < 50; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      pending.shift()?.()
    }
  }
  /** Saved visibility by node id, read from the store. */
  const saved = () => new Map(entries.map((entry) => [entry.nodeId, entry.isVisible]))
  return {
    controller, patchMetadata, readRoot: () => root, saved, releaseAll,
    /** Every read of the saved rows is held until released, from now on. */
    setReadsHeld: (held: boolean) => { holdReads = held },
    releaseRead: () => { heldReads.shift()?.resolve() },
    /** How many times the saved rows have been read. */
    reads: () => reads,
    catalogLoading: () => catalogLoading,
    refresh: () => refresh(),
    /** Every read of the saved rows fails from now on, or works again. */
    setReadsFailing: (failing: boolean) => { failReads = failing },
    /** The catalog's own error, as Layers shows it. */
    catalogError: () => catalogError,
    /** A device joins; the catalog is rebuilt as the runtime does on the next tracking poll. */
    join: async (id: string) => { devices.push(device(id)); await refresh() },
    /** A GPX track arrives from a watched folder. */
    importTrack: async (id: string) => { gpx.push(gpxTrack(id)); await refresh() },
    /** A track arrives and its catalog refresh is held while reading the saved rows. */
    importTrackHeld: (id: string) => {
      holdReads = true
      gpx.push(gpxTrack(id))
      const refreshing = refresh()
      holdReads = false
      return {
        refreshing,
        releaseRead: () => { heldReads.shift()?.resolve() },
        failRead: () => { heldReads.shift()?.reject(new Error('database is locked')) },
      }
    },
  }
}

const change = (catalog: Awaited<ReturnType<typeof heldCatalog>>, nodeId: string, visible: boolean, missionId: () => string | null = () => 'mission-1') =>
  queueLayerSubtreeVisibility({ readMissionId: missionId, readRoot: catalog.readRoot, controller: catalog.controller, nodeId, visible, revealAncestors: true })

afterEach(() => {
  useLayerVisibilitySaveStore.setState({ pending: 0, error: null })
})

describe('switching a layer on in the simplified workspace [DON-341]', () => {
  it('also switches its hidden Tracking group back on, so the map is not left empty', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_GROUP_NODE_ID, false]] })
    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(false)

    const reveal = change(catalog, TRACKING_DEVICES_LAYER_NODE_ID, true)
    await catalog.releaseAll()
    await reveal

    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(true)
    expect(catalog.saved().get(TRACKING_GROUP_NODE_ID)).toBe(true)
  })

  it('leaves the group alone when switching off, or when not asked to reveal', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_GROUP_NODE_ID, false]] })
    const plain = setLayerSubtreeVisibility({ root: catalog.readRoot(), controller: catalog.controller, nodeId: TRACKING_DEVICES_LAYER_NODE_ID, visible: true })
    await catalog.releaseAll()
    await plain
    const off = change(catalog, TRACKING_DEVICES_LAYER_NODE_ID, false)
    await catalog.releaseAll()
    await off

    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(false)
    expect(catalog.saved().get(TRACKING_GROUP_NODE_ID)).toBe(false)
  })

  it('switching one person on never switches on other hidden people', async () => {
    const catalog = await heldCatalog({ initial: [
      [TRACKING_GROUP_NODE_ID, false], [TRACKING_DEVICES_LAYER_NODE_ID, false],
      [getDeviceFeatureNodeId('1'), false], [getDeviceFeatureNodeId('2'), false],
    ] })

    const reveal = change(catalog, getDeviceFeatureNodeId('1'), true)
    await catalog.releaseAll()
    await reveal

    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toEqual(['2'])
    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(true)
    // The Current Location layer stays saved hidden: it is what a person who
    // joins later inherits, so it must never be switched on for one person.
    expect(catalog.saved().get(TRACKING_DEVICES_LAYER_NODE_ID)).toBe(false)
    expect(catalog.saved().get(getDeviceFeatureNodeId('2'))).toBe(false)
  })

  it('after Everyone off and one person on, a person who joins later stays hidden, as on the old screen [DON-341]', async () => {
    // The old screen's rule (parity-visibility batch 2): a later joiner takes
    // Everyone's setting, not the one person who was switched back on.
    const catalog = await heldCatalog({ initial: [[TRACKING_DEVICES_LAYER_NODE_ID, false], [getDeviceFeatureNodeId('1'), false], [getDeviceFeatureNodeId('2'), false]] })
    const reveal = change(catalog, getDeviceFeatureNodeId('1'), true)
    await catalog.releaseAll()
    await reveal

    await catalog.join('3')
    const layer = catalog.readRoot().children.flatMap((group) => group.children).find((node) => node.id === TRACKING_DEVICES_LAYER_NODE_ID)
    const visibility = Object.fromEntries((layer?.children ?? []).map((child) => [child.id, child.isVisible]))
    expect(visibility).toEqual({
      [getDeviceFeatureNodeId('1')]: true,
      [getDeviceFeatureNodeId('2')]: false,
      [getDeviceFeatureNodeId('3')]: false,
    })
    // The map draws from the same catalog, so it agrees with People.
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds.slice().sort()).toEqual(['2', '3'])
  })
})

describe('People visibility writes [DON-341]', () => {
  it('two people ticked before the first reveal is saved both stay shown, now and after reopening', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_DEVICES_LAYER_NODE_ID, false], [getDeviceFeatureNodeId('1'), false], [getDeviceFeatureNodeId('2'), false]] })
    const first = change(catalog, getDeviceFeatureNodeId('1'), true)
    const second = change(catalog, getDeviceFeatureNodeId('2'), true)
    await catalog.releaseAll()
    await Promise.all([first, second])

    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toEqual([])
    // Everyone's Location stays off; each person is shown by their own tick.
    expect(catalog.saved().get(TRACKING_DEVICES_LAYER_NODE_ID)).toBe(false)
    expect(catalog.saved().get(getDeviceFeatureNodeId('1'))).toBe(true)
    expect(catalog.saved().get(getDeviceFeatureNodeId('2'))).toBe(true)
  })

  it('a failed save is reported, and the map never shows what was not saved', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_DEVICES_LAYER_NODE_ID, false], [getDeviceFeatureNodeId('1'), false], [getDeviceFeatureNodeId('2'), false]], failWhen: () => true })
    const reveal = change(catalog, getDeviceFeatureNodeId('1'), true)
    const outcome = reveal.then(() => 'saved', (error: unknown) => error instanceof Error ? error.message : 'failed')
    await new Promise((resolve) => setTimeout(resolve, 0))
    // While the save is under way, nothing on the map has changed yet.
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds.slice().sort()).toEqual(['1', '2'])
    await catalog.releaseAll()

    expect(await outcome).toBe('disk unavailable')
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds.slice().sort()).toEqual(['1', '2'])
    expect(currentVisibilitySaveError('mission-1')).toMatch(/could not be saved.*disk unavailable/u)
  })

  it('a failed hide under Everyone off leaves the person shown, as saved', async () => {
    const catalog = await heldCatalog({
      initial: [[TRACKING_DEVICES_LAYER_NODE_ID, false], [getDeviceFeatureNodeId('1'), true], [getDeviceFeatureNodeId('2'), false]],
      failWhen: () => true,
    })
    const hide = change(catalog, getDeviceFeatureNodeId('1'), false)
    const outcome = hide.then(() => 'saved', () => 'failed')
    await catalog.releaseAll()

    expect(await outcome).toBe('failed')
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toEqual(['2'])
  })

  it('changes queued for one mission never touch the next mission', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_DEVICES_LAYER_NODE_ID, false], [getDeviceFeatureNodeId('1'), false], [getDeviceFeatureNodeId('2'), false]] })
    let missionId = 'mission-1'
    const reveal = change(catalog, getDeviceFeatureNodeId('1'), true, () => missionId)
    const queued = change(catalog, getDeviceFeatureNodeId('2'), true, () => missionId)
    const outcomes = Promise.all([reveal, queued].map((pendingChange) => pendingChange.then(() => 'saved', (error: unknown) => error)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The operator finishes the mission and starts a new one while the first save is held.
    missionId = 'mission-2'
    await catalog.releaseAll()

    const [first, second] = await outcomes
    expect(first).toBeInstanceOf(StaleLayerVisibilityChangeError)
    expect(second).toBeInstanceOf(StaleLayerVisibilityChangeError)
    // Only the save already under way reached the store; nothing after it ran.
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(useLayerVisibilitySaveStore.getState().error).toBeNull()
  })
})

describe('one show or hide is one atomic save [DON-406]', () => {
  const allAreasOff: ReadonlyArray<readonly [string, boolean]> = [[SEARCH_AREAS, false], [area('a'), false], [area('b'), false], [area('c'), false]]

  it('Search Areas off, then one area on: only that area is shown, now and when the mission is reopened', async () => {
    const catalog = await heldCatalog({ drawings: ['a', 'b', 'c'], initial: allAreasOff })
    const reveal = change(catalog, area('b'), true)
    await catalog.releaseAll()
    await reveal

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(Object.fromEntries(catalog.saved())).toMatchObject({
      [SEARCH_AREAS]: true, [area('a')]: false, [area('b')]: true, [area('c')]: false,
    })
    const state = useLayerVisibilityStore.getState()
    expect(state.drawingTypeVisibility.search_area).toBe(true)
    expect([...state.hiddenDrawingIds].sort()).toEqual(['a', 'c'])
  })

  it('a failed save leaves the area unticked and the layer off, in the store and on the map', async () => {
    // Codex review P1: the area was saved on before the layer write failed.
    const catalog = await heldCatalog({ drawings: ['a', 'b', 'c'], initial: allAreasOff, failWhen: (input) => input.patches.some((patch) => patch.nodeId === SEARCH_AREAS) })
    const reveal = change(catalog, area('b'), true).catch(() => undefined)
    await catalog.releaseAll()
    await reveal

    expect(Object.fromEntries(catalog.saved())).toMatchObject({ [SEARCH_AREAS]: false, [area('b')]: false })
    const node = catalog.readRoot().children.flatMap((group) => group.children).flatMap((layer) => layer.children).find((item) => item.id === area('b'))
    expect(node?.isVisible).toBe(false)
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(false)
    expect(currentVisibilitySaveError('mission-1')).toMatch(/could not be saved/u)
  })

  it('a failed Search Areas off leaves every area as it was; nothing is half saved', async () => {
    // Codex review P1: some rows committed, one failed, and reopening showed the partial result.
    const catalog = await heldCatalog({ drawings: ['a', 'b', 'c'], initial: [[SEARCH_AREAS, true]], failWhen: () => true })
    const hide = change(catalog, SEARCH_AREAS, false).catch(() => undefined)
    await catalog.releaseAll()
    await hide

    expect(Object.fromEntries(catalog.saved())).toEqual({ [SEARCH_AREAS]: true })
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(true)
    expect(useLayerVisibilityStore.getState().hiddenDrawingIds).toEqual([])
  })

  it('showing one GPX track does not bring back a track that was hidden only by the GPX Tracks group', async () => {
    // Codex review P1: a watched folder added "new" after the group was hidden.
    const catalog = await heldCatalog({ gpx: ['old'], initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false], [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false],
    ] })
    await catalog.importTrack('new')
    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true)
    await catalog.releaseAll()
    await reveal

    const state = useLayerVisibilityStore.getState()
    expect(state.groupVisibility.gpxTracks).toBe(true)
    expect(state.hiddenGpxImportIds).toEqual(['new'])
  })

  it('a reveal is one save; a GPX track that arrives during it follows the open group, with map and tree agreeing [DON-406 r4]', async () => {
    // Coordinator ruling, round 4: this supersedes the round 2 arrival finding.
    // The siblings known when the save is sent are hidden in that one save;
    // something that arrives later follows the normal rule for an open group.
    const catalog = await heldCatalog({ gpx: ['old', 'other'], initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false],
      [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false],
    ] })
    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await catalog.importTrack('new')
    await catalog.releaseAll()
    await reveal

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    // "other" was in the catalog when the save was sent, so it stays hidden.
    expect(catalog.saved().get(getGpxImportLayerNodeId('other'))).toBe(false)
    const state = useLayerVisibilityStore.getState()
    expect(state.groupVisibility.gpxTracks).toBe(true)
    expect([...state.hiddenGpxImportIds].sort()).toEqual(['other'])
    // The tree says the same as the map: "new" is shown, by the open group's default.
    const newLayer = catalog.readRoot().children.flatMap((group) => group.children).find((layer) => layer.id === getGpxImportLayerNodeId('new'))
    expect(newLayer?.isVisible).toBe(true)
  })

  it('plans a reveal from the catalog after a refresh in flight, so a track already imported stays hidden [DON-406 r4]', async () => {
    // Codex review round 4: the track was committed and handed to the catalog,
    // but its refresh was still reading saved rows; the reveal planned from the
    // older tree and drew it.
    const catalog = await heldCatalog({ gpx: ['old'], initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false], [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false],
    ] })
    const arrival = catalog.importTrackHeld('present')
    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The reveal must not be planned, let alone saved, while the refresh is reading.
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    arrival.releaseRead()
    await arrival.refreshing
    await catalog.releaseAll()
    await reveal

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(catalog.saved().get(getGpxImportLayerNodeId('present'))).toBe(false)
    expect(useLayerVisibilityStore.getState().hiddenGpxImportIds).toEqual(['present'])
  })

  it('refuses a reveal when the catalog could not be read: nothing is saved, the note says so, and the catalog error stays [DON-406 r5]', async () => {
    // Codex review round 5: the refresh carrying an imported track failed, and
    // the reveal went ahead from the older tree, drew that track too, and
    // cleared the catalog's error.
    const catalog = await heldCatalog({ gpx: ['old'], initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false], [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false],
    ] })
    const arrival = catalog.importTrackHeld('present')
    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true).then(() => 'saved', (error: unknown) => error instanceof Error ? error.message : 'failed')
    await new Promise((resolve) => setTimeout(resolve, 0))
    arrival.failRead()
    await arrival.refreshing.catch(() => undefined)
    await catalog.releaseAll()

    expect(await reveal).toMatch(/layer list could not be read: database is locked/u)
    expect(catalog.patchMetadata).not.toHaveBeenCalled()
    expect(catalog.saved().get(GPX_TRACKS_GROUP_NODE_ID)).toBe(false)
    expect(useLayerVisibilityStore.getState().groupVisibility.gpxTracks).toBe(false)
    expect(currentVisibilitySaveError('mission-1')).toMatch(/could not be saved.*layer list could not be read.*Nothing was changed/u)
    expect(catalog.catalogError()).toBe('database is locked')

    // Still refused on the next try while the catalog is unread, and still reported.
    const again = change(catalog, getGpxImportFeatureNodeId('old'), true).then(() => 'saved', () => 'refused')
    await catalog.releaseAll()
    expect(await again).toBe('refused')
    expect(catalog.catalogError()).toBe('database is locked')
  })

  it('a read overtaken by a save is read again, never counted as read: its failure still refuses a reveal [DON-406 r6]', async () => {
    // Codex review round 6: a hide sent while the catalog was reading an
    // imported track invalidated that read; both failed, the read's error was
    // dropped, and a reveal then opened GPX Tracks from the older tree.
    const catalog = await heldCatalog({ gpx: ['old'], drawings: ['a'], failWhen: () => true, initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false], [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false], [SEARCH_AREAS, true],
    ] })
    const arrival = catalog.importTrackHeld('present')
    const hide = change(catalog, SEARCH_AREAS, false).catch(() => undefined)
    await Promise.resolve()
    await Promise.resolve()
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    catalog.setReadsFailing(true)
    arrival.failRead()
    await catalog.releaseAll()
    await hide
    await arrival.refreshing.catch(() => undefined)
    expect(catalog.catalogError()).toBe('database is locked')

    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true).then(() => 'saved', () => 'refused')
    await catalog.releaseAll()

    expect(await reveal).toBe('refused')
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(useLayerVisibilityStore.getState().groupVisibility.gpxTracks).toBe(false)
    expect(catalog.catalogError()).toBe('database is locked')
    expect(currentVisibilitySaveError('mission-1')).toMatch(/layer list could not be read/u)
  })

  it('a read overtaken by a save is read again, and a reveal then plans from it: the imported track stays hidden [DON-406 r6]', async () => {
    const catalog = await heldCatalog({ gpx: ['old'], drawings: ['a'], initial: [
      [GPX_TRACKS_GROUP_NODE_ID, false], [getGpxImportLayerNodeId('old'), false], [getGpxImportFeatureNodeId('old'), false], [SEARCH_AREAS, true],
    ] })
    const arrival = catalog.importTrackHeld('present')
    const hide = change(catalog, SEARCH_AREAS, false)
    await Promise.resolve()
    await Promise.resolve()
    arrival.failRead()
    await catalog.releaseAll()
    await hide
    await arrival.refreshing.catch(() => undefined)
    // The overtaken read failed, but the read made again in its place succeeded.
    expect(catalog.catalogError()).toBeNull()

    const reveal = change(catalog, getGpxImportFeatureNodeId('old'), true)
    await catalog.releaseAll()
    await reveal
    expect(catalog.saved().get(getGpxImportLayerNodeId('present'))).toBe(false)
    expect(useLayerVisibilityStore.getState().hiddenGpxImportIds).toEqual(['present'])
  })

  it('reads again at most once after an overtaken read; overtaken twice, it stops and says Layers could not be refreshed [DON-406 r7]', async () => {
    // Codex review round 7: twelve reads each overtaken by a write kept the
    // catalog retrying, with whenRead() pending and neither loading nor an error shown.
    const catalog = await heldCatalog({ gpx: ['old'], drawings: ['a'], initial: [[SEARCH_AREAS, true], [GPX_TRACKS_GROUP_NODE_ID, true]] })
    const readsBefore = catalog.reads()
    catalog.setReadsHeld(true)
    const refreshing = catalog.controller.forceRefresh()
    await Promise.resolve()
    expect(catalog.catalogLoading()).toBe(true)

    // Each read is overtaken by a hide sent while it is still out.
    const firstHide = change(catalog, SEARCH_AREAS, false)
    await catalog.releaseAll()
    await firstHide
    catalog.releaseRead()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(catalog.reads() - readsBefore).toBe(2)
    const secondHide = change(catalog, GPX_TRACKS_GROUP_NODE_ID, false)
    await catalog.releaseAll()
    await secondHide
    catalog.releaseRead()
    await refreshing

    // No third read: it stops, visibly, and nothing is left pending.
    expect(catalog.reads() - readsBefore).toBe(2)
    expect(catalog.catalogLoading()).toBe(false)
    expect(catalog.catalogError()).toMatch(/^Layers could not be refreshed/u)
    // It makes no claim about the saves: each of those reports its own result [DON-406 r8].
    expect(catalog.catalogError()).not.toMatch(/saved/u)
    expect(await catalog.controller.whenRead()).toMatch(/Layers could not be refreshed/u)
    // Both hides were saved and are shown; only reveals wait for a good read.
    expect(catalog.saved().get(SEARCH_AREAS)).toBe(false)
    expect(useLayerVisibilityStore.getState().groupVisibility.gpxTracks).toBe(false)

    // Retry reads once more and clears the error.
    catalog.setReadsHeld(false)
    await catalog.controller.forceRefresh()
    expect(catalog.catalogError()).toBeNull()
    expect(await catalog.controller.whenRead()).toBeNull()
  })

  it('a save that succeeds never clears a catalog read error [DON-406 r5]', async () => {
    const catalog = await heldCatalog({ gpx: ['old'], initial: [[GPX_TRACKS_GROUP_NODE_ID, true]] })
    const arrival = catalog.importTrackHeld('present')
    arrival.failRead()
    await arrival.refreshing.catch(() => undefined)
    expect(catalog.catalogError()).toBe('database is locked')

    const hide = change(catalog, GPX_TRACKS_GROUP_NODE_ID, false)
    await catalog.releaseAll()
    await hide

    expect(catalog.saved().get(GPX_TRACKS_GROUP_NODE_ID)).toBe(false)
    expect(catalog.catalogError()).toBe('database is locked')
  })

  it('a hide is sent at once, even while the catalog is refreshing, so it reaches the store before what the operator does next [DON-406 r5]', async () => {
    // Codex review round 5: a held hide of Lines was overtaken by a new line's
    // save, and the line ended up saved into a hidden layer. A hide needs no
    // knowledge of the latest catalog, so it never waits behind a refresh.
    const catalog = await heldCatalog({ drawings: ['a'], initial: [[SEARCH_AREAS, true]] })
    const arrival = catalog.importTrackHeld('slow')
    const hide = change(catalog, SEARCH_AREAS, false)
    await Promise.resolve()
    await Promise.resolve()
    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    arrival.releaseRead()
    await arrival.refreshing
    await catalog.releaseAll()
    await hide
    expect(catalog.saved().get(SEARCH_AREAS)).toBe(false)
  })

  it('takes layer rows committed with a new drawing, and ignores rows for a mission that is not open', async () => {
    const catalog = await heldCatalog({ drawings: ['a'], initial: [[SEARCH_AREAS, false]] })
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(false)

    catalog.controller.applyCommittedEntries('mission-2', [savedRow(SEARCH_AREAS, true)])
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(false)

    catalog.controller.applyCommittedEntries('mission-1', [savedRow(SEARCH_AREAS, true), savedRow(area('a'), false)])
    const state = useLayerVisibilityStore.getState()
    expect(state.drawingTypeVisibility.search_area).toBe(true)
    expect(state.hiddenDrawingIds).toEqual(['a'])
  })

  it('a save from a mission that has since closed never shows its failure in the next mission [DON-406 r2]', async () => {
    const catalog = await heldCatalog({ drawings: ['a'], initial: [[SEARCH_AREAS, true]], failWhen: () => true })
    let missionId = 'mission-1'
    const hide = change(catalog, SEARCH_AREAS, false, () => missionId).then(() => 'saved', (error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 0))
    missionId = 'mission-2'
    await catalog.releaseAll()

    expect(await hide).toBeInstanceOf(StaleLayerVisibilityChangeError)
    expect(useLayerVisibilitySaveStore.getState().error).toBeNull()
  })

  it('keeps a failure note with the mission it belongs to', async () => {
    const catalog = await heldCatalog({ drawings: ['a'], initial: [[SEARCH_AREAS, true]], failWhen: () => true })
    const hide = change(catalog, SEARCH_AREAS, false).catch(() => undefined)
    await catalog.releaseAll()
    await hide
    expect(useLayerVisibilitySaveStore.getState().error).toMatchObject({ missionId: 'mission-1' })
    expect(currentVisibilitySaveError('mission-1')).toMatch(/could not be saved/u)
    expect(currentVisibilitySaveError('mission-2')).toBeNull()
  })

  it('showing one person under a hidden Tracking group does not bring back trails hidden only by the group', async () => {
    const catalog = await heldCatalog({ initial: [[TRACKING_GROUP_NODE_ID, false], [TRACKING_DEVICES_LAYER_NODE_ID, false]] })
    const reveal = change(catalog, getDeviceFeatureNodeId('1'), true)
    await catalog.releaseAll()
    await reveal

    expect(catalog.saved().get(TRACKING_BREADCRUMBS_LAYER_NODE_ID)).toBe(false)
    expect(catalog.saved().get(getBreadcrumbDeviceFeatureNodeId('1'))).toBe(false)
    expect(catalog.saved().get(getBreadcrumbDeviceFeatureNodeId('2'))).toBe(false)
  })

  it('counts a save as under way until it ends, so the panels can hold the ticks still', async () => {
    const catalog = await heldCatalog({ drawings: ['a'], initial: [[SEARCH_AREAS, true]] })
    const hide = change(catalog, SEARCH_AREAS, false)
    expect(useLayerVisibilitySaveStore.getState().pending).toBe(1)
    await catalog.releaseAll()
    await hide
    expect(useLayerVisibilitySaveStore.getState().pending).toBe(0)
  })
})
