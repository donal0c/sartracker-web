import { expect, test } from '@playwright/test'
import { createBreadcrumbAccumulator } from '../../src/features/tracking/breadcrumb-accumulator'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import { longTrail } from '../../scripts/team-smoke/lib/long-trail.mjs'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

test('draws live switchbacks and discloses uncertainty [SAR-FIELD-007]', async ({ page }) => {
  await page.goto('/?missionHarness=1')
  await page.waitForSelector('canvas')
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Long trail')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  const raw = longTrail().map(({ lat, lon }, i) => normalizeTraccarPosition({
    id: i + 1, deviceId: 7, latitude: lat, longitude: lon,
    fixTime: new Date(Date.UTC(2026, 0, 1) + i * 5_000).toISOString(),
  }, 'live'))
  const result = createBreadcrumbAccumulator(raw).snapshot()
  const latest = raw.at(-1)!
  await page.evaluate(async snapshot => {
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot(snapshot)
    const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
    map.fitBounds([[-9.754, 51.997], [-9.74, 52.013]], { padding: 80, duration: 0 })
  }, {
    devices: [{ device_id: '7', name: 'Walker', status: 'online' as const,
      last_seen: latest.timestamp, unique_id: null, category: null }],
    positions: [latest], breadcrumbs: result.positions, breadcrumbMetadata: result.metadata,
  })
  await openWorkspacePanel(page, 'tracking')
  const notice = page.getByTestId('breadcrumb-display-summary')
  await expect(notice).toContainText('Displayed route error may be up to')
  await notice.scrollIntoViewIfNeeded()
  const bends = raw.slice(12_080, 12_960).filter((_, i) => i % 80 === 0)
  await expect.poll(() => page.evaluate(points => {
    const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
    return points.filter(({ lon, lat }) => {
      const { x, y } = map.project([lon, lat])
      return map.queryRenderedFeatures([[x - 5, y - 5], [x + 5, y + 5]], {
        layers: ['tracking-breadcrumbs-line'],
      }).some(feature => feature.properties.deviceId === '7')
    }).length
  }, bends)).toBe(bends.length)
  await page.screenshot({ path: test.info().outputPath('switchbacks.png') })
})
