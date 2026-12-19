import { expect, test } from '@playwright/test'
import { openMissionPanel, pressPauseResume } from './helpers/workspace-panels'

test('can retry a failed switch while idle with auto-refresh off [DON-415]', async ({ page }) => {
  await page.goto('/?missionHarness=1')
  const open = page.getByTestId('open-settings-workspace')
  const save = page.getByTestId('settings-save')
  await open.click()
  await page.getByTestId('settings-provider-traccar').click()
  await page.getByTestId('settings-provider-url').fill('https://two.invalid')
  await page.getByTestId('settings-provider-email').fill('training')
  await page.getByTestId('settings-provider-secret').fill('test')
  await page.getByTestId('settings-auto-refresh-enabled').uncheck()
  // Simulate the old connection surviving one failed apply. Retry uses the real browser runtime.
  await page.evaluate(async () => {
    const { getAppRuntimeController } = await import('/src/features/runtime/app-runtime-controller.ts')
    const { useSettingsApplyStore } = await import('/src/features/settings/settings-apply-store.ts')
    useSettingsApplyStore.getState().recordAppliedServer('https://one.invalid')
    const controller = getAppRuntimeController()
    const reload = controller.reloadSettings
    const connected = controller.isTrackingConnected
    controller.isTrackingConnected = () => true
    controller.reloadSettings = async () => {
      controller.reloadSettings = async (options: { forceConnect?: boolean }) => {
        await reload(options)
        controller.isTrackingConnected = connected
        controller.reloadSettings = reload
      }
      throw new Error('Simulated read failure')
    }
  })
  await save.click()
  await page.getByTestId('settings-stop-tracking-confirm').click()
  await expect(page.getByTestId('settings-apply-failure')).toContainText('Settings → Save & Close')
  await page.getByTestId('settings-apply-failure-dismiss').click()
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Training')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByText(/Tracking is still using a different server/)).toContainText('Settings → Save & Close')
  await open.click()
  await expect(page.getByTestId('settings-save-connect')).toBeDisabled()
  await expect(save).toBeEnabled()
  await save.click()
  await page.getByTestId('settings-stop-tracking-confirm').click()
  await expect(page.getByTestId('settings-workspace')).toBeHidden()
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Training')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('ws-mission-phase')).toContainText('Running')
})

test('allows first setup and login repair but keeps one server while running or paused [DON-415]', async ({ page }) => {
  await page.goto('/?missionHarness=1')
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Training')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('ws-mission-phase')).toContainText('Running')
  const open = page.getByTestId('open-settings-workspace')
  const url = page.getByTestId('settings-provider-url')
  const password = page.getByTestId('settings-provider-secret')
  await open.click()
  await page.getByTestId('settings-provider-traccar').click()
  await url.fill('https://one.invalid')
  await page.getByTestId('settings-provider-email').fill('training')
  await password.fill('first')
  await page.getByTestId('settings-auto-connect').click()
  await page.getByTestId('settings-save').click()
  await expect(page.getByTestId('settings-workspace')).toBeHidden()
  await open.click()
  await expect(url).not.toBeEditable()
  await expect(page.getByTestId('settings-server-lock')).toContainText('Server address locked')
  await password.fill('rotated')
  await page.getByTestId('settings-save').click()
  await expect(page.getByTestId('settings-workspace')).toBeHidden()
  await pressPauseResume(page)
  await open.click()
  await page.getByTestId('settings-provider-none').click()
  await expect(page.getByTestId('settings-provider-none')).toHaveAttribute('aria-pressed', 'true')
  await expect(url).toHaveValue('https://one.invalid')
  await expect(url).not.toBeEditable()
  await page.getByTestId('settings-server-lock').scrollIntoViewIfNeeded()
  await expect(page.getByTestId('settings-server-lock')).toBeInViewport()
  await page.screenshot({ path: test.info().outputPath('server-lock.png'), animations: 'disabled' })
})
