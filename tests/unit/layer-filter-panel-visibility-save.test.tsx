// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LayerFilterPanel } from '../../src/components/layer-filter-panel'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { applyLayerCatalogController, applyLayerCatalogRuntime, useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { useLayerTreeUiStore } from '../../src/features/layers/layer-tree-ui-store'
import { useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useMissionStore } from '../../src/features/mission/mission-store'

const SEARCH_AREAS = 'layer:drawings:search-area'

const drawing = (id: string) => ({
  id, mission_id: 'mission-1', type: 'search_area', name: `Sector ${id}`, description: null, color: null,
  geometry_json: '{}', display_order: 1, created_at: '2026-04-10T10:00:00.000Z', updated_at: '2026-04-10T10:00:00.000Z',
})

/** The real catalog runtime and stores behind the Layers panel, with each save held until released. */
async function startCatalog(options: { readonly fail?: boolean } = {}) {
  let entries: readonly LayerCatalogMetadataEntry[] = []
  const held: Array<() => void> = []
  const patchMetadata = vi.fn((input: PatchLayerCatalogMetadataInput) => new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => {
    held.push(() => {
      if (options.fail === true) { reject(new Error('disk unavailable')); return }
      const result = applyLayerCatalogPatches(entries, input, '2026-04-10T11:00:00.000Z')
      entries = result.entries
      resolve(result.changed)
    })
  }))
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: { listMetadata: async () => entries, patchMetadata },
    applyRuntime: applyLayerCatalogRuntime,
  })
  applyLayerCatalogController(controller)
  await controller.refreshCatalog({
    missionId: 'mission-1', devices: [], markers: [], drawings: ['a', 'b'].map(drawing) as never,
    helicopters: [], gpxImports: [], measurements: [],
  })
  const release = async () => {
    await act(async () => {
      for (let round = 0; round < 20; round += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        held.shift()?.()
      }
    })
  }
  return { patchMetadata, release, saved: () => entries }
}

describe('Layers panel holds the ticks while a show or hide is saved [DON-406]', () => {
  let host: HTMLDivElement
  let root: Root
  const tick = (nodeId: string) => host.querySelector<HTMLInputElement>(`[data-testid="layer-visibility-${nodeId.replace(/[^a-zA-Z0-9]+/g, '-')}"]`)!
  const render = () => act(() => root.render(createElement(LayerFilterPanel, { variant: 'simplified' })))

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    useLayerTreeUiStore.setState({ expandedNodeIds: ['group:map-tools', SEARCH_AREAS], searchQuery: '' })
    useLayerVisibilitySaveStore.setState({ pending: 0, error: null })
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  it('a second click while the first is saving cannot act on a state that was not saved', async () => {
    // Codex review P1: two hides were queued, so the operator's reversal was lost.
    const catalog = await startCatalog()
    render()
    expect(tick(SEARCH_AREAS).checked).toBe(true)

    act(() => tick(SEARCH_AREAS).click())
    // Held: nothing on the map has changed, and the ticks cannot be pressed.
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(true)
    expect(tick(SEARCH_AREAS).disabled).toBe(true)
    expect(tick('feature:drawing:a').disabled).toBe(true)
    act(() => tick(SEARCH_AREAS).click())
    await catalog.release()

    expect(catalog.patchMetadata).toHaveBeenCalledTimes(1)
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(false)
    expect(tick(SEARCH_AREAS).checked).toBe(false)
    expect(tick(SEARCH_AREAS).disabled).toBe(false)

    // The reversal now works.
    act(() => tick(SEARCH_AREAS).click())
    await catalog.release()
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(true)
    expect(tick(SEARCH_AREAS).checked).toBe(true)
  })

  it('a failed save leaves map and ticks as saved, and the alert is still there after Layers is closed and reopened', async () => {
    const catalog = await startCatalog({ fail: true })
    render()

    act(() => tick('feature:drawing:a').click())
    await catalog.release()

    expect(tick('feature:drawing:a').checked).toBe(true)
    expect(useLayerVisibilityStore.getState().hiddenDrawingIds).toEqual([])
    expect(catalog.saved()).toEqual([])
    act(() => root.unmount())
    root = createRoot(host)
    render()
    expect(host.querySelector('[data-testid="layer-visibility-error"]')?.textContent).toMatch(/could not be saved \(disk unavailable\)/u)
    expect(tick('feature:drawing:a').disabled).toBe(false)
  })

  it('a layer list that could not be refreshed says so and offers Retry, which reads it again [DON-406 r7]', async () => {
    await startCatalog()
    const controller = useLayerCatalogStore.getState().controller!
    const forceRefresh = vi.fn(async () => { useLayerCatalogStore.setState({ error: null }) })
    useLayerCatalogStore.setState({ controller: { ...controller, forceRefresh }, error: 'Layers could not be refreshed because changes were being saved at the same time. Your changes were saved. Press Retry.' })
    render()

    expect(host.querySelector('[data-testid="layer-tree-error"] p')?.textContent).toMatch(/^Layers could not be refreshed/u)
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="layer-tree-retry-btn"]')!.click() })
    expect(forceRefresh).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-testid="layer-tree-error"]')).toBeNull()
  })
})
