import { createRequire } from 'node:module'
import { expect, test } from '@playwright/test'
import { openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'
import { expectCoordinateBarNamesNobody, expectMapTargetAt } from './helpers/map-target'

test('Leaflet keeps the newest marker when dots are visible or hidden [DON-328, DON-409]', async ({ page }, testInfo) => {
  await page.goto('/?missionHarness=1&mapRenderer=leaflet')
  await expect(page.getByTestId('leaflet-map-container')).toBeVisible()
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Fallback marker')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await page.evaluate(async () => {
    const older = {
      id: 'report', device_id: 'alpha', lat: 51.997, lon: -9.746,
      altitude: null, speed: null, battery: null, accuracy: null,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      source: null, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
    }
    const newest = { ...older, id: 'newer', lat: 51.998, timestamp: new Date(Date.now() + 11_000).toISOString() }
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
      devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: older.timestamp, unique_id: null, category: null }],
      positions: [older], breadcrumbs: [older, newest],
    })
    const map = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
    map.setView([51.9975, -9.746], 16, { animate: false })
  })
  await openWorkspacePanel(page, 'people')
  await page.getByTestId('open-devices-workspace').click()
  await page.getByTestId('breadcrumb-mode-dots').click()
  await page.keyboard.press('Escape')
  const locations = () => page.evaluate(() => {
    const map = (window as Window & { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
    const dots: number[] = []
    const markers: number[] = []
    let lines = 0
    map.eachLayer((layer) => {
      if ('getLatLngs' in layer) lines++
      if (!('getRadius' in layer)) return
      const circle = layer as import('leaflet').CircleMarker
      const target = circle.getTooltip() ? markers : dots
      target.push(circle.getLatLng().lat)
    })
    return { markers, lines, dots: dots.sort() }
  })
  await expect.poll(locations).toEqual({ markers: [51.998], dots: [51.997, 51.998], lines: 0 })
  await page.screenshot({ path: testInfo.outputPath('don409-fallback.png') })
  await page.getByTestId('ws-all-trails').uncheck()
  await expect.poll(locations).toEqual({ markers: [51.998], dots: [], lines: 0 })
})

test.describe('M19 devices workspace', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Devices Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedTrackingWorkspace(page)
    // Start leaves the map clear (DON-368); Open Devices is in People.
    await openWorkspacePanel(page, 'people')
  })

  for (const mode of ['line', 'dots']) test(`moves the rendered ${mode} marker on history alone [DON-425]`, async ({ page }) => {
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId(`breadcrumb-mode-${mode}`).click()
    await page.getByTestId('workspace-close-btn').click()
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.74406, 51.99917], zoom: 16 }) })

    const markerAt = (lat: number) => page.evaluate((latitude) => {
      const map = window.__SARTRACKER_MAP__!
      const point = map.project([-9.74406, latitude])
      return map.queryRenderedFeatures(point, { layers: ['tracking-devices-circle'] })
        .find(feature => feature.properties.deviceId === 'alpha')?.properties.sourcePositionId
    }, lat)
    await expect.poll(() => markerAt(51.99917)).toBe('pos-alpha')
    await page.evaluate(async () => {
      // Reuse the actual store arrays. Passing a second fixture from Node would clone both.
      const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
      const { snapshot, applySnapshot } = useTrackingStore.getState()
      const current = snapshot.positions.find(position => position.device_id === 'alpha')!
      const latest = {
        ...current, id: 'later-history', lat: 51.99967,
        timestamp: new Date(Date.parse(current.timestamp) + 10_000).toISOString(),
      }
      applySnapshot({ ...snapshot, breadcrumbs: [...snapshot.breadcrumbs, latest] })
    })
    await expect.poll(() => markerAt(51.99967)).toBe('later-history')
    await expect.poll(() => markerAt(51.99917)).toBeUndefined()
  })

  test('opens the dedicated workspace, renders the roster, and supports selection plus zoom', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByTestId('device-row-alpha')).toBeVisible()
    await expect(page.getByTestId('device-row-bravo')).toBeVisible()

    await page.getByTestId('device-row-bravo').click()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Bravo Team')
    await expect(page.getByTestId('devices-tracking-mode')).toContainText('offline')
    await expect(page.getByTestId('devices-tracking-warning')).toContainText('OFFLINE MODE')

    await page.getByTestId('device-zoom-alpha').click()
    await expectMapTargetAt(page, [-9.74406, 51.99917])
    await expectCoordinateBarNamesNobody(page, 'Alpha Team')
  })

  test('never shows a person\'s name beside the cursor\'s grid after Go to from People [DON-372]', async ({ page }) => {
    // Hover the map first, so the bar holds a cursor grid, then leave it for the People list.
    const map = await page.locator('.maplibregl-canvas').boundingBox()
    expect(map).not.toBeNull()
    await page.mouse.move(Math.round(map!.x + map!.width * 0.5), Math.round(map!.y + map!.height * 0.6))
    await expect(page.getByTestId('coordinate-readout-owner')).toHaveText('Cursor position')
    await expect(page.getByTestId('coords-grid')).not.toHaveText('—')

    await page.getByRole('button', { name: 'Show position for Alpha Team' }).click()
    await page.getByTestId('person-card').getByRole('button', { name: 'Go to' }).click()
    await expectMapTargetAt(page, [-9.74406, 51.99917])
    await expect.poll(() => page.evaluate(() => window.__SARTRACKER_MAP__!.isMoving())).toBe(false)
    // The pointer is on the People list, not the map: no cursor grid, old or re-read, stays on the bar.
    await expect(page.getByTestId('coords-grid')).toHaveText('—')
    await expectCoordinateBarNamesNobody(page, 'Alpha Team')

    // Point well away from Alpha Team, then read the bar.
    const canvas = await page.locator('.maplibregl-canvas').boundingBox()
    expect(canvas).not.toBeNull()
    const pointer = { x: canvas!.x + canvas!.width * 0.85, y: canvas!.y + canvas!.height * 0.3 }
    await page.mouse.move(pointer.x, pointer.y)
    const grids = await page.evaluate(async ({ x, y }) => {
      const { formatIrishGridReference, wgs84ToTM65 } = await import('/src/lib/coordinates.ts')
      const map = window.__SARTRACKER_MAP__!
      const box = map.getCanvas().getBoundingClientRect()
      const cursor = map.unproject([x - box.left, y - box.top])
      return {
        cursor: formatIrishGridReference(...wgs84ToTM65(cursor.lat, cursor.lng)),
        alpha: formatIrishGridReference(...wgs84ToTM65(51.99917, -9.74406)),
      }
    }, pointer)
    expect(grids.cursor).not.toBe(grids.alpha)
    // The bar shows the ground under the pointer (within a pixel's few metres), not Alpha Team's grid.
    await expect.poll(async () => gridDistanceMetres(await page.getByTestId('coords-grid').innerText(), grids.cursor))
      .toBeLessThan(10)
    expect(gridDistanceMetres(grids.cursor, grids.alpha)).toBeGreaterThan(100)
    await expectCoordinateBarNamesNobody(page, 'Alpha Team')
    await expect(page.getByTestId('coordinate-display')).not.toContainText(grids.alpha)
  })

  test('unmounts the workspace immediately when the operator closes it [DON-260]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    const dialog = page.getByRole('dialog', { name: 'Tracking Devices' })
    await expect(dialog).toBeVisible()

    await page.getByTestId('workspace-close-btn').click()

    await expect(page.getByTestId('devices-workspace')).toHaveCount(0, {
      timeout: 200,
    })
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Close workspace' })).toHaveCount(0)
  })

  test('stays closed while tracking status repeatedly changes layout [DON-262]', async ({
    page,
  }) => {
    const opener = page.getByTestId('open-devices-workspace')
    const dialog = page.getByRole('dialog', { name: 'Tracking Devices' })

    await opener.click()
    await expect(dialog).toBeVisible()
    await page.getByTestId('workspace-close-btn').click()
    await expect(dialog).toHaveCount(0)

    for (let index = 0; index < 20; index += 1) {
      await page.evaluate(async (warning) => {
        const harness = window.__SARTRACKER_BROWSER_HARNESS__
        if (harness === undefined) {
          throw new Error('Browser harness API unavailable.')
        }
        const state = harness.readState()
        await harness.hydrateTracking()
        await harness.injectTrackingSnapshot(
          {
            devices: [],
            positions: [],
            breadcrumbs: [],
          },
          {
            mode: 'online',
            consecutiveFailures: 0,
            recovered: false,
            lastSuccessAt: new Date().toISOString(),
            warning,
          },
        )
        if (state.currentMissionId === null) {
          throw new Error('Expected an active browser-harness mission.')
        }
      }, index % 2 === 0 ? 'Current fixes loaded; loading breadcrumb history.' : null)
    }

    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeVisible()
    await expect(opener).toBeFocused()
  })

  for (const width of [1280, 1024]) {
  test(`keeps the Open Devices pointer target fixed while tracking messages change, ${width} px wide [DON-261]`, async ({
    page,
  }) => {
    // A long message wrapped to two lines on Linux fonts in CI, growing the top
    // bar and moving the panel; 1024 px makes it long enough to wrap anywhere.
    await page.setViewportSize({ width, height: 720 })
    const opener = page.getByTestId('open-devices-workspace')
    // Measured on screen: the TRACKING LOST alarm runs across the map, so
    // nothing under the pointer may move when it appears (DON-341).
    const screenTop = async () => {
      const box = await opener.boundingBox()
      if (box === null) {
        throw new Error('Open Devices pointer target disappeared.')
      }
      return box.y
    }

    const observedTops = [await screenTop()]
    for (const warning of [
      null,
      'Current fixes loaded; loading breadcrumb history.',
      'OFFLINE MODE — showing last known positions.',
      null,
    ]) {
      await page.evaluate(async (nextWarning) => {
        const harness = window.__SARTRACKER_BROWSER_HARNESS__
        if (harness === undefined) {
          throw new Error('Browser harness API unavailable.')
        }
        await harness.injectTrackingSnapshot(
          {
            devices: [],
            positions: [],
            breadcrumbs: [],
          },
          {
            mode: nextWarning?.startsWith('OFFLINE') ? 'offline' : 'online',
            consecutiveFailures: nextWarning?.startsWith('OFFLINE') ? 1 : 0,
            recovered: false,
            lastSuccessAt: new Date().toISOString(),
            warning: nextWarning,
          },
        )
        await new Promise((resolve) => window.requestAnimationFrame(resolve))
      }, warning)
      observedTops.push(await screenTop())
    }

    expect(Math.max(...observedTops) - Math.min(...observedTops)).toBeLessThan(0.5)
  })
  }

  // Font widths differ by OS: the team's Linux laptops draw wider than macOS.
  // Verdana (macOS, Windows) and DejaVu Sans (Linux) are the wide case.
  for (const font of [null, 'Verdana, "DejaVu Sans", sans-serif'] as const) {
  test(`shows every tracking problem in full at 1024 px, with the pointer target fixed${font === null ? '' : ', in a wide font'} [DON-261]`, async ({ page }) => {
    // Runtime warnings can put a reassuring sentence first and add counts after
    // it. An ellipsis on one long line hid the problems behind "…"; these are
    // amber states with no separate red alarm, so they must stay readable.
    if (font !== null) await page.addStyleTag({ content: `:root, button { font-family: ${font} !important; }` })
    await page.setViewportSize({ width: 1024, height: 720 })
    const opener = page.getByTestId('open-devices-workspace')
    const topBefore = (await opener.boundingBox())?.y
    await page.evaluate(async () => {
      const [{ applyTrackingSnapshot, applyTrackingStatus }, { applyCurrentPositionRejections }] = await Promise.all([
        import('/src/features/tracking/tracking-store.ts'),
        import('/src/features/tracking/ingest-health-store.ts'),
      ])
      const position = (id: string) => ({
        id: `${id}-current`, device_id: id, lat: 51.9985, lon: -9.7426, altitude: 320, speed: 1, battery: 85,
        accuracy: 8, timestamp: new Date().toISOString(), timestamp_source: 'server' as const, source: 'osmand',
        data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: true,
      })
      applyTrackingSnapshot({ devices: [], positions: [position('alpha'), position('bravo')], breadcrumbs: [] })
      applyTrackingStatus({
        mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date().toISOString(),
        warning: 'Current fixes loaded; refreshing device roster. BREADCRUMB HISTORY REFRESH FAILED — current fixes remain live; exact history will retry.',
        warningCodes: ['roster_refreshing', 'history_refresh_failed'],
      })
      applyCurrentPositionRejections([{ deviceId: 'alpha', reason: 'invalid_coordinates', rowIndex: 1 }])
    })

    const problems = page.getByTestId('ws-tracking-problems')
    await expect(problems).toHaveText('2 stale · 1 rejected · History failed')
    const clipped = await problems.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const bar = element.closest('[data-testid="ws-tracking-headline"]')?.getBoundingClientRect()
      return element.scrollWidth > element.clientWidth + 0.5 || bar === undefined || box.right > bar.right + 0.5
    })
    expect(clipped).toBe(false)
    expect((await opener.boundingBox())?.y).toBe(topBefore)
  })
  }

  test('makes workspace controls actionable immediately when opened [DON-260]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    const closeButton = page.getByTestId('workspace-close-btn')

    const receivesPointerAtCentre = await closeButton.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      )
      return hit === element || (hit !== null && element.contains(hit))
    })
    expect(receivesPointerAtCentre).toBe(true)
  })

  test('preserves modal focus across a rapid close and reopen [DON-260]', async ({
    page,
  }) => {
    const opener = page.getByTestId('open-devices-workspace')
    const closeButton = page.getByTestId('workspace-close-btn')
    const dialog = page.getByRole('dialog', { name: 'Tracking Devices' })

    await opener.click()
    await expect(dialog).toBeVisible()
    await expect
      .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true)

    await closeButton.click()
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()

    await opener.click()
    await expect(dialog).toBeVisible()
    await expect
      .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true)

    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()
  })

  test('keeps passive row clicks inside Devices instead of opening marker tools', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Alpha Team')

    await page.getByTestId('device-status-bravo').click()
    await page.getByTestId('device-last-seen-bravo').click()
    await page.getByTestId('device-source-bravo').click()

    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Bravo Team')
    // Was the Tracking tab beside Devices; tracking health now stays in the top bar (DON-341).
    await expect(page.getByTestId('ws-tracking-headline')).toBeVisible()
    await expect(page.getByTestId('marker-at-grid-panel')).toBeHidden()

    await page.getByTestId('device-zoom-alpha').click()

    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByTestId('ws-tracking-headline')).toBeVisible()
    await expect(page.getByTestId('marker-at-grid-panel')).toBeHidden()
    await expectMapTargetAt(page, [-9.74406, 51.99917])
    await expectCoordinateBarNamesNobody(page, 'Alpha Team')
  })

  test('keeps empty workspace clicks from opening Marker Details [DON-184]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()

    const inspector = page.getByTestId('devices-inspector')
    await inspector.click({ position: { x: 24, y: 260 } })
    await clickInsideLowerListArea(page)

    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByRole('dialog', { name: 'Marker Details' })).toBeHidden()
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
  })

  test('toggles per-device visibility from the workspace', async ({ page }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('device-visibility-bravo')).toBeChecked()
    await page.getByTestId('device-visibility-bravo').click()
    await expect(page.getByTestId('device-visibility-bravo')).not.toBeChecked()
  })

  test('offers no control that narrows the mission participants [DON-295]', async ({ page }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()

    await expect(page.getByTestId('device-row-alpha')).toBeVisible()
    await expect(page.getByTestId('device-row-bravo')).toBeVisible()
    await expect(page.locator('[data-testid^="device-active-toggle-"]')).toHaveCount(0)
    await expect(page.getByTestId('device-filter-active')).toHaveCount(0)
  })

  test('keeps selection and search scoped to the current filter list [DON-190]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Alpha Team')

    await page.getByTestId('device-visibility-bravo').click()
    await page.getByTestId('device-filter-hidden').click()

    await expect(page.getByTestId('device-row-bravo')).toBeVisible()
    await expect(page.getByTestId('device-row-alpha')).toBeHidden()
    await expect(page.getByTestId('devices-inspector-title')).toContainText('Bravo Team')

    await page.getByTestId('device-list-search').fill('Alpha')

    await expect(page.getByTestId('device-row-alpha')).toBeHidden()
    await expect(page.getByTestId('device-row-bravo')).toBeHidden()
    await expect(page.getByTestId('device-filter-empty-state')).toContainText(
      'No devices match Alpha in Hidden',
    )
    await expect(page.getByTestId('devices-inspector-title')).toBeHidden()
  })

  test('keeps selected device actions visible at constrained desktop width [DON-190]', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 720 })
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()

    const zoomButton = page.getByTestId('devices-inspector-zoom')
    await expect(zoomButton).toBeVisible()

    const boxes = await page.evaluate(() => {
      const inspector = document.querySelector('[data-testid="devices-inspector"]')
      const zoom = document.querySelector('[data-testid="devices-inspector-zoom"]')
      if (!(inspector instanceof HTMLElement) || !(zoom instanceof HTMLElement)) {
        throw new Error('Expected inspector and selected-device zoom button.')
      }
      const inspectorBox = inspector.getBoundingClientRect()
      const zoomBox = zoom.getBoundingClientRect()
      return {
        inspectorRight: inspectorBox.right,
        zoomRight: zoomBox.right,
        zoomLeft: zoomBox.left,
        inspectorLeft: inspectorBox.left,
      }
    })

    expect(boxes.zoomLeft).toBeGreaterThanOrEqual(boxes.inspectorLeft)
    expect(boxes.zoomRight).toBeLessThanOrEqual(boxes.inspectorRight + 1)

    // Tracking is offline here, so the TRACKING LOST alarm shows and the workspace
    // starts below it (DON-341): at 720 px high the inspector scrolls down to Zoom.
    // Scroll vertically only, after the width checks, so sideways overflow cannot hide.
    await page.getByTestId('devices-inspector').evaluate((inspector) => {
      const zoom = inspector.querySelector('[data-testid="devices-inspector-zoom"]')
      if (zoom === null) throw new Error('Expected the selected-device zoom button.')
      inspector.scrollTop += zoom.getBoundingClientRect().bottom - inspector.getBoundingClientRect().bottom + 16
    })
    await expect(zoomButton).toBeInViewport()
  })

  test('updates rendered breadcrumb colour, size, and global trail mode', async ({ page }, testInfo) => {
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()

    await expect.poll(async () => readTrackingLayerState(page)).toMatchObject({
      lineWidth: 8,
      dotRadius: 4,
    })

    await page.getByTestId('device-breadcrumb-color-alpha').click()
    await page.getByTestId('device-color-option-FF7A00').click()
    await page.getByTestId('breadcrumb-size-control').fill('12')
    await page.getByTestId('breadcrumb-mode-dots').click()

    await expect(page.getByTestId('breadcrumb-size-label')).toContainText(
      '12px dot diameter',
    )
    await expect(page.getByTestId('breadcrumb-mode-description')).toContainText(
      'Dots hide the live and history lines.',
    )
    await expect.poll(async () => formatTrackingLayerState(page)).toMatchObject({
      dotRadius: 6,
      lineWidth: 12,
      alphaBreadcrumbColor: '#FF7A00',
      breadcrumbFeatureKind: 'breadcrumb',
      lineFilter: expect.stringContaining('__hidden__'),
      dotFilter: expect.stringContaining('breadcrumb'),
    })
    await page.keyboard.press('Escape')
    await page.evaluate(() => { window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.7451, 51.9982], zoom: 16 }) })
    await expect.poll(() => renderedTrailKinds(page)).toEqual({ dots: true, lines: false })
    await page.screenshot({ path: testInfo.outputPath('don409-dots.png') })
    await page.getByTestId('open-devices-workspace').click()

    await page.getByTestId('breadcrumb-mode-line').click()
    await expect(page.getByTestId('breadcrumb-size-label')).toContainText('12px trail width')
    await expect(page.getByTestId('breadcrumb-mode-description')).toContainText(
      'Solid line hides breadcrumb dots. Isolated fixes appear as small circles. Dashes mark an unknown route. Do not count it as searched ground.',
    )

    await expect.poll(async () => formatTrackingLayerState(page)).toMatchObject({
      lineWidth: 12,
      dotFilter: expect.stringContaining('__hidden__'),
      lineFilter: expect.stringContaining('breadcrumbLine'),
    })
    await page.keyboard.press('Escape')
    await expect.poll(() => renderedTrailKinds(page)).toEqual({ dots: false, lines: true })
    await page.screenshot({ path: testInfo.outputPath('don409-lines.png') })
  })

  test('renders every retained fix as a dot even when positions are tightly grouped [DON-259]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('breadcrumb-mode-dots').click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('devices-workspace')).toBeHidden()

    const expectedCoordinates = await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) {
        throw new Error('Browser harness API unavailable.')
      }

      const fixBaseMs = Date.now() + 1_000
      const breadcrumbs = Array.from({ length: 4 }, (_entry, index) => ({
        id: `grouped-breadcrumb-${index + 1}`,
        device_id: 'alpha',
        lat: 51.997 + index * 0.00001,
        lon: -9.746 - index * 0.00001,
        altitude: null,
        speed: 2.5,
        battery: 84,
        accuracy: null,
        timestamp: new Date(fixBaseMs + index * 5_000).toISOString(),
        source: null,
        data_origin: 'live' as const,
        cache_age_seconds: null,
        device_cache_stale: false,
      }))

      await harness.injectTrackingSnapshot({
        devices: [
          {
            device_id: 'alpha',
            name: 'Alpha Team',
            status: 'online',
            last_seen: '2026-07-19T12:14:15.000Z',
            unique_id: null,
            category: null,
          },
        ],
        positions: [],
        breadcrumbs,
      })

      return breadcrumbs.map(
        (position) => `${position.lon.toFixed(5)}:${position.lat.toFixed(5)}`,
      ).sort()
    })

    await expect.poll(async () =>
      readAlphaBreadcrumbCoordinateKeys(page, 'grouped-breadcrumb-'),
    ).toEqual(
      expectedCoordinates,
    )
  })

  test('draws the oldest exact dots without paging after 10,000 fixes [SAR-FIELD-007]', async ({ page }) => {
    // The session-storage harness intentionally trims to 2,000 fixes. Route
    // this page's reads through the production SQLite query instead.
    await page.exposeFunction('readFixtureDots', readFixtureDots)
    await page.evaluate(async () => {
      const path = '/src/features/browser-validation/browser-harness-store.ts'
      const { getBrowserHarnessStore } = await import(path) as typeof import('../../src/features/browser-validation/browser-harness-store')
      const read = (window as Window & { readFixtureDots?: (input: unknown) => Promise<ReturnType<typeof readFixtureDots>> }).readFixtureDots!
      Object.assign(getBrowserHarnessStore(), {
        listExactBreadcrumbDotPage: async (input: unknown) => {
          const result = await read(input)
          return {
            ...result,
            history: { ...result.history, blocks: result.history.blocks.map((block) =>
              ({ ...block, xy: Float64Array.from(block.xy) })) },
          }
        },
      })
    })
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('breadcrumb-mode-dots').click()
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
      map.fitBounds([[-9.746, 51.996], [-9.72, 51.998]], { padding: 80, animate: false })
    })
    await expect.poll(() => page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
      const drawn = (layer: string, longitude: number) => {
        if (!map.getLayer(layer)) return false
        const { x, y } = map.project([longitude, 51.997])
        return map.queryRenderedFeatures([[x - 3, y - 3], [x + 3, y + 3]], { layers: [layer] })
          .some((feature) => feature.properties.deviceId === 'alpha' && feature.properties.featureKind === 'breadcrumb')
      }
      return {
        old: drawn('tracking-breadcrumbs-dots-history', -9.746),
        new: drawn('tracking-breadcrumbs-dots', -9.72),
        oldOnInspectionPage: drawn('tracking-breadcrumbs-dots', -9.746),
      }
    }), { timeout: 15_000 }).toEqual({ old: true, new: true, oldOnInspectionPage: false })
  })

  test('renders sparse breadcrumb cadence as a connected trail [DON-189]', async ({
    page,
  }) => {
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('breadcrumb-mode-line').click()
    await page.getByTestId('workspace-close-btn').click()
    await expect(page.getByTestId('devices-workspace')).toBeHidden()

    await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) {
        throw new Error('Browser harness API unavailable.')
      }

      const breadcrumbs = Array.from({ length: 6 }, (_entry, index) => ({
        id: `sparse-breadcrumb-${index + 1}`,
        device_id: 'alpha',
        lat: 51.997 + index * 0.004,
        lon: -9.746 - index * 0.006,
        altitude: null,
        speed: 2.5,
        battery: 84,
        accuracy: null,
        timestamp: new Date(Date.UTC(2026, 3, 10, 16, index * 6, 0)).toISOString(),
        source: null,
        data_origin: 'live' as const,
        cache_age_seconds: null,
        device_cache_stale: false,
      }))

      await harness.injectTrackingSnapshot({
        devices: [
          {
            device_id: 'alpha',
            name: 'Alpha Team',
            status: 'online',
            last_seen: '2026-04-10T17:00:00.000Z',
            unique_id: null,
            category: null,
          },
        ],
        positions: [
          {
            id: 'pos-alpha',
            device_id: 'alpha',
            lat: 52.017,
            lon: -9.776,
            altitude: null,
            speed: 3.5,
            battery: 82,
            accuracy: null,
            timestamp: '2026-04-10T17:00:00.000Z',
            source: null,
            data_origin: 'live',
            cache_age_seconds: null,
            device_cache_stale: false,
          },
        ],
        breadcrumbs,
      })
    })

    await expect
      .poll(async () => readSparseBreadcrumbLine(page), { timeout: 15_000 })
      .toMatchObject({
        hasLine: true,
        coversSparseTrail: true,
      })
    await page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      map.fitBounds([[-9.776, 51.997], [-9.746, 52.017]], { padding: 60, duration: 0 })
    })
    // Check every fixture vertex and each segment midpoint in the rendered layer,
    // independently of source vertex counts and viewport-dependent tile clipping.
    await expect.poll(() => page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      return Array.from({ length: 11 }, (_, index) => {
        const point = map.project([-9.746 - index * 0.003, 51.997 + index * 0.002])
        return map.queryRenderedFeatures([[point.x - 4, point.y - 4], [point.x + 4, point.y + 4]], { layers: ['tracking-breadcrumbs-line'] })
          .some((feature) => feature.properties.deviceId === 'alpha' && feature.properties.featureKind === 'breadcrumbLine')
      }).filter(Boolean).length
    }), { timeout: 15_000 }).toBe(11)
  })
})

