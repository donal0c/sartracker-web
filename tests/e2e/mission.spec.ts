import { expect, test, type Page } from '@playwright/test'
import { approveAs, approveAsBoth, setUpTwoAdmins } from './helpers/admin-approval'
import { openMissionPanel, openWorkspacePanel, pressPauseResume } from './helpers/workspace-panels'

const SYNTHETIC_ARCHIVE_PASSPHRASE = 'Synthetic!Archive123'

test.describe('M5 mission control workflows', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
  })

  test('starts a mission with a back-dated offset', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Night Search')
    await page.getByTestId('mission-offset-input').fill('2')
    await page.getByTestId('mission-start-btn').click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('current-mission-name')).toContainText('Night Search')
    await expect(page.getByTestId('mission-elapsed')).toHaveText(/^02:0\d:\d\d$/)
  })

  test('accepts the hosted testing 48 hour start offset without native validity drift', async ({
    page,
  }) => {
    const offsetInput = page.getByTestId('mission-offset-input')
    await expect(offsetInput).toHaveAttribute('max', '48')
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Forty Eight Hour History')
    await offsetInput.fill('48')

    const validity = await offsetInput.evaluate((input) => {
      const element = input as HTMLInputElement
      return {
        value: element.value,
        max: element.max,
        valid: element.checkValidity(),
        validationMessage: element.validationMessage,
      }
    })
    expect(validity).toEqual({
      value: '48',
      max: '48',
      valid: true,
      validationMessage: '',
    })

    await page.getByTestId('mission-start-btn').click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('mission-elapsed')).toHaveText(/^48:0\d:\d\d$/)
  })

  test('pauses and resumes while keeping elapsed time moving and active time frozen', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Training Mission')
    await page.getByTestId('mission-start-btn').click()

    // Wait on the clock itself, not a fixed sleep a loaded CI runner can outlast.
    const elapsed = page.getByTestId('mission-elapsed')
    await expect(elapsed).not.toHaveText('00:00:00')
    const elapsedBeforePause = await elapsed.textContent()

    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')
    await expect(page.getByTestId('mission-pause-resume-btn')).toHaveText('Resume')

    // DON-64: paused must be unmistakable and the recovery control always reachable.
    // In the new layout that is the alarm across the map, whatever panel is open.
    await expect(page.getByTestId('ws-alarm')).toContainText('MISSION PAUSED')
    await expect(page.getByTestId('ws-alarm-resume')).toBeEnabled()
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-phase-chip')).toHaveText('PAUSED')
    await expect(page.getByTestId('mission-paused-banner')).toBeVisible()
    await expect(page.getByTestId('mission-paused-banner')).toContainText('Mission paused')
    const bannerResume = page.getByTestId('mission-paused-banner-resume-btn')
    await expect(bannerResume).toBeVisible()
    await expect(bannerResume).toBeEnabled()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')

    const activeAtPause = await page.getByTestId('mission-active-search').textContent()
    // Elapsed keeps moving while paused; once it has, active time must not have.
    await expect(elapsed).not.toHaveText(elapsedBeforePause ?? '')
    await page.waitForTimeout(1100)
    const activeDuringPause = await page.getByTestId('mission-active-search').textContent()
    expect(
      Math.abs(parseDuration(activeDuringPause) - parseDuration(activeAtPause)),
    ).toBeLessThanOrEqual(1)

    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')

    const activeAtResume = await page.getByTestId('mission-active-search').textContent()
    await expect.poll(async () => parseDuration(await page.getByTestId('mission-active-search').textContent()))
      .toBeGreaterThan(parseDuration(activeAtResume))
  })

  test('finishes a mission through confirmation and returns to idle state', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Finish Flow')
    await page.getByTestId('mission-start-btn').click()

    await openMissionPanel(page)

    await page.getByTestId('mission-finish-btn').click()
    await expect(page.getByTestId('mission-finish-dialog')).toBeVisible()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeDisabled()
    await expect(page.getByTestId('mission-finish-btn')).toBeDisabled()
  })

  test('finish confirmation is an accessible alertdialog and cancels with Escape', async ({
    page,
  }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Keyboard Finish Flow')
    await page.getByTestId('mission-start-btn').click()

    await openMissionPanel(page)
    const finishButton = page.getByTestId('mission-finish-btn')
    await finishButton.click()

    const dialog = page.getByRole('alertdialog', { name: 'End Mission?' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Confirm Finish' })).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(finishButton).toBeFocused()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('validates custody and finalizes only with a verified archive', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Finalize Flow')
    await page.getByTestId('mission-start-btn').click()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await expect(page.getByTestId('mission-governance-card')).toContainText('Finalize Flow')
    await openMissionPanel(page)
    await page.getByTestId('mission-finalize-btn').click()

    const custodyDialog = page.getByTestId('mission-archive-custody-dialog')
    const passphrase = page.getByTestId('archive-passphrase')
    const passphraseConfirmation = page.getByTestId('archive-passphrase-confirmation')
    const issueRecoveryCode = page.getByTestId('archive-issue-recovery-code')
    await expect(custodyDialog).toBeVisible()
    await expect(passphrase).toHaveAttribute('type', 'password')
    await expect(passphraseConfirmation).toHaveAttribute('type', 'password')
    await expect(custodyDialog.getByRole('button', { name: /copy/i })).toHaveCount(0)
    await expect(custodyDialog.getByText(/clipboard/i)).toHaveCount(0)

    await passphrase.fill('Aa1!synthetic')
    await passphraseConfirmation.fill('Aa1!synthetic')
    await expect(custodyDialog.getByRole('alert')).toContainText(
      'at least 14 characters',
    )
    await expect(issueRecoveryCode).toBeDisabled()

    await passphrase.fill('abcdefghijklmn')
    await passphraseConfirmation.fill('abcdefghijklmn')
    await expect(custodyDialog.getByRole('alert')).toContainText(
      'at least three character classes',
    )
    await expect(issueRecoveryCode).toBeDisabled()

    await passphrase.fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await passphraseConfirmation.fill(`${SYNTHETIC_ARCHIVE_PASSPHRASE}!`)
    await expect(custodyDialog.getByRole('alert')).toContainText('match exactly')
    await expect(issueRecoveryCode).toBeDisabled()

    await passphraseConfirmation.fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await expect(issueRecoveryCode).toBeEnabled()
    await issueRecoveryCode.click()

    const recoveryCode = (await page.getByTestId('archive-recovery-code').innerText()).trim()
    expect(recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){7}$/)
    const recoveryConfirmation = page.getByTestId('archive-recovery-code-confirmation')
    await expect(recoveryConfirmation).toHaveAttribute('type', 'password')
    await recoveryConfirmation.fill(changeLastCharacter(recoveryCode))
    await expect(custodyDialog.getByRole('alert')).toContainText(
      'Type the recovery code exactly as shown.',
    )
    await expect(page.getByTestId('archive-finalize')).toBeDisabled()

    const beforeFinalize = await readFinalizationState(page, 'Finalize Flow')
    expect(beforeFinalize).toEqual({ missionStatus: 'finished', archive: null })

    await recoveryConfirmation.fill(recoveryCode)
    await expect(page.getByTestId('archive-finalize')).toBeEnabled()
    await page.getByTestId('archive-finalize').click()

    await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')
    await expect(page.getByText(/Mission archived to/)).toBeVisible()
    await expect(custodyDialog).toBeHidden()

    const afterFinalize = await readFinalizationState(page, 'Finalize Flow')
    expect(afterFinalize.missionStatus).toBe('finalized')
    expect(afterFinalize.archive).toMatchObject({
      status: 'verified',
      container_version: 2,
      archive_path: expect.stringMatching(/\.sararch$/),
    })
    expect(afterFinalize.archive?.verified_at).not.toBeNull()
  })

  test('archives a known evidence gap only after permanent admin acknowledgement [DON-276]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Known Evidence Gap')
    await page.getByTestId('mission-start-btn').click()
    const missionId = await page.evaluate(
      () => window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null,
    )
    expect(missionId).not.toBeNull()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog')
      .getByRole('button', { name: 'Confirm Finish' })
      .click()
    await page.evaluate(async (id) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectEvidenceLoss(id)
    }, missionId!)
    await page.reload()
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText(
      'rejected-position evidence may have been lost when the app closed unexpectedly',
    )

    await setUpTwoAdmins(page)
    await openMissionPanel(page)
    await page.getByTestId('mission-finalize-btn').click()
    await submitSyntheticArchiveCustody(page)

    const evidenceDialog = page.getByTestId('mission-evidence-loss-dialog')
    await expect(evidenceDialog).toBeVisible()
    await expect(evidenceDialog).toContainText('never permits Complete or 100%')
    await page.getByTestId('mission-evidence-loss-reason').fill(
      'Runtime failure recorded in the incident log at 22:14.',
    )
    await page.getByTestId('mission-evidence-loss-confirm').click()

    // One admin's own passphrase, never a name alone.
    const signOff = page.getByTestId('admin-approval')
    await expect(signOff).toContainText('One admin must sign this off')
    await approveAs(page, 'Ops Lead', 'not the right words')
    await expect(page.getByTestId('admin-approval-message')).toContainText('not correct')
    await page.getByTestId('admin-approval-cancel').click()
    await expect(evidenceDialog).toContainText('No admin signed it off')
    await page.getByTestId('mission-evidence-loss-confirm').click()
    await approveAs(page, 'Ops Lead')
    await expect(signOff).toHaveCount(0)

    await expect(evidenceDialog).toBeHidden()
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText(
      'Complete and 100% remain blocked permanently',
    )
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText(
      'archive and lock may proceed',
    )

    await finalizeWithSyntheticArchiveCustody(page)
    await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')

    const retained = await page.evaluate(() => {
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      return {
        evidenceLoss: state?.evidenceLossByMission ?? {},
        eventTypes: state?.missionEvents.map((event) => event.event_type) ?? [],
      }
    })
    expect(retained.evidenceLoss[missionId!]).toMatchObject({
      reason: 'renderer_pending_evidence_lost',
      acknowledgement: { adminName: 'Ops Lead' },
    })
    expect(retained.eventTypes).toContain('mission_evidence_loss_acknowledged')
  })

  test('leads from no admins through Settings and back to evidence-loss acknowledgement [DON-281]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Empty Roster Gap')
    await page.getByTestId('mission-start-btn').click()
    const missionId = await page.evaluate(
      () => window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null,
    )
    expect(missionId).not.toBeNull()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog')
      .getByRole('button', { name: 'Confirm Finish' })
      .click()
    await page.evaluate(async (id) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectEvidenceLoss(id)
    }, missionId!)
    await page.reload()
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForSelector('canvas', { timeout: 15_000 })

    await openMissionPanel(page)
    await page.getByTestId('mission-finalize-btn').click()
    await submitSyntheticArchiveCustody(page)

    const evidenceDialog = page.getByTestId('mission-evidence-loss-dialog')
    await expect(evidenceDialog).toBeVisible()
    const emptyNotice = evidenceDialog.getByTestId('admin-not-set-up')
    await expect(emptyNotice).toContainText('No admin is set up on this computer')
    await expect(page.getByTestId('mission-evidence-loss-confirm')).toBeDisabled()
    const reason = 'Renderer crash recorded in the incident log at 22:14.'
    await page.getByTestId('mission-evidence-loss-reason').fill(reason)

    // Leaving Settings without saving returns to the same unresolved acknowledgement.
    await emptyNotice.getByTestId('admin-not-set-up-action').click()
    await expect(evidenceDialog).toBeHidden()
    await expect(page.getByTestId('settings-section-mission-defaults')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('admin-sign-off')).toBeInViewport()
    await page.getByTestId('workspace-close-btn').click()
    await expect(evidenceDialog).toBeVisible()
    await expect(evidenceDialog.getByTestId('admin-not-set-up')).toBeVisible()
    await expect(page.getByTestId('mission-evidence-loss-reason')).toHaveValue(reason)
    await expect(page.getByTestId('mission-evidence-loss-confirm')).toBeDisabled()

    // Once an admin is set up, closing Settings returns with the draft intact.
    await evidenceDialog.getByTestId('admin-not-set-up-action').click()
    await setUpTwoAdmins(page)
    await page.getByTestId('workspace-close-btn').click()
    await expect(page.getByTestId('settings-workspace')).toBeHidden()
    await expect(evidenceDialog).toBeVisible()
    await expect(evidenceDialog.getByTestId('admin-not-set-up')).toHaveCount(0)
    await expect(page.getByTestId('mission-evidence-loss-reason')).toHaveValue(reason)
    await expect(evidenceDialog).toContainText('never permits Complete or 100%')
    await page.getByTestId('mission-evidence-loss-confirm').click()
    await approveAs(page, 'Ops Lead')

    await expect(evidenceDialog).toBeHidden()
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText(
      'Complete and 100% remain blocked permanently',
    )
    await finalizeWithSyntheticArchiveCustody(page)
    await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')

    const retained = await page.evaluate(() => {
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      return {
        evidenceLoss: state?.evidenceLossByMission ?? {},
        eventTypes: state?.missionEvents.map((event) => event.event_type) ?? [],
      }
    })
    expect(retained.evidenceLoss[missionId!]).toMatchObject({
      reason: 'renderer_pending_evidence_lost',
      acknowledgement: { adminName: 'Ops Lead', reason },
    })
    expect(retained.eventTypes).toContain('mission_evidence_loss_acknowledged')
  })

  test('unlocks a finalized mission only after two admins approve', async ({ page }) => {
    await setUpTwoAdmins(page)
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Unlock Flow')
    await page.getByTestId('mission-start-btn').click()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await finalizeWithSyntheticArchiveCustody(page)

    await openMissionPanel(page)
    await page.getByTestId('mission-unlock-btn').click()
    await expect(page.getByTestId('mission-unlock-dialog')).toBeVisible()
    await page.getByTestId('mission-unlock-reason').fill('Need to add follow-up notes')
    await page.getByTestId('mission-unlock-confirm').click()
    await expect(page.getByTestId('admin-approval-change')).toContainText('Need to add follow-up notes')
    await page.getByTestId('admin-approval-cancel').click()
    await expect(page.getByTestId('mission-unlock-dialog')).toContainText('Two admins did not approve it')
    await expect(page.getByTestId('mission-unlock-reason')).toHaveValue('Need to add follow-up notes')
    await page.getByTestId('mission-unlock-confirm').click()
    await approveAsBoth(page)

    await expect(page.getByTestId('mission-governance-card')).toContainText('finished')
    await expect(page.getByText(/Each change still needs two admins/)).toBeVisible()
  })

  test('finishes a paused mission without letting active search time advance', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Paused Finish Flow')
    await page.getByTestId('mission-start-btn').click()

    await page.waitForTimeout(1100)
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')

    const activeAtPause = await page.getByTestId('mission-active-search').textContent()
    await page.waitForTimeout(1100)

    await openMissionPanel(page)

    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
    const persistedMission = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      if (raw === null) {
        return null
      }

      const parsed = JSON.parse(raw) as {
        missions?: Array<{
          name: string
          status: string
          start_time: string
          finish_time: string | null
          paused_seconds: number
        }>
      }

      return parsed.missions?.find((mission) => mission.name === 'Paused Finish Flow') ?? null
    })

    expect(persistedMission?.status).toBe('finished')
    expect(persistedMission?.finish_time).not.toBeNull()
    expect(persistedMission?.paused_seconds).toBeGreaterThanOrEqual(1)

    const elapsedAtFinish = Math.floor(
      (Date.parse(persistedMission!.finish_time ?? '') - Date.parse(persistedMission!.start_time)) / 1000,
    )
    // The UI text and persisted timestamps are sampled on separate seconds.
    // Allow the scheduler-boundary drift while still proving active time did
    // not continue advancing through the paused interval.
    expect(
      Math.abs(Math.max(0, elapsedAtFinish - persistedMission!.paused_seconds) - parseDuration(activeAtPause)),
    ).toBeLessThanOrEqual(2)
  })

  test('warns before reusing an existing mission name', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Duplicate Test')
    await page.getByTestId('mission-start-btn').click()
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Duplicate Test')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toContainText(
      'Mission name already exists.',
    )

    await openMissionPanel(page)
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('rejects invalid start offsets before creating a mission', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Offset Guardrails')
    await page.getByTestId('mission-offset-input').fill('49')
    await page.getByTestId('mission-start-btn').click()

    await expect(page.getByTestId('mission-control')).toContainText(
      'Start offset must be between 0 and 48 hours.',
    )
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
  })

  test('surfaces recovery on reload and can resume the mission', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Recovery Flow')
    await page.getByTestId('mission-start-btn').click()

    await page.reload()
    await openMissionPanel(page)
    await expect(page.getByTestId('start-screen-resume')).toBeVisible()
    await page.getByRole('button', { name: 'Resume' }).click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('current-mission-name')).toContainText('Recovery Flow')
  })

  test('keeps a mission paused before the interruption paused after recovery Resume [DON-283]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Paused Recovery Flow')
    await page.getByTestId('mission-start-btn').click()
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')

    await page.reload()
    const dialog = page.getByTestId('start-screen-resume')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('If you had paused it, it stays paused')
    await page.getByTestId('start-screen-resume-btn').click()

    await expect(dialog).toBeHidden()
    await expect(page.getByTestId('current-mission-name')).toContainText('Paused Recovery Flow')
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')

    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('offers Archive & Lock for the mission just finished, even when it was backdated [DON-294]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Training This Morning')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await expect(page.getByTestId('mission-governance-card')).toContainText('Training This Morning')

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Backdated Incident')
    await page.getByTestId('mission-offset-input').fill('48')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    const chosen = page.getByTestId('mission-governance-select').locator('option:checked')
    await expect(chosen).toHaveText(/Backdated Incident/)

    // Any finished mission stays reachable: the operator can switch the target.
    await openMissionPanel(page)
    await page.getByTestId('mission-governance-select').selectOption({ label: 'Training This Morning' })
    await expect(chosen).toHaveText(/Training This Morning/)
    // Finishing a new mission targets it, even after an earlier explicit choice.
    await page.getByTestId('mission-name-input').fill('Third Mission')
    await page.getByTestId('mission-offset-input').fill('24')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await expect(chosen).toHaveText(/Third Mission/)
  })

  // The new start screen's "Start a new mission instead" replaces Start Fresh (DON-342).
  test('surfaces recovery on reload and can start fresh', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Fresh Flow')
    await page.getByTestId('mission-start-btn').click()

    await page.reload()
    await openMissionPanel(page)
    await expect(page.getByTestId('start-screen-resume')).toBeVisible()
    await page.getByTestId('start-screen-start-new-instead').click()
    await page.getByTestId('start-screen-confirm-new-yes').click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
  })

  // The old mast's minimize is gone (DON-341): closing the Mission panel does
  // the same job. The mission stays named in the top bar and its safety actions
  // come back the moment Mission is reopened.
  test('closing Mission keeps the mission in the top bar and hides side-panel safety actions until reopened', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Minimize Flow')
    await page.getByTestId('mission-start-btn').click()

    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeVisible()

    await page.getByTestId('ws-mission-close').click()

    await expect(page.getByTestId('ws-mission-host')).toBeHidden()
    await expect(page.getByTestId('ws-mission-button')).toContainText('Minimize Flow')
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeHidden()
    await expect(page.getByTestId('mission-finish-btn')).toBeHidden()

    await openMissionPanel(page)
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeVisible()
    await expect(page.getByTestId('mission-finish-btn')).toBeVisible()
  })

  test('closes Mission for the active mission while an earlier finished mission awaits Archive & Lock [DON-307]', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Yesterday Training')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()

    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Today Search')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await page.getByTestId('ws-mission-close').click()

    await expect(page.getByTestId('ws-mission-host')).toBeHidden()
    await expect(page.getByTestId('ws-mission-button')).toContainText('Today Search')
  })

  test('does not show minimize in paused mission control', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Paused Minimize Guard')
    await page.getByTestId('mission-start-btn').click()

    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')
    await openMissionPanel(page)

    await expect(page.getByTestId('mission-control-collapse-btn')).toHaveCount(0)
    await expect(page.getByTestId('mission-control-expand-btn')).toHaveCount(0)
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeVisible()
    await expect(page.getByTestId('mission-paused-banner')).toBeVisible()
    await expect(page.getByTestId('mission-paused-banner')).toContainText('Mission paused')
  })

  // Focus mode is gone (DON-341); Full map is its replacement.
  test('keeps Mission Control usable after choosing Full map', async ({ page }) => {
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Focus-Minimize Guard')
    await page.getByTestId('mission-start-btn').click()

    // Start leaves the map clear already (DON-368).
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'true')
    await expect(page.getByTestId('ws-full-map')).toHaveText('Show panel')
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeVisible()
    await expect(page.getByTestId('mission-finish-btn')).toBeVisible()
    // Mission time shows once, in the top bar (DON-368).
    await expect(page.getByTestId('ws-search-time')).toBeVisible()
  })

})

