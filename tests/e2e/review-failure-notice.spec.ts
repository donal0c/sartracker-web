import { expect, test, type Page } from '@playwright/test'

import { armMapTool } from './helpers/map-tools'
import { openMissionPanel } from './helpers/workspace-panels'

/** What only a real browser can show about the notices outside Review [audit B9]. */
test.describe('Review failure notices over the live map', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Notice Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('shows a later failure without scrolling, clear of the coordinate readouts', async ({ page }) => {
    await reportFailure(page, 'first', 'First refusal.', 60)
    const list = page.getByTestId('review-failures-list')
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)

    await reportFailure(page, 'second', 'Second refusal.', 60)
    await expect(page.getByText('Second refusal.')).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('review-failures-count')).toBeInViewport({ ratio: 1 })
    await expect(page.getByTestId('review-failures-count')).toContainText('2 failures')

    const notice = (await page.getByTestId('review-failures').boundingBox())!
    const readouts = (await page.getByTestId('coordinate-display').boundingBox())!
    expect(notice.y).toBeGreaterThanOrEqual(0)
    expect(notice.y + notice.height).toBeLessThanOrEqual(readouts.y)
  })

  test('never passes a click on its text to an armed map tool', async ({ page }) => {
    await armMapTool(page, 'measure')
    expect(await readMeasurement(page)).toEqual({ mode: 'armed', started: false })
    await reportFailure(page, 'first', 'First refusal.', 3)

    const reason = page.getByText('First refusal.')
    await reason.click()
    await reason.dblclick()
    await reason.click({ button: 'right' })
    expect(await readMeasurement(page)).toEqual({ mode: 'armed', started: false })
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    // The tool is still armed: the map itself takes the next click.
    await page.getByTestId('review-failure-dismiss').click()
    await expect(page.getByTestId('review-failures')).toHaveCount(0)
    const map = (await page.getByTestId('map-container').boundingBox())!
    await page.mouse.click(map.x + map.width / 2, map.y + map.height / 2)
    await expect.poll(() => readMeasurement(page)).toEqual({ mode: 'armed', started: true })
  })
})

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
