/**
 * Batch 1: Critical visibility parity tests (LPV-240 through LPV-247)
 *
 * These tests verify that tree visibility toggles actually flow through
 * to the MapLibre filter state via the Zustand visibility store.
 *
 * The visibility store is the source of truth for all overlay hooks:
 * - use-map-overlays → hiddenDeviceIds, breadcrumbsVisible, markerTypeVisibility, hiddenMarkerIds
 * - use-map-drawing-overlays → drawingTypeVisibility, hiddenDrawingIds
 * - use-map-measurement-overlays → measurementsVisible
 *
 * If the visibility store does not update after a tree toggle, the map cannot change.
 */
import { expect, test, type Page } from '@playwright/test'
import { expandAllLayers } from './helpers/layers'
import { closeMissionPanel, openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

/** Everyone's Location and Trail in People, together the old Tracking group (DON-341). */
async function setAllTracking(page: Page, visible: boolean) {
  for (const id of ['ws-all-positions', 'ws-all-trails']) {
    await page.getByTestId(id).setChecked(visible)
    await expect(page.getByTestId(id)).toBeChecked({ checked: visible })
  }
}

async function waitForShell(page: Page) {
  const title = page.getByTestId('app-title')
  await title.waitFor({ state: 'visible', timeout: 10000 })
  await expect(title).toContainText('SAR Tracker')
  await page.waitForSelector('canvas', { timeout: 15000 })
}

/**
 * Reads the current visibility store state from the running app.
 *
 * This is a synchronous read — callers that have just triggered an async cycle
 * (cascade toggle, catalog refresh) should use `expect.poll(() => readVisibilityState(...))`
 * with a predicate, instead of relying on a fixed sleep, so the test waits for
 * the actual condition rather than a guessed propagation delay.
 */
async function readVisibilityState(page: Page) {
  return page.evaluate(async () => {
    const { useLayerVisibilityStore } = await import(
      '/src/features/layers/layer-visibility-store.ts'
    )
    const state = useLayerVisibilityStore.getState()
    return {
      hiddenDeviceIds: [...state.hiddenDeviceIds],
      hiddenBreadcrumbDeviceIds: [...state.hiddenBreadcrumbDeviceIds],
      hiddenMarkerIds: [...state.hiddenMarkerIds],
      hiddenDrawingIds: [...state.hiddenDrawingIds],
      groupVisibility: { ...state.groupVisibility },
      markerTypeVisibility: { ...state.markerTypeVisibility },
      drawingTypeVisibility: { ...state.drawingTypeVisibility },
      breadcrumbsVisible: state.breadcrumbsVisible,
      measurementsVisible: state.measurementsVisible,
      hydratedMissionId: state.hydratedMissionId,
    }
  })
}

async function readMapFilterState(page: Page) {
  return page.evaluate(() => {
    const map = (
      window as Window & {
        __SARTRACKER_MAP__?: {
          getFilter: (layerId: string) => unknown
        }
      }
    ).__SARTRACKER_MAP__

    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }

    const readFilter = (layerId: string) =>
      map.getLayer(layerId) === undefined ? null : (map.getFilter(layerId) ?? null)

    return {
      deviceCircle: readFilter('tracking-devices-circle'),
      deviceLabel: readFilter('tracking-devices-label'),
      breadcrumbLine: readFilter('tracking-breadcrumbs-line'),
      breadcrumbLoneFix: readFilter('tracking-breadcrumbs-lone-fix'),
      drawingLine: readFilter('mission-drawings-line'),
      drawingLabel: readFilter('mission-drawings-label'),
      clueMarkers: readFilter('mission-markers-symbol-clue'),
    }
  })
}

