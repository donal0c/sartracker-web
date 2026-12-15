import { expect, test, type Page } from '@playwright/test'
import { openMissionPanel, openMissionReview } from './helpers/workspace-panels'
import { clearMapForReading, compareMapToolsPlace, readMapToolsPlace } from '../../scripts/team-smoke/lib/map-tools-place.mjs'

/**
 * DON-381 (13.8 team report): Map Tools dropped into the middle of the map
 * when the "needs a look" warnings and the mission history banner showed,
 * because it was placed below the warnings. It now stays beside Maps whatever
 * shows, and the warnings keep their own space at the right.
 * Team item 3: Map Tools opens and closes the same way as Maps.
 */

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Starts a mission with the map clear (People closed). */
async function startMission(page: Page): Promise<void> {
  await page.goto('/?missionHarness=1')
  await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 10000 })
  await page.waitForSelector('canvas', { timeout: 15000 })
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Fixed Tools Mission')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
}

/** Keep three map shortcuts with different widths. Missing fixes moved to People [DON-345]. */
async function raiseTrackingWarnings(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const now = Date.now()
    const at = (ms: number) => new Date(ms).toISOString()
    const live = { altitude: null, speed: null, battery: null, accuracy: null, source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false } as const
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
      {
        devices: [
          { device_id: 'alpha', name: 'Alpha Team', status: 'online', last_seen: at(now), unique_id: null, category: null },
          { device_id: 'bravo', name: 'Bravo Hill Party', status: 'offline', last_seen: at(now - 40 * 60_000), unique_id: null, category: null },
          { device_id: 'charlie', name: 'C', status: 'offline', last_seen: at(now), unique_id: null, category: null },
          { device_id: 'delta', name: 'Delta Valley Party', status: 'unknown', last_seen: at(now), unique_id: null, category: null },
        ],
        positions: [
          { id: 'pos-alpha', device_id: 'alpha', lat: 51.99917, lon: -9.74406, timestamp: at(now), ...live },
          { id: 'pos-bravo', device_id: 'bravo', lat: 52.05944, lon: -9.50722, timestamp: at(now - 40 * 60_000), ...live },
          { id: 'pos-charlie', device_id: 'charlie', lat: 52.01, lon: -9.63, timestamp: at(now), ...live },
          { id: 'pos-delta', device_id: 'delta', lat: 52.02, lon: -9.64, timestamp: at(now), ...live },
        ],
        breadcrumbs: [],
      },
      { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: at(now), warning: null },
    )
  })
  await expect(page.getByTestId('ws-exceptions')).toBeVisible()
}

/** The mission history banner the team saw: the history line is incomplete. */
async function raiseHistoryBanner(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const [{ useCoverageStore }, { useMissionStore }] = await Promise.all([
      import('/src/features/tracking/coverage-store.ts'),
      import('/src/features/mission/mission-store.ts'),
    ])
    const missionId = useMissionStore.getState().currentMission?.id
    if (missionId === undefined) throw new Error('no mission')
    useCoverageStore.setState({
      state: {
        status: 'partial', missionId, rendererGeneration: 'layout-fixture', changeSeq: 1, latestObservedChangeSeq: 1,
        manifest: null, tileCatalog: null, delivered: {}, deliveredFixCount: 1, totalFixCount: 2,
      },
    })
  })
  await expect(page.getByTestId('coverage-attention-indicator')).toContainText('history line is incomplete')
}

/** Map Tools' box measured from Maps, so a banner above the map moving both together is not a move. */
async function toolsFromMaps(page: Page): Promise<Box> {
  const maps = await page.getByTestId('basemap-switcher').boundingBox()
  const tools = await page.getByTestId('drawing-toolbar').boundingBox()
  if (maps === null || tools === null) throw new Error('Maps or Map Tools is not on screen')
  return { x: Math.round(tools.x - maps.x), y: Math.round(tools.y - maps.y), width: Math.round(tools.width), height: Math.round(tools.height) }
}

/** Map Tools' box from Maps once the layout has settled (two reads 300 ms apart agree). */
async function settledToolsFromMaps(page: Page): Promise<Box> {
  let previous = await toolsFromMaps(page)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(300)
    const current = await toolsFromMaps(page)
    if (JSON.stringify(current) === JSON.stringify(previous)) return current
    previous = current
  }
  throw new Error(`Map Tools never settled: last ${JSON.stringify(previous)}`)
}

