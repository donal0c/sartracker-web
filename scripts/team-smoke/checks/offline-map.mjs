/**
 * Offline map package: the Discovery package the team actually holds imports
 * through Settings, is verified ready, is selectable as a basemap with the
 * network blocked, and is still ready after a restart (TB13-02 / DON-144).
 *
 * The native file picker is answered by the app's test-only hook
 * (SARTRACKER_ELECTRON_TEST_OFFICIAL_MAP_PACKAGE_PATH); the import and
 * verification after it are the product's own.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

import { delay, launchApp } from '../lib/app.mjs'
import { bodyText, closeWorkspace, openSettingsSection, startMission, waitForBasemapLabel } from '../lib/operator.mjs'
import { NotTested, expectProduct, keepFindings } from '../lib/results.mjs'

const VERIFY_TIMEOUT_MS = 15 * 60_000

export default [
  {
    check: 'Offline map package',
    id: 'discovery-view',
    async run(ctx) {
      const { createSyntheticMbtilesPackage, SYNTHETIC_TARGET_TILE, xyzTileBounds } =
        await import('../../../build/electron-official-map-qualification-smoke-lib.js')
      const source = path.join(ctx.runDir, 'stripes.mbtiles')
      createSyntheticMbtilesPackage(source)
      const app = await launchApp(ctx, { profile: path.join(ctx.runDir, 'profile'), label: 'discovery-view',
        env: { SARTRACKER_ELECTRON_BLOCK_NETWORK: '1', SARTRACKER_ELECTRON_TEST_OFFICIAL_MAP_PACKAGE_PATH: source } })
      await importDiscovery(app)
      await closeWorkspace(app.page)
      await selectDiscovery(app)
      const { page } = app
      const t = id => page.getByTestId(id)
      if (await t('ws-mission-close').isVisible()) await t('ws-mission-close').click()
      // The fixture stripes occupy (x+y) mod 32 = 0 or 1. Its last 12 × 12
      // pixels are a solid blue corner. Put that corner at the top left.
      const { x, y, z } = SYNTHETIC_TARGET_TILE
      const corner = xyzTileBounds(z, x + 244.5 / 256, y + 244.5 / 256)
      // Check just the flat corner through the packaged reader before
      // expanding the operator view to include the neighbouring stripes.
      const end = xyzTileBounds(z, x + 255.5 / 256, y + 255.5 / 256)
      const flat = await page.evaluate(bounds => window.sartrackerElectron.checkOfficialMapView({
        mapId: 'official_discovery_topo', zoom: 16, bounds,
      }), { west: corner.west, north: corner.north, east: end.west, south: end.north })
      expectProduct(flat.status === 'partial' && flat.usableTiles === 0 && flat.totalTiles === 1,
        'The solid blue corner alone must remain unverified (DON-451).')
      const aligned = await page.evaluate(({ west, north }) => {
        const map = window.__SARTRACKER_MAP__
        map.jumpTo({ center: [west, north], zoom: 15, pitch: 0, bearing: 0 })
        const canvas = map.getCanvas()
        map.panBy([canvas.clientWidth / 2, canvas.clientHeight / 2], { duration: 0 })
        const point = map.project([west, north])
        return Math.abs(point.x) < 1 && Math.abs(point.y) < 1 && map.getZoom() === 15
      }, corner)
      if (!aligned) throw new NotTested('Could not position the synthetic 12 × 12 corner.')
      await t('basemap-menu-toggle').click()
      const status = await t('basemap-status-section').innerText()
      expectProduct((status.match(/Current view not checked/gu) ?? []).length === 1,
        'Show the unchecked view once in Maps before checking (DON-534).')
      await page.getByText('Offline check details', {exact: true}).click()
      expectProduct(await t('field-readiness-item-package_ready').isVisible(), 'Offline check details did not open.')
      await page.getByText('Offline check details', {exact: true}).click()
      await t('check-offline-map-coverage').click()
      await verifyDiscoveryView(app)
      await app.stop()
      return 'Discovery withheld verification for a flat corner alone, verified all four tiles with visible stripes and reset after panning (DON-451).'
    },
  },
  {
    check: 'Offline map package',
    id: 'offline-map',
    timeoutMs: 20 * 60_000,
    manualSteps: [
      'Inspect the Discovery Topo screenshots (before and after restart) for rendered map tiles.',
      'At the known Reeks crossing check readable E 080 and N 084 lines at the centre, then the same map without lines. Keep screenshots private.',
    ],
    async run(ctx) {
      const source = ctx.options.mapPackage
      if (source === undefined) {
        throw new NotTested("Pass --map-package: the Discovery .mbtiles the team actually holds.")
      }
      const hash = createHash('sha256')
      await pipeline(createReadStream(source), hash)
      const sourceSha = hash.digest('hex')
      const profile = path.join(ctx.runDir, 'profile')
      const env = {
        SARTRACKER_ELECTRON_BLOCK_NETWORK: '1',
        SARTRACKER_ELECTRON_TEST_OFFICIAL_MAP_PACKAGE_PATH: path.resolve(source),
      }

      const first = await launchApp(ctx, { profile, label: 'offline-map', env })
      await importDiscovery(first)
      const stored = await waitForStoredPackage(profile, VERIFY_TIMEOUT_MS)
      expectProduct(stored.status === 'ready', `Package not ready after import: ${stored.status}: ${stored.message}`)
      await closeWorkspace(first.page)
      await selectDiscovery(first)
      await first.shot('discovery-before-restart')
      await verifyIrishGrid(first, true)
      await first.stop()

      const second = await launchApp(ctx, { profile, label: 'offline-map-restart', env: { SARTRACKER_ELECTRON_BLOCK_NETWORK: '1' } })
      await second.page.getByTestId('open-settings-workspace').click()
      await delay(1500)
      await openSettingsSection(second.page, 'mapping')
      const status = (await second.page.getByTestId('official-map-package-status').innerText()).replace(/\s+/gu, ' ')
      await second.shot('settings-after-restart')
      expectProduct(/1\/1 ready/u.test(status), `After restart the package panel shows: ${status.slice(0, 200)}`)
      await closeWorkspace(second.page)
      // The operator's map must survive the restart, not be re-selected [DON-304].
      const afterRestart = await waitForBasemapLabel(second.page, 'Discovery Topo')
      await second.shot('discovery-after-restart')
      expectProduct(afterRestart.includes('Discovery Topo'),
        `After restart the map is "${afterRestart}", not Discovery Topo.`)
      await verifyIrishGrid(second, false)
      await startMission(second.page, 'Map Setup Training', [])
      await second.page.getByTestId('open-settings-workspace').click()
      await openSettingsSection(second.page, 'mapping')
      const notice = second.page.locator('#map-setup-notice')
      const shown = await notice.waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true, error => {
          if (error.name === 'TimeoutError') return false
          throw error
        })
      expectProduct(shown, 'Missing explanation for unavailable Discovery setup (DON-448).')
      await notice.scrollIntoViewIfNeeded({ timeout: 5000 })
      expectProduct(await second.page.getByTestId('choose-official-map-package').isDisabled()
        && await notice.isVisible() && (await notice.innerText()).includes('mission is running'),
      'A running mission must prevent choosing a map and explain why (DON-448).')
      await second.shot('map-setup-during-mission')
      await closeWorkspace(second.page)
      await second.stop()
      const restarted = await readStoredPackage(profile)
      expectProduct(restarted?.status === 'ready', `After restart the stored package is ${restarted?.status}.`)

      return `Team package sha256 ${sourceSha.slice(0, 16)}… imported offline and verified ready `
        + `(z${stored.minZoom}–${stored.maxZoom}, ${stored.tileCount} tiles). Discovery Topo and Irish Grid verified before and after restart. Grid switched off before restart.`
    },
  },
]

/** Check the operator result and withdraw it on movement. */
export async function verifyDiscoveryView(app) {
  const { page } = app
  const coverage = page.getByTestId('basemap-offline-coverage')
  const settled = /Current view tiles verified|Official offline coverage incomplete|Coverage check unavailable|View checked · Not field ready/u
  await requireVerdict(coverage.getByText(settled), app, 'corner', 'Discovery Check View did not finish.')
  const text = await coverage.innerText()
  const verified = text.includes('Current view tiles verified') && /\b4\/4 local tiles at tile z12\b/u.test(text)
  await captureVerdict(app, 'corner', verified, 'Check View did not verify all four tiles around a solid blue corner (DON-451).')
  await page.evaluate(() => window.__SARTRACKER_MAP__.panBy([20, 0], { duration: 0 }))
  await requireVerdict(coverage.getByText('Current view not checked'), app, 'after-pan',
    'Discovery did not clear the checked result after panning.')
}

