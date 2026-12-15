import { expect, test, type Page } from '@playwright/test'
import { navigateToHarness, pauseMission, resumeMission, startMission } from './visual/helpers/test-setup'

/** Leave one old position alongside a changing number of people without fixes. */
async function report(page: Page, missing: number, offline = false, stale = true): Promise<void> {
  await page.evaluate(async ({ count, lost, old }) => {
    const now = Date.now()
    const devices = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((name, i) => ({
      name, device_id: name, status: 'online' as const, unique_id: null, category: null,
      last_seen: new Date(old && i === 4 ? now - 40 * 60_000 : now).toISOString(),
    }))
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices, breadcrumbs: [],
      positions: devices.slice(count).map(({ name, last_seen }) => ({
        id: name, device_id: name, lat: 52, lon: -9.6, timestamp: last_seen, altitude: null,
        speed: null, battery: null, accuracy: null, source: null, data_origin: 'live',
        cache_age_seconds: null, device_cache_stale: old && name === 'Echo',
      })),
    }, {
      mode: lost ? 'offline' : 'online', consecutiveFailures: lost ? 4 : 0, recovered: false,
      lastSuccessAt: new Date(now).toISOString(), warning: lost ? 'Showing last known positions.' : null,
    })
  }, { count: missing, lost: offline, old: stale })
}

test('an online connection only turns green once everyone has a position [DON-345]', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await navigateToHarness(page)
  await startMission(page, 'Waiting')
  const headline = page.getByTestId('ws-tracking-headline')
  await report(page, 5)
  await expect(headline.and(page.locator('.ws-health-warning'))
    .getByTestId('ws-tracking-problems').filter({ hasText: /^Awaiting positions$/ })).toBeVisible()
  await expect(page.getByTestId('ws-people-attention')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('waiting.png') })
  await headline.click()
  await expect(page.getByTestId('ws-tracking-advice')).toContainText('Open People')
  await expect(page.getByTestId('ws-tracking-panel')).not.toContainText(/Telemetry stream healthy|coming in normally/)
  await expect(page.getByTestId('ws-tracking-panel').locator('.sar-status-chip-success')).toHaveCount(0)
  await report(page, 1, false, false)
  await expect(page.getByTestId('ws-people-no-position')).toHaveText('1 no position')
  await expect(headline).toHaveAttribute('data-condition', 'waiting')
  await report(page, 0, false, false)
  await expect(headline).toHaveClass(/ws-health-ok/)
  await expect(headline).toContainText('Tracking OK')
  await expect(page.getByTestId('ws-people-no-position')).toHaveCount(0)
})

test('People names everyone without a position and leaves map space for other warnings [DON-345]', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await navigateToHarness(page)
  const badge = page.getByTestId('ws-people-no-position')
  await expect(page.getByTestId('ws-toggle-people')).toBeDisabled()
  await expect(badge).toHaveCount(0)
  await startMission(page, 'Warnings')
  const bar = page.getByTestId('ws-top-bar')
  const height = await bar.evaluate((el) => el.offsetHeight)
  await report(page, 5)
  await expect(page.getByTestId('ws-exceptions')).toHaveCount(0)
  await expect(badge).toHaveText('5 no position')
  await report(page, 4)
  await expect(page.getByTestId('ws-exceptions').getByRole('button')).toHaveCount(1)
  await expect(page.getByTestId('ws-exception-Echo')).toBeVisible()
  await expect(page.getByTestId('ws-people-attention')).toHaveText('5 ⚠ total')
  await expect(badge).toHaveText('4 no position')
  await badge.click()
  for (const name of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
    await expect(page.getByTestId(`ws-person-status-${name}`)).toHaveText('No position yet')
    await page.getByRole('button', { name: `Show position for ${name}` }).click()
    const card = page.getByTestId('person-card')
    await expect(card).toContainText('No position')
    await expect(card.getByRole('button', { name: 'Go to' })).toBeDisabled()
    await card.getByRole('button', { name: 'Close' }).click()
  }
  await page.getByTestId('ws-position-Echo').uncheck()
  await expect(badge).toHaveText('4 no position')
  await report(page, 1)
  await expect(badge).toHaveText('1 no position')
  await pauseMission(page)
  await expect(page.getByTestId('ws-alarm')).toContainText('MISSION PAUSED')
  await expect(badge).toHaveText('1 no position')
  await expect(bar.getByTestId('ws-tracking-problems')).toContainText('MISSION PAUSED')
  expect(await bar.evaluate((el) => el.offsetHeight)).toBe(height)
  expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('paused.png') })
  await resumeMission(page)
  await report(page, 1, true)
  await expect(page.getByTestId('ws-alarm')).toContainText('TRACKING LOST')
  await expect(badge).toHaveText('1 no position')
  await expect(page.getByTestId('ws-people-attention')).toHaveText('5 ⚠ total')
  await report(page, 0)
  await expect(badge).toHaveCount(0)
})
