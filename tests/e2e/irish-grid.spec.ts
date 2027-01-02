import { expect, test, type Page } from '@playwright/test'
import type { Map as MapLibreMap } from 'maplibre-gl'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { openMissionPanel, openMissionReview } from './helpers/workspace-panels'
import { createSyntheticRasterTilePng } from '../../build/electron-official-map-qualification-smoke-lib.js'

type Origin = 'local' | 'online' | 'missing' | 'failed' | 'corrupt'
type GridWindow = Window & {
  __SARTRACKER_MAP__: MapLibreMap
  changeOrigin: (origin: Origin) => void
}

test.beforeEach(async ({ page }) => {
  const tile = createSyntheticRasterTilePng('a')
  await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, route => route.fulfill({ contentType: 'image/png', body: tile }))
  await page.goto('/?missionHarness=1')
  await expect(page.locator('canvas').first()).toBeVisible()
  await page.evaluate(({ defaults, png }) => {
    const settings = { ...defaults, officialMaps: { ...defaults.officialMaps, packages: [{
      id: 'grid', mapId: 'official_discovery_topo', sourceType: 'mbtiles', status: 'ready',
      packagePath: '/synthetic/grid.mbtiles', bounds: [-11, 50, -5, 56], minZoom: 0, maxZoom: 19,
      tileCount: 1, tileFormat: 'png', createdAt: '2026-09-13T10:00:00.000Z', verifiedAt: '2026-09-13T10:00:00.000Z',
      message: 'Synthetic package', attestation: { version: 1, schemaVersion: 1,
        decoderPolicy: 'native-raster-256-or-512-opaque-v1', sha256: 'a'.repeat(64), identity: 'synthetic' },
    }] } }
    const listeners = new Set<() => void>()
    let origin: Origin = 'local'
    const bridge = {
      archiveReview: { supported: false },
      loadAppSettings: async () => structuredClone(settings),
      fetchOfficialMapTile: async (url: string) => {
        if (origin === 'failed') throw new Error('Synthetic map failure')
        if (origin === 'corrupt') return {contentType: 'image/png', bytesBase64: 'AQIDBA=='}
        return {
          contentType: 'image/png', bytesBase64: png,
          discovery: origin === 'local' || Number(new URL(url).pathname.split('/').at(-2)) % 2 ? undefined : origin,
        }
      },
      onOfficialMapPackagesChanged: (callback: () => void) => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      },
    }
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: bridge })
    Object.defineProperty(window, 'changeOrigin', {value: (value: typeof origin) => {
      origin = value
      for (const listener of listeners) listener()
    }})
    window.dispatchEvent(new Event('sartracker:settings-updated'))
  }, { defaults: DEFAULT_APP_SETTINGS, png: tile.toString('base64') })
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await expect(page.getByTestId('irish-grid')).toBeVisible()
})

test('Discovery moves routine zoom advice into Maps and keeps offline status visible [DON-534]', async ({page}, testInfo) => {
  await page.setViewportSize({width: 1180, height: 760})
  await page.getByRole('button', {name: 'Close', exact: true}).click()
  await page.evaluate(() => (window as GridWindow).__SARTRACKER_MAP__.jumpTo({zoom: 10}))
  await page.waitForFunction(() => (window as GridWindow).__SARTRACKER_MAP__.loaded())
  await expect(page.getByTestId('irish-grid')).toHaveCount(0)
  await expect(page.getByTestId('irish-grid-status')).toHaveCount(0)
  await expect(page.getByTestId('map-offline-warning')).toContainText('Current view not checked')
  await page.getByTestId('basemap-menu-toggle').click()
  await expect(page.getByTestId('basemap-grid-note')).toContainText('zoomed in')
  await page.getByTestId('check-offline-map-coverage').scrollIntoViewIfNeeded()
  await page.screenshot({path: testInfo.outputPath('compact-1180.png')})
})

