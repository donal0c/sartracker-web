import { expect, test } from '@playwright/test'
import { expandAllLayers } from './helpers/layers'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

test.describe('M17 layer tree workflows', () => {
  test.use({ timezoneId: 'Europe/Dublin' })

  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Layer Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedLayerPanelData(page)
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
  })

  test('renders the nested layer tree and inspection workspace', async ({ page }) => {
    await expect(page.getByTestId('layer-tree')).toBeVisible()
    // Tracking moved to People, so Layers no longer lists it twice (DON-341).
    await expect(page.getByTestId('layer-row-group-tracking')).toHaveCount(0)
    await expect(page.getByTestId('layer-row-group-map-tools')).toBeVisible()
    await expect(page.getByText('Browser session storage only')).toHaveCount(0)
    await expect(page.getByText('SQLite persistence active (WAL mode).')).toHaveCount(0)

    await page.getByTestId('layer-select-feature-marker-marker-1').click()
    await expect(page.getByTestId('layer-inspector-title')).toContainText('Boot Print')

    // A device is inspected in Devices, opened from People (was: the Tracking layer item).
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('device-select-alpha').click()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Alpha Team')
    await expect(page.getByTestId('devices-inspector')).toContainText('alpha')
    await expect(page.getByTestId('device-inspector-last-seen-alpha')).toContainText(
      '09/04/2026, 17:00:00 GMT+01:00 (Europe/Dublin)',
    )
  })

  test('supports search, selection, aliasing, and item visibility', async ({
    page,
  }) => {
    await page.getByTestId('layer-tree-search').fill('Boot')
    await expect(page.getByTestId('layer-row-feature-marker-marker-1')).toBeVisible()
    await expect(page.getByTestId('layer-row-feature-drawing-drawing-1')).toBeHidden()

    await page.getByTestId('layer-tree-search').fill('')
    // Only items open their details in the new Layers panel, so the alias is set
    // on an item rather than on the Clues heading (DON-341).
    await page.getByTestId('layer-select-feature-marker-marker-1').click()
    await page.getByTestId('layer-alias-input').fill('Evidence')
    await page.getByTestId('layer-alias-save').click()
    await expect(page.getByTestId('layer-select-feature-marker-marker-1')).toContainText('Evidence')

    await page.getByTestId('layer-visibility-feature-marker-marker-1').click()
    await expect(page.getByTestId('layer-visibility-feature-marker-marker-1')).not.toBeChecked()
  })

  test('the inert Favorite control is gone from the tree row and inspector', async ({
    page,
  }) => {
    await expect(page.getByTestId('layer-inspector-favorite')).toHaveCount(0)
    await page.getByTestId('layer-select-feature-marker-marker-1').click()
    await expect(page.getByTestId('layer-inspector-favorite')).toHaveCount(0)
    await expect(page.getByTestId('layer-favorite-feature-marker-marker-1')).toHaveCount(0)
    await expect(page.getByTestId('layer-inspector-details')).not.toContainText('Favorite')
  })

  test('Move Up reorders a feature item within its layer', async ({ page }) => {
    // Boot Print sorts before Clue 02 by default. Selecting Clue 02 and moving it
    // up must visibly place it first in the Clues layer. (People are ordered in
    // the People panel now, so a marker layer stands in for them; DON-341.)
    const clueItems = page
      .getByTestId('layer-tree')
      .locator('[data-testid^="layer-row-feature-marker-"]')

    await expect(clueItems.first()).toHaveAttribute(
      'data-testid',
      'layer-row-feature-marker-marker-1',
    )

    await page.getByTestId('layer-select-feature-marker-marker-2').click()
    const moveUp = page.getByTestId('layer-move-up')
    await expect(moveUp).toBeEnabled()
    await moveUp.click()

    await expect(clueItems.first()).toHaveAttribute(
      'data-testid',
      'layer-row-feature-marker-marker-2',
    )
  })

  test('folding a heading hides its nested items and unfolding restores them', async ({
    page,
  }) => {
    // The new Layers panel folds each heading on its own; there is no Collapse All
    // or Expand All (DON-341).
    await expect(page.getByTestId('layer-row-feature-marker-marker-1')).toBeVisible()

    await page.getByTestId('layer-select-layer-markers-clues').click()
    await expect(page.getByTestId('layer-row-feature-marker-marker-1')).toBeHidden()
    await expect(page.getByTestId('layer-row-layer-markers-clues')).toBeVisible()

    await expandAllLayers(page)
    await expect(page.getByTestId('layer-row-feature-marker-marker-1')).toBeVisible()
  })

  test('expanded layer workspace fills available RHS vertical space [DON-132]', async ({
    page,
  }) => {
    const layerPanel = page.getByTestId('layer-panel')
    await expect(layerPanel).toBeVisible()

    // The layer tree should not have a small fixed max-height cap.
    // It should grow to fill the available space in the sidebar tab content.
    const layerTree = page.getByTestId('layer-tree')
    await expect(layerTree).toBeVisible()

    const tabContent = page.getByTestId('ws-layers-panel')
    await expect(tabContent).toBeVisible()

    // The layer panel should use most of the tab content height (at least 60%),
    // not be cramped into a small fixed-height box.
    const tabContentBox = await tabContent.boundingBox()
    const layerPanelBox = await layerPanel.boundingBox()
    expect(tabContentBox).not.toBeNull()
    expect(layerPanelBox).not.toBeNull()
    expect(layerPanelBox!.height).toBeGreaterThan(tabContentBox!.height * 0.6)
  })

  test('preserves expanded tree scroll while the catalog refreshes [DON-187]', async ({
    page,
  }) => {
    await expandAllLayers(page)
    const layerTree = page.getByTestId('layer-tree')
    await expect(layerTree).toBeVisible()

    // The expanded mission controls leave a compact workspace at 1280x720.
    // Exercise its outer scroll with the mouse before testing inner tree scroll.
    await page.getByTestId('layer-tree-search').hover()
    await page.mouse.wheel(0, 220)
    await expect.poll(() => layerTree.evaluate((element) => {
      const tree = element.getBoundingClientRect()
      const viewport = element.closest('[data-testid="ws-layers-panel"]')!.getBoundingClientRect()
      return Math.min(tree.bottom, viewport.bottom, window.innerHeight) - Math.max(tree.top, viewport.top, 0)
    })).toBeGreaterThan(96)

    const before = await layerTree.evaluate((element) => {
      element.scrollTop = element.scrollHeight
      return {
        maxScrollTop: element.scrollHeight - element.clientHeight,
        scrollTop: element.scrollTop,
      }
    })
    expect(before.maxScrollTop).toBeGreaterThan(0)
    expect(before.scrollTop).toBeGreaterThan(0)

    await page.evaluate(async () => {
      const { useLayerCatalogStore } = await import('/src/features/layers/layer-catalog-store.ts')
      useLayerCatalogStore.setState((current) => ({ ...current, loading: true }))
    })
    await expect.poll(async () => layerTree.evaluate((element) => element.scrollTop)).toBeGreaterThan(
      before.scrollTop - 5,
    )
    await expect(page.getByTestId('layer-row-feature-marker-marker-1')).toBeVisible()
    await page.screenshot({ path: 'test-results/don187-layer-tree-after-refresh.png' })
  })

  test('Search Areas off, then one area on, draws only that area; all on and off still work [DON-406]', async ({
    page,
  }) => {
    // Team report, 13.8: all areas could be switched off, but no single area
    // could then be switched back on by itself. People already works this way.
    await seedExtraSearchAreas(page)
    await expandAllLayers(page)
    const allAreas = page.getByTestId('layer-visibility-layer-drawings-search-area')
    const area = (id: string) => page.getByTestId(`layer-visibility-feature-drawing-${id}`)
    await expect(area('drawing-2')).toBeVisible()
    await centreMapOnSearchAreas(page)

    await allAreas.click()
    await expect(allAreas).not.toBeChecked()
    for (const id of ['drawing-1', 'drawing-2', 'drawing-3']) await expect(area(id)).not.toBeChecked()
    await expect.poll(() => readRenderedSearchAreaIds(page)).toEqual([])

    await area('drawing-2').click()
    await expect(area('drawing-2')).toBeChecked()
    await expect(area('drawing-1')).not.toBeChecked()
    await expect(area('drawing-3')).not.toBeChecked()
    await expect.poll(() => readRenderedSearchAreaIds(page)).toEqual(['drawing-2'])
    // Some areas shown, some hidden: the all-areas switch says so, as Everyone does.
    await expect(allAreas).toHaveAttribute('aria-checked', 'mixed')
    const filter = await page.evaluate(() => window.__SARTRACKER_MAP__?.getFilter('mission-drawings-fill') ?? null)
    expect(JSON.stringify(filter)).toContain('search_area')
    expect(JSON.stringify(filter)).toContain('drawing-1')
    expect(JSON.stringify(filter)).toContain('drawing-3')
    expect(JSON.stringify(filter)).not.toContain('drawing-2')
    await page.screenshot({ path: 'tmp/don406-one-search-area-on.png' })

    await allAreas.click()
    await expect(allAreas).toBeChecked()
    for (const id of ['drawing-1', 'drawing-2', 'drawing-3']) await expect(area(id)).toBeChecked()
    await expect.poll(() => readRenderedSearchAreaIds(page)).toEqual(['drawing-1', 'drawing-2', 'drawing-3'])

    await allAreas.click()
    await expect.poll(() => readRenderedSearchAreaIds(page)).toEqual([])
  })

  test('persists tree metadata and visibility across reload within the mission harness', async ({
    page,
  }) => {
    await page.getByTestId('layer-select-feature-marker-marker-1').click()
    await page.getByTestId('layer-alias-input').fill('Evidence')
    await page.getByTestId('layer-alias-save').click()
    await page.getByTestId('layer-visibility-feature-marker-marker-1').click()
    // One person's location is switched off in People now (DON-341).
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-position-bravo').click()
    await expect(page.getByTestId('ws-position-bravo')).not.toBeChecked()

    await page.reload()
    await waitForShell(page)
    // After a reload the start screen offers Resume first (DON-342).
    await expect(page.getByTestId('start-screen-resume')).toBeVisible()
    await page.getByTestId('start-screen-resume-btn').click()
    await seedLayerPanelData(page)
    await openWorkspacePanel(page, 'people')
    await expect(page.getByTestId('ws-position-bravo')).not.toBeChecked()
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)

    await expect(page.getByTestId('layer-visibility-feature-marker-marker-1')).not.toBeChecked()
    await expect(page.getByTestId('layer-select-feature-marker-marker-1')).toContainText('Evidence')
  })
})

