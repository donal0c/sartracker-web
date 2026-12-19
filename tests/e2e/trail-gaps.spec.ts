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
      data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false, timestamp_source: 'fix' as const,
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
  let releaseRead!: () => void
  let readGate: Promise<void>
  await page.exposeFunction('waitForRead', () => readGate)
  for (const scope of ['participants', 'outings']) {
    const rejected = await page.evaluate(async scope => {
      if (scope === 'participants') {
        const { useParticipantStore } = await import('/src/features/participants/participant-store.ts')
        await useParticipantStore.getState().controller!.addParticipant({
          kind: 'device', ref: 'alpha', effective_from: new Date(Date.now() - 60_000).toISOString(),
          confirmed_by: 'Operator',
        })
        const { changeNotices, error } = useParticipantStore.getState()
        if (error !== null) throw new Error(`Rejected add left a participant read error: ${error}`)
        return changeNotices.at(-1)
      }
      const { useOutingStore } = await import('/src/features/outings/outing-store.ts')
      const { outings, controller } = useOutingStore.getState()
      await controller!.endOuting(outings[0]!.id, outings[0]!.started_at)
      return useOutingStore.getState().mutationError
    }, scope)
    expect(rejected).toContain(scope === 'participants' ? 'already active' : 'after its start')
    await expect(page.getByTestId('ws-tracking-headline')).not.toContainText('Live trails unavailable')
    await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
    const reload = (fail?: 'list' | 'count') => page.evaluate(async ({ scope, fail }) => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const { useParticipantStore } = await import('/src/features/participants/participant-store.ts')
      const { useOutingStore } = await import('/src/features/outings/outing-store.ts')
      const store = getBrowserHarnessStore()
      const { activeMissionId, controller } = scope === 'participants'
        ? useParticipantStore.getState() : useOutingStore.getState()
      const key = scope === 'participants' ? 'listGroupMembershipEvents'
        : fail === 'count' ? 'readOutingFixSummary' : 'listOutings'
      const read = store[key]
      if (fail) Object.assign(store, { [key]: async () => {
        await (window as Window & { waitForRead: () => Promise<void> }).waitForRead()
        throw new Error(fail === 'count' ? 'Count failed' : 'Boundary read failed')
      } })
      try {
        await controller!.refreshMission(activeMissionId)
        return scope === 'participants' ? useParticipantStore.getState().error : useOutingStore.getState().error
      } finally {
        Object.assign(store, { [key]: read })
      }
    }, { scope, fail })
    readGate = new Promise(resolve => { releaseRead = resolve })
    const list = reload('list')
    await expect(page.getByTestId('ws-tracking-headline')).toContainText('Loading trails')
    await expect.poll(probe).toEqual({ live: false, history: true, solid: false })
    releaseRead()
    expect(await list).toBe('Boundary read failed')
    await expect(page.getByTestId('ws-tracking-headline')).toContainText('Live trails unavailable')
    await expect.poll(probe).toEqual({ live: false, history: true, solid: false })
    if (scope === 'outings') {
      // Reload the real list, holding only the worker's independent fix count.
      readGate = new Promise(resolve => { releaseRead = resolve })
      const count = reload('count')
      await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
      releaseRead()
      expect(await count).toBeNull()
      await expect.poll(() => page.evaluate(async () => {
        const { useOutingStore } = await import('/src/features/outings/outing-store.ts')
        return useOutingStore.getState().summaryError
      })).toBe('Count failed')
      await expect(page.getByTestId('ws-tracking-headline')).not.toContainText('Live trails unavailable')
      await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
    }
    expect(await reload()).toBeNull()
    if (scope === 'participants') {
      const notice = page.getByTestId('participant-change-notice')
      await expect(notice).toBeVisible()
      await expect(notice).toContainText(/add.*alpha.*already active/i)
      await expect(page.getByTestId('participant-error')).toHaveCount(0)
    }
    await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
  }
  // A participant read error opens Mission so the operator can investigate.
  await openWorkspacePanel(page, 'tracking')
  await page.getByTestId('coverage-inspect-exact-fixes').click()
  await expect.poll(probe).toEqual({ live: false, history: false, solid: false })
  await page.getByTestId('coverage-show-line').click()
  await expect.poll(probe).toEqual({ live: true, history: true, solid: false })
  await page.evaluate(async () => {
    const { useMissionStore } = await import('/src/features/mission/mission-store.ts')
    useMissionStore.setState({
      phase: 'recovery', recoverableMission: useMissionStore.getState().currentMission, currentMission: null,
    })
  })
  await expect.poll(async () => (await probe())?.live).toBe(false)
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