/** A missing verdict after a completed action is a product failure. Propagate browser faults separately. */
async function requireVerdict(locator, app, screenshot, message) {
  try {
    await locator.waitFor({ timeout: 30000 })
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error
    await captureVerdict(app, screenshot, false, message)
  }
}

/** Preserve an observed regression even when its screenshot cannot be saved. */
async function captureVerdict(app, screenshot, passed, message) {
  try {
    await app.shot(screenshot)
  } catch (error) {
    throw keepFindings(passed ? [] : [message], error)
  }
  expectProduct(passed, message)
}

/** Choosing verifies a separate copy. Save & Close publishes it. */
async function importDiscovery(app) {
  const t = id => app.page.getByTestId(id)
  await t('open-settings-workspace').click()
  await delay(800)
  await openSettingsSection(app.page, 'mapping')
  await t('choose-official-map-package').click()
  await t('official-map-package-status').getByText(/0\/1 ready/u).waitFor({ timeout: VERIFY_TIMEOUT_MS })
  await t('settings-save').click()
  const closed = await t('settings-save').waitFor({ state: 'detached', timeout: 5 * 60_000 }).then(() => true, () => false)
  if (!closed) await app.shot('save-did-not-close')
  expectProduct(closed, `Save & Close did not complete: ${(await bodyText(app.page)).slice(0, 300)}`)
}