async function waitForShell(page: import('@playwright/test').Page) {
  const title = page.getByTestId('app-title')
  await title.waitFor({ state: 'visible', timeout: 10000 })
  await expect(title).toContainText('SAR Tracker')
  await page.waitForSelector('canvas', { timeout: 15000 })
}

/** Adds two more search areas beside Sector Alpha, so one can be shown on its own. */
async function seedExtraSearchAreas(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    const [{ getBrowserHarnessStore }, { applyDrawingRuntime, useDrawingStore }] = await Promise.all([
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/drawings/drawing-store.ts'),
    ])
    const missionId = useDrawingStore.getState().activeMissionId
    if (missionId === null) throw new Error('Mission id was unavailable.')
    const harnessStore = getBrowserHarnessStore()
    const square = (west: number) => JSON.stringify({
      type: 'Polygon',
      coordinates: [[[west, 52], [west + 0.008, 52], [west + 0.008, 52.008], [west, 52.008], [west, 52]]],
    })
    await harnessStore.upsertDrawing({ id: 'drawing-2', mission_id: missionId, type: 'search_area', name: 'Sector Bravo', display_order: 2, geometry_json: square(-9.68) })
    await harnessStore.upsertDrawing({ id: 'drawing-3', mission_id: missionId, type: 'search_area', name: 'Sector Charlie', display_order: 3, geometry_json: square(-9.665) })
    applyDrawingRuntime({ ...useDrawingStore.getState(), drawings: await harnessStore.listDrawings(missionId) })
  })
}