test('offline Discovery follows the camera and never doubles printed online lines [DON-346]', async ({ page }, testInfo) => {
  const grid = page.getByTestId('irish-grid')
  await page.getByRole('button', {name: 'Close', exact: true}).click()
  for (const [bearing, zoom] of [[0, 13], [-35, 17], [51, 13]] as const) {
    await page.evaluate(camera => {
      ;(window as GridWindow).__SARTRACKER_MAP__.jumpTo({
        center: [-9.7478425032, 51.9955909199], ...camera, pitch: camera.bearing ? 35 : 0,
      })
    }, {bearing, zoom})
    await expect(grid).toBeVisible()
    await page.screenshot({path: testInfo.outputPath('bearing-' + bearing + '.png')})
    for (const [axis, km] of [['E', 80], ['N', 84]] as const) {
      await expect(grid).toContainText(axis + ' 0' + km)
      const error = await grid.locator('path[data-axis="' + axis + '"][data-km="' + km + '"]').evaluate(el => {
        const path = el as SVGPathElement
        const rect = path.ownerSVGElement!.getBoundingClientRect()
        let min = Infinity
        for (let d = 0; d < path.getTotalLength(); d += 1) {
          const point = path.getPointAtLength(d)
          min = Math.min(min, Math.hypot(point.x - rect.width / 2, point.y - rect.height / 2))
        }
        return min
      })
      expect(error).toBeLessThan(1.5)
    }
  }
  await page.evaluate(() => (window as GridWindow).changeOrigin('online'))
  await expect(page.getByTestId('irish-grid-status')).toContainText('online')
  await expect(grid).toHaveCount(0)
  await page.evaluate(() => (window as GridWindow).changeOrigin('failed'))
  await expect(page.getByTestId('irish-grid-status')).toContainText('unconfirmed')
  await expect(grid).toHaveCount(0)
  await page.evaluate(() => (window as GridWindow).changeOrigin('missing'))
  await expect(page.getByTestId('discovery-detail-notice')).toContainText('missing')
  await expect(grid).toBeVisible()
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('irish-grid-toggle').uncheck()
  await expect(grid).toHaveCount(0)
  await page.getByTestId('irish-grid-toggle').check()
  await expect(grid).toBeVisible()
  await page.getByTestId('basemap-btn-opentopomap').click()
  await expect(grid).toHaveCount(0)
})

test('Discovery drops the grid after decode failure or removal and recovers on replacement [DON-346]', async ({page}) => {
  const grid = page.getByTestId('irish-grid')
  await page.evaluate(() => (window as GridWindow).changeOrigin('corrupt'))
  await expect(page.getByTestId('irish-grid-status')).toContainText('unconfirmed')
  await expect(grid).toHaveCount(0)
  await page.evaluate(() => (window as GridWindow).changeOrigin('local'))
  await expect(grid).toBeVisible()
  await page.evaluate(() => {
    const map = (window as GridWindow).__SARTRACKER_MAP__
    map.removeLayer('official_discovery_topo-layer')
    map.removeSource('official_discovery_topo')
  })
  await expect(grid).toHaveCount(0)
  await expect(page.getByTestId('irish-grid-status')).toContainText('unconfirmed')
})

/** Opening or closing the mission card moves the map warning without resizing it. */
test.describe('grid labels when the mission card moves the map warning', () => {
  test.use({viewport: {width: 1440, height: 900}})
  const labels = (page: Page) => page.getByTestId('irish-grid').locator('text').evaluateAll(all => all
    .map(el => `${el.textContent} ${Math.round(Number(el.getAttribute('x')))},${Math.round(Number(el.getAttribute('y')))}`))
  const underWarning = (page: Page) => page.evaluate(() => {
    const warning = document.querySelector('[data-testid="map-degraded-alert"]')!.getBoundingClientRect()
    const all = [...document.querySelectorAll('[data-testid="irish-grid"] text')]
    if (warning.width === 0 || all.length === 0) return ['nothing to compare']
    return all.filter(label => {
      const box = label.getBoundingClientRect()
      return box.left < warning.right && box.right > warning.left && box.top < warning.bottom && box.bottom > warning.top
    }).map(label => label.textContent)
  })
  const warningBox = async (page: Page) => (await page.getByTestId('map-degraded-alert').boundingBox())!

  /** Lines about 40px apart at the left edge, so one always ends where the warning goes. */
  async function closeCardOverCloseLines(page: Page) {
    await page.getByTestId('ws-mission-close').click()
    await expect(page.getByTestId('ws-mission-host')).toBeHidden()
    await page.evaluate(() => (window as GridWindow).__SARTRACKER_MAP__.jumpTo({center: [-9.7478, 51.9956], zoom: 11.1, bearing: 0, pitch: 0}))
    await expect(page.getByTestId('irish-grid')).toBeVisible()
    await expect(page.getByTestId('map-offline-warning')).toBeVisible()
  }

  test('opening the card moves labels out from under the warning', async ({page}, testInfo) => {
    await closeCardOverCloseLines(page)
    await expect.poll(() => underWarning(page)).toEqual([])
    const before = await warningBox(page)
    await page.evaluate(() => {
      const count = window as unknown as {gridDraws: number}
      count.gridDraws = 0
      new MutationObserver(records => {
        for (const node of records.flatMap(record => [...record.addedNodes])) {
          if (node instanceof SVGElement && node.dataset.testid === 'irish-grid') count.gridDraws++
        }
      }).observe((window as GridWindow).__SARTRACKER_MAP__.getCanvasContainer(), {childList: true})
    })
    await openMissionPanel(page)
    const after = await warningBox(page)
    expect([after.width, after.height]).toEqual([before.width, before.height])
    expect(after.x).toBeLessThan(before.x)
    await expect.poll(() => underWarning(page)).toEqual([])
    // Opening the card costs one redraw, and none follow while nothing else moves.
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => (window as unknown as {gridDraws: number}).gridDraws)).toBe(1)
    await page.screenshot({path: testInfo.outputPath('card-open.png')})
  })

  test('closing the card puts labels back at the edge the warning left', async ({page}) => {
    await closeCardOverCloseLines(page)
    const closed = await labels(page)
    await openMissionPanel(page)
    // A full redraw with the card open, so this test does not rely on the opening one.
    await page.evaluate(async () => {
      const {useIrishGrid} = await import('/src/features/map/irish-grid-display.ts')
      useIrishGrid.setState({enabled: false})
      useIrishGrid.setState({enabled: true})
    })
    await expect.poll(() => labels(page)).not.toEqual(closed)
    await page.getByTestId('ws-mission-close').click()
    await expect.poll(() => labels(page)).toEqual(closed)
  })
})