test.describe('All devices docked after Zoom [DON-368]', () => {
  test.use({ viewport: { width: 1366, height: 768 } })

  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Docked Devices Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedTrackingWorkspace(page)
    await openWorkspacePanel(page, 'people')
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-workspace')).toBeVisible()
  })

  for (const width of [1180, 1920]) test(`Zoom keeps All devices on the right at ${width} [DON-405]`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1180 ? 640 : 1080 })
    const list = page.getByRole('dialog').filter({ has: page.getByTestId('devices-workspace') })
    const full = await list.boundingBox()
    expect(full!.x + full!.width).toBeCloseTo(width)
    await page.getByTestId('device-row-bravo').click()
    await page.getByTestId('devices-inspector-zoom').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    const narrow = await list.boundingBox()
    expect(narrow!.width).toBeLessThan(full!.width)
    expect(narrow!.x + narrow!.width).toBeCloseTo(width)
    const people = await page.getByTestId('ws-side').boundingBox()
    expect(people!.x + people!.width).toBeLessThanOrEqual(narrow!.x)
    await expect(page.getByTestId('open-devices-workspace')).toBeVisible()
    const map = await page.locator('.ws-map-area').boundingBox()
    expect(map!.width).toBeGreaterThanOrEqual(MIN_DOCKED_MAP_WIDTH_PX)
    expect(map!.x + map!.width).toBeLessThanOrEqual(people!.x)
    await expect.poll(() => targetPlacement(page, [-9.50722, 52.05944]), { timeout: 15_000 }).toBe('visible')
    await expect(page.getByTestId('device-zoom-bravo')).toBeFocused()
    await expect(page.getByTestId('device-zoom-bravo')).toBeInViewport({ ratio: 1 })
    const name = list.getByText('Name', { exact: true })
    expect(await name.evaluate((heading) => heading.scrollWidth <= heading.clientWidth)).toBe(true)
    const trust = page.getByTestId('device-trust-bravo')
    expect(await trust.evaluate((label) => label.scrollWidth <= label.clientWidth)).toBe(true)
    await page.getByTestId('device-zoom-alpha').click()
    await expect.poll(() => targetPlacement(page, [-9.74406, 51.99917]), { timeout: 15_000 }).toBe('visible')
    await page.getByTestId('devices-full-width').click()
    await expect(list).toHaveAttribute('aria-modal', 'true')
    await page.keyboard.press('Escape')
    await expect(list).toBeHidden()
    await expect(page.getByTestId('open-devices-workspace')).toBeVisible()
  })

  for (const wideFont of [false, true]) test(`compact Zoom keeps both device warnings readable and the alarm reachable${wideFont ? ' with a wide font' : ''} [DON-405]`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 640 })
    // Wider Linux fonts wrap the name and add a line above the two warnings.
    if (wideFont) await page.addStyleTag({ content: `
      .sar-device-list-scroll [data-testid="device-select-name-alpha"] { font-family: Verdana, "DejaVu Sans", sans-serif; font-size: 16px; }
    ` })
    await page.evaluate(async () => {
      const { useStationaryAttentionStore } = await import('/src/features/tracking/stationary-attention-store.ts')
      const { applyCurrentPositionRejections } = await import('/src/features/tracking/ingest-health-store.ts')
      useStationaryAttentionStore.setState({ byDevice: {
        alpha: {
          state: 'attention', acknowledged: false, elapsedMs: 1_200_000,
          sinceTimestamp: '2026-04-10T16:40:00.000Z', movementThresholdM: 15, latestFixUnreliable: true,
        },
      } })
      applyCurrentPositionRejections([{ deviceId: 'alpha', reason: 'invalid_coordinates', rowIndex: 1 }])
    })
    const zoom = page.getByTestId('device-zoom-alpha')
    await zoom.click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expect(zoom).toBeFocused()
    await expect.poll(() => uncoveredInsideMap(page, '[data-testid="ws-alarm-details"]')).toBe('inside')
    await page.getByTestId('ws-alarm-details').click({ trial: true })
    await expect(page.getByTestId('device-attention-alpha')).toContainText('latest fix uncorroborated')
    await expect(page.getByTestId('device-ingest-warning-alpha')).toHaveText('Position row rejected')
    await expect(page.getByTestId('device-row-alpha')).toBeInViewport({ ratio: 1 })
    if (wideFont) {
      const nameLines = await page.getByTestId('device-select-name-alpha').locator('p').first().evaluate((name) =>
        name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight))
      expect(nameLines).toBeGreaterThanOrEqual(2)
    }
    const gap = await page.getByTestId('device-status-alpha').evaluate((status) => {
      const label = document.createRange()
      label.selectNodeContents(status)
      const checkbox = document.querySelector('[data-testid="device-visibility-alpha"]')!
      return checkbox.getBoundingClientRect().left - label.getBoundingClientRect().right
    })
    expect(gap).toBeGreaterThanOrEqual(4)
    for (const id of ['device-attention-alpha', 'device-ingest-warning-alpha', 'device-select-name-alpha', 'device-zoom-alpha']) {
      const item = page.getByTestId(id)
      await expect(item).toBeInViewport({ ratio: 1 })
      expect(await item.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
          && [box.top + 1, box.bottom - 1].every((y) => element.contains(document.elementFromPoint(box.left + box.width / 2, y)))
      }), id).toBe(true)
    }
    await page.getByTestId('device-select-name-alpha').click()
    await zoom.click()
    await expect.poll(() => targetPlacement(page, [-9.74406, 51.99917]), { timeout: 15_000 }).toBe('visible')
  })

  test('Review and All devices take turns without hiding the map [DON-405]', async ({ page }) => {
    await page.getByTestId('device-zoom-bravo').click()
    await openMissionReview(page)
    const review = page.getByTestId('mission-review-docked-readonly-note')
    await expect(review).toBeVisible()
    await expect(page.getByTestId('devices-docked-note')).toBeHidden()
    // Both entry points must still work when their own dock is behind the other.
    await page.getByTestId('open-devices-workspace').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expect(review).toBeHidden()
    await openMissionReview(page)
    await expect(review).toBeVisible()
    await expect(page.getByTestId('devices-docked-note')).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(review).toBeHidden()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expect.poll(() => targetPlacement(page, [-9.50722, 52.05944]), { timeout: 15_000 }).toBe('visible')
  })

  test('puts the zoomed device in the map that is still visible beside the docked list, with People open', async ({ page }) => {
    await page.getByTestId('device-zoom-bravo').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expectMapTargetAt(page, [-9.50722, 52.05944])
    await expectCoordinateBarNamesNobody(page, 'Bravo Team')

    // Wait for the camera to settle, then check the device is left of the dock
    // and inside the map canvas, not underneath the list.
    await expect.poll(() => targetPlacement(page, [-9.50722, 52.05944]), { timeout: 15_000 }).toBe('visible')
  })

  test('keeps a device near the western map boundary visible beside the docked list', async ({ page }) => {
    await page.evaluate(async () => {
      const now = new Date().toISOString()
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: [{ device_id: 'edge', name: 'Edge Team', status: 'online', last_seen: now, unique_id: null, category: null }],
          positions: [{
            id: 'pos-edge', device_id: 'edge', lat: 52.05, lon: -10.84, altitude: null, speed: null, battery: null,
            accuracy: null, timestamp: now, source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
          }],
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: now, warning: null },
      )
    })
    await page.getByTestId('device-zoom-edge').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expect.poll(() => targetPlacement(page, [-10.84, 52.05]), { timeout: 15_000 }).toBe('visible')
  })

  test('says No position beside a device without a position, never green Online alone', async ({ page }) => {
    await page.evaluate(async () => {
      const now = new Date().toISOString()
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: [
            { device_id: 'alpha', name: 'Alpha Team', status: 'online', last_seen: now, unique_id: null, category: null },
            { device_id: 'nofix', name: 'Charlie Team', status: 'online', last_seen: now, unique_id: null, category: null },
          ],
          positions: [{
            id: 'pos-alpha', device_id: 'alpha', lat: 51.99917, lon: -9.74406, altitude: null, speed: null, battery: null,
            accuracy: null, timestamp: now, source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
          }],
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: now, warning: null },
      )
    })
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()

    await expect(page.getByTestId('device-trust-nofix')).toBeVisible()
    await expect(page.getByTestId('device-trust-nofix')).toHaveText('No position')
    await expect(page.getByTestId('device-status-nofix')).not.toHaveClass(/text-emerald/)
    // A live position needs no extra words.
    await expect(page.getByTestId('device-trust-alpha')).toHaveCount(0)
  })

  test('writes the selected device position as Irish Grid first, lat/lon beneath, and Outside Ireland abroad [DON-377]', async ({ page }) => {
    await page.evaluate(async () => {
      const now = new Date().toISOString()
      const position = (deviceId: string, lat: number, lon: number) => ({
        id: `pos-${deviceId}`, device_id: deviceId, lat, lon, altitude: null, speed: null, battery: null,
        accuracy: null, timestamp: now, source: null, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
      })
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: [
            { device_id: 'alpha', name: 'Alpha Team', status: 'online', last_seen: now, unique_id: null, category: null },
            { device_id: 'abroad', name: 'Delta Team', status: 'online', last_seen: now, unique_id: null, category: null },
          ],
          // Carrauntoohil Summit from the Kerry golden fixtures, and Paris.
          positions: [position('alpha', 51.99917, -9.74406), position('abroad', 48.8566, 2.3522)],
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: now, warning: null },
      )
    })

    await page.getByTestId('device-row-alpha').click()
    const grid = page.getByTestId('device-inspector-grid-alpha')
    const latLon = page.getByTestId('device-inspector-latlon-alpha')
    await expect(grid).toHaveText('V 80269 84392')
    await expect(latLon).toHaveText('51.99917, -9.74406')
    const [gridBox, latLonBox] = await Promise.all([grid.boundingBox(), latLon.boundingBox()])
    expect(gridBox !== null && latLonBox !== null && gridBox.y < latLonBox.y).toBe(true)
    const [gridSize, latLonSize] = await Promise.all([
      grid.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
      latLon.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
    ])
    expect(gridSize).toBeGreaterThan(latLonSize)

    await page.getByTestId('device-row-abroad').click()
    await expect(page.getByTestId('device-inspector-grid-abroad')).toHaveText('Outside Ireland')
    await expect(page.getByTestId('device-inspector-latlon-abroad')).toHaveText('48.85660, 2.35220')
  })

  test('leaves the coordinate readouts and Map Tools uncovered beside the docked list', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    for (const testId of ['coords-grid', 'coords-wgs84', 'coords-dms', 'drawing-toolbar']) {
      await expect.poll(() => page.evaluate((id) => {
        const element = document.querySelector(`[data-testid="${id}"]`)
        const dock = document.querySelector('[data-testid="devices-workspace"]')?.closest('[role="dialog"]')
        if (element === null || dock === null || dock === undefined) return 'missing'
        const box = element.getBoundingClientRect()
        if (box.width === 0) return 'not drawn'
        const x = box.left + Math.min(box.width, 40) / 2
        const y = box.top + box.height / 2
        const top = document.elementFromPoint(x, y)
        if (top === null || dock.contains(top)) return `covered by the dock at ${Math.round(x)},${Math.round(y)}`
        // Not clipped by an overflow-hidden parent either.
        let parent = element.parentElement
        while (parent !== null) {
          const style = getComputedStyle(parent)
          if (style.overflow !== 'visible' || style.overflowX !== 'visible') {
            const clip = parent.getBoundingClientRect()
            if (box.left < clip.left - 1 || box.right > clip.right + 1) return `clipped by ${parent.dataset.testid ?? parent.className}`
          }
          parent = parent.parentElement
        }
        return 'visible'
      }, testId), { timeout: 10_000, message: testId }).toBe('visible')
    }
    // The readouts wrap onto more rows here, so the map scale must sit above the taller bar.
    await expect.poll(() => page.evaluate(() => {
      const scale = document.querySelector('[data-testid="map-scale-readout"]')?.getBoundingClientRect()
      const bar = document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect()
      if (scale === undefined || bar === undefined) return 'missing'
      return scale.bottom <= bar.top ? 'clear' : `scale bottom ${Math.round(scale.bottom)} overlaps bar top ${Math.round(bar.top)}`
    }), { timeout: 10_000 }).toBe('clear')
  })

  test('fits the open Map Tools panels inside the map beside the docked list', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expectMapToolsPanelsInsideMap(page)
    await expectMapScaleClear(page, 'All devices docked at 1366')
  })

  test('[Codex r2] keeps the GPX coverage notice clear of the scale and Map Tools when the coordinate bar wraps', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await hoverMapForReadouts(page)
    await page.evaluate(async () => {
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: 'Layout fixture: 2 of 5 GPX tracks are not shown on the map.' })
    })
    await expect(page.getByTestId('gpx-map-coverage-notice')).toBeVisible()
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect().height ?? 0)))
      .toBeGreaterThan(80)
    await expectMapScaleClear(page, 'GPX notice, Map Tools closed')
    await expect.poll(() => uncovered(page, 'gpx-map-coverage-notice'), { timeout: 10_000 }).toBe('uncovered')
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click()
    await expectMapScaleClear(page, 'GPX notice, Measure open')
    await expect.poll(() => page.evaluate(() => {
      const tools = document.querySelector('[data-testid="drawing-toolbar"]')?.getBoundingClientRect()
      const notice = document.querySelector('[data-testid="gpx-map-coverage-notice"]')?.getBoundingClientRect()
      if (tools === undefined || notice === undefined) return 'missing'
      const meets = tools.left < notice.right && notice.left < tools.right && tools.top < notice.bottom && notice.top < tools.bottom
      return meets ? `Map Tools ends ${Math.round(tools.bottom)}, notice starts ${Math.round(notice.top)}` : 'apart'
    }), { timeout: 10_000 }).toBe('apart')
    await expect.poll(() => uncovered(page, 'gpx-map-coverage-notice'), { timeout: 10_000 }).toBe('uncovered')
  })

  test('[Codex r1] keeps a map warning readable over the scale and open Map Tools beside the docked list', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await raiseTrackingOverlayWarning(page)
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
    await expectMapWarningsOnTop(page, 'All devices docked at 1366 with Measure open')
  })

  test('[Codex r5] keeps the whole map scale and every map warning uncovered on the narrow docked map', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.ws-map-area')?.getBoundingClientRect().width ?? 0)))
      .toBeLessThanOrEqual(560)
    await expect.poll(() => page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      map?.jumpTo({ center: [-9, 52], zoom: 13.74, bearing: 0, pitch: 0 })
      return map?.isMoving() === false ? 'still' : 'moving'
    })).toBe('still')
    await raiseTrackingOverlayWarning(page, ['tracking', 'measurements', 'drawings'])
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(3)
    await expect(page.getByTestId('map-scale-label')).toBeVisible()
    // The bar, every tick label, the end label and its unit are drawn with nothing over them.
    await expect.poll(() => page.evaluate(() => {
      const scale = document.querySelector('[data-testid="map-scale-readout"]')
      if (!(scale instanceof HTMLElement)) return 'missing'
      const previous = scale.style.pointerEvents
      scale.style.pointerEvents = 'auto'
      for (const child of scale.querySelectorAll<HTMLElement>('*')) child.style.pointerEvents = 'auto'
      try {
        const parts = [...scale.querySelectorAll<HTMLElement>('[data-testid="map-scale-bar"], [data-testid="map-scale-tick"], [data-testid="map-scale-label"], [data-testid="map-scale-unit"]')]
        if (parts.length < 4) return `only ${parts.length} scale parts`
        for (const part of parts) {
          const box = part.getBoundingClientRect()
          const y = box.top + box.height / 2
          for (const x of [box.left + 1, box.left + box.width / 2, box.right - 1]) {
            const top = document.elementFromPoint(x, y)
            if (top === null || !scale.contains(top)) {
              return `${part.dataset.testid} "${part.textContent}" covered at ${Math.round(x)},${Math.round(y)} by ${top?.getAttribute('data-testid') ?? top?.className ?? 'nothing'}`
            }
          }
        }
        return 'uncovered'
      } finally {
        scale.style.pointerEvents = previous
        for (const child of scale.querySelectorAll<HTMLElement>('*')) child.style.pointerEvents = ''
      }
    }), { timeout: 10_000 }).toBe('uncovered')
    await expectMapWarningsOnTop(page, 'full warning stack over the 480 px docked map')
  })

  test('[Codex r6] keeps a tile-failure warning and the GPX notice in separate bands on the narrow docked map', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await hoverMapForReadouts(page)
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect().height ?? 0)))
      .toBeGreaterThan(80)
    // Every new OpenTopoMap tile fails, so the map shows its short tile-failure warning.
    await page.context().route('https://*.opentopomap.org/**', (route) => route.abort())
    await page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      map?.jumpTo({ center: [-8.2, 53.3], zoom: 12.3 })
    })
    await expect(page.getByTestId('map-degraded-alert')).toContainText(/tiles failed/i, { timeout: 15_000 })
    await page.evaluate(async () => {
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: 'Layout fixture: 2 of 5 GPX tracks are not shown on the map because they could not be drawn.' })
    })
    await expect(page.getByTestId('gpx-map-coverage-notice')).toBeVisible()
    await expect.poll(() => page.evaluate(() => {
      const notice = document.querySelector('[data-testid="gpx-map-coverage-notice"]')?.getBoundingClientRect()
      const alerts = document.querySelector('[data-testid="map-degraded-alert"]')?.getBoundingClientRect()
      const scale = document.querySelector('[data-testid="map-scale-readout"]')?.getBoundingClientRect()
      if (notice === undefined || alerts === undefined || scale === undefined) return 'missing'
      if (alerts.bottom > notice.top) return `warnings end ${Math.round(alerts.bottom)}, notice starts ${Math.round(notice.top)}`
      if (notice.bottom > scale.top) return `notice ends ${Math.round(notice.bottom)}, scale starts ${Math.round(scale.top)}`
      return 'separate'
    }), { timeout: 10_000 }).toBe('separate')
    await expect.poll(() => uncovered(page, 'gpx-map-coverage-notice'), { timeout: 10_000 }).toBe('uncovered')
    await expectMapWarningsOnTop(page, 'tile warning with the GPX notice')
  })

  test('keeps the map warnings above the wrapped coordinate bar beside the docked list', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()
    await hoverMapForReadouts(page)
    await page.evaluate(async () => {
      const [{ useMapOverlayWarningStore }, { createMapOverlaySyncWarning }] = await Promise.all([
        import('/src/features/map/map-overlay-warning-store.ts'),
        import('/src/lib/map-health.ts'),
      ])
      const warning = createMapOverlaySyncWarning('tracking', 'tracking')
      useMapOverlayWarningStore.getState().raiseWarning({ ...warning, registrationId: 'layout-fixture-tracking' as typeof warning.registrationId })
    })
    await expect(page.getByTestId('map-degraded-alert')).toBeVisible()
    // The bar must really have wrapped past the old fixed 80 px clearance.
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect().height ?? 0)))
      .toBeGreaterThan(80)
    await expect.poll(() => page.evaluate(() => {
      const alerts = document.querySelector('[data-testid="map-degraded-alert"]')?.getBoundingClientRect()
      const bar = document.querySelector('[data-testid="coordinate-display"]')?.getBoundingClientRect()
      if (alerts === undefined || bar === undefined) return 'missing'
      return alerts.bottom <= bar.top ? 'clear' : `warnings end ${Math.round(alerts.bottom)}, bar starts ${Math.round(bar.top)}`
    }), { timeout: 10_000 }).toBe('clear')
  })

  test('keeps the filter, search and keyboard focus when Zoom docks the list', async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 640 })
    await page.getByTestId('device-filter-stale').click()
    await page.getByTestId('device-list-search').fill('Bravo')
    await expect(page.getByTestId('device-row-alpha')).toBeHidden()

    await page.getByTestId('device-zoom-bravo').focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('devices-docked-note')).toContainText('Full width')
    await expect(page.getByTestId('devices-docked-note')).toContainText('Breadcrumb Display')
    await expect(page.getByTestId('devices-docked-note')).toBeInViewport({ ratio: 1 })

    await expect(page.getByTestId('device-filter-stale')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('device-list-search')).toHaveValue('Bravo')
    await expect(page.getByTestId('device-row-alpha')).toBeHidden()
    await expect(page.getByTestId('device-zoom-bravo')).toBeFocused()
  })

  test('keeps each device\'s position trust in words beside its name, and does not claim the map is live', async ({ page }) => {
    await page.getByTestId('device-zoom-alpha').click()
    await expect(page.getByTestId('devices-docked-note')).toBeVisible()

    // Bravo's position is stale: colour alone must not say so.
    await expect(page.getByTestId('device-trust-bravo')).toBeVisible()
    await expect(page.getByTestId('device-trust-bravo')).toHaveText('Stale')
    // Tracking is offline in this fixture, so Alpha's position is the last known one.
    await expect(page.getByTestId('device-trust-alpha')).toBeVisible()
    await expect(page.getByTestId('device-trust-alpha')).toHaveText('Last known')
    await expect(page.getByTestId('devices-docked-note')).not.toContainText('live')
  })
})