async function centreMapOnSearchAreas(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) throw new Error('Map instance is unavailable.')
    map.jumpTo({ center: [-9.68, 52.005], zoom: 13 })
  })
}

/** The search areas MapLibre actually drew, read from the rendered fill layer. */
async function readRenderedSearchAreaIds(page: import('@playwright/test').Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) throw new Error('Map instance is unavailable.')
    const ids = map.queryRenderedFeatures(undefined, { layers: ['mission-drawings-fill'] })
      .map((feature) => String(feature.properties?.drawingId))
    return [...new Set(ids)].sort()
  })
}

async function seedLayerPanelData(page: import('@playwright/test').Page, retries = 1) {
  try {
    await page.evaluate(async () => {
      const [
        { applyTrackingSnapshot },
        { getBrowserHarnessStore },
        { applyDrawingRuntime },
        { applyMarkerRuntime },
      ] =
        await Promise.all([
          import('/src/features/tracking/tracking-store.ts'),
          import('/src/features/browser-validation/browser-harness-store.ts'),
          import('/src/features/drawings/drawing-store.ts'),
          import('/src/features/markers/marker-store.ts'),
        ])
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      if (raw === null) {
        throw new Error('Browser harness state was unavailable.')
      }

      const parsed = JSON.parse(raw) as { currentMissionId: string | null }
      const missionId = parsed.currentMissionId
      if (missionId === null) {
        throw new Error('Mission id was unavailable.')
      }

      applyTrackingSnapshot({
        devices: [
          {
            device_id: 'alpha',
            name: 'Alpha Team',
            status: 'online',
            last_seen: '2026-04-09T16:00:00.000Z',
            unique_id: null,
            category: null,
          },
          {
            device_id: 'bravo',
            name: 'Bravo Team',
            status: 'offline',
            last_seen: '2026-04-09T15:40:00.000Z',
            unique_id: null,
            category: null,
          },
        ],
        positions: [],
        breadcrumbs: [
          {
            id: 'breadcrumb-1',
            device_id: 'alpha',
            lat: 52,
            lon: -9.7,
            altitude: null,
            speed: null,
            battery: null,
            accuracy: null,
            timestamp: '2026-04-09T16:00:00.000Z',
            source: null,
            data_origin: 'live',
            cache_age_seconds: null,
            device_cache_stale: false,
          },
        ],
      })

      const harnessStore = getBrowserHarnessStore()
      for (let index = 0; index < 28; index += 1) {
        await harnessStore.upsertMarker({
          id: index === 0 ? 'marker-1' : `marker-${index + 1}`,
          mission_id: missionId,
          type: 'clue',
          name: index === 0 ? 'Boot Print' : `Clue ${String(index + 1).padStart(2, '0')}`,
          lat: 52 + index * 0.0001,
          lon: -9.7 - index * 0.0001,
          irish_grid_e: 480000 + index,
          irish_grid_n: 580000 + index,
          display_order: index + 1,
          clue_type: 'Footprint',
          confidence: 0.8,
        })
      }
      await harnessStore.upsertDrawing({
        id: 'drawing-1',
        mission_id: missionId,
        type: 'search_area',
        name: 'Sector Alpha',
        display_order: 1,
        geometry_json: JSON.stringify({
          type: 'Polygon',
          coordinates: [[
            [-9.7, 52],
            [-9.69, 52],
            [-9.69, 52.01],
            [-9.7, 52],
          ]],
        }),
      })
      applyMarkerRuntime({
        activeMissionId: missionId,
        markers: await harnessStore.listMarkers(missionId),
        loading: false,
        saving: false,
        error: null,
        dialog: null,
      })
      applyDrawingRuntime({
        activeMissionId: missionId,
        drawings: await harnessStore.listDrawings(missionId),
        loading: false,
        saving: false,
        error: null,
        activeTool: 'select',
        sketch: null,
        dialog: null,
        selectedDrawingId: null,
      })
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (retries > 0 && message.includes('Execution context was destroyed')) {
      await page.waitForLoadState('domcontentloaded')
      await seedLayerPanelData(page, retries - 1)
      return
    }
    throw error
  }
}
