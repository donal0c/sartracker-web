import { test, expect } from '@playwright/test'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'

test('reporting is optional and a failed save never implies success [DON-449]', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 600 })
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await page.evaluate(settings => {
    let calls = 0
    Object.defineProperty(window, 'sartrackerElectron', { value: {
      archiveReview: { supported: false },
      loadAppSettings: async () => settings,
      errorReporting: async (choice?: boolean) => {
        if (choice === undefined) return false
        calls++
        if (calls === 1) return false
        if (calls === 3) throw new Error('test refusal')
        return choice
      },
    } })
  }, DEFAULT_APP_SETTINGS)
  await page.getByTestId('open-settings-workspace').click()
  await page.getByTestId('settings-section-advanced').click()
  const status = page.getByTestId('reporting-status')
  const toggle = page.getByTestId('reporting-toggle')
  await expect(status).toHaveText('Error reporting is off')
  await expect(toggle).toContainText('Turn on error reporting')
  await toggle.click()
  await expect(status).toHaveText('Error reporting is off')
  await toggle.click()
  await expect(status).toHaveText('Error reporting is on')
  await expect(toggle).toContainText('Turn off and clear')
  await toggle.click()
  await expect(status).toContainText('Could not verify')
  await toggle.click()
  await expect(status).toHaveText('Error reporting is off')
})