test.describe('Operational tracking overlay readiness [DON-263]', () => {
  test('renders current positions and breadcrumbs while basemap tiles remain pending', async ({
    context,
    page,
  }) => {
    let releaseTiles = () => undefined
    const tileGate = new Promise<void>((resolve) => {
      releaseTiles = resolve
    })
    let heldTileCount = 0

    await context.route('https://tile.opentopomap.org/**', async (route) => {
      heldTileCount += 1
      await tileGate
      await route.abort().catch(() => undefined)
    })

    try {
      await page.goto('/?missionHarness=1')
      await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10_000 })
      await page.waitForSelector('canvas', { timeout: 15_000 })
      await openMissionPanel(page)
      await page.getByTestId('mission-name-input').fill('Pending Basemap Mission')
      await page.getByTestId('mission-start-btn').click()
      await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
      await seedTrackingWorkspace(page)

      await expect.poll(() => heldTileCount).toBeGreaterThan(0)
      await expect.poll(async () => readOperationalTrackingState(page)).toMatchObject({
        styleLoaded: false,
        currentPositionCount: 2,
        breadcrumbFeatureCount: 1,
        renderedOperationalFeatureCount: expect.any(Number),
      })
      await expect
        .poll(async () => (await readOperationalTrackingState(page)).renderedOperationalFeatureCount)
        .toBeGreaterThan(0)
    } finally {
      releaseTiles()
      await context.unrouteAll({ behavior: 'ignoreErrors' })
    }
  })
})

async function clickInsideLowerListArea(page: import('@playwright/test').Page) {
  const list = page.getByTestId('device-list-scroll')
  const box = await list.boundingBox()
  if (box === null) {
    throw new Error('Device list scroll area is unavailable.')
  }

  await list.click({
    position: {
      x: Math.min(320, Math.max(8, box.width - 8)),
      y: Math.max(8, box.height - 8),
    },
  })
}

