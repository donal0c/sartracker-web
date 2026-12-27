import { expect, test } from '@playwright/test'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import type { OfficialMapImportProgress } from '../../src/types/electron-bridge'

test('Discovery import shows real counts and can be cancelled before Save [DON-144]', async ({ page }, info) => {
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await page.evaluate((settings) => {
    let progress: ((event: OfficialMapImportProgress) => void) | undefined
    let attempt = 0
    Object.defineProperty(window, 'sartrackerElectron', { value: {
      archiveReview: { supported: false },
      loadAppSettings: async () => settings,
      chooseOfficialMapPackagePath: async () => '/synthetic/source.mbtiles',
      onOfficialMapPackageProgress: (listener: typeof progress) => {
        progress = listener
        return () => { progress = undefined }
      },
      importOfficialMapPackage: async () => {
        if (++attempt === 1) {
          progress?.({ phase: 'tiles', completed: 582, total: null })
          // A hung external drive may never settle the original request.
          await new Promise<void>(() => undefined)
        }
        return { packagePath: '/synthetic/copy.mbtiles', sizeBytes: 12345, message: 'File checked.' }
      },
      cancelOfficialMapPackageImport: async () => undefined,
      discardOfficialMapPackageImport: async () => undefined,
    } })
  }, DEFAULT_APP_SETTINGS)
  await page.getByTestId('open-settings-workspace').click()
  await page.getByTestId('settings-section-mapping').click()
  const choose = page.getByTestId('choose-official-map-package')
  await choose.click()
  await expect(page.getByTestId('official-map-import-progress')).toHaveText('Checked 582 tiles')
  await expect(page.getByTestId('settings-save')).toBeDisabled()
  await expect(page.getByTestId('settings-save-connect')).toBeDisabled()
  await page.screenshot({ path: info.outputPath('progress.png') })
  await page.getByTestId('cancel-official-map-package').click()
  await expect(page.getByTestId('settings-feedback')).toContainText('Saved maps unchanged')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-workspace')).toBeHidden()
  await page.getByTestId('open-settings-workspace').click()
  await page.getByTestId('settings-section-mapping').click()
  await choose.click()
  const status = page.getByTestId('official-map-package-status')
  await expect(status).toContainText('Save & Close to use this map')
  await expect(status).toContainText('0/1 ready')
  await expect(page.getByTestId('settings-save')).toBeEnabled()
  await status.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('pending.png') })
  await status.getByRole('button', { name: 'Remove' }).click()
  await expect(status).toContainText('0/0 ready')
})
