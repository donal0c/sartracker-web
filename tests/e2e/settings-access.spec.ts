import { expect, test, type Page } from '@playwright/test'
import { openMissionPanel } from './helpers/workspace-panels'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'

type State = 'unconfigured' | 'locked' | 'damaged'
type Calls = { action: string }[]

const passphrase = 'synthetic team phrase'

/** Stands in for the desktop app; its real rules are tested against main.cjs. */
async function open(page: Page, state: State) {
  // Nothing here needs the internet, including map tiles.
  await page.route((url) => url.hostname !== '127.0.0.1' && url.hostname !== 'localhost', (route) => route.abort())
  await page.setViewportSize({ width: 1180, height: 760 })
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
  await page.evaluate(({ settings, initial, passphrase }) => {
    let status: Record<string, unknown> = { state: initial }
    let saved = { ...settings, missionDefaults: { ...settings.missionDefaults, adminRoster: ['Synthetic Admin'] } }
    const calls: Record<string, unknown>[] = []
    Object.assign(window, { __calls: calls })
    Object.defineProperty(window, 'sartrackerElectron', { value: {
      archiveReview: { supported: false },
      loadAppSettings: async () => saved,
      saveAppSettings: async (input: typeof saved) => { calls.push({ action: 'full' }); saved = { ...saved, missionDefaults: input.missionDefaults }; return saved },
      saveOrdinarySettings: async (input: { weather: typeof saved.weather }) => {
        calls.push({ action: 'ordinary', keys: Object.keys(input) })
        saved = { ...saved, weather: input.weather }
        return saved
      },
      loadRuntimeBootstrapSettings: async () => ({ autosaveEnabled: false, autosaveIntervalMs: 60_000, trackingPollIntervalMs: 30_000, trackingConfig: null }),
      loadSettingsAccess: async () => status,
      settingsAccess: async (input: { action: string, passphrase?: string, recoveryCode?: string }) => {
        calls.push({ action: input.action })
        const unlocked = { state: 'unlocked', expiresInMs: 600_000 }
        if (input.action.startsWith('begin')) return { ...status, code: 'confirm', ticket: 't', recoveryCode: 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789' }
        if (input.action === 'unlock') {
          if (input.passphrase !== passphrase) return { ...status, code: 'wrong' }
          status = unlocked
        }
        if (input.action === 'confirm') status = unlocked
        if (input.action === 'lock' && status.state === 'unlocked') status = { state: 'locked' }
        return { ...status, code: 'done' }
      },
    } })
  }, { settings: DEFAULT_APP_SETTINGS, initial: state, passphrase })
  await page.getByTestId('open-settings-workspace').click()
  await expect(page.getByTestId('settings-access')).toBeVisible()
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: Calls }).__calls.map(({ action }) => action))

test('sets up protection only after the recovery code is typed back [DON-219]', async ({ page }, info) => {
  await open(page, 'unconfigured')
  const panel = page.getByTestId('settings-access')
  await expect(panel).toContainText('not set up')
  await expect(page.getByTestId('settings-auto-connect')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('not-set-up.png') })
  await page.getByTestId('settings-access-setup').click()
  await page.getByTestId('settings-access-new').fill(passphrase)
  await page.getByTestId('settings-access-repeat').fill(passphrase)
  await page.screenshot({ path: info.outputPath('setup.png') })
  await page.getByTestId('settings-access-submit').click()
  await expect(panel).toContainText('Nothing has changed yet')
  await expect(page.getByTestId('settings-access-code')).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId('settings-access-submit')).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('code.png') })
  await page.getByTestId('settings-access-code-again').fill('ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789')
  await page.getByTestId('settings-access-submit').click()
  await expect(panel).toContainText('unlocked')
  await expect(page.getByTestId('settings-access-code')).toHaveCount(0)
})

test('locked Settings still saves weather links, and sends nothing else [DON-219]', async ({ page }, info) => {
  await open(page, 'locked')
  await expect(page.getByTestId('settings-auto-connect')).toBeDisabled()
  await expect(page.getByTestId('settings-provider-url')).toBeDisabled()
  await page.screenshot({ path: info.outputPath('locked.png') })
  await page.getByTestId('settings-section-mission-defaults').click()
  await expect(page.getByTestId('settings-admin-roster')).toBeDisabled()
  await page.getByTestId('settings-section-mapping').click()
  await expect(page.getByTestId('choose-official-map-package')).toBeDisabled()
  await expect(page.getByTestId('settings-coordinate-display-tm65')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('locked-mapping.png') })
  await page.getByTestId('settings-section-weather-links').click()
  await page.getByTestId('weather-link-add').click()
  await page.getByTestId('weather-link-name-0').fill('Forecast')
  await page.getByTestId('weather-link-url-0').fill('https://weather.invalid')
  await page.getByTestId('settings-save').click()
  await expect(page.getByTestId('settings-workspace')).toHaveCount(0)
  const made = await page.evaluate(() => (window as unknown as { __calls: unknown[] }).__calls)
  expect(made).toContainEqual({ action: 'ordinary', keys: ['weather'] })
  expect(await calls(page)).not.toContain('full')
})

test('unlocks with the keyboard, saves a protected change and locks on close [DON-219]', async ({ page }) => {
  await open(page, 'locked')
  await page.getByTestId('settings-section-mission-defaults').click()
  const field = page.getByTestId('settings-access-passphrase')
  await field.fill('wrong words here')
  await field.press('Enter')
  await expect(page.getByTestId('settings-access-message')).toContainText('not correct')
  await expect(field).toHaveValue('')
  await field.fill(passphrase)
  await field.press('Enter')
  await expect(page.getByTestId('settings-admin-roster')).toBeEnabled()
  await page.getByTestId('settings-admin-roster').fill('Synthetic Lead')
  await page.getByTestId('settings-save').click()
  await expect(page.getByTestId('settings-workspace')).toHaveCount(0)
  await expect.poll(() => calls(page)).toEqual(['unlock', 'unlock', 'full', 'lock'])
  await page.getByTestId('open-settings-workspace').click()
  await expect(page.getByTestId('settings-access')).toContainText('are locked')
})

test('damaged protection stays locked while a search can still be started [DON-221]', async ({ page }, info) => {
  await open(page, 'damaged')
  const panel = page.getByTestId('settings-access')
  await expect(panel).toContainText('Contact SAR Tracker support')
  await expect(panel.locator('button, input')).toHaveCount(0)
  await expect(page.getByTestId('settings-auto-connect')).toBeDisabled()
  await page.screenshot({ path: info.outputPath('damaged.png') })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-workspace')).toHaveCount(0)
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Synthetic search')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('ws-mission-phase')).toContainText('Running')
})
