import { expect, test, type Page } from '@playwright/test'
import { createSyntheticRasterTilePng } from '../../build/electron-official-map-qualification-smoke-lib.js'

test.use({ serviceWorkers: 'block' })

/** Reproduce failed detail with a successful coarser fallback, without contacting providers. */
async function openMap(page: Page, status: number, limit = 3) {
  const image = createSyntheticRasterTilePng('a')
  const requests = { failures: 0, parents: 0, limit: 0, recovered: 0 }
  const failed = new Set<string>()
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, route => {
    const url = new URL(route.request().url())
    if (url.hostname === 'tile.opentopomap.org') {
      if (url.pathname.startsWith('/13/') && requests.failures < requests.limit) {
        requests.failures++
        failed.add(url.pathname)
        return route.fulfill({ status })
      }
      if (url.pathname.startsWith('/12/')) requests.parents++
      if (failed.delete(url.pathname)) requests.recovered++
    }
    return route.fulfill({ contentType: 'image/png', body: image })
  })
  await page.goto('/?missionHarness=1')
  await page.waitForFunction(() => window.__SARTRACKER_MAP__?.loaded())
  requests.parents = 0
  requests.limit = limit
  await move(page, -7.72)
  await page.getByTestId('basemap-menu-toggle').click()
  return requests
}

/** Wait for the real camera and any tile substitutions to settle. */
async function move(page: Page, longitude: number) {
  await page.evaluate(async lng => {
    const map = window.__SARTRACKER_MAP__!
    const settled = map.once('idle')
    map.jumpTo({ zoom: 12, center: [lng, 52.3] })
    await settled
  }, longitude)
}

for (const status of [404, 503]) {
  test(`visible detail failures (${status}) outlast idle and clear on actual recovery [M-23, M-61]`, async ({ page }, info) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const requests = await openMap(page, status)
    const health = page.getByTestId('basemap-map-health')
    const alert = page.getByTestId('map-health-degraded')
    await expect.poll(() => requests.failures).toBe(3)
    await expect.poll(() => requests.parents).toBeGreaterThan(0)
    await expect(alert).toContainText('Some tiles failed to load')
    await page.clock.setFixedTime(new Date(Date.now() + 35_000))
    await move(page, -7.7201)
    await expect(health).toContainText('degraded')
    await page.screenshot({ path: info.outputPath('detail-missing.png') })
    await move(page, -6.5)
    await expect(health).toHaveText('OpenTopoMap basemap ready')
    await move(page, -7.72)
    await expect.poll(() => requests.recovered).toBe(3)
    await expect(health).toHaveText('OpenTopoMap basemap ready')
    await expect(alert).toBeHidden()
    expect(errors).toEqual([])
  })
}

test('a delayed tile in a superseded view cannot damage a complete view', async ({ page }) => {
  await openMap(page, 503, 0)
  const health = page.getByTestId('basemap-map-health')
  const alert = page.getByTestId('map-health-degraded')
  await expect(health).toHaveText('OpenTopoMap basemap ready')
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let response: Promise<void> | undefined
  await page.route('https://tile.opentopomap.org/13/**', route => {
    response = hold.then(() => route.fulfill({ status: 503 })).catch((error: unknown) => {
      // Only a request cancelled by the intervening navigation is expected.
      if (!route.request().failure()?.errorText.includes('ERR_ABORTED')) throw error
    })
    return response
  }, { times: 1 })
  try {
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-6.5, 52.3] }) })
    await expect.poll(() => response !== undefined).toBe(true)
    await expect(health).toContainText('Loading')
    await expect(alert).toBeHidden()
    await move(page, -7.72)
    await expect(health).toHaveText('OpenTopoMap basemap ready')
  } finally {
    release()
    await response
  }
  await move(page, -7.7201)
  await expect(health).toHaveText('OpenTopoMap basemap ready')
  await expect(alert).toBeHidden()
})

test('a failed view stays degraded through repeated idle, then changing source clears it', async ({ page }) => {
  const requests = await openMap(page, 503, Infinity)
  const health = page.getByTestId('basemap-map-health')
  await expect(health).toContainText('Some tiles failed to load')
  await expect.poll(() => requests.failures).toBeGreaterThan(5)
  await page.clock.setFixedTime(new Date(Date.now() + 35_000))
  await move(page, -7.7201)
  await expect(health).toContainText('Some tiles failed to load')
  expect(requests.recovered).toBe(0)
  await page.getByTestId('basemap-btn-esri_topo').click()
  await page.getByTestId('basemap-menu-toggle').click()
  await expect(health).toHaveText('ESRI World Topo basemap ready')
  await page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__!
    for (const sourceId of ['opentopomap', 'tracking', 'esri_topo']) {
      for (let i = 0; i < 5; i++) {
        map.fire('error', { sourceId, tile: { aborted: true }, error: new Error('obsolete') })
      }
    }
    map.fire('idle')
  })
  await expect(health).toHaveText('ESRI World Topo basemap ready')
  await page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__!
    map.fire('webglcontextlost')
    map.fire('idle')
  })
  await expect(health).toContainText('WebGL context lost')
  await page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__!
    map.fire('webglcontextrestored')
    map.fire('idle')
  })
  await expect(health).toHaveText('ESRI World Topo basemap ready')
})