async function readOperationalTrackingState(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }

    const source = map.getSource('tracking') as
      | { getData: () => Promise<GeoJSON.FeatureCollection> }
      | undefined
    const features = source === undefined ? [] : (await source.getData()).features
    const countKind = (featureKind: string) =>
      features.filter((feature) => feature.properties?.featureKind === featureKind).length

    return {
      styleLoaded: map.isStyleLoaded(),
      currentPositionCount: countKind('device'),
      breadcrumbFeatureCount:
        countKind('breadcrumb') + countKind('breadcrumbLine') + countKind('breadcrumbLoneFix'),
      renderedOperationalFeatureCount: map.queryRenderedFeatures(undefined, {
        layers: [
          'tracking-devices-circle',
          'tracking-breadcrumbs-line',
          'tracking-breadcrumbs-lone-fix',
          'tracking-breadcrumbs-dots',
        ],
      }).length,
    }
  })
}

async function formatTrackingLayerState(page: import('@playwright/test').Page) {
  const state = await readTrackingLayerState(page)

  return {
    ...state,
    lineFilter: JSON.stringify(state.lineFilter),
    dotFilter: JSON.stringify(state.dotFilter),
  }
}

async function readTrackingLayerState(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const map = (
      window as Window & {
        __SARTRACKER_MAP__?: {
          getFilter: (layerId: string) => unknown
          getLayer: (layerId: string) => unknown
          getPaintProperty: (layerId: string, property: string) => unknown
          getSource: (sourceId: string) => unknown
          isStyleLoaded: () => boolean
        }
      }
    ).__SARTRACKER_MAP__

    if (map === undefined) {
      throw new Error('Map instance is unavailable.')
    }

    const alphaBreadcrumb = map.queryRenderedFeatures(undefined, {
      layers: ['tracking-breadcrumbs-dots'],
    }).find(
      (feature) =>
        feature.properties?.deviceId === 'alpha' &&
        feature.properties.featureKind === 'breadcrumb',
    )

    return {
      sourceFound: map.getSource('tracking') !== undefined,
      styleLoaded: map.isStyleLoaded(),
      lineFilter: map.getLayer('tracking-breadcrumbs-line') === undefined
        ? null
        : map.getFilter('tracking-breadcrumbs-line'),
      dotFilter: map.getLayer('tracking-breadcrumbs-dots') === undefined
        ? null
        : map.getFilter('tracking-breadcrumbs-dots'),
      lineWidth: map.getLayer('tracking-breadcrumbs-line') === undefined
        ? null
        : map.getPaintProperty('tracking-breadcrumbs-line', 'line-width'),
      dotRadius: map.getLayer('tracking-breadcrumbs-dots') === undefined
        ? null
        : map.getPaintProperty('tracking-breadcrumbs-dots', 'circle-radius'),
      alphaBreadcrumbColor: alphaBreadcrumb?.properties?.color,
      breadcrumbFeatureKind: alphaBreadcrumb?.properties?.featureKind,
    }
  })
}

/** Check visible geometry including the independent Mission History layers. */
async function renderedTrailKinds(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
    if (!map.loaded()) return null
    const layers = map.getStyle().layers.filter(({ id }) =>
      id.startsWith('tracking-breadcrumbs-') || id.startsWith('coverage-')).map(({ id }) => id)
    const ids = map.queryRenderedFeatures({ layers }).map(({ layer }) => layer.id)
    return {
      dots: ids.some((id) => id.startsWith('tracking-breadcrumbs-dots')),
      lines: ids.some((id) => !id.startsWith('tracking-breadcrumbs-dots')),
    }
  })
}

async function readSparseBreadcrumbLine(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const map = (
      window as Window & {
        __SARTRACKER_MAP__?: {
          getSource: (sourceId: string) => { getData: () => Promise<{ features?: Array<{ properties?: { featureKind?: string; deviceId?: string }; geometry?: { coordinates?: unknown[] } }> }> } | undefined
          querySourceFeatures: (sourceId: string) => Array<{
            geometry?: { type?: string; coordinates?: unknown[] }
            properties?: { featureKind?: string; deviceId?: string }
          }>
        }
      }
    ).__SARTRACKER_MAP__

    const source = map?.getSource('tracking')
    const sourceData = await source?.getData()
    const features = source === undefined ? [] : (map?.querySourceFeatures('tracking') ?? [])
    const lineFeatures =
      features.filter(
        (feature) =>
          feature.properties?.featureKind === 'breadcrumbLine' &&
          feature.properties.deviceId === 'alpha' &&
          feature.geometry?.type === 'LineString',
      ) ?? []

    return {
      lineCount: lineFeatures.length,
      coordinateCount: lineFeatures.reduce(
        (total, feature) => total + (feature.geometry?.coordinates?.length ?? 0),
        0,
      ),
      hasLine: lineFeatures.length > 0,
      // querySourceFeatures reports loaded, clipped vector tiles: their vertex
      // counts change with viewport height. Check complete source geometry while
      // retaining the independent rendered vertex/segment checks in the test.
      coversSparseTrail:
        (sourceData?.features ?? []).filter((feature) => feature.properties?.featureKind === 'breadcrumbLine' && feature.properties.deviceId === 'alpha').reduce(
          (total, feature) => total + (feature.geometry?.coordinates?.length ?? 0),
          0,
        ) >= 6,
    }
  })
}

async function readAlphaBreadcrumbCoordinateKeys(
  page: import('@playwright/test').Page,
  sourcePositionIdPrefix?: string,
): Promise<readonly string[]> {
  return page.evaluate((expectedSourcePositionIdPrefix) => {
    const map = (
      window as Window & {
        __SARTRACKER_MAP__?: {
          querySourceFeatures: (sourceId: string) => Array<{
            geometry?: { type?: string; coordinates?: unknown[] }
            properties?: {
              featureKind?: string
              deviceId?: string
              sourcePositionId?: string
            }
          }>
        }
      }
    ).__SARTRACKER_MAP__

    const coordinateKeys = (map?.querySourceFeatures('tracking-breadcrumb-dots-exact') ?? [])
      .filter(
        (feature) =>
          feature.properties?.featureKind === 'breadcrumb' &&
          feature.properties.deviceId === 'alpha' &&
          (expectedSourcePositionIdPrefix === undefined ||
            feature.properties.sourcePositionId?.startsWith(
              expectedSourcePositionIdPrefix,
            ) === true) &&
          feature.geometry?.type === 'Point',
      )
      .flatMap((feature) => {
        const coordinates = feature.geometry?.coordinates
        const lon = coordinates?.[0]
        const lat = coordinates?.[1]
        return typeof lon === 'number' && typeof lat === 'number'
          ? [`${lon.toFixed(5)}:${lat.toFixed(5)}`]
          : []
      })

    return [...new Set(coordinateKeys)].sort()
  }, sourcePositionIdPrefix)
}

/** Synthetic SQLite read. Playwright transports typed arrays as plain arrays. */
function readFixtureDots(input: import('../../src/infrastructure/mission-store/tauri-mission-store').ExactBreadcrumbDotPageQuery) {
  const require = createRequire(import.meta.url)
  const Database = require('better-sqlite3') as new (path: string) => {
    exec: (sql: string) => void
    prepare: (sql: string) => { run: (id: string) => void }
    close: () => void
  }
  const { listExactBreadcrumbDotPage } = require('../../electron/breadcrumb-dot-query.cjs') as {
    listExactBreadcrumbDotPage: (db: unknown, query: typeof input) =>
      import('../../src/infrastructure/mission-store/tauri-mission-store').ExactBreadcrumbDotPage
  }
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE missions (id, start_time);
      CREATE TABLE devices (mission_id, device_id);
      CREATE TABLE mission_events (id TEXT PRIMARY KEY, mission_id TEXT, event_type TEXT, timestamp TEXT, details_json TEXT);
      CREATE TABLE positions (id TEXT PRIMARY KEY, mission_id, device_id, source_position_id, lat, lon, timestamp, timestamp_source, data_origin);
      CREATE INDEX device_time ON positions(mission_id, device_id, timestamp);
    `)
    db.prepare("INSERT INTO missions VALUES (?, '2026-01-01T00:00:00.000Z')").run(input.missionId)
    db.prepare("INSERT INTO devices VALUES (?, 'alpha')").run(input.missionId)
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<10002)
      INSERT INTO positions SELECT CAST(i AS TEXT), ?, 'alpha', NULL, 51.997,
      CASE WHEN i<3 THEN -9.746 ELSE -9.72 END, strftime('%Y-%m-%dT%H:%M:%fZ','2026-01-01','+'||i||' seconds'),
      'fix', 'live' FROM seq`).run(input.missionId)
    const result = listExactBreadcrumbDotPage(db, input)
    if (!result.history || result.history.count !== 3 || result.pagePositionCount !== 10_000) {
      throw new Error('Expected 10,000 inspected fixes and 3 earlier dots.')
    }
    return { ...result, history: { ...result.history,
      blocks: result.history.blocks.map((block) => ({ ...block, xy: [...block.xy] })) } }
  } finally {
    db.close()
  }
}

async function seedTrackingWorkspace(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    const harness = window.__SARTRACKER_BROWSER_HARNESS__
    if (harness === undefined) {
      throw new Error('Browser harness API unavailable.')
    }

    const fixBaseMs = Date.now() + 1_000
    await harness.injectTrackingSnapshot(
      {
        devices: [
          {
            device_id: 'alpha',
            name: 'Alpha Team',
            status: 'online',
            last_seen: '2026-04-10T17:00:00.000Z',
            unique_id: null,
            category: null,
          },
          {
            device_id: 'bravo',
            name: 'Bravo Team',
            status: 'offline',
            last_seen: '2026-04-10T16:40:00.000Z',
            unique_id: null,
            category: null,
          },
        ],
        positions: [
          {
            id: 'pos-alpha',
            device_id: 'alpha',
            lat: 51.99917,
            lon: -9.74406,
            altitude: null,
            speed: 3.5,
            battery: 82,
            accuracy: null,
            timestamp: new Date(fixBaseMs + 20_000).toISOString(),
            source: null,
            data_origin: 'live',
            cache_age_seconds: null,
            device_cache_stale: false,
          },
          {
            id: 'pos-bravo',
            device_id: 'bravo',
            lat: 52.05944,
            lon: -9.50722,
            altitude: null,
            speed: null,
            battery: null,
            accuracy: null,
            timestamp: new Date(fixBaseMs + 15_000).toISOString(),
            source: null,
            data_origin: 'cache',
            cache_age_seconds: 1200,
            device_cache_stale: true,
          },
        ],
        breadcrumbs: [
          {
            id: 'breadcrumb-alpha-1',
            device_id: 'alpha',
            lat: 51.9975,
            lon: -9.7462,
            altitude: null,
            speed: 2.5,
            battery: 84,
            accuracy: null,
            timestamp: new Date(fixBaseMs).toISOString(),
            source: null,
            data_origin: 'live',
            cache_age_seconds: null,
            device_cache_stale: false,
          },
          {
            id: 'breadcrumb-alpha-2',
            device_id: 'alpha',
            lat: 51.9982,
            lon: -9.7451,
            altitude: null,
            speed: 2.9,
            battery: 83,
            accuracy: null,
            timestamp: new Date(fixBaseMs + 10_000).toISOString(),
            source: null,
            data_origin: 'live',
            cache_age_seconds: null,
            device_cache_stale: false,
          },
        ],
      },
      {
        mode: 'offline',
        consecutiveFailures: 1,
        recovered: false,
        lastSuccessAt: '2026-04-10T17:00:00.000Z',
        warning: 'OFFLINE MODE — showing last known positions.',
      },
    )
  })
}

/**
 * Rests the pointer on the open map so the coordinate bar holds full cursor readouts; they are
 * blank while the pointer is off the map (DON-372), and the wrap checks need real values.
 */
async function hoverMapForReadouts(page: import('@playwright/test').Page): Promise<void> {
  const canvas = await page.locator('.maplibregl-canvas').boundingBox()
  expect(canvas).not.toBeNull()
  await page.mouse.move(Math.round(canvas!.x + canvas!.width * 0.7), Math.round(canvas!.y + canvas!.height * 0.45))
  await expect(page.getByTestId('coords-grid')).not.toHaveText('—')
}

/** Distance in metres between two same-square Irish Grid references such as "V 81215 84740". */
function gridDistanceMetres(first: string, second: string): number {
  const parse = (reference: string) => {
    const match = /^([A-Z]) (\d{5}) (\d{5})$/u.exec(reference.trim())
    if (match === null) throw new Error(`Not a 10-figure grid reference: ${reference}`)
    return { square: match[1], easting: Number(match[2]), northing: Number(match[3]) }
  }
  const a = parse(first)
  const b = parse(second)
  if (a.square !== b.square) return Number.POSITIVE_INFINITY
  return Math.hypot(a.easting - b.easting, a.northing - b.northing)
}

/** Check the settled target against the actual map canvas and the right-hand list. */
async function targetPlacement(page: import('@playwright/test').Page, target: [number, number]): Promise<string> {
  return page.evaluate((lngLat) => {
    const map = (window as Window & { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
    if (map.isMoving()) return 'moving'
    const canvas = map.getCanvas().getBoundingClientRect()
    const dock = document.querySelector('[data-testid="devices-workspace"]')?.closest('[role="dialog"]')?.getBoundingClientRect()
    if (dock === undefined) return 'no dock'
    const point = map.project(lngLat)
    const x = canvas.left + point.x
    const y = canvas.top + point.y
    return x < dock.left - 16 && x > canvas.left + 16 && x < canvas.right - 16 && y > canvas.top + 16 && y < canvas.bottom - 16
      ? 'visible'
      : `hidden at ${Math.round(x)},${Math.round(y)}; dock starts ${Math.round(dock.left)}, map ${Math.round(canvas.left)}-${Math.round(canvas.right)}`
  }, target)
}

test.describe('Review docked at the narrowest supported width [DON-368]', () => {
  test.use({ viewport: { width: 1180, height: 768 } })

  test.beforeEach(async ({ page }) => {
    await serveBlankTiles(page)
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Narrow Review Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await seedTrackingWorkspace(page)
    await openWorkspacePanel(page, 'people')
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'false')
  })

  test('Zoom temporarily hides Review and Escape restores it on the left [DON-405]', async ({ page }) => {
    const review = page.getByTestId('mission-review-docked-readonly-note')
    await page.getByTestId('open-devices-workspace').click()
    await page.getByTestId('device-zoom-alpha').click()
    await expect(review).toBeHidden()
    await expect.poll(() => targetPlacement(page, [-9.74406, 51.99917]), { timeout: 15_000 }).toBe('visible')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('devices-workspace')).toBeHidden()
    await expect(review).toBeVisible()
    const panel = page.getByRole('dialog').filter({ has: review })
    expect((await panel.boundingBox())!.x).toBe(0)
    await expect.poll(() => uncoveredInsideMap(page, '[data-testid="ws-alarm-details"]')).toBe('inside')
  })

  test('keeps a usable map, Map Tools and the alarm action beside Review and People', async ({ page }) => {
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.ws-map-area')?.getBoundingClientRect().width ?? 0)))
      .toBeGreaterThanOrEqual(MIN_DOCKED_MAP_WIDTH_PX)
    await expect.poll(() => uncoveredInsideMap(page, '[data-testid="ws-alarm-details"]'), { timeout: 10_000 }).toBe('inside')
    await expectMapToolsPanelsInsideMap(page)
    await expectMapScaleClear(page, 'Review docked at 1180')
  })

  // The map takes clicks on the warning cards, which are not interaction boundaries, so Measure works through them.
  test('[Codex r7] Measure clicks reach the map through a warning card while the warnings show', async ({ page }) => {
    await raiseTrackingOverlayWarning(page, ['tracking', 'measurements'])
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
    const area = await page.locator('.ws-map-area').boundingBox()
    const tools = await page.getByTestId('drawing-toolbar').boundingBox()
    const card = await page.getByTestId('map-overlay-warning-layout-fixture-tracking').locator('p').last().boundingBox()
    expect(area).not.toBeNull()
    expect(tools).not.toBeNull()
    expect(card).not.toBeNull()
    // First point on open map right of Map Tools, above the warnings; second on the warning card's text below Map Tools.
    const firstX = (tools!.x + tools!.width + area!.x + area!.width) / 2
    const cardTextTop = Math.max(card!.y, tools!.y + tools!.height)
    expect(card!.y + card!.height - cardTextTop).toBeGreaterThan(10)
    await page.mouse.click(firstX, area!.y + area!.height * 0.3)
    await page.mouse.click(card!.x + card!.width / 2, (cardTextTop + card!.y + card!.height) / 2)
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    await expect(page.getByTestId('map-overlay-warning-layout-fixture-tracking')).toBeVisible()
    await page.getByTestId('drawing-toolbar-collapse').click()
    await expectMapWarningsOnTop(page, 'after measuring through a warning, Map Tools closed')
  })

  test('[Codex r2] measures, reads, clears and closes Map Tools beside Review while map warnings stay showing', async ({ page }) => {
    await raiseTrackingOverlayWarning(page, ['tracking', 'measurements'])
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(2)
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
    await expectMapToolsApartFromAlerts(page, 'Measure open')

    // Two map clicks where the map itself is on top, once Measure is armed (CI on PR #127).
    await expect(page.getByTestId('measurement-status')).toContainText('Click the first point')
    const [first, second] = await clearMapPoints(page, 2, 50)
    await page.mouse.click(first.x, first.y)
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')
    await page.mouse.click(second.x, second.y)
    await expect(page.getByTestId('measurement-count')).toHaveText('1')

    // The result can be read: it is on screen and nothing is drawn over it.
    await page.getByTestId('measurement-list').scrollIntoViewIfNeeded()
    await expect(page.getByTestId('measurement-list')).toContainText(/\d+(\.\d+)?\s*(m|km)/)
    await expect.poll(() => uncovered(page, 'measurement-list'), { timeout: 10_000 }).toBe('uncovered')
    await expectMapToolsApartFromAlerts(page, 'measurement made')

    // Clear Measurements takes the real click (Playwright refuses a click another element would receive).
    await page.getByTestId('measurement-clear-btn').scrollIntoViewIfNeeded()
    await page.getByTestId('measurement-clear-btn').click()
    await page.getByTestId('measurement-clear-confirm-btn').click()
    await expect(page.getByTestId('measurement-count')).toHaveText('0')

    await page.getByTestId('drawing-toolbar-collapse').click()
    await expect(page.getByTestId('drawing-toolbar-expand')).toBeVisible()
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(2)
    await expectMapWarningsOnTop(page, 'Map Tools closed')
  })
})

