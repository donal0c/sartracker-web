import { createRequire } from 'node:module'
import { expect, test, type Page } from '@playwright/test'
import type { Map as MapLibreMap, RasterTileSource } from 'maplibre-gl'

declare const window: Window & { __SARTRACKER_MAP__?: MapLibreMap }

const require = createRequire(import.meta.url)
const { NO_COVERAGE_TILE_BASE64 } = require('../../electron/official-map-no-coverage.cjs') as {
  NO_COVERAGE_TILE_BASE64: string
}

/** Intercept even worker requests. Only the local app can reach the network. */
async function openPublicMap(page: Page, varyAccept = false) {
  const requests = new Set<string>()
  const acceptHeaders = new Set<string>()
  const failures = new Set<number>()
  const invalid: string[] = []
  await page.context().route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => {
    const url = route.request().url()
    requests.add(url)
    acceptHeaders.add(route.request().headers().accept ?? '')
    if (failures.has(Number(new URL(url).pathname.split('/')[1]))) return route.abort()
    const invalidType = invalid.shift()
    if (invalidType) return route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      contentType: invalidType,
      body: '<html>Please sign in to Wi-Fi</html>',
    })
    return route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*', ...(varyAccept ? { Vary: 'Accept' } : {}) },
      contentType: 'image/png',
      body: Buffer.from(NO_COVERAGE_TILE_BASE64, 'base64'),
    })
  })
  await page.goto('/?missionHarness=1')
  await page.waitForFunction(() => window.__SARTRACKER_MAP__?.loaded())
  await page.getByTestId('ws-mission-close').click()
  await page.getByTestId('basemap-menu-toggle').click()
  return { requests, failures, invalid, acceptHeaders }
}

/** Move to fresh territory and wait for the map and its tiles to settle. */
async function move(page: Page, longitude: number, zoom: number) {
  await page.evaluate(async ({longitude, zoom}) => {
    const map = window.__SARTRACKER_MAP__!
    const idle = map.once('idle')
    map.jumpTo({ center: [longitude, 53], zoom })
    await idle
  }, {longitude, zoom})
  // A tile error can cause early idle. A late success can then queue a render
  // that requests fallback parents even when all current tiles have settled.
  await page.waitForFunction(() => {
    const map = window.__SARTRACKER_MAP__!
    return map.loaded() && map.areTilesLoaded()
  })
}

/** Record every cache lookup independently of the worker's own cache reads. */
async function check(page: Page) {
  const finish = await page.evaluateHandle(() => {
    const match = Cache.prototype.match
    const urls: string[] = []
    Cache.prototype.match = function (request, options) {
      urls.push(request instanceof Request ? request.url : String(request))
      return match.call(this, request, options)
    }
    return () => {
      Cache.prototype.match = match
      return urls.sort()
    }
  })
  const button = page.getByTestId('check-offline-map-coverage')
  await button.click()
  await expect(button).toBeEnabled()
  return finish.evaluate(read => read())
}

test('public Check View inspects exactly the requested raster tiles and clears on movement', async ({page}, info) => {
  const { requests, failures } = await openPublicMap(page)
  const coverage = page.getByTestId('basemap-offline-coverage')
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  for (const [longitude, zoom, level] of [[-7.72, 11, 12], [-7.72, 12, 13], [-8.6, 12.6, 14], [-8, 17, 17]] as const) {
    requests.clear()
    if (level === 13) failures.add(13)
    await move(page, longitude, zoom)
    await expect(coverage).toContainText('Current view not checked')
    const expected = [...requests].sort()
    expect(expected.length).toBeGreaterThan(0)
    expect(expected.every(url => url.startsWith('https://tile.opentopomap.org/' + level + '/'))).toBe(true)
    expect(await check(page)).toEqual(expected)
    const count = level === 13 ? 0 : expected.length
    await expect(coverage).toContainText(count + '/' + expected.length + ' OpenTopoMap tiles cached for z' + level)
    await expect(coverage).toContainText(level === 13 ? 'Current view not cached' : 'Current view cached')
    await page.getByTestId('basemap-status-section').screenshot({path: info.outputPath('z' + level + '.png')})
  }
  await move(page, -7, 17)
  await expect(coverage).toContainText('Current view not checked')
})

