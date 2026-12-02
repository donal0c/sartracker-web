import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { MAP_TOOLS_GROUP_NODE_ID, MEASUREMENTS_LAYER_NODE_ID, getDrawingLayerNodeId } from '../../src/features/layers/layer-catalog-ids'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { applyLayerCatalogController, applyLayerCatalogRuntime, useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { useMeasurementStore } from '../../src/features/measurements/measurement-store'
import { useMissionStore } from '../../src/features/mission/mission-store'

/**
 * DON-72: the visible Map Tools list must not offer a "Select" button, while
 * the internal select mode remains the default/fallback after tools complete
 * or cancel (so editing existing drawings still works).
 */

describe('DrawingToolbar', () => {
  let host: HTMLDivElement | null = null
  let root: Root | null = null

  beforeEach(() => {
    useDrawingStore.setState({
      controller: { setActiveTool: vi.fn(), cancelActiveTool: vi.fn() } as never,
      activeTool: 'select',
      dialog: null,
    })
    useMeasurementStore.setState({ controller: null as never, mode: 'idle' as never })
    useMissionStore.setState({
      currentMission: { id: 'mission-1' } as never,
      phase: 'active' as never,
    })
  })

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    vi.clearAllMocks()
    useDrawingStore.setState(useDrawingStore.getInitialState())
    useLayerCatalogStore.setState(useLayerCatalogStore.getInitialState())
    useLayerVisibilityStore.setState(useLayerVisibilityStore.getInitialState())
    useMeasurementStore.setState(useMeasurementStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
    useLayerVisibilitySaveStore.setState({ pending: 0, error: null })
  })

  it('tells the operator how to finish an armed Search Area [DON-300]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useDrawingStore.setState({ activeTool: 'search_area' })
    render(React.createElement(DrawingToolbar))

    const hint = document.querySelector('[data-testid="drawing-tool-hint"]')
    expect(hint?.textContent).toMatch(/double-click or right-click to finish/iu)
  })

  it('does not render a Select button in the expanded Map Tools list', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    render(React.createElement(DrawingToolbar))

    click('[data-testid="drawing-toolbar-expand"]')

    expect(document.querySelector('[data-testid="drawing-tool-select"]')).toBeNull()
    expect(document.querySelector('[data-testid="drawing-tool-line"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-tool-range_ring"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-tool-search_sector"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="drawing-tool-text_label"]')).not.toBeNull()
  })

  it('never shows Select when no tool is active; the collapsed toolbar shows no mode chip (DON-341)', async () => {
    // The team asked three times for "Select" to go from Map Tools.
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useDrawingStore.setState({ activeTool: 'select' })

    render(React.createElement(DrawingToolbar))

    const chip = document.querySelector('[data-testid="drawing-toolbar-active-mode"]')
    // Collapsed, there is no mode chip at all; expanded, the header says Open.
    expect(chip).toBeNull()
    expect(document.body.textContent).not.toContain('Select')
  })

  it('shows drawing input failures even when no dialog is open', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useDrawingStore.setState({ error: 'drawing sketch point: longitude must be finite' })

    render(React.createElement(DrawingToolbar))

    expect(document.querySelector('[data-testid="drawing-error"]')?.textContent).toContain(
      'longitude must be finite',
    )
  })

  it('reveals Map Tools and the selected drawing layer, and arms the tool only once that is saved [DON-406]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const setActiveTool = vi.fn()
    useDrawingStore.setState({
      controller: { setActiveTool, cancelActiveTool: vi.fn() } as never,
      activeTool: 'select',
    })
    const catalog = await installHiddenMapToolsCatalog()

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-line"]')
    await flush()
    // Held: nothing shown yet and the tool is not armed.
    expect(useLayerVisibilityStore.getState().groupVisibility.mapTools).toBe(false)
    expect(setActiveTool).not.toHaveBeenCalled()
    await catalog.release()

    const visibility = useLayerVisibilityStore.getState()
    expect(visibility.groupVisibility.mapTools).toBe(true)
    expect(visibility.drawingTypeVisibility.line).toBe(true)
    expect(catalog.saved().get(MAP_TOOLS_GROUP_NODE_ID)).toBe(true)
    expect(catalog.saved().get(getDrawingLayerNodeId('line'))).toBe(true)
    // Other Map Tools layers hidden only by the group stay hidden.
    expect(catalog.saved().get(getDrawingLayerNodeId('search_area'))).toBe(false)
    expect(setActiveTool).toHaveBeenCalledWith('line')
  })

  it('does not arm Search Area when its layer cannot be shown, and says so [DON-406]', async () => {
    // Codex review round 2: the map showed the layer, the tool armed, the save
    // failed silently, and a new area later vanished when the catalog refreshed.
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const setActiveTool = vi.fn()
    useDrawingStore.setState({
      controller: { setActiveTool, cancelActiveTool: vi.fn() } as never,
      activeTool: 'select',
    })
    const catalog = await installHiddenMapToolsCatalog({ fail: true })

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-search_area"]')
    await catalog.release()

    expect(setActiveTool).not.toHaveBeenCalled()
    expect(useLayerVisibilityStore.getState().groupVisibility.mapTools).toBe(false)
    expect(useLayerVisibilityStore.getState().drawingTypeVisibility.search_area).toBe(false)
    expect(document.querySelector('[data-testid="map-tools-visibility-error"]')?.textContent)
      .toMatch(/could not be saved \(disk unavailable\)/u)
  })

  it('reveals Map Tools and Measurements before arming Measure from the toolbar', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const armMeasurement = vi.fn()
    useMeasurementStore.setState({
      controller: {
        armMeasurement,
        cancelMeasurement: vi.fn(),
        registerPoint: vi.fn(),
        setHoverPoint: vi.fn(),
        clearMeasurements: vi.fn(),
      } as never,
      mode: 'idle' as never,
    })
    const catalog = await installHiddenMapToolsCatalog()

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')
    await flush()
    expect(armMeasurement).not.toHaveBeenCalled()
    await catalog.release()

    const visibility = useLayerVisibilityStore.getState()
    expect(visibility.groupVisibility.mapTools).toBe(true)
    expect(visibility.measurementsVisible).toBe(true)
    expect(armMeasurement).toHaveBeenCalled()
  })

  it('latest click wins: a Search Area reveal that finishes after Measure was chosen never arms Search Area [DON-406 r3]', async () => {
    // Codex review round 3: both armed; the toolbar said Measure while map clicks drew a Search Area.
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const setActiveTool = vi.fn()
    const armMeasurement = vi.fn()
    useDrawingStore.setState({ controller: { setActiveTool, cancelActiveTool: vi.fn() } as never, activeTool: 'select' })
    useMeasurementStore.setState({
      controller: { armMeasurement, cancelMeasurement: vi.fn(), registerPoint: vi.fn(), setHoverPoint: vi.fn(), clearMeasurements: vi.fn() } as never,
      mode: 'idle' as never,
    })
    const catalog = await installHiddenMapToolsCatalog()

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-search_area"]')
    await flush()
    click('[data-testid="drawing-tool-measure"]')
    await catalog.release()

    expect(setActiveTool).not.toHaveBeenCalledWith('search_area')
    expect(armMeasurement).toHaveBeenCalledTimes(1)
  })

  it('latest click wins the other way round: Measure then Search Area arms only Search Area [DON-406 r3]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const setActiveTool = vi.fn()
    const armMeasurement = vi.fn()
    useDrawingStore.setState({ controller: { setActiveTool, cancelActiveTool: vi.fn() } as never, activeTool: 'select' })
    useMeasurementStore.setState({
      controller: { armMeasurement, cancelMeasurement: vi.fn(), registerPoint: vi.fn(), setHoverPoint: vi.fn(), clearMeasurements: vi.fn() } as never,
      mode: 'idle' as never,
    })
    const catalog = await installHiddenMapToolsCatalog()

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')
    await flush()
    click('[data-testid="drawing-tool-search_area"]')
    await catalog.release()

    expect(armMeasurement).not.toHaveBeenCalled()
    expect(setActiveTool).toHaveBeenCalledTimes(1)
    expect(setActiveTool).toHaveBeenCalledWith('search_area')
  })

  it('does not arm Measure when Measurements cannot be shown [DON-406]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const armMeasurement = vi.fn()
    useMeasurementStore.setState({
      controller: { armMeasurement, cancelMeasurement: vi.fn(), registerPoint: vi.fn(), setHoverPoint: vi.fn(), clearMeasurements: vi.fn() } as never,
      mode: 'idle' as never,
    })
    const catalog = await installHiddenMapToolsCatalog({ fail: true })

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')
    await catalog.release()

    expect(armMeasurement).not.toHaveBeenCalled()
    expect(useLayerVisibilityStore.getState().measurementsVisible).toBe(false)
    expect(document.querySelector('[data-testid="map-tools-visibility-error"]')).not.toBeNull()
  })

  it('hosts the Marker at GR workflow inside expanded Map Tools', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')

    render(React.createElement(DrawingToolbar))

    click('[data-testid="drawing-toolbar-expand"]')
    expect(document.querySelector('[data-testid="marker-at-grid-panel"]')).toBeNull()

    click('[data-testid="drawing-tool-marker_at_grid"]')
    expect(document.querySelector('[data-testid="marker-at-grid-panel"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="marker-at-grid-reference-input"]')).not.toBeNull()
  })

  it('opens Map Tools measurement controls without relying on the sidebar Tools tab', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useMeasurementStore.setState({
      controller: {
        armMeasurement: vi.fn(),
        cancelMeasurement: vi.fn(),
        registerPoint: vi.fn(),
        setHoverPoint: vi.fn(),
        clearMeasurements: vi.fn(),
      } as never,
      measurements: [{ id: 'm-1', label: '350m 045°' }] as never,
      mode: 'idle' as never,
    })

    render(React.createElement(DrawingToolbar))

    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')

    expect(document.querySelector('[data-testid="measurement-panel"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="measurement-count"]')?.textContent).toBe('1')
    expect(document.querySelector('[data-testid="measurement-clear-btn"]')).not.toBeNull()
  })

  function render(element: React.ReactElement): void {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(element)
    })
  }
})

