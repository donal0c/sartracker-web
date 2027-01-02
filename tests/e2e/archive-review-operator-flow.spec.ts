import { expect, test, type Page } from '@playwright/test'
import { approveAsBoth, setUpTwoAdmins } from './helpers/admin-approval'
import { openMissionPanel, openMissionReview } from './helpers/workspace-panels'

const SYNTHETIC_ARCHIVE_PASSPHRASE = 'Synthetic!Archive123'
const MISSION_NAME = 'Archive Review Browser Proof'

test.describe('C9 archive-backed Mission Review operator flow [DON-253 / BCP-16]', () => {
  test('explains blocked archive recovery while a new callout remains available', async ({ page }) => {
    await openBrowserHarness(page)
    await page.evaluate(async () => {
      const { useMissionStore } = await import('/src/features/mission/mission-store.ts')
      useMissionStore.setState({
        governanceMission: {
          id: 'recovery-fixture', name: 'Training search', status: 'finished',
          storage_state: 'recovery_required',
        },
      })
    })
    await openMissionPanel(page)
    const warning = page.getByTestId('mission-correction-recovery-required')
    await expect(warning).toBeVisible()
    await expect(warning).toContainText('restart SAR Tracker when safe')
    await expect(warning).toContainText('export a support bundle')
    await expect(page.getByTestId('mission-finalize-btn')).toHaveCount(0)
    await page.getByTestId('mission-name-input').fill('New callout')
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
    await page.getByTestId('ws-mission-host').screenshot({ path: test.info().outputPath('recovery.png') })
    await page.evaluate(async () => {
      const { useMissionStore } = await import('/src/features/mission/mission-store.ts')
      useMissionStore.setState({
        governanceMission: {
          ...useMissionStore.getState().governanceMission,
          archive_recovery_code: 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED',
        },
      })
    })
    await expect(warning).toContainText('cannot confirm whether an archive correction was saved')
    await expect(warning).not.toContainText('restart')
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
    await page.getByTestId('ws-mission-host').screenshot({ path: test.info().outputPath('uncertain.png') })
  })

  test('opens a verified archive read-only, keeps the residual warning visible, and closes back to live review', async ({
    page,
  }) => {
    await openBrowserHarness(page)
    const archive = await createVerifiedSyntheticArchive(page, async () => {
      await page.getByTestId('open-coordinate-converter').click()
      await page.getByTestId('coordinate-input-irish-grid-ref').fill('V 80269 84392')
      await page.getByTestId('coordinate-convert-btn').click()
      await page.getByTestId('coordinate-create-marker-btn').click()
      const dialog = page.getByTestId('marker-dialog')
      await expect(dialog).toContainText('V 80269 84392')
      await expect(dialog).toContainText('480245, 584452')
      await page.getByTestId('marker-name-input').fill('Grid readback')
      await page.getByTestId('marker-save-btn').click()
      await expect(dialog).toBeHidden()
    })

    await openMissionReview(page)
    const workspace = page.getByTestId('mission-review-workspace')
    const archiveControl = page.getByTestId('mission-archive-review-control')
    await expect(workspace).toBeVisible()
    await expect(archiveControl).toContainText(MISSION_NAME)
    await expect(archiveControl).toContainText('Verified encrypted archive')
    await expect(archiveControl).toContainText('1 retained archive')
    await expect(archiveControl).not.toContainText(archive.archivePath)

    await page.getByTestId(`archive-review-select-${archive.archiveId}`).click()
    const credential = page.getByTestId('archive-review-secret')
    await expect(credential).toHaveAttribute('type', 'password')
    await credential.fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await expect(page.getByTestId('archive-review-open')).toBeEnabled()
    await page.getByTestId('archive-review-open').click()

    const banner = page.getByTestId('mission-review-archive-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('Archived mission - read-only')
    await expect(banner).toContainText('Verified archive · SHA-256')
    await expect(banner).toContainText('permission-restricted temporary plaintext review session')
    await expect(banner).toContainText('Close Archive Review to remove it')
    await expect(banner).not.toContainText(archive.archivePath)
    await expect(page.getByTestId('archive-review-secret')).toHaveCount(0)

    await expect(workspace.getByText('Database Path', { exact: true })).toHaveCount(0)
    await expect(workspace.getByText('Backup Path', { exact: true })).toHaveCount(0)
    await expect(page.getByTestId(/^mission-review-open-path-/u)).toHaveCount(0)

    await page.getByRole('button', { name: 'Marker Log' }).click()
    const detail = page.getByTestId('mission-review-marker-detail')
    for (const [label, value] of [['Irish Grid', 'V 80269 84392'], ['ITM', '480245, 584452']] as const) {
      const row = detail.locator('dl div').filter({ has: page.getByText(label, { exact: true }) })
      await expect(row.locator('dd')).toHaveText(value)
      await row.scrollIntoViewIfNeeded()
    }
    await page.screenshot({ path: test.info().outputPath('archived-marker-grid.png') })

    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-replay-workspace')).toBeVisible()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Replay is read-only')
    await expect(banner).toBeVisible()

    await page.getByRole('button', { name: 'Search Passes', exact: true }).click()
    await expect(page.getByTestId('search-operations-read-only')).toBeVisible()
    await expect(page.getByTestId('search-operation-entry')).toHaveCount(0)
    await expect(page.getByTestId('search-assignment-record')).toHaveCount(0)
    await expect(page.getByTestId('search-pass-record')).toHaveCount(0)
    await expect(banner).toBeVisible()

    await page.getByTestId('mission-review-close-archive').click()
    await expect(banner).toHaveCount(0)

    await page.getByRole('button', { name: 'Mission Details', exact: true }).click()
    await expect(workspace.getByText('Database Path', { exact: true })).toBeVisible()
    await expect(workspace.getByText('Backup Path', { exact: true })).toBeVisible()
    await expect(page.getByTestId(/^mission-review-open-path-/u).first()).toBeVisible()
    await expect(archiveControl).toContainText('Verified encrypted archive')
  })

  test('archives live rows only after every check, retains read-only review, and persists the archived timeline [DON-253 / BCP-16]', async ({
    page,
  }) => {
    await openBrowserHarness(page)
    const archive = await createVerifiedSyntheticArchive(page)

    await openMissionReview(page)
    const archiveControl = page.getByTestId('mission-archive-review-control')
    await expect(page.getByTestId(`archive-storage-state-${archive.missionId}`)).toHaveText(
      'Storage: live',
    )
    const cleanupEntry = page.getByTestId(`archive-cleanup-open-${archive.missionId}`)
    await expect(cleanupEntry).toHaveText('Review Archive Cleanup')
    await cleanupEntry.click()

    const dialog = page.getByTestId('mission-archive-cleanup-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(
      'Cleanup deletes eligible live database rows after re-verifying their encrypted archive.',
    )
    await expect(dialog).toContainText('recovery of these rows depends on them')
    await expect(dialog.getByTestId('archive-cleanup-row-preview')).toContainText('live rows are eligible for removal')
    const checks = dialog
      .locator('section[aria-label="Cleanup safety checklist"]')
      .getByRole('listitem')
    await expect(checks).toHaveCount(15)
    await expect(checks.filter({ hasText: 'Pending:' })).toHaveCount(1)
    await expect(checks.filter({ hasText: 'Blocked:' })).toHaveCount(0)
    await expect(page.getByTestId('archive-cleanup-secret')).toHaveAttribute('type', 'password')

    const wrongCredential = 'Wrong!Archive1234'
    await page.getByTestId('archive-cleanup-secret').fill(wrongCredential)
    await page.getByTestId('archive-cleanup-confirmation').fill(MISSION_NAME)
    await expect(page.getByTestId('archive-cleanup-start')).toBeEnabled()
    await page.getByTestId('archive-cleanup-start').click()
    await expect(dialog).toContainText(
      'The archive credential was not accepted. The live mission and archive remain unchanged.',
    )
    await expect(dialog).not.toContainText(wrongCredential)
    await page.getByTestId('archive-cleanup-close').click()

    await page.getByTestId(`archive-cleanup-open-${archive.missionId}`).click()
    await page.getByTestId('archive-cleanup-secret').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-cleanup-confirmation').fill(MISSION_NAME)
    await page.getByTestId('archive-cleanup-start').click()
    await expect(dialog).toContainText('Live-store archival completed.')
    await expect(dialog).toContainText(
      'The mission remains listed on its timeline and available through read-only archive review.',
    )
    await page.getByTestId('archive-cleanup-close').click()

    await expect(page.getByTestId(`archive-storage-state-${archive.missionId}`)).toHaveText(
      'Storage: archived',
    )
    await expect(page.getByTestId(`archive-cleanup-open-${archive.missionId}`)).toHaveCount(0)
    await expect(page.getByTestId('mission-unlock-btn')).toHaveCount(0)
    await expect(archiveControl).toContainText('Verified encrypted archive')

    await page.getByTestId(`archive-review-select-${archive.archiveId}`).click()
    await page.getByTestId('archive-review-secret').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-review-open').click()
    await expect(page.getByTestId('mission-review-archive-banner')).toContainText(
      'Archived mission - read-only',
    )
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Replay is read-only')
    await expect(page.getByRole('button', { name: /delete|unlock|archive live rows/i })).toHaveCount(0)
    await openMissionPanel(page)
    await page.getByTestId('mission-review-close-archive').click()
    await expect(page.getByTestId('mission-review-archive-banner')).toHaveCount(0)

    await page.reload()
    await expect(page.getByTestId('app-title')).toContainText('SAR Tracker', { timeout: 15_000 })
    await page.waitForSelector('canvas', { timeout: 20_000 })
    await openMissionReview(page)
    await expect(page.getByTestId(`archive-storage-state-${archive.missionId}`)).toHaveText(
      'Storage: archived',
    )
    await expect(page.getByTestId(`archive-cleanup-open-${archive.missionId}`)).toHaveCount(0)
    await expect(page.getByTestId(`archive-review-select-${archive.archiveId}`)).toContainText(
      'Verified encrypted archive',
    )
  })

  test('retries a sealed verification failure with both original credentials before review is enabled', async ({
    page,
  }) => {
    await openBrowserHarness(page)
    const archive = await createVerifiedSyntheticArchive(page)
    await page.evaluate(async (archiveId) => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) throw new Error('Browser archive harness is unavailable.')
      await harness.prepareArchiveVerificationRetryFixture(archiveId)
    }, archive.archiveId)

    await openMissionReview(page)
    const archiveSelect = page.getByTestId(`archive-review-select-${archive.archiveId}`)
    await expect(archiveSelect).toContainText('Verification required')
    await expect(archiveSelect).toBeDisabled()
    await page.getByTestId(`archive-verify-retry-${archive.archiveId}`).click()

    const dialog = page.getByTestId('mission-archive-verification-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('sealed but not verified')
    await expect(dialog).toContainText('original passphrase and original recovery code')
    await expect(page.getByTestId('archive-verification-passphrase')).toHaveAttribute(
      'type',
      'password',
    )
    await expect(page.getByTestId('archive-verification-recovery-code')).toHaveAttribute(
      'type',
      'password',
    )

    const wrongPassphrase = 'Wrong!Archive1234'
    await page.getByTestId('archive-verification-passphrase').fill(wrongPassphrase)
    await page.getByTestId('archive-verification-recovery-code').fill(archive.recoveryCode)
    await page.getByTestId('archive-verification-start').click()
    await expect(dialog).toContainText('Archive verification failed safely')
    await expect(dialog).toContainText('Check both original credentials')
    await expect(dialog).toContainText('archive remains sealed')
    await expect(dialog).not.toContainText(wrongPassphrase)
    await expect(dialog).not.toContainText(archive.recoveryCode)

    await page.getByTestId('archive-verification-retry').click()
    await page.getByTestId('archive-verification-passphrase').fill(
      SYNTHETIC_ARCHIVE_PASSPHRASE,
    )
    await page.getByTestId('archive-verification-recovery-code').fill(archive.recoveryCode)
    await page.getByTestId('archive-verification-start').click()
    await expect(dialog).toContainText('Exhaustive archive verification completed')
    await expect(dialog).not.toContainText(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await expect(dialog).not.toContainText(archive.recoveryCode)
    await page.getByTestId('archive-verification-close').click()

    await expect(archiveSelect).toContainText('Verified encrypted archive')
    await expect(archiveSelect).toBeEnabled()
  })

  test('restores a retained archive for an authorized correction and returns to live review', async ({
    page,
  }) => {
    await openBrowserHarness(page)
    const archive = await createVerifiedSyntheticArchive(page)
    await setUpTwoAdmins(page)

    await openMissionReview(page)
    await page.getByTestId(`archive-cleanup-open-${archive.missionId}`).click()
    const cleanup = page.getByTestId('mission-archive-cleanup-dialog')
    await page.getByTestId('archive-cleanup-secret').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-cleanup-confirmation').fill(MISSION_NAME)
    await page.getByTestId('archive-cleanup-start').click()
    await expect(cleanup).toContainText('Live-store archival completed.')
    await page.getByTestId('archive-cleanup-close').click()

    await page.getByTestId(`archive-review-select-${archive.archiveId}`).click()
    await page.getByTestId('archive-review-secret').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-review-open').click()
    await expect(page.getByTestId('archive-review-restore-correction')).toBeDisabled()
    await page.getByTestId('archive-review-correction-reason').fill('Correct a recorded clue.')
    await page.getByTestId('archive-review-restore-correction').click()

    // Refusing keeps the archive open and the reason typed.
    await expect(page.getByTestId('admin-approval-change')).toContainText('Correct a recorded clue.')
    await page.getByTestId('admin-approval-cancel').click()
    await expect(page.getByText('Not changed. Two admins did not approve it.')).toBeVisible()
    await expect(page.getByTestId('mission-review-archive-banner')).toBeVisible()
    await expect(page.getByTestId('archive-review-correction-reason')).toHaveValue('Correct a recorded clue.')
    await page.getByTestId('archive-review-restore-correction').click()
    await approveAsBoth(page)

    await expect(page.getByTestId('mission-review-archive-banner')).toHaveCount(0)
    await expect(page.getByTestId(`archive-storage-state-${archive.missionId}`)).toHaveText(
      'Storage: live',
    )
    await expect(page.getByTestId('mission-review-workspace')).toContainText(
      'Correct a recorded clue.',
    )
  })
})

