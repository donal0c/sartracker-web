import { expect, test } from '@playwright/test'

/** Synthetic rendering only. SQLite and the IPC reader have separate checks. */
test('renders 691200 mission fixes in both map engines [SAR-FIELD-007]', async ({ page }) => {
  test.setTimeout(90_000)
  await page.goto('/?missionHarness=1')
  await page.waitForFunction(() => {
    const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__
    return !!map?.getLayer('tracking-breadcrumbs-dots')
  })
  const result = await page.evaluate(async () => {
    // Vite URLs are resolved in the page. Types come from the same source
    // modules in the test checkout.
    const load = (name: string): Promise<unknown> => import(`/src/features/${name}.ts`)
    const { LeafletDotHistory } = await load('map/leaflet-dot-history') as typeof import('../../src/features/map/leaflet-dot-history')
    const { createLeafletFallbackMap } = await load('map/leaflet-fallback-renderer') as typeof import('../../src/features/map/leaflet-fallback-renderer')
    const { useTrackingStyleStore } = await load('tracking/tracking-style-store') as typeof import('../../src/features/tracking/tracking-style-store')
    const { useExactBreadcrumbDotStore } = await load('tracking/exact-breadcrumb-dot-store') as typeof import('../../src/features/tracking/exact-breadcrumb-dot-store')
    const blocks: import('../../src/features/tracking/exact-dot-history').DotBlock[] = []
    for (let device = 0; device < 40; device++) {
      for (let start = 0; start < 17_280; start += 2048) {
        const xy = new Float64Array(2 * Math.min(2048, 17_280 - start))
        for (let i = 0; i < xy.length; i += 2) {
          const index = start + i / 2
          // Moving, overlapping trails exercise many distinct pixels.
          // Repeating a static cluster masked very slow canvas paths.
          xy[i] = -9 + ((index % 640) / 640 - 0.5) * 0.055
          xy[i + 1] = 52 + (device / 40 - 0.5) * 0.021 + 0.002 * Math.sin(index / 40)
        }
        blocks.push({ device: String(device), before: true, xy })
      }
    }
    const container = document.createElement('div')
    container.style.cssText = 'width:800px;height:600px;position:absolute;top:0;left:0'
    document.body.appendChild(container)
    const leaflet = createLeafletFallbackMap(container).setView([52, -9], 14, { animate: false })
    const paint = () => {
      const start = performance.now()
      const layer = new LeafletDotHistory(blocks, 4, {}).addTo(leaflet)
      const ms = performance.now() - start
      const historyPane = layer.getPane()!
      const belowMarkers = parseInt(getComputedStyle(historyPane).zIndex, 10) <
        parseInt(getComputedStyle(leaflet.getPanes().overlayPane).zIndex, 10)
      const drawn = [...container.querySelectorAll('canvas')].some((canvas) => {
        const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
        return pixels.data.some((value, i) => i % 4 === 3 && value > 0)
      })
      layer.remove()
      return { drawn, ms, belowMarkers }
    }
    const first = paint()
    const refresh = paint()
    leaflet.remove()
    container.remove()
    const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
    // queryRenderedFeatures only sees the viewport. Include the outer
    // devices even on a short map surrounded by workspace panels.
    map.fitBounds([[-9.0275, 51.9875], [-8.9725, 52.0125]], { animate: false, padding: 16 })
    useTrackingStyleStore.getState().setBreadcrumbTrailMode('dots')
    useExactBreadcrumbDotStore.getState().applyState({
      status: 'ready', missionId: 'scale', positions: [], pagePositionCount: 0, totalPositionCount: 691_200,
      fromTimestamp: null, toTimestamp: null, hasEarlier: false, hasLater: false, earlierCursor: null, laterCursor: null,
      history: { blocks, beforeCount: 691_200, before: null },
    })
    return { first, refresh }
  })
  console.log('Leaflet 691200-fix draw and refresh', result)
  expect(result.first.drawn && result.refresh.drawn).toBe(true)
  expect(result.first.belowMarkers && result.refresh.belowMarkers).toBe(true)
  await expect.poll(() => page.evaluate(async () => {
    const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
    const id = 'tracking-breadcrumbs-dots-history'
    const source = map.getSource<import('maplibre-gl').GeoJSONSource>(id)
    if (!source || !map.isSourceLoaded(id)) return null
    const data = await source.getData()
    if (data.type !== 'FeatureCollection') return null
    const count = data.features.reduce((sum, feature) =>
      sum + (feature.geometry.type === 'MultiPoint' ? feature.geometry.coordinates.length : 0), 0)
    if (count !== 691_200) return count
    const seen = map.queryRenderedFeatures({ layers: [id] })
    return { count, devices: new Set(seen.map((feature) => feature.properties.deviceId)).size }
  }), { timeout: 60_000, intervals: [500, 1000, 2000] }).toEqual({ count: 691_200, devices: 40 })
})