test('public Check View excludes both login pages and broken image data without modifying the cache', async ({page}) => {
  const { requests, invalid } = await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  requests.clear()
  invalid.push('text/html', 'image/png')
  await move(page, -7.91, 12)
  // Failed images also trigger fallback requests. Parent tiles cannot prove the requested detail.
  const expected = [...requests].filter(url => new URL(url).pathname.startsWith('/13/')).sort()
  expect(expected.length).toBeGreaterThan(2)
  requests.clear()
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await check(page)).toEqual(expected)
    const coverage = page.getByTestId('basemap-offline-coverage')
    await expect(coverage).toContainText('Current view partially cached')
    await expect(coverage).toContainText('Some saved tiles cannot be read. Choose another map.')
    await expect(coverage).toContainText((expected.length - 2) + '/' + expected.length)
  }
  expect(requests.size).toBe(0)
  expect(await page.evaluate(async urls => {
    const cache = await caches.open('sartracker-map-tiles-v1')
    return (await Promise.all(urls.map(url => cache.match(url)))).every(response => response?.ok)
  }, expected)).toBe(true)
})

test('public tiles can be read offline and a resized or replaced map needs a new check', async ({page}) => {
  const { requests, failures, acceptHeaders } = await openPublicMap(page, true)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  requests.clear()
  await move(page, -7.5, 12)
  expect([...acceptHeaders]).toEqual(['image/webp,*/*'])
  const coverage = page.getByTestId('basemap-offline-coverage')
  const urls = await check(page)
  await expect(coverage).toContainText('Current view cached')
  failures.add(13)
  requests.clear()
  await page.context().setOffline(true)
  const responses = await page.evaluate(({urls, accept}) => Promise.all(urls.map(async url =>
    (await fetch(url, {headers: {accept}})).ok)), {urls, accept: [...acceptHeaders][0]!})
  expect(responses.length).toBeGreaterThan(0)
  expect(responses.every(Boolean)).toBe(true)
  expect(requests.size).toBe(0)
  failures.clear()
  await page.context().setOffline(false)
  await page.setViewportSize({width: 1152, height: 680})
  await expect(coverage).toContainText('Current view not checked')
  await check(page)
  await expect(coverage).toContainText('Current view cached')
  // An unknown source must fail the check even when it serves valid images.
  // Wait for its tiles to settle so a late load cannot clear the new check.
  await page.evaluate(async () => {
    const map = window.__SARTRACKER_MAP__!
    const idle = map.once('idle')
    map.getSource<RasterTileSource>('opentopomap')!.setTiles(['https://tiles.invalid/{z}/{x}/{y}.png'])
    await idle
  })
  await expect(coverage).toContainText('Current view not checked')
  expect(await check(page)).toEqual([])
  await expect(coverage).toContainText('Coverage check unavailable')
})

test('public Check View rejects a browser without a controlling tile worker', async ({page}) => {
  await page.addInitScript(() => Reflect.deleteProperty(Navigator.prototype, 'serviceWorker'))
  await openPublicMap(page)
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Coverage check unavailable')
})

test('public Check View declines a tilted view spanning several levels', async ({page}) => {
  const { requests } = await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  requests.clear()
  await page.evaluate(async () => {
    const map = window.__SARTRACKER_MAP__!
    map.setMaxPitch(80)
    const idle = map.once('idle')
    map.jumpTo({center: [-7.4, 53], pitch: 72, zoom: 14})
    await idle
  })
  expect(new Set([...requests].map(url => new URL(url).pathname.split('/')[1])).size).toBeGreaterThan(1)
  await check(page)
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Coverage check unavailable')
})