test.describe('Review docked with People closed at the narrowest supported width [DON-368]', () => {
  test.use({ viewport: { width: 1180, height: 768 } })

  test('shows the tracking warnings on the map clear of the open Map Tools panels', async ({ page }) => {
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Narrow Review Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    // Tracking is up and one device has gone quiet, so that person is named on the map.
    await page.evaluate(async () => {
      const now = Date.now()
      const at = (ms: number) => new Date(ms).toISOString()
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: [
            { device_id: 'alpha', name: 'Alpha Team', status: 'online', last_seen: at(now), unique_id: null, category: null },
            { device_id: 'bravo', name: 'Bravo Team', status: 'offline', last_seen: at(now - 40 * 60_000), unique_id: null, category: null },
          ],
          positions: [
            { id: 'pos-alpha', device_id: 'alpha', lat: 51.99917, lon: -9.74406, altitude: null, speed: null, battery: null, accuracy: null, timestamp: at(now), source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false },
            { id: 'pos-bravo', device_id: 'bravo', lat: 52.05944, lon: -9.50722, altitude: null, speed: null, battery: null, accuracy: null, timestamp: at(now - 40 * 60_000), source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false },
          ],
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: at(now), warning: null },
      )
    })
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'true')
    await expect(page.getByTestId('ws-exceptions')).toBeVisible()

    await page.getByTestId('drawing-toolbar-expand').click()
    for (const tool of ['measure', 'marker_at_grid']) {
      await page.getByTestId(`drawing-tool-${tool}`).click()
      await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
      await expectMapToolsApartFromWarnings(page, tool)
    }

    // The red alarm appears while Map Tools is open: it pushes the warnings down
    // without resizing them, and Map Tools must follow (Codex round 5).
    await page.evaluate(async () => {
      const { useTrackingMapUpdateStore } = await import('/src/features/tracking/tracking-map-update-store.ts')
      useTrackingMapUpdateStore.getState().reportFailure('Layout fixture: the map could not draw the latest positions.')
    })
    await expect(page.getByTestId('ws-alarm')).toContainText('MAP NOT UPDATING')
    // Wait until the warnings have actually moved down under the alarm.
    await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.ws-exceptions') as HTMLElement).getPropertyValue('--ws-alarm-height')) || 0))
      .toBeGreaterThan(0)
    await expect(page.getByTestId('ws-exceptions')).toBeVisible()
    await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
    await expectMapToolsApartFromWarnings(page, 'marker_at_grid with the alarm')
  })
})

test.describe('Review docked with People closed at 1180x760 [DON-369]', () => {
  test.use({ viewport: { width: 1180, height: 760 } })

  test('[Codex r3] keeps the Map Tools header, collapse control and a scrolling body usable when the alarm and a full warning stack arrive', async ({ page }) => {
    await serveBlankTiles(page)
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Narrow Review Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    // Five teams have gone quiet: three are named on the map, then "+2 more".
    await page.evaluate(async () => {
      const now = Date.now()
      const at = (ms: number) => new Date(ms).toISOString()
      const quiet = ['alpha', 'bravo', 'charlie', 'delta', 'echo']
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: quiet.map((id) => ({ device_id: id, name: `${id} Team`, status: 'offline', last_seen: at(now - 40 * 60_000), unique_id: null, category: null })),
          positions: quiet.map((id, index) => ({ id: `pos-${id}`, device_id: id, lat: 52 + index * 0.01, lon: -9.6, altitude: null, speed: null, battery: null, accuracy: null, timestamp: at(now - 40 * 60_000), source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false })),
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: at(now), warning: null },
      )
    })
    await openMissionReview(page)
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'true')
    await expect(page.getByTestId('ws-exceptions-more')).toBeVisible()
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click()
    const body = page.locator('.sar-map-tools-body')
    await expect(body).toHaveAttribute('data-panel-open', 'true')
    const toolsHeight = () => page.evaluate(() => Math.round(document.querySelector('[data-testid="drawing-toolbar"]')?.getBoundingClientRect().height ?? 0))
    const roomyHeight = await toolsHeight()
    // One measurement, made while the map is clear, gives the right-hand pane its Clear control.
    // Measure is armed, and both clicks go where the map itself is on top: fixed points can fall
    // under the warning cards, which are taller on Linux fonts (CI on PR #127).
    await expect(page.getByTestId('measurement-status')).toContainText('Click the first point')
    const [first, second] = await clearMapPoints(page, 2, 50)
    await page.mouse.click(first.x, first.y)
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')
    await page.mouse.click(second.x, second.y)
    await expect(page.getByTestId('measurement-count')).toHaveText('1')

    // The alarm, the tracking rows with "more", and every overlay warning family arrive after Map Tools opened.
    await page.evaluate(async () => {
      const { useTrackingMapUpdateStore } = await import('/src/features/tracking/tracking-map-update-store.ts')
      useTrackingMapUpdateStore.getState().reportFailure('Layout fixture: the map could not draw the latest positions.')
    })
    await expect(page.getByTestId('ws-alarm')).toContainText('MAP NOT UPDATING')
    await raiseTrackingOverlayWarning(page, ['tracking', 'measurements', 'drawings'])
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(3)

    // Map Tools stays apart from every alert (DON-381 round 2) and, on this map, still has a usable height: the header and collapse control can be reached and the body scrolls.
    await expectMapToolsApartFromAlerts(page, 'alarm and full warning stack')
    await expect.poll(toolsHeight, { timeout: 10_000 }).toBeGreaterThanOrEqual(MAP_TOOLS_MIN_USABLE_HEIGHT_PX)
    await expect.poll(() => body.evaluate((element) => element.clientHeight), { timeout: 10_000 }).toBeGreaterThanOrEqual(96)
    await expect.poll(() => body.evaluate((element) => element.scrollHeight > element.clientHeight + 1)).toBe(true)
    await page.getByTestId('drawing-toolbar-collapse').scrollIntoViewIfNeeded()
    // Its "Map Tools" label is clear and can be clicked.
    await expect.poll(() => page.evaluate(() => {
      const collapse = document.querySelector('[data-testid="drawing-toolbar-collapse"]')
      if (collapse === null) return 'missing'
      const box = collapse.getBoundingClientRect()
      const top = document.elementFromPoint(box.left + 40, box.top + 12)
      return top !== null && collapse.contains(top) ? 'reachable' : `covered by ${top?.getAttribute('data-testid') ?? top?.className ?? 'nothing'}`
    }), { timeout: 10_000 }).toBe('reachable')
    // Codex r4: Map Tools' right-hand pane works while the warnings show, beside them, not over them (DON-381 round 2).
    await page.getByTestId('measurement-clear-btn').scrollIntoViewIfNeeded()
    await page.getByTestId('measurement-clear-btn').click()
    await page.getByTestId('measurement-clear-keep-btn').scrollIntoViewIfNeeded()
    await page.getByTestId('measurement-clear-keep-btn').click()
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
    await page.getByTestId('measurement-clear-btn').scrollIntoViewIfNeeded()
    await page.getByTestId('measurement-clear-btn').click()
    await page.getByTestId('measurement-clear-confirm-btn').scrollIntoViewIfNeeded()
    await page.getByTestId('measurement-clear-confirm-btn').click()
    await expect(page.getByTestId('measurement-count')).toHaveText('0')
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(3)
    // The warning stack stops below the tracking shortcuts and scrolls, so neither covers the other.
    await expect.poll(() => page.evaluate(() => {
      const shortcuts = document.querySelector('[data-testid="ws-exceptions"]')?.getBoundingClientRect()
      const alerts = document.querySelector('[data-testid="map-degraded-alert"]')?.getBoundingClientRect()
      if (shortcuts === undefined || alerts === undefined) return 'missing'
      return alerts.top >= shortcuts.bottom ? 'apart' : `warnings start ${Math.round(alerts.top)}, shortcuts end ${Math.round(shortcuts.bottom)}`
    }), { timeout: 10_000 }).toBe('apart')
    await expect.poll(() => uncovered(page, 'ws-exceptions-more'), { timeout: 10_000 }).toBe('uncovered')
    // A GPX notice keeps the order it had before DON-369: drawn over the warnings, never under them.
    await page.evaluate(async () => {
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: 'Layout fixture: 2 of 5 GPX tracks are not shown on the map.' })
    })
    await expect.poll(() => page.evaluate(() => {
      const notice = document.querySelector('[data-testid="gpx-map-coverage-notice"]')
      const alerts = document.querySelector('[data-testid="map-degraded-alert"]')
      if (notice === null || alerts === null) return 'missing'
      const a = notice.getBoundingClientRect()
      const b = alerts.getBoundingClientRect()
      const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right), top = Math.max(a.top, b.top), bottom = Math.min(a.bottom, b.bottom)
      if (left >= right || top >= bottom) return 'notice on top'
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      // The warnings never cover the notice, and Map Tools covers neither (DON-381 round 2).
      return hit !== null && alerts.contains(hit) ? 'covered by the warnings' : 'notice on top'
    }), { timeout: 10_000 }).toBe('notice on top')
    await expect.poll(toolsHeight, { timeout: 10_000 }).toBeGreaterThanOrEqual(MAP_TOOLS_MIN_USABLE_HEIGHT_PX)
    // Measure is still reachable by scrolling the body.
    await page.getByTestId('drawing-tool-measure').scrollIntoViewIfNeeded()
    await expect(page.getByTestId('drawing-tool-measure')).toBeVisible()

    // The warnings clear and Map Tools grows back to its full height.
    await page.evaluate(async () => {
      const [{ useTrackingMapUpdateStore }, { useMapOverlayWarningStore }] = await Promise.all([
        import('/src/features/tracking/tracking-map-update-store.ts'),
        import('/src/features/map/map-overlay-warning-store.ts'),
      ])
      useTrackingMapUpdateStore.getState().clearFailure()
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: null })
      for (const family of ['tracking', 'measurements', 'drawings']) {
        useMapOverlayWarningStore.getState().clearWarning(`layout-fixture-${family}` as never)
      }
    })
    await expect(page.getByTestId('map-degraded-alert')).toHaveCount(0)
    await expect.poll(toolsHeight, { timeout: 10_000 }).toBeGreaterThanOrEqual(roomyHeight - 1)
    await page.getByTestId('drawing-toolbar-collapse').scrollIntoViewIfNeeded()
    await page.getByTestId('drawing-toolbar-collapse').click()
    await expect(page.getByTestId('drawing-toolbar-expand')).toBeVisible()
  })
})