/** Where a toggle sits, in whole pixels; it may widen with its open menu, but must not move. */
function rounded(box: Box | null): Pick<Box, 'x' | 'y' | 'height'> | null {
  return box === null ? null : { x: Math.round(box.x), y: Math.round(box.y), height: Math.round(box.height) }
}

/** The toggle that opens and closes Map Tools; one button, open or closed. */
function mapToolsToggle(page: Page) {
  return page.getByTestId('drawing-toolbar').locator('> button[aria-expanded]')
}

/** Open Map Tools and every warning named on the map are apart and uncovered. */
async function expectToolsApartFromWarnings(page: Page, label: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const tools = document.querySelector('[data-testid="drawing-toolbar"]')?.getBoundingClientRect()
    const warnings = document.querySelector('[data-testid="ws-exceptions"]')
    const map = document.querySelector('.ws-map-area')?.getBoundingClientRect()
    if (tools === undefined || warnings === null || map === undefined) return 'missing'
    if (tools.right > map.right + 1 || tools.bottom > map.bottom + 1) return 'Map Tools runs out of the map'
    const box = warnings.getBoundingClientRect()
    if (tools.left < box.right && box.left < tools.right && tools.top < box.bottom && box.top < tools.bottom) {
      return `Map Tools ${Math.round(tools.left)}-${Math.round(tools.right)} meets warnings ${Math.round(box.left)}-${Math.round(box.right)}`
    }
    for (const item of warnings.querySelectorAll('button')) {
      const r = item.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      if (hit === null || !item.contains(hit)) return `warning "${item.textContent}" is covered`
    }
    return 'apart'
  }), { timeout: 10_000, message: label }).toBe('apart')
}

/** Checks a menu opens and closes from one toggle that stays where the hand left it. */
async function expectOpensAndClosesInPlace(page: Page, name: 'Maps' | 'Map Tools'): Promise<void> {
  const toggle = name === 'Maps' ? page.getByTestId('basemap-menu-toggle') : mapToolsToggle(page)
  const body = name === 'Maps' ? page.getByTestId('basemap-switcher').locator('> div') : page.locator('.sar-map-tools-body')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toContainText(name)
  await expect(toggle.locator('[data-menu-chevron]')).toHaveText('v')
  await expect(body).toHaveCount(0)
  const closed = rounded(await toggle.boundingBox())
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle.locator('[data-menu-chevron]')).toHaveText('^')
  await expect(body).toBeVisible()
  const open = rounded(await toggle.boundingBox())
  expect(open, `${name} toggle stays put when it opens`).toEqual(closed)
  // The same toggle, in the same place, closes it.
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle.locator('[data-menu-chevron]')).toHaveText('v')
  await expect(body).toHaveCount(0)
  expect(rounded(await toggle.boundingBox()), `${name} toggle stays put when it closes`).toEqual(closed)
}

for (const layout of [
  { name: 'map clear, 1440x900', viewport: { width: 1440, height: 900 }, review: false },
  { name: 'Review docked, 1180x768', viewport: { width: 1180, height: 768 }, review: true },
] as const) {
  test.describe(`Map Tools stays beside Maps, ${layout.name} [DON-381]`, () => {
    test.use({ viewport: layout.viewport })

    test('keeps Map Tools in place when the warnings and the history banner appear', async ({ page }) => {
      await startMission(page)
      if (layout.review) {
        await openMissionReview(page)
        await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()
      }
      await expect(page.getByTestId('ws-exceptions')).toHaveCount(0)
      const before = await settledToolsFromMaps(page)
      // Side by side on the same row as Maps on a wide map; just under Maps (5.25rem from the top) beside docked Review.
      expect(before.y).toBe(layout.review ? 68 : 0)

      await raiseTrackingWarnings(page)
      await raiseHistoryBanner(page)
      await page.screenshot({ path: test.info().outputPath('closed-with-warnings.png') })
      expect(await settledToolsFromMaps(page), 'Map Tools must not move when the warnings and banner appear').toEqual(before)

      // Open with each side pane: Map Tools stays put, and every warning stays readable beside it.
      await mapToolsToggle(page).click()
      for (const tool of ['measure', 'marker_at_grid']) {
        await page.getByTestId(`drawing-tool-${tool}`).click()
        await expect(page.locator('.sar-map-tools-body')).toHaveAttribute('data-panel-open', 'true')
        const open = await toolsFromMaps(page)
        expect({ x: open.x, y: open.y }, `${tool}: Map Tools opens where it was`).toEqual({ x: before.x, y: before.y })
        await expectToolsApartFromWarnings(page, tool)
      }
      await page.screenshot({ path: test.info().outputPath('open-with-warnings.png') })
    })
  })
}

