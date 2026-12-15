import { expect, test, type Page } from '@playwright/test'
import { openWorkspacePanel } from './helpers/workspace-panels'
import { pauseMission, startMission } from './visual/helpers/test-setup'
import { expectMapTargetAt } from './helpers/map-target'

/** Current report is older than a trail fix. Device contact is a third, independent time. */
async function report(page: Page, state: 'known' | 'missing' | 'removed') {
  return page.evaluate(async (mode) => {
    const now = Date.now()
    const received = new Date(now - 15_000).toISOString()
    const older = {
      id: 'report', device_id: 'alpha', lat: 51.997, lon: -9.746,
      altitude: null, speed: null, battery: null, accuracy: null,
      timestamp: new Date(now - 20 * 60_000).toISOString(),
      source: null, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: true,
    }
    const newest = { ...older, id: 'trail', lat: 51.99917, lon: -9.74406, timestamp: new Date(now - 11 * 60_000).toISOString() }
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
      devices: mode === 'removed' ? [] : [{ device_id: 'alpha', name: 'Alpha', status: 'online',
        last_seen: mode === 'known' ? received : null, unique_id: null, category: null }],
      positions: mode === 'known' ? [older] : [], breadcrumbs: mode === 'removed' ? [] : [older, newest],
    }, { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date(now).toISOString(), warning: null })
    return new Date(received).toTimeString().slice(0, 8)
  }, state)
}

for (const type of ['line', 'text_label'] as const) {
  test(`the current dot remains clickable under a read-only Leaflet ${type} [DON-386]`, async ({ page }) => {
    await page.goto('/?missionHarness=1&mapRenderer=leaflet')
    await expect(page.getByTestId('leaflet-map-container')).toBeVisible()
    await startMission(page, 'Drawing overlap')
    await report(page, 'known')
    await page.evaluate(async (drawingType) => {
      const map = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
      map.setView([51.99917, -9.74406], 16, { animate: false })
      const geometry = drawingType === 'line'
        ? { type: 'LineString', coordinates: [[-9.745, 51.99917], [-9.743, 51.99917]] }
        : { type: 'Point', coordinates: [-9.74406, 51.99917] }
      await window.__SARTRACKER_BROWSER_HARNESS__!.seedReadOnlyMapSurface({
        drawings: [{ type: drawingType, name: 'Overlap', mission_id: 'current', display_order: 0,
          width: 5, geometry_json: JSON.stringify(geometry) }],
      })
    }, type)
    await expect(page.locator('.sar-leaflet-drawing-label')).toHaveText('Overlap')
    const map = (await page.getByTestId('leaflet-map-container').boundingBox())!
    await page.mouse.click(map.x + map.width / 2, map.y + map.height / 2)
    await expect(page.getByTestId('person-card')).toContainText('V 80269 84392')
    await expect(page.getByTestId('marker-dialog')).toHaveCount(0)
  })
}