test.describe('Review docked with the alarm, a GPX notice and overlay failures at 1180x768 [DON-381]', () => {
  test.use({ viewport: { width: 1180, height: 768 } })

  for (const people of [false, true]) test(`never draws Map Tools, open or closed, over a safety alert${people ? ', with People docked too' : ''}`, async ({ page }) => {
    await raiseShortMapAlerts(page, people)
    await expectMapToolsApartFromAlerts(page, 'Map Tools closed')
    await page.getByTestId('drawing-toolbar-expand').click()
    await expectMapToolsApartFromAlerts(page, 'Map Tools open')
    for (const tool of ['measure', 'marker_at_grid']) {
      await page.getByTestId(`drawing-tool-${tool}`).click()
      await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
      await expectMapToolsApartFromAlerts(page, `${tool} open`)
      await expectMapWarningsOnTop(page, `${tool} open`)
      await expect.poll(() => uncovered(page, 'gpx-map-coverage-notice'), { timeout: 10_000 }).toBe('uncovered')
      if (!people) await expect.poll(() => uncovered(page, 'ws-exceptions-more'), { timeout: 10_000 }).toBe('uncovered')
    }
    // Map Tools closes from the same button, which nothing covers.
    await expect.poll(() => uncovered(page, 'drawing-toolbar-collapse'), { timeout: 10_000 }).toBe('uncovered')
    await page.getByTestId('drawing-toolbar-collapse').click()
    await expect(page.getByTestId('drawing-toolbar-expand')).toHaveAttribute('aria-expanded', 'false')
    await page.screenshot({ path: test.info().outputPath('short-map-alerts.png') })
  })

  // Codex round 2 (DON-381): an open Maps list never covers a safety alert either.
  for (const people of [false, true]) test(`never draws the open Maps list over a safety alert${people ? ', with People docked too' : ''}`, async ({ page }) => {
    await raiseShortMapAlerts(page, people)
    await page.getByTestId('basemap-menu-toggle').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'true')
    await expectMapToolsApartFromAlerts(page, 'Maps open', '[data-testid="basemap-switcher"]')
    await expectMapWarningsOnTop(page, 'Maps open')
    await expect.poll(() => uncovered(page, 'gpx-map-coverage-notice'), { timeout: 10_000 }).toBe('uncovered')
    if (!people) await expect.poll(() => uncovered(page, 'ws-exceptions-more'), { timeout: 10_000 }).toBe('uncovered')
    // The list scrolls inside, so every map can still be reached.
    await page.getByTestId('basemap-btn-esri_satellite').scrollIntoViewIfNeeded()
    await expect.poll(() => uncovered(page, 'basemap-btn-esri_satellite'), { timeout: 10_000 }).toBe('uncovered')
    await page.screenshot({ path: test.info().outputPath('short-map-maps-open.png') })
  })

  // Codex round 2 (DON-381): a drawing error stays readable however far Map Tools has shrunk.
  test('shows a Search Area error in full on the short map', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-search_area').click()
    await page.getByTestId('drawing-toolbar-collapse').click()
    const points = await page.locator('.maplibregl-canvas').first().evaluate((canvas) => {
      const box = canvas.getBoundingClientRect()
      const clear = (x: number, y: number) => document.elementFromPoint(box.left + x, box.top + y) === canvas
      for (let y = Math.round(box.height * 0.2); y < box.height * 0.8; y += 20) {
        for (let x = Math.round(box.width * 0.2); x < box.width * 0.8; x += 20) {
          if (clear(x, y) && clear(x + 60, y + 30)) return [{ x, y }, { x: x + 60, y: y + 30 }]
        }
      }
      return null
    })
    expect(points, 'two clear map points').not.toBeNull()
    const canvas = page.locator('.maplibregl-canvas').first()
    await canvas.click({ position: points![0] })
    await canvas.click({ position: points![1] })
    // Codex round 3: the operator has scrolled the warnings to the bottom before finishing the drawing.
    const scrolled = await page.getByTestId('map-degraded-alert').evaluate((list) => {
      list.scrollTop = list.scrollHeight
      return list.scrollTop
    })
    expect(scrolled, 'the warning list scrolls on this map').toBeGreaterThan(0)
    await canvas.click({ position: points![1], button: 'right' })
    const error = page.getByTestId('drawing-error')
    await expect(error).toContainText('Search areas require at least three points.')
    await expect(error).toBeInViewport({ ratio: 1 })
    await expect.poll(() => error.evaluate((element) => {
      const box = element.getBoundingClientRect()
      for (const [x, y] of [[box.left + 4, box.top + box.height / 2], [box.left + box.width / 2, box.top + box.height / 2], [box.right - 4, box.top + box.height / 2]]) {
        const hit = document.elementFromPoint(x, y)
        if (hit === null || !element.contains(hit)) return `covered or clipped at ${Math.round(x)},${Math.round(y)} by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`
      }
      return 'readable'
    }), { timeout: 10_000 }).toBe('readable')
    // The same error raised again after the operator scrolls away is still in view.
    await page.getByTestId('map-degraded-alert').evaluate((list) => { list.scrollTop = list.scrollHeight })
    await canvas.click({ position: points![1], button: 'right' })
    await expect(error).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: test.info().outputPath('short-map-search-area-error.png') })
  })

  // Codex review of the DON-381 merge (DON-406): a refused label move must be seen on the short map.
  // Codex review r15: with the warnings scrolled to the bottom, the new note sat above the visible area.
  test('brings a refused label move into view in full, with its Dismiss, though the warnings were scrolled to the bottom', async ({ page }) => {
    await expectRefusedMoveBroughtIntoView(page, 'tmp/don406-short-map-refused-move.png')
  })

  // Codex review (DON-406): one long refused move was pinned whole and outgrew the alert pane,
  // so the overlay warning and the Search Area error below it could not be scrolled to.
  test('with Map Tools open, one refused move of a long label and a Search Area error, every alert can be reached and read', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.getByTestId('drawing-toolbar-expand').click()
    // The longest name a drawing may have (120 bytes) and a long refusal: a note of 247 characters.
    const longName = 'Rendezvous for the second hasty team at the forestry gate on the old bog road below the eastern spur, by the lake stiles'
    expect(longName).toHaveLength(120)
    const reason = 'the mission store is busy writing another change, retry'
    await page.evaluate(async ({ name, refusal }) => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller, activeMissionId } = useDrawingStore.getState()
      if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
      await store.upsertDrawing({
        id: 'label-long', mission_id: activeMissionId, type: 'text_label', name, color: '#FFCC00', display_order: 1,
        geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0] }),
        metadata_json: JSON.stringify({ kind: 'text_label', text: name, fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0] }),
      } as never)
      await controller.refreshMission(activeMissionId)
      // The store refuses the move.
      const save = store.upsertDrawing
      store.upsertDrawing = () => { store.upsertDrawing = save; return Promise.reject(new Error(refusal)) }
      await controller.moveTextLabel('label-long', -9.59, 52.01).catch(() => undefined)
      // A Search Area finished with two corners: the validation error.
      controller.setActiveTool('search_area')
      controller.appendSketchPoint(-9.6, 52.0)
      controller.appendSketchPoint(-9.59, 52.0)
      controller.completeSketch()
    }, { name: longName, refusal: reason })
    const alerts = page.getByTestId('map-degraded-alert')
    await expect(alerts.getByTestId('drawing-error')).toContainText('Search areas require at least three points.')
    const note = alerts.getByTestId('map-tools-drawing-failure')
    await expect(note).toContainText(longName)
    // The whole sentence (announced, and shown in People) is at least 247 characters; the note opens with what failed.
    expect((await page.getByTestId('map-drawing-failure-announcer').innerText()).length).toBeGreaterThanOrEqual(247)
    await expect(note.getByTestId('map-tools-drawing-failure-headline')).toContainText('Not moved:')
    await expect(alerts.locator('[data-testid^="map-overlay-warning-"]').first()).toBeVisible()

    // With Map Tools open the alert pane on this map is about 176 px, shorter than some overlay
    // warnings, so an alert is read a few lines at a time: every line must scroll clear of the pinned part.
    await expect.poll(() => unreadableMapAlertLines(alerts), { timeout: 10_000 }).toEqual([])
    // Nothing but master's Search Area error is pinned; the note and its line lead the scrolling list.
    expect(await alerts.evaluate((pane) => [...pane.children]
      .filter((child) => getComputedStyle(child).position === 'sticky')
      .map((child) => child.getAttribute('data-testid')))).toEqual(['drawing-error'])
    await expect(alerts.getByTestId('map-tools-drawing-failures-summary')).toHaveText(/^A drawing change was not saved\.\s*Dismiss all$/u)
    await alerts.evaluate((pane) => { pane.scrollTop = 0 })
    await page.screenshot({ path: 'tmp/don406-short-map-long-refused-move.png' })
    await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight })
    await page.screenshot({ path: 'tmp/don406-short-map-long-refused-move-scrolled.png' })

    // Dismiss all clears the note and its line; the Search Area error stays.
    await alerts.getByTestId('map-tools-drawing-failures-dismiss-all').click()
    await expect(alerts.getByTestId('map-tools-drawing-failure')).toHaveCount(0)
    await expect(alerts.getByTestId('map-tools-drawing-failures-summary')).toHaveCount(0)
    await expect(alerts.getByTestId('drawing-error')).toBeVisible()
  })

  // Codex review (DON-406): four refused moves made the pinned part taller than the alerts, clipping the rest for good.
  test('with four refused label moves, an overlay warning and a Search Area error, every alert can be reached and read', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller, activeMissionId } = useDrawingStore.getState()
      if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
      const labels = ['Command Post', 'Rendezvous', 'Helicopter Landing Site', 'Casualty Collection Point']
      for (const [index, name] of labels.entries()) {
        await store.upsertDrawing({
          id: `label-${index}`, mission_id: activeMissionId, type: 'text_label', name, color: '#FFCC00', display_order: index + 1,
          geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0 + index * 0.01] }),
          metadata_json: JSON.stringify({ kind: 'text_label', text: name, fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0 + index * 0.01] }),
        } as never)
      }
      await controller.refreshMission(activeMissionId)
      // The store refuses all four moves.
      const save = store.upsertDrawing
      store.upsertDrawing = () => Promise.reject(new Error('disk unavailable'))
      for (const index of labels.keys()) await controller.moveTextLabel(`label-${index}`, -9.59, 52.05).catch(() => undefined)
      store.upsertDrawing = save
      // A Search Area finished with two corners: the validation error.
      controller.setActiveTool('search_area')
      controller.appendSketchPoint(-9.6, 52.0)
      controller.appendSketchPoint(-9.59, 52.0)
      controller.completeSketch()
    })
    const alerts = page.getByTestId('map-degraded-alert')
    await expect(alerts.getByTestId('drawing-error')).toContainText('Search areas require at least three points.')
    await expect(alerts.getByTestId('map-tools-drawing-failure')).toHaveCount(4)
    await expect(alerts.locator('[data-testid^="map-overlay-warning-"]').first()).toBeVisible()

    const unreadable = () => unreadableMapAlerts(alerts)
    await expect.poll(unreadable, { timeout: 10_000 }).toEqual([])
    await alerts.evaluate((pane) => { pane.scrollTop = 0 })
    await page.screenshot({ path: 'tmp/don406-short-map-four-refused-moves.png' })
    await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight })
    await page.screenshot({ path: 'tmp/don406-short-map-four-refused-moves-scrolled.png' })

    // The pinned line counts them and can clear them all; one note's own Dismiss clears only it.
    await expect(alerts.getByTestId('map-tools-drawing-failures-summary')).toContainText('4 drawing changes were not saved')
    await alerts.getByTestId('map-tools-drawing-failure-dismiss').first().click()
    await expect(alerts.getByTestId('map-tools-drawing-failure')).toHaveCount(3)
    await expect(alerts.getByTestId('map-tools-drawing-failures-summary')).toContainText('3 drawing changes were not saved')
    await alerts.getByTestId('map-tools-drawing-failures-dismiss-all').click()
    await expect(alerts.getByTestId('map-tools-drawing-failure')).toHaveCount(0)
    await expect(alerts.getByTestId('drawing-error')).toBeVisible()
  })
})

test.describe('Review and People docked at 1180x640, the smallest alert pane [DON-406]', () => {
  test.use({ viewport: { width: 1180, height: 640 } })

  // Codex review r15 (DON-406): with the warnings scrolled to the bottom, the new note sat above the visible area.
  test('brings a refused label move into view in full, though the warnings were scrolled to the bottom', async ({ page }) => {
    await expectRefusedMoveBroughtIntoView(page, 'tmp/don406-1180x640-refused-move.png')
  })

  // CI on Linux (DON-406): taller fonts made the note 94 px in a 96 px clear pane, and a 4 px margin cut off its foot.
  // Line heights chosen against this pane (129 px clear here): 2.05 leaves 2 px of slack, as on CI; 2.1 fits exactly; 2.4 is taller.
  for (const [label, lineHeight] of [['Linux-like text, 2 px to spare', '2.05'], ['text that exactly fills the pane', '2.1'], ['text so tall the note outgrows the pane', '2.4']] as const) {
    test(`brings a refused label move into view with ${label}`, async ({ page }) => {
      await expectRefusedMoveBroughtIntoView(page, `tmp/don406-1180x640-refused-move-lh${lineHeight}.png`, lineHeight)
    })
  }

  // Codex review r16 (DON-406): with a 120-byte label and a Search Area error, the list scrolled to the
  // label but "could not be moved" was below the pane. Each note now opens with what failed.
  test('a refused move of a long label says "Not moved" in view, under a Search Area error, without scrolling', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.getByTestId('drawing-toolbar-expand').click()
    const longName = 'Rendezvous for the second hasty team at the forestry gate on the old bog road below the eastern spur, by the lake stiles'
    expect(new TextEncoder().encode(longName).length).toBe(120)
    await page.evaluate(async (name) => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller, activeMissionId } = useDrawingStore.getState()
      if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
      await store.upsertDrawing({
        id: 'label-long', mission_id: activeMissionId, type: 'text_label', name, color: '#FFCC00', display_order: 1,
        geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0] }),
        metadata_json: JSON.stringify({ kind: 'text_label', text: name, fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0] }),
      } as never)
      await controller.refreshMission(activeMissionId)
    }, longName)
    const alerts = page.getByTestId('map-degraded-alert')
    await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight })
    // The move is held, a Search Area error is raised, then the move is refused.
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller } = useDrawingStore.getState()
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
      const save = store.upsertDrawing
      let refuse: () => void = () => undefined
      store.upsertDrawing = () => { store.upsertDrawing = save; return new Promise((_resolve, reject) => { refuse = () => reject(new Error('disk unavailable')) }) }
      const move = controller!.moveTextLabel('label-long', -9.59, 52.01).catch(() => undefined)
      controller!.setActiveTool('search_area')
      controller!.appendSketchPoint(-9.6, 52.0)
      controller!.appendSketchPoint(-9.59, 52.0)
      controller!.completeSketch()
      await new Promise((resolve) => setTimeout(resolve, 50))
      refuse()
      await move
    })
    await expect(alerts.getByTestId('drawing-error')).toContainText('Search areas require at least three points.')

    // No scrolling here: the line that says what failed must already be in view and uncovered.
    const headline = alerts.getByTestId('map-tools-drawing-failure-headline')
    await expect(headline).toContainText('Not moved:')
    await expect.poll(() => headline.evaluate((element) => {
      const pane = element.closest('[data-testid="map-degraded-alert"]')!
      const paneBox = pane.getBoundingClientRect()
      const pinned = [...pane.children].find((child) => getComputedStyle(child).position === 'sticky')
      const clearTop = pinned === undefined ? paneBox.top : pinned.getBoundingClientRect().bottom
      const box = element.getBoundingClientRect()
      if (box.top < clearTop - 1 || box.bottom > paneBox.bottom + 1) {
        return `not in view: ${Math.round(box.top)}-${Math.round(box.bottom)}, clear pane ${Math.round(clearTop)}-${Math.round(paneBox.bottom)}`
      }
      // "Not moved:" is the start of the line: check its left end and middle are uncovered.
      for (const x of [box.left + 4, box.left + 30]) {
        const hit = document.elementFromPoint(x, box.top + box.height / 2)
        if (hit === null || !element.contains(hit)) return `covered at ${Math.round(x)} by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`
      }
      // One line: the label is cut short with an ellipsis rather than pushing the failure out of view.
      if (box.height > 24) return `headline is ${Math.round(box.height)} px tall, more than one line`
      return 'in view'
    }), { timeout: 5_000 }).toBe('in view')
    await page.screenshot({ path: 'tmp/don406-1180x640-long-label-not-moved.png' })
  })

  // Codex review r14 (DON-406): a pinned summary line on top of master's pinned Search Area error
  // left the overlay warnings unreadable in the 96 px pane. This PR pins nothing new.
  test('with Map Tools open, a Search Area error and one refused move, every line of every alert can be read', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller, activeMissionId } = useDrawingStore.getState()
      if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
      await store.upsertDrawing({
        id: 'label-1', mission_id: activeMissionId, type: 'text_label', name: 'Command Post', color: '#FFCC00', display_order: 1,
        geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0] }),
        metadata_json: JSON.stringify({ kind: 'text_label', text: 'Command Post', fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0] }),
      } as never)
      await controller.refreshMission(activeMissionId)
      // The store refuses the move.
      const save = store.upsertDrawing
      store.upsertDrawing = () => { store.upsertDrawing = save; return Promise.reject(new Error('disk unavailable')) }
      await controller.moveTextLabel('label-1', -9.59, 52.01).catch(() => undefined)
      // A Search Area finished with two corners: the validation error.
      controller.setActiveTool('search_area')
      controller.appendSketchPoint(-9.6, 52.0)
      controller.appendSketchPoint(-9.59, 52.0)
      controller.completeSketch()
    })
    const alerts = page.getByTestId('map-degraded-alert')
    await expect(alerts.getByTestId('drawing-error')).toContainText('Search areas require at least three points.')
    await expect(alerts.getByTestId('map-tools-drawing-failure-headline')).toHaveText('Not moved: Command Post')
    await expect(alerts.locator('[data-testid^="map-overlay-warning-"]').first()).toBeVisible()

    await expect.poll(() => unreadableMapAlertLines(alerts), { timeout: 10_000 }).toEqual([])
    // The pinned part is exactly what master pins: the Search Area error, nothing more.
    expect(await alerts.evaluate((pane) => [...pane.children]
      .filter((child) => getComputedStyle(child).position === 'sticky')
      .map((child) => child.getAttribute('data-testid')))).toEqual(['drawing-error'])
    await alerts.evaluate((pane) => { pane.scrollTop = 0 })
    await page.screenshot({ path: 'tmp/don406-1180x640-alerts-top.png' })
    await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight })
    await page.screenshot({ path: 'tmp/don406-1180x640-alerts-bottom.png' })
  })

  // Review of the DON-493 fix: a refused change scrolled the list to its own note, and the only warning
  // that saved drawings were missing went out of view with them still missing.
  test('keeps saying saved drawings are missing in view when a move is then refused and tools are used', async ({ page }) => {
    await raiseShortMapAlerts(page, true)
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.evaluate(async () => {
      const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
        import('/src/features/browser-validation/browser-harness-store.ts'),
        import('/src/features/drawings/drawing-store.ts'),
      ])
      const { controller, activeMissionId } = useDrawingStore.getState()
      if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
      const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown>; listDrawings: (missionId: string) => Promise<unknown> }
      await store.upsertDrawing({
        id: 'label-1', mission_id: activeMissionId, type: 'text_label', name: 'Command Post', color: '#FFCC00', display_order: 1,
        geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0] }),
        metadata_json: JSON.stringify({ kind: 'text_label', text: 'Command Post', fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0] }),
      } as never)
      await controller.refreshMission(activeMissionId)
      // The next read of the saved drawings fails, then the store refuses a move.
      const list = store.listDrawings
      store.listDrawings = () => { store.listDrawings = list; return Promise.reject(new Error('disk read failed')) }
      await controller.refreshMission(activeMissionId).catch(() => undefined)
      const save = store.upsertDrawing
      store.upsertDrawing = () => { store.upsertDrawing = save; return Promise.reject(new Error('disk unavailable')) }
      await controller.moveTextLabel('label-1', -9.59, 52.01).catch(() => undefined)
    })
    const alerts = page.getByTestId('map-degraded-alert')
    await expect(alerts.getByTestId('drawing-load-error')).toContainText('disk read failed')
    await expect(alerts.getByTestId('map-tools-drawing-failure-headline')).toHaveText('Not moved: Command Post')
    const missing = alerts.getByTestId('drawings-missing')
    const missingInView = () => missing.evaluate((element) => {
      const paneBox = element.closest('[data-testid="map-degraded-alert"]')!.getBoundingClientRect()
      const box = element.getClientRects()[0]!
      if (box.top < paneBox.top - 1 || box.bottom > paneBox.bottom + 1) return `out of view: ${Math.round(box.top)}-${Math.round(box.bottom)}`
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return hit !== null && element.contains(hit) ? 'in view' : 'covered'
    })
    // The list has moved to the refused move by itself; nothing here scrolls it back.
    expect(await alerts.evaluate((pane) => pane.scrollTop)).toBeGreaterThan(0)
    await expect.poll(missingInView).toBe('in view')
    await page.screenshot({ path: 'tmp/don493-1180x640-missing-after-refused-move.png' })

    // A tool error shares the pinned part without crowding the other alerts out of the pane.
    await page.evaluate(async () => {
      const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
      const controller = useDrawingStore.getState().controller!
      controller.setActiveTool('search_area')
      controller.appendSketchPoint(-9.6, 52.0)
      controller.appendSketchPoint(-9.59, 52.0)
      controller.completeSketch()
    })
    await expect(alerts.getByTestId('drawing-error')).toContainText('Search areas require at least three points.')
    await expect.poll(() => unreadableMapAlertLines(alerts), { timeout: 10_000 }).toEqual([])
    await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight })
    expect(await missingInView()).toBe('in view')
    await page.screenshot({ path: 'tmp/don493-1180x640-missing-with-tool-error.png' })

    // Changing tool clears the tool error, never the line about the drawings; Retry clears that.
    await page.evaluate(async () => {
      const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
      useDrawingStore.getState().controller!.setActiveTool('line')
    })
    await expect(alerts.getByTestId('drawing-error')).toHaveCount(0)
    expect(await missingInView()).toBe('in view')
    await alerts.getByTestId('drawing-load-retry').click()
    await expect(missing).toHaveCount(0)
    await expect(alerts.getByTestId('drawing-load-error')).toHaveCount(0)
  })
})

