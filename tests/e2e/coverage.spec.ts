import { expect, test, type Page } from '@playwright/test'
import { hideFirstOuting } from '../../scripts/team-smoke/checks/team-mission.mjs'
import { seedCoverageMission as seedMission } from './helpers/coverage-test-setup'
import { expandAllLayers } from './helpers/layers'
import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

/** Seeds the coverage mission, then opens Tracking, where the history status now lives (DON-341). */
async function seedCoverageMission(page: Page): Promise<void> {
  await seedMission(page)
  await openWorkspacePanel(page, 'tracking')
}

/** Read the rendered features so a saved tick alone cannot pass a map check. */
function renderedTracks(page: Page) {
  return page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__!
    if (!map.loaded()) return null
    const ids = map.getStyle().layers.map(({ id }) => id)
    const devices = (pattern: RegExp) => [...new Set(map.queryRenderedFeatures({
      layers: ids.filter((id) => pattern.test(id)),
    }).map(({ properties }) => properties.device_id ?? properties.deviceId))].sort()
    return {
      history: devices(/^coverage-/u),
      historyLines: devices(/^coverage-.*-line$/u),
      lines: devices(/^tracking-breadcrumbs-(?!dots)/u),
      dots: devices(/^tracking-breadcrumbs-dots/u),
    }
  })
}

