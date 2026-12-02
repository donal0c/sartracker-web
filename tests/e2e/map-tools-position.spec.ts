import { expect, test, type Page } from '@playwright/test'
import { openMissionPanel, openMissionReview } from './helpers/workspace-panels'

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

/** Two teams with no position yet and one out of date, so the map names them at the right. */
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
          { device_id: 'charlie', name: 'Charlie Ridge Party', status: 'unknown', last_seen: null, unique_id: null, category: null },
          { device_id: 'delta', name: 'Delta Valley Party', status: 'unknown', last_seen: null, unique_id: null, category: null },
        ],
        positions: [
          { id: 'pos-alpha', device_id: 'alpha', lat: 51.99917, lon: -9.74406, timestamp: at(now), ...live },
          { id: 'pos-bravo', device_id: 'bravo', lat: 52.05944, lon: -9.50722, timestamp: at(now - 40 * 60_000), ...live },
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
    await page.getByTestId('basemap-menu-toggle').click()
    await mapToolsToggle(page).click()
    await page.screenshot({ path: test.info().outputPath('both-menus-open.png') })
  })
})
