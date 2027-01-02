import { expect, test, type Page } from '@playwright/test'

import { BROWSER_ADMIN_PASSPHRASE } from '../../src/features/browser-validation/browser-admin-access'
import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { approveAs, approveAsBoth, setUpTwoAdmins } from './helpers/admin-approval'
import { openMissionSections } from './helpers/mission-sections'
import { openMissionPanel, openMissionReview, openParticipantPickers } from './helpers/workspace-panels'

const saved = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('sartracker:browser-harness')!) as {
  outings: { label: string, ended_at: string | null }[], missionEvents: { event_type: string, details_json: string }[]
})

/** Opens the app with nothing but this computer reachable, and starts a search with one day. */
async function runningSearch(page: Page) {
  await page.route((url) => url.hostname !== '127.0.0.1' && url.hostname !== 'localhost', (route) => route.abort())
  await page.setViewportSize({ width: 1180, height: 760 })
  await page.goto('/?missionHarness=1&missionModel=1')
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Synthetic closed search')
  await page.getByTestId('mission-start-btn').click()
  await openMissionSections(page, ['outings'])
  if ((await saved(page)).outings.length === 0) await page.getByTestId('outing-start-btn').click()
}

async function closedSearch(page: Page) {
  await runningSearch(page)
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
  await openMissionSections(page, ['outings'])
}

async function rename(page: Page, label: string) {
  await page.locator('[data-testid^="outing-row-"]').first().getByRole('button', { name: 'Edit' }).click()
  await page.getByTestId('outing-edit-label').fill(label)
  await page.getByTestId('outing-edit-save').click()
}

test('renames a day of a closed search only after two different admins approve [DON-220]', async ({ page }, info) => {
  await closedSearch(page)
  await setUpTwoAdmins(page)
  const before = (await saved(page)).outings[0]!.label
  await rename(page, 'Day one, corrected')

  const dialog = page.getByTestId('admin-approval')
  await expect(dialog).toBeVisible()
  // Nothing underneath can be used while it is open.
  await expect(page.getByTestId('outing-edit-save').click({ timeout: 500 })).rejects.toThrow(/intercepts pointer events|Timeout/u)
  await page.getByTestId('admin-approval-submit').click()
  await expect(page.getByTestId('admin-approval-message')).toHaveText('Choose your name.')
  await approveAs(page, 'Ops Lead')
  await expect(page.getByTestId('admin-approval-message')).toHaveText('Enter a reason.')
  await page.getByTestId('admin-approval-reason').fill('The day was named wrongly.')
  await approveAs(page, 'Ops Lead', 'not the right words')
  await expect(page.getByTestId('admin-approval-message')).toContainText('not correct')
  await expect(page.getByTestId('admin-approval-passphrase')).toHaveValue('')
  await expect(page.getByTestId('admin-approval-submit')).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('first-admin.png') })
  await approveAs(page, 'Ops Lead')
  await expect(page.getByTestId('admin-approval-progress')).toContainText('Ops Lead approved. A different admin must approve now.')
  await expect(page.getByTestId('admin-approval-admin').locator('option')).toHaveText(['Choose your name', 'Duty Admin'])
  await expect(page.getByTestId('admin-approval-change')).toContainText('Reason: The day was named wrongly.')
  await expect(page.getByTestId('admin-approval-cancel')).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('second-admin.png') })
  expect((await saved(page)).outings[0]!.label).toBe(before)
  await approveAs(page, 'Duty Admin')

  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-testid^="outing-row-"]').first()).toContainText('Day one, corrected')
  const { outings, missionEvents } = await saved(page)
  expect(outings[0]!.label).toBe('Day one, corrected')
  const approvals = missionEvents.filter(({ event_type }) => event_type === 'closed_edit_approved')
  expect(approvals).toHaveLength(1)
  expect(JSON.parse(approvals[0]!.details_json)).toMatchObject({
    reason: 'The day was named wrongly.', approvals: [{ admin_name: 'Ops Lead' }, { admin_name: 'Duty Admin' }],
  })
  expect(JSON.stringify(await saved(page))).not.toContain(BROWSER_ADMIN_PASSPHRASE)

  // One approval is for one change.
  await rename(page, 'Another name')
  await expect(dialog).toBeVisible()
})

for (const how of ['Do not change it', 'Escape'] as const) {
  test(`keeps what was typed and changes nothing when the approval is ended with ${how} [DON-220]`, async ({ page }) => {
    await closedSearch(page)
    await setUpTwoAdmins(page)
    const before = await saved(page)
    await rename(page, 'Not approved')
    await expect(page.getByTestId('admin-approval')).toBeVisible()
    if (how === 'Escape') await page.keyboard.press('Escape')
    else await page.getByTestId('admin-approval-cancel').dblclick()
    await expect(page.getByTestId('admin-approval')).toHaveCount(0)
    await expect(page.getByTestId('outing-edit-panel')).toContainText('Not changed. Two admins did not approve it.')
    await expect(page.getByTestId('outing-edit-label')).toHaveValue('Not approved')
    expect(await saved(page)).toEqual(before)
    // And it can be tried again.
    await page.getByTestId('outing-edit-save').click()
    await approveAsBoth(page, 'Second try.')
    await expect(page.locator('[data-testid^="outing-row-"]').first()).toContainText('Not approved')
  })
}