async function resyncTrackingSnapshot(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { applyTrackingSnapshot } = await import('/src/features/tracking/tracking-store.ts')
    applyTrackingSnapshot({
      devices: [
        {
          device_id: 'alpha',
          name: 'Alpha Team',
          status: 'online',
          last_seen: '2026-04-09T16:01:00.000Z',
          unique_id: null,
          category: null,
        },
        {
          device_id: 'bravo',
          name: 'Bravo Team',
          status: 'online',
          last_seen: '2026-04-09T15:51:00.000Z',
          unique_id: null,
          category: null,
        },
      ],
      positions: [
        {
          id: 'pos-alpha-resync',
          device_id: 'alpha',
          lat: 51.951,
          lon: -9.851,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T16:01:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
        {
          id: 'pos-bravo-resync',
          device_id: 'bravo',
          lat: 51.961,
          lon: -9.841,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:51:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
      breadcrumbs: [
        {
          id: 'bc-alpha-resync',
          device_id: 'alpha',
          lat: 51.946,
          lon: -9.856,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:56:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
        {
          id: 'bc-bravo-resync',
          device_id: 'bravo',
          lat: 51.956,
          lon: -9.846,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:46:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
    })
  })
}

/** Seeds a mission with tracking, markers, and drawings for visibility testing. */
async function seedVisibilityTestData(page: Page, retries = 2): Promise<void> {
  try {
    await page.evaluate(async () => {
    const [
      { applyTrackingSnapshot },
      { getBrowserHarnessStore },
      { applyDrawingRuntime },
      { applyMarkerRuntime },
    ] = await Promise.all([
      import('/src/features/tracking/tracking-store.ts'),
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/drawings/drawing-store.ts'),
      import('/src/features/markers/marker-store.ts'),
    ])

    const raw = window.sessionStorage.getItem('sartracker:browser-harness')
    if (raw === null) throw new Error('Harness state unavailable')
    const parsed = JSON.parse(raw) as { currentMissionId: string | null }
    const missionId = parsed.currentMissionId
    if (missionId === null) throw new Error('No active mission')

    // Seed 2 tracking devices
    applyTrackingSnapshot({
      devices: [
        {
          device_id: 'alpha',
          name: 'Alpha Team',
          status: 'online',
          last_seen: '2026-04-09T16:00:00.000Z',
          unique_id: null,
          category: null,
        },
        {
          device_id: 'bravo',
          name: 'Bravo Team',
          status: 'online',
          last_seen: '2026-04-09T15:50:00.000Z',
          unique_id: null,
          category: null,
        },
      ],
      positions: [
        {
          id: 'pos-alpha',
          device_id: 'alpha',
          lat: 51.95,
          lon: -9.85,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T16:00:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
        {
          id: 'pos-bravo',
          device_id: 'bravo',
          lat: 51.96,
          lon: -9.84,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:50:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
      breadcrumbs: [
        {
          id: 'bc-alpha-1',
          device_id: 'alpha',
          lat: 51.94,
          lon: -9.86,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:55:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
        {
          id: 'bc-bravo-1',
          device_id: 'bravo',
          lat: 51.955,
          lon: -9.845,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: '2026-04-09T15:45:00.000Z',
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
    })

    const harnessStore = getBrowserHarnessStore()

    // Seed markers: 1 clue, 1 hazard
    await harnessStore.upsertMarker({
      id: 'marker-clue-1',
      mission_id: missionId,
      type: 'clue',
      name: 'Boot Print',
      lat: 51.95,
      lon: -9.85,
      irish_grid_e: 480000,
      irish_grid_n: 580000,
      display_order: 1,
      clue_type: 'Footprint',
      confidence: 0.8,
    })
    await harnessStore.upsertMarker({
      id: 'marker-hazard-1',
      mission_id: missionId,
      type: 'hazard',
      name: 'Cliff Edge',
      lat: 51.96,
      lon: -9.84,
      irish_grid_e: 481000,
      irish_grid_n: 581000,
      display_order: 2,
      hazard_type: 'Cliff',
      hazard_severity: 'High',
    })

    // Seed drawings: 1 line, 1 range_ring
    await harnessStore.upsertDrawing({
      id: 'drawing-line-1',
      mission_id: missionId,
      type: 'line',
      name: 'Route Alpha',
      display_order: 1,
      geometry_json: JSON.stringify({
        type: 'LineString',
        coordinates: [
          [-9.86, 51.94],
          [-9.85, 51.95],
          [-9.84, 51.96],
        ],
      }),
    })
    await harnessStore.upsertDrawing({
      id: 'drawing-ring-1',
      mission_id: missionId,
      type: 'range_ring',
      name: 'IPP Rings',
      display_order: 2,
      geometry_json: JSON.stringify({
        type: 'Point',
        coordinates: [-9.85, 51.95],
      }),
      metadata_json: JSON.stringify({
        mode: 'manual',
        radii: [500, 1000, 2000],
      }),
    })

    applyMarkerRuntime({
      activeMissionId: missionId,
      markers: await harnessStore.listMarkers(missionId),
      loading: false,
      saving: false,
      error: null,
      dialog: null,
    })
    applyDrawingRuntime({
      activeMissionId: missionId,
      drawings: await harnessStore.listDrawings(missionId),
      loading: false,
      saving: false,
      error: null,
      activeTool: 'select',
      sketch: null,
      dialog: null,
      selectedDrawingId: null,
    })
  })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (retries > 0 && message.includes('Execution context was destroyed')) {
      await page.waitForLoadState('domcontentloaded')
      await seedVisibilityTestData(page, retries - 1)
      return
    }
    throw error
  }
}

test.describe('Batch 1: Critical visibility parity (LPV-240 to LPV-247)', () => {
  test('batch 2 global-off selected-on preserves independent current visibility', async ({ page }) => {
    // Live Tracking visibility is in People now (DON-341): Everyone's Trail is the
    // old Breadcrumbs layer, each person's Location and Trail are the old items.
    await openWorkspacePanel(page, 'people')
    const breadcrumbs = page.getByTestId('ws-all-trails')
    await breadcrumbs.uncheck()
    await page.getByTestId('ws-trail-alpha').check()
    await expect.poll(async () => (await readVisibilityState(page)).hiddenBreadcrumbDeviceIds).toEqual(['bravo'])
    await expect.poll(async () => (await readVisibilityState(page)).breadcrumbsVisible).toBe(true)
    await expect(breadcrumbs).toHaveJSProperty('indeterminate', true)
    expect((await readVisibilityState(page)).hiddenDeviceIds).toEqual([])
    await page.getByTestId('ws-trail-alpha').uncheck()
    await expect.poll(async () => (await readVisibilityState(page)).hiddenBreadcrumbDeviceIds.slice().sort()).toEqual(['alpha', 'bravo'])
    await breadcrumbs.check()
    await page.getByTestId('ws-trail-bravo').uncheck()
    await expect.poll(async () => (await readVisibilityState(page)).hiddenBreadcrumbDeviceIds).toEqual(['bravo'])
    await page.getByTestId('ws-all-positions').uncheck()
    await page.getByTestId('ws-position-alpha').check()
    await expect.poll(async () => (await readVisibilityState(page)).hiddenDeviceIds).toEqual(['bravo'])
    await expect(page.getByTestId('ws-all-positions')).toHaveJSProperty('indeterminate', true)
    // The hidden-location warning moved from the mast into Tracking (DON-341).
    await openWorkspacePanel(page, 'tracking')
    await expect(page.getByTestId('ws-tracking-happened')).toContainText("1 person's location hidden on the map")
    await closeMissionPanel(page)
    await page.screenshot({ path: 'tmp/pr15-remediation-visibility.png', fullPage: true })
    await page.reload()
    await waitForShell(page)
    // After a reload the start screen offers Resume first (DON-342).
    await expect(page.getByTestId('start-screen-resume')).toBeVisible()
    await page.getByTestId('start-screen-resume-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedVisibilityTestData(page)
    await openWorkspacePanel(page, 'people')
    await expect(page.getByTestId('ws-position-alpha')).toBeChecked()
    await expect(page.getByTestId('ws-position-bravo')).not.toBeChecked()
    await expect(page.getByTestId('ws-trail-bravo')).not.toBeChecked()
    await page.evaluate(async () => {
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      const snapshot = useTrackingStore.getState().snapshot
      useTrackingStore.getState().applySnapshot({ ...snapshot, devices: [...snapshot.devices,
        { ...snapshot.devices[0]!, device_id: 'new-without-fix', name: 'New device without position' }],
      })
    })
    await expect(page.getByTestId('ws-position-new-without-fix')).not.toBeChecked()
    await expect(page.getByTestId('ws-trail-new-without-fix')).toBeChecked()
    expect(await page.evaluate(async () => {
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      return useTrackingStore.getState().snapshot.positions.some((position) => position.device_id === 'new-without-fix')
    })).toBe(false)
    await openMissionPanel(page)
    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-start-btn')).toBeEnabled()
    await page.getByTestId('mission-name-input').fill('Separate visibility mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await resyncTrackingSnapshot(page)
    await openWorkspacePanel(page, 'people')
    await expect(page.getByTestId('ws-position-bravo')).toBeChecked()
    await expect(page.getByTestId('ws-trail-bravo')).toBeChecked()
  })
  test.setTimeout(45_000)

  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await waitForShell(page)
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Visibility Test')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedVisibilityTestData(page)
    // Wait for the catalog runtime to ingest the seeded data and surface the
    // expected device/marker/drawing nodes. State-based wait keeps the test
    // robust under load instead of guessing a propagation delay.
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const { useLayerCatalogStore } = await import(
              '/src/features/layers/layer-catalog-store.ts'
            )
            const root = useLayerCatalogStore.getState().root
            const featureIds = root.children
              .flatMap((group) => group.children)
              .flatMap((layer) => layer.children.map((feature) => feature.id))
            return featureIds
          }),
        { timeout: 10_000 },
      )
      .toEqual(
        expect.arrayContaining([
          'feature:device:alpha',
          'feature:device:bravo',
          'feature:marker:marker-clue-1',
          'feature:drawing:drawing-line-1',
        ]),
      )
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
  })

  test('DON-444: a one-metre historical trail stays visible across zooms and follows Trail controls', async ({ page }, testInfo) => {
    await openWorkspacePanel(page, 'people')
    await page.evaluate(async () => {
      const { applyTrackingSnapshot, useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      const snapshot = useTrackingStore.getState().snapshot
      const latest = snapshot.positions.find(p => p.device_id === 'alpha')!
      const first = { ...latest, id: 'short-1', lat: 52, lon: -9.721, timestamp: '2026-04-09T15:00:00Z' }
      applyTrackingSnapshot({
        ...snapshot,
        positions: [{ ...latest, lat: 51.998, lon: first.lon }],
        breadcrumbs: [first, { ...first, id: 'short-2', lat: 52.000009, timestamp: '2026-04-09T15:00:10Z' }],
      })
    })

    const rendered = () => page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      if (!map.isSourceLoaded('tracking') || map.isMoving()) return null
      const at = (lat: number) => map.queryRenderedFeatures(map.project([-9.721, lat]))
        .filter(f => f.properties.deviceId === 'alpha').map(f => f.layer.id)
      const history = at(52)
      return {
        trail: history.some(id => id.startsWith('tracking-breadcrumbs-')),
        line: history.includes('tracking-breadcrumbs-line'),
        falseMarker: history.includes('tracking-devices-circle'),
        latest: at(51.998).includes('tracking-devices-circle'),
      }
    })
    for (const zoom of [14, 15, 12]) {
      await page.evaluate(zoom => {
        const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
        map.jumpTo({ center: [-9.721, 52], zoom })
      }, zoom)
      await expect.poll(rendered).toEqual({ trail: true, line: zoom === 15, falseMarker: false, latest: true })
      await page.screenshot({ path: testInfo.outputPath(`short-trail-${zoom}.png`) })
    }
    await page.getByTestId('ws-position-alpha').uncheck()
    await expect.poll(rendered).toMatchObject({ trail: true, latest: false })
    await page.getByTestId('ws-position-alpha').check()
    for (const control of ['ws-trail-alpha', 'ws-all-trails']) {
      await page.getByTestId(control).uncheck()
      await expect.poll(rendered).toMatchObject({ trail: false, latest: true })
      await page.getByTestId(control).check()
      await expect.poll(rendered).toMatchObject({ trail: true, latest: true })
    }
    await expect(page.getByTestId('ws-alarm')).not.toContainText('MAP NOT UPDATING')
  })

  test('LPV-240: per-device tracking visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    // Verify initial state: no hidden devices
    const before = await readVisibilityState(page)
    expect(before.hiddenDeviceIds).toEqual([])

    // Bravo's Location tick in People (was: the device item in the Layers tree; DON-341)
    await openWorkspacePanel(page, 'people')
    const bravoToggle = page.getByTestId('ws-position-bravo')
    await expect(bravoToggle).toBeVisible({ timeout: 10000 })
    await expect(bravoToggle).toBeChecked()
    await bravoToggle.click()
    await expect(bravoToggle).not.toBeChecked()

    // CRITICAL: Does the visibility store now contain bravo as hidden?
    const after = await readVisibilityState(page)
    expect(after.hiddenDeviceIds).toContain('bravo')
    expect(after.hiddenDeviceIds).not.toContain('alpha')

    // Re-show: toggle again
    await bravoToggle.click()
    await expect(bravoToggle).toBeChecked()

    const restored = await readVisibilityState(page)
    expect(restored.hiddenDeviceIds).not.toContain('bravo')
  })

  test('DON-193: current-location and breadcrumb device toggles are independent', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    expect(before.hiddenDeviceIds).toEqual([])
    expect(before.hiddenBreadcrumbDeviceIds).toEqual([])

    // Bravo's Location and Trail ticks sit side by side in People (DON-341).
    await openWorkspacePanel(page, 'people')
    const currentBravoToggle = page.getByTestId('ws-position-bravo')
    const breadcrumbBravoToggle = page.getByTestId('ws-trail-bravo')
    await expect(currentBravoToggle).toBeVisible({ timeout: 10000 })
    await expect(breadcrumbBravoToggle).toBeVisible({ timeout: 10000 })

    await currentBravoToggle.click()
    await expect(currentBravoToggle).not.toBeChecked()
    await expect(breadcrumbBravoToggle).toBeChecked()

    await expect
      .poll(async () => {
        const state = await readVisibilityState(page)
        return {
          current: state.hiddenDeviceIds,
          breadcrumbs: state.hiddenBreadcrumbDeviceIds,
        }
      }, { timeout: 5_000 })
      .toEqual({ current: ['bravo'], breadcrumbs: [] })

    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).deviceCircle), {
        timeout: 5_000,
      })
      .toContain('bravo')
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).breadcrumbLine), {
        timeout: 5_000,
      })
      .not.toContain('bravo')

    await breadcrumbBravoToggle.click()
    await expect(breadcrumbBravoToggle).not.toBeChecked()

    await expect
      .poll(async () => {
        const state = await readVisibilityState(page)
        return {
          current: state.hiddenDeviceIds,
          breadcrumbs: state.hiddenBreadcrumbDeviceIds,
        }
      }, { timeout: 5_000 })
      .toEqual({ current: ['bravo'], breadcrumbs: ['bravo'] })

    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).breadcrumbLine), {
        timeout: 5_000,
      })
      .toContain('bravo')
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).breadcrumbLoneFix), {
        timeout: 5_000,
      })
      .toContain('bravo')

    await currentBravoToggle.click()
    await expect(currentBravoToggle).toBeChecked()

    await expect
      .poll(async () => {
        const state = await readVisibilityState(page)
        return {
          current: state.hiddenDeviceIds,
          breadcrumbs: state.hiddenBreadcrumbDeviceIds,
        }
      }, { timeout: 5_000 })
      .toEqual({ current: [], breadcrumbs: ['bravo'] })

    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).deviceCircle), {
        timeout: 5_000,
      })
      .not.toContain('bravo')
  })

  test('LPV-241: marker-type visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    // Verify initial state: all marker types visible
    const before = await readVisibilityState(page)
    expect(before.markerTypeVisibility.clue).toBe(true)
    expect(before.markerTypeVisibility.hazard).toBe(true)

    // Toggle clue layer visibility off
    const clueLayerToggle = page.getByTestId('layer-visibility-layer-markers-clues')
    await expect(clueLayerToggle).toBeVisible({ timeout: 10000 })
    await clueLayerToggle.click()
    await expect(clueLayerToggle).not.toBeChecked()

    // CRITICAL: Does the visibility store now show clue=false?
    const after = await readVisibilityState(page)
    expect(after.markerTypeVisibility.clue).toBe(false)
    // Hazard must remain visible
    expect(after.markerTypeVisibility.hazard).toBe(true)
  })

  test('LPV-242: individual marker visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    expect(before.hiddenMarkerIds).toEqual([])

    // Toggle individual clue marker visibility
    const markerToggle = page.getByTestId('layer-visibility-feature-marker-marker-clue-1')
    await expect(markerToggle).toBeVisible({ timeout: 10000 })
    await markerToggle.click()
    await expect(markerToggle).not.toBeChecked()

    const after = await readVisibilityState(page)
    expect(after.hiddenMarkerIds).toContain('marker-clue-1')
    // Hazard marker must NOT be hidden
    expect(after.hiddenMarkerIds).not.toContain('marker-hazard-1')

    // AUD-07: the real rendered hit vanishes, and the fallback must not reopen it.
    await page.evaluate(async () => {
      const { useMarkerStore } = await import('/src/features/markers/marker-store.ts')
      const state = useMarkerStore.getState()
      await state.controller!.refreshMission(state.activeMissionId)
    })
    await page.evaluate(() => window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.85, 51.95], zoom: 15 }))
    await expect.poll(() => page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__!
      if (!map.getLayer('tracking-devices-circle') || !map.queryRenderedFeatures(map.project([-9.85, 51.95]),
        { layers: ['tracking-devices-circle'] }).some(feature => feature.properties?.deviceId === 'alpha')) return -1
      return map.queryRenderedFeatures(map.project([-9.85, 51.95]), { layers: ['mission-markers-hitbox'] })
        .filter((feature) => feature.properties?.markerId === 'marker-clue-1').length
    })).toBe(0)
    const point = await page.evaluate(() => {
      const map = window.__SARTRACKER_MAP__!
      const bounds = map.getCanvas().getBoundingClientRect()
      const projected = map.project([-9.85, 51.95])
      return { x: bounds.x + projected.x, y: bounds.y + projected.y }
    })
    await page.mouse.click(point.x, point.y)
    await expect.poll(() => page.evaluate(async () => {
      const { useMarkerStore } = await import('/src/features/markers/marker-store.ts')
      return useMarkerStore.getState().dialog?.mode ?? null
    })).toBeNull()
    const notice = page.getByText('A hidden marker is near this location.', { exact: false })
    // Alpha and the saved drawings overlap the hidden clue. It must still block placement.
    await expect(page.getByTestId('person-card')).toContainText('Alpha Team')
    await expect(notice).toBeHidden()
    await page.keyboard.press('Escape')
    await page.mouse.click(point.x, point.y, { button: 'right' })
    await expect(notice).toBeVisible()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await page.locator('.sar-map-popup .maplibregl-popup-close-button').click()
    await expect(notice).toBeHidden()
    // Remove the drawings and dot so a plain click can reach the hidden clue.
    await page.getByTestId('layer-visibility-feature-drawing-drawing-line-1').click()
    await page.getByTestId('layer-visibility-feature-drawing-drawing-ring-1').click()
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('ws-position-alpha').click()
    await expect(page.getByTestId('ws-position-alpha')).not.toBeChecked()
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    await page.mouse.click(point.x, point.y)
    await expect(notice).toBeVisible()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await markerToggle.click()
    await expect(markerToggle).toBeChecked()
    await page.mouse.click(point.x, point.y)
    await expect(page.getByTestId('marker-name-input')).toHaveValue('Boot Print')
  })

  test('LPV-243: drawing-type visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    expect(before.drawingTypeVisibility.range_ring).toBe(true)
    expect(before.drawingTypeVisibility.line).toBe(true)

    // Toggle range_ring layer visibility off
    const ringLayerToggle = page.getByTestId('layer-visibility-layer-drawings-range-ring')
    await expect(ringLayerToggle).toBeVisible({ timeout: 10000 })
    await ringLayerToggle.click()

    const after = await readVisibilityState(page)
    expect(after.drawingTypeVisibility.range_ring).toBe(false)
    expect(after.drawingTypeVisibility.line).toBe(true)
  })

  test('LPV-244: individual drawing visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    expect(before.hiddenDrawingIds).toEqual([])

    const drawingToggle = page.getByTestId('layer-visibility-feature-drawing-drawing-line-1')
    await expect(drawingToggle).toBeVisible({ timeout: 10000 })
    await drawingToggle.click()

    const after = await readVisibilityState(page)
    expect(after.hiddenDrawingIds).toContain('drawing-line-1')
    expect(after.hiddenDrawingIds).not.toContain('drawing-ring-1')
  })

  test('LPV-245: measurement visibility toggle propagates to visibility store', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    expect(before.measurementsVisible).toBe(true)

    // Toggle measurement layer visibility
    const measurementToggle = page.getByTestId(
      'layer-visibility-layer-map-tools-measurements',
    )
    await expect(measurementToggle).toBeVisible({ timeout: 10000 })
    await measurementToggle.click()

    const after = await readVisibilityState(page)
    expect(after.measurementsVisible).toBe(false)

    // Re-show
    await measurementToggle.click()
    const restored = await readVisibilityState(page)
    expect(restored.measurementsVisible).toBe(true)
  })

  test('LPV-246: group visibility cascade propagates to visibility store', async ({
    page,
  }) => {
    // Verify initial: no hidden devices
    const before = await readVisibilityState(page)
    expect(before.hiddenDeviceIds).toEqual([])

    // Switch all of Tracking off: Everyone's Location and Trail in People are the
    // old Tracking group (DON-341).
    await openWorkspacePanel(page, 'people')
    await setAllTracking(page, false)

    // CRITICAL: Are all devices now hidden in the visibility store?
    // Poll the actual condition rather than guessing the cascade-persist delay.
    await expect
      .poll(async () => (await readVisibilityState(page)).hiddenDeviceIds.sort(), {
        timeout: 5_000,
      })
      .toEqual(['alpha', 'bravo'])
    await expect
      .poll(async () => (await readVisibilityState(page)).hiddenBreadcrumbDeviceIds.sort(), {
        timeout: 5_000,
      })
      .toEqual(['alpha', 'bravo'])
    await expect
      .poll(async () => (await readVisibilityState(page)).breadcrumbsVisible, {
        timeout: 5_000,
      })
      .toBe(false)

    // Re-enable all of Tracking
    await setAllTracking(page, true)

    await expect
      .poll(async () => (await readVisibilityState(page)).hiddenDeviceIds, {
        timeout: 5_000,
      })
      .toEqual([])
    await expect
      .poll(async () => (await readVisibilityState(page)).hiddenBreadcrumbDeviceIds, {
        timeout: 5_000,
      })
      .toEqual([])
    await expect
      .poll(async () => (await readVisibilityState(page)).breadcrumbsVisible, {
        timeout: 5_000,
      })
      .toBe(true)
  })

  test('LPV-246a: Map Tools group visibility cascade propagates to all map-tool runtime channels', async ({
    page,
  }) => {
    const before = await readVisibilityState(page)
    const beforeFilters = await readMapFilterState(page)
    expect(before.groupVisibility.mapTools).toBe(true)
    expect(before.markerTypeVisibility.clue).toBe(true)
    expect(before.drawingTypeVisibility.range_ring).toBe(true)
    expect(before.measurementsVisible).toBe(true)
    expect(JSON.stringify(beforeFilters.drawingLabel)).not.toContain('__hidden__')
    expect(JSON.stringify(beforeFilters.clueMarkers)).not.toContain('__hidden__')

    const mapToolsGroupToggle = page.getByTestId('layer-visibility-group-map-tools')
    await expect(mapToolsGroupToggle).toBeVisible({ timeout: 10000 })
    await mapToolsGroupToggle.click()

    // Wait on the actual cascade signal (mapTools group flag flipped) rather than
    // a fixed delay; everything else under it propagates synchronously by then.
    await expect
      .poll(async () => (await readVisibilityState(page)).groupVisibility.mapTools, {
        timeout: 5_000,
      })
      .toBe(false)

    const after = await readVisibilityState(page)
    expect(after.groupVisibility.mapTools).toBe(false)
    expect(after.markerTypeVisibility.clue).toBe(false)
    expect(after.markerTypeVisibility.hazard).toBe(false)
    expect(after.drawingTypeVisibility.line).toBe(false)
    expect(after.drawingTypeVisibility.range_ring).toBe(false)
    expect(after.hiddenDrawingIds).toContain('drawing-line-1')
    expect(after.hiddenDrawingIds).toContain('drawing-ring-1')
    expect(after.measurementsVisible).toBe(false)
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).drawingLabel), {
        timeout: 5000,
      })
      .toContain('__hidden__')
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).clueMarkers), {
        timeout: 5000,
      })
      .toContain('__hidden__')

    await mapToolsGroupToggle.click()
    await expect
      .poll(async () => (await readVisibilityState(page)).groupVisibility.mapTools, {
        timeout: 5_000,
      })
      .toBe(true)

    const restored = await readVisibilityState(page)
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).drawingLabel), {
        timeout: 5000,
      })
      .not.toContain('__hidden__')
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).clueMarkers), {
        timeout: 5000,
      })
      .not.toContain('__hidden__')
    expect(restored.groupVisibility.mapTools).toBe(true)
    expect(restored.markerTypeVisibility.clue).toBe(true)
    expect(restored.markerTypeVisibility.hazard).toBe(true)
    expect(restored.drawingTypeVisibility.line).toBe(true)
    expect(restored.drawingTypeVisibility.range_ring).toBe(true)
    expect(restored.hiddenDrawingIds).toEqual([])
    expect(restored.measurementsVisible).toBe(true)
  })

  test('LPV-247: tree/canvas synchronization — repeated toggles maintain consistency', async ({
    page,
  }) => {
    // Toggle device off and on rapidly (Bravo's Location in People; DON-341)
    await openWorkspacePanel(page, 'people')
    const bravoToggle = page.getByTestId('ws-position-bravo')
    await expect(bravoToggle).toBeVisible({ timeout: 10000 })

    // Rapid toggle sequence
    await bravoToggle.click()
    const state1 = await readVisibilityState(page)
    expect(state1.hiddenDeviceIds).toContain('bravo')

    await bravoToggle.click()
    const state2 = await readVisibilityState(page)
    expect(state2.hiddenDeviceIds).not.toContain('bravo')
    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)

    // Toggle marker type
    const clueToggle = page.getByTestId('layer-visibility-layer-markers-clues')
    await expect(clueToggle).toBeVisible({ timeout: 10000 })
    await clueToggle.click()
    const state3 = await readVisibilityState(page)
    expect(state3.markerTypeVisibility.clue).toBe(false)

    await clueToggle.click()
    const state4 = await readVisibilityState(page)
    expect(state4.markerTypeVisibility.clue).toBe(true)

    // Toggle drawing type
    const lineToggle = page.getByTestId('layer-visibility-layer-drawings-line')
    await expect(lineToggle).toBeVisible({ timeout: 10000 })
    await lineToggle.click()
    const state5 = await readVisibilityState(page)
    expect(state5.drawingTypeVisibility.line).toBe(false)
  })

  test('DON-85: hidden layers stay hidden after catalog refresh and tracking resync', async ({
    page,
  }) => {
    const mapToolsGroupToggle = page.getByTestId('layer-visibility-group-map-tools')

    await expect(mapToolsGroupToggle).toBeVisible({ timeout: 10000 })
    await mapToolsGroupToggle.click()
    // All of Tracking is switched off in People now (DON-341).
    await openWorkspacePanel(page, 'people')
    await setAllTracking(page, false)

    await expect
      .poll(async () => {
        const state = await readVisibilityState(page)
        return {
          devices: state.hiddenDeviceIds.sort(),
          mapTools: state.groupVisibility.mapTools,
        }
      }, { timeout: 5_000 })
      .toEqual({ devices: ['alpha', 'bravo'], mapTools: false })
    await expect
      .poll(async () => JSON.stringify(await readMapFilterState(page)), { timeout: 5_000 })
      .toContain('__hidden__')
    await expect
      .poll(async () => JSON.stringify((await readMapFilterState(page)).deviceCircle), {
        timeout: 5_000,
      })
      .toContain('bravo')

    // The new Layers panel has no Refresh button (DON-341); run the same catalog
    // refresh it called.
    await page.evaluate(async () => {
      const { useLayerCatalogStore } = await import('/src/features/layers/layer-catalog-store.ts')
      await useLayerCatalogStore.getState().controller?.forceRefresh()
    })
    await resyncTrackingSnapshot(page)

    await expect
      .poll(async () => {
        const state = await readVisibilityState(page)
        const filters = await readMapFilterState(page)
        return {
          devices: state.hiddenDeviceIds.sort(),
          mapTools: state.groupVisibility.mapTools,
          deviceCircle: JSON.stringify(filters.deviceCircle),
          deviceLabel: JSON.stringify(filters.deviceLabel),
          breadcrumbLine: JSON.stringify(filters.breadcrumbLine),
          breadcrumbLoneFix: JSON.stringify(filters.breadcrumbLoneFix),
          drawingLabel: JSON.stringify(filters.drawingLabel),
          clueMarkers: JSON.stringify(filters.clueMarkers),
        }
      }, { timeout: 5_000 })
      .toMatchObject({
        devices: ['alpha', 'bravo'],
        mapTools: false,
        deviceCircle: expect.stringContaining('bravo'),
        deviceLabel: expect.stringContaining('bravo'),
        breadcrumbLine: expect.stringContaining('__hidden__'),
        breadcrumbLoneFix: expect.stringContaining('__hidden__'),
        drawingLabel: expect.stringContaining('__hidden__'),
        clueMarkers: expect.stringContaining('__hidden__'),
      })

    await page.waitForTimeout(3500)

    const finalState = await readVisibilityState(page)
    const finalFilters = await readMapFilterState(page)
    expect(finalState.hiddenDeviceIds.sort()).toEqual(['alpha', 'bravo'])
    expect(finalState.groupVisibility.mapTools).toBe(false)
    expect(JSON.stringify(finalFilters.deviceCircle)).toContain('bravo')
    expect(JSON.stringify(finalFilters.drawingLabel)).toContain('__hidden__')
    expect(JSON.stringify(finalFilters.clueMarkers)).toContain('__hidden__')
  })
})