test('public Check View matches each public source even when rotated', async ({page}) => {
  const { requests } = await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await move(page, -7.3, 12.49)
  await page.evaluate(async () => {
    const map = window.__SARTRACKER_MAP__!
    const idle = map.once('idle')
    map.jumpTo({bearing: 32})
    await idle
  })
  for (const id of ['esri_topo', 'openstreetmap', 'esri_satellite']) {
    requests.clear()
    await page.getByTestId('basemap-btn-' + id).click()
    await page.waitForFunction(id => {
      const map = window.__SARTRACKER_MAP__!
      return map.getSource(id) && map.loaded()
    }, id)
    await page.getByTestId('basemap-menu-toggle').click()
    const coverage = page.getByTestId('basemap-offline-coverage')
    await expect(coverage).toContainText('Current view not checked')
    expect(requests.size).toBeGreaterThan(0)
    expect(await check(page)).toEqual([...requests].sort())
    await expect(coverage).toContainText('Current view cached')
    await expect(coverage).toContainText('cached for z13')
  }
})

test('public Check View asks for a recheck while raster tiles are downloading', async ({page}) => {
  await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.context().route('https://tile.opentopomap.org/13/**', async route => {
    await held
    await route.fallback()
  })
  const coverage = page.getByTestId('basemap-offline-coverage')
  const settled = move(page, -7.91, 12)
  try {
    await page.waitForFunction(() => !window.__SARTRACKER_MAP__!.isSourceLoaded('opentopomap'))
    await check(page)
    await expect(coverage).toContainText('Wait for the selected map to load and check again.')
  } finally {
    release()
    await settled
  }
  await check(page)
  await expect(coverage).toContainText('Current view cached')
})

test('public Check View does not read the cache against a previous frame after a jump', async ({page}) => {
  await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await move(page, -7.41, 11)
  const reads = await page.getByTestId('check-offline-map-coverage').evaluate(button => {
    if (!(button instanceof HTMLButtonElement)) throw new Error('Check View button missing')
    const open = CacheStorage.prototype.open
    let calls = 0
    CacheStorage.prototype.open = function (name) {
      calls++
      return open.call(this, name)
    }
    try {
      // Check in the same task as the camera jump, before MapLibre can queue the next frame.
      window.__SARTRACKER_MAP__!.jumpTo({zoom: 12})
      button.click()
      return calls
    } finally {
      CacheStorage.prototype.open = open
    }
  })
  expect(reads).toBe(0)
})

test('public Check View waits for a slow centre tile after an edge tile fails and leaves the view', async ({page}) => {
  await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await move(page, -7.41, 11)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.context().route('https://tile.opentopomap.org/13/3925/2668.png', route =>
    route.fulfill({status: 503, headers: {'Access-Control-Allow-Origin': '*'}}))
  await page.context().route('https://tile.opentopomap.org/13/3927/2668.png', async route => {
    await held
    await route.fallback()
  })
  const coverage = page.getByTestId('basemap-offline-coverage')
  try {
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({zoom: 12}) })
    // MapLibre reports the source as loaded after the first error, even with a pending tile.
    await page.waitForFunction(() => {
      const map = window.__SARTRACKER_MAP__!
      const manager = map.style.tileManagers.opentopomap!
      return manager.getIds().some(id =>
        manager.getTileByID(id)?.state === 'errored')
    })
    await check(page)
    await expect(coverage).toContainText('Wait for the selected map to load and check again.')
    await page.setViewportSize({width: 640, height: 680})
    await page.waitForFunction(() => {
      const manager = window.__SARTRACKER_MAP__!.style.tileManagers.opentopomap!
      const states = manager.getIds().map(id => manager.getTileByID(id)?.state)
      return !states.includes('errored') && states.filter(state => state === 'loading').length === 1
    })
    await check(page)
    await expect(coverage).toContainText('Wait for the selected map to load and check again.')
  } finally {
    release()
  }
  await page.waitForFunction(() => window.__SARTRACKER_MAP__!.style.tileManagers.opentopomap!.areTilesLoaded())
  await check(page)
  await expect(coverage).toContainText('Current view cached')
  await page.setViewportSize({width: 1280, height: 720})
  await page.waitForFunction(() => {
    const manager = window.__SARTRACKER_MAP__!.style.tileManagers.opentopomap!
    return manager.areTilesLoaded() && manager.getIds().some(id => manager.getTileByID(id)?.state === 'errored')
  })
  await check(page)
  await expect(coverage).toContainText('Current view partially cached')
})

