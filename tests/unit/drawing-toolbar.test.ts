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
import { useMapMenuStore } from '../../src/features/map/map-menu-store'
import { useMarkerStore } from '../../src/features/markers/marker-store'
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
    useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
    useMapMenuStore.setState(useMapMenuStore.getInitialState())
    useMarkerStore.setState(useMarkerStore.getInitialState())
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
    // No tool is active, so there is no mode chip, open or closed (DON-381).
    expect(chip).toBeNull()
    expect(document.body.textContent).not.toContain('Select')
  })

  it('opens and closes from one toggle like Maps, keeping the active tool chip in both states [DON-381]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useDrawingStore.setState({ activeTool: 'line' })
    render(React.createElement(DrawingToolbar))

    const toggle = document.querySelector('[data-testid="drawing-toolbar"] > button[aria-expanded]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle?.querySelector('[data-menu-chevron]')?.textContent).toBe('v')
    expect(toggle?.querySelector('[data-testid="drawing-toolbar-active-mode"]')?.textContent).toBe('Line')

    click('[data-testid="drawing-toolbar-expand"]')
    // The same button element, now the collapse control.
    expect(document.querySelector('[data-testid="drawing-toolbar-collapse"]')).toBe(toggle)
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(toggle?.querySelector('[data-menu-chevron]')?.textContent).toBe('^')
    expect(toggle?.querySelector('[data-testid="drawing-toolbar-active-mode"]')?.textContent).toBe('Line')
    expect(document.querySelector('.sar-map-tools-body')).not.toBeNull()

    click('[data-testid="drawing-toolbar-collapse"]')
    expect(document.querySelector('[data-testid="drawing-toolbar-expand"]')).toBe(toggle)
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.sar-map-tools-body')).toBeNull()
  })

  it('keeps one map menu open at a time: opening Maps closes Map Tools and back [DON-381]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const { BasemapSwitcher } = await import('../../src/components/basemap-switcher')
    render(React.createElement(React.Fragment, null,
      React.createElement(BasemapSwitcher, { activeBasemapId: 'opentopomap', onBasemapChange: vi.fn() }),
      React.createElement(DrawingToolbar)))
    const mapsToggle = () => document.querySelector('[data-testid="basemap-menu-toggle"]')?.getAttribute('aria-expanded')
    const toolsToggle = () => document.querySelector('[data-testid="drawing-toolbar"] > button[aria-expanded]')?.getAttribute('aria-expanded')

    click('[data-testid="drawing-toolbar-expand"]')
    expect([mapsToggle(), toolsToggle()]).toEqual(['false', 'true'])
    click('[data-testid="basemap-menu-toggle"]')
    expect([mapsToggle(), toolsToggle()]).toEqual(['true', 'false'])
    click('[data-testid="drawing-toolbar-expand"]')
    expect([mapsToggle(), toolsToggle()]).toEqual(['false', 'true'])
  })

  it('moves focus to the Marker at GR form when it opens, and to the Measure pane, which has no field [DON-381]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useMeasurementStore.setState({ controller: { armMeasurement: vi.fn(), cancelMeasurement: vi.fn() } as never })
    useMarkerStore.setState({ controller: {} as never })
    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-marker_at_grid"]')
    expect(document.activeElement?.getAttribute('data-testid')).toBe('marker-at-grid-type-input')
    click('[data-testid="drawing-tool-measure"]')
    expect(document.activeElement?.querySelector('[data-testid="measurement-list"]')).not.toBeNull()
  })

  it('leaves drawing errors to the map alerts, where Map Tools cannot clip them [DON-381]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useDrawingStore.setState({ error: 'drawing sketch point: longitude must be finite' })

    render(React.createElement(DrawingToolbar))

    expect(document.querySelector('[data-testid="drawing-toolbar"] [data-testid="drawing-error"]')).toBeNull()
  })

  it('choosing a drawing tool arms it and changes nothing that is shown: no save is sent and no tick waits [DON-406 r6]', async () => {
    // Codex review round 6: a reveal started by a tool click ran after the
    // drawing was saved and hid it. Arming now touches no visibility at all;
    // a new drawing's layer is shown only inside its own save.
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const setActiveTool = vi.fn((tool: string) => useDrawingStore.setState({ activeTool: tool as never }))
    useDrawingStore.setState({ controller: { setActiveTool, cancelActiveTool: vi.fn() } as never, activeTool: 'select' })
    const catalog = await installHiddenMapToolsCatalog()
    const savedBefore = [...catalog.saved()]

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-search_area"]')
    click('[data-testid="drawing-tool-line"]')
    expect(setActiveTool.mock.calls.map(([tool]) => tool)).toEqual(['search_area', 'line'])
    expect(useLayerVisibilitySaveStore.getState().pending).toBe(0)
    await catalog.release()

    expect(catalog.saves()).toBe(0)
    expect([...catalog.saved()]).toEqual(savedBefore)
    expect(useLayerVisibilityStore.getState().groupVisibility.mapTools).toBe(false)
    expect(setActiveTool.mock.calls.map(([tool]) => tool)).toEqual(['search_area', 'line'])
    expect(document.querySelector('[data-testid="map-tools-visibility-error"]')).toBeNull()
  })

  it('choosing Measure arms it, changes nothing that is shown, and says plainly when Measurements are switched off [DON-406 r6]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const armMeasurement = vi.fn(() => useMeasurementStore.setState({ mode: 'armed' as never }))
    useMeasurementStore.setState({
      controller: { armMeasurement, cancelMeasurement: vi.fn(), registerPoint: vi.fn(), setHoverPoint: vi.fn(), clearMeasurements: vi.fn(), removeMeasurement: vi.fn() } as never,
      mode: 'idle' as never,
    })
    const catalog = await installHiddenMapToolsCatalog()

    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')
    expect(armMeasurement).toHaveBeenCalledTimes(1)
    await catalog.release()

    expect(catalog.saves()).toBe(0)
    expect(useLayerVisibilityStore.getState().measurementsVisible).toBe(false)
    expect(document.querySelector('[data-testid="measurement-hidden-hint"]')?.textContent)
      .toMatch(/^Measurements are switched off in Layers/u)
  })

  it('shows one note for each drawing that could not be saved, names the mission of one from another mission, and Dismiss removes just that one [DON-406 r7]', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    const { reportDrawingFailure } = await import('../../src/features/layers/layer-visibility-save-store')
    reportDrawingFailure({ missionId: 'mission-1', missionName: 'Glen Search', key: 'new:1', message: 'The new drawing "Line A" could not be saved (disk unavailable). Nothing was changed.' })
    reportDrawingFailure({ missionId: 'mission-1', missionName: 'Glen Search', key: 'move:label-1', message: 'The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.' })
    reportDrawingFailure({ missionId: 'mission-0', missionName: 'Yesterday', key: 'new:9', message: 'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed.' })
    render(React.createElement(DrawingToolbar))

    const notes = () => [...document.querySelectorAll('[data-testid="map-tools-drawing-failure"] p')].map((note) => note.textContent)
    expect(notes()).toEqual([
      'The new drawing "Line A" could not be saved (disk unavailable). Nothing was changed.',
      'The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.',
      'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed. It was for mission "Yesterday", which is no longer open.',
    ])
    click('[data-testid="map-tools-drawing-failure-dismiss"]')
    expect(notes()).toHaveLength(2)
    expect(notes()[0]).toBe('The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.')
  })

  it('says nothing about Layers when Measurements are shown', async () => {
    const { DrawingToolbar } = await import('../../src/components/drawing-toolbar')
    useMeasurementStore.setState({
      controller: { armMeasurement: vi.fn(), cancelMeasurement: vi.fn(), registerPoint: vi.fn(), setHoverPoint: vi.fn(), clearMeasurements: vi.fn(), removeMeasurement: vi.fn() } as never,
      mode: 'idle' as never,
    })
    render(React.createElement(DrawingToolbar))
    click('[data-testid="drawing-toolbar-expand"]')
    click('[data-testid="drawing-tool-measure"]')
    expect(document.querySelector('[data-testid="measurement-panel"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="measurement-hidden-hint"]')).toBeNull()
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
        removeMeasurement: vi.fn(),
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
  let saves = 0
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: async () => entries,
      patchMetadata: (input: PatchLayerCatalogMetadataInput) => new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => {
        saves += 1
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
    /** How many visibility saves were sent to the store. */
    saves: () => saves,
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
