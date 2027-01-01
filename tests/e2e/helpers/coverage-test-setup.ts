import { expect, type Page } from '@playwright/test'

import { openMissionSections } from './mission-sections'
import { openParticipantPickers } from './workspace-panels'

/** Creates the deterministic participant, outing, and Unassigned coverage scenario. */
export async function seedCoverageMission(page: Page, includeLine = false, includeOutsideLine = false): Promise<void> {
  await page.goto('/?missionHarness=1&missionModel=1&coverage=1')
  await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForSelector('canvas', { timeout: 20_000 })
  await page.evaluate(async () => {
    await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
      groups: [],
      devices: [
        device('alpha', 'Alpha Team'),
        device('bravo', 'Bravo Team'),
        device('discovery-only', 'Discovery Only'),
      ],
    })

    function device(deviceId: string, name: string) {
      return {
        device_id: deviceId,
        name,
        status: 'online' as const,
        last_seen: new Date().toISOString(),
        unique_id: `imei-${deviceId}`,
        category: null,
        group_id: null,
      }
    }
  })
  await openParticipantPickers(page)
  await page.getByTestId('participant-device-picker').getByText('Alpha Team', { exact: true }).click()
  await page.getByTestId('participant-device-picker').getByText('Bravo Team', { exact: true }).click()
  await page.getByTestId('mission-name-input').fill('Complete Coverage Mission')
  await page.getByTestId('mission-offset-input').fill('2')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await completeParticipantBackfill(page)

  await injectCoverageSnapshot(page, 'unassigned', -60, includeOutsideLine)
  await openMissionSections(page, ['outings'])
  await page.getByTestId('outing-label-input').fill('Ridge sweep')
  await page.getByTestId('outing-start-btn').click()
  await expect(page.getByTestId('active-outing-label')).toContainText('Ridge sweep')
  await injectCoverageSnapshot(page, 'outing', 0, includeLine)
}

/** Completes the worker-owned participant-history prerequisite for coverage-only scenarios. */
async function completeParticipantBackfill(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const [{ getBrowserHarnessStore }, { useCoverageStore }, { useParticipantStore }] = await Promise.all([
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/tracking/coverage-store.ts'),
      import('/src/features/participants/participant-store.ts'),
    ])
    const store = getBrowserHarnessStore()
    const missionId = window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null
    if (missionId === null) throw new Error('Coverage test mission is unavailable.')
    const checkpoints = await store.listParticipantBackfillCheckpoints(missionId)
    await Promise.all(checkpoints.map((checkpoint) =>
      store.upsertParticipantBackfillCheckpoint({
        mission_id: checkpoint.mission_id,
        traccar_device_id: checkpoint.traccar_device_id,
        window_from: checkpoint.window_from,
        window_to: checkpoint.window_to,
        reconciled_until: checkpoint.window_to,
        completed: true,
      })))
    // The app refreshes its list after each download; this writes past that.
    await useParticipantStore.getState().controller?.refreshBackfillCheckpoints(missionId)
    await useCoverageStore.getState().controller?.refresh()
  })
}

async function injectCoverageSnapshot(
  page: Page,
  identity: string,
  offsetMinutes: number,
  includeLine = false,
): Promise<void> {
  await page.evaluate(async ({ identity, offsetMinutes, includeLine }) => {
    const timestamp = new Date(Date.now() + offsetMinutes * 60_000).toISOString()
    const devices = [
      device('alpha', 'Alpha Team'),
      device('bravo', 'Bravo Team'),
      device('discovery-only', 'Discovery Only'),
    ]
    const positions = devices.map((device, index) => ({
      id: `${identity}-${device.device_id}`,
      device_id: device.device_id,
      lat: 52.01 + index * 0.002,
      lon: -9.74 - index * 0.002,
      altitude: null,
      speed: null,
      battery: null,
      accuracy: null,
      timestamp,
      source: 'traccar',
      data_origin: 'live' as const,
      cache_age_seconds: null,
      device_cache_stale: false,
    }))
    const next = includeLine ? positions.map((fix) => ({
      ...fix, id: 'later-' + fix.id, lat: fix.lat + (identity === 'unassigned' ? -0.001 : 0.001),
      timestamp: new Date(Date.parse(fix.timestamp) + 10_000).toISOString(),
    })) : []
    const breadcrumbs = [...positions, ...next]
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices,
      positions: includeLine ? next : positions,
      breadcrumbs,
      rawBreadcrumbsForPersistence: breadcrumbs,
    })

    function device(deviceId: string, name: string) {
      return {
        device_id: deviceId,
        name,
        status: 'online' as const,
        last_seen: timestamp,
        unique_id: `imei-${deviceId}`,
        category: null,
        group_id: null,
      }
    }
  }, { identity, offsetMinutes, includeLine })
}