async function finalizeWithSyntheticArchiveCustody(page: Page): Promise<void> {
  await page.getByTestId('mission-finalize-btn').click()
  await submitSyntheticArchiveCustody(page)
}

async function submitSyntheticArchiveCustody(page: Page): Promise<void> {
  const dialog = page.getByTestId('mission-archive-custody-dialog')
  await expect(dialog).toBeVisible()
  await page.getByTestId('archive-passphrase').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
  await page
    .getByTestId('archive-passphrase-confirmation')
    .fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
  await page.getByTestId('archive-issue-recovery-code').click()
  const recoveryCode = (await page.getByTestId('archive-recovery-code').innerText()).trim()
  await page.getByTestId('archive-recovery-code-confirmation').fill(recoveryCode)
  await page.getByTestId('archive-finalize').click()
}

function changeLastCharacter(value: string): string {
  return `${value.slice(0, -1)}${value.endsWith('0') ? '1' : '0'}`
}

async function readFinalizationState(page: Page, missionName: string) {
  return page.evaluate((name) => {
    const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
    const mission = state?.missions.find((candidate) => candidate.name === name)
    const archive = mission === undefined
      ? undefined
      : state?.missionArchives.find((candidate) => candidate.mission_id === mission.id)
    return {
      missionStatus: mission?.status ?? null,
      archive: archive === undefined
        ? null
        : {
            archive_path: archive.archive_path,
            container_version: archive.container_version,
            status: archive.status,
            verified_at: archive.verified_at,
          },
    }
  }, missionName)
}

function parseDuration(value: string | null): number {
  if (value === null) {
    throw new Error('Duration text was missing.')
  }

  const [hours, minutes, seconds] = value.split(':').map((part) => Number(part))
  return hours * 3600 + minutes * 60 + seconds
}