test.describe('People docked on a short map wider than 820 px, warnings filled [DON-381]', () => {
  test.use({ viewport: { width: 1280, height: 600 } })

  // Codex round 3: an open menu always shows at least one choice, never only its toggle.
  test('opens Maps and Map Tools with at least one choice showing, clear of every alert', async ({ page }) => {
    await raiseShortMapAlerts(page, true, false)
    await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.ws-map-area')?.getBoundingClientRect().width ?? 0))).toBeGreaterThan(820)
    const firstChoiceShows = (menu: string, choice: string) => page.evaluate(([menuSelector, choiceSelector]) => {
      const box = document.querySelector(menuSelector)?.getBoundingClientRect()
      const item = document.querySelector(choiceSelector)
      if (box === undefined || item === null) return 'missing'
      const r = item.getBoundingClientRect()
      if (r.top < box.top - 1 || r.bottom > box.bottom + 1) return `first choice ${Math.round(r.top)}-${Math.round(r.bottom)} clipped by the menu ${Math.round(box.top)}-${Math.round(box.bottom)}`
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return hit !== null && item.contains(hit) ? 'shows' : `covered by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`
    }, [menu, choice])

    await page.getByTestId('basemap-menu-toggle').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(() => firstChoiceShows('[data-testid="basemap-switcher"]', '[data-testid^="basemap-btn-"]'), { timeout: 10_000 }).toBe('shows')
    await expectMapToolsApartFromAlerts(page, 'Maps open', '[data-testid="basemap-switcher"]')
    await expectMapWarningsOnTop(page, 'Maps open')
    await page.screenshot({ path: test.info().outputPath('wide-short-maps-open.png') })

    await page.getByTestId('drawing-toolbar-expand').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(() => firstChoiceShows('[data-testid="drawing-toolbar"]', '[data-testid="drawing-tool-line"]'), { timeout: 10_000 }).toBe('shows')
    await expectMapToolsApartFromAlerts(page, 'Map Tools open')
    await expectMapWarningsOnTop(page, 'Map Tools open')
    await page.screenshot({ path: test.info().outputPath('wide-short-map-tools-open.png') })
  })
})

/** Starts a mission with Review docked (unless told not to) and People (if asked), the alarm, a GPX notice and three overlay failures. */
async function raiseShortMapAlerts(page: import('@playwright/test').Page, people: boolean, review = true): Promise<void> {
    await serveBlankTiles(page)
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Short Map Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    // Five quiet teams: three named on the map, then "+2 more".
    await page.evaluate(async () => {
      const now = Date.now()
      const at = (ms: number) => new Date(ms).toISOString()
      const quiet = ['alpha', 'bravo', 'charlie', 'delta', 'echo']
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: quiet.map((id) => ({ device_id: id, name: `${id} Team`, status: 'offline', last_seen: at(now - 40 * 60_000), unique_id: null, category: null })),
          positions: quiet.map((id, index) => ({ id: `pos-${id}`, device_id: id, lat: 52 + index * 0.01, lon: -9.6, altitude: null, speed: null, battery: null, accuracy: null, timestamp: at(now - 40 * 60_000), source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false })),
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: at(now), warning: null },
      )
      const { useTrackingMapUpdateStore } = await import('/src/features/tracking/tracking-map-update-store.ts')
      useTrackingMapUpdateStore.getState().reportFailure('Layout fixture: the map could not draw the latest positions.')
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: 'Layout fixture: 2 of 5 GPX tracks are not shown on the map.' })
    })
    if (people) await openWorkspacePanel(page, 'people')
    if (review) await openMissionReview(page)
    await expect(page.getByTestId('ws-alarm')).toContainText('MAP NOT UPDATING')
    // With People open the names are in People, not on the map.
    await expect(page.getByTestId('ws-exceptions-more')).toHaveCount(people ? 0 : 1)
    await expect(page.getByTestId('gpx-map-coverage-notice')).toBeVisible()
    await raiseTrackingOverlayWarning(page, ['tracking', 'measurements', 'drawings'])
    await expect(page.getByTestId('map-degraded-alert').locator('[data-testid^="map-overlay-warning-layout-fixture"]')).toHaveCount(3)

}

test.describe('Long GPX notice with the alarm and team shortcuts at 1180x760 [DON-369]', () => {
  test.use({ viewport: { width: 1180, height: 760 } })

  test('[Codex r7] keeps every map warning uncovered with the alarm, team shortcuts, a long GPX notice and a tile warning', async ({ page }) => {
    await page.context().route('https://*.opentopomap.org/**', (route) => route.abort())
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Narrow Review Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await page.evaluate(async () => {
      const now = Date.now()
      const at = (ms: number) => new Date(ms).toISOString()
      const quiet = ['alpha', 'bravo', 'charlie', 'delta']
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
        {
          devices: quiet.map((id) => ({ device_id: id, name: `${id} Team`, status: 'offline', last_seen: at(now - 40 * 60_000), unique_id: null, category: null })),
          positions: quiet.map((id, index) => ({ id: `pos-${id}`, device_id: id, lat: 52 + index * 0.01, lon: -9.6, altitude: null, speed: null, battery: null, accuracy: null, timestamp: at(now - 40 * 60_000), source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false })),
          breadcrumbs: [],
        },
        { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: at(now), warning: null },
      )
      const { useTrackingMapUpdateStore } = await import('/src/features/tracking/tracking-map-update-store.ts')
      useTrackingMapUpdateStore.getState().reportFailure('Layout fixture: the map could not draw the latest positions.')
    })
    await openMissionReview(page)
    await expect(page.getByTestId('ws-exceptions-more')).toBeVisible()
    await expect(page.getByTestId('ws-alarm')).toContainText('MAP NOT UPDATING')
    await page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__
      map?.jumpTo({ center: [-8.2, 53.3], zoom: 12.3 })
    })
    await expect(page.getByTestId('map-degraded-alert')).toContainText(/tiles failed/i, { timeout: 15_000 })
    await page.evaluate(async (text) => {
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      useGpxStore.setState({ mapCoverageNotice: text })
    }, LONG_GPX_NOTICE)
    const notice = page.getByTestId('gpx-map-coverage-notice')
    await expect(notice).toBeVisible()
    // The notice keeps to a bounded height; its whole text stays readable from its title and to a screen reader.
    await expect.poll(() => notice.evaluate((element) => Math.round(element.getBoundingClientRect().height))).toBeLessThanOrEqual(48)
    await expect(notice).toHaveAttribute('title', LONG_GPX_NOTICE)
    await expect(notice).toHaveText(LONG_GPX_NOTICE)
    await expect(notice).toContainText('Map shows 2 of 5 imported GPX tracks.')
    await expectMapWarningsOnTop(page, 'alarm, shortcuts, long GPX notice and tile warning')
    await expect.poll(() => uncovered(page, 'ws-exceptions-more'), { timeout: 10_000 }).toBe('uncovered')
  })
})

test.describe('GPX map refresh failure notice at 1180x760 [DON-369]', () => {
  test.use({ viewport: { width: 1180, height: 760 } })

  test('[Codex r8] shows the operational warning within the two visible lines in the database-busy case', async ({ page }) => {
    await serveBlankTiles(page)
    await page.goto('/?missionHarness=1')
    await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForSelector('canvas', { timeout: 15000 })
    const text = await page.evaluate(async () => {
      const { describeGpxMapRefreshFailure } = await import('/src/features/gpx/read-gpx-map-projection.ts')
      const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
      const notice = describeGpxMapRefreshFailure(3, 'GPX map projection failed: SQLITE_BUSY: database is locked; the mission store could not answer within 5000 ms.')
      useGpxStore.setState({ mapCoverageNotice: notice })
      return notice
    })
    const notice = page.getByTestId('gpx-map-coverage-notice')
    await expect(notice).toBeVisible()
    await expect(notice).toHaveAttribute('title', text)
    await expect(notice).toContainText('database is locked')
    const warning = 'GPX map not refreshed: it still shows the 3 tracks from the last successful read; newer imports may be missing.'
    // Every line box of the warning sentence lies inside the clamped notice, so it is on screen, not cut off.
    await expect.poll(() => notice.evaluate((element, sentence) => {
      const node = element.firstChild
      if (node === null || node.nodeType !== Node.TEXT_NODE) return 'no text node'
      const start = (node.textContent ?? '').indexOf(sentence)
      if (start !== 0) return `warning starts at ${start}`
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + sentence.length)
      const box = element.getBoundingClientRect()
      const bottom = box.bottom - parseFloat(getComputedStyle(element).paddingBottom)
      const cut = [...range.getClientRects()].find((line) => line.bottom > bottom + 0.5)
      return cut === undefined ? 'visible' : `line at ${Math.round(cut.top)}-${Math.round(cut.bottom)} is below ${Math.round(bottom)}`
    }, warning)).toBe('visible')
  })
})

/** Checks Map Tools and the warnings named on the map are each inside the map, uncovered, and apart. */
async function expectMapToolsApartFromWarnings(page: import('@playwright/test').Page, label: string): Promise<void> {
  await expect.poll(() => uncoveredInsideMap(page, '[data-testid="drawing-toolbar"]'), { timeout: 10_000, message: label }).toBe('inside')
  await expect.poll(() => uncoveredInsideMap(page, '[data-testid="ws-exceptions"]'), { timeout: 10_000, message: `${label} warnings` }).toBe('inside')
  await expect.poll(() => page.evaluate(() => {
    const tools = document.querySelector('[data-testid="drawing-toolbar"]')?.getBoundingClientRect()
    const warnings = document.querySelector('[data-testid="ws-exceptions"]')?.getBoundingClientRect()
    if (tools === undefined || warnings === undefined) return 'missing'
    const overlap = tools.left < warnings.right && warnings.left < tools.right && tools.top < warnings.bottom && warnings.top < tools.bottom
    return overlap ? `Map Tools ${Math.round(tools.top)}-${Math.round(tools.bottom)} meets warnings ${Math.round(warnings.top)}-${Math.round(warnings.bottom)}` : 'apart'
  }), { timeout: 10_000, message: label }).toBe('apart')
}

/** The narrowest map a docked panel may leave beside itself (DON-368). */
const MIN_DOCKED_MAP_WIDTH_PX = 480
/** Codex r7 (DON-369): a GPX notice naming three long, valid file names. */
const LONG_GPX_NOTICE = 'Map shows 2 of 5 imported GPX tracks. Not drawn: Kerry-ridge-search-sector-north-west-team-alpha-day-two.gpx, '
  + 'Mangerton-descent-route-hasty-team-bravo-evening-sweep.gpx, Torc-waterfall-valley-line-search-charlie-afternoon.gpx '
  + '(the file has no drawable track points). Every track is still listed in the GPX panel.'
/** A real tile PNG, served for every outside request so a live tile outage cannot add map warnings. */
const BLANK_TILE_PNG = Buffer.from(
  (createRequire(import.meta.url)('../../electron/official-map-no-coverage.cjs') as { NO_COVERAGE_TILE_BASE64: string }).NO_COVERAGE_TILE_BASE64,
  'base64',
)

/** Serves blank tiles, so the map warnings these layout checks count are only the ones they raise. */
async function serveBlankTiles(page: import('@playwright/test').Page): Promise<void> {
  await page.context().route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: BLANK_TILE_PNG }))
}
/** Codex r3 (DON-369): at 1180x760 with the full warning stack, Map Tools still has this much room. DON-381 round 2: it may shrink further on a shorter map, down to its toggle, rather than cover an alert. */
const MAP_TOOLS_MIN_USABLE_HEIGHT_PX = 144

/** Opens Map Tools, then Measure and Marker at GR, and checks each stays inside the map, uncovered. */
async function expectMapToolsPanelsInsideMap(page: import('@playwright/test').Page): Promise<void> {
  await expect.poll(() => uncoveredInsideMap(page, '[data-testid="drawing-toolbar"]'), { timeout: 10_000, message: 'collapsed Map Tools' }).toBe('inside')
  await page.getByTestId('drawing-toolbar-expand').click()
  for (const tool of ['measure', 'marker_at_grid']) {
    await page.getByTestId(`drawing-tool-${tool}`).click()
    await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
    await expect.poll(() => uncoveredInsideMap(page, '[data-testid="drawing-toolbar"]'), { timeout: 10_000, message: tool }).toBe('inside')
  }
}

/**
 * DON-369: the segmented scale bar lies inside the visible map, wholly above the
 * coordinate bar, and apart from Map Tools and any docked panel. The bar ignores
 * the pointer, so this compares boxes rather than hit-testing.
 */
async function expectMapScaleClear(page: import('@playwright/test').Page, label: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const scale = rect('[data-testid="map-scale-readout"]')
    const map = rect('.ws-map-area')
    const coordinates = rect('[data-testid="coordinate-display"]')
    const tools = rect('[data-testid="drawing-toolbar"]')
    if (scale === undefined || map === undefined || coordinates === undefined || tools === undefined) return 'missing'
    const meets = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
    if (scale.left < map.left - 1 || scale.right > map.right + 1 || scale.top < map.top - 1) {
      return `outside the map: ${Math.round(scale.left)}-${Math.round(scale.right)} vs ${Math.round(map.left)}-${Math.round(map.right)}`
    }
    if (scale.bottom > coordinates.top) return `scale bottom ${Math.round(scale.bottom)} below coordinate bar top ${Math.round(coordinates.top)}`
    if (meets(scale, tools)) return `meets Map Tools ${Math.round(tools.top)}-${Math.round(tools.bottom)}`
    const gpxNotice = rect('[data-testid="gpx-map-coverage-notice"]')
    if (gpxNotice !== undefined && meets(scale, gpxNotice)) return `meets the GPX notice ${Math.round(gpxNotice.top)}-${Math.round(gpxNotice.bottom)}`
    for (const dialog of document.querySelectorAll('[role="dialog"]')) {
      const box = dialog.getBoundingClientRect()
      if (box.width > 0 && meets(scale, box)) return `under the docked panel ${dialog.getAttribute('data-testid') ?? ''}`
    }
    return 'clear'
  }), { timeout: 10_000, message: label }).toBe('clear')
}

