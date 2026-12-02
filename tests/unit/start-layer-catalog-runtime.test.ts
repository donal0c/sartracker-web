import { describe, expect, it, vi } from 'vitest'

import { LayerCatalogMissionChangedError, startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import type {
  Device,
  Helicopter,
  Marker,
} from '../../src/infrastructure/mission-store/tauri-mission-store'

describe('startLayerCatalogRuntime', () => {
  it.each(['refreshCatalog', 'forceRefresh'] as const)('ignores a stale %s rejection after switching missions', async (method) => {
    const applyRuntime = vi.fn()
    let rejectRead: (error: Error) => void = () => { throw new Error('Read not started') }
    const listMetadata = vi.fn().mockResolvedValue([])
    const runtime = await startLayerCatalogRuntime({ layerCatalogStore: { listMetadata, patchMetadata: vi.fn() }, applyRuntime })
    const input = { devices: [], markers: [], drawings: [], helicopters: [], gpxImports: [], measurements: [] }
    await runtime.refreshCatalog({ ...input, missionId: 'mission-1' })
    listMetadata.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject }))
    const pending = method === 'forceRefresh' ? runtime.forceRefresh()
      : runtime.refreshCatalog({ ...input, markers: [createMarker()], missionId: 'mission-1' })
    await runtime.refreshCatalog({ ...input, missionId: 'mission-2' })
    const published = applyRuntime.mock.calls.length
    rejectRead(new Error('Old mission read failed'))
    await pending.catch(() => undefined)
    expect(applyRuntime.mock.calls).toHaveLength(published)
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ missionId: 'mission-2', loading: false, error: null })
  })
  it('a visibility write held for one mission never lands in the next mission [DON-341]', async () => {
    const applyRuntime = vi.fn()
    let finishWrite: () => void = () => { throw new Error('Write not started') }
    const patchMetadata = vi.fn().mockImplementation((write: PatchLayerCatalogMetadataInput) => new Promise((resolve) => {
      finishWrite = () => resolve(applyLayerCatalogPatches([], write, '2026-04-10T10:00:00.000Z').changed)
    }))
    const runtime = await startLayerCatalogRuntime({ layerCatalogStore: { listMetadata: vi.fn().mockResolvedValue([]), patchMetadata }, applyRuntime })
    // Both missions hold the same item, so the old write's node id exists in the new one too.
    const input = { devices: [], markers: [createMarker()], drawings: [], helicopters: [], gpxImports: [], measurements: [] }
    await runtime.refreshCatalog({ ...input, missionId: 'mission-1' })
    const write = runtime.setNodeVisibilities(['feature:marker:marker-1'], false)
    const outcome = write.then(() => 'saved', (error: unknown) => error)
    await runtime.refreshCatalog({ ...input, missionId: 'mission-2' })
    const published = applyRuntime.mock.calls.length
    finishWrite()

    expect(await outcome).toBeInstanceOf(LayerCatalogMissionChangedError)
    expect(patchMetadata).toHaveBeenCalledWith(expect.objectContaining({ missionId: 'mission-1' }))
    expect(applyRuntime.mock.calls).toHaveLength(published)
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ missionId: 'mission-2', metadataEntries: [] })
  })
  it('a visibility write that fails after the mission changed never rebuilds or publishes the next mission [DON-406]', async () => {
    const applyRuntime = vi.fn()
    let failWrite: () => void = () => { throw new Error('Write not started') }
    const patchMetadata = vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {
      failWrite = () => reject(new Error('disk unavailable'))
    }))
    let finishRead: (entries: readonly LayerCatalogMetadataEntry[]) => void = () => { throw new Error('Read not started') }
    const listMetadata = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(() =>
      new Promise<readonly LayerCatalogMetadataEntry[]>((resolve) => { finishRead = resolve }))
    const runtime = await startLayerCatalogRuntime({ layerCatalogStore: { listMetadata, patchMetadata }, applyRuntime })
    const input = { devices: [], markers: [createMarker()], drawings: [], helicopters: [], gpxImports: [], measurements: [] }
    await runtime.refreshCatalog({ ...input, missionId: 'mission-1' })
    const write = runtime.setVisibilities([{ nodeId: 'feature:marker:marker-1', visible: false }]).then(() => 'saved', (error: unknown) => error)
    const opening = runtime.refreshCatalog({ ...input, missionId: 'mission-2' })
    const published = applyRuntime.mock.calls.length
    // Mission 1's write fails while mission 2's saved rows are still loading.
    failWrite()
    expect(await write).toBeInstanceOf(Error)
    expect(applyRuntime.mock.calls).toHaveLength(published)
    finishRead([])
    await opening
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ missionId: 'mission-2', loading: false })
  })
  it('does not publish the old mission tree under a new mission while metadata loads', async () => {
    const applyRuntime = vi.fn()
    let finishRead: (entries: readonly LayerCatalogMetadataEntry[]) => void = () => { throw new Error('Read not started') }
    const listMetadata = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(() =>
      new Promise<readonly LayerCatalogMetadataEntry[]>((resolve) => { finishRead = resolve }))
    const runtime = await startLayerCatalogRuntime({ layerCatalogStore: { listMetadata, patchMetadata: vi.fn() }, applyRuntime })
    const input = { devices: [], markers: [createMarker()], drawings: [], helicopters: [], gpxImports: [], measurements: [] }
    await runtime.refreshCatalog({ ...input, missionId: 'mission-1' })
    const pending = runtime.refreshCatalog({ ...input, missionId: 'mission-2' })
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ missionId: 'mission-2', loading: true, root: { children: [] } })
    finishRead([])
    await pending
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({ missionId: 'mission-2', loading: false })
  })
  it('persists feature-item aliases with the correct parent layer id', async () => {
    const store = memoryStore()
    const runtime = await startLayerCatalogRuntime({
      layerCatalogStore: store,
      applyRuntime: vi.fn(),
    })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [],
      markers: [createMarker()],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })
    await runtime.renameNode('feature:marker:marker-1', 'Primary clue')

    // Only the alias is sent; the stored visibility is left as it is [DON-406].
    expect(store.patchMetadata.mock.lastCall?.[0].patches).toEqual([
      expect.objectContaining({
        nodeId: 'feature:marker:marker-1',
        parentNodeId: 'layer:markers:clues',
        nodeKind: 'feature_item',
        alias: 'Primary clue',
      }),
    ])
    expect(store.patchMetadata.mock.lastCall?.[0].patches[0]).not.toHaveProperty('isVisible')
  })

  it('persists explicit child order for a parent node', async () => {
    let entries: readonly LayerCatalogMetadataEntry[] = []
    const layerCatalogStore = {
      listMetadata: vi.fn().mockImplementation(async () => entries),
      patchMetadata: vi.fn().mockImplementation(async (input: PatchLayerCatalogMetadataInput) => {
        const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
        entries = result.entries
        return result.changed
      }),
    }

    const runtime = await startLayerCatalogRuntime({
      layerCatalogStore,
      applyRuntime: vi.fn(),
    })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team'), createDevice('bravo', 'Bravo Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })
    await runtime.reorderNode('layer:tracking:devices', [
      'feature:device:bravo',
      'feature:device:alpha',
    ])

    // One atomic save carrying the whole new order.
    expect(layerCatalogStore.patchMetadata).toHaveBeenCalledTimes(1)
    expect(layerCatalogStore.patchMetadata.mock.calls[0]?.[0].patches).toEqual([
      expect.objectContaining({ nodeId: 'feature:device:bravo', displayOrder: 0 }),
      expect.objectContaining({ nodeId: 'feature:device:alpha', displayOrder: 1 }),
    ])
  })

  it('re-sorts the published tree so a reordered feature item visibly moves up', async () => {
    let entries: readonly LayerCatalogMetadataEntry[] = []
    const applyRuntime = vi.fn()
    const layerCatalogStore = {
      listMetadata: vi.fn().mockImplementation(async () => entries),
      patchMetadata: vi.fn().mockImplementation(async (input: PatchLayerCatalogMetadataInput) => {
        const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
        entries = result.entries
        return result.changed
      }),
    }

    const runtime = await startLayerCatalogRuntime({ layerCatalogStore, applyRuntime })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team'), createDevice('bravo', 'Bravo Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })

    expect(featureOrder(applyRuntime)).toEqual([
      'feature:device:alpha',
      'feature:device:bravo',
    ])

    await runtime.reorderNode('layer:tracking:devices', [
      'feature:device:bravo',
      'feature:device:alpha',
    ])

    // The operator observes the *rebuilt* tree, not the persistence calls. After
    // moving Bravo up, the published devices layer must list Bravo before Alpha.
    expect(featureOrder(applyRuntime)).toEqual([
      'feature:device:bravo',
      'feature:device:alpha',
    ])
  })

  it('does not reload metadata or publish loading for tracking refreshes with unchanged layer structure [DON-211]', async () => {
    const applyRuntime = vi.fn()
    const layerCatalogStore = {
      listMetadata: vi.fn().mockResolvedValue([]),
      patchMetadata: vi.fn(),
    }

    const runtime = await startLayerCatalogRuntime({ layerCatalogStore, applyRuntime })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      measurements: [],
    })
    const publishCountAfterInitialRefresh = applyRuntime.mock.calls.length

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [
        {
          ...createDevice('alpha', 'Alpha Team'),
          last_seen: '2026-04-10T10:05:00.000Z',
          status: 'offline',
        },
      ],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      measurements: [],
    })

    expect(layerCatalogStore.listMetadata).toHaveBeenCalledTimes(1)
    expect(applyRuntime).toHaveBeenCalledTimes(publishCountAfterInitialRefresh)
  })

  it('reloads metadata when the tracking layer structure changes [DON-211]', async () => {
    const layerCatalogStore = {
      listMetadata: vi.fn().mockResolvedValue([]),
      patchMetadata: vi.fn(),
    }
    const runtime = await startLayerCatalogRuntime({
      layerCatalogStore,
      applyRuntime: vi.fn(),
    })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      measurements: [],
    })
    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [
        createDevice('alpha', 'Alpha Team'),
        createDevice('bravo', 'Bravo Team'),
      ],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      measurements: [],
    })

    expect(layerCatalogStore.listMetadata).toHaveBeenCalledTimes(2)
  })

  it('persists helicopter feature-item aliases with the canonical helicopter layer parent', async () => {
    const store = memoryStore()
    const runtime = await startLayerCatalogRuntime({
      layerCatalogStore: store,
      applyRuntime: vi.fn(),
    })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [],
      markers: [],
      drawings: [],
      helicopters: [createHelicopter()],
      gpxImports: [],
    })
    await runtime.renameNode('feature:helicopter:heli-1', 'Primary air asset')

    // Only the alias is sent; the stored visibility is left as it is [DON-406].
    expect(store.patchMetadata.mock.lastCall?.[0].patches).toEqual([
      expect.objectContaining({
        nodeId: 'feature:helicopter:heli-1',
        parentNodeId: 'layer:helicopters:slot-2',
        nodeKind: 'feature_item',
        alias: 'Primary air asset',
      }),
    ])
    expect(store.patchMetadata.mock.lastCall?.[0].patches[0]).not.toHaveProperty('isVisible')
  })

  it('ignores stale refresh results that resolve after a visibility mutation', async () => {
    const applyRuntime = vi.fn()
    const staleMetadata = deferredPromise<readonly LayerCatalogMetadataEntry[]>()
    let entries: readonly LayerCatalogMetadataEntry[] = []
    let metadataMode: 'fresh' | 'stale' = 'fresh'

    const runtime = await startLayerCatalogRuntime({
      layerCatalogStore: {
        listMetadata: vi.fn().mockImplementation(async () => {
          if (metadataMode === 'stale') {
            return staleMetadata.promise
          }

          if (entries.length > 0) {
            return entries
          }

          return []
        }),
        patchMetadata: vi.fn().mockImplementation(async (input: PatchLayerCatalogMetadataInput) => {
          const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
          entries = result.entries
          return result.changed
        }),
      },
      applyRuntime,
    })

    await runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })

    metadataMode = 'stale'
    const refreshPromise = runtime.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })

    await Promise.resolve()
    await runtime.setNodeVisibility('feature:device:alpha', false)
    staleMetadata.resolve([])
    await refreshPromise

    const latestRuntime = applyRuntime.mock.calls.at(-1)?.[0]
    expect(latestRuntime.root.children[0]?.children[0]?.children[0]?.isVisible).toBe(false)
  })
})

