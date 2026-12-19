import { expect, test, type Page } from '@playwright/test'

import { openMissionSections } from './helpers/mission-sections'
import { openMissionPanel } from './helpers/workspace-panels'

/** Inspect the saved browser mission independently of the editor. */
async function savedMission(page: Page) {
  return page.evaluate(() => JSON.parse(window.sessionStorage.getItem('sartracker:browser-harness') ?? '{}') as {
    outings: { label: string; started_at: string; ended_at: string | null }[]
    missionEvents: { event_type: string }[]
  })
}

test.describe('BCP-03 explicit outings [DON-270]', () => {
  test.use({ timezoneId: 'America/New_York' })
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-25T01:30:42.123Z'))
    await page.goto('/?missionHarness=1&missionModel=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Outing Model Test')
    await page.getByTestId('mission-offset-input').fill('0')
    await page.getByTestId('mission-start-btn').click()
    // Outings fold to one line during a mission; open it as an operator would [DON-300].
    await openMissionSections(page, ['outings'])
    await expect(page.getByTestId('outing-controls-section')).toBeVisible()
  })

  test('separates unavailable counts, rejected actions and unreadable outings [DON-419]', async ({ page }, testInfo) => {
    await page.evaluate(async () => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const store = getBrowserHarnessStore()
      const read = store.readOutingFixSummary
      Object.assign(store, { readOutingFixSummary: async () => {
        Object.assign(store, { readOutingFixSummary: read })
        throw new Error('Count timed out')
      } })
    })
    await page.getByTestId('outing-start-btn').click()
    const panel = page.getByTestId('outing-controls-section')
    await expect(page.getByTestId('outing-summary-error')).toContainText('Fix counts unavailable')
    await expect(page.getByTestId('active-outing-label')).toHaveText('Active: Outing 1')
    await expect(page.getByTestId('outing-unassigned-row')).toContainText('Accepted fixes: Unavailable')
    await expect(panel.locator('[data-testid^="outing-row-"]')).toContainText('Accepted fixes: Unavailable')
    await panel.screenshot({ path: testInfo.outputPath('counts.png') })
    await panel.getByRole('button', { name: 'Edit' }).click()
    await page.getByTestId('outing-edit-label').fill('Still drafting')
    await page.getByTestId('outing-summary-retry').click()
    await expect(page.getByTestId('outing-unassigned-row')).toContainText('Accepted fixes: 0')
    await expect(page.getByTestId('outing-edit-label')).toHaveValue('Still drafting')
    await expect(page.getByTestId('outing-edit-label')).toBeVisible()
    await page.getByTestId('outing-edit-panel').getByRole('button', { name: 'Cancel' }).click()
    await page.getByTestId('outing-end-btn').click()
    await expect(page.getByTestId('outing-mutation-error')).toContainText('after its start')
    await page.evaluate(async () => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const store = getBrowserHarnessStore()
      const read = store.listOutings
      Object.assign(store, { listOutings: async () => {
        Object.assign(store, { listOutings: read })
        throw new Error('List read failed')
      } })
    })
    await page.clock.setFixedTime(new Date('2026-10-25T02:10:00.001Z'))
    await page.getByTestId('outing-end-btn').click()
    await expect(page.getByTestId('outing-list-error')).toBeVisible()
    await expect(page.getByTestId('outing-start-btn')).toHaveCount(0)
    await expect(page.getByTestId('outing-end-btn')).toHaveCount(0)
    await expect(page.getByTestId('outing-no-active-notice')).toHaveCount(0)
    await panel.screenshot({ path: testInfo.outputPath('list.png') })
    const saved = await savedMission(page)
    expect(saved.outings[0]?.ended_at).toBe('2026-10-25T02:10:00.001Z')
    await page.getByTestId('outing-list-retry').click()
    await expect(page.getByTestId('outing-start-btn')).toBeVisible()
    await expect(page.getByTestId('outing-start-btn')).toBeEnabled()
    expect((await savedMission(page)).missionEvents).toEqual(saved.missionEvents)
  })

  test('clears only a checked change and shows only this Finish attempt [DON-419]', async ({ page }, testInfo) => {
    await page.getByTestId('outing-start-btn').click()
    await page.getByTestId('outing-end-btn').click()
    const warning = page.getByTestId('outing-mutation-error')
    await expect(warning).toContainText('after its start')
    await page.getByTestId('mission-finish-btn').click()
    const offer = page.getByTestId('outing-finish-offer')
    await expect(offer).toBeVisible()
    await expect(offer.getByRole('alert')).toHaveCount(0)
    await offer.getByRole('button').click()
    await expect(offer.getByRole('alert')).toContainText('after its start')
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Cancel' }).click()
    const saved = await savedMission(page)
    await page.getByTestId('outing-controls-section').screenshot({ path: testInfo.outputPath('acknowledge.png') })
    await warning.getByRole('button', { name: 'Times checked' }).click()
    await expect(warning).toHaveCount(0)
    await expect(page.getByTestId('mission-outings-section')).toHaveAttribute('data-forced', 'false')
    await expect(page.getByTestId('outing-end-btn')).toBeEnabled()
    expect(await savedMission(page)).toEqual(saved)
  })

  test('keeps outing boundaries explicit and Unassigned visible', async ({ page }) => {
    await expect(page.getByTestId('outing-no-active-notice')).toHaveText(
      'No active outing — new fixes will be recorded as Unassigned.',
    )
    await expect(page.getByTestId('outing-unassigned-row')).toContainText('Accepted fixes: 0')

    await openMissionPanel(page)
    await page.getByTestId('outing-label-input').fill('Night search')
    await page.getByTestId('outing-start-btn').click()
    await expect(page.getByTestId('active-outing-label')).toHaveText('Active: Night search')

    const firstOutingRow = page.locator('[data-testid^="outing-row-"]').first()
    const before = await savedMission(page)
    await firstOutingRow.getByRole('button', { name: 'Edit' }).click()
    await page.getByTestId('outing-edit-label').fill('Night search A')
    await page.getByTestId('outing-edit-save').click()
    await expect(firstOutingRow).toContainText('Night search A')
    await expect(page.getByTestId('outing-edit-panel')).toHaveCount(0)
    expect((await savedMission(page)).outings).toEqual([{ ...before.outings[0], label: 'Night search A' }])

    await page.clock.setFixedTime(new Date('2026-10-25T01:30:54.987Z'))
    await page.getByTestId('outing-end-btn').click()
    await expect(page.getByTestId('outing-no-active-notice')).toBeVisible()
    await page.getByTestId('outing-start-btn').click()
    await expect(page.getByTestId('active-outing-label')).toHaveText('Active: Outing 2')

    const adjacent = await savedMission(page)
    expect(adjacent.outings[0]?.ended_at).toBe(adjacent.outings[1]?.started_at)
    await firstOutingRow.getByRole('button', { name: 'Edit' }).click()
    await expect(page.getByTestId('outing-edit-start')).toHaveValue('2026-10-25T01:30:42.123')
    await expect(page.getByTestId('outing-edit-end')).toHaveValue('2026-10-25T01:30:54.987')
    await page.getByTestId('outing-edit-label').fill('Closed outing')
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('outing-edit-panel')).toHaveCount(0)
    const renamed = await savedMission(page)
    expect(renamed.outings).toEqual([{ ...adjacent.outings[0], label: 'Closed outing' }, adjacent.outings[1]])
    expect(renamed.missionEvents.filter(event => event.event_type === 'outing_boundaries_edited')).toHaveLength(0)
    await page.locator('[data-testid^="outing-row-"]').nth(1).getByRole('button', { name: 'Edit' }).click()
    await page.getByTestId('outing-edit-label').fill('Rejected rename')
    await page.getByTestId('outing-edit-start').fill('2026-10-25T01:30:45.123')
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('outing-edit-panel').getByRole('alert')).toContainText(/occurrence/i)
    await page.getByTestId('outing-edit-start-offset').selectOption('0')
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('outing-controls-section').getByRole('alert')).toContainText(/overlap/u)
    expect((await savedMission(page)).outings).toEqual(renamed.outings)
    expect((await savedMission(page)).missionEvents).toEqual(renamed.missionEvents)
    await expect(page.getByTestId('outing-edit-label')).toHaveValue('Rejected rename')
    await page.clock.setFixedTime(new Date('2026-10-25T01:31:00.000Z'))
    await page.getByTestId('outing-edit-label').fill('Corrected')
    await page.getByTestId('outing-edit-start').fill('2026-10-25T01:30:55.001')
    await page.getByTestId('outing-edit-start-offset').selectOption('0')
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('outing-edit-panel')).toHaveCount(0)
    const corrected = await savedMission(page)
    expect(corrected.outings).toEqual([renamed.outings[0], {
      ...renamed.outings[1], label: 'Corrected', started_at: '2026-10-25T01:30:55.001Z',
      updated_at: '2026-10-25T01:31:00.000Z',
    }])
    expect(corrected.missionEvents.slice(renamed.missionEvents.length).map(event => event.event_type))
      .toEqual(['outing_boundaries_edited', 'outing_renamed'])
  })

  for (const via of ['End now', 'Finish offer']) {
    test(`renaming after ${via} cannot restore an old blank end`, async ({ page }) => {
      await page.getByTestId('outing-start-btn').click()
      const edit = page.getByTestId('outing-controls-section').getByRole('button', { name: 'Edit' })
      await edit.click()
      await page.getByTestId('outing-edit-label').fill('Old draft')
      await page.clock.setFixedTime(new Date('2026-10-25T02:10:00.001Z'))
      if (via === 'End now') {
        await page.getByTestId('outing-end-btn').click()
      } else {
        await page.getByTestId('mission-finish-btn').click()
        await page.getByTestId('outing-finish-offer').getByRole('button').click()
        await expect(page.getByTestId('outing-finish-offer')).toHaveCount(0)
        await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Cancel' }).click()
      }
      await expect(page.getByTestId('outing-no-active-notice')).toBeVisible()
      await expect(page.getByTestId('outing-edit-panel')).toHaveCount(0)
      await expect(page.getByText('The previous draft was not saved.', { exact: false })).toBeVisible()
      const closed = await savedMission(page)
      await edit.click()
      await expect(page.getByTestId('outing-edit-label')).toHaveValue('Outing 1')
      await expect(page.getByTestId('outing-edit-end')).toHaveValue('2026-10-25T02:10:00.001')
      await page.getByTestId('outing-edit-label').fill('Correct name')
      await page.getByTestId('outing-edit-save').click()
      await expect(page.getByTestId('outing-edit-panel')).toHaveCount(0)
      const saved = await savedMission(page)
      expect(saved.outings).toEqual([{ ...closed.outings[0], label: 'Correct name' }])
      expect(saved.missionEvents.slice(closed.missionEvents.length).map(event => event.event_type)).toEqual(['outing_renamed'])
    })
  }

  test('distinguishes an incomplete end from deliberately reopening an outing', async ({ page }) => {
    await page.getByTestId('outing-start-btn').click()
    await expect(page.getByTestId('outing-end-btn')).toBeEnabled()
    await page.clock.setFixedTime(new Date('2026-10-25T02:10:00.001Z'))
    await page.getByTestId('outing-end-btn').click()
    await expect(page.getByTestId('outing-no-active-notice')).toBeVisible()
    const closed = await savedMission(page)
    await page.getByTestId('outing-controls-section').getByRole('button', { name: 'Edit' }).click()
    const end = page.getByTestId('outing-edit-end')
    await end.press('Backspace')
    expect(await end.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true)
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('outing-edit-panel')).toBeVisible()
    expect((await savedMission(page)).outings).toEqual(closed.outings)
    await end.fill('2026-10-25T02:10:00.001')
    await end.fill('')
    await page.getByTestId('outing-edit-save').click()
    await expect(page.getByTestId('active-outing-label')).toBeVisible()
    expect((await savedMission(page)).outings).toEqual([{ ...closed.outings[0], ended_at: null }])
  })

  test('offers but never forces ending an open outing before mission finish', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('outing-start-btn').click()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()

    const offer = page.getByTestId('outing-finish-offer')
    await expect(offer).toContainText('Finishing the mission won’t invent an end time')
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await openMissionSections(page, ['outings'])
    await expect(page.getByTestId('mission-governance-card')).toBeVisible()
    await expect(page.locator('[data-testid^="outing-row-"]').first()).toContainText('Open')
  })
})
