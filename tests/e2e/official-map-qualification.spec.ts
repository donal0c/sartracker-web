import { createRequire } from 'node:module'
import { expect, test, type Page } from '@playwright/test'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'

const require = createRequire(import.meta.url)
const { NO_COVERAGE_TILE_BASE64 } = require('../../electron/official-map-no-coverage.cjs') as {NO_COVERAGE_TILE_BASE64: string}
const mapPackage = {id: 'synthetic-official-map', sourceType: 'mbtiles', mapId: 'official_discovery_topo',
  packagePath: '/synthetic/test.mbtiles', status: 'ready', bounds: [-11, 50, -5, 56], minZoom: 0, maxZoom: 19,
  tileCount: 1, tileFormat: 'png', createdAt: '2026-09-13T10:00:00.000Z', verifiedAt: '2026-09-13T10:00:00.000Z',
  message: 'Synthetic package validation', attestation: {version: 1, schemaVersion: 1,
    decoderPolicy: 'native-raster-256-or-512-opaque-v1', sha256: 'a'.repeat(64), identity: 'synthetic'},
}

/** Opens the app with one synthetic official Discovery package that the native check reports as complete. */
async function openWithOfficialPackage(page: Page): Promise<void> {
  await page.context().route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, route => route.fulfill({
    status: 200, contentType: 'image/png', body: Buffer.from(NO_COVERAGE_TILE_BASE64, 'base64'),
  }))
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await expect(page.locator('canvas').first()).toBeVisible()
  await page.evaluate(({defaults, mapPackage, png}) => {
    const settings = {...defaults, officialMaps: {...defaults.officialMaps, packages: [mapPackage]}}
    let notifyChanged: () => void = () => undefined
    const bridge = {
      archiveReview: { supported: false },
      loadAppSettings: async () => structuredClone(settings),
      fetchOfficialMapTile: async (url: string) => ({
        contentType: 'image/png', bytesBase64: png,
        ...(url.includes('/17/') ? {sourceZoom: 16} : {}),
      }),
      checkOfficialMapView: async (request: {mapId: string; bounds: {west: number; south: number; east: number; north: number}; zoom: number}) => ({
        ...request, status: settings.officialMaps.packages[0]!.status === 'ready' ? 'complete' : 'missing',
        totalTiles: 4, usableTiles: settings.officialMaps.packages[0]!.status === 'ready' ? 4 : 0,
        checkedAt: new Date().toISOString(),
        packageIdentities: settings.officialMaps.packages[0]!.status === 'ready'
          ? [{id: mapPackage.id, sha256: mapPackage.attestation.sha256}] : [],
        message: settings.officialMaps.packages[0]!.status === 'ready'
          ? 'Synthetic native check: every required tile usable.' : 'Synthetic native check: package missing.',
      }),
      onOfficialMapPackagesChanged: (callback: () => void) => { notifyChanged = callback; return () => { notifyChanged = () => undefined } },
    }
    Object.defineProperty(window, 'sartrackerElectron', {configurable: true, value: bridge})
    Object.defineProperty(window, '__WAR11_REMOVE_PACKAGE__', {configurable: true, value: () => {
      settings.officialMaps.packages[0]!.status = 'missing'
      notifyChanged()
    }})
    Object.defineProperty(window, '__WAR11_RESTORE_PACKAGE__', {configurable: true, value: () => {
      settings.officialMaps.packages[0]!.status = 'ready'
      notifyChanged()
    }})
    window.dispatchEvent(new Event('sartracker:settings-updated'))
  }, {defaults: DEFAULT_APP_SETTINGS, mapPackage, png: NO_COVERAGE_TILE_BASE64})
}

test('Discovery identifies enlarged imagery and clears the notice at native scale', async ({ page }, testInfo) => {
  await openWithOfficialPackage(page)
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  const zoom = (level: number) => page.evaluate(value => {
    const map = (window as unknown as {__SARTRACKER_MAP__: {setZoom: (zoom: number) => void}}).__SARTRACKER_MAP__
    map.setZoom(value)
  }, level)
  await zoom(16)
  await expect(page.getByTestId('discovery-detail-notice')).toContainText('Enlarged from z16')
  await page.screenshot({path: testInfo.outputPath('enlarged.png')})
  await zoom(15)
  await expect(page.getByTestId('discovery-detail-notice')).toHaveCount(0)
})

