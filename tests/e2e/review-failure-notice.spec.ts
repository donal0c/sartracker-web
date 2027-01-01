import { expect, test, type Page } from '@playwright/test'

import { armMapTool } from './helpers/map-tools'
import { openMissionSections } from './helpers/mission-sections'
import { closeMissionPanel, openMissionPanel, openMissionReview } from './helpers/workspace-panels'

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

/** A failed Record save on the team's smallest screen and a usual one [DON-529]. */
for (const size of [{ width: 1180, height: 640 }, { width: 1440, height: 900 }]) {
  test.describe(`after a failed Record save at ${size.width}x${size.height}`, () => {
    test.use({ viewport: size })

    for (const missionPanel of ['open', 'closed'] as const) {
      test(`Dismiss, the advice and the Record form stay usable with the Mission panel ${missionPanel}`, async ({ page }) => {
        await openFilledRecordForm(page)
        if (missionPanel === 'closed') await closeMissionPanel(page)
        await page.getByTestId('search-assignment-record').click()
        await expect(page.getByTestId('search-operation-error')).toContainText('disk unavailable')

        // Nothing has been scrolled inside the notice.
        await expect(page.getByTestId('review-failure-dismiss')).toBeInViewport({ ratio: 1 })
        expect(await insideNotice(page, 'review-failure-dismiss')).toBe(true)
        expect(await insideNotice(page, 'review-failure-advice')).toBe(true)
        await page.screenshot({ path: `tmp/electron-validation-evidence/don529/record-failed-${missionPanel}-${size.width}x${size.height}.png` })

        // The form has room under the notice: each control can be seen whole and used, with the notice still up.
        for (const id of ['search-assignment-team', 'search-assignment-record']) {
          await page.getByTestId(id).scrollIntoViewIfNeeded()
          await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 })
        }
        expect(await formRoom(page)).toBeGreaterThanOrEqual(120)
        await page.getByRole('button', { name: 'Search Passes', exact: true }).click()
        await page.getByTestId('search-assignment-team').fill('Team 3')
        await page.screenshot({ path: `tmp/electron-validation-evidence/don529/record-form-${missionPanel}-${size.width}x${size.height}.png` })

        await page.getByTestId('review-failure-dismiss').click()
        await expect(page.getByTestId('review-failures')).toHaveCount(0)
        await expect(page.getByTestId('search-assignment-team')).toHaveValue('Team 3')
      })
    }
  })
}

/** Starts a mission with a search area and an outing, fills the Record form and makes its save fail. */
async function openFilledRecordForm(page: Page): Promise<void> {
  await page.goto('/?missionHarness=1&missionModel=1')
  await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForSelector('canvas', { timeout: 15_000 })
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Record Mission')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await openMissionSections(page, ['outings'])
  await page.getByTestId('outing-label-input').fill('Operational period 1')
  await page.getByTestId('outing-start-btn').click()
  await page.evaluate(async () => {
    const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
    const controller = useDrawingStore.getState().controller!
    controller.setActiveTool('search_area')
    for (const [lon, lat] of [[-9.6, 52], [-9.59, 52], [-9.59, 52.01]] as const) controller.appendSketchPoint(lon, lat)
    controller.completeSketch()
  })
  await page.getByTestId('drawing-name-input').fill('Area Alpha')
  await page.getByTestId('drawing-save-btn').click()
  await openMissionReview(page)
  await page.getByRole('button', { name: 'Search Passes', exact: true }).click()
  await page.getByTestId('search-operation-coordinator').fill('Coordinator One')
  await page.getByTestId('search-operation-area').selectOption({ label: 'Area Alpha' })
  await page.getByTestId('search-operation-outing').selectOption({ label: 'Operational period 1' })
  await page.getByTestId('search-assignment-team').fill('Team 2')
  await page.evaluate(async () => {
    const { useMissionReviewStore } = await import('/src/features/mission-review/mission-review-store.ts')
    const controller = useMissionReviewStore.getState().controller!
    useMissionReviewStore.setState({ controller: {
      ...controller,
      recordSearchAssignment: () => Promise.reject(new Error('The mission file could not be written: disk unavailable.')),
    } })
  })
}

/** Whether the start of an item, its first line, shows inside the unscrolled notice. */
async function insideNotice(page: Page, testId: string): Promise<boolean> {
  return await page.getByTestId('review-failures-list').evaluate((list, id) => {
    const item = list.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect()
    const shown = list.getBoundingClientRect()
    return list.scrollTop === 0 && item.top >= shown.top && item.top + Math.min(item.height, 18) <= shown.bottom + 1
  }, testId)
}

/** Height left for the tabs and form between the notice and the bottom of the window. */
async function formRoom(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const content = document.querySelector('.sar-review-docked-content')!.getBoundingClientRect()
    return Math.min(content.bottom, window.innerHeight) - content.top
  })
}
