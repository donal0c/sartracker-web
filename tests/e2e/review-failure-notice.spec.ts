import { expect, test, type Page } from '@playwright/test'

import { armMapTool } from './helpers/map-tools'
import { openMissionPanel, openMissionReview } from './helpers/workspace-panels'

/** What only a real browser can show about Review failures beside the live map [audit B9]. */
test.describe('Review failures beside the live map', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Notice Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('announces a failure above the map, and shows the newest first inside Review', async ({ page }) => {
    await reportFailure(page, 'first', 'First refusal.', 60)
    const strip = page.getByTestId('review-failure-banner')
    await expect(strip).toBeInViewport({ ratio: 1 })
    await expectAboveMap(page)

    await openMissionReview(page)
    const list = page.getByTestId('review-failures-list')
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    await reportFailure(page, 'second', 'Second refusal.', 60)
    await expect(page.getByText('Second refusal.')).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('review-failures-count')).toBeInViewport({ ratio: 1 })
    await expect(strip).toContainText('2 Review failures')
    await expectAboveMap(page)
  })

  test('double-clicking the last Dismiss gives an armed map tool no point', async ({ page }) => {
    await armMapTool(page, 'measure')
    await openMissionReview(page)
    await reportFailure(page, 'first', 'First refusal.', 3)
    await page.getByTestId('review-failure-dismiss').dblclick()
    await expect(page.getByTestId('review-failures')).toHaveCount(0)
    await expect(page.getByTestId('review-failure-banner')).toHaveCount(0)
    expect(await readMeasurement(page)).toEqual({ mode: 'armed', started: false })

    // The tool is still armed: the map itself takes the next click, clear of docked Review.
    const map = (await page.getByTestId('map-container').boundingBox())!
    await page.mouse.click(map.x + map.width / 2, map.y + map.height / 2)
    await expect.poll(() => readMeasurement(page)).toEqual({ mode: 'armed', started: true })
  })
})

/** The strip takes its own room, so it can never cover the map or a warning on it. */
async function expectAboveMap(page: Page): Promise<void> {
  await expect.poll(async () => {
    const strip = (await page.getByTestId('review-failure-banner').boundingBox())!
    const map = (await page.getByTestId('map-container').boundingBox())!
    return strip.y + strip.height <= map.y
  }).toBe(true)
}

/** Whether Measure is armed and has taken its first point; its panel is folded away here. */
async function readMeasurement(page: Page): Promise<{ readonly mode: string; readonly started: boolean }> {
  return await page.evaluate(async () => {
    const { useMeasurementStore } = await import('/src/features/measurements/measurement-store.ts')
    const { mode, draftStart } = useMeasurementStore.getState()
    return { mode, started: draftStart !== null }
  })
}

/** Reports a failed pass as Review does, with enough lines to fill the panel when asked. */
async function reportFailure(page: Page, key: string, reason: string, lines: number): Promise<void> {
  await page.evaluate(async (failure) => {
    const { useReviewFailureStore } = await import('/src/features/mission-review/review-failure-store.ts')
    useReviewFailureStore.getState().reportFailure({
      key: failure.key,
      kind: 'pass',
      missionName: 'Earlier Mission',
      reason: failure.reason,
      details: Array.from({ length: failure.lines }, (_, index) => `Detail ${index + 1}`),
    })
  }, { key, reason, lines })
}
