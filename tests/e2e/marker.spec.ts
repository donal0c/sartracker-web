import { expect, test } from '@playwright/test'
import { openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'
import { enlargeCasualty, readStar } from '../../scripts/team-smoke/lib/casualty-size.mjs'

test.describe('M6 marker workflows', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title'); await title.waitFor({ state: 'visible', timeout: 10000 }); await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Marker Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('only an idle right-click starts a draft, never an ordinary click or a drag [DON-387]', async ({ page }) => {
    const canvas = page.locator('.maplibregl-canvas').first()
    const position = { x: 510, y: 270 }
    const dialog = page.getByTestId('marker-dialog')
    await canvas.click({ position })
    await expect(dialog).toBeHidden()

    for (const button of ['left', 'right'] as const) {
      await canvas.hover({ position })
      await page.mouse.down({ button })
      await canvas.hover({ position: { x: position.x + 55, y: position.y + 20 } })
      await page.mouse.up({ button })
      await expect(dialog).toBeHidden()
    }

    await canvas.click({ position, button: 'right' })
    await expect(dialog).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('right-click-marker.png') })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })

  test('a keyboard menu after Ctrl+primary cannot place a marker [DON-387]', async ({ page }) => {
    // Simulate Linux event ordering even on a Mac where Ctrl+click itself opens a menu.
    const canvas = page.locator('.maplibregl-canvas').first()
    const delivered = await canvas.evaluate(element => {
      let received = false
      window.__SARTRACKER_MAP__!.once('contextmenu', () => { received = true })
      const press = { bubbles: true, clientX: 500, clientY: 310, button: 0, ctrlKey: true }
      element.dispatchEvent(new PointerEvent('pointerdown', press))
      element.dispatchEvent(new MouseEvent('mousedown', press))
      element.dispatchEvent(new PointerEvent('pointerup', press))
      element.dispatchEvent(new MouseEvent('mouseup', press))
      element.dispatchEvent(new MouseEvent('click', press))
      element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }))
      element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 540, clientY: 330, button: 2 }))
      return received
    })
    expect(delivered).toBe(true)
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
  })

  test('an early Ctrl+click menu opens a marker only after release [DON-387]', async ({ page }) => {
    const canvas = page.locator('.maplibregl-canvas').first()
    await canvas.evaluate(element => {
      const press = { bubbles: true, clientX: 500, clientY: 310, button: 0, ctrlKey: true }
      element.dispatchEvent(new PointerEvent('pointerdown', press))
      element.dispatchEvent(new MouseEvent('mousedown', press))
      element.dispatchEvent(new MouseEvent('contextmenu', press))
    })
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await canvas.evaluate(element => {
      const release = { bubbles: true, clientX: 500, clientY: 310, button: 0, ctrlKey: true }
      element.dispatchEvent(new PointerEvent('pointerup', release))
      element.dispatchEvent(new MouseEvent('mouseup', release))
    })
    await expect(page.getByTestId('marker-dialog')).toBeVisible()
  })

  test('creates a clue marker from a map right-click and persists it', async ({ page }) => {
    // Use whole viewport pixels. The top bar can give the canvas a fractional offset.
    const position = { x: 532, y: 365 }
    const expected = await page.evaluate(({ x, y }) => {
      const map = window.__SARTRACKER_MAP__
      if (!map) throw new Error('Map is unavailable.')
      const bounds = map.getCanvas().getBoundingClientRect()
      return map.unproject([x - bounds.left, y - bounds.top]).toArray()
    }, position)
    await page.mouse.click(position.x, position.y, { button: 'right' })

    const dialog = page.getByTestId('marker-dialog')
    await expect(dialog).toBeVisible()
    await expect(page.getByTestId('marker-name-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('marker-description-input')).toHaveAttribute('maxlength', '2000')
    await expect(page.getByTestId('marker-updated-by-input')).toHaveAttribute('maxlength', '120')
    await expect(page.getByTestId('marker-coordinator-ids-input')).toHaveAttribute('maxlength', '2000')
    await page.getByTestId('marker-name-input').fill('Boot print')
    await dialog.getByText('Clue', { exact: true }).click()
    await page.getByTestId('marker-clue-type-input').selectOption('Footprint')
    await page.getByTestId('marker-confidence-input').selectOption('Probable')
    await page.getByTestId('marker-found-by-input').fill('Team 2')
    await expect(page.getByTestId('marker-found-by-input')).toHaveAttribute('maxlength', '120')
    await page.getByTestId('marker-save-btn').click()

    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    const persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers).toHaveLength(1)
    expect(persistedState.markers[0].lon).toBeCloseTo(expected[0], 6)
    expect(persistedState.markers[0].lat).toBeCloseTo(expected[1], 6)
    expect(persistedState?.markers[0]).toMatchObject({
      type: 'clue',
      name: 'Boot print',
      clue_type: 'Footprint',
      confidence: 0.8,
      found_by: 'Team 2',
    })
  })

  test('creates a marker from a coarse TM65 grid reference through Map Tools', async ({ page }) => {
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('marker-at-grid-panel')).toBeHidden()

    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-marker_at_grid').click()
    await expect(page.getByTestId('marker-at-grid-panel')).toBeVisible()
    await page.getByTestId('marker-at-grid-type-input').selectOption('hazard')
    await page.getByTestId('marker-at-grid-reference-input').fill('V 80 84')
    await page.getByTestId('marker-at-grid-create-btn').click()

    const dialog = page.getByTestId('marker-dialog')
    await expect(dialog).toBeVisible()
    await expect(page.getByTestId('marker-type-hazard')).toBeChecked()
    await expect(page.getByTestId('marker-tm65-readout')).toContainText('V 80 84')

    await page.getByTestId('marker-name-input').fill('Grid reference hazard')
    await page.getByTestId('marker-hazard-type-input').selectOption('Water Hazard')
    await page.getByTestId('marker-save-btn').click()

    const persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers).toHaveLength(1)
    expect(persistedState?.markers[0]).toMatchObject({
      type: 'hazard',
      name: 'Grid reference hazard',
      hazard_type: 'Water Hazard',
      entered_irish_grid_ref: 'V 80 84',
    })
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Marker Log' }).click()
    const detail = page.getByTestId('mission-review-marker-detail')
    const grid = detail.locator('dl div').filter({ has: page.getByText('Irish Grid', { exact: true }) })
    await expect(grid.locator('dd')).toHaveText('V 80 84')
    const itm = detail.locator('dl div').filter({ has: page.getByText('ITM', { exact: true }) })
    await expect(itm.locator('dd')).toHaveText('480476, 584560')
    // The marker table used to widen the docked detail panel and clip the last digits.
    const review = page.getByTestId('mission-review-workspace')
    expect(await review.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    await grid.scrollIntoViewIfNeeded()
    await expect(grid.locator('dd')).toBeInViewport({ ratio: 1 })
    await expect(itm.locator('dd')).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: test.info().outputPath('live-marker-grid.png') })
  })

  test('reads the exact grid reference on a saved marker made from the converter [DON-393]', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()
    await page.getByTestId('coordinate-input-irish-grid-ref').fill('V 83219 81074')
    await page.getByTestId('coordinate-convert-btn').click()
    await page.getByTestId('coordinate-create-marker-btn').click()
    const readback = page.getByTestId('marker-tm65-readout').getByText('V 83219 81074', { exact: true })
    await expect(readback).toBeVisible()
    await page.getByTestId('marker-name-input').fill('Synthetic grid IPP')
    await page.getByTestId('marker-save-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    await page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__
      if (!map) throw new Error('Map is unavailable.')
      map.jumpTo({ center: [-9.700003219059507, 51.96999169701042] })
    })
    await clickMapCentre(page)
    await expect(page.getByTestId('marker-name-input')).toHaveValue('Synthetic grid IPP')
    await expect(readback).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('typed-marker-readback.png') })
  })

  test('rejects invalid marker grid references without opening the marker dialog', async ({ page }) => {
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-marker_at_grid').click()
    await page.getByTestId('marker-at-grid-reference-input').fill('bad ref')
    await page.getByTestId('marker-at-grid-create-btn').click()

    await expect(page.getByTestId('marker-at-grid-error')).toBeVisible()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
  })

  test('edits and deletes an existing marker through the modal flow', async ({ page }) => {
    await clickMapCentre(page, 'right')
    const dialog = page.getByTestId('marker-dialog')
    await page.getByTestId('marker-name-input').fill('Initial hazard')
    await dialog.getByText('Hazard', { exact: true }).click()
    await page.getByTestId('marker-hazard-type-input').selectOption('Cliff/Drop-off')
    await page.getByTestId('marker-severity-input').selectOption('High')
    await page.getByTestId('marker-save-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    await clickMapCentre(page)
    await expect(page.getByTestId('marker-dialog')).toBeVisible()
    await expect(page.getByTestId('marker-name-input')).toHaveValue('Initial hazard')
    await page.getByTestId('marker-name-input').fill('Updated hazard')
    await page.getByTestId('marker-save-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    let persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers[0]?.name).toBe('Updated hazard')

    await clickMapCentre(page)
    await page.getByTestId('marker-delete-btn').click()
    await expect(page.getByTestId('marker-delete-confirmation')).toBeVisible()
    await page.getByTestId('marker-delete-confirm-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers).toHaveLength(0)
  })

  test('uses dialog semantics, traps focus, and cancels with Escape', async ({ page }) => {
    await clickMapCentre(page, 'right')

    const dialog = page.getByRole('dialog', { name: 'Marker Details' })
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('aria-modal', 'true')

    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    const persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers ?? []).toHaveLength(0)
  })

  test('blocks casualty marker save until Name, Casualty Status, and Evacuation Priority are filled', async ({ page }) => {
    await clickMapCentre(page, 'right')

    const dialog = page.getByTestId('marker-dialog')
    await expect(dialog).toBeVisible()

    await dialog.getByText('Casualty', { exact: true }).click()

    const saveBtn = page.getByTestId('marker-save-btn')
    await expect(saveBtn).toBeDisabled()
    await expect(page.getByTestId('marker-casualty-validation-error')).toBeVisible()

    const conditionSelect = page.getByTestId('marker-condition-input')
    await expect(conditionSelect).toHaveAttribute('aria-invalid', 'true')
    await expect(dialog.getByText('Casualty Status *', { exact: true })).toBeVisible()
    await expect(conditionSelect.locator('option')).toHaveText([
      'Select...',
      'Lost',
      'Crag Fast',
      'Medical Emergency',
      'Unknown',
      'Deceased',
    ])
    await expect(page.getByTestId('marker-evacuation-priority-input').locator('option')).toHaveText([
      'Select...',
      'Normal',
      'Urgent',
      'Walk-Off',
      'None',
      'Self-Evacuation',
    ])
    await expect(page.getByTestId('marker-label-size-input')).toHaveValue('16')

    await page.getByTestId('marker-name-input').fill('Subject Alpha')
    await expect(saveBtn).toBeDisabled()

    await conditionSelect.selectOption('Medical Emergency')
    await expect(saveBtn).toBeDisabled()

    await page.getByTestId('marker-evacuation-priority-input').selectOption('Urgent')
    await page.getByTestId('marker-label-size-input').fill('18')
    await expect(saveBtn).toBeEnabled()
    await expect(page.getByTestId('marker-casualty-validation-error')).toBeHidden()

    await saveBtn.click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    const persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })

    expect(persistedState?.markers).toHaveLength(1)
    expect(persistedState?.markers[0]).toMatchObject({
      type: 'casualty',
      name: 'Subject Alpha',
      condition: 'Medical Emergency',
      evacuation_priority: 'Urgent',
      label_size: 18,
    })
  })

  test('resizes a saved casualty star and label on both maps [DON-404]', async ({ page }, info) => {
    const canvas = page.locator('.maplibregl-canvas').first()
    const point = await canvas.evaluate(el => ({ x: Math.floor(el.clientWidth / 2), y: Math.floor(el.clientHeight / 2) }))
    const size = page.getByTestId('marker-label-size-input')
    const save = page.getByTestId('marker-save-btn')
    await canvas.click({ position: point, button: 'right' })
    await page.getByTestId('marker-dialog').getByText('Casualty', { exact: true }).click()
    await page.getByTestId('marker-name-input').fill('Subject A')
    await page.getByTestId('marker-condition-input').selectOption('Lost')
    await page.getByTestId('marker-evacuation-priority-input').selectOption('Urgent')
    await size.fill('8')
    await save.click()
    await expect.poll(() => readStar(page, point)).toBeGreaterThan(200)
    const small = await readStar(page, point)
    await page.screenshot({ path: info.outputPath('small.png') })
    await canvas.click({ position: point })
    await expect(size).toHaveValue('8')
    await size.fill('16')
    await save.click()
    await expect.poll(() => readStar(page, point)).toBeGreaterThan(small * 1.12)
    await enlargeCasualty(page, point, 'Subject A')
    await page.screenshot({ path: info.outputPath('large.png') })
    await canvas.click({ position: { ...point, x: point.x + 35 } })
    await expect(size).toHaveValue('28')
    await expect(page.getByTestId('marker-name-input')).toHaveValue('Subject A')
    await page.getByTestId('marker-close-btn').click()
    // Inside the rectangular sprite but outside the white disc.
    await canvas.click({ position: { x: point.x + 35, y: point.y - 35 } })
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await canvas.click({ button: 'right', position: { x: point.x + 35, y: point.y - 35 } })
    await expect(page.getByTestId('marker-name-input')).toHaveValue('')
    await page.getByTestId('marker-close-btn').click()
    await page.goto('/?missionHarness=1&mapRenderer=leaflet')
    await page.getByTestId('start-screen-resume-btn').click()
    await expect(page.locator('.sar-leaflet-casualty svg')).toHaveCSS('width', '78px')
    await expect(page.locator('.sar-leaflet-label span', { hasText: 'Subject A' })).toHaveCSS('font-size', '28px')
    await page.screenshot({ path: info.outputPath('backup.png') })
  })

  test('saves a pending treatment update and protects unsaved edits on close [DON-348]', async ({ page }) => {
    await clickMapCentre(page, 'right')
    await page.getByTestId('marker-dialog').getByText('Casualty', { exact: true }).click()
    await page.getByTestId('marker-name-input').fill('Subject Charlie')
    await page.getByTestId('marker-condition-input').selectOption('Medical Emergency')
    await page.getByTestId('marker-evacuation-priority-input').selectOption('Urgent')
    await page.getByTestId('marker-treatment-update-input').fill('Gave 2 puffs salbutamol 14:05')
    await expect(page.getByTestId('marker-treatment-pending-note')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('marker-pending-treatment.png') })
    await page.getByTestId('marker-save-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    await clickMapCentre(page)
    await expect(page.getByTestId('marker-treatment-update-input')).toHaveValue('')
    await expect(page.getByTestId('marker-treatment-log-input')).toHaveValue(/Gave 2 puffs salbutamol 14:05/)
    await page.getByTestId('marker-treatment-update-input').fill('Blanket applied')
    await page.getByTestId('marker-treatment-append-btn').click()
    await page.getByTestId('marker-close-btn').click()
    await expect(page.getByTestId('marker-discard-confirmation')).toBeVisible()
    await expect(page.getByTestId('marker-discard-keep-btn')).toBeFocused()
    await page.screenshot({ path: test.info().outputPath('marker-discard-confirmation.png') })
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('marker-discard-confirmation')).toBeHidden()
    await expect(page.getByTestId('marker-treatment-log-input')).toHaveValue(/Blanket applied/)
    await page.getByTestId('marker-close-btn').click()
    await page.getByTestId('marker-discard-confirm-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    const treatment = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw).markers[0]?.treatment
    })
    expect(treatment).toContain('Gave 2 puffs salbutamol 14:05')
    expect(treatment).not.toContain('Blanket applied')
  })

  test('shows a rejected marker placement over the map [DON-348]', async ({ page }) => {
    await page.evaluate(async () => {
      const moduleUrl = '/src/features/markers/marker-store.ts'
      const { useMarkerStore } = await import(moduleUrl) as typeof import('../../src/features/markers/marker-store')
      const controller = useMarkerStore.getState().controller
      if (controller === null) throw new Error('Marker runtime is not ready.')
      controller.beginCreateAt(0, 0)
    })
    const banner = page.getByTestId('marker-status-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toHaveAttribute('role', 'alert')
    await expect(banner).toContainText('Marker could not be placed')
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await page.screenshot({ path: test.info().outputPath('marker-placement-error.png') })

    await page.getByTestId('marker-status-dismiss-btn').click()
    await expect(banner).toBeHidden()
  })

  test('preserves and edits an accumulated casualty treatment log beyond 2,000 bytes', async ({ page }) => {
    await clickMapCentre(page, 'right')
    const dialog = page.getByTestId('marker-dialog')
    await dialog.getByText('Casualty', { exact: true }).click()
    await page.getByTestId('marker-name-input').fill('Subject Bravo')
    await page.getByTestId('marker-condition-input').selectOption('Medical Emergency')
    await page.getByTestId('marker-evacuation-priority-input').selectOption('Urgent')

    const accumulatedTreatment = '[2026-08-29 10:00] Coordinator: Treatment evidence retained.\n\n'.repeat(80)
    expect(new TextEncoder().encode(accumulatedTreatment).byteLength).toBeGreaterThan(2_000)
    await page.getByTestId('marker-treatment-log-input').fill(accumulatedTreatment)
    await expect(page.getByTestId('marker-treatment-log-input')).toHaveAttribute('maxlength', '524288')
    await expect(page.getByTestId('marker-treatment-log-budget')).toContainText('of 524,288 UTF-8 bytes used')
    await page.getByTestId('marker-treatment-update-input').fill('Further treatment recorded')
    await page.getByTestId('marker-treatment-append-btn').click()
    await page.getByTestId('marker-save-btn').click()
    await expect(dialog).toBeHidden()

    await clickMapCentre(page)
    await expect(page.getByTestId('marker-treatment-log-input')).toHaveValue(/Further treatment recorded/u)
    await page.getByTestId('marker-evacuation-priority-input').selectOption('Walk-Off')
    await page.getByTestId('marker-save-btn').click()

    const persistedState = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      return raw === null ? null : JSON.parse(raw)
    })
    expect(persistedState?.markers[0]?.treatment).toContain('Treatment evidence retained.')
    expect(persistedState?.markers[0]?.treatment).toContain('Further treatment recorded')
    expect(persistedState?.markers[0]?.evacuation_priority).toBe('Walk-Off')
  })
})

async function clickMapCentre(page: Parameters<typeof test>[0]['page'], button: 'left' | 'right' = 'left') {
  const mapContainer = page.getByTestId('map-container')
  const bounds = await mapContainer.boundingBox()
  expect(bounds).toBeTruthy()

  if (bounds === null) {
    throw new Error('Map bounds were unavailable.')
  }

  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { button })
}
