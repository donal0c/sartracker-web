import { expect, test } from '@playwright/test'
import { expectCoordinateBarNamesNobody, expectMapTargetAt } from './helpers/map-target'
import { openMissionPanel } from './helpers/workspace-panels'

test.describe('M18 coordinate converter', () => {
  test.beforeEach(async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
  })

  test('converts DD input, copies results, and activates a go-to target', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()
    await expect(page.getByTestId('coordinate-converter-dialog')).toBeVisible()

    await page.getByTestId('coordinate-mode-dd').click()
    await page.getByTestId('coordinate-input-latitude').fill('52.179337')
    await page.getByTestId('coordinate-input-longitude').fill('-9.464944')
    await page.getByTestId('coordinate-convert-btn').click()

    await expect(page.getByTestId('coordinate-result-ig')).toContainText('Q 99842 04015')
    await expect(page.getByTestId('coordinate-result-dms')).toContainText('52°10')

    await page.getByTestId('coordinate-result-ig-copy').click()
    await expect(page.getByTestId('coordinate-result-ig-copy')).toContainText('Copied')

    await page.getByTestId('coordinate-go-to-btn').click()
    await expect(page.getByTestId('coordinate-converter-dialog')).toBeVisible()
    await expectMapTargetAt(page, [-9.464944, 52.179337])
    await expectCoordinateBarNamesNobody(page, 'Coordinate Target')
  })

  test('converts IG and DMS flows with the same modal and gates W3W', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()

    await page.getByTestId('coordinate-mode-ig').click()
    await page.getByTestId('coordinate-input-irish-grid-ref').fill('Q 99842 04015')
    await page.getByTestId('coordinate-convert-btn').click()
    await expect(page.getByTestId('coordinate-result-dd')).toContainText('52.179336')

    await page.getByTestId('coordinate-input-irish-grid-ref').fill('V 80 84')
    await page.getByTestId('coordinate-convert-btn').click()
    await expect(page.getByTestId('coordinate-result-ig')).toContainText('V 80500 84500')

    await page.getByTestId('coordinate-mode-dms').click()
    await page.getByTestId('coordinate-input-dms-latitude').fill('52°10\'45.613"N')
    await page.getByTestId('coordinate-input-dms-longitude').fill('9°27\'53.798"W')
    await page.getByTestId('coordinate-convert-btn').click()
    await expect(page.getByTestId('coordinate-result-ig')).toContainText('Q 99842 04015')

    await page.getByTestId('coordinate-mode-w3w').click()
    await expect(page.getByText(/desktop app only/)).toBeVisible()
    await expect(page.getByTestId('coordinate-input-w3w')).toHaveCount(0)
    await expect(page.getByTestId('coordinate-convert-btn')).toHaveCount(0)
    await expect(page.getByTestId('coordinate-result-ig')).toHaveCount(0)
  })

  test('simulated desktop lookup clears stale results and previews only the confirmed point', async ({ page }, info) => {
    await page.evaluate(() => {
      Object.defineProperty(window, 'sartrackerElectron', { value: {
        async what3words({ words }: { words?: string }) {
          if (words === 'old.test.words') await new Promise(resolve => setTimeout(resolve, 300))
          if (words === 'bad.test.words') {
            await new Promise(resolve => setTimeout(resolve, 30))
            return { code: 'address' }
          }
          return { code: 'found', latitude: 52.179337, longitude: -9.464944 }
        },
      } })
    })
    const t = (id: string) => page.getByTestId(id)
    await t('open-coordinate-converter').click()
    await t('coordinate-mode-w3w').click()
    await t('coordinate-input-w3w').fill('old.test.words')
    await t('what3words-lookup').click()
    await t('coordinate-input-w3w').fill('bad.test.words')
    await t('what3words-lookup').click()
    await expect(t('what3words-status')).toContainText('Check the three words')
    await page.waitForTimeout(400)
    await expect(t('what3words-confirm')).toHaveCount(0)
    await expect(t('what3words-preview')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(t('coordinate-converter-dialog')).toBeHidden({ timeout: 1000 })
    await t('open-coordinate-converter').click()
    await t('coordinate-mode-w3w').click()
    await t('coordinate-input-w3w').fill('new.test.words')
    await t('what3words-lookup').click()
    await expect(t('what3words-confirm')).toBeVisible()
    await expect(t('what3words-preview')).toHaveCount(0)
    await expect(t('coordinate-create-marker-btn')).toHaveCount(0)
    await expect(t('coordinate-converter-dialog')).not.toContainText('52.179')
    await t('coordinate-converter-dialog').screenshot({ path: info.outputPath('lookup.png') })
    await t('what3words-confirm').click()
    await expect(t('coordinate-input-w3w')).toHaveCount(0)
    await expect(t('what3words-position')).not.toContainText('new.test.words')
    await expect(t('what3words-position')).toContainText('Q 99842 04015')
    await expect(t('what3words-position')).toContainText('52.179337, -9.464944')
    await t('what3words-preview').click()
    await expect(t('coordinate-converter-dialog')).toHaveCount(0)
    await expectMapTargetAt(page, [-9.464944, 52.179337])
    await expect(t('what3words-marker')).toHaveCount(0)
    await page.locator('.maplibregl-canvas').first().click({ position: { x: 200, y: 170 }, timeout: 2000 })
    await expect(t('what3words-position')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(t('what3words-position')).toBeHidden()
  })

  test('an independently checked point opens only an editable draft in the active mission', async ({ page }, info) => {
    const t = (id: string) => page.getByTestId(id)
    await openMissionPanel(page)
    await t('mission-name-input').fill('Position check')
    await t('mission-start-btn').click()
    await expect(t('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await page.evaluate(() => {
      Object.defineProperty(window, 'sartrackerElectron', { value: {
        async what3words() {
          return { code: 'found', latitude: 52.179337, longitude: -9.464944 }
        },
      } })
    })
    await t('open-coordinate-converter').click()
    await t('coordinate-mode-w3w').click()
    await t('coordinate-input-w3w').fill('new.test.words')
    await t('what3words-lookup').click()
    await t('what3words-confirm').click()
    await expect(t('what3words-marker')).toHaveCount(0)
    await t('what3words-preview').click()
    await expectMapTargetAt(page, [-9.464944, 52.179337])
    await expect(t('what3words-marker')).toBeDisabled()
    await expect.poll(async () => page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__
      const centre = map?.getCenter()
      return centre && !map?.isMoving() && Math.abs(centre.lat - 52.179337) < 0.00001 &&
        Math.abs(centre.lng + 9.464944) < 0.00001
    })).toBe(true)
    await page.screenshot({ path: info.outputPath('preview.png') })
    const canvas = page.locator('.maplibregl-canvas').first()
    const point = { x: 340, y: 170 }
    await canvas.click({ position: point, button: 'right', timeout: 2000 })
    await expect(t('marker-dialog')).toBeHidden()
    await canvas.hover({ position: point })
    await page.mouse.down()
    await canvas.hover({ position: { x: 430, y: 180 } })
    await page.mouse.up()
    await expect.poll(() => page.evaluate(() => window.__SARTRACKER_MAP__?.getCenter().lng)).not.toBeCloseTo(-9.464944, 4)
    const zoom = await page.evaluate(() => window.__SARTRACKER_MAP__!.getZoom())
    await page.mouse.wheel(0, -180)
    await expect.poll(() => page.evaluate(() => window.__SARTRACKER_MAP__!.getZoom())).toBeGreaterThan(zoom)
    await expect(t('what3words-position')).toBeVisible()
    await t('what3words-preview').click()
    await expectMapTargetAt(page, [-9.464944, 52.179337])
    await t('what3words-verified').check()
    await t('what3words-marker').click()
    await expect(t('marker-dialog')).toBeVisible()
    await expect(t('marker-name-input')).toHaveValue('')
    await expect(t('marker-tm65-readout')).toContainText('Q 99842 04015')
    await expect(t('marker-dialog')).not.toContainText('new.test.words')
    const markers = () => page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('sartracker:browser-harness') ?? '{}').markers ?? [])
    expect(await markers()).toHaveLength(0)
    await t('marker-name-input').fill('Checked point')
    await t('marker-save-btn').click()
    await expect(t('marker-dialog')).toBeHidden()
    expect(await markers()).toMatchObject([{ name: 'Checked point', lat: 52.179337, lon: -9.464944 }])
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('new.test.words')
  })

  test('desktop settings keep the key masked and separate from normal settings', async ({ page }, info) => {
    await page.getByTestId('open-settings-workspace').click()
    await page.evaluate(() => {
      let temporary = false
      let saved = false
      const failures = ['limit', 'rateLimited', 'rejected', 'network']
      Object.defineProperty(window, 'sartrackerElectron', { value: {
        async what3words({ action }: { action: string }) {
          if (action === 'test') return { code: failures.shift() }
          if (action === 'save' && saved) return { code: 'storage' }
          if (action === 'save') saved = true
          if (action === 'session') temporary = true
          if (action === 'remove') return { code: 'removeFailed' }
          if (temporary) return { code: 'session' }
          return { code: action === 'save' ? 'saved' : 'idle' }
        },
      } })
    })
    await page.getByTestId('settings-section-mapping').click()
    const key = page.getByTestId('what3words-key')
    const save = page.getByRole('button', { name: 'Save or replace key' })
    const testKey = page.getByRole('button', { name: 'Test active key online' })
    await expect(key).toHaveAttribute('type', 'password')
    await expect(save).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Use until quit' })).toBeDisabled()
    await key.fill('   ')
    await expect(save).toBeDisabled()
    await key.fill('synthetic-only')
    await expect(testKey).toBeDisabled()
    await save.click()
    await expect(key).toHaveValue('')
    await expect(testKey).toBeEnabled()
    await expect(page.getByText('Key saved on this computer.', { exact: false })).toBeVisible()
    await key.locator('xpath=ancestor::section[1]').screenshot({ path: info.outputPath('settings.png') })
    for (const message of ['conversion access and remaining quota', 'Too many requests', 'Invalid key', 'Could not reach what3words']) {
      await testKey.click()
      await expect(page.getByText(message, { exact: false })).toBeVisible()
    }
    await key.fill('synthetic-replacement')
    await save.click()
    await expect(key).toHaveValue('')
    await expect(page.getByText(/Could not confirm saving/)).toContainText('libsecret-tools')
    await expect(page.getByText(/Could not confirm saving/)).toContainText('Use until quit')
    await key.locator('xpath=ancestor::section[1]').screenshot({ path: info.outputPath('save-failed.png') })
    await key.fill('synthetic-temporary')
    await page.getByRole('button', { name: 'Use until quit' }).click()
    await page.getByRole('button', { name: 'Remove key' }).click()
    await page.getByRole('button', { name: /Confirm removal/ }).click()
    await expect(page.getByText(/Could not confirm removal/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Clear temporary key' })).toBeVisible()
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('synthetic-only')
  })

  test('leaving Mapping cancels only its own pending key test', async ({ page }) => {
    await page.getByTestId('open-settings-workspace').click()
    await page.evaluate(() => {
      Object.defineProperty(window, 'sartrackerElectron', { value: {
        async what3words({ action, id }: { action: string, id: string }) {
          if (action === 'test') {
            document.body.dataset.pendingTest = id
            return new Promise(() => {})
          }
          if (action === 'cancel') document.body.dataset.cancelledTest = id
          return { code: 'idle' }
        },
      } })
    })
    await page.getByTestId('settings-section-mapping').click()
    await page.getByRole('button', { name: 'Test active key online' }).click()
    await page.getByTestId('settings-section-advanced').click()
    const id = await page.locator('body').getAttribute('data-pending-test')
    expect(id).toBeTruthy()
    await expect(page.locator('body')).toHaveAttribute('data-cancelled-test', id!)
  })

  test('converts pasted DD and DMS coordinate pairs from the first field', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()

    await page.getByTestId('coordinate-mode-dd').click()
    await page.getByTestId('coordinate-input-latitude').fill('52.004677 -9.748060')
    await page.getByTestId('coordinate-input-longitude').fill('')
    await page.getByTestId('coordinate-convert-btn').click()
    await expect(page.getByTestId('coordinate-result-dd')).toContainText('52.004677, -9.748060')
    await expect(page.getByTestId('coordinate-result-ig')).toContainText('V 80009 85011')

    await page.getByTestId('coordinate-mode-dms').click()
    await page.getByTestId('coordinate-input-dms-latitude').fill('52°10\'45.613"N 9°27\'53.798"W')
    await page.getByTestId('coordinate-input-dms-longitude').fill('')
    await page.getByTestId('coordinate-convert-btn').click()
    await expect(page.getByTestId('coordinate-result-dd')).toContainText('52.179337, -9.464944')
    await expect(page.getByTestId('coordinate-result-ig')).toContainText('Q 99842 04015')
  })

  test('shows a clear instruction for incomplete pasted DD pairs', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()
    await page.getByTestId('coordinate-mode-dd').click()
    await page.getByTestId('coordinate-input-latitude').fill('52.004677 west')
    await page.getByTestId('coordinate-input-longitude').fill('')
    await page.getByTestId('coordinate-convert-btn').click()

    await expect(page.getByText('DD input must include both latitude and longitude.')).toBeVisible()
    await expect(page.getByText('Latitude must be a finite number.')).toBeHidden()
  })

  test('shows a decimal-point instruction for decimal-comma DD input', async ({ page }) => {
    await page.getByTestId('open-coordinate-converter').click()
    await page.getByTestId('coordinate-mode-dd').click()
    await page.getByTestId('coordinate-input-latitude').fill('52,179337')
    await page.getByTestId('coordinate-input-longitude').fill('-9,464944')
    await page.getByTestId('coordinate-convert-btn').click()

    await expect(page.getByText('Use a decimal point for decimal-degree values.')).toBeVisible()
  })

  test('uses dialog semantics, traps focus, and returns focus on Escape', async ({ page }) => {
    const opener = page.getByTestId('open-coordinate-converter')
    await opener.click()

    const dialog = page.getByRole('dialog', { name: 'Convert IG, DD, DMS, and W3W' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()

    await page.keyboard.press('Shift+Tab')
    await expect(dialog.getByRole('button', { name: 'Reset' })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()
  })
})