test.describe('complete mission-history coverage [DON-275]', () => {
  test('search days narrow trails on the map without removing people or outside fixes [DON-100]', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1180, height: 760 })
    await seedMission(page, true, true)
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown')
    await openWorkspacePanel(page, 'layers')
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.741, 52.011], zoom: 14 }) })
    const both = ['alpha', 'bravo']
    const drawn = () => page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__!
      if (!map.loaded()) return null
      const layers = map.getStyle().layers.map(l => l.id).filter(id => /^coverage-.*-line$/u.test(id))
      const rows = map.queryRenderedFeatures({ layers })
      const ids = (kind: string) => [...new Set(rows.filter(f => f.properties.period_kind === kind).map(f => f.properties.device_id))].sort()
      return { named: ids('outing'), outside: ids('unassigned') }
    })
    await expect.poll(drawn).toEqual({ named: both, outside: both })
    const panel = page.getByTestId('search-days')
    await panel.getByRole('button', { name: /Trackers/u }).click()
    await panel.getByLabel(/Ridge sweep · Alpha Team/u).uncheck()
    await expect(page.getByTestId('ws-days-filtered')).toBeInViewport()
    await expect.poll(drawn).toEqual({ named: ['bravo'], outside: both })
    await expect.poll(() => renderedTracks(page)).toMatchObject({ lines: ['bravo'] })
    await page.screenshot({ path: testInfo.outputPath('day-selected.png') })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All selected history shown')
    await openWorkspacePanel(page, 'layers')
    await panel.getByLabel('Ridge sweep', { exact: true }).click()
    await panel.getByLabel('Ridge sweep', { exact: true }).uncheck()
    await expect.poll(drawn).toEqual({ named: [], outside: both })
    await expect.poll(() => renderedTracks(page)).toMatchObject({ lines: [] })
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('breadcrumb-mode-dots').click()
    await page.keyboard.press('Escape')
    await openWorkspacePanel(page, 'layers')
    const points = () => page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__!
      if (!map.loaded()) return null
      const ids = (layer: string) => [...new Set(map.queryRenderedFeatures(map.project([-9.74, 52.011]),
        { layers: [layer] }).map(f => f.properties.deviceId))]
      return { people: ids('tracking-devices-circle'), dots: ids('tracking-breadcrumbs-dots') }
    })
    await expect.poll(() => renderedTracks(page)).toMatchObject({ dots: both })
    await expect.poll(points).toEqual({ people: ['alpha'], dots: [] })
    await panel.getByRole('button', { name: 'Show all days' }).click()
    await expect(page.getByTestId('ws-days-filtered')).toHaveCount(0)
    await expect.poll(points).toEqual({ people: ['alpha'], dots: ['alpha'] })
  })

  test('guides operators from an outing to personal and display choices [DON-413]', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 680 })
    await seedMission(page, true)
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown')
    await openWorkspacePanel(page, 'layers')
    const help = page.getByTestId('layer-tracking-guidance')
    await expect(help).toBeInViewport({ ratio: 1 })
    await expect(help).toContainText(/People.*Location.*Trail/u)
    await expect(help).toContainText('All devices → Breadcrumb Display')
    await expect(help).toContainText(/Earlier tracks.*outing.*purple history line/iu)
    await expect(page.getByTestId('layer-row-group-tracking')).toHaveCount(0)
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.741, 52.011], zoom: 14 }) })
    const both = ['alpha', 'bravo']
    const drawn = () => renderedTracks(page)
    await expect.poll(drawn).toMatchObject({ historyLines: both, lines: both })
    const outing = await hideFirstOuting(page)
    await expect.poll(drawn).toMatchObject({ historyLines: [], lines: both })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('1 outing omitted')
    await openWorkspacePanel(page, 'people')
    await expect(page.getByTestId('ws-all-positions')).toBeChecked()
    await expect(page.getByTestId('ws-all-trails')).toBeChecked()
    await expect(page.getByTestId('ws-position-alpha')).toBeChecked()
    await expect(page.getByTestId('ws-trail-alpha')).toBeChecked()
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('breadcrumb-mode-dots').click()
    await page.keyboard.press('Escape')
    await openWorkspacePanel(page, 'layers')
    await expect(help).toContainText('Breadcrumb dots')
    await expect(help).toContainText('Solid line')
    await expect.poll(drawn).toMatchObject({ history: [], lines: [], dots: both })
    await openWorkspacePanel(page, 'tracking')
    await page.getByTestId('coverage-show-line').click()
    await openWorkspacePanel(page, 'layers')
    await expect(outing).toBeVisible()
    await expect(outing).not.toBeChecked()
    await expect.poll(drawn).toMatchObject({ historyLines: [], lines: both, dots: [] })
    await outing.check()
    await expect.poll(drawn).toMatchObject({ historyLines: both, lines: both })
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown')
  })

  test('dots hide history and preserve separate history and live choices through a failed read [DON-409]', async ({ page }) => {
    await seedMission(page, true)
    await openWorkspacePanel(page, 'tracking')
    const panel = page.getByTestId('coverage-status-panel')
    await expect(panel).toContainText('All mission history shown')
    const errors: string[] = []
    await page.exposeFunction('recordModeError', (message: string) => errors.push(message))
    await page.evaluate(async () => {
      const map = window.__SARTRACKER_MAP__!
      map.on('error', ({ error }) => (window as Window & { recordModeError: (message: string) => void }).recordModeError(error.message))
      map.jumpTo({ center: [-9.741, 52.011], zoom: 14 })
    })
    const drawn = () => renderedTracks(page)
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    await page.getByTestId('layer-visibility-feature-coverage-device-alpha').uncheck()
    await openWorkspacePanel(page, 'tracking')
    await expect(panel).toContainText('1 device omitted')
    const lineMode = { history: ['bravo'], historyLines: ['bravo'], lines: ['alpha', 'bravo'], dots: [] }
    await expect.poll(drawn, { timeout: 15_000 }).toEqual(lineMode)
    await page.getByTestId('coverage-inspect-exact-fixes').click()
    await expect(panel).toContainText('History lines are hidden')
    await expect.poll(drawn).toEqual({ history: [], historyLines: [], lines: [], dots: ['alpha', 'bravo'] })
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-all-trails').uncheck()
    await expect.poll(drawn).toEqual({ history: [], historyLines: [], lines: [], dots: [] })
    await openWorkspacePanel(page, 'tracking')
    await page.getByTestId('coverage-show-line').click()
    await expect.poll(drawn).toEqual({ ...lineMode, lines: [] })
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-all-trails').check()
    await openWorkspacePanel(page, 'tracking')
    await expect.poll(drawn).toEqual(lineMode)
    await page.evaluate(async () => {
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      useTrackingStore.getState().applyStatus({
        mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date().toISOString(), warning: null,
      })
      Object.assign(getBrowserHarnessStore(), { listExactBreadcrumbDotPage: async () => { throw new Error('test read failed') } })
    })
    await page.getByTestId('coverage-inspect-exact-fixes').click()
    await expect(page.getByTestId('exact-breadcrumb-dots-unavailable')).toBeVisible()
    await openWorkspacePanel(page, 'people')
    await expect(page.getByTestId('ws-tracking-headline')).toContainText('Dots unavailable')
    await page.getByTestId('coverage-attention-indicator').click()
    await expect(page.getByTestId('ws-tracking-advice')).toContainText('Show solid line')
    await expect.poll(drawn).toEqual({ history: [], historyLines: [], lines: [], dots: [] })
    await page.getByTestId('coverage-show-line').click()
    await expect.poll(drawn).toEqual(lineMode)
    expect(errors).toEqual([])
  })

  test('restores dots and a hidden live trail after resuming the mission [DON-409]', async ({ page }) => {
    await seedMission(page, true)
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-trail-alpha').uncheck()
    await openWorkspacePanel(page, 'tracking')
    await page.getByTestId('coverage-inspect-exact-fixes').click()
    await expect(page.getByTestId('exact-breadcrumb-dots-hidden-trails')).toBeVisible()
    await page.reload()
    await page.getByTestId('start-screen-resume-btn').click()
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('exact-breadcrumb-dots-hidden-trails')).toBeVisible()
    await page.waitForFunction(() => !!window.__SARTRACKER_MAP__?.getLayer('tracking-breadcrumbs-dots'))
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.741, 52.011], zoom: 14 }) })
    await expect.poll(() => page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__!
      if (!map.loaded()) return null
      const layers = map.getStyle().layers.map(({ id }) => id).filter((id) => /^(tracking-breadcrumbs-|coverage-)/u.test(id))
      return [...new Set(map.queryRenderedFeatures({ layers }).map((feature) =>
        [feature.layer.id, feature.properties.deviceId].join('/')))]
    })).toEqual(['tracking-breadcrumbs-dots/bravo'])
  })

  test('keeps renderer failure visible during live changes and recovers promptly [DON-325]', async ({ page }, testInfo) => {
    await page.clock.install()
    await page.setViewportSize({ width: 1440, height: 1000 })
    await seedCoverageMission(page)
    const panel = page.getByTestId('coverage-status-panel')
    await expect(panel).toContainText('All mission history shown')
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000))
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useCoverageStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/tracking/coverage-store.ts'),
      ])
      const { controller, state } = useCoverageStore.getState()
      if (controller === null || state.status !== 'complete' || state.tileCatalog === null) {
        throw new Error('Expected displayed and attested coverage.')
      }
      const period = state.tileCatalog.periods[0]
      if (period === undefined) throw new Error('Expected a coverage period.')
      controller.notifyRendererFailure({
        missionId: state.missionId, periodKey: period.periodKey,
        revisionDigest: period.revisionDigest,
        ...(state.tileCatalog.activationId === undefined ? {} : { activationId: state.tileCatalog.activationId }),
        message: 'Coverage tile could not be decoded.',
      })
      const store = getBrowserHarnessStore()
      await store.addPositionsBulk({ mission_id: state.missionId, positions: [{
        source_position_id: 'don325-recovery-live-fix', device_id: 'alpha',
        lat: 52.012, lon: -9.741, timestamp: new Date().toISOString(), timestamp_source: 'fix',
      }] })
      const manifest = await store.readCoverageManifest(state.missionId)
      await controller.notifyChanged(state.missionId, manifest.changeSeq)
    })
    await expect(page.getByTestId('coverage-error')).toBeVisible()
    await expect(page.getByTestId('coverage-partial')).toHaveCount(0)
    await expect(panel).not.toContainText('All mission history shown')
    await panel.screenshot({ path: testInfo.outputPath('coverage-error-during-live-change.png') })
    await page.clock.runFor(249)
    await expect(page.getByTestId('coverage-error')).toBeVisible()
    await page.clock.runFor(1001)
    await expect(panel).toContainText('All mission history shown')
    await expect(page.getByTestId('coverage-error')).toHaveCount(0)
    await panel.screenshot({ path: testInfo.outputPath('coverage-prompt-renderer-recovery.png') })
  })

  test('coalesces new saved fixes and verifies Complete after ingest goes quiet [DON-325]', async ({ page }, testInfo) => {
    await page.clock.install()
    await page.setViewportSize({ width: 1440, height: 1000 })
    await seedCoverageMission(page)
    const panel = page.getByTestId('coverage-status-panel')
    await expect(panel).toContainText('All mission history shown')
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useCoverageStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/tracking/coverage-store.ts'),
      ])
      const store = getBrowserHarnessStore()
      const { controller, state } = useCoverageStore.getState()
      if (controller === null || state.status !== 'complete') throw new Error('Expected attested initial coverage.')
      const original = store.readCoverageManifest
      sessionStorage.setItem('don325-manifest-reads', '0')
      Object.defineProperty(store, 'readCoverageManifest', { configurable: true, value: async (missionId: string) => {
        sessionStorage.setItem('don325-manifest-reads', String(Number(sessionStorage.getItem('don325-manifest-reads')) + 1))
        return original(missionId)
      } })
      for (let index = 1; index <= 20; index += 1) {
        await store.addPositionsBulk({ mission_id: state.missionId, positions: [{
          source_position_id: `don325-new-${index}`, device_id: 'alpha',
          lat: 52.011 + index * 0.0001, lon: -9.741,
          timestamp: new Date(Date.now() + index * 1000).toISOString(), timestamp_source: 'fix',
        }] })
        await controller.notifyChanged(state.missionId, state.changeSeq + index)
      }
    })
    // DON-338 REN-2: new fixes while history is drawn read as updating, not as incomplete.
    await expect(page.getByTestId('coverage-updating')).toBeVisible()
    await expect(page.getByTestId('coverage-partial')).toHaveCount(0)
    await expect(panel).not.toContainText('History incomplete')
    await expect(panel).not.toContainText('All mission history shown')
    expect(await page.evaluate(() => sessionStorage.getItem('don325-manifest-reads'))).toBe('0')
    await panel.screenshot({ path: testInfo.outputPath('coverage-background-partial.png') })

    await page.clock.fastForward(30_001)

    await expect(panel).toContainText('All mission history shown')
    expect(await page.evaluate(() => sessionStorage.getItem('don325-manifest-reads'))).toBe('2')
    await panel.screenshot({ path: testInfo.outputPath('coverage-background-complete.png') })
  })

  test('a moving coverage revision reads as updating and catches up on its own [DON-254] [DON-338]', async ({ page }) => {
    await page.clock.install()
    await page.setViewportSize({ width: 1440, height: 1000 })
    await seedCoverageMission(page)
    const panel = page.getByTestId('coverage-status-panel')
    await expect(panel).toContainText('All mission history shown')
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useCoverageStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/tracking/coverage-store.ts'),
      ])
      const store = getBrowserHarnessStore()
      const original = store.readCoverageManifest
      Object.defineProperty(store, 'readCoverageManifest', { configurable: true, value: async () => {
        Object.defineProperty(store, 'readCoverageManifest', { configurable: true, value: original })
        throw new Error('coverage-revision-moved: Coverage inventory changed while loading history.')
      } })
      await useCoverageStore.getState().controller?.refresh()
    })
    await expect(page.getByTestId('coverage-updating')).toBeVisible()
    await expect(page.getByTestId('coverage-partial')).toHaveCount(0)
    await expect(page.getByTestId('coverage-error')).toHaveCount(0)
    await expect(page.getByTestId('coverage-retry')).toHaveCount(0)
    await expect(panel).not.toContainText('All mission history shown')
    await panel.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await panel.screenshot({ path: 'tmp/native-runtime-repair/claude-coverage-partial.png' })
    await page.clock.fastForward(30_001)
    await expect(panel).toContainText('All mission history shown')
    await panel.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await panel.screenshot({ path: 'tmp/native-runtime-repair/claude-coverage-recovered.png' })
  })

  test('AUD-14 uses structured completeness state instead of connection-warning wording', async ({ page }) => {
    await seedCoverageMission(page)
    const panel = page.getByTestId('coverage-status-panel')
    await expect(panel).toContainText('All mission history shown')
    await page.evaluate(async () => {
      const { useCoverageStore, applyCoverageState } = await import('/src/features/tracking/coverage-store.ts')
      const coverage = useCoverageStore.getState().state
      if (coverage.status === 'inactive') throw new Error('Expected loaded coverage')
      applyCoverageState({ ...coverage, status: 'partial', blockers: ['history_reconciliation_incomplete'] })
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      const state = useTrackingStore.getState()
      state.applyStatus({ ...state.status, warning: 'Breadcrumb history incomplete for Alpha; retrying while current fixes remain live.' })
    })
    await expect(panel).toContainText('Saved history has not been reconciled')
    await expect(panel).not.toContainText('All mission history shown')
    // The old Tracking counters are not in the new Tracking panel; read the live snapshot they showed.
    await expect.poll(() => readLiveTrackingCounts(page)).toEqual({ devices: 2, fixes: 2 })
    await page.evaluate(async () => {
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      const state = useTrackingStore.getState()
      state.applyStatus({ ...state.status, warning: null })
    })
    await expect(panel).not.toContainText('All mission history shown')
    await page.evaluate(async () => {
      const { useCoverageStore, applyCoverageState } = await import('/src/features/tracking/coverage-store.ts')
      const coverage = useCoverageStore.getState().state
      if (coverage.status === 'inactive') throw new Error('Expected loaded coverage')
      applyCoverageState({ ...coverage, status: 'complete', blockers: [] })
    })
    await expect(panel).toContainText('All mission history shown')
  })
  test('live Breadcrumbs visibility does not hide Mission History or change its checked participants', async ({ page }) => {
    await seedCoverageMission(page)
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown')
    const before = await readCoverageLayerFilters(page)
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    // Live Tracking visibility moved to People: Trail is the old Breadcrumbs layer,
    // and Location plus Trail together are the old Tracking group (DON-341).
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-all-trails').uncheck()
    await openWorkspacePanel(page, 'layers')
    await expect(page.getByTestId('layer-visibility-feature-coverage-device-alpha')).toBeChecked()
    await expect(page.getByTestId('layer-visibility-feature-coverage-device-bravo')).toBeChecked()
    expect(await readCoverageLayerFilters(page)).toEqual(before)
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-all-positions').uncheck()
    expect(await readCoverageLayerFilters(page)).toEqual(before)
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown')
  })
  test('shows all mission history by default and keeps live positions independent of omissions', async ({ page }) => {
    await seedCoverageMission(page)

    const coverageStatus = page.getByTestId('coverage-status-panel')
    await expect(coverageStatus).toContainText('All mission history shown')
    await expect(coverageStatus).not.toContainText('History incomplete')

    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    // The Layers panel calls Mission History "Earlier tracks" (DON-341).
    await expect(page.getByTestId('layer-row-group-coverage')).toContainText('Earlier tracks')
    await expect(page.getByTestId('layer-row-feature-coverage-device-alpha')).toBeVisible()
    await expect(page.getByTestId('layer-row-feature-coverage-device-discovery-only')).toHaveCount(0)
    await expect(page.getByTestId('layer-row-feature-coverage-period-unassigned-00'))
      .toContainText('Outside outings')

    const trackingFilterBefore = await readMapLayerFilter(page, 'tracking-devices-circle')
    await page.getByTestId('layer-visibility-feature-coverage-device-alpha').click()

    await openWorkspacePanel(page, 'tracking')
    await expect(coverageStatus).toContainText('All selected history shown')
    await expect(coverageStatus).toContainText('1 device omitted')
    const trackingFilterAfter = await readMapLayerFilter(page, 'tracking-devices-circle')
    expect(trackingFilterAfter).toEqual(trackingFilterBefore)
    expect(JSON.stringify(await readCoverageLayerFilters(page))).toContain('alpha')
    // The old Tracking counters are not in the new Tracking panel; read the live snapshot they showed.
    await expect.poll(() => readLiveTrackingCounts(page)).toEqual({ devices: 2, fixes: 2 })

    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-visibility-feature-coverage-period-unassigned-00').click()
    await openWorkspacePanel(page, 'tracking')
    await expect(coverageStatus).toContainText('1 device, Outside outings omitted')

    await openWorkspacePanel(page, 'layers')
    await page.locator(
      '[data-testid^="layer-visibility-feature-coverage-period-outing-00"]',
    ).first().click()
    await openWorkspacePanel(page, 'tracking')
    await expect(coverageStatus).toContainText(
      '1 device, 1 outing, Outside outings omitted',
    )
  })

  test('reports an honest decrease, retains partial coverage, retries, and resets delivery on reload', async ({ page }) => {
    test.setTimeout(60_000)
    await seedCoverageMission(page)
    const coverageStatus = page.getByTestId('coverage-status-panel')
    await expect(coverageStatus).toContainText('All mission history shown')
    const prior = await readCoverageNumbers(page)
    expect(prior.delivered).toBe(prior.total)

    await page.evaluate(async () => {
      window.sessionStorage.setItem('sartracker:browser-harness:coverage-delay-ms', '4000')
      const [{ getBrowserHarnessStore }, { useCoverageStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/tracking/coverage-store.ts'),
      ])
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      const missionId = state?.currentMissionId ?? null
      if (missionId === null) throw new Error('Coverage test mission is unavailable.')
      await getBrowserHarnessStore().addPosition({
        mission_id: missionId,
        source_position_id: 'late-alpha',
        device_id: 'alpha',
        lat: 52.018,
        lon: -9.748,
        timestamp: new Date().toISOString(),
        data_origin: 'live',
      })
      void useCoverageStore.getState().controller?.refresh()
    })

    await expect.poll(async () => (await readCoverageNumbers(page)).total, {
      timeout: 7_000,
    }).toBe(prior.total + 1)
    const decreased = await readCoverageNumbers(page)
    expect(decreased.delivered).toBeLessThan(prior.delivered)

    await page.evaluate(async () => {
      const { useCoverageStore } = await import('/src/features/tracking/coverage-store.ts')
      useCoverageStore.getState().controller?.cancel()
    })
    await expect(coverageStatus).toContainText('History incomplete — showing loaded coverage')
    // DON-338 REN-2: the count is what the map draws (the earlier line stays drawn).
    const cancelled = await readCoverageNumbers(page)
    expect(cancelled.drawn).toBeLessThan(cancelled.total)
    await expect(page.getByTestId('coverage-progress-text')).toHaveText(
      `${cancelled.drawn.toLocaleString('en-US')} of ${cancelled.total.toLocaleString('en-US')} fixes`,
    )

    await page.evaluate(() => {
      window.sessionStorage.removeItem('sartracker:browser-harness:coverage-delay-ms')
    })
    await page.getByTestId('coverage-retry').click()
    await expect(coverageStatus).toContainText('All mission history shown')

    await page.evaluate(() => {
      window.sessionStorage.setItem('sartracker:browser-harness:coverage-delay-ms', '4000')
    })
    await page.reload()
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 15_000 })
    await page.getByTestId('start-screen-resume-btn').click()
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('coverage-progress-text')).toHaveText(/^0 of \d+ fixes$/u)
    await page.evaluate(() => {
      window.sessionStorage.removeItem('sartracker:browser-harness:coverage-delay-ms')
    })
    await expect(page.getByTestId('coverage-status-panel')).toContainText(
      'All mission history shown',
      { timeout: 20_000 },
    )
  })

  test('reattaches complete mission history after a basemap style change', async ({ page }) => {
    await seedCoverageMission(page)
    await expect(page.getByTestId('coverage-status-panel')).toContainText(
      'All mission history shown',
    )
    await expect.poll(() => countCoverageLayers(page)).toBeGreaterThan(0)

    await page.getByTestId('basemap-menu-toggle').click()
    await page.getByTestId('basemap-btn-openstreetmap').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toContainText('OpenStreetMap')

    await expect.poll(() => countCoverageLayers(page), { timeout: 5_000 }).toBeGreaterThan(0)
    await expect(page.getByTestId('coverage-status-panel')).toContainText(
      'All mission history shown',
    )
  })

  test('leaves the existing browser surface unchanged while the coverage flag is off', async ({ page }) => {
    await page.goto('/?missionHarness=1&missionModel=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 15_000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Coverage Flag Off')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('coverage-status-panel')).toHaveCount(0)
    await openWorkspacePanel(page, 'layers')
    await expect(page.getByTestId('layer-row-group-coverage')).toHaveCount(0)
  })
})

