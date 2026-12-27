import { expect, test } from '@playwright/test'
import { openMissionPanel, openWorkspacePanel, openDevicesWorkspace } from './helpers/workspace-panels'

test.describe('BCP-01 current-position ingest health', () => {
  test.use({ timezoneId: 'Europe/Dublin' })

  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await expect(page.getByTestId('app-title')).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('BCP-01 Ingest Health')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('distinguishes a marker from the saved trail even with other refusals [DON-434]', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.evaluate(async () => {
      const { buildStoreWriteWarnings } = await import('/src/features/tracking/store-write-outcome.ts')
      const { combineTrackingWarnings } = await import('/src/features/tracking/tracking-warnings.ts')
      const { applyIngestEvidenceHealth } = await import('/src/features/tracking/ingest-health-store.ts')
      const { EMPTY_INGEST_EVIDENCE_HEALTH } = await import('/src/domain/tracking-ingest-evidence.ts')
      applyIngestEvidenceHealth({ ...EMPTY_INGEST_EVIDENCE_HEALTH, conflictCount: 2, rejectedCount: 1,
        affectedDeviceCount: 1, conflictDeviceIds: ['alpha'] })
      const { applyTrackingStatus } = await import('/src/features/tracking/tracking-store.ts')
      applyTrackingStatus({
        mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date().toISOString(),
        ...combineTrackingWarnings(...buildStoreWriteWarnings({
          missionId: 'test', rejectedPositionTotal: 1, sourceIdentityConflictTotal: 2,
        }, 'test')),
      })
    })
    await openWorkspacePanel(page, 'tracking')
    const warning = page.getByTestId('ws-tracking-happened')
    await expect(warning).toBeVisible()
    await expect(warning).toContainText('1 fix was refused')
    await expect(warning).not.toContainText('other fixes were saved')
    await expect(warning).toContainText('2 conflicting fixes')
    await expect(warning).toContainText('not saved to the trail')
    await expect(warning).toContainText('marker may still show')
    const evidence = page.getByTestId('position-conflict-warning')
    await expect(evidence).toContainText('2 conflicting fixes were recorded separately')
    await expect(evidence).toContainText('marker may still show a conflicting fix')
    await evidence.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('conflict.png') })
  })

  test('explains saved conflicts before the first tracking write [DON-434]', async ({ page }, testInfo) => {
    await page.evaluate(async () => {
      const { applyIngestEvidenceHealth } = await import('/src/features/tracking/ingest-health-store.ts')
      const { EMPTY_INGEST_EVIDENCE_HEALTH } = await import('/src/domain/tracking-ingest-evidence.ts')
      applyIngestEvidenceHealth({ ...EMPTY_INGEST_EVIDENCE_HEALTH, conflictCount: 1,
        affectedDeviceCount: 1, conflictDeviceIds: ['alpha'] })
    })
    await openWorkspacePanel(page, 'tracking')
    const evidence = page.getByTestId('position-conflict-warning')
    await expect(evidence).toBeVisible()
    await expect(evidence).toContainText('saved trail keeps the first fix')
    await expect(evidence).toContainText('marker may still show a conflicting fix')
    await expect(page.getByTestId('ws-tracking-panel')).not.toContainText('TRACKING SERVER REUSED POSITION IDS')
    await page.screenshot({ path: testInfo.outputPath('saved-conflict.png') })
  })

  for (const mixed of [false, true]) {
    test(`names an unconfirmed history range without blaming the server (mixed ${mixed}) [DON-422]`, async ({ page }, testInfo) => {
      await page.evaluate(async (includeMissing) => {
        const { describeHistoryGapsForOperator } = await import('/src/features/tracking/history-gap-warning.ts')
        const { applyTrackingStatus } = await import('/src/features/tracking/tracking-store.ts')
        const to = '2026-11-21T10:00:00.000Z'
        applyTrackingStatus({
          mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: to,
          warningCodes: ['history_incomplete'],
          warning: describeHistoryGapsForOperator([{
            deviceId: '1', deviceName: 'Alpha', from: '2026-11-21T08:00:00.000Z', to,
            phase: 'initial', reason: 'unconfirmed', attempts: 3, lastError: 'SQLITE_BUSY',
          }, ...(includeMissing ? [{
            deviceId: '2', deviceName: 'Bravo', from: to, to: '2026-11-21T10:05:00.000Z',
            phase: 'initial' as const, reason: 'slow' as const, attempts: 3, lastError: 'timeout',
          }] : [])], Date.parse(to)),
        })
      }, mixed)
      await openWorkspacePanel(page, 'tracking')
      const warning = page.getByTestId('ws-tracking-happened')
      await expect(warning).toBeVisible()
      await expect(warning).toContainText(mixed
        ? 'Alpha: 08:00–10:00 (unconfirmed); Bravo: 10:00–10:05 (missing)'
        : 'Alpha: 08:00–10:00. Trail may be missing fixes')
      await expect(warning).toContainText('rechecking automatically')
      await expect(warning).not.toContainText('SQLITE_BUSY')
      await page.getByTestId('ws-tracking-panel').screenshot({ path: testInfo.outputPath('history-gap.png') })
    })
  }

  test('People explains a suspect zero pair and keeps the previous time [DON-400]', async ({ page }, testInfo) => {
    await page.evaluate(async () => {
      const { applyTrackingSnapshot } = await import('/src/features/tracking/tracking-store.ts')
      const { applyCurrentPositionRejections } = await import('/src/features/tracking/ingest-health-store.ts')
      const { normalizeTraccarPosition, normalizeTraccarDevice } = await import('/src/features/tracking/traccar-normalization.ts')
      const fixTime = '2026-09-01T10:00:00Z'
      applyTrackingSnapshot({ devices: [normalizeTraccarDevice({ id: 1, name: 'Alpha', lastUpdate: fixTime })],
        positions: [{ ...normalizeTraccarPosition({ id: 1, deviceId: 1, latitude: 52, longitude: -9, fixTime }, 'live'),
          device_cache_stale: true }], breadcrumbs: [] })
      applyCurrentPositionRejections([{ deviceId: '1', reason: 'suspect_zero_pair', rowIndex: 0 }])
    })
    await openDevicesWorkspace(page)
    await expect(page.getByTestId('device-ingest-warning-1')).toContainText('0,0')
    await expect(page.getByTestId('device-fix-time-1')).toContainText('11:00:00')
    await page.screenshot({ path: testInfo.outputPath('zero.png') })
  })

  test('keeps valid fixes visible beside rejection, roster, and unverified-time warnings [DON-267]', async ({
    page,
  }) => {
    await page.evaluate(async () => {
      const [{ applyTrackingSnapshot, applyTrackingStatus }, { applyCurrentPositionRejections }] =
        await Promise.all([
          import('/src/features/tracking/tracking-store.ts'),
          import('/src/features/tracking/ingest-health-store.ts'),
        ])

      applyTrackingSnapshot({
        devices: [{
          device_id: 'alpha',
          name: 'Alpha Team',
          status: 'online',
          last_seen: '2026-08-22T10:00:00.000Z',
          unique_id: null,
          category: 'person',
        }],
        positions: [{
          id: 'alpha-current',
          device_id: 'alpha',
          lat: 51.9985,
          lon: -9.7426,
          altitude: 320,
          speed: 1,
          battery: 85,
          accuracy: 8,
          timestamp: '2026-08-22T15:10:17.000Z',
          timestamp_source: 'server',
          fix_time_unverified: true,
          source: 'osmand',
          data_origin: 'live',
          cache_age_seconds: null,
          device_cache_stale: true,
        }],
        breadcrumbs: [],
      })
      applyTrackingStatus({
        mode: 'online',
        consecutiveFailures: 0,
        recovered: false,
        lastSuccessAt: '2026-08-22T15:10:17.000Z',
        warning: 'DEVICE ROSTER UNAVAILABLE — current fixes are using last-known device details.',
      })
      applyCurrentPositionRejections([
        { deviceId: 'alpha', reason: 'invalid_coordinates', rowIndex: 1 },
      ])
    })

    await openWorkspacePanel(page, 'tracking')
    // Was "Last success" and the warning line in the Tracking tab (DON-341).
    await expect(page.getByTestId('ws-tracking-panel')).toContainText(
      'Last update: 22/08/2026, 16:10:17 GMT+01:00 (Europe/Dublin)',
    )
    await expect(page.getByTestId('ws-tracking-happened')).toContainText('ROSTER UNAVAILABLE')
    await expect(page.getByTestId('current-position-ingest-warning')).toContainText(
      'Valid current fixes remain visible',
    )
    await expect(page.getByTestId('fix-time-unverified-warning')).toContainText(
      'uses server receipt clock, not verified Traccar fixTime',
    )
    await expect(page.getByTestId('ws-toggle-people')).toContainText('People 1')

    await openDevicesWorkspace(page)
    await expect(page.getByTestId('device-ingest-warning-alpha')).toContainText(
      'Position row rejected',
    )
    await expect(page.getByTestId('device-source-alpha')).toContainText('Position time not confirmed')
    await expect(page.getByTestId('device-fix-time-alpha')).toHaveText(
      '22/08/2026, 16:10:17 GMT+01:00 (Europe/Dublin)',
    )
    await expect(page.getByTestId('device-inspector-last-seen-alpha')).toHaveText(
      '22/08/2026, 11:00:00 GMT+01:00 (Europe/Dublin)',
    )
    await expect(page.getByTestId('device-last-seen-alpha').locator('span')).toHaveCount(2)
  })

  test('clears rejection and unverified-time warnings after a clean verified poll [DON-267]', async ({
    page,
  }) => {
    await page.evaluate(async () => {
      const [{ applyTrackingSnapshot }, { applyCurrentPositionRejections }] = await Promise.all([
        import('/src/features/tracking/tracking-store.ts'),
        import('/src/features/tracking/ingest-health-store.ts'),
      ])
      applyCurrentPositionRejections([
        { deviceId: 'alpha', reason: 'invalid_coordinates', rowIndex: 1 },
      ])
      applyTrackingSnapshot({
        devices: [],
        positions: [],
        breadcrumbs: [],
      })
    })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('current-position-ingest-warning')).toBeVisible()

    await page.evaluate(async () => {
      const [{ applyTrackingSnapshot }, { applyCurrentPositionRejections }] = await Promise.all([
        import('/src/features/tracking/tracking-store.ts'),
        import('/src/features/tracking/ingest-health-store.ts'),
      ])
      applyCurrentPositionRejections([])
      applyTrackingSnapshot({
        devices: [],
        positions: [],
        breadcrumbs: [],
      })
    })

    await expect(page.getByTestId('current-position-ingest-warning')).toHaveCount(0)
    await expect(page.getByTestId('fix-time-unverified-warning')).toHaveCount(0)
  })

  test('keeps conflict and degraded evidence warnings visible while current positions stay live [DON-268]', async ({ page }) => {
    await page.evaluate(async () => {
      const [{ applyTrackingSnapshot, applyTrackingStatus }, { applyIngestEvidenceHealth }] = await Promise.all([
        import('/src/features/tracking/tracking-store.ts'),
        import('/src/features/tracking/ingest-health-store.ts'),
      ])
      applyTrackingSnapshot({ devices: [], positions: [], breadcrumbs: [] })
      // Positions are only "live" while the feed is online [DON-375].
      applyTrackingStatus({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date().toISOString(), warning: null })
      applyIngestEvidenceHealth({
        state: 'degraded', reason: 'ledger_projection_failed', pendingCount: 1,
        corruptCount: 0, conflictCount: 1, rejectedCount: 0,
        affectedDeviceCount: 1, conflictDeviceIds: ['alpha'],
      })
    })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText('Current positions remain live')
    await expect(page.getByTestId('position-conflict-warning')).toContainText('marker may still show a conflicting fix')

    // The same warning must not call positions live once tracking is not connected [DON-375].
    await page.evaluate(async () => {
      const { applyTrackingStatus } = await import('/src/features/tracking/tracking-store.ts')
      applyTrackingStatus({ mode: 'idle', consecutiveFailures: 0, recovered: false, lastSuccessAt: null,
        warning: 'Tracking auto-connect is off. Use Save, Connect & Close to start live tracking.', warningCodes: ['tracking_not_configured'] })
    })
    await expect(page.getByTestId('ingest-evidence-health-warning')).toContainText('Current positions are not live')
    await expect(page.getByTestId('ingest-evidence-health-warning')).not.toContainText('remain live')
  })
})
