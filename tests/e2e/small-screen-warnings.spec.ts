import { expect, test, type Page } from '@playwright/test'

import { openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'

/** Two warnings as an operator reads them on the team's smallest screen and a usual one [DON-529]. */
for (const size of [{ width: 1180, height: 640 }, { width: 1440, height: 900 }]) {
  test.describe(`warnings at ${size.width}x${size.height}`, () => {
    test.use({ viewport: size })
    const shot = (page: Page, name: string) => page.screenshot({
      path: `tmp/electron-validation-evidence/don529/${name}-${size.width}x${size.height}.png`,
    })

    test('a damaged restore is explained in plain words in the Mission panel and Saved Mission Archives', async ({ page }) => {
      await startMission(page, 'Restored Mission')
      // Starting a mission closes the Mission panel.
      await openMissionPanel(page)
      await page.getByTestId('mission-finish-btn').click()
      await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
      await expect(page.getByTestId('mission-governance-card')).toContainText('Restored Mission')
      // So does finishing it.
      await openMissionPanel(page)
      await markMissionsDamaged(page)
      const storage = page.getByTestId('mission-storage-state')
      await storage.scrollIntoViewIfNeeded()
      await expect(storage).toHaveText('Storage: Photo or marker records do not match')
      const missionAdvice = page.getByTestId('mission-photo-records-conflict')
      await missionAdvice.scrollIntoViewIfNeeded()
      await expect(missionAdvice).toContainText('Leave the mission files untouched.')
      await expect(missionAdvice).toBeInViewport({ ratio: 1 })
      await expect(storage).toBeInViewport({ ratio: 1 })
      await shot(page, 'damaged-restore-mission')

      await openMissionReview(page)
      const archives = page.getByTestId('mission-archive-review-control')
      await expect(archives).toContainText('Storage: Photo or marker records do not match')
      const advice = archives.getByText('Leave the mission files untouched.')
      // An operator has only the mouse wheel: a scripted scroll also moves areas that cannot be scrolled by hand.
      await page.getByTestId('mission-review-mission-search').hover()
      await page.mouse.wheel(0, 2_000)
      await expect(advice).toBeInViewport({ ratio: 1 })
      await expect(archives.getByText('No retained archive is registered.')).toBeInViewport({ ratio: 1 })
      await expect(page.getByText('photo_records_conflict')).toHaveCount(0)
      await shot(page, 'damaged-restore-archives')
    })

    test('an unknown helicopter heading is labelled beside one that is known', async ({ page }) => {
      await startMission(page, 'Helicopter Mission')
      await openWorkspacePanel(page, 'tools')
      await page.getByTestId('helicopter-add-slot').click()
      for (const [slot, callSign, lat, heading] of [
        ['slot_1', 'Rescue 118', '52.0599', ''], ['slot_2', 'Rescue 115', '52.0640', '90'],
      ] as const) {
        await page.getByTestId(`helicopter-toggle-${slot}`).click()
        await page.getByTestId(`helicopter-call-sign-${slot}`).fill(callSign)
        await page.getByTestId(`helicopter-lat-${slot}`).fill(lat)
        await page.getByTestId(`helicopter-lon-${slot}`).fill('-9.5045')
        if (heading !== '') await page.getByTestId(`helicopter-heading-${slot}`).fill(heading)
        await page.getByTestId(`helicopter-save-${slot}`).click()
      }
      // The screenshot is for a person to judge the label over real town detail, so let the map finish drawing.
      // The wait is bounded: the public tile server must not decide whether the label checks below pass.
      await page.evaluate(async () => {
        const map = window.__SARTRACKER_MAP__!
        const drawn = map.once('idle')
        map.jumpTo({ center: [-9.5045, 52.062], zoom: 14 })
        await Promise.race([drawn, new Promise((resolve) => setTimeout(resolve, 12_000))])
      })
      // MapLibre accepted the label style and drew both labels.
      await expect.poll(() => page.evaluate(() => [...new Set(window.__SARTRACKER_MAP__!
        .queryRenderedFeatures({ layers: ['mission-helicopters-label'] })
        .map((feature) => feature.properties.label as string))].sort())).toEqual(['Rescue 115', 'Rescue 118\nHeading unknown'])
      await shot(page, 'helicopter')
    })
  })
}

async function startMission(page: Page, name: string): Promise<void> {
  await page.goto('/?missionHarness=1')
  await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForSelector('canvas', { timeout: 15_000 })
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill(name)
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
}

/** Makes every mission the browser store returns read as a restore whose photo records are damaged. */
async function markMissionsDamaged(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
    const { useMissionStore } = await import('/src/features/mission/mission-store.ts')
    const mark = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(mark)
      if (value === null || typeof value !== 'object') return value
      if ('start_time' in value && 'status' in value) return { ...value, storage_state: 'photo_records_conflict' }
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mark(entry)]))
    }
    const store = getBrowserHarnessStore() as unknown as Record<string, unknown>
    for (const [name, original] of Object.entries(store)) {
      if (!/mission/iu.test(name) || typeof original !== 'function') continue
      store[name] = async (...args: unknown[]) => mark(await original.apply(store, args))
    }
    const { governanceMission } = useMissionStore.getState()
    useMissionStore.setState({ governanceMission: { ...governanceMission!, storage_state: 'photo_records_conflict' } })
  })
}