/**
 * The real catalog runtime with Map Tools, Lines, Search Areas and
 * Measurements saved hidden. Each save is held until released.
 */
async function installHiddenMapToolsCatalog(options: { readonly fail?: boolean } = {}) {
  let entries: readonly LayerCatalogMetadataEntry[] = [
    hiddenEntry(MAP_TOOLS_GROUP_NODE_ID, 'root:mission-catalog', 'group', 30),
    hiddenEntry(getDrawingLayerNodeId('line'), MAP_TOOLS_GROUP_NODE_ID, 'layer', 50),
    hiddenEntry(getDrawingLayerNodeId('search_area'), MAP_TOOLS_GROUP_NODE_ID, 'layer', 60),
    hiddenEntry(MEASUREMENTS_LAYER_NODE_ID, MAP_TOOLS_GROUP_NODE_ID, 'layer', 110),
  ]
  const held: Array<() => void> = []
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: async () => entries,
      patchMetadata: (input: PatchLayerCatalogMetadataInput) => new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => {
        held.push(() => {
          if (options.fail === true) { reject(new Error('disk unavailable')); return }
          const result = applyLayerCatalogPatches(entries, input, '2026-04-10T11:00:00.000Z')
          entries = result.entries
          resolve(result.changed)
        })
      }),
    },
    applyRuntime: applyLayerCatalogRuntime,
  })
  applyLayerCatalogController(controller)
  await controller.refreshCatalog({ missionId: 'mission-1', devices: [], markers: [], drawings: [], helicopters: [], gpxImports: [], measurements: [] })
  return {
    saved: () => new Map(entries.map((entry) => [entry.nodeId, entry.isVisible])),
    release: async () => {
      for (let round = 0; round < 10; round += 1) {
        await flush()
        await act(async () => { held.shift()?.() })
      }
      await flush()
    },
  }
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

function hiddenEntry(
  nodeId: string,
  parentNodeId: string,
  nodeKind: 'group' | 'layer',
  displayOrder: number,
) {
  return {
    missionId: 'mission-1',
    nodeId,
    parentNodeId,
    nodeKind,
    alias: null,
    isFavorite: false,
    isVisible: false,
    displayOrder,
    metadataJson: null,
    updatedAt: '2026-06-05T08:00:00.000Z',
  }
}

function click(selector: string): void {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Expected ${selector} to be an HTML element.`)
  }
  act(() => {
    element.click()
  })
}
