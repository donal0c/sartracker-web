import { expect, test } from '@playwright/test'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'
import { expectMapTargetAt } from './helpers/map-target'

test('a fresh GPS jump warns before map inspection and a consistent report clears it [DON-524]', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1180, height: 760 })
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await page.waitForSelector('canvas')
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('GPS jump exercise')
  await page.getByTestId('mission-start-btn').click()
  const start = Date.now()
  for (const recovered of [false, true]) {
    await page.evaluate(async ({ start, recovered }) => {
      const breadcrumbs = [52, 52.01, 52.01001].slice(0, recovered ? 3 : 2).map((lat, index) => ({
        id: `gps-${index}`, device_id: 'alpha', lat, lon: -9.7,
        timestamp: new Date(start + 1000 * index).toISOString(), timestamp_source: 'fix' as const,
        altitude: null, speed: null, battery: null, accuracy: 8, source: 'osmand',
        data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
      }))
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
        devices: [{ device_id: 'alpha', name: 'Alpha Team', status: 'online',
          last_seen: breadcrumbs.at(-1)!.timestamp, unique_id: null, category: 'person' }],
        breadcrumbs, positions: [breadcrumbs.at(-1)!],
      })
    }, { start, recovered })
    const headline = page.getByTestId('ws-tracking-headline')
    const card = page.getByTestId('person-card')
    if (!recovered) {
      await expect(headline).toContainText('1 GPS jump')
      await expect(headline).toContainText('Verify the GPS jump by radio · open People')
      await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.7, 52.005], zoom: 14 }) })
      await expect.poll(() => page.evaluate(() => {
        const map = window.__SARTRACKER_MAP__!
        const features = map.queryRenderedFeatures({ layers: [
          'tracking-breadcrumbs-lone-fix', 'tracking-breadcrumbs-line', 'tracking-devices-circle',
        ] })
        return {
          warning: features.some(f => f.properties?.name === 'GPS jump · Alpha Team'),
          latitudes: [...new Set(features.filter(f => f.layer.id === 'tracking-breadcrumbs-lone-fix')
            .map(f => f.geometry.type === 'Point' && f.geometry.coordinates[1]!.toFixed(3)))].sort(),
          line: features.some(f => f.layer.id === 'tracking-breadcrumbs-line'),
        }
      })).toEqual({ warning: true, latitudes: ['52.000', '52.010'], line: false })
      await page.screenshot({ path: testInfo.outputPath('map.png') })
      await openWorkspacePanel(page, 'people')
      await expect(page.getByTestId('ws-person-status-alpha')).toContainText('GPS jump')
      await page.getByTestId('ws-person-show-alpha').click()
      await expect(card).toContainText('verify position by radio')
      await expect(card.getByRole('button', { name: 'Inspect unconfirmed position' })).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('jump.png') })
      await card.getByRole('button', { name: 'Inspect unconfirmed position' }).click()
      await expectMapTargetAt(page, [-9.7, 52.01])
      await expect(headline).toContainText('GPS jump')
      await page.getByTestId('ws-person-show-alpha').click()
    } else {
      await expect(headline).not.toContainText('GPS jump')
      await expect(card.getByRole('button', { name: 'Go to' })).toBeVisible()
    }
  }
})
