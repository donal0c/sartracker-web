import { expect, test } from '@playwright/test'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'
import { expandAllLayers } from './helpers/layers'
import { armMapTool } from './helpers/map-tools'

test.describe('M9 measurement workflows', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Measurement Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    // Full map: the open Map Tools and its measurement list cover the left of
    // the map, so the map clicks below land to their right (DON-341).
    await backToFullMap(page)
    await page.getByTestId('drawing-toolbar-expand').click()
  })

  test('creates multiple measurements and clears them manually', async ({ page }) => {
    await expect(page.getByTestId('measurement-panel')).toBeHidden()
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('measurement-panel')).toBeHidden()
    await backToFullMap(page)

    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.getByTestId('measurement-status')).toContainText('Click the first point')
    await expect(page.locator('.maplibregl-canvas')).toHaveCSS('cursor', /crosshair|url/)

    await rightClickMap(page, { x: 680, y: 240 })
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await expect(page.getByTestId('measurement-status')).toContainText('Click the first point')
    await clickMap(page, { x: 680, y: 240 })
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')
    await clickMap(page, { x: 820, y: 300 })

    await expect(page.getByTestId('measurement-mode')).toHaveText('idle')
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toHaveCount(0)
    // Measuring done, the tool is idle and Map Tools is still open (DON-381).
    await expect(page.getByTestId('drawing-toolbar-collapse')).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    await expect(page.getByTestId('measurement-list')).toContainText(/km|m/)
    await expect(page.getByTestId('measurement-list')).toContainText(/True \d+°/)

    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 650, y: 200 })
    await clickMap(page, { x: 800, y: 230 })
    await expect(page.getByTestId('measurement-count')).toHaveText('2')

    await page.getByTestId('measurement-clear-btn').click()
    await expect(page.getByTestId('measurement-clear-confirmation')).toBeVisible()
    await page.getByTestId('measurement-clear-confirm-btn').click()
    await expect(page.getByTestId('measurement-count')).toHaveText('0')
    await expect(page.getByTestId('measurement-list')).toContainText('No active measurements.')
  })

  test('removes one numbered measurement; a fast repeat click never removes another; search area, marker and draft untouched; then clears all [DON-407]', async ({
    page,
  }) => {
    test.setTimeout(60_000)
    // A marker and a search area that removing a measurement must leave alone.
    await page.getByTestId('drawing-toolbar-collapse').click()
    await rightClickMap(page, { x: 520, y: 470 })
    await expect(page.getByTestId('marker-dialog')).toBeVisible()
    await page.getByTestId('marker-name-input').fill('Test Cairn')
    await page.getByTestId('marker-save-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await armMapTool(page, 'search_area')
    await clickMap(page, { x: 420, y: 160 })
    await clickMap(page, { x: 560, y: 160 })
    await clickMap(page, { x: 490, y: 260 })
    await rightClickMap(page, { x: 490, y: 260 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Sector Test')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()
    await page.getByTestId('drawing-toolbar-expand').click()

    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 680, y: 240 })
    await clickMap(page, { x: 820, y: 300 })
    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 650, y: 380 })
    await clickMap(page, { x: 900, y: 420 })
    await expect(page.getByTestId('measurement-count')).toHaveText('2')

    const items = page.getByTestId('measurement-list').locator('[data-testid^="measurement-item-"]')
    await expect(items).toHaveCount(2)
    const firstLabel = (await items.nth(0).locator('p').textContent())?.trim() ?? ''
    const secondLabel = (await items.nth(1).locator('p').textContent())?.trim() ?? ''
    expect(firstLabel).toMatch(/^#1 \d.*(km|m) True \d+°$/)
    expect(secondLabel).toMatch(/^#2 \d.*(km|m) True \d+°$/)
    await expect.poll(() => readRenderedMeasurements(page)).toEqual({
      lineLabels: [firstLabel, secondLabel],
      labelLabels: [firstLabel, secondLabel],
      drawnMatchesSource: true,
    })
    const othersBefore = await readRenderedOtherFeatureCounts(page)
    expect(othersBefore.markers).toBeGreaterThan(0)
    expect(othersBefore.drawings).toBeGreaterThan(0)

    // A measurement in progress while one is removed.
    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 600, y: 120 })
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')

    // Escape on the Remove question closes only the question (DON-407 r3).
    await items.nth(0).getByRole('button', { name: /^Remove measurement #1/ }).click()
    await expect(page.getByRole('group', { name: 'Remove measurement #1?' }))
      .toContainText(`Remove measurement #1 (${firstLabel.slice(3)})?`)
    await expect(page.getByRole('button', { name: 'Keep measurement #1' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Keep measurement #1' })).toBeHidden()
    await expect(page.getByTestId('measurement-mode')).toHaveText('armed')
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')

    // Three quick clicks at one spot on #1's Remove: whatever moves under the
    // pointer, #2 must never be removed.
    const removeFirst = items.nth(0).getByRole('button', { name: `Remove measurement ${firstLabel.replace(' ', ', ')}` })
    const box = await removeFirst.boundingBox()
    if (box === null) throw new Error('Remove button for #1 has no box.')
    const spot = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await page.mouse.dblclick(spot.x, spot.y)
    await page.mouse.click(spot.x, spot.y)
    await expect(page.getByTestId('measurement-list')).toContainText(secondLabel)

    // Remove #1 deliberately if the quick clicks only opened its question.
    const confirmFirst = page.getByRole('button', { name: `Yes, remove measurement ${firstLabel.split(' ')[0]}` })
    if (await confirmFirst.isVisible()) await confirmFirst.click()
    const keepOpen = page.getByRole('button', { name: /^Keep measurement/ })
    if (await keepOpen.isVisible()) await keepOpen.click()

    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    await expect(items).toHaveCount(1)
    await expect(items.nth(0).locator('p')).toHaveText(secondLabel)
    await expect.poll(() => readRenderedMeasurements(page)).toEqual({
      lineLabels: [secondLabel],
      labelLabels: [secondLabel],
      drawnMatchesSource: true,
    })
    expect(await readRenderedOtherFeatureCounts(page)).toEqual(othersBefore)
    await expect(page.getByTestId('measurement-mode')).toHaveText('armed')
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')
    await page.screenshot({ path: 'tmp/don-407/after-remove-one.png' })
    await page.keyboard.press('Escape')

    await page.getByTestId('measurement-clear-btn').click()
    await page.getByTestId('measurement-clear-confirm-btn').click()
    await expect(page.getByTestId('measurement-count')).toHaveText('0')
    await expect(page.getByTestId('measurement-list')).toContainText('No active measurements.')
    await expect.poll(() => readRenderedMeasurements(page)).toEqual({
      lineLabels: [],
      labelLabels: [],
      drawnMatchesSource: true,
    })
    expect(await readRenderedOtherFeatureCounts(page)).toEqual(othersBefore)
  })

  test('cancels measurement mode with escape and clears measurements on mission finish', async ({
    page,
  }) => {
    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 680, y: 240 })
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('measurement-mode')).toHaveText('idle')
    await expect(page.getByTestId('measurement-status')).toContainText('Ready to measure')

    await page.getByTestId('drawing-tool-measure').click()
    await clickMap(page, { x: 680, y: 240 })
    await clickMap(page, { x: 820, y: 300 })
    await expect(page.getByTestId('measurement-count')).toHaveText('1')

    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page
      .getByTestId('mission-finish-dialog')
      .getByRole('button', { name: 'Confirm Finish' })
      .click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
    await expect(page.getByTestId('measurement-count')).toHaveText('0')
    await expect(page.getByTestId('drawing-tool-measure')).toBeDisabled()
  })

  test('hands map control cleanly between measurement mode and drawing tools', async ({
    page,
  }) => {
    await page.getByTestId('drawing-tool-line').click()
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toContainText('Line')

    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.getByTestId('measurement-mode')).toHaveText('armed')
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toContainText('Measure')

    await page.getByTestId('drawing-tool-search_area').click()
    await expect(page.getByTestId('measurement-panel')).toBeHidden()
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toContainText('Search Area')
  })

  test('measures from Map Tools and shows the same true bearing in Layers [DON-424]', async ({ page }) => {
    await expect(page.getByTestId('drawing-toolbar')).toContainText('Map Tools')

    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.getByTestId('measurement-mode')).toHaveText('armed')
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toContainText('Measure')

    await clickMap(page, { x: 680, y: 240 })
    await clickMap(page, { x: 820, y: 300 })
    await expect(page.getByTestId('measurement-mode')).toHaveText('idle')
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    const readout = page.getByTestId(/^measurement-readout-/)
    await expect(readout).toHaveText(/^#1 .* True \d+°$/)
    const label = await readout.innerText()
    await page.getByTestId('drawing-toolbar-collapse').click()
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    const row = page.getByTestId(/^layer-select-feature-measurement-/)
    await expect(row).toHaveText(label)
    await row.scrollIntoViewIfNeeded()
    await expect(row).toBeInViewport()
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await row.click()
    await expect(page.getByTestId('layer-inspector-title')).toHaveText(label)
    await page.screenshot({ path: 'tmp/don-424/layers.png' })
  })

  test('with Map Tools off, what a tool is drawing still shows; choosing a tool changes nothing in Layers; a saved drawing shows its own layer [DON-406]', async ({
    page,
  }) => {
    // Choosing a tool switches nothing on (DON-406 round 6), and the operator
    // never draws blind (round 7): the sketch and the measurement in hand show
    // whatever Layers says. Layers governs only what has been saved.
    await hideMapToolsGroup(page)

    await page.getByTestId('drawing-tool-measure').click({ force: true })
    await expect(page.getByTestId('measurement-hidden-hint')).toContainText('Measurements are switched off in Layers')
    await clickMap(page, { x: 680, y: 240 })
    // The first point of the measurement in hand is on the map.
    await expect
      .poll(async () => readRenderedFeatureCount(page, ['mission-measurement-preview-point', 'mission-measurement-preview-line']))
      .toBeGreaterThan(0)
    await clickMap(page, { x: 820, y: 300 })
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    await expect(page.getByTestId('measurement-list')).toContainText(/True \d+°/)
    await expect(page.getByTestId('measurement-mode')).toHaveText('idle')
    expect((await readVisibilityState(page)).groupVisibility.mapTools).toBe(false)
    // Measure is put down: with Measurements off, the finished line leaves the map.
    await expect
      .poll(async () => readRenderedFeatureCount(page, ['mission-measurements-line', 'mission-measurements-label']))
      .toBe(0)
    // Armed again, measurements already made still follow Layers: none comes back.
    await page.getByTestId('drawing-tool-measure').click({ force: true })
    await expect(page.getByTestId('measurement-mode')).toHaveText('armed')
    expect(await readRenderedFeatureCount(page, ['mission-measurements-line', 'mission-measurements-label'])).toBe(0)
    await page.getByTestId('drawing-tool-measure').click({ force: true })
    await expect(page.getByTestId('measurement-mode')).toHaveText('idle')

    // Three Search Area corners with Map Tools off give a visible sketch.
    await armMapTool(page, 'search_area')
    expect((await readVisibilityState(page)).groupVisibility.mapTools).toBe(false)
    await clickMap(page, { x: 440, y: 180 })
    await clickMap(page, { x: 620, y: 180 })
    await clickMap(page, { x: 540, y: 340 })
    await expect
      .poll(async () => readRenderedFeatureCount(page, ['mission-drawing-preview-fill']))
      .toBeGreaterThan(0)
    await expect
      .poll(async () => readRenderedFeatureCount(page, ['mission-drawing-preview-point']))
      .toBeGreaterThanOrEqual(3)
    await page.screenshot({ path: 'tmp/don406-sketch-with-map-tools-off.png' })
    await page.keyboard.press('Escape')

    await armMapTool(page, 'line')
    expect((await readVisibilityState(page)).groupVisibility.mapTools).toBe(false)
    await clickMap(page, { x: 440, y: 260 })
    await clickMap(page, { x: 600, y: 320 })
    // The line being drawn is on the map before Save, with Map Tools still off.
    await expect
      .poll(async () => readRenderedFeatureCount(page, ['mission-drawing-preview-line']))
      .toBeGreaterThan(0)
    expect((await readVisibilityState(page)).groupVisibility.mapTools).toBe(false)
    await rightClickMap(page, { x: 600, y: 320 })
    await page.getByTestId('drawing-dialog').waitFor({ state: 'visible', timeout: 5000 })
    await page.getByTestId('drawing-name-input').fill('Visible line after hidden catalog')
    await page.getByTestId('drawing-save-btn').click()
    await page.getByTestId('drawing-dialog').waitFor({ state: 'hidden', timeout: 5000 })
    await expect
      .poll(async () => readRenderedFeatureCount(page, [
        'mission-drawings-line',
        'mission-drawings-label',
      ]))
      .toBeGreaterThan(0)
    // Saving the line opened Map Tools for the line only: Measurements stay off.
    const visibility = await readVisibilityState(page)
    expect(visibility.groupVisibility.mapTools).toBe(true)
    expect(visibility.drawingTypeVisibility.line).toBe(true)
    expect(visibility.measurementsVisible).toBe(false)
    expect(await readRenderedFeatureCount(page, ['mission-measurements-line', 'mission-measurements-label'])).toBe(0)
  })
})