test('official map readiness follows checked tiles, movement, and package removal', async ({page}) => {
  await openWithOfficialPackage(page)
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await page.getByTestId('basemap-menu-toggle').click()
  await expect(page.getByTestId('basemap-offline-readiness')).toContainText('Current view not checked')
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view tiles verified')
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await expect(page.getByTestId('map-offline-warning')).toHaveCount(0)
  await expect(page.getByTestId('basemap-offline-readiness')).toHaveText('Offline coverage verified for this view')
  await page.screenshot({path: 'tmp/war-11/browser-view-checked.png', fullPage: true})
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view not checked')
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await page.evaluate(() => window.dispatchEvent(new Event('sartracker:official-map-tile-failed')))
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view not checked')
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await expect(page.getByTestId('map-offline-warning')).toContainText('Current view not checked')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await page.evaluate(() => {
    const map = (window as unknown as {__SARTRACKER_MAP__: {zoomTo: (zoom: number, options: {duration: number}) => void; getZoom: () => number}}).__SARTRACKER_MAP__
    map.zoomTo(map.getZoom() + 1, {duration: 0})
  })
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await page.evaluate(() => (window as unknown as {__WAR11_REMOVE_PACKAGE__: () => void}).__WAR11_REMOVE_PACKAGE__())
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await expect(page.getByTestId('basemap-offline-readiness')).toContainText('missing')
  await page.screenshot({path: 'tmp/war-11/browser-package-removed.png', fullPage: true})
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Official offline coverage incomplete')
  // A no-coverage hatch still decodes. It must not earn a green basemap readiness claim.
  const display = page.getByTestId('basemap-map-health')
  await expect(display).toHaveText('Discovery Topo display loaded')
  await expect(display.locator('.bg-emerald-400')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('sartracker:official-map-tile-failed')))
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Official offline coverage incomplete')
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await page.screenshot({path: 'tmp/war-11/browser-negative-result-retained.png', fullPage: true})
  await page.evaluate(() => (window as unknown as {__WAR11_RESTORE_PACKAGE__: () => void}).__WAR11_RESTORE_PACKAGE__())
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view not checked')
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view tiles verified')
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await page.screenshot({path: 'tmp/war-11/short-window-maps-menu-checked.png'})
})

test('moving during a check allows an immediate retry and keeps native errors private', async ({ page }, testInfo) => {
  await openWithOfficialPackage(page)
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await page.getByTestId('basemap-menu-toggle').click()
  await page.evaluate(() => {
    const bridge = window.sartrackerElectron!
    const check = bridge.checkOfficialMapView!
    let release!: () => void
    let count = 0
    Object.defineProperty(bridge, 'checkOfficialMapView', {value: async (request: Parameters<typeof check>[0]) => {
      count++
      if (count === 1) await new Promise<void>(resolve => { release = resolve })
      else if (count === 2) {
        release()
        throw new Error("Error invoking remote method 'check': Error: /private/map.mbtiles")
      }
      return check(request)
    }})
  })
  const button = page.getByTestId('check-offline-map-coverage')
  await button.click()
  await expect(button).toBeDisabled()
  await page.evaluate(() => {
    const map = (window as unknown as {__SARTRACKER_MAP__: {panBy: (offset: number[], options: {duration: number}) => void}}).__SARTRACKER_MAP__
    map.panBy([10, 0], {duration: 0})
  })
  await button.click()
  const coverage = page.getByTestId('basemap-offline-coverage')
  await expect(coverage).toContainText('Press Check View again')
  await expect(coverage).not.toContainText(/remote method|private/)
  await expect(page.getByTestId('field-readiness-checklist')).not.toContainText('Field ready')
  await coverage.scrollIntoViewIfNeeded()
  await page.screenshot({path: testInfo.outputPath('retry.png')})
  await button.click()
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
})