for (const renderer of ['maplibre', 'leaflet']) {
  test(`current ${renderer} dot and People use the same stored fix, age and contact [DON-386]`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.goto('/?missionHarness=1&mapRenderer=' + renderer)
    await startMission(page, 'Grid card')
    const received = await report(page, 'known')
    const leaflet = renderer === 'leaflet'
    const map = page.locator(leaflet ? '[data-testid="leaflet-map-container"]' : '.maplibregl-canvas')
    await expect(map).toBeVisible()
    await expect.poll(() => page.evaluate((fallback) => {
      if (fallback) {
        const view = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
        view.setView([51.99917, -9.74406], 16, { animate: false })
        let found = false
        view.eachLayer((layer) => { if ('getRadius' in layer && (layer as import('leaflet').CircleMarker).getRadius() === 9) found = true })
        return found
      }
      const view = window.__SARTRACKER_MAP__!
      view.jumpTo({ center: [-9.74406, 51.99917], zoom: 16 })
      if (!view.getLayer('tracking-devices-circle')) return false
      return view.queryRenderedFeatures(view.project([-9.74406, 51.99917]), { layers: ['tracking-devices-circle'] }).length > 0
    }, leaflet)).toBe(true)
    const bounds = (await map.boundingBox())!
    await page.mouse.click(bounds.x + bounds.width / 2 + 5, bounds.y + bounds.height / 2)
    const card = page.getByTestId('person-card')
    await expect(card).toContainText('V 80269 84392')
    await expect(card).toContainText('Alpha')
    await expect(card).toContainText('11 min ago')
    await expect(card).toContainText('Out of date')
    await expect(card).toContainText(received)
    await expect(page.getByTestId('marker-dialog')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(card).toHaveCount(0)
    if (!leaflet) {
      // Same spot, different intent. Secondary clicks must never select the person.
      await page.mouse.click(bounds.x + bounds.width / 2 + 5, bounds.y + bounds.height / 2, { button: 'right' })
      await expect(page.getByTestId('marker-dialog')).toBeVisible()
      await expect(card).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('marker-dialog')).toBeHidden()
    }
    await openWorkspacePanel(page, 'people')
    await page.getByRole('button', { name: 'Show position for Alpha' }).click()
    await expect(card).toContainText('V 80269 84392')
    await page.screenshot({ path: testInfo.outputPath('card.png') })
    if (leaflet) await page.evaluate(() => {
      const view = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
      view.setView([52, -9.7], 12, { animate: false })
    })
    await card.getByRole('button', { name: 'Go to' }).click()
    await expect(card).toHaveCount(0)
    if (leaflet) {
      await expect.poll(() => page.evaluate(() => {
        const map = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
        return map.distance(map.getCenter(), [51.99917, -9.74406])
      })).toBeLessThan(3)
    } else await expectMapTargetAt(page, [-9.74406, 51.99917])
    await page.getByRole('button', { name: 'Show position for Alpha' }).click()
    await report(page, 'missing')
    await expect(card).toContainText('No position')
    await expect(card).not.toContainText('V 80269')
    await expect(card).toContainText('Unknown')
    await expect(card.getByRole('button', { name: 'Go to' })).toBeDisabled()
    await report(page, 'removed')
    await expect(card).toHaveCount(0)
  })
}

test('a clock ahead of the laptop gets an amber explanation without an invented age [DON-386]', async ({ page }, testInfo) => {
  await page.goto('/?missionHarness=1')
  await startMission(page, 'Clock check')
  await page.evaluate(async () => {
    const now = new Date().toISOString()
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
      devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: now, unique_id: null, category: null }],
      positions: [{ id: 'report', device_id: 'alpha', lat: 51.99917, lon: -9.74406, altitude: null,
        speed: null, battery: null, accuracy: null, timestamp: new Date(Date.now() + 900_000).toISOString(),
        source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: true, fix_time_ahead_of_clock: true }],
      breadcrumbs: [],
    })
  })
  await openWorkspacePanel(page, 'people')
  await page.getByRole('button', { name: 'Show position for Alpha' }).click()
  const warning = page.getByTestId('person-card').locator('.ws-person-warning')
  await expect(warning).toHaveText('Position age unknown (ahead of laptop clock)')
  await expect(page.getByTestId('ws-person-status-alpha')).toHaveText('Position age unknown (ahead of laptop clock)')
  const headline = page.getByTestId('ws-tracking-headline')
  await expect(headline).toHaveClass(/ws-health-warning/)
  await expect(headline).toContainText('1 position time ahead of laptop clock')
  await expect(headline).not.toContainText('out of date')
  await page.screenshot({ path: testInfo.outputPath('clock.png') })
})

test('the card keeps a paused mission warning clear in the dark theme [DON-386]', async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('sartracker:high-contrast', 'false'))
  await page.setViewportSize({ width: 1024, height: 640 })
  await page.goto('/?missionHarness=1')
  await startMission(page, 'Paused grid')
  await report(page, 'known')
  await pauseMission(page)
  await openWorkspacePanel(page, 'people')
  const name = page.getByRole('button', { name: 'Show position for Alpha' })
  await name.click()
  const card = page.getByTestId('person-card')
  await expect(card).toContainText('Last known')
  const alarm = (await page.getByTestId('ws-alarm').boundingBox())!
  const box = (await card.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(alarm.y + alarm.height)
  expect(box.y + box.height).toBeLessThanOrEqual((await page.getByTestId('coordinate-display').boundingBox())!.y)
  await page.screenshot({ path: testInfo.outputPath('card-dark.png') })
  await page.keyboard.press('Escape')
  await expect(name).toBeFocused()
})
