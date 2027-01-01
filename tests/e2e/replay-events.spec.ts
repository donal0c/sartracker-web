import { expect, test } from '@playwright/test'

import { openMissionPanel, openMissionReview, pressPauseResume } from './helpers/workspace-panels'

/** Replay must not choose between records the evidence cannot separate [audit V5, V6]. */
test.describe('Replay of conflicting records', () => {
  // The smallest main window the desktop app allows.
  test.use({ viewport: { width: 1180, height: 760 } })

  test('marks both simultaneous positions and explains a clock put back between Pause and Resume', async ({ page }) => {
    // Evidence must be readable without a basemap, and the test needs no outside service.
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort())
    await page.clock.setFixedTime('2026-08-27T10:00:00.000Z')
    await page.goto('/?missionHarness=1')
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Clock Put Back')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await page.evaluate(async () => {
      const fix = { device_id: 'alpha', altitude: null, speed: null, battery: null, accuracy: null, source: null,
        timestamp: '2026-08-27T10:05:00.000Z', data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false }
      await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
        devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: fix.timestamp, unique_id: null, category: null }],
        positions: [],
        breadcrumbs: [{ ...fix, id: 'west', lat: 52, lon: -9.7 }, { ...fix, id: 'east', lat: 52, lon: -9.69 }],
      })
    })
    await page.clock.setFixedTime('2026-08-27T12:00:00.000Z')
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')
    await page.clock.setFixedTime('2026-08-27T11:30:00.000Z')
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await page.clock.setFixedTime('2026-08-27T14:00:00.000Z')

    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await page.getByTestId('mission-replay-time').fill('2026-08-27T13:15')
    await page.getByTestId('mission-replay-seek').click()

    const map = page.getByTestId('mission-replay-map')
    const conflict = map.getByText('alpha reported 2 different positions for the same time')
    await expect(conflict).toContainText('Neither is confirmed as the last known position.')
    const popup = map.locator('.sar-map-popup')
    for (const side of [0, 1]) {
      await expect(async () => {
        const canvas = map.locator('canvas')
        await canvas.scrollIntoViewIfNeeded()
        // The view fits both positions at its left and right edges, inside 40 px of padding.
        const position = await canvas.evaluate((node, right) => ({
          x: right ? node.clientWidth - 40 : 40, y: node.clientHeight / 2,
        }), side === 1)
        await canvas.click({ position })
        await expect(popup).toContainText(/alpha · conflicting position [12] of 2/u, { timeout: 1_000 })
      }).toPass({ timeout: 15_000 })
      await popup.locator('.maplibregl-popup-close-button').click()
    }
    await map.getByTestId('mission-replay-map-canvas').scrollIntoViewIfNeeded()
    await page.screenshot({ path: 'tmp/evidence/replay-conflict-map-1180x760.png' })
    await conflict.scrollIntoViewIfNeeded()
    await page.screenshot({ path: 'tmp/evidence/replay-conflict-1180x760.png' })

    const warning = page.getByTestId('mission-replay-limitation-mission_clock_put_back')
    await expect(warning).toContainText('The laptop clock was put back during this mission.')
    await expect(page.getByTestId('mission-replay-reconstructed-state')).toContainText('lifecycle active')
    await warning.scrollIntoViewIfNeeded()
    await expect(warning).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: 'tmp/evidence/replay-clock-1180x760.png' })
  })

  test('names both states after Start and keeps milliseconds in the clock warning', async ({ page }) => {
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort())
    await page.clock.setFixedTime('2026-08-27T10:00:00.000Z')
    await page.goto('/?missionHarness=1')
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Start Counts')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    for (const time of ['12:00:00.000', '12:10:00.900', '12:10:00.100', '12:20:00.000', '11:40:00.000']) {
      await page.clock.setFixedTime(`2026-08-27T${time}Z`)
      await pressPauseResume(page)
    }
    await page.clock.setFixedTime('2026-08-27T14:00:00.000Z')
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await page.getByTestId('mission-replay-time').fill('2026-08-27T12:45')
    await page.getByTestId('mission-replay-seek').click()

    const state = page.getByTestId('mission-replay-reconstructed-state')
    await expect(state).toContainText('lifecycle uncertain: active or paused')
    const warning = page.getByTestId('mission-replay-limitation-mission_clock_put_back')
    await expect(warning).toContainText('13:10:00.900 GMT+01:00 at Resume, then 27/08/2026, 13:10:00.100 GMT+01:00 at Pause')
    await expect(warning).toContainText('choose a time later than 27/08/2026, 13:20:00.000 GMT+01:00.')
    await warning.scrollIntoViewIfNeeded()
    await expect(warning).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: 'tmp/evidence/replay-start-counts-1180x760.png' })

    // The stated cutoff works: one millisecond later shows only the last saved state.
    await page.getByTestId('mission-replay-time').fill('2026-08-27T13:20:00.001')
    await page.getByTestId('mission-replay-seek').click()
    await expect(state).toContainText('lifecycle paused')
  })
})