/** Raises persistent overlay warnings, which the map stacks at the bottom right, full width on a narrow map. */
async function raiseTrackingOverlayWarning(
  page: import('@playwright/test').Page,
  families: readonly ('tracking' | 'measurements' | 'drawings')[] = ['tracking'],
): Promise<void> {
  await page.evaluate(async (names) => {
    const [{ useMapOverlayWarningStore }, { createMapOverlaySyncWarning }] = await Promise.all([
      import('/src/features/map/map-overlay-warning-store.ts'),
      import('/src/lib/map-health.ts'),
    ])
    for (const family of names) {
      const warning = createMapOverlaySyncWarning(family, family)
      useMapOverlayWarningStore.getState().raiseWarning({ ...warning, registrationId: `layout-fixture-${family}` as typeof warning.registrationId })
    }
  }, families)
  await expect(page.getByTestId('map-degraded-alert')).toBeVisible()
}

/**
 * Codex r2 (DON-369), tightened in DON-381 round 2: Map Tools (or, given its
 * selector, the Maps menu), open or closed, never meets a safety alert (the map warnings, the GPX notice, the yellow
 * names or the red alarm). There is no floor at which it may draw over them.
 */
async function expectMapToolsApartFromAlerts(page: import('@playwright/test').Page, label: string, selector = '[data-testid="drawing-toolbar"]'): Promise<void> {
  await expect.poll(() => page.evaluate((menuSelector) => {
    const tools = document.querySelector(menuSelector)?.getBoundingClientRect()
    if (tools === undefined) return 'missing Map Tools'
    for (const id of ['map-degraded-alert', 'gpx-map-coverage-notice', 'ws-exceptions', 'ws-alarm']) {
      const alert = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect()
      if (alert === undefined || alert.width === 0 || alert.height === 0) continue
      if (tools.left < alert.right && alert.left < tools.right && tools.top < alert.bottom && alert.top < tools.bottom) {
        return `${menuSelector} ${Math.round(tools.top)}-${Math.round(tools.bottom)} (${Math.round(tools.height)} px) meets ${id} ${Math.round(alert.top)}-${Math.round(alert.bottom)}`
      }
    }
    return 'apart'
  }, selector), { timeout: 10_000, message: label }).toBe('apart')
}

/**
 * Finds points, `spacing` px apart down the map, where the map canvas itself is on top
 * (no card, menu or panel), searching from the right of the map.
 */
async function clearMapPoints(page: import('@playwright/test').Page, count: number, spacing: number): Promise<{ x: number, y: number }[]> {
  const points = await page.locator('.maplibregl-canvas').first().evaluate((canvas, [wanted, gap]) => {
    const box = canvas.getBoundingClientRect()
    const clear = (x: number, y: number) => document.elementFromPoint(x, y) === canvas
    for (let x = box.right - 60; x > box.left + 20; x -= 20) {
      for (let y = box.top + box.height * 0.2; y + gap * (wanted - 1) < box.bottom - 40; y += 10) {
        const run = Array.from({ length: wanted }, (_, index) => ({ x, y: y + index * gap }))
        if (run.every((point) => clear(point.x, point.y))) return run
      }
    }
    return null
  }, [count, spacing] as const)
  expect(points, 'clear map points for Measure').not.toBeNull()
  return points!
}

/** 'uncovered' when the element's centre is not drawn over by anything else. */
async function uncovered(page: import('@playwright/test').Page, testId: string): Promise<string> {
  return page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="${id}"]`)
    if (element === null) return 'missing'
    const box = element.getBoundingClientRect()
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height, 30) / 2)
    return top !== null && element.contains(top) ? 'uncovered' : `covered by ${top?.getAttribute('data-testid') ?? top?.className ?? 'nothing'}`
  }, testId)
}

/**
 * Codex r1 (DON-369): every map warning is drawn on top, readable across its
 * whole width, even where the scale chip or open Map Tools share the corner.
 * The scale ignores the pointer, so it is made hit-testable for the check only.
 */
async function expectMapWarningsOnTop(page: import('@playwright/test').Page, label: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const alerts = document.querySelector('[data-testid="map-degraded-alert"]')
    const scale = document.querySelector('[data-testid="map-scale-readout"]')
    if (!(alerts instanceof HTMLElement) || !(scale instanceof HTMLElement)) return 'missing'
    const items = [...alerts.children].filter((child): child is HTMLElement => child instanceof HTMLElement)
    if (items.length === 0) return 'no warnings'
    const previous = scale.style.pointerEvents
    scale.style.pointerEvents = 'auto'
    try {
      // The stack scrolls when it is capped, so only the part of each warning inside it is checked.
      const stack = alerts.getBoundingClientRect()
      for (const item of items) {
        const itemBox = item.getBoundingClientRect()
        const visibleTop = Math.max(itemBox.top, stack.top)
        const visibleBottom = Math.min(itemBox.bottom, stack.bottom)
        if (visibleBottom - visibleTop < 4) continue
        const box = { left: itemBox.left, right: itemBox.right, width: itemBox.width }
        const y = (visibleTop + visibleBottom) / 2
        for (const x of [box.left + 6, box.left + box.width / 2, box.right - 6]) {
          const top = document.elementFromPoint(x, y)
          if (top === null || !item.contains(top)) {
            return `warning "${item.textContent?.slice(0, 30)}" covered at ${Math.round(x)},${Math.round(y)} by ${top?.getAttribute('data-testid') ?? top?.className ?? 'nothing'}`
          }
        }
      }
      return 'on top'
    } finally {
      scale.style.pointerEvents = previous
    }
  }), { timeout: 10_000, message: label }).toBe('on top')
}

/** 'inside' when the element lies within the map area and nothing else is drawn over its centre. */
async function uncoveredInsideMap(page: import('@playwright/test').Page, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const element = document.querySelector(sel)
    const map = document.querySelector('.ws-map-area')
    if (element === null || map === null) return 'missing'
    const box = element.getBoundingClientRect()
    const area = map.getBoundingClientRect()
    if (box.width === 0) return 'not drawn'
    if (box.left < area.left - 1 || box.right > area.right + 1 || box.top < area.top - 1 || box.bottom > area.bottom + 1) {
      return `outside the map: ${Math.round(box.left)}-${Math.round(box.right)} vs ${Math.round(area.left)}-${Math.round(area.right)}`
    }
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height, 40) / 2)
    if (top === null || !element.contains(top)) return `covered by ${top?.getAttribute('data-testid') ?? top?.className ?? 'nothing'}`
    return 'inside'
  }, selector)
}

/**
 * Scrolls each map alert into the alert pane in turn and reports any that is
 * still covered or cut off, or a pinned part taller than half the pane [DON-406].
 */
function unreadableMapAlerts(alerts: import('@playwright/test').Locator): Promise<string[]> {
  return alerts.evaluate((pane) => {
    const problems: string[] = []
    // The pinned part is whatever stays put while the list scrolls.
    const pinned = [...pane.children].find((child) => getComputedStyle(child).position === 'sticky') ?? null
    const paneBox = () => pane.getBoundingClientRect()
    if (pinned !== null && pinned.getBoundingClientRect().height > paneBox().height / 2) {
      problems.push(`pinned part is ${Math.round(pinned.getBoundingClientRect().height)} px of a ${Math.round(paneBox().height)} px pane`)
    }
    const items = [...pane.querySelectorAll('[data-testid="drawing-error"], [data-testid="drawing-load-error"], [data-testid="drawing-load-retry"], [data-testid="map-tools-drawing-failure"], [data-testid="map-tools-drawing-failures-summary"], [data-testid^="map-overlay-warning-"], [data-testid="map-tools-drawing-failure-dismiss"], [data-testid="map-tools-drawing-failures-dismiss-all"]')]
    for (const [index, item] of items.entries()) {
      const name = `${item.getAttribute('data-testid')} #${index}`
      if (pinned === null || !pinned.contains(item)) {
        // Bring it to the bottom edge of the pane, clear of the pinned part.
        pane.scrollTop += item.getBoundingClientRect().bottom - paneBox().bottom
      }
      const box = item.getBoundingClientRect()
      if (box.top < paneBox().top - 1 || box.bottom > paneBox().bottom + 1) { problems.push(`${name} cannot be scrolled into the pane`); continue }
      for (const [x, y] of [[box.left + 4, box.top + 3], [box.left + box.width / 2, box.top + box.height / 2], [box.right - 4, box.bottom - 3]]) {
        const hit = document.elementFromPoint(x, y)
        if (hit === null || !(item.contains(hit) || hit.contains(item))) {
          problems.push(`${name} is covered at ${Math.round(x)},${Math.round(y)} by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`)
          break
        }
      }
    }
    return problems
  })
}

/**
 * Steps through every line of every map alert: scrolls each line to just
 * below the pinned part and reports any line that is not then uncovered and
 * inside the pane. For panes shorter than an alert, where an alert is read a
 * few lines at a time. Also reports a pinned part taller than half the pane
 * or a clear space under it of less than three lines [DON-406].
 */
function unreadableMapAlertLines(alerts: import('@playwright/test').Locator): Promise<string[]> {
  return alerts.evaluate((pane) => {
    const problems: string[] = []
    // The pinned part is whatever stays put while the list scrolls.
    const pinned = [...pane.children].find((child) => getComputedStyle(child).position === 'sticky') ?? null
    const paneBox = () => pane.getBoundingClientRect()
    const clearTop = () => (pinned === null ? paneBox().top : pinned.getBoundingClientRect().bottom)
    const pinnedHeight = pinned?.getBoundingClientRect().height ?? 0
    if (pinnedHeight > paneBox().height / 2) problems.push(`pinned part is ${Math.round(pinnedHeight)} px of a ${Math.round(paneBox().height)} px pane`)
    if (paneBox().height - pinnedHeight < 48) problems.push(`only ${Math.round(paneBox().height - pinnedHeight)} px clear under the pinned part`)
    const items = [...pane.querySelectorAll('[data-testid="drawing-error"], [data-testid="drawing-load-error"], [data-testid="drawing-load-retry"], [data-testid="map-tools-drawing-failure"], [data-testid="map-tools-drawing-failures-summary"], [data-testid^="map-overlay-warning-"], [data-testid="map-tools-drawing-failure-dismiss"], [data-testid="map-tools-drawing-failures-dismiss-all"]')]
    for (const [index, item] of items.entries()) {
      const name = `${item.getAttribute('data-testid')} #${index}`
      const inPinned = pinned !== null && pinned.contains(item)
      const height = item.getBoundingClientRect().height
      for (let offset = 3; offset < height - 2; offset += 12) {
        if (!inPinned) pane.scrollTop += item.getBoundingClientRect().top + offset - (clearTop() + 4)
        const box = item.getBoundingClientRect()
        const y = box.top + offset
        const top = inPinned ? paneBox().top : clearTop()
        if (y < top - 1 || y > paneBox().bottom + 1) { problems.push(`${name} line at ${Math.round(offset)} px cannot be scrolled clear`); break }
        const hit = document.elementFromPoint(box.left + box.width / 2, y)
        if (hit === null || !(item.contains(hit) || hit.contains(item))) {
          problems.push(`${name} line at ${Math.round(offset)} px is covered by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`)
          break
        }
      }
    }
    return problems
  })
}

/**
 * With the map warnings scrolled to the bottom, a label move is refused. Without
 * touching the scroll, the new note must be fully inside the alert pane, clear of
 * anything pinned and uncovered, be announced, and take no focus [DON-406].
 */
async function expectRefusedMoveBroughtIntoView(
  page: import('@playwright/test').Page,
  screenshot: string,
  /** Taller text in the alerts, to match the Linux fonts the team uses (CI: a 94 px note in a 96 px pane). */
  lineHeight?: string,
): Promise<void> {
  await raiseShortMapAlerts(page, true)
  if (lineHeight !== undefined) {
    await page.addStyleTag({ content: `[data-testid="map-degraded-alert"] * { line-height: ${lineHeight} !important; }` })
  }
  await page.evaluate(async () => {
    const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/drawings/drawing-store.ts'),
    ])
    const { controller, activeMissionId } = useDrawingStore.getState()
    if (controller === null || activeMissionId === null) throw new Error('Drawing runtime controller was not ready.')
    const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
    await store.upsertDrawing({
      id: 'label-1', mission_id: activeMissionId, type: 'text_label', name: 'Command Post', color: '#FFCC00', display_order: 1,
      geometry_json: JSON.stringify({ type: 'Point', coordinates: [-9.6, 52.0] }),
      metadata_json: JSON.stringify({ kind: 'text_label', text: 'Command Post', fontSize: 14, color: '#FFCC00', rotation: 0, point: [-9.6, 52.0] }),
    } as never)
    await controller.refreshMission(activeMissionId)
  })
  const alerts = page.getByTestId('map-degraded-alert')
  // The operator has scrolled the warnings to the bottom.
  const scrolled = await alerts.evaluate((pane) => { pane.scrollTop = pane.scrollHeight; return pane.scrollTop })
  expect(scrolled, 'the warning list scrolls on this map').toBeGreaterThan(0)
  const focusBefore = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80) ?? null)

  // The store refuses the move.
  await page.evaluate(async () => {
    const [{ getBrowserHarnessStore }, { useDrawingStore }] = await Promise.all([
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/drawings/drawing-store.ts'),
    ])
    const { controller } = useDrawingStore.getState()
    const store = getBrowserHarnessStore() as { upsertDrawing: (input: never) => Promise<unknown> }
    const save = store.upsertDrawing
    store.upsertDrawing = () => { store.upsertDrawing = save; return Promise.reject(new Error('disk unavailable')) }
    await controller!.moveTextLabel('label-1', -9.59, 52.01).catch(() => undefined)
  })

  // No scroll reset here: the note must already be in view.
  const note = alerts.getByTestId('map-tools-drawing-failure')
  await expect(note.getByTestId('map-tools-drawing-failure-headline')).toHaveText('Not moved: Command Post')
  await expect(note.getByTestId('map-tools-drawing-failure-detail')).toHaveText('The text label could not be moved (disk unavailable). It is still where it was saved.')
  await expect.poll(() => note.evaluate((element) => {
    const pane = element.closest('[data-testid="map-degraded-alert"]')!
    const paneBox = pane.getBoundingClientRect()
    const pinned = [...pane.children].find((child) => getComputedStyle(child).position === 'sticky')
    const clearTop = pinned === undefined ? paneBox.top : pinned.getBoundingClientRect().bottom
    const box = element.getBoundingClientRect()
    const headline = element.querySelector('[data-testid="map-tools-drawing-failure-headline"]')!.getBoundingClientRect()
    const uncovered = (points: number[][]) => {
      for (const [x, y] of points) {
        const hit = document.elementFromPoint(x!, y!)
        if (hit === null || !element.contains(hit)) return `covered at ${Math.round(x!)},${Math.round(y!)} by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? 'nothing'}`
      }
      return null
    }
    // Aligned to the top of the clear area, just below anything pinned: no margin that could cut off its foot.
    if (box.top < clearTop - 0.5 || box.top > clearTop + 1.5) {
      return `not aligned to the clear area: note top ${box.top.toFixed(1)}, clear top ${clearTop.toFixed(1)}`
    }
    if (box.height <= paneBox.bottom - clearTop + 0.5) {
      // It fits: all of it is in view and uncovered.
      if (box.bottom > paneBox.bottom + 0.5) return `cut off: note ${Math.round(box.top)}-${Math.round(box.bottom)}, clear pane ${Math.round(clearTop)}-${Math.round(paneBox.bottom)}`
      return uncovered([[box.left + 4, box.top + 6], [box.left + box.width / 2, box.top + box.height / 2], [box.right - 4, box.bottom - 6]]) ?? 'readable'
    }
    // Taller than the clear pane: at least its first line, saying what failed, is fully in view and uncovered.
    if (headline.bottom > paneBox.bottom + 0.5) return `first line cut off: ${Math.round(headline.top)}-${Math.round(headline.bottom)}, pane bottom ${Math.round(paneBox.bottom)}`
    return uncovered([[headline.left + 4, headline.top + headline.height / 2], [headline.left + 40, headline.top + headline.height / 2]]) ?? 'first line readable'
  }), { timeout: 5_000 }).toMatch(/^(readable|first line readable)$/u)
  // Announced to assistive technology, and focus is not taken.
  await expect(page.getByTestId('map-drawing-failure-announcer')).toHaveAttribute('aria-live', 'assertive')
  await expect(page.getByTestId('map-drawing-failure-announcer')).toHaveText('Not moved: "Command Post". The text label could not be moved (disk unavailable). It is still where it was saved.')
  expect(await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80) ?? null)).toBe(focusBefore)
  // Map Tools itself holds no such note.
  await expect(page.getByTestId('drawing-toolbar').getByTestId('map-tools-drawing-failure')).toHaveCount(0)
  await page.screenshot({ path: screenshot })
  await note.getByTestId('map-tools-drawing-failure-dismiss').click()
  await expect(note).toHaveCount(0)
}