/** Closes whichever side panel is open (Tools opens over Layers), leaving the whole map. */
async function backToFullMap(page: import('@playwright/test').Page) {
  const fullMap = page.getByTestId('ws-full-map')
  if ((await fullMap.textContent())?.trim() === 'Full map') await fullMap.click()
  await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'true')
}

/** How far right the clicks move so they clear the open Map Tools (DON-341). */
const CLEAR_OF_MAP_TOOLS = 220

async function clickMap(
  page: import('@playwright/test').Page,
  position: { x: number; y: number },
) {
  await page.getByTestId('map-container').click({ position: { x: position.x + CLEAR_OF_MAP_TOOLS, y: position.y } })
}

async function rightClickMap(
  page: import('@playwright/test').Page,
  position: { x: number; y: number },
) {
  await page.getByTestId('map-container').click({ position: { x: position.x + CLEAR_OF_MAP_TOOLS, y: position.y }, button: 'right' })
}

async function hideMapToolsGroup(page: import('@playwright/test').Page) {
  // The Layers panel always lists hidden items, unticked (DON-341).
  await openWorkspacePanel(page, 'layers')
  const mapToolsGroup = page.getByTestId('layer-visibility-group-map-tools')
  await expect(mapToolsGroup).toBeVisible()
  // A dash means only some of Map Tools is shown: ticking it shows everything,
  // and a second click hides everything, as Everyone does in People (DON-406).
  if (await mapToolsGroup.getAttribute('aria-checked') === 'mixed') {
    await mapToolsGroup.click()
    await expect(mapToolsGroup).toBeChecked()
  }
  if (await mapToolsGroup.isChecked()) {
    await mapToolsGroup.click()
  }
  await expect
    .poll(async () => (await readVisibilityState(page)).groupVisibility.mapTools)
    .toBe(false)
  await backToFullMap(page)
}