test('public Check View rejects a Vary entry saved for a different request', async ({page}) => {
  const { failures, requests } = await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  failures.add(13)
  requests.clear()
  await move(page, -7.22, 12)
  const urls = [...requests].filter(url => new URL(url).pathname.startsWith('/13/'))
  expect(urls.length).toBeGreaterThan(0)
  await page.evaluate(async ({urls, png}) => {
    const cache = await caches.open('sartracker-map-tiles-v1')
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0))
    for (const url of urls) {
      await cache.put(url, new Response(bytes, {headers: {Vary: 'Accept', 'Content-Type': 'image/png'}}))
    }
  }, {urls, png: NO_COVERAGE_TILE_BASE64})
  await check(page)
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Current view not cached')
})

/** Ask the real WebGL implementation to drop this page's map context. */
async function loseContext(page: Page) {
  return page.evaluateHandle(async () => {
    const map = window.__SARTRACKER_MAP__!
    const gl = map.getCanvas().getContext('webgl2')!
    const lost = map.once('webglcontextlost')
    const extension = gl.getExtension('WEBGL_lose_context')!
    extension.loseContext()
    await lost
    return extension
  })
}

test('public Check View withdraws a pass on context loss and refuses checks until recovery', async ({page}, info) => {
  await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await move(page, -7.1, 12)
  await check(page)
  const coverage = page.getByTestId('basemap-offline-coverage')
  await expect(coverage).toContainText('Current view cached')
  const extension = await loseContext(page)
  await expect(coverage).toContainText('Current view not checked')
  await check(page)
  await expect(coverage).toContainText('Coverage check unavailable')
  await page.getByTestId('basemap-status-section').screenshot({path: info.outputPath('context-lost.png')})
  await extension.evaluate(ext => ext.restoreContext())
  await page.waitForFunction(() => window.__SARTRACKER_MAP__?.loaded())
  await expect(coverage).toContainText('Current view not checked')
  await check(page)
  await expect(coverage).toContainText('Current view cached')
})

for (const change of ['pan', 'switch back', 'context loss']) {
  test('public Check View discards a late result after ' + change, async ({page}) => {
    await openPublicMap(page)
    await page.waitForFunction(() => navigator.serviceWorker.controller)
    await move(page, -7.1, 12)
    await page.evaluate(() => {
      const match = Cache.prototype.match
      Cache.prototype.match = async function (request, options) {
        Cache.prototype.match = match
        const held = new Promise<void>(resolve => window.addEventListener('release', () => resolve(), {once: true}))
        const result = await match.call(this, request, options)
        await held
        return result
      }
    })
    await page.getByTestId('check-offline-map-coverage').click()
    const coverage = page.getByTestId('basemap-offline-coverage')
    await expect(coverage).toContainText('Checking current view')
    if (change === 'pan') {
      await move(page, -8.1, 12)
    } else if (change === 'context loss') {
      await loseContext(page)
    } else {
      for (const id of ['openstreetmap', 'opentopomap']) {
        await page.getByTestId('basemap-btn-' + id).click()
        await page.getByTestId('basemap-menu-toggle').click()
      }
    }
    await expect(coverage).toContainText('Current view not checked')
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('release'))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await expect(coverage).toContainText('Current view not checked')
  })
}

test('public Check View reports denied storage access', async ({page}) => {
  await openPublicMap(page)
  await page.waitForFunction(() => navigator.serviceWorker.controller)
  await page.evaluate(() => {
    Object.defineProperty(window, 'caches', {
      get() { throw new DOMException('Denied', 'SecurityError') },
    })
  })
  await page.getByTestId('check-offline-map-coverage').click()
  await expect(page.getByTestId('basemap-offline-coverage')).toContainText('Coverage check failed')
})