test('a failed Discovery style cannot reuse a previous online grid notice [DON-346]', async ({page}) => {
  const status = page.getByTestId('irish-grid-status')
  await page.evaluate(() => (window as GridWindow).changeOrigin('online'))
  await expect(status).toContainText('online')
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-opentopomap').click()
  await expect(status).toHaveCount(0)
  await page.waitForFunction(() => {
    const map = (window as GridWindow).__SARTRACKER_MAP__
    return !!map.getSource('opentopomap') && map.isStyleLoaded()
  })
  await page.evaluate(() => {
    const map = (window as GridWindow).__SARTRACKER_MAP__
    const applyStyle = map.setStyle.bind(map)
    map.setStyle = () => {
      map.setStyle = applyStyle
      throw new Error('Synthetic style failure')
    }
  })
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await expect(status).not.toContainText('online')
  await expect(status).toContainText('unconfirmed')
  await page.evaluate(() => (window as GridWindow).changeOrigin('local'))
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('basemap-btn-official_discovery_topo').click()
  await expect(page.getByTestId('irish-grid')).toBeVisible()
  await expect(status).toHaveCount(0)
})

test('Replay shares the session grid switch and draws its own view [DON-346]', async ({ page }, testInfo) => {
  await page.setViewportSize({width: 1440, height: 870})
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Grid rehearsal')
  await page.getByTestId('mission-start-btn').click()
  await openMissionReview(page)
  await page.getByRole('button', { name: 'Replay', exact: true }).click()
  await page.getByTestId('mission-replay-seek').click()
  const replay = page.getByTestId('mission-replay-map')
  await expect(replay.getByTestId('irish-grid-toggle')).toBeChecked()
  await replay.getByRole('button', {name: 'Zoom in'}).click()
  await replay.getByRole('button', {name: 'Zoom in'}).click()
  await expect(replay.getByTestId('irish-grid')).toBeVisible()
  const live = page.getByTestId('map-container').getByTestId('irish-grid')
  await page.getByRole('button', {name: 'Show panel', exact: true}).click()
  await expect.poll(() => live.evaluate(el => el.clientWidth)).toBeLessThan(600)
  await expect(live).toBeVisible()
  await expect(live).toContainText('N ')
  await expect(live).toContainText('E ')
  await page.screenshot({path: testInfo.outputPath('narrow.png')})
  const collisions = () => live.evaluate(svg => {
    const controls = [...document.querySelectorAll([
      '.ws-alarm-slot', '.sar-control-dock', '.ws-exceptions', '.maplibregl-ctrl',
      '[data-testid="map-scale-readout"]', '[data-testid="coordinate-display"]',
      '[data-testid="gpx-map-coverage-notice"]', '[data-testid="map-degraded-alert"]',
    ].join(','))]
    return [...svg.querySelectorAll('text')].filter(label => {
      const box = label.getBoundingClientRect()
      return controls.some(control => {
        const c = control.getBoundingClientRect()
        return c.height && box.left < c.right && box.right > c.left && box.top < c.bottom && box.bottom > c.top
      })
    }).map(label => label.textContent)
  })
  await expect.poll(collisions).toEqual([])
  await page.getByTestId('basemap-menu-toggle').click()
  await expect.poll(collisions).toEqual([])
  await page.getByTestId('basemap-menu-toggle').click()
  await page.getByTestId('drawing-toolbar-expand').click()
  await expect.poll(collisions).toEqual([])
  await page.getByTestId('drawing-toolbar-collapse').click()
  await replay.screenshot({path: testInfo.outputPath('replay.png')})
  await replay.getByTestId('irish-grid-toggle').uncheck()
  await expect(page.getByTestId('irish-grid')).toHaveCount(0)
})