/** The Devices and Fixes the old Tracking counters showed: the live snapshot, not mission history. */
async function readLiveTrackingCounts(page: Page): Promise<{ readonly devices: number; readonly fixes: number }> {
  return page.evaluate(async () => {
    const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
    const { snapshot } = useTrackingStore.getState()
    return { devices: snapshot.devices.length, fixes: snapshot.positions.length }
  })
}

async function readMapLayerFilter(page: Page, layerId: string): Promise<unknown> {
  return page.evaluate((id) => window.__SARTRACKER_MAP__?.getFilter(id) ?? null, layerId)
}

async function readCoverageLayerFilters(page: Page): Promise<readonly unknown[]> {
  return page.evaluate(() => {
    const map = window.__SARTRACKER_MAP__
    return map?.getStyle().layers
      .filter((layer) => layer.id.startsWith('coverage-'))
      .map((layer) => map.getFilter(layer.id)) ?? []
  })
}

async function countCoverageLayers(page: Page): Promise<number> {
  return page.evaluate(() => window.__SARTRACKER_MAP__?.getStyle().layers
    .filter((layer) => layer.id.startsWith('coverage-')).length ?? 0)
}

async function readCoverageNumbers(page: Page): Promise<{
  readonly delivered: number
  readonly drawn: number
  readonly total: number
}> {
  return page.evaluate(async () => {
    const { useCoverageStore } = await import('/src/features/tracking/coverage-store.ts')
    const state = useCoverageStore.getState().state
    if (state.status === 'inactive') throw new Error('Coverage state is inactive.')
    return {
      delivered: state.deliveredFixCount,
      drawn: state.drawnFixCount ?? state.deliveredFixCount,
      total: state.totalFixCount,
    }
  })
}