test('saves the time End now was pressed, however long the approval takes [DON-220]', async ({ page }, info) => {
  await closedSearch(page)
  await setUpTwoAdmins(page)
  const ended = async () => (await saved(page)).outings[0]!.ended_at
  expect(await ended()).toBeNull()
  const before = Date.now()
  await page.getByTestId('outing-end-btn').click()
  // The desktop store's own tests check that this time is listed for the admins.
  await expect(page.getByTestId('admin-approval')).toBeVisible()
  const shown = Date.now()
  await page.screenshot({ path: info.outputPath('end-now.png') })
  await page.waitForTimeout(1_500)
  await approveAsBoth(page, 'The day was left open.')
  await expect.poll(ended).not.toBeNull()
  const time = Date.parse((await ended())!)
  expect(time).toBeGreaterThanOrEqual(before)
  expect(time).toBeLessThanOrEqual(shown)
})

test('says where to set admins up, and sets up two then a third by approval [DON-220]', async ({ page }, info) => {
  await closedSearch(page)
  // Settings protection is unlocked; the admin stand-in is the harness's own.
  await page.evaluate((settings) => {
    Object.defineProperty(window, 'sartrackerElectron', { value: {
      archiveReview: { supported: false },
      loadAppSettings: async () => settings,
      loadRuntimeBootstrapSettings: async () => ({ autosaveEnabled: false, autosaveIntervalMs: 60_000, trackingPollIntervalMs: 30_000, trackingConfig: null }),
      loadSettingsAccess: async () => ({ state: 'unlocked', expiresInMs: 600_000 }),
      settingsAccess: async () => ({ state: 'unlocked', expiresInMs: 600_000, code: 'done' }),
    } })
  }, DEFAULT_APP_SETTINGS)
  await rename(page, 'Too early')
  await expect(page.getByTestId('outing-edit-panel')).toContainText('Open Settings, Mission defaults, Admin sign-off')

  await page.getByTestId('open-settings-workspace').click()
  const panel = page.getByTestId('admin-sign-off')
  await page.getByTestId('settings-section-mission-defaults').click()
  await expect(page.getByTestId('admin-sign-off-setup-note')).toContainText('The app cannot check that they are two different people')
  await panel.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('no-admins.png') })

  const enrol = async (name: string) => {
    await expect(panel).toContainText(`${name}: choose your own passphrase`)
    await page.getByTestId('admin-sign-off-new').fill('short')
    await page.getByTestId('admin-sign-off-repeat').fill('short')
    await page.getByTestId('admin-sign-off-submit').click()
    await expect(page.getByTestId('admin-sign-off-message')).toContainText('at least 12 characters')
    await page.getByTestId('admin-sign-off-new').fill(BROWSER_ADMIN_PASSPHRASE)
    await page.getByTestId('admin-sign-off-repeat').fill(BROWSER_ADMIN_PASSPHRASE)
    await page.getByTestId('admin-sign-off-submit').click()
    const code = await page.getByTestId('admin-sign-off-code').innerText()
    await page.getByTestId('admin-sign-off-code-again').fill('wrong')
    await page.getByTestId('admin-sign-off-submit').click()
    await expect(page.getByTestId('admin-sign-off-message')).toContainText('does not match')
    await page.getByTestId('admin-sign-off-code-again').fill(code)
    await page.getByTestId('admin-sign-off-submit').click()
    await expect(page.getByTestId('admin-sign-off-list')).toContainText(name)
  }
  const add = async (name: string) => {
    await page.getByTestId('admin-sign-off-add').click()
    await page.getByTestId('admin-sign-off-name').fill(name)
    await page.getByTestId('admin-sign-off-submit').click()
  }
  await add('Ops Lead')
  await enrol('Ops Lead')
  await expect(page.getByTestId('admin-sign-off-setup-note')).toContainText('A second is needed')
  await add('Duty Admin')
  await enrol('Duty Admin')
  await expect(page.getByTestId('admin-sign-off-setup-note')).toHaveCount(0)

  // A third needs both, even though settings are unlocked.
  await add('Third Admin')
  await expect(page.getByTestId('admin-approval-change')).toContainText('Admin: Third Admin')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('admin-approval')).toHaveCount(0)
  await expect(panel).toBeVisible()
  await expect(page.getByTestId('admin-sign-off-name')).toHaveValue('Third Admin')
  await page.getByTestId('admin-sign-off-submit').click()
  await approveAsBoth(page)
  // Cancelling after both approved ends that approval: the same name needs both again.
  await expect(panel).toContainText('Third Admin: choose your own passphrase')
  await page.getByTestId('admin-sign-off-cancel').click()
  await add('Third Admin')
  await approveAsBoth(page)
  await enrol('Third Admin')
  await panel.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('three-admins.png') })

  // The edit refused at the start is still there and now works.
  await page.getByTestId('workspace-close-btn').click()
  await expect(page.getByTestId('outing-edit-label')).toHaveValue('Too early')
  await page.getByTestId('outing-edit-save').click()
  await approveAsBoth(page, 'Wrong name.')
  await expect(page.locator('[data-testid^="outing-row-"]').first()).toContainText('Too early')
})