/** Rehearse the offline crossing southwest of Carrauntoohil, with the supplied Reeks or national pack. */
async function verifyIrishGrid(app, switchOff) {
  const t = id => app.page.getByTestId(id)
  const close = t('ws-mission-close')
  if (await close.isVisible()) await close.click()
  await app.page.evaluate(() => {
    window.__SARTRACKER_MAP__.jumpTo({ center: [-9.7478425032, 51.9955909199], zoom: 13, pitch: 0, bearing: 0 })
  })
  const grid = t('map-container').getByTestId('irish-grid')
  const visible = await grid.waitFor({ timeout: 20000 }).then(() => true, () => false)
  await app.shot(switchOff ? 'irish-grid-default' : 'irish-grid-restarted')
  expectProduct(visible, 'Default 1 km Irish Grid missing at the known Reeks crossing.')
  const labels = await grid.locator('text').allTextContents()
  expectProduct(labels.includes('E 080') && labels.includes('N 084'), 'Missing east or north kilometre label.')
  if (!switchOff) return
  await t('basemap-menu-toggle').click()
  await t('irish-grid-toggle').uncheck()
  await t('basemap-menu-toggle').click()
  await app.shot('irish-grid-off')
  expectProduct(await grid.count() === 0, 'Irish Grid still visible after switching off.')
}

/** Selects the Discovery Topo basemap and confirms the menu label changed. */
async function selectDiscovery(app) {
  const toggle = app.page.getByTestId('basemap-menu-toggle')
  await toggle.click()
  await delay(400)
  await app.page.getByText('Discovery Topo', { exact: true }).last().click()
  await delay(5000)
  const label = (await toggle.innerText()).replace(/\s+/gu, ' ')
  expectProduct(label.includes('Discovery Topo'), `Selecting Discovery Topo left the basemap as ${label}.`)
}

/** Reads the one registered official map package from the profile's settings. */
async function readStoredPackage(profile) {
  try {
    const settings = JSON.parse(await readFile(path.join(profile, 'settings.json'), 'utf8'))
    return settings?.officialMaps?.packages?.[0] ?? null
  } catch {
    return null
  }
}

/** Waits until Settings has saved a verified (or rejected) package record. */
async function waitForStoredPackage(profile, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const stored = await readStoredPackage(profile)
    if (stored !== null && stored.status !== undefined && stored.status !== 'pending') return stored
    await delay(1000)
  }
  throw new Error('No saved package record appeared in settings.json.')
}
