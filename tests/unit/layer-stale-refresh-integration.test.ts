// V1 regression coverage (sartracker-web-8gw):
// Pin the integration contract that a just-clicked visibility toggle is not
// silently overwritten by an in-flight stale catalog refresh. This wires the
// real layer-catalog runtime, the layer-catalog store (which hydrates the
// flat visibility store), and the shared show/hide path together
// so a regression in any single component shows up here.
//
// Without this guard, a fix in the catalog controller could be subtly broken
// by a change in the catalog store's hydration timing, or a future panel
// rewrite could push to the visibility store before the controller persists,
// re-introducing the original lost-toggle bug. Since DON-406 the map changes
// only from committed rows, never before the save.

import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyLayerCatalogController, applyLayerCatalogRuntime, useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { setLayerSubtreeVisibility } from '../../src/features/layers/layer-subtree-visibility'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import type { Device, Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'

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

function createDrawing(id: string, name: string): Drawing {
  return {
    id,
    mission_id: 'mission-1',
    type: 'line',
    name,
    description: null,
    color: '#f97316',
    width: 2,
    distance_m: null,
    temporary_measure: false,
    label: null,
    display_order: 0,
    geometry_json: JSON.stringify({
      type: 'LineString',
      coordinates: [
        [-8.48, 52.72],
        [-8.47, 52.73],
      ],
    }),
    metadata_json: null,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}

describe('layer catalog stale-refresh integration with visibility store', () => {
  afterEach(() => {
    useLayerVisibilityStore.setState(useLayerVisibilityStore.getInitialState())
    useLayerCatalogStore.setState({
      missionId: null,
      root: useLayerCatalogStore.getInitialState().root,
      metadataEntries: [],
      loading: false,
      error: null,
      selectedNodeId: null,
      controller: null,
    })
  })

  it('keeps the just-clicked visibility off in the flat store even when a stale refresh resolves after the click', async () => {
    let entries: readonly LayerCatalogMetadataEntry[] = []
    const staleMetadata = deferredPromise<readonly LayerCatalogMetadataEntry[]>()
    let metadataMode: 'fresh' | 'stale' = 'fresh'

    const layerCatalogStore = {
      listMetadata: vi.fn().mockImplementation(async () => {
        if (metadataMode === 'stale') {
          return staleMetadata.promise
        }
        return entries
      }),
      patchMetadata: vi.fn().mockImplementation(async (input: PatchLayerCatalogMetadataInput) => {
        const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
        entries = result.entries
        return result.changed
      }),
    }

    const controller = await startLayerCatalogRuntime({
      layerCatalogStore,
      applyRuntime: applyLayerCatalogRuntime,
    })
    applyLayerCatalogController(controller)

    // Initial fresh refresh seeds the catalog with two devices visible.
    await controller.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team'), createDevice('bravo', 'Bravo Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toEqual([])

    // A fresh refresh begins (e.g. the bridge re-runs because tracking devices changed).
    metadataMode = 'stale'
    const stalenessRefreshPromise = controller.refreshCatalog({
      missionId: 'mission-1',
      devices: [createDevice('alpha', 'Alpha Team'), createDevice('bravo', 'Bravo Team')],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
    })
    await Promise.resolve()

    // Operator clicks Bravo's visibility toggle while the refresh is pending,
    // through the same path both panels use.
    await setLayerSubtreeVisibility({
      root: useLayerCatalogStore.getState().root,
      controller,
      nodeId: 'feature:device:bravo',
      visible: false,
      revealAncestors: true,
    })
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toContain('bravo')

    // Now the stale refresh finally resolves with the pre-click metadata snapshot.
    // The controller MUST discard the stale result.
    staleMetadata.resolve([])
    await stalenessRefreshPromise

    const finalRoot = useLayerCatalogStore.getState().root
    const bravoNode = finalRoot.children
      .flatMap((group) => group.children)
      .flatMap((layer) => layer.children)
      .find((node) => node.id === 'feature:device:bravo')
    expect(bravoNode?.isVisible).toBe(false)
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toContain('bravo')
  })

  it('hides a whole drawing layer in one save, and the map changes only when it is committed [DON-406]', async () => {
    let entries: readonly LayerCatalogMetadataEntry[] = []
    const write = deferredPromise<void>()
    const layerCatalogStore = {
      listMetadata: vi.fn().mockImplementation(async () => entries),
      patchMetadata: vi.fn().mockImplementation(async (input: PatchLayerCatalogMetadataInput) => {
        await write.promise
        const result = applyLayerCatalogPatches(entries, input, '2026-04-10T10:00:00.000Z')
        entries = result.entries
        return result.changed
      }),
    }

    const controller = await startLayerCatalogRuntime({
      layerCatalogStore,
      applyRuntime: applyLayerCatalogRuntime,
    })
    applyLayerCatalogController(controller)

    await controller.refreshCatalog({
      missionId: 'mission-1',
      devices: [],
      markers: [],
      drawings: [
        createDrawing('drawing-line-1', 'Line 1'),
        createDrawing('drawing-line-2', 'Line 2'),
      ],
      helicopters: [],
      gpxImports: [],
    })

    const hide = setLayerSubtreeVisibility({
      root: useLayerCatalogStore.getState().root,
      controller,
      nodeId: 'layer:drawings:line',
      visible: false,
    })
    await Promise.resolve()
    // Not committed yet: the map still shows what is saved.
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.line).toBe(true)
    expect(useLayerVisibilityStore.getState().hiddenDrawingIds).toEqual([])

    write.resolve()
    await hide

    expect(layerCatalogStore.patchMetadata).toHaveBeenCalledTimes(1)
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.line).toBe(false)
    expect(useLayerVisibilityStore.getState().hiddenDrawingIds).toEqual([
      'drawing-line-1',
      'drawing-line-2',
    ])
  })
})