async function openBrowserHarness(page: Page): Promise<void> {
  await page.goto('/?missionHarness=1')
  await expect(page.getByTestId('app-title')).toContainText('SAR Tracker', { timeout: 15_000 })
  await page.waitForSelector('canvas', { timeout: 20_000 })
}

async function createVerifiedSyntheticArchive(page: Page, duringMission?: () => Promise<void>): Promise<{
  readonly archiveId: string
  readonly archivePath: string
  readonly missionId: string
  readonly recoveryCode: string
}> {
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill(MISSION_NAME)
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await duringMission?.()
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  await page
    .getByTestId('mission-finish-dialog')
    .getByRole('button', { name: 'Confirm Finish' })
    .click()

  await openMissionPanel(page)
  await page.getByTestId('mission-finalize-btn').click()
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
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')
  await expect(page.getByTestId('mission-cleanup-btn')).toHaveText('Review Archive Cleanup')

  const archive = await page.evaluate(() => {
    const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
    const archive = state?.missionArchives.at(-1)
    if (archive === undefined || archive.status !== 'verified') {
      throw new Error('Expected one verified synthetic browser archive.')
    }
    return {
      archiveId: archive.id,
      archivePath: archive.archive_path,
      missionId: archive.mission_id,
    }
  })
  return { ...archive, recoveryCode }
}
