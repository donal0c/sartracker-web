import { expect, test } from '@playwright/test'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import type { OfficialMapImportProgress } from '../../src/types/electron-bridge'

test('GeoTIFF setup shows both areas, waits for confirmation and warns about lost detail [DON-144]', async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 600 })
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await page.evaluate((settings) => {
    Object.defineProperty(window, 'sartrackerElectron', { value: {
      archiveReview: { supported: false },
      loadAppSettings: async () => ({
        ...settings, officialMaps: { ...settings.officialMaps, packages: [{
          id: 'existing-region', sourceType: 'mbtiles', mapId: 'official_discovery_topo',
          packagePath: '/synthetic/saved.mbtiles', status: 'ready', bounds: [-8.5, 52.8, -7.5, 53.8],
          minZoom: 8, maxZoom: 16, tileCount: 950, tileFormat: 'png', sizeBytes: 123456,
          createdAt: '', verifiedAt: '', message: '',
        }] },
      }),
      chooseOfficialMapPackagePath: async () => '/synthetic/region.tif',
      previewDiscoveryGeoTiff: async () => ({
        bounds: [-8, 53, -7, 54], outline: [[-8, 54], [-7, 54], [-7, 53], [-8, 53]],
        free: 8 * 1024 ** 3, estimate: 200 * 1024 ** 2, ticket: 'preview', artwork: null,
        sampled: 49, uncertain: 44,
        replacing: true, currentBounds: [-8.5, 52.8, -7.5, 53.8],
      }),
      importOfficialMapPackage: async ({ ticket }: { ticket: string }) => {
        if (ticket !== 'preview') throw new Error('Review required')
        return { packagePath: '/synthetic/new.mbtiles', sizeBytes: 12345,
          message: 'Saving replaces your current map. 75 old tiles may lose detail or coverage. Discovery prepared. ' +
            '39,000 of 1,000,000 detail tiles are blank, partial or uncertain, including edges. ' +
            'Smaller gaps can be missed. Check your destination by eye.' }
      },
    } })
  }, DEFAULT_APP_SETTINGS)
  await page.getByTestId('open-settings-workspace').click()
  await page.getByTestId('settings-section-mapping').click()
  await page.getByRole('button', { name: 'Add Discovery map' }).click()
  const preview = page.getByTestId('discovery-preview')
  await expect(preview).toContainText('replace')
  await expect(preview).toContainText('44 of 49 samples')
  await expect(preview).toContainText('blank, partial or uncertain')
  await expect(preview.locator('polygon')).toHaveCount(2)
  await preview.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('preview.png') })
  await page.getByTestId('prepare-discovery-geotiff').click()
  const status = page.getByTestId('official-map-package-status')
  await expect(status).toContainText('1/2 ready')
  const result = status.getByText('Saving replaces your current map.', { exact: false })
  await expect(result).toContainText('39,000 of 1,000,000')
  // Do not scroll after preparation. The operator must see the actual warning before saving.
  await expect(result).toBeInViewport({ ratio: 1 })
  await expect(page.getByText('Review coverage in Mapping before saving.')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('settings-save')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('settings-save')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('replacement-result.png') })
})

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