test('a saved map with no verified detail warns on the map and in Maps', async ({page}, testInfo) => {
  await page.setViewportSize({width: 1024, height: 600})
  await openWithOfficialPackage(page)
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  const warning = page.getByTestId('map-offline-warning')
  const verdict = page.getByTestId('field-readiness-verdict')
  const button = page.getByTestId('check-offline-map-coverage')
  await expect(warning).toContainText('Current view not checked')
  await page.getByTestId('basemap-menu-toggle').click()
  await page.evaluate(() => {
    const bridge = window.sartrackerElectron!
    const check = bridge.checkOfficialMapView!
    let usableTiles = 0
    Object.defineProperty(bridge, 'checkOfficialMapView', {value: async (request: Parameters<typeof check>[0]) => ({
      ...await check(request), status: 'partial', totalTiles: 6, usableTiles: usableTiles++,
      message: 'Solid areas cannot be verified.',
    })})
  })
  await button.click()
  await expect(verdict).toHaveText('No offline detail verified')
  await expect(warning).toContainText('No offline detail verified')
  const coverage = page.getByTestId('basemap-offline-coverage')
  await expect(coverage).toContainText('0/6 local tiles')
  await expect(coverage).toContainText('Solid areas cannot be verified.')
  await coverage.scrollIntoViewIfNeeded()
  expect(await button.evaluate(element => {
    const range = document.createRange()
    range.selectNodeContents(element)
    return range.getClientRects().length === 1 && element.scrollWidth <= element.clientWidth
  })).toBe(true)
  await page.screenshot({path: testInfo.outputPath('zero-detail.png')})
  await page.evaluate(() => {
    const map = (window as unknown as {__SARTRACKER_MAP__: {panBy: (offset: number[], options: {duration: number}) => void}}).__SARTRACKER_MAP__
    map.panBy([10, 0], {duration: 0})
  })
  await expect(warning).toContainText('Current view not checked')
  await expect(verdict).toHaveText('Current view not checked')
  await button.click()
  await expect(verdict).toHaveText('Partial or uncertain coverage')
  await expect(warning).toContainText('Partial or uncertain coverage')
  await page.evaluate(() => (window as unknown as {__WAR11_REMOVE_PACKAGE__: () => void}).__WAR11_REMOVE_PACKAGE__())
  await expect(warning).toContainText('missing')
  await expect(coverage).toContainText('Current view not checked')
})

// DON-392 (Codex review): on a short map the open Maps menu scrolls inside itself, so the official-map
// verdict, the field checklist and Check View stay reachable above the coordinate bar.
test('on a short window the open Maps menu scrolls, and Check View and the field checklist stay usable', async ({page}) => {
  await page.setViewportSize({width: 1180, height: 640})
  await openWithOfficialPackage(page)
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await page.getByTestId('basemap-menu-toggle').click()
  await expect(page.getByTestId('field-readiness-checklist')).toBeAttached()
  const details = page.getByText('Offline check details', {exact: true})
  await expect(details).toBeVisible()
  expect((await page.getByTestId('basemap-status-section').innerText()).match(/Current view not checked/g)).toHaveLength(1)
  await expect(page.getByTestId('field-readiness-item-package_ready')).toBeHidden()
  await details.click()
  await expect(page.getByTestId('field-readiness-item-package_ready')).toBeVisible()
  const layout = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="basemap-switcher"]')?.getBoundingClientRect()
    const bar = document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect()
    return {panelBottom: panel?.bottom ?? Number.POSITIVE_INFINITY, barTop: bar?.top ?? 0}
  })
  expect(layout.panelBottom, 'the open Maps menu ends above the coordinate bar').toBeLessThanOrEqual(layout.barTop)
  await page.screenshot({path: 'tmp/war-11/short-window-maps-menu-top.png'})
  // A volunteer scrolls with the mouse wheel, so the wheel must move the menu, not only a scripted scroll.
  const menu = page.getByTestId('basemap-switcher').locator(':scope > div')
  const menuBox = await menu.boundingBox()
  expect(menuBox).not.toBeNull()
  await page.mouse.move(menuBox!.x + menuBox!.width / 2, menuBox!.y + menuBox!.height / 2)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => menu.evaluate((element) => element.scrollTop), {message: 'the mouse wheel scrolls the open Maps menu'}).toBeGreaterThan(0)
  // The checklist can be taller than the visible part of the menu (Linux fonts wrap more), so each of its lines,
  // not the whole box at once, must scroll fully into view.
  const checklistLines = await page.getByTestId('field-readiness-checklist').locator('[data-testid]').evaluateAll(
    (elements) => elements.map((element) => element.getAttribute('data-testid') ?? ''))
  expect(checklistLines.filter((testId) => testId.startsWith('field-readiness-item-')).length, 'checklist rows found').toBeGreaterThan(0)
  for (const testId of ['basemap-offline-readiness', 'field-readiness-verdict', ...checklistLines, 'check-offline-map-coverage']) {
    await page.getByTestId(testId).scrollIntoViewIfNeeded()
    await expect(page.getByTestId(testId), `${testId} can be scrolled into view`).toBeInViewport({ratio: 1})
  }
  await expect(page.getByTestId('basemap-offline-readiness')).toContainText('Current view not checked')
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view tiles verified')
  await page.getByTestId('field-readiness-checklist').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('field-readiness-checklist')).toContainText('Field ready')
  await page.screenshot({path: 'tmp/war-11/short-window-maps-menu-checked.png'})
})