async function readVisibilityState(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const { useLayerVisibilityStore } = await import(
      '/src/features/layers/layer-visibility-store.ts'
    )
    const state = useLayerVisibilityStore.getState()
    return {
      groupVisibility: { ...state.groupVisibility },
      drawingTypeVisibility: { ...state.drawingTypeVisibility },
      measurementsVisible: state.measurementsVisible,
    }
  })
}

async function readRenderedFeatureCount(
  page: import('@playwright/test').Page,
  layers: readonly string[],
) {
  return page.evaluate((layerIds) => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }
    return map.queryRenderedFeatures({ layers: [...layerIds] }).length
  }, layers)
}

/**
 * Reads what the map holds and draws for measurements. The source data gives
 * an exact count per measurement (one line, one label each), so a duplicate
 * line carrying a surviving ID is caught; the drawn layers, where tiles may
 * split one line into several features, must show exactly those IDs.
 */
async function readRenderedMeasurements(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }
    const source = map.getSource('mission-measurements') as
      | { getData: () => Promise<GeoJSON.GeoJSON> }
      | undefined
    if (source === undefined) {
      throw new Error('Measurement source is unavailable.')
    }
    const data = await source.getData()
    const features = data.type === 'FeatureCollection' ? data.features : []
    const sourceOf = (kind: string) =>
      features
        .filter((feature) => feature.properties?.featureKind === kind)
        .map((feature) => `${String(feature.properties?.measurementId)}=${String(feature.properties?.label)}`)
        .sort()
    const drawnOf = (layer: string) => {
      const labels = new Map<string, string>()
      for (const feature of map.queryRenderedFeatures({ layers: [layer] })) {
        labels.set(String(feature.properties?.measurementId), String(feature.properties?.label ?? ''))
      }
      return [...labels.entries()].map(([id, label]) => `${id}=${label}`).sort()
    }
    const sourceLines = sourceOf('line')
    const sourceLabels = sourceOf('label')
    const drawnLines = drawnOf('mission-measurements-line')
    const drawnLabels = drawnOf('mission-measurements-label')
    const strip = (entries: readonly string[]) => entries.map((entry) => entry.slice(entry.indexOf('=') + 1)).sort()
    return {
      // Exact, one entry per feature in the map's data.
      lineLabels: strip(sourceLines),
      labelLabels: strip(sourceLabels),
      // Drawn on screen: exactly the same measurements.
      drawnMatchesSource:
        JSON.stringify(drawnLines) === JSON.stringify(sourceLines) &&
        JSON.stringify(drawnLabels) === JSON.stringify(sourceLabels),
    }
  })
}

/** Counts drawn marker and drawing features, which removing a measurement must not change. */
async function readRenderedOtherFeatureCounts(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }
    const layersOf = (source: string) =>
      (map.getStyle().layers ?? [])
        .filter((layer) => 'source' in layer && layer.source === source)
        .map((layer) => layer.id)
    return {
      markers: map.queryRenderedFeatures({ layers: layersOf('mission-markers') }).length,
      drawings: map.queryRenderedFeatures({ layers: layersOf('mission-drawings') }).length,
    }
  })
}
