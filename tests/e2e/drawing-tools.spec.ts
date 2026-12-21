import { expect, test } from '@playwright/test'
import { openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'
import { armMapTool } from './helpers/map-tools'

test.describe('M8 drawing workflows', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title'); await title.waitFor({ state: 'visible', timeout: 10000 }); await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Drawing Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await page.getByTestId('drawing-toolbar-expand').click()
  })

  test('shows how to finish a Search Area while the tool is armed [DON-300]', async ({ page }) => {
    await armMapTool(page, 'search_area')
    const hint = page.getByTestId('drawing-tool-hint')
    await expect(hint).toContainText('double-click or right-click to finish')
    await page.getByTestId('drawing-toolbar').screenshot({ path: 'test-results/don-300-search-area-hint.png' })
  })

  test('creates a line drawing from the toolbar and persists it', async ({ page }) => {
    await armMapTool(page, 'line')
    await clickMap(page, { x: 420, y: 240 })
    await clickMap(page, { x: 560, y: 300 })
    await rightClickMap(page, { x: 560, y: 300 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByTestId('drawing-name-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('drawing-description-input')).toHaveAttribute('maxlength', '2000')
    await expect(page.getByTestId('drawing-line-distance-readout')).toContainText('Distance')
    await page.getByTestId('drawing-line-observation-date').fill('2026-12-04')
    await expect(page.getByTestId('drawing-line-bearing-readout')).toContainText('True')
    await expect(page.getByTestId('drawing-line-bearing-readout')).toContainText('Magnetic')
    await expect(page.getByTestId('drawing-line-endpoint-readout')).toContainText('End point')
    await page.getByTestId('drawing-name-input').fill('Ingress Line')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    const drawings = await readMissionDrawings(page)
    expect(drawings.some((drawing) => drawing.type === 'line' && drawing.name === 'Ingress Line')).toBe(true)
  })

  test('shows rejected sketch input in the toolbar when no dialog is open', async ({ page }) => {
    await armMapTool(page, 'line')

    await page.evaluate(async () => {
      const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
      const controller = useDrawingStore.getState().controller
      if (controller === null) {
        throw new Error('Drawing runtime controller was not ready.')
      }
      controller.appendSketchPoint(Number.NaN, 52)
    })

    await expect(page.getByTestId('drawing-error')).toContainText('longitude must be finite')
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()
  })

  test('creates a search area with metadata', async ({ page }) => {
    await armMapTool(page, 'search_area')
    await clickMap(page, { x: 440, y: 180 })
    await clickMap(page, { x: 620, y: 180 })
    await clickMap(page, { x: 540, y: 340 })
    await rightClickMap(page, { x: 540, y: 340 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByTestId('drawing-name-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('drawing-description-input')).toHaveAttribute('maxlength', '2000')
    await expect(page.getByTestId('drawing-search-area-team-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('drawing-search-area-terrain-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('drawing-search-area-notes-input')).toHaveAttribute('maxlength', '2000')
    await page.getByTestId('drawing-name-input').fill('Sector Alpha')
    await page.getByTestId('drawing-search-area-team-input').fill('Team 1')
    await page.getByTestId('drawing-search-area-status-input').selectOption('Assigned')
    await page.getByTestId('drawing-search-area-poa-input').fill('35')
    await page.getByTestId('drawing-search-area-label-font-size-input').fill('16')
    await page.getByTestId('drawing-search-area-fill-color-input-hex').fill('#0EA5E9')
    await expect(page.getByTestId('drawing-search-area-terrain-input')).toBeEditable()
    await page.getByTestId('drawing-search-area-terrain-input').fill('Rocky ground')
    await page.getByTestId('drawing-search-area-notes-input').fill('Approach from east ridge')
    await page.getByTestId('drawing-save-btn').click()

    const drawings = await readMissionDrawings(page)
    const drawing = drawings.find((candidate) => candidate.name === 'Sector Alpha')
    expect(drawing?.type).toBe('search_area')
    expect(drawing?.metadata_json).toContain('Assigned')
    expect(drawing?.metadata_json).toContain('Team 1')
    expect(drawing?.metadata_json).toContain('"labelFontSize":16')
    expect(drawing?.metadata_json).toContain('"fillColor":"#0EA5E9"')
  })

  test('creates LPB range rings and bearing lines with conversion', async ({ page }) => {
    await armMapTool(page, 'range_ring')
    await clickMap(page, { x: 500, y: 240 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('LPB Hiker')
    await page.getByTestId('drawing-range-ring-mode-lpb').click()
    await page.getByTestId('drawing-range-ring-lpb-category-input').selectOption('hiker')
    await page.getByTestId('drawing-save-btn').click()

    await armMapTool(page, 'bearing_line')
    await clickMap(page, { x: 620, y: 260 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Bearing East')
    await page.getByTestId('drawing-bearing-type-input').selectOption('magnetic')
    await page.getByTestId('drawing-bearing-input').fill('90')
    await page.getByTestId('drawing-bearing-distance-input').fill('2000')
    await page.getByTestId('drawing-bearing-observation-date').fill('2026-12-04')
    await expect(page.getByTestId('drawing-bearing-conversion')).toHaveText(/True 8\d\.\d° \/ Magnetic 90\.0° \(WMM2025, 2026-12-04, \d\.\d{3}° west\)/u)
    await page.getByTestId('drawing-save-btn').click()

    const drawings = await readMissionDrawings(page)
    expect(drawings.some((drawing) => drawing.name === 'LPB Hiker' && drawing.type === 'range_ring')).toBe(true)
    expect(drawings.some((drawing) => drawing.name === 'Bearing East' && drawing.type === 'bearing_line')).toBe(true)
  })

  test('blocks unsupported magnetic dates and still saves true input', async ({ page }) => {
    await armMapTool(page, 'bearing_line')
    await clickMap(page, { x: 620, y: 260 })
    await page.getByTestId('drawing-name-input').fill('Expired model')
    await page.getByTestId('drawing-bearing-type-input').selectOption('magnetic')
    const date = page.getByTestId('drawing-bearing-observation-date')
    const conversion = page.getByTestId('drawing-bearing-conversion')
    await date.fill('2024-12-31')
    await expect(conversion).toContainText('WMM2025 starts on 1 January 2025.')
    await expect(page.getByTestId('drawing-save-btn')).toBeDisabled()
    await date.fill('2030-01-01')
    await expect(conversion).toContainText('WMM2025 expires on 31 December 2029.')
    await expect(page.getByTestId('drawing-save-btn')).toBeDisabled()
    expect((await readMissionDrawings(page)).find((drawing) => drawing.name === 'Expired model')).toBeUndefined()
    await page.getByTestId('drawing-bearing-type-input').selectOption('true')
    await expect(conversion).toContainText('True 0.0°')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()
    const saved = (await readMissionDrawings(page)).find((drawing) => drawing.name === 'Expired model')
    expect(JSON.parse(saved?.metadata_json ?? 'null')).toMatchObject({
      inputBearingType: 'true', declination: { degreesEast: null, reason: 'expired', observationDate: '2030-01-01' },
    })
  })

  for (const legacy of [
    { source: 'old magnetic', distance: 1000, metadata: 'bearing_line', warning: 'Review plotted line' },
    { source: 'missing distance', distance: null, metadata: 'bearing_line', warning: 'Review plotted line' },
    { source: 'unknown origin', distance: 1000, metadata: 'line', warning: 'Bearing source unknown' },
  ] as const) {
    test(`warns on ${legacy.source} and preserves the retained bearing on rename`, async ({ page }) => {
      const recorded = await page.evaluate(async ({ distance, metadata }) => {
        const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
        const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
        const { activeMissionId } = useDrawingStore.getState()
        if (activeMissionId === null) throw new Error('Mission was not loaded.')
        return getBrowserHarnessStore().upsertDrawing({
          id: 'old-bearing', mission_id: activeMissionId, display_order: 0,
          type: 'bearing_line', name: 'Retained bearing line', distance_m: distance,
          label: '1.00 km @ 94.5°T / 90.0°M',
          geometry_json: '{"type":"LineString","coordinates":[[-9.5044,52.0599],[-9.49,52.059]]}',
          metadata_json: metadata === 'bearing_line'
            ? '{"kind":"bearing_line","origin":[-9.5044,52.0599],"inputBearingType":"magnetic","inputBearing":90,"trueBearing":94.5}'
            : '{"kind":"line","declination":{"model":"WMM2025","observationDate":"2026-12-04","degreesEast":-2.162}}',
        })
      }, legacy)
      await page.reload()
      await page.getByRole('button', { name: 'Resume Drawing Mission' }).click()
      await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
      await openWorkspacePanel(page, 'layers')
      await page.getByTestId('layer-tree-search').fill('Retained bearing line')
      await page.getByTestId('layer-tree').getByRole('button', { name: 'Retained bearing line', exact: true }).click()
      await page.getByTestId('layer-inspector').locator('summary').click()
      await expect(page.getByTestId('layer-inspector-details').getByText(legacy.warning, { exact: true })).toBeVisible()
      await page.getByTestId('layer-edit-drawing-btn').click()
      const dialog = page.getByTestId('drawing-dialog')
      const save = page.getByTestId('drawing-save-btn')
      await expect(page.getByTestId('drawing-bearing-warning')).toContainText(legacy.warning)
      if (legacy.metadata === 'bearing_line') {
        await expect(page.getByTestId('drawing-bearing-observation-date')).toHaveValue('')
      } else {
        await expect(dialog).not.toContainText('WMM2025')
      }
      if (legacy.distance === null) {
        const bearing = page.getByTestId('drawing-bearing-input')
        await bearing.fill('91')
        await expect(save).toBeDisabled()
        await expect(dialog).toContainText('Distance must be greater than zero')
        await bearing.fill('90')
      }
      await expect(dialog).toContainText('1.00 km @ 94.5°T / 90.0°M')
      await page.screenshot({ path: test.info().outputPath('legacy-bearing-warning.png'), fullPage: true })
      await page.getByTestId('drawing-name-input').fill('Renamed magnetic line')
      await expect(save).toBeEnabled()
      await save.click()
      await expect(dialog).toBeHidden()
      expect((await readMissionDrawings(page)).find((drawing) => drawing.name === 'Renamed magnetic line')).toMatchObject({
        geometry_json: recorded.geometry_json, metadata_json: recorded.metadata_json, label: recorded.label,
        distance_m: recorded.distance_m,
      })
    })
  }

  for (const fixture of [
    { type: 'search_sector', missing: 'centre', metadata: null },
    { type: 'search_sector', missing: 'radius', metadata: { kind: 'search_sector', center: [-9.744, 51.999], startBearing: 0, endBearing: 90 } },
    { type: 'range_ring', missing: 'LPB category', metadata: { kind: 'range_ring', center: [-9.744, 51.999], mode: 'lpb', radiiM: [800] } },
  ] as const) {
    test(`preserves a ${fixture.type} with no saved ${fixture.missing} on a text edit [DON-430]`, async ({ page }) => {
      const recorded = await page.evaluate(async ({ type, metadata }) => {
        const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
        const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
        const { activeMissionId } = useDrawingStore.getState()
        if (activeMissionId === null) throw new Error('Mission was not loaded.')
        return getBrowserHarnessStore().upsertDrawing({
          id: 'old-sector', mission_id: activeMissionId, display_order: 0,
          type, name: 'Recorded shape', label: 'Original label',
          geometry_json: type === 'search_sector'
            ? '{"type":"Polygon","coordinates":[[[-9.744,51.999],[-9.744,52.044],[-9.671,51.999],[-9.744,51.999]]]}'
            : '{"type":"MultiPolygon","coordinates":[[[[-9.744,52.006],[-9.732,51.999],[-9.744,51.992],[-9.756,51.999],[-9.744,52.006]]]]}',
          metadata_json: metadata === null ? null : JSON.stringify(metadata),
        })
      }, fixture)
      await page.reload()
      await page.getByRole('button', { name: 'Resume Drawing Mission' }).click()
      await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
      await openWorkspacePanel(page, 'layers')
      await page.getByTestId('layer-tree-search').fill('Recorded shape')
      await page.getByTestId('layer-tree').getByRole('button', { name: 'Recorded shape', exact: true }).click()
      await page.getByTestId('layer-edit-drawing-btn').click()
      const dialog = page.getByTestId('drawing-dialog')
      await expect(dialog).toContainText(fixture.metadata === null ? 'The original centre is unavailable' : 'The saved shape settings cannot be used')
      await expect(page.getByTestId('drawing-range-ring-lpb-category-input')).toHaveCount(0)
      await expect(page.getByTestId('drawing-sector-grid-readout')).toHaveCount(0)
      await page.screenshot({ path: test.info().outputPath('legacy-shape.png') })
      await page.getByTestId('drawing-name-input').fill('Renamed shape')
      await page.getByTestId('drawing-save-btn').click()
      await expect(dialog).toBeHidden()
      expect((await readMissionDrawings(page)).find((drawing) => drawing.name === 'Renamed shape'))
        .toMatchObject({ geometry_json: recorded.geometry_json, metadata_json: recorded.metadata_json, label: recorded.label })
    })
  }

  test('creates a search sector and supports escape cancellation', async ({ page }) => {
    await armMapTool(page, 'search_sector')
    await clickMap(page, { x: 360, y: 260 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Sector North')
    await page.getByTestId('drawing-sector-start-input').fill('350')
    await page.getByTestId('drawing-sector-end-input').fill('20')
    await page.getByTestId('drawing-sector-radius-input').fill('1500')
    await expect(page.getByTestId('drawing-name-input')).toHaveValue('Sector North')
    await expect(page.getByTestId('drawing-sector-start-input')).toHaveValue('350')
    await expect(page.getByTestId('drawing-sector-end-input')).toHaveValue('20')
    await expect(page.getByTestId('drawing-sector-radius-input')).toHaveValue('1500')
    await page.getByTestId('drawing-save-btn').click()

    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-line').click({ force: true })
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('drawing-toolbar-active-mode')).toHaveCount(0)
    // Escape disarmed the tool and left Map Tools open (DON-381).
    await expect(page.getByTestId('drawing-toolbar-collapse')).toHaveAttribute('aria-expanded', 'true')

    const drawings = await readMissionDrawings(page)
    expect(drawings.some((drawing) => drawing.name === 'Sector North' && drawing.type === 'search_sector')).toBe(true)
  })

  test('keeps search sector draft fields when the radius input is used [DON-188]', async ({
    page,
  }) => {
    await armMapTool(page, 'search_sector')
    await clickMap(page, { x: 360, y: 260 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Sector Hold')
    await page.getByTestId('drawing-sector-start-input').fill('120')
    await page.getByTestId('drawing-sector-end-input').fill('210')
    await expect(page.getByTestId('drawing-sector-grid-readout')).toContainText('Irish Grid')
    await expect(page.getByText('Centre', { exact: true })).toHaveCount(0)
    await page.getByTestId('drawing-sector-radius-input').fill('1800')

    await expect(page.getByTestId('drawing-name-input')).toHaveValue('Sector Hold')
    await expect(page.getByTestId('drawing-sector-start-input')).toHaveValue('120')
    await expect(page.getByTestId('drawing-sector-end-input')).toHaveValue('210')
    await expect(page.getByTestId('drawing-sector-radius-input')).toHaveValue('1800')
  })

  test('renders a visible full-circle search sector entered as 360 -> 0 (DON-170)', async ({ page }) => {
    await armMapTool(page, 'search_sector')
    await clickMap(page, { x: 360, y: 260 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Full Circle')
    // 360 -> 0 is the natural way an operator expresses a full search circle. Before the
    // fix this collapsed to a zero-area, invisible polygon.
    await page.getByTestId('drawing-sector-start-input').fill('360')
    await page.getByTestId('drawing-sector-end-input').fill('0')
    await page.getByTestId('drawing-sector-radius-input').fill('1500')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    const geometry = await readSearchSectorGeometry(page, 'Full Circle')
    expect(geometry).not.toBeNull()
    const ring = geometry!.coordinates[0]!
    // A genuine full circle produces the full arc (37 points) plus the centre close,
    // not a degenerate spike, and spans a real longitude/latitude extent.
    expect(ring.length).toBeGreaterThan(10)
    const lons = ring.map((point) => point[0])
    const lats = ring.map((point) => point[1])
    const lonSpan = Math.max(...lons) - Math.min(...lons)
    const latSpan = Math.max(...lats) - Math.min(...lats)
    expect(lonSpan).toBeGreaterThan(0.005)
    expect(latSpan).toBeGreaterThan(0.005)
  })

  test('DON-196: simplifies drawing details and supports hidden search-area labels', async ({
    page,
  }) => {
    await armMapTool(page, 'text_label')
    await clickMap(page, { x: 540, y: 220 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByText('Anchor', { exact: true })).toHaveCount(0)
    await expect(page.getByText('Rotation', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId('drawing-text-label-rotation-input')).toHaveCount(0)
    await page.getByTestId('drawing-text-label-text-input').fill('Temporary CP')
    await page.getByTestId('drawing-save-btn').click()

    await armMapTool(page, 'range_ring')
    await clickMap(page, { x: 500, y: 240 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByText('Centre', { exact: true })).toHaveCount(0)
    await expect(page.getByText('Mode', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId('drawing-name-required')).toBeVisible()
    await expect(page.getByTestId('drawing-range-ring-radius-required')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Urgent Rings')
    await page.getByTestId('drawing-range-ring-radius-input').fill('600')
    await page.getByTestId('drawing-save-btn').click()

    await armMapTool(page, 'search_sector')
    await clickMap(page, { x: 360, y: 260 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByText('Centre', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId('drawing-sector-grid-readout')).toContainText('Irish Grid')
    await expect(page.getByTestId('drawing-name-required')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Sector Required')
    await page.getByTestId('drawing-sector-start-input').fill('45')
    await page.getByTestId('drawing-sector-end-input').fill('120')
    await page.getByTestId('drawing-sector-radius-input').fill('1200')
    await page.getByTestId('drawing-save-btn').click()

    await armMapTool(page, 'search_area')
    await clickMap(page, { x: 440, y: 180 })
    await clickMap(page, { x: 620, y: 180 })
    await clickMap(page, { x: 540, y: 340 })
    await rightClickMap(page, { x: 540, y: 340 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Hidden Area Label')
    await expect(page.getByTestId('drawing-search-area-fill-color-input-hex')).toHaveValue('#F43F5E')
    await page.getByTestId('drawing-search-area-show-label-input').uncheck()
    await page.getByTestId('drawing-save-btn').click()

    const drawings = await readMissionDrawings(page)
    const searchArea = drawings.find((drawing) => drawing.name === 'Hidden Area Label')
    expect(searchArea?.type).toBe('search_area')
    expect(searchArea?.label).toBeNull()
    expect(searchArea?.color).toBe('#F43F5E')
    expect(searchArea?.metadata_json).toContain('"showLabel":false')
  })

  test('creates, edits, and exposes text labels through the layer tree', async ({ page }) => {
    await armMapTool(page, 'text_label')
    await clickMap(page, { x: 540, y: 220 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-text-label-text-input').fill('Landing Zone')
    await page.getByTestId('drawing-text-label-font-size-input').fill('18')
    await page.getByTestId('drawing-text-label-color-input-hex').fill('#FFCC00')
    await page.getByTestId('drawing-save-btn').click()

    const drawings = await readMissionDrawings(page)
    expect(drawings.some((drawing) => drawing.type === 'text_label' && drawing.name === 'Landing Zone')).toBe(true)

    await clickMap(page, { x: 540, y: 220 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-text-label-text-input').fill('Updated Landing Zone')
    await page.getByTestId('drawing-save-btn').click()

    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-panel').scrollIntoViewIfNeeded()
    await page.getByTestId('layer-tree-search').fill('Updated Landing')
    await expect(page.getByText('Text Labels')).toBeVisible()
    await expect(page.getByText('Updated Landing Zone')).toBeVisible()
  })

  for (const interruption of [
    'pointercancel', 'lostpointercapture', 'blur', 'tool change', 'pan already disabled',
    'missed release', 'drawing refresh', 'mouse re-entry', 'chorded buttons', 'secondary release',
  ] as const) {
    test(`DON-426: ${interruption} preserves pan state and label position`, async ({ page }) => {
      await armMapTool(page, 'text_label')
      await clickMap(page, { x: 540, y: 220 })
      await page.getByTestId('drawing-text-label-text-input').fill('Ridge')
      await page.getByTestId('drawing-save-btn').click()
      await expect(page.getByTestId('drawing-dialog')).toBeHidden()
      const before = await readTextLabelCoordinates(page, 'Ridge')
      expect(before).not.toBeNull()
      const panEnabled = () => page.evaluate(() =>
        (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__.dragPan.isEnabled())
      if (interruption === 'pan already disabled') {
        await page.evaluate(() =>
          (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__.dragPan.disable())
      }
      const initiallyEnabled = await panEnabled()
      expect(initiallyEnabled).toBe(interruption !== 'pan already disabled')
      const canvas = page.locator('.maplibregl-canvas').first()
      await canvas.hover({ position: { x: 540, y: 220 }, force: true })
      await canvas.evaluate(element => {
        window.addEventListener('pointerdown', event => {
          element.setAttribute('data-pointer-id', String(event.pointerId))
        }, { once: true, capture: true })
      })
      await page.mouse.down()
      const pointerId = Number(await canvas.getAttribute('data-pointer-id'))
      await canvas.hover({ position: { x: 610, y: 270 }, force: true })
      expect(await panEnabled()).toBe(false)
      if (interruption === 'blur') {
        await canvas.dispatchEvent('pointerdown', { pointerId: pointerId + 1 })
        await canvas.dispatchEvent('pointercancel', { pointerId: pointerId + 1 })
        await canvas.dispatchEvent('pointerup', { pointerId: pointerId + 1 })
        expect(await panEnabled()).toBe(false)
      }
      if (interruption === 'tool change') {
        await page.getByTestId('drawing-toolbar-expand').dispatchEvent('click')
        await page.getByTestId('drawing-tool-line').dispatchEvent('click')
      } else if (interruption === 'blur') {
        await page.evaluate(() => window.dispatchEvent(new Event('blur')))
      } else if (interruption === 'missed release') {
        await canvas.dispatchEvent('pointerdown', { pointerId, button: 0, clientX: 650, clientY: 400 })
      } else if (interruption === 'mouse re-entry' || interruption === 'chorded buttons') {
        await canvas.dispatchEvent('pointermove', {
          pointerId, pointerType: 'mouse', buttons: interruption === 'mouse re-entry' ? 0 : 2,
          clientX: 650, clientY: 400,
        })
      } else if (interruption === 'secondary release') {
        await canvas.dispatchEvent('pointerup', {
          pointerId, pointerType: 'mouse', button: 2, buttons: 0, clientX: 650, clientY: 400,
        })
      } else if (interruption === 'drawing refresh') {
        await page.evaluate(async () => {
          const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
          useDrawingStore.setState({ drawings: [...useDrawingStore.getState().drawings] })
        })
      } else {
        await canvas.dispatchEvent(interruption === 'pan already disabled' ? 'pointercancel' : interruption, { pointerId })
      }
      await expect.poll(panEnabled).toBe(initiallyEnabled)
      await page.mouse.up()
      expect(await panEnabled()).toBe(initiallyEnabled)
      expect(await readTextLabelCoordinates(page, 'Ridge')).toEqual(before)
      if (interruption === 'tool change') {
        const points = () => page.evaluate(async () => {
          const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
          return useDrawingStore.getState().sketch?.points.length ?? 0
        })
        expect(await points()).toBe(0)
        await clickMap(page, { x: 620, y: 310 })
        expect(await points()).toBe(1)
      }
      if (interruption === 'pointercancel') {
        const centre = () => page.evaluate(() =>
          (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__.getCenter().toArray())
        const start = await centre()
        await canvas.hover({ position: { x: 470, y: 310 }, force: true })
        await page.mouse.down()
        await canvas.hover({ position: { x: 560, y: 310 }, force: true })
        await page.mouse.up()
        await expect.poll(centre).not.toEqual(start)
        await page.screenshot({ path: test.info().outputPath('pan-restored.png') })
      }
    })
  }

  test('DON-426: a new primary touch recovers a missed release and a fresh mouse click still works', async ({ page }) => {
    await armMapTool(page, 'text_label')
    await clickMap(page, { x: 540, y: 220 })
    await page.getByTestId('drawing-text-label-text-input').fill('Ridge')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()
    const before = await readTextLabelCoordinates(page, 'Ridge')
    expect(before).not.toBeNull()
    const canvas = page.locator('.maplibregl-canvas').first()
    const box = await canvas.boundingBox()
    const origin = { clientX: box!.x + 540, clientY: box!.y + 220, button: 0, buttons: 1, isPrimary: true }
    const panEnabled = () => page.evaluate(() =>
      (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__.dragPan.isEnabled())
    const touch = { ...origin, pointerType: 'touch', pointerId: 7 }
    await canvas.dispatchEvent('pointerdown', touch)
    expect(await panEnabled()).toBe(false)
    await canvas.dispatchEvent('pointerdown', { ...touch, pointerId: 8, clientX: 650, isPrimary: false })
    expect(await panEnabled()).toBe(false)
    await canvas.dispatchEvent('pointerdown', { ...touch, pointerId: 9, clientX: 650 })
    expect(await panEnabled()).toBe(true)
    await canvas.dispatchEvent('pointerup', { ...touch, pointerId: 9, clientX: 650, buttons: 0 })

    // Chromium mouse ID 1. Cancellation produces no trailing click.
    const mouse = { ...origin, pointerType: 'mouse', pointerId: 1 }
    await canvas.dispatchEvent('pointerdown', mouse)
    expect(await panEnabled()).toBe(false)
    await canvas.dispatchEvent('pointercancel', mouse)
    expect(await panEnabled()).toBe(true)
    await canvas.dispatchEvent('pointerdown', { ...touch, pointerId: 10 })
    expect(await panEnabled()).toBe(false)
    await page.getByTestId('drawing-toolbar-expand').click()
    await expect(page.getByTestId('drawing-toolbar-collapse')).toBeVisible()
    expect(await panEnabled()).toBe(false)
    await canvas.dispatchEvent('pointercancel', { ...touch, pointerId: 10 })
    expect(await panEnabled()).toBe(true)
    expect(await readTextLabelCoordinates(page, 'Ridge')).toEqual(before)
  })

  test('DON-205: drags a long text label from visible text away from the anchor', async ({
    page,
  }) => {
    await armMapTool(page, 'text_label')
    await clickMap(page, { x: 540, y: 220 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-text-label-text-input').fill('Landing Zone West Ridge')
    await page.getByTestId('drawing-text-label-font-size-input').fill('18')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    const before = await readTextLabelCoordinates(page, 'Landing Zone West Ridge')
    expect(before).not.toBeNull()

    const canvas = page.locator('.maplibregl-canvas').first()
    await canvas.hover({ position: { x: 620, y: 220 }, force: true })
    await page.mouse.down()
    await canvas.hover({ position: { x: 690, y: 270 }, force: true })
    await page.mouse.up()

    await expect.poll(async () => readTextLabelCoordinates(page, 'Landing Zone West Ridge')).not.toEqual(before)
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()
    const moved = await readTextLabelCoordinates(page, 'Landing Zone West Ridge')
    await page.reload()
    // After a reload the start screen offers Resume first (DON-342).
    await expect(page.getByTestId('start-screen-resume')).toBeVisible()
    await page.getByTestId('start-screen-resume-btn').click()
    await expect.poll(async () => readTextLabelCoordinates(page, 'Landing Zone West Ridge')).toEqual(moved)
  })

  test('DON-205: does not drag text labels through docked workspace overlays', async ({
    page,
  }) => {
    await armMapTool(page, 'text_label')
    await clickMap(page, { x: 320, y: 220 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-text-label-text-input').fill('Review Overlay Label')
    await page.getByTestId('drawing-text-label-font-size-input').fill('18')
    await page.getByTestId('drawing-save-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    const before = await readTextLabelCoordinates(page, 'Review Overlay Label')
    expect(before).not.toBeNull()

    const canvas = page.locator('.maplibregl-canvas').first()
    const box = await canvas.boundingBox()
    expect(box).not.toBeNull()

    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    const workspaceBox = await page.getByTestId('mission-review-workspace').boundingBox()
    expect(workspaceBox).not.toBeNull()

    const startX = Math.min(box!.x + 380, workspaceBox!.x + workspaceBox!.width - 40)
    const startY = box!.y + 220
    expect(startX).toBeGreaterThanOrEqual(workspaceBox!.x)
    expect(startX).toBeLessThanOrEqual(workspaceBox!.x + workspaceBox!.width)

    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + 70, startY + 50)
    await page.mouse.up()

    await expect.poll(async () => readTextLabelCoordinates(page, 'Review Overlay Label')).toEqual(before)
  })

  test('edits and deletes an existing drawing through select mode', async ({ page }) => {
    await armMapTool(page, 'line')
    await clickMap(page, { x: 420, y: 240 })
    await clickMap(page, { x: 560, y: 300 })
    await rightClickMap(page, { x: 560, y: 300 })
    await page.getByTestId('drawing-name-input').fill('Edit Me')
    await page.getByTestId('drawing-save-btn').click()

    await clickMap(page, { x: 490, y: 270 })
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-name-input').fill('Edited Name')
    await page.getByTestId('drawing-save-btn').click()

    let drawings = await readMissionDrawings(page)
    expect(drawings.some((drawing) => drawing.name === 'Edited Name' && drawing.type === 'line')).toBe(true)

    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-tree-search').fill('Edited Name')
    await page.getByTestId('layer-tree').getByRole('button', { name: 'Edited Name' }).click()
    await page.getByTestId('layer-edit-drawing-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await page.getByTestId('drawing-delete-btn').click()
    await expect(page.getByTestId('drawing-delete-confirmation')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('drawing-retirement-confirmation.png'), fullPage: true })
    await page.getByTestId('drawing-delete-confirm-btn').click()
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    drawings = await readMissionDrawings(page)
    expect(drawings.find((drawing) => drawing.name === 'Edited Name')).toMatchObject({ retired_at: expect.any(String) })
    await expect(page.getByTestId('layer-tree').getByRole('button', { name: 'Edited Name', exact: true })).toHaveCount(0)
    await page.screenshot({ path: test.info().outputPath('drawing-retired.png'), fullPage: true })
  })

  test('does not open the marker modal while a drawing tool is active', async ({ page }) => {
    await armMapTool(page, 'range_ring')
    await clickMap(page, { x: 500, y: 240 })

    await expect(page.getByTestId('drawing-dialog')).toBeVisible()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
  })

  test('keeps Map Tools header and chevron clicks from opening Marker Details [DON-186]', async ({
    page,
  }) => {
    await page.getByTestId('drawing-toolbar-collapse').click()
    await expect(page.getByTestId('drawing-toolbar-expand')).toBeVisible()

    const toolbar = page.getByTestId('drawing-toolbar')
    await toolbar.getByText('Map Tools').click()
    await expect(page.getByTestId('drawing-tool-line')).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Marker Details' })).toBeHidden()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    await page.getByTestId('drawing-toolbar-collapse').click()
    await toolbar.locator('[data-menu-chevron]').click()
    await expect(page.getByTestId('drawing-tool-line')).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Marker Details' })).toBeHidden()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
  })

  test('uses dialog semantics, traps focus, and cancels with Escape', async ({ page }) => {
    await armMapTool(page, 'line')
    await clickMap(page, { x: 420, y: 240 })
    await clickMap(page, { x: 560, y: 300 })
    await rightClickMap(page, { x: 560, y: 300 })

    const dialog = page.getByRole('dialog', { name: 'Line Details' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')

    const closeButton = dialog.getByRole('button', { name: 'Close' })
    await expect(closeButton).toBeFocused()
    await page.getByTestId('drawing-name-input').fill('Focus trap line')
    await closeButton.focus()
    await expect(closeButton).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('drawing-dialog')).toBeHidden()

    const drawings = await readMissionDrawings(page)
    expect(drawings).toHaveLength(0)
  })
})

async function clickMap(
  page: import('@playwright/test').Page,
  position: { x: number; y: number },
) {
  const target = page.locator('.maplibregl-canvas').first()
  await target.waitFor({ state: 'visible', timeout: 15000 })
  await target.click({ position, force: true })
}

async function rightClickMap(
  page: import('@playwright/test').Page,
  position: { x: number; y: number },
) {
  const target = page.locator('.maplibregl-canvas').first()
  await target.waitFor({ state: 'visible', timeout: 15000 })
  await target.click({ position, button: 'right', force: true })
}

async function readMissionDrawings(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const raw = window.sessionStorage.getItem('sartracker:browser-harness')
    if (raw === null) {
      return []
    }

    const parsed = JSON.parse(raw) as {
        drawings?: Array<{
          name: string
          type: string
          color: string | null
          label: string | null
          geometry_json: string
          metadata_json: string | null
          retired_at?: string | null
        }>
    }

    return parsed.drawings ?? []
  })
}

async function readTextLabelCoordinates(
  page: import('@playwright/test').Page,
  name: string,
): Promise<readonly [number, number] | null> {
  const drawings = await readMissionDrawings(page)
  const drawing = drawings.find((candidate) => candidate.name === name && candidate.type === 'text_label')
  if (drawing === undefined) {
    return null
  }

  const geometry = JSON.parse(drawing.geometry_json) as {
    readonly type?: string
    readonly coordinates?: unknown
  }
  if (geometry.type !== 'Point' || !Array.isArray(geometry.coordinates)) {
    return null
  }

  const [lon, lat] = geometry.coordinates
  return typeof lon === 'number' && typeof lat === 'number' ? [lon, lat] : null
}

async function readSearchSectorGeometry(
  page: import('@playwright/test').Page,
  name: string,
): Promise<{ coordinates: number[][][] } | null> {
  return page.evaluate((targetName) => {
    const raw = window.sessionStorage.getItem('sartracker:browser-harness')
    if (raw === null) {
      return null
    }

    const parsed = JSON.parse(raw) as {
      drawings?: Array<{ name: string; type: string; geometry_json: string | null }>
    }
    const drawing = (parsed.drawings ?? []).find(
      (candidate) => candidate.name === targetName && candidate.type === 'search_sector',
    )
    if (drawing?.geometry_json == null) {
      return null
    }

    return JSON.parse(drawing.geometry_json) as { coordinates: number[][][] }
  }, name)
}
