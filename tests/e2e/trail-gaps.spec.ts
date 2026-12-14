import { expect, test } from '@playwright/test'
import { readTrailGap } from '../../scripts/team-smoke/lib/trail-gap.mjs'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'
import { seedCoverageMission } from './helpers/coverage-test-setup'

test('switches real gap geometry in both map layers without a solid underlay [DON-400]', async ({ page }, testInfo) => {
  await seedCoverageMission(page)
  const middle = { lon: -9.733, lat: 52.01 }
  await page.evaluate(async ({ lon, lat }) => {
    const now = Date.now()
    const breadcrumbs = [-50, -30].map((minute, i) => ({
      id: 'gap-' + minute, device_id: 'alpha', lon: lon + (i ? 0.007 : -0.007), lat,
      timestamp: new Date(now + minute * 60_000).toISOString(),
      altitude: null, speed: null, battery: null, accuracy: null, source: 'traccar',
      data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
    }))
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
      devices: [{ device_id: 'alpha', name: 'Alpha Team', status: 'online',
        last_seen: new Date(now).toISOString(), unique_id: null, category: null }],
      positions: [breadcrumbs[1]!], breadcrumbs, rawBreadcrumbsForPersistence: breadcrumbs,
    })
    window.__SARTRACKER_MAP__!.jumpTo({ center: [lon, lat], zoom: 15 })
  }, middle)
  await openWorkspacePanel(page, 'tracking')
  const probe = () => page.evaluate(readTrailGap, middle)
  await expect.poll(probe, { timeout: 15_000 }).toEqual({ live: true, history: true, solid: false })
  await page.screenshot({ path: testInfo.outputPath('trail-both.png') })
  for (const scope of ['participants', 'outings']) {
    const setLoading = (loading: boolean) => page.evaluate(async ({ scope, loading }) => {
      if (scope === 'participants') {
        const { useParticipantStore } = await import('/src/features/participants/participant-store.ts')
        useParticipantStore.setState({ loading })
      } else {
        const { useOutingStore } = await import('/src/features/outings/outing-store.ts')
        useOutingStore.setState({ loading })
      }
    }, { scope, loading })
    await setLoading(true)
    await expect.poll(probe).toEqual({ live: false, history: true, solid: false })
    await setLoading(false)
    await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
  }
  await page.getByTestId('coverage-inspect-exact-fixes').click()
  await expect.poll(probe).toEqual({ live: false, history: false, solid: false })
  await page.getByTestId('coverage-show-line').click()
  await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
})

test('marks an unknown path in line mode and replaces it on backfill [DON-400]', async ({ page }, testInfo) => {
  await page.goto('/?missionHarness=1')
  await page.waitForSelector('canvas')
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Gap test')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  const middle = { lon: -9.74, lat: 52 }
  const draw = (minutes: number[]) => page.evaluate(async times => {
    const { applyTrackingSnapshot } = await import('/src/features/tracking/tracking-store.ts')
    const breadcrumbs = times.map(minute => ({
      id: String(minute), device_id: 'alpha', lon: -9.74 + (minute - 10) * 0.0007, lat: 52,
      timestamp: new Date(Date.UTC(2026, 8, 1, 10, minute)).toISOString(),
      altitude: null, speed: null, battery: null, accuracy: null, source: 'traccar',
      data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
    }))
    applyTrackingSnapshot({ devices: [], positions: [], breadcrumbs })
  }, minutes)
  const mode = (value: 'line' | 'dots') => page.evaluate(async next => {
    const { useTrackingStyleStore } = await import('/src/features/tracking/tracking-style-store.ts')
    useTrackingStyleStore.getState().setBreadcrumbTrailMode(next)
  }, value)
  const probe = () => page.evaluate(readTrailGap, middle)
  await draw([-6, 0, 20, 26])
  await page.evaluate(({ lon, lat }) => window.__SARTRACKER_MAP__!.jumpTo({ center: [lon, lat], zoom: 15 }), middle)
  await expect.poll(probe, { timeout: 15_000 }).toEqual({ live: true, history: false, solid: false })
  await page.screenshot({ path: testInfo.outputPath('trail-gap.png') })
  await mode('dots')
  await expect.poll(probe).toEqual({ live: false, history: false, solid: false })
  await mode('line')
  await expect.poll(probe).toEqual({ live: true, history: false, solid: false })
  await draw([-6, 0, 10, 20, 26])
  await expect.poll(probe).toEqual({ live: false, history: false, solid: true })
})
