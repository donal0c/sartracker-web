import { expect, test } from '@playwright/test'
import { openMissionSections } from './helpers/mission-sections'
import { openMissionPanel, openParticipantPickers } from './helpers/workspace-panels'

test.describe('mission participants [DON-271]', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1&missionModel=1')
    await page.getByTestId('app-title').waitFor()
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }],
        devices: [
          {
            device_id: '1', name: 'Alpha Team', status: 'online',
            last_seen: new Date().toISOString(), unique_id: 'alpha-1', category: null, group_id: null,
          },
          {
            device_id: '2', name: 'Bravo Team', status: 'online',
            last_seen: new Date().toISOString(), unique_id: 'bravo-2', category: null, group_id: null,
          },
        ],
      })
    })
  })

  test('pre-ticks the team default group chosen in Settings, and lets the coordinator untick it [DON-296]', async ({ page }) => {
    await giveHillTeamARadio(page)
    await page.getByTestId('open-settings-workspace').click()
    const field = page.getByTestId('settings-default-participant-group')
    await field.selectOption({ label: 'Hill Team' })
    await field.screenshot({ path: 'test-results/don-296-settings-field.png' })
    await page.getByTestId('settings-save').click()
    await page.keyboard.press('Escape')

    await openParticipantPickers(page)
    const step = page.getByTestId('participant-selection-step')
    const hillTeam = page.getByTestId('participant-group-picker').getByRole('checkbox', { name: /Hill Team/u })
    await expect(hillTeam).toBeChecked()
    await expect(step).toContainText('team default')
    await expect(page.getByTestId('ws-default-group-summary')).toContainText('Hill Team')
    await step.screenshot({ path: 'test-results/don-296-start-step.png' })

    await hillTeam.uncheck()
    await expect(hillTeam).not.toBeChecked()
    // Re-ticking the default group folds the list back under its summary line.
    await hillTeam.click()
    await expect(page.getByTestId('ws-default-group-summary')).toContainText('Hill Team')

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Default Group Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-participants-section-summary')).toContainText('1 group')
    await openMissionSections(page, ['participants'])
    await expectShown(page.getByTestId('participant-active-list'), 'Hill Team')
  })

  test('offers every Traccar group in Settings, and says so when the account cannot list them all [DON-402]', async ({ page }) => {
    const device = (deviceId: string, name: string, groupId: string) => ({
      device_id: deviceId, name, status: 'online', last_seen: new Date().toISOString(),
      unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
    })
    await page.evaluate(async (devices) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [
          { group_id: '101', name: 'Hill Team', parent_group_id: null },
          { group_id: '102', name: 'Valley Team', parent_group_id: null },
        ],
        devices,
      })
    }, [device('1', 'Alpha Team', '101'), device('2', 'Bravo Team', '102')])

    await page.getByTestId('open-settings-workspace').click()
    const field = page.getByTestId('settings-default-participant-group')
    await expect(field.locator('option')).toHaveText(['None (nothing pre-ticked)', 'Hill Team', 'Valley Team'])
    await expect(page.getByTestId('settings-default-group-list-gap')).toHaveCount(0)
    await page.keyboard.press('Escape')

    // A device in a group the tracking account is not linked to: Traccar lists
    // the device but not its group, so the group list is known to be short.
    await page.evaluate(async (devices) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }],
        devices,
      })
    }, [device('1', 'Alpha Team', '101'), device('2', 'Bravo Team', '102')])

    await page.getByTestId('open-settings-workspace').click()
    await expect(field.locator('option')).toHaveText(['None (nothing pre-ticked)', 'Hill Team'])
    const settingsGap = page.getByTestId('settings-default-group-list-gap')
    await expect(settingsGap).toBeVisible()
    await expect(settingsGap).toContainText('1 device belongs to 1 Traccar group this tracking account cannot list (group ID 102)')
    await page.getByTestId('settings-workspace').screenshot({ path: 'tmp/don-402/settings-group-list-gap.png' })
    await page.keyboard.press('Escape')

    await openParticipantPickers(page)
    const startGap = page.getByTestId('participant-group-list-gap')
    await expect(startGap).toBeVisible()
    await expect(startGap).toContainText('added one by one as devices')
    await page.getByTestId('participant-selection-step').screenshot({ path: 'tmp/don-402/start-group-list-gap.png' })

    // The administrator grants the account the second group: reopening
    // Settings re-reads the server, lists it and clears the warning.
    await page.evaluate(async (devices) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantCatalogueServer({
        groups: [
          { group_id: '101', name: 'Hill Team', parent_group_id: null },
          { group_id: '102', name: 'Valley Team', parent_group_id: null },
        ],
        devices,
      } as never)
    }, [device('1', 'Alpha Team', '101'), device('2', 'Bravo Team', '102')])
    await page.getByTestId('open-settings-workspace').click()
    await expect(field.locator('option')).toHaveText(['None (nothing pre-ticked)', 'Hill Team', 'Valley Team'])
    await expect(settingsGap).toHaveCount(0)
  })

  test('drops a vanished default group at Start, names it, and starts with its people ticked one by one [DON-402]', async ({ page }) => {
    const device = (deviceId: string, name: string, groupId: string) => ({
      device_id: deviceId, name, status: 'online', last_seen: new Date().toISOString(),
      unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
    })
    const hill = { group_id: '101', name: 'Hill Team', parent_group_id: null }
    const valley = { group_id: '102', name: 'Valley Team', parent_group_id: null }
    await page.evaluate(async ({ groups, devices }) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({ groups, devices })
    }, { groups: [hill, valley], devices: [device('1', 'Alpha Team', '101'), device('2', 'Bravo Team', '102')] })
    await page.getByTestId('open-settings-workspace').click()
    await page.getByTestId('settings-default-participant-group').selectOption({ label: 'Valley Team' })
    await page.getByTestId('settings-save').click()
    await page.keyboard.press('Escape')

    await openParticipantPickers(page)
    await expect(page.getByTestId('participant-group-picker').getByRole('checkbox', { name: /Valley Team/u })).toBeChecked()

    // The server stops listing Valley Team while its radio is still visible.
    const vanished = { groups: [hill], devices: [device('1', 'Alpha Team', '101'), device('2', 'Bravo Team', '102')] }
    await page.evaluate(async (server) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantCatalogueServer(server as never)
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery(server as never)
    }, vanished)
    await expect(page.getByTestId('participant-default-group-missing'))
      .toContainText("Your team's default group 'Valley Team' (set in Settings) isn't on the tracking server any more, so nothing was pre-ticked.")
    await openParticipantPickers(page)
    const bravo = page.getByTestId('participant-device-picker').getByRole('checkbox', { name: /Bravo Team/u })
    await expect(bravo).toBeEnabled()
    await bravo.check()
    await expect(bravo).toBeChecked()
    await page.getByTestId('participant-selection-step').screenshot({ path: 'tmp/don-402/start-default-group-dropped.png' })

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Vanished Default Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('mission-participants-section-summary')).toContainText('1 device')
  })

  test('a ticked group is unticked and named when tracking disconnects, and Start still works with nobody [DON-402]', async ({ page }) => {
    await openParticipantPickers(page)
    const hillTeam = page.getByTestId('participant-group-picker').getByRole('checkbox', { name: /Hill Team/u })
    await hillTeam.check()
    await expect(hillTeam).toBeChecked()

    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.disconnectParticipantCatalogue()
    })

    await expect(page.getByTestId('participant-draft-notice')).toHaveText(
      "'Hill Team' was unticked because the tracking server can't be reached. Add people one at a time, or start with nobody and add them later.",
    )
    await expect(page.getByTestId('participant-group-picker').getByRole('checkbox')).toHaveCount(0)
    await page.getByTestId('participant-selection-step').screenshot({ path: 'tmp/don-402/start-disconnected-unticked.png' })

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Disconnected Start Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('mission-participants-section-summary')).toContainText('No participants selected')
  })

  test('keeps pre-start selections for a mission started after finishing an earlier one [DON-292]', async ({ page }) => {
    await page.route('**/participant-add-form.tsx*', route => route.abort(), { times: 1 })
    await giveHillTeamARadio(page)
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Earlier Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionSections(page, ['participants'])
    await page.getByTestId('lazy-screen-load-failure').getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByTestId('participant-add-btn')).toBeVisible()
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await openMissionSections(page, ['participants'])
    await expect(page.getByTestId('participant-selection-step')).toBeVisible()

    await openParticipantPickers(page)
    await page.getByTestId('participant-group-picker').getByText('Hill Team', { exact: true }).click()
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await expect(page.getByTestId('participant-selected-count')).not.toContainText('0 selected')
    await page.getByTestId('mission-name-input').fill('Second Mission')
    await page.getByTestId('mission-offset-input').fill('2')
    await page.getByTestId('mission-start-btn').click()
    // The list folds behind "Change who's taking part" while running (DON-368).
    await openMissionSections(page, ['participants'])

    await expectShown(page.getByTestId('participant-active-list'), 'Hill Team')
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
    await expect(page.getByTestId('participant-add-btn')).toBeVisible()
    const recorded = await page.evaluate(() => {
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      const mission = state?.missions.find((entry) => entry.name === 'Second Mission')
      return state?.missionParticipants.filter((entry) => entry.mission_id === mission?.id).map((entry) => entry.kind).sort()
    })
    expect(recorded).toEqual(['device', 'group'])
    // The browser fixture has no history downloader. Complete the synthetic
    // checkpoints so the second Finish exercises membership checks too.
    await page.evaluate(async () => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const { useParticipantStore } = await import('/src/features/participants/participant-store.ts')
      const store = getBrowserHarnessStore()
      const id = window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId
      if (!id) throw new Error('Second mission is missing.')
      for (const row of await store.listParticipantBackfillCheckpoints(id)) {
        await store.upsertParticipantBackfillCheckpoint({ ...row, reconciled_until: row.window_to, completed: true })
      }
      await useParticipantStore.getState().controller?.refreshBackfillCheckpoints(id)
    })
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await expect(page.getByTestId('participant-selection-step')).toBeVisible()
  })

  test('selects at mission start, excludes non-participant evidence, then supports backdated add and removal', async ({ page }) => {
    const selection = page.getByTestId('participant-selection-step')
    await expect(selection).toBeVisible()
    await expect(page.getByTestId('participant-selected-count')).toContainText('0 selected')
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await expect(page.getByTestId('participant-selected-count')).toContainText('1 selected')

    await page.getByTestId('mission-name-input').fill('Participant Flow')
    await page.getByTestId('mission-offset-input').fill('2')
    await page.getByTestId('mission-start-btn').click()
    // The list folds behind "Change who's taking part" while running (DON-368).
    await openMissionSections(page, ['participants'])
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
    await expectShown(page.getByTestId('participant-backfill-status'), 'still loading')

    await injectTwoDeviceSnapshot(page)
    const initiallyPersistedDeviceIds = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().devices.map((device) => device.device_id),
    )
    expect(initiallyPersistedDeviceIds).toEqual(['1'])
    await expect(page.getByTestId('ws-toggle-people')).toContainText('People 1')

    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-ref').selectOption('2')
    const earlierLocalTime = await page.evaluate(() => {
      const value = new Date(Date.now() - 60 * 60 * 1_000)
      const pad = (part: number) => String(part).padStart(2, '0')
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`
    })
    await page.getByTestId('participant-effective-from').fill(earlierLocalTime)
    await page.getByTestId('participant-add-btn').click()
    await expectShown(page.getByTestId('participant-active-list'), 'Bravo Team')
    await expectShown(page.getByTestId('participant-backfill-status').last(), 'still loading')

    await injectTwoDeviceSnapshot(page)
    await expect(page.getByTestId('ws-toggle-people')).toContainText('People 2')

    const bravoRow = page.getByTestId('participant-active-list').locator('div.sar-readout').filter({ hasText: 'Bravo Team' })
    await bravoRow.getByRole('button', { name: 'Remove' }).click()
    // One click only asks (DON-373): Bravo is still tracked until confirmed.
    const confirmation = bravoRow.getByTestId('participant-remove-confirmation')
    await expect(confirmation).toContainText('Stop tracking Bravo Team (1 person)? Their positions stop being recorded.')
    await confirmation.getByRole('button', { name: 'Keep' }).click()
    await expect(confirmation).toHaveCount(0)
    await expect(page.getByTestId('participant-active-list')).toContainText('Bravo Team')
    await bravoRow.getByRole('button', { name: 'Remove' }).click()
    await bravoRow.getByTestId('participant-remove-confirm-btn').click()
    await expect(page.getByTestId('participant-active-list')).not.toContainText('Bravo Team')

    // A removed person leaves People straight away; their saved fixes stay [DON-374].
    await injectSnapshotWithoutCurrentFixes(page)
    await expect(page.getByTestId('ws-toggle-people')).toContainText('People 1')
    const retainedEvidenceDeviceIds = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().positions.map((position) => position.device_id),
    )
    expect(retainedEvidenceDeviceIds).toContain('2')
  })

  test('contains a missing add form without losing the list or map [DON-420]', async ({ page }) => {
    await page.route('**/participant-add-form.tsx*', route => route.abort())
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Missing form check')
    await page.getByTestId('mission-start-btn').click()
    await openMissionSections(page, ['participants'])
    const failure = page.getByTestId('lazy-screen-load-failure')
    await expect(failure).toContainText('Add participant could not be loaded')
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
    await expect(page.getByTestId('app-title')).toBeVisible()
    await page.unroute('**/participant-add-form.tsx*')
    await failure.getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByTestId('participant-add-btn')).toBeVisible()
  })

  test('keeps a rejected change visible until checked by the coordinator [DON-420]', async ({ page }) => {
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Roster check')
    await page.getByTestId('mission-start-btn').click()
    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-ref').selectOption('1')
    await page.getByTestId('participant-history-start-now').check()
    await page.getByTestId('participant-add-btn').click()
    const warning = page.getByTestId('participant-change-notice')
    await expect(warning).toContainText(/add.*Alpha Team.*already active/i)
    await page.getByTestId('mission-participants-section-toggle').click()
    await expect(warning).toBeVisible()
    await openMissionSections(page, ['participants'])
    await expect(page.getByTestId('participant-add-ref')).toHaveValue('1')
    await expect(page.getByTestId('participant-history-start-now')).toBeChecked()
    await injectTwoDeviceSnapshot(page)
    await expect(warning).toBeVisible()
    await warning.screenshot({ path: 'test-results/don-420-change.png' })
    await page.getByTestId('participant-change-ack').click()
    await expect(warning).toHaveCount(0)
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
  })

  test('requires an explicit history start for a late add and backfills the lookback From mission start [DON-291]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Lookback Late Add')
    await page.getByTestId('mission-offset-input').fill('48')
    await expect(page.getByTestId('participant-lookback-notice')).toContainText(
      'Roll back only brings in earlier tracks for people ticked here before Start.',
    )
    await page.getByTestId('mission-start-btn').click()

    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-ref').selectOption('1')
    await expect(page.getByTestId('participant-add-btn')).toBeDisabled()
    await page.getByTestId('participant-history-start-mission').check()
    await page.getByTestId('participant-add-btn').click()
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
    await expectShown(page.getByTestId('participant-backfill-status'), 'still loading')

    await page.getByTestId('participant-add-ref').selectOption('2')
    await page.getByTestId('participant-history-start-now').check()
    await page.getByTestId('participant-add-btn').click()
    await expect(page.getByTestId('participant-backfill-status').last())
      .toContainText('no earlier ones asked for')

    const state = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.readState())
    const missionStart = state?.missions[0]?.start_time
    expect(Date.now() - Date.parse(missionStart ?? '')).toBeGreaterThan(47.9 * 3_600_000)
    const alpha = state?.missionParticipants.find((participant) => participant.traccar_device_id === '1')
    expect(alpha?.effective_from).toBe(missionStart)
    expect(state?.participantBackfillCheckpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ traccar_device_id: '1', window_from: missionStart }),
    ]))
    const bravo = state?.missionParticipants.find((participant) => participant.traccar_device_id === '2')
    expect(bravo?.effective_from).toBe(bravo?.added_at)
  })

  test('auto-follows a selected group from observation time and shows the coordinator a notice', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }],
        devices: [{
          device_id: '1', name: 'Alpha Team', status: 'online', last_seen: new Date().toISOString(),
          unique_id: 'alpha-1', category: null, group_id: '101',
        }],
      })
    })
    await openParticipantPickers(page)
    await page.getByTestId('participant-group-picker').getByText('Hill Team', { exact: true }).click()
    const groupCoveredDevice = page.getByTestId('participant-device-picker')
      .locator('label').filter({ hasText: 'Alpha Team' }).locator('input')
    await expect(groupCoveredDevice).toBeChecked()
    await expect(groupCoveredDevice).toBeDisabled()
    await page.getByTestId('mission-name-input').fill('Group Follow Mission')
    await page.getByTestId('mission-start-btn').click()
    // The list folds behind "Change who's taking part" while running (DON-368).
    await openMissionSections(page, ['participants'])
    await expectShown(page.getByTestId('participant-backfill-status'),
      'loading for 1 of 1 people',
    )

    // A leave needs a second complete roster to confirm it [DON-300], so the
    // changed roster is observed twice; the join is recorded at once.
    for (let observation = 0; observation < 2; observation += 1) {
      await page.evaluate(async () => {
        await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
          groups: [{ group_id: '101', name: 'Hill Team renamed server-side', parent_group_id: null }],
          devices: [{
            device_id: '2', name: 'Bravo Team', status: 'online', last_seen: new Date().toISOString(),
            unique_id: 'bravo-2', category: null, group_id: '101',
          }],
        })
      })
      await page.waitForTimeout(50)
    }

    await expect(page.getByTestId('participant-membership-notice')).toHaveCount(2)
    await expect(page.getByTestId('participant-membership-notice').last()).toContainText(
      'No earlier evidence was invented',
    )
    await expectShown(page.getByTestId('participant-active-list'), 'Hill Team')
    await expect(page.getByTestId('participant-active-list')).not.toContainText('renamed server-side')
    const state = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.readState())
    expect(state?.groupMembershipEvents.map((event) => [event.traccar_device_id, event.change])).toEqual(
      expect.arrayContaining([['1', 'left'], ['2', 'member']]),
    )
    expect(state?.participantBackfillCheckpoints.some(
      (checkpoint) => checkpoint.traccar_device_id === '2',
    )).toBe(false)
  })

  test('disconnecting with a group chosen in Add names the connection problem [DON-522]', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1180, height: 760 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Connection lost')
    await page.getByTestId('mission-start-btn').click()
    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-kind').selectOption('group')
    await page.getByTestId('participant-add-ref').selectOption('101')
    await page.getByTestId('participant-history-start-now').check()
    await expect(page.getByTestId('participant-add-btn')).toBeEnabled()
    await page.evaluate(async () => window.__SARTRACKER_BROWSER_HARNESS__?.disconnectParticipantCatalogue())
    await expect(page.getByTestId('participant-add-btn')).toBeDisabled()
    await expect(page.getByTestId('participant-add-error')).toContainText('tracking connection')
    await page.screenshot({ path: testInfo.outputPath('disconnect.png') })
    await page.getByTestId('participant-add-kind').selectOption('device')
    await expect(page.getByText('Last known list.', { exact: false })).toBeVisible()
    await page.getByTestId('participant-add-ref').selectOption('1')
    await page.screenshot({ path: testInfo.outputPath('last-known.png') })
    await page.getByTestId('participant-add-btn').click()
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
  })

  test('a server omission neither removes an enrolment nor submits a vanished choice [DON-522]', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Missing radio')
    await page.getByTestId('mission-start-btn').click()
    await openMissionSections(page, ['participants'])
    const add = page.getByTestId('participant-add-btn')
    const choice = page.getByTestId('participant-add-ref')
    await choice.selectOption('2')
    await page.getByTestId('participant-history-start-now').check()
    await expect(add).toBeEnabled()
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({ devices: [], positions: [], breadcrumbs: [] })
    })
    await expect(choice).toHaveValue('')
    await expect(add).toBeDisabled()
    await expect(page.getByTestId('participant-add-error')).toContainText('Choose again')
    await page.screenshot({ path: testInfo.outputPath('choice.png') })
    const people = page.getByTestId('ws-toggle-people')
    await expect(people).toContainText('People 1')
    await expect(page.getByTestId('ws-people-no-position')).toHaveText('1 no position')
    await expect(page.getByTestId('ws-tracking-headline')).toContainText('1 not listed')
    await people.click()
    const panel = page.getByTestId('ws-people-panel')
    await expect(panel).toContainText('Device 1')
    await expect(panel).toContainText('Not listed by server')
    await page.screenshot({ path: testInfo.outputPath('people.png') })
  })

  test('shows a late-selected participant stale current fix without backdating mission evidence', async ({ page }) => {
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Stale Current Position Mission')
    await page.getByTestId('mission-offset-input').fill('1')
    await page.getByTestId('mission-start-btn').click()

    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-ref').selectOption('2')
    await page.getByTestId('participant-history-start-now').check()
    await page.getByTestId('participant-add-btn').click()
    await expectShown(page.getByTestId('participant-active-list'), 'Bravo Team')

    await page.evaluate(async () => {
      const observedAt = new Date().toISOString()
      const staleFixAt = new Date(Date.now() - 13 * 60 * 1_000).toISOString()
      const devices = [
        {
          device_id: '1', name: 'Alpha Team', status: 'online' as const,
          last_seen: observedAt, unique_id: 'alpha-1', category: null, group_id: null,
        },
        {
          device_id: '2', name: 'Bravo Team', status: 'online' as const,
          last_seen: observedAt, unique_id: 'bravo-2', category: null, group_id: null,
        },
      ]
      const stalePositions = devices.map((device, index) => ({
        id: `stale-${device.device_id}`,
        device_id: device.device_id,
        lat: 52 + index / 100,
        lon: -9 - index / 100,
        altitude: null,
        speed: null,
        battery: null,
        accuracy: null,
        timestamp: staleFixAt,
        source: 'traccar',
        data_origin: 'live' as const,
        cache_age_seconds: null,
        device_cache_stale: false,
      }))
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
        devices,
        positions: stalePositions,
        breadcrumbs: stalePositions,
        rawBreadcrumbsForPersistence: stalePositions,
      })
    })

    await expect(page.getByTestId('ws-toggle-people')).toContainText('People 2')
    const persistedDeviceIds = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().positions.map(
        (position) => position.device_id,
      ),
    )
    expect(persistedDeviceIds).toContain('1')
    expect(persistedDeviceIds).not.toContain('2')
  })

  test('keeps the mission active and explains why finish is blocked during history backfill', async ({ page }) => {
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Backfill Finish Fence Mission')
    await page.getByTestId('mission-offset-input').fill('2')
    await page.getByTestId('mission-start-btn').click()
    // The list folds behind "Change who's taking part" while running (DON-368).
    await openMissionSections(page, ['participants'])
    await expectShown(page.getByTestId('participant-backfill-status'), 'still loading')

    await openMissionSections(page, ['participants'])

    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog')
      .getByRole('button', { name: 'Confirm Finish' })
      .click()

    await expect(page.getByTestId('mission-control')).toContainText(
      "Can't finish yet. SAR Tracker is still fetching earlier tracks",
    )
    await expect(page.getByTestId('mission-control')).toContainText('for 1 person. Check the internet connection, then press Try again.')
    await expect(page.getByTestId('mission-control')).not.toContainText('backfill checkpoint')
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    const mission = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().missions.at(-1),
    )
    expect(mission?.status).toBe('active')

    // Try again never finishes the mission. The browser harness downloads no
    // history, so Try again says it could not start rather than pretend (DON-376).
    await page.getByTestId('mission-finish-dialog').getByTestId('mission-history-retry').click()
    await expect(page.getByTestId('mission-finish-dialog').getByTestId('mission-action-error')).toContainText(
      'Try again did not work: Browser testing mode does not fetch earlier tracks.',
    )
    await expect(page.getByTestId('mission-history-retry-note')).toHaveCount(0)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    const afterRetry = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().missions.at(-1),
    )
    expect(afterRetry?.status).toBe('active')
  })

  test('rejects a later group selection that would duplicate an active individual', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }],
        devices: [{
          device_id: '1', name: 'Alpha Team', status: 'online',
          last_seen: new Date().toISOString(), unique_id: 'alpha-1',
          category: null, group_id: '101',
        }],
      })
    })
    await openParticipantPickers(page)
    await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
    await page.getByTestId('mission-name-input').fill('Unique Participant Path Mission')
    await page.getByTestId('mission-start-btn').click()

    await openMissionSections(page, ['participants'])
    await page.getByTestId('participant-add-kind').selectOption('group')
    await page.getByTestId('participant-add-ref').selectOption('101')
    await page.getByTestId('participant-history-start-now').check()
    await page.getByTestId('participant-add-btn').click()

    // Errors sit above the fold, so they show while the form is folded (DON-368).
    await expect(page.getByTestId('participant-warnings')).toContainText(
      'Participant group already covers an active individual device.',
    )
    await expectShown(page.getByTestId('participant-active-list'), 'Alpha Team')
    await expect(page.getByTestId('participant-active-list')).not.toContainText('Hill Team')
    const state = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.readState())
    expect(state?.missionParticipants.filter((participant) => participant.removed_at === null)).toHaveLength(1)
    expect(state?.groupMembershipEvents).toEqual([])
  })

  test('warns above 100 selected devices and still allows every device to proceed', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
        groups: [],
        devices: Array.from({ length: 101 }, (_, index) => ({
          device_id: String(index + 1), name: `Device ${index + 1}`, status: 'online' as const,
          last_seen: new Date().toISOString(), unique_id: `device-${index + 1}`, category: null, group_id: null,
        })),
      })
    })
    await page.getByTestId('participant-device-picker').locator('input[type="checkbox"]').evaluateAll(
      (checkboxes) => checkboxes.forEach((checkbox) => (checkbox as HTMLInputElement).click()),
    )

    await expect(page.getByTestId('participant-selected-count')).toContainText('101 selected')
    await expect(page.getByTestId('participant-envelope-warning')).toContainText(
      'all selected devices will still be included',
    )
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Envelope Warning Mission')
    await page.getByTestId('mission-start-btn').click()
    const activeParticipants = await page.evaluate(() =>
      window.__SARTRACKER_BROWSER_HARNESS__?.readState().missionParticipants.length,
    )
    expect(activeParticipants).toBe(101)
  })
})

async function injectTwoDeviceSnapshot(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(async () => {
    const now = new Date().toISOString()
    const devices = [
      {
        device_id: '1', name: 'Alpha Team', status: 'online' as const,
        last_seen: now, unique_id: 'alpha-1', category: null, group_id: null,
      },
      {
        device_id: '2', name: 'Bravo Team', status: 'online' as const,
        last_seen: now, unique_id: 'bravo-2', category: null, group_id: null,
      },
    ]
    const positions = devices.map((device, index) => ({
      id: `${device.device_id}-${now}`,
      device_id: device.device_id,
      lat: 52 + index / 100,
      lon: -9 - index / 100,
      altitude: null,
      speed: null,
      battery: null,
      accuracy: null,
      timestamp: now,
      source: 'traccar',
      data_origin: 'live' as const,
      cache_age_seconds: null,
      device_cache_stale: false,
    }))
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices,
      positions,
      breadcrumbs: positions,
      rawBreadcrumbsForPersistence: positions,
    })
  })
}

async function injectSnapshotWithoutCurrentFixes(
  page: import('@playwright/test').Page,
): Promise<void> {
  await page.evaluate(async () => {
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices: [],
      positions: [],
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    })
  })
}

/**
 * Asserts fold content is on screen as well as in the DOM: a participant row
 * inside the closed "Change who's taking part" fold is not visible (DON-368).
 */
async function expectShown(
  locator: import('@playwright/test').Locator,
  text: string | RegExp,
): Promise<void> {
  await expect(locator).toBeVisible()
  await expect(locator).toContainText(text)
}

/**
 * Puts Bravo Team's radio in Hill Team, so starting Hill Team enrols a known
 * member: a ticked group with no known radios is skipped at Start [DON-402].
 */
async function giveHillTeamARadio(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(async () => {
    await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
      groups: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }],
      devices: [
        {
          device_id: '1', name: 'Alpha Team', status: 'online',
          last_seen: new Date().toISOString(), unique_id: 'alpha-1', category: null, group_id: null,
        },
        {
          device_id: '2', name: 'Bravo Team', status: 'online',
          last_seen: new Date().toISOString(), unique_id: 'bravo-2', category: null, group_id: '101',
        },
      ],
    })
  })
}
