import { expect, test } from '@playwright/test'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

test.describe('M23 helicopter layer parity', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Helicopter Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('shows failed roster reads on the map, recovers, and requires deliberate replacement', async ({ page }, info) => {
    await page.setViewportSize({ width: 1180, height: 760 })
    const originalId = await page.evaluate(async () => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const { useHelicopterStore } = await import('/src/features/helicopters/helicopter-store.ts')
      const { activeMissionId, controller } = useHelicopterStore.getState()
      const store = getBrowserHarnessStore()
      const aircraft = await store.upsertHelicopter({
        mission_id: activeMissionId, slot_key: 'slot_1', call_sign: 'Training 1', lat: 52.1, lon: -9.1,
      })
      const list = store.listHelicopters
      store.listHelicopters = async () => { throw new Error('Read interrupted') }
      try { await controller.refreshMission(activeMissionId) } finally { store.listHelicopters = list }
      return aircraft.id
    })
    const warning = page.getByTestId('aircraft-missing-pinned')
    await expect(warning).toBeVisible()
    await warning.dblclick()
    await expect(warning).toBeVisible()
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('helicopter-panel')).not.toContainText(/ACTIVE|free|EMPTY/)
    await page.getByTestId('helicopter-retry').scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('read-failure.png') })
    await page.getByTestId('helicopter-retry').click()
    await expect(warning).toHaveCount(0)
    await page.getByTestId('helicopter-toggle-slot_1').click()
    await page.getByTestId('helicopter-heading-slot_1').fill('999')
    const save = page.getByTestId('helicopter-save-slot_1')
    await expect(save).toBeDisabled()
    await page.getByTestId('helicopter-heading-slot_1').fill('360')
    await page.getByTestId('helicopter-call-sign-slot_1').fill('Training 01')
    await expect(save).toHaveText('Correct same aircraft')
    await save.click()
    await expect(save).toHaveText('Update aircraft')
    const saved = () => page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.readState().helicopters?.[0])
    expect(await saved()).toMatchObject({ id: originalId, heading: 360, call_sign: 'Training 01' })
    await page.getByTestId('helicopter-clear-slot_1').click()
    const confirm = page.getByTestId('helicopter-confirm-clear-slot_1')
    await confirm.scrollIntoViewIfNeeded()
    await page.screenshot({ path: info.outputPath('confirm.png') })
    await page.getByTestId('helicopter-panel').getByText('Cancel').click()
    expect((await saved())?.id).toBe(originalId)
    await page.getByTestId('helicopter-clear-slot_1').click()
    await confirm.click()
    await expect(page.getByTestId('helicopter-empty-state')).toBeVisible()
    await page.getByTestId('helicopter-add-slot').click()
    await page.getByTestId('helicopter-call-sign-slot_1').fill('Training 2')
    await page.getByTestId('helicopter-lat-slot_1').fill('52')
    await page.getByTestId('helicopter-lon-slot_1').fill('-9')
    await save.click()
    await expect(save).toHaveText('Update aircraft')
    expect(await saved()).toMatchObject({ call_sign: 'Training 2', heading: null })
    expect((await saved())?.id).not.toBe(originalId)
  })

  for (const action of ['save', 'clear']) {
    test(`${action} affects only the selected helicopter`, async ({ page }) => {
      await openWorkspacePanel(page, 'tools')
      await page.getByTestId('helicopter-add-slot').click()
      for (const slot of [1, 2]) {
        await page.getByTestId(`helicopter-toggle-slot_${slot}`).click()
      }
      await page.getByTestId('helicopter-call-sign-slot_1').fill('Rescue 118')
      await page.getByTestId('helicopter-lat-slot_1').fill('52.0599')
      await page.getByTestId('helicopter-lon-slot_1').fill('-9.5045')
      if (action === 'clear') {
        await page.getByTestId('helicopter-save-slot_1').click()
        await expect(page.getByTestId('helicopter-clear-slot_1')).toBeEnabled()
        await page.getByTestId('helicopter-call-sign-slot_1').fill('Pending edit')
      }

      const callSign = page.getByTestId('helicopter-call-sign-slot_2')
      const latitude = page.getByTestId('helicopter-lat-slot_2')
      const longitude = page.getByTestId('helicopter-lon-slot_2')
      const slot = page.getByTestId('helicopter-slot-slot_2')
      const latBox = await latitude.boundingBox()
      const lonBox = await longitude.boundingBox()
      const slotBox = await slot.boundingBox()
      if (!latBox || !lonBox || !slotBox) throw new Error('Missing helicopter coordinate controls')
      expect(latBox.x + latBox.width).toBeLessThanOrEqual(lonBox.x)
      expect(lonBox.x + lonBox.width).toBeLessThanOrEqual(slotBox.x + slotBox.width)
      await callSign.fill('Rescue 115')
      await latitude.fill('53.10')
      await page.getByTestId(`helicopter-${action}-slot_1`).click()
      if (action === 'clear') await page.getByTestId('helicopter-confirm-clear-slot_1').click()
      await expect(page.getByTestId('helicopter-panel')).toContainText(action === 'save' ? '1 ACTIVE' : '0 ACTIVE')
      await expect(page.getByTestId('helicopter-call-sign-slot_1')).toHaveValue(action === 'save' ? 'Rescue 118' : '')
      await expect(callSign).toHaveValue('Rescue 115')
      await expect(latitude).toHaveValue('53.10')
      await longitude.fill('-9.61')
      await expect(page.getByTestId('helicopter-save-slot_2')).toBeEnabled()
      await page.getByTestId('helicopter-save-slot_2').click()
      await expect.poll(() => page.evaluate(() =>
        window.__SARTRACKER_BROWSER_HARNESS__?.readState().helicopters?.find((h) => h.slot_key === 'slot_2'),
      )).toMatchObject({ call_sign: 'Rescue 115', lat: 53.1, lon: -9.61 })
    })
  }

  test('persists helicopter slots, renders the overlay, and supports visibility toggles', async ({
    page,
  }) => {
    await expect(page.getByTestId('helicopter-panel')).toHaveCount(0)
    await openWorkspacePanel(page, 'tools')

    // Helicopters are opt-in (DON-75): empty reserve slots stay hidden until the
    // operator deliberately reveals them.
    await expect(page.getByTestId('helicopter-empty-state')).toBeVisible()
    await expect(page.getByTestId('helicopter-slot-slot_1')).toHaveCount(0)
    await page.getByTestId('helicopter-add-slot').click()
    await expect(page.getByTestId('helicopter-slot-slot_1')).toBeVisible()

    await page.getByTestId('helicopter-toggle-slot_1').click()
    await page.getByTestId('helicopter-call-sign-slot_1').fill('Rescue 118')
    await page.getByTestId('helicopter-hex-id-slot_1').fill('4CA118')
    await page.getByTestId('helicopter-lat-slot_1').fill('52.0599')
    await page.getByTestId('helicopter-lon-slot_1').fill('-9.5045')
    await page.getByTestId('helicopter-altitude-slot_1').fill('1200')
    await page.getByTestId('helicopter-speed-slot_1').fill('95')
    await page.getByTestId('helicopter-heading-slot_1').fill('180')
    await page.getByTestId('helicopter-last-update-slot_1').fill('2026-04-11T12:00:00.000Z')
    await page.getByTestId('helicopter-save-slot_1').click()

    await expect.poll(async () => {
      return page.evaluate(() => {
        const harness = window.__SARTRACKER_BROWSER_HARNESS__
        return harness?.readState().helicopters?.length ?? 0
      })
    }).toBe(1)

    const helicopterId = await page.evaluate(() => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      return harness?.readState().helicopters?.[0]?.id ?? null
    })
    expect(helicopterId).not.toBeNull()

    await expect(page.getByTestId('helicopter-panel')).toContainText('1 ACTIVE')

    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-expand-group-helicopters').click()
    await page.getByTestId('layer-expand-layer-helicopters-slot-1').click()
    await expect(page.getByTestId('layer-tree')).toContainText('Rescue 118')

    await expect.poll(async () => {
      return page.evaluate(() => {
        const map = (window as Window & {
          __SARTRACKER_MAP__?: {
            getStyle: () => {
              sources?: Record<string, { data?: { features?: unknown[] } }>
            }
          }
        }).__SARTRACKER_MAP__
        const source = map?.getStyle().sources?.['mission-helicopters']
        const features = source?.data?.features
        return Array.isArray(features) ? features.length : 0
      })
    }).toBe(1)

    await page.getByTestId(`layer-visibility-feature-helicopter-${helicopterId}`).click()
    await expect(page.getByTestId(`layer-visibility-feature-helicopter-${helicopterId}`)).not.toBeChecked()

    await expect.poll(async () => {
      return page.evaluate(() => {
        const map = (window as Window & {
          __SARTRACKER_MAP__?: {
            getFilter: (layerId: string) => unknown
          }
        }).__SARTRACKER_MAP__
        return JSON.stringify(map?.getFilter('mission-helicopters-symbol') ?? null)
      })
    }).toContain(String(helicopterId))
  })
})