test('asks for no approval while a search is running [DON-220]', async ({ page }) => {
  await runningSearch(page)
  await rename(page, 'Running day')
  await expect(page.locator('[data-testid^="outing-row-"]').first()).toContainText('Running day')
  await expect(page.getByTestId('admin-approval')).toHaveCount(0)
})

test('finishes without history that is gone for good only after one admin signs, and keeps the warning [DON-220]', async ({ page }, info) => {
  await page.route((url) => url.hostname !== '127.0.0.1' && url.hostname !== 'localhost', (route) => route.abort())
  await page.setViewportSize({ width: 1180, height: 760 })
  await page.goto('/?missionHarness=1&missionModel=1')
  await page.waitForFunction(() => window.__SARTRACKER_BROWSER_HARNESS__ !== undefined)
  await page.evaluate(async () => {
    const harness = window.__SARTRACKER_BROWSER_HARNESS__!
    harness.setLostHistoryBlocker('The server must refuse at least 3 times over 15 minutes, in case this is a passing fault. So far: 1.')
    await harness.setParticipantDiscovery({ groups: [], devices: [{
      device_id: '1', name: 'Alpha Team', status: 'online', last_seen: new Date().toISOString(), unique_id: 'alpha-1', category: null, group_id: null,
    }] })
  })
  await setUpTwoAdmins(page)
  await openParticipantPickers(page)
  await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
  await page.getByTestId('mission-name-input').fill('Synthetic lost history')
  await page.getByTestId('mission-offset-input').fill('2')
  await page.getByTestId('mission-start-btn').click()
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  const finish = page.getByTestId('mission-finish-dialog')
  await expect(finish.getByTestId('mission-history-gone')).toHaveCount(0)
  await finish.getByRole('button', { name: 'Confirm Finish' }).click()
  await finish.getByTestId('mission-history-gone').click()

  const lost = page.getByTestId('mission-lost-history-dialog')
  await expect(page.getByTestId('mission-lost-history-blocked')).toContainText('3 times over 15 minutes')
  await expect(page.getByTestId('mission-lost-history-sign')).toHaveCount(0)
  await expect(page.getByTestId('mission-lost-history-cancel')).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('not-allowed-yet.png') })

  await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.setLostHistoryBlocker(null))
  await page.getByTestId('mission-lost-history-check').click()
  await expect(page.getByTestId('mission-lost-history-gaps')).toContainText('(1):')
  await expect(page.getByTestId('mission-lost-history-sign')).toBeDisabled()
  await page.getByTestId('mission-lost-history-confirmation').fill('Rang the server host. Deleted, no copy.')
  await page.getByTestId('mission-lost-history-reason').fill('The tracker was deleted.')
  await page.getByTestId('mission-lost-history-sign').scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('ready-to-sign.png') })
  await page.getByTestId('mission-lost-history-sign').click()

  // Stopping at the signature leaves the search running and the words in place.
  const dialog = page.getByTestId('admin-approval')
  await expect(dialog).toContainText('One admin must sign this off')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('mission-lost-history-message')).toContainText('No admin signed it off')
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await page.getByTestId('mission-lost-history-sign').click()
  await expect(dialog).toContainText('One admin must sign this off')
  await expect(dialog).toContainText('Rang the server host.')
  await page.screenshot({ path: info.outputPath('one-admin.png') })
  await approveAs(page, 'Duty Admin')
  await expect(dialog).toHaveCount(0)
  await expect(lost).toHaveCount(0)
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')

  const warning = page.getByTestId('mission-governance-card').getByTestId('lost-history-warning')
  await expect(warning).toContainText('Tracker history is missing from this search for 1 tracker')
  await expect(warning.getByRole('button')).toHaveCount(0)
  await warning.getByText('What is missing, and who signed it off').click()
  await expect(warning).toContainText('Signed off by Duty Admin')
  await expect(warning).toContainText('SAR Tracker did not prove the loss')
  await page.screenshot({ path: info.outputPath('governance-warning.png') })

  await openMissionReview(page)
  // Above the tabs, so that it is there whichever one is open.
  const review = page.locator(':has(> [data-testid="mission-review-workspace"])').getByTestId('lost-history-warning')
  await expect(review).toBeVisible()
  await page.getByRole('button', { name: 'Replay', exact: true }).click()
  await expect(review).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: info.outputPath('replay-warning.png') })
})