function featureOrder(applyRuntime: ReturnType<typeof vi.fn>): readonly string[] {
  const latestRuntime = applyRuntime.mock.calls.at(-1)?.[0]
  const trackingGroup = latestRuntime.root.children.find(
    (group: { readonly id: string }) => group.id === 'group:tracking',
  )
  const devicesLayer = trackingGroup?.children.find(
    (layer: { readonly id: string }) => layer.id === 'layer:tracking:devices',
  )
  return (devicesLayer?.children ?? []).map((item: { readonly id: string }) => item.id)
}

function deferredPromise<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve
    reject = nextReject
  })

  return { promise, resolve, reject }
}

function createDevice(deviceId: string, name: string): Device {
  return {
    id: `device-${deviceId}`,
    mission_id: 'mission-1',
    device_id: deviceId,
    name,
    color: '#38bdf8',
    last_seen: '2026-04-10T10:00:00.000Z',
    status: 'online',
  }
}

function createMarker(): Marker {
  return {
    id: 'marker-1',
    mission_id: 'mission-1',
    type: 'clue',
    name: 'Boot Print',
    description: null,
    lat: 52,
    lon: -9.7,
    irish_grid_e: 496584,
    irish_grid_n: 591256,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
    display_order: 1,
    subject_category: null,
    clue_type: 'Footprint',
    confidence: 0.5,
    found_by: 'Team 2',
    hazard_type: null,
    severity: null,
    condition: null,
    treatment: null,
    evacuation_priority: null,
    updated_by: null,
    coordinator_ids: null,
    attachment_path: null,
  }
}

function createHelicopter(): Helicopter {
  return {
    id: 'heli-1',
    mission_id: 'mission-1',
    slot_key: 'slot_2',
    call_sign: 'Rescue 115',
    hex_id: '4CA999',
    lat: 52.1,
    lon: -9.6,
    altitude: 1400,
    speed: 110,
    heading: 220,
    last_update: '2026-04-11T10:00:00.000Z',
    created_at: '2026-04-11T09:55:00.000Z',
    updated_at: '2026-04-11T10:00:00.000Z',
  }
}

/** An in-memory store that applies each change all or nothing, as the desktop store does. */
function memoryStore() {
  let entries: readonly LayerCatalogMetadataEntry[] = []
  return {
    listMetadata: vi.fn(async () => entries),
    patchMetadata: vi.fn(async (input: PatchLayerCatalogMetadataInput) => {
      const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
      entries = result.entries
      return result.changed
    }),
  }
}