test.describe('Map Tools opens and closes the same way as Maps [DON-381]', () => {
  test('opens and closes each menu from one toggle that stays in place', async ({ page }) => {
    await startMission(page)
    await expectOpensAndClosesInPlace(page, 'Maps')
    await expectOpensAndClosesInPlace(page, 'Map Tools')
    // One menu at a time: opening either closes the other.
    await page.getByTestId('basemap-menu-toggle').click()
    await mapToolsToggle(page).click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'false')
    await expect(mapToolsToggle(page)).toHaveAttribute('aria-expanded', 'true')
    await page.getByTestId('basemap-menu-toggle').click()
    await expect(mapToolsToggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'true')
    await page.screenshot({ path: test.info().outputPath('maps-open.png') })
  })
})

/** Hit-tests the middle of an element: 'uncovered' when nothing else is drawn over it. */
async function uncovered(page: Page, testId: string): Promise<string> {
  return page.getByTestId(testId).evaluate((element) => {
    const box = element.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return hit !== null && element.contains(hit) ? 'uncovered' : `covered by ${hit?.closest('[data-testid]')?.getAttribute('data-testid') ?? hit?.tagName ?? 'nothing'}`
  })
}

test.describe('Map Tools on the narrow map beside docked Review, with the warnings showing [DON-381]', () => {
  test.use({ viewport: { width: 1180, height: 768 } })

  test.beforeEach(async ({ page }) => {
    await startMission(page)
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()
    await raiseTrackingWarnings(page)
  })

  test('brings the Marker at GR and Measure panes into view, focused, with no sideways scrolling', async ({ page }) => {
    await mapToolsToggle(page).click()
    const body = page.locator('.sar-map-tools-body')

    await page.getByTestId('drawing-tool-marker_at_grid').click()
    // The form drops below the tool list here; focus moves to its first field.
    await expect(page.getByTestId('marker-at-grid-type-input')).toBeFocused()
    await expect(page.getByTestId('marker-at-grid-type-input')).toBeInViewport()
    await expect.poll(() => body.evaluate((element) => element.scrollWidth - element.clientWidth), { message: 'sideways scrolling' }).toBeLessThanOrEqual(1)
    await expect.poll(() => page.getByTestId('marker-at-grid-panel').evaluate((panel) => {
      const pane = panel.getBoundingClientRect()
      const box = panel.closest('.sar-map-tools-body')?.getBoundingClientRect()
      return box !== undefined && pane.left >= box.left - 1 && pane.right <= box.right + 1 ? 'fits' : `pane ${Math.round(pane.left)}-${Math.round(pane.right)} outside ${Math.round(box?.left ?? 0)}-${Math.round(box?.right ?? 0)}`
    })).toBe('fits')
    await page.getByTestId('marker-at-grid-type-input').selectOption('hazard')
    await page.getByTestId('marker-at-grid-reference-input').fill('V 80 84')
    await page.getByTestId('marker-at-grid-create-btn').scrollIntoViewIfNeeded()
    await expect.poll(() => uncovered(page, 'marker-at-grid-create-btn')).toBe('uncovered')
    await page.getByTestId('marker-at-grid-create-btn').click()
    await expect(page.getByTestId('marker-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('marker-dialog')).toBeHidden()

    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.getByTestId('measurement-list')).toBeInViewport()
    await expect.poll(() => page.evaluate(() => document.activeElement?.querySelector('[data-testid="measurement-list"]') !== null)).toBe(true)
    await expect.poll(() => body.evaluate((element) => element.scrollWidth - element.clientWidth), { message: 'sideways scrolling' }).toBeLessThanOrEqual(1)
    await page.screenshot({ path: test.info().outputPath('narrow-measure.png') })
  })

  test('brings the selected form back into view, focused, when Map Tools reopens (Codex round 2)', async ({ page }) => {
    await mapToolsToggle(page).click()
    await page.getByTestId('drawing-tool-marker_at_grid').click()
    await expect(page.getByTestId('marker-at-grid-type-input')).toBeFocused()
    for (const close of ['its own toggle', 'opening Maps'] as const) {
      if (close === 'its own toggle') await mapToolsToggle(page).click()
      else await page.getByTestId('basemap-menu-toggle').click()
      await expect(page.locator('.sar-map-tools-body')).toHaveCount(0)
      if (close === 'opening Maps') await page.getByTestId('basemap-menu-toggle').click()
      await mapToolsToggle(page).click()
      await expect(page.getByTestId('marker-at-grid-type-input'), `reopened after ${close}`).toBeFocused()
      await expect(page.getByTestId('marker-at-grid-type-input'), `reopened after ${close}`).toBeInViewport()
      await expect.poll(() => page.getByTestId('marker-at-grid-type-input').evaluate((field) => {
        const box = field.getBoundingClientRect()
        const body = field.closest('.sar-map-tools-body')?.getBoundingClientRect()
        return body !== undefined && box.top >= body.top - 1 && box.bottom <= body.bottom + 1 ? 'in view' : 'scrolled out of Map Tools'
      }), { message: `reopened after ${close}` }).toBe('in view')
    }
  })

  // CI on PR #127: on Linux fonts the warning list reached a fixed Measure click, which landed in the
  // transparent space beside a narrower card. That space belongs to the map: only the cards take clicks.
  test('lets Measure clicks through the empty space between the warning cards', async ({ page }) => {
    const gap = await page.getByTestId('ws-exceptions').evaluate((list) => {
      const box = list.getBoundingClientRect()
      const cards = [...list.querySelectorAll('button')].map((card) => card.getBoundingClientRect())
      const onCard = (x: number, y: number) => cards.some((r) => x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2)
      for (let y = box.top + 2; y < box.bottom - 2; y += 2) {
        for (let x = box.left + 2; x < box.right - 2; x += 4) {
          if (!onCard(x, y)) return { x, y }
        }
      }
      return null
    })
    expect(gap, 'the cards differ in width, so the list has empty space beside the narrower ones').not.toBeNull()
    await mapToolsToggle(page).click()
    await page.getByTestId('drawing-tool-measure').click()
    await expect(page.getByTestId('measurement-status')).toContainText('Click the first point')
    await page.mouse.click(gap!.x, gap!.y)
    await expect(page.getByTestId('measurement-status')).toContainText('Click the second point')
    // The second point: a spot where the map itself is on top.
    const second = await page.locator('.maplibregl-canvas').first().evaluate((canvas) => {
      const box = canvas.getBoundingClientRect()
      for (let y = box.top + box.height * 0.5; y < box.bottom - 120; y += 20) {
        for (let x = box.right - 40; x > box.left + box.width * 0.5; x -= 20) {
          if (document.elementFromPoint(x, y) === canvas) return { x, y }
        }
      }
      return null
    })
    expect(second, 'a clear map point').not.toBeNull()
    await page.mouse.click(second!.x, second!.y)
    await expect(page.getByTestId('measurement-count')).toHaveText('1')
  })

  test('opening Maps closes Map Tools, and Maps closes from its own toggle to give Map Tools back', async ({ page }) => {
    await mapToolsToggle(page).click()
    await page.getByTestId('drawing-tool-measure').click()
    await page.getByTestId('basemap-menu-toggle').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'true')
    await expect(mapToolsToggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('.sar-map-tools-body')).toHaveCount(0)
    await page.screenshot({ path: test.info().outputPath('narrow-maps-open.png') })
    await page.getByTestId('basemap-menu-toggle').click()
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(() => uncovered(page, 'drawing-toolbar-expand')).toBe('uncovered')
    await mapToolsToggle(page).click()
    await expect(mapToolsToggle(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('basemap-menu-toggle')).toHaveAttribute('aria-expanded', 'false')
  })
})

test.describe('team-smoke Map Tools reader on the real map [DON-381]', () => {
  test('reads the place before the warnings and passes with them showing', async ({ page }) => {
    await startMission(page)
    await clearMapForReading(page)
    const before = await readMapToolsPlace(page)
    expect(before.warnings).toEqual([])
    await raiseTrackingWarnings(page)
    // As on day two of the smoke: the Mission panel is docked, and is closed before the reading.
    await openMissionPanel(page)
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'false')
    await clearMapForReading(page)
    await expect(page.getByTestId('ws-side')).toHaveAttribute('data-empty', 'true')
    const during = await readMapToolsPlace(page)
    expect(during.warnings.length).toBeGreaterThan(0)
    expect(compareMapToolsPlace(before, during, 'closed')).toEqual({ findings: [], notTested: null })
    await mapToolsToggle(page).click()
    await page.getByTestId('drawing-tool-measure').click()
    expect(compareMapToolsPlace(before, await readMapToolsPlace(page), 'open')).toEqual({ findings: [], notTested: null })
  })
})
