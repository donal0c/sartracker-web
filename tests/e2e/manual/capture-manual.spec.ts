/**
 * Regenerates every screenshot used by the operator manual (public/manual/index.html).
 *
 * Refresh the build label, then run the capture (the dev server starts by itself):
 *
 *   node scripts/generate-app-version.mjs
 *   MANUAL_CAPTURE=1 npx playwright test tests/e2e/manual/capture-manual.spec.ts --project=chromium --workers=1
 *
 * Images are written to public/manual/assets/ at a 1440x900 window and cropped to the
 * surface being described. Only synthetic data is used: made-up team names, made-up
 * archive credentials and the Reeks/Carrauntoohil area of Kerry as a backdrop. Look at
 * every image after a run (`git diff --stat public/manual/assets`) before committing.
 *
 * Without MANUAL_CAPTURE=1 the whole file is skipped, so normal CI runs never rewrite
 * the manual's images.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test, type Locator, type Page } from '@playwright/test'

import { openMissionSections } from '../helpers/mission-sections'
import { seedCoverageMission } from '../helpers/coverage-test-setup'
import {
  openDevicesWorkspace,
  openDiagnostics,
  openMissionPanel,
  openMissionReview,
  openParticipantPickers,
  openWorkspacePanel,
  pressPauseResume,
} from '../helpers/workspace-panels'
import { armMapTool } from '../helpers/map-tools'

/** MANUAL_OUT_DIR sends the images elsewhere, to check the walk-through without touching the manual. */
const OUT_DIR = process.env.MANUAL_OUT_DIR ?? join(process.cwd(), 'public', 'manual', 'assets')

test.skip(process.env.MANUAL_CAPTURE !== '1', 'set MANUAL_CAPTURE=1 to regenerate manual screenshots')
test.use({ viewport: { width: 1440, height: 900 }, actionTimeout: 15_000 })
test.setTimeout(180_000)

mkdirSync(OUT_DIR, { recursive: true })

/**
 * Map-dominated shots are saved as JPEG: about a fifth of the PNG size with no
 * visible change to map imagery. Interface close-ups stay PNG for crisp text.
 */
const JPEG_SHOTS = new Set([
  'app-shell',
  'device-zoom',
  'map-with-markup',
  'measurement',
  'mission-paused',
  'review-docked',
  'review-replay',
  'review-search-passes',
  'stationary-attention-map',
  'theme-light',
  'tracking-offline',
])
const JPEG_QUALITY = 85

/** Saves a screenshot of the page, an element, or a clip rectangle into the manual assets. */
async function shot(
  page: Page,
  name: string,
  target?: Locator | { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): Promise<void> {
  await page.waitForTimeout(600)
  const jpeg = JPEG_SHOTS.has(name)
  const path = join(OUT_DIR, `${name}.${jpeg ? 'jpg' : 'png'}`)
  const format = jpeg ? { type: 'jpeg' as const, quality: JPEG_QUALITY } : { type: 'png' as const }
  if (target === undefined) {
    await page.screenshot({ path, ...format })
  } else if ('screenshot' in target) {
    // Tall side panels stretch to the window bottom. Capture through the last visible control.
    if (['mission-control-active', 'mission-participants-open', 'mission-paused-controls', 'tracking-tab', 'tools-tab'].includes(name)) {
      const clip = await target.evaluate((panel) => {
        const { x, y, width, bottom } = panel.getBoundingClientRect()
        const end = Math.max(...Array.from(panel.querySelectorAll('button, input, select, textarea, label, p, li'))
          .map((node) => node.getBoundingClientRect().bottom))
        return { x, y, width, height: Math.min(bottom, end + 16) - y }
      })
      await page.screenshot({ path, clip, ...format })
      return
    }
    await target.screenshot({ path, ...format })
  } else {
    await page.screenshot({ path, clip: target, ...format })
  }
}

/** The visible panel of a modal dialog (without the blurred full-screen backdrop). */
async function dialogPanel(page: Page, testId: string): Promise<Locator> {
  const root = page.getByTestId(testId)
  const inner = root.locator('[role="dialog"]')
  return (await inner.count()) > 0 ? inner.first() : root
}

/** Opens the browser harness with the mission model on and waits for the map to draw. */
async function openHarness(page: Page): Promise<void> {
  // coverage=1 turns on the Mission History coverage view, which packaged builds have by default.
  await page.goto('/?missionHarness=1&missionModel=1&coverage=1')
  await page.getByTestId('app-title').waitFor({ timeout: 20_000 })
  await page.waitForSelector('canvas', { timeout: 20_000 })
  await page.waitForTimeout(2_500)
  await page.evaluate(async () => {
    const { useTrackingStyleStore } = await import('/src/features/tracking/tracking-style-store.ts')
    useTrackingStyleStore.getState().setBreadcrumbSize(4)
  })
}

/** Seeds a synthetic Traccar roster: two groups and three devices. */
async function seedRoster(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const seen = new Date(Date.now() - 60_000).toISOString()
    await window.__SARTRACKER_BROWSER_HARNESS__?.setParticipantDiscovery({
      groups: [
        { group_id: '101', name: 'Hill Team', parent_group_id: null },
        { group_id: '102', name: 'Valley Team', parent_group_id: null },
      ],
      devices: [
        { device_id: '1', name: 'Alpha Team', status: 'online', last_seen: seen, unique_id: 'a1', category: null, group_id: '101' },
        { device_id: '2', name: 'Bravo Team', status: 'online', last_seen: seen, unique_id: 'b2', category: null, group_id: '101' },
        { device_id: '3', name: 'Charlie Team', status: 'online', last_seen: seen, unique_id: 'c3', category: null, group_id: '102' },
      ],
    })
  })
}

// Replaying a snapshot must preserve the timestamps associated with its fix IDs.
const exerciseTimes = new WeakMap<Page, number>()

/** Publishes a live tracking snapshot with current timestamps: three teams with trails. */
async function injectTracking(
  page: Page,
  options: { readonly stationary?: boolean; readonly connectionLost?: boolean } = {},
): Promise<void> {
  const now = exerciseTimes.get(page) ?? Date.now()
  exerciseTimes.set(page, now)
  await page.evaluate(async ({ stationary, connectionLost, now }) => {
    const iso = (minutesAgo: number): string => new Date(now - minutesAgo * 60_000).toISOString()
    const device = (id: string, name: string, status: 'online' | 'offline', seen: string) => ({
      device_id: id, name, status, last_seen: seen, unique_id: name.toLowerCase(), category: 'person',
      group_id: id === '3' ? '102' : '101',
    })
    const fix = (id: string, deviceId: string, lat: number, lon: number, minutesAgo: number, speed: number) => ({
      id, device_id: deviceId, lat, lon, altitude: 300, speed, battery: 80, accuracy: 8,
      timestamp: iso(minutesAgo), source: 'osmand', data_origin: 'live' as const,
      cache_age_seconds: null, device_cache_stale: false,
    })
    // Fictional exercise tracks along the Black Valley, its lakes and the Gap of Dunloe.
    const trail = (id: string, age: number, points: readonly [number, number][]) =>
      points.map(([lat, lon], i) => fix(`bc-${id}-${i}`, id, lat, lon, age + 2 * (points.length - 1 - i), 1.2))
    const trails = [
      trail('1', 1, [
        [51.97296, -9.67579], [51.97190, -9.67734], [51.97148, -9.67837], [51.97137, -9.68009],
        [51.97053, -9.68266], [51.97021, -9.68421], [51.96937, -9.68592], [51.96863, -9.68815],
        [51.96788, -9.68970], [51.96746, -9.69142], [51.96662, -9.69330], [51.96535, -9.69536],
        [51.96492, -9.69760], [51.96418, -9.69931], [51.96387, -9.70120], [51.96291, -9.70361],
        [51.96281, -9.70515], [51.96302, -9.70635], [51.96376, -9.70824], [51.96461, -9.70944],
        [51.96513, -9.71116], [51.96566, -9.71373], [51.96640, -9.71459], [51.96757, -9.71494],
        [51.96873, -9.71425], [51.97000, -9.71562], [51.97085, -9.71768], [51.97254, -9.71888],
        [51.97391, -9.72112], [51.97508, -9.72318], [51.97529, -9.72506], [51.97613, -9.72764],
        [51.97624, -9.73004], [51.97592, -9.73227], [51.97582, -9.73468], [51.97624, -9.73674],
        [51.97772, -9.73811], [51.97878, -9.73931], [51.97994, -9.73948], [51.98036, -9.74086],
      ]),
      trail('2', 2, [
        [51.96291, -9.70515], [51.96260, -9.70738], [51.96196, -9.70979], [51.96133, -9.71202],
        [51.96027, -9.71476], [51.95995, -9.71682], [51.95900, -9.71854], [51.95837, -9.72112],
        [51.95752, -9.72266], [51.95646, -9.72524], [51.95625, -9.72695], [51.95551, -9.72901],
        [51.95509, -9.73073], [51.95530, -9.73313], [51.95509, -9.73536], [51.95540, -9.73811],
        [51.95530, -9.74034], [51.95403, -9.74240], [51.95308, -9.74498], [51.95308, -9.74738],
        [51.95234, -9.74927], [51.95255, -9.75167], [51.95297, -9.75373],
      ]),
      trail('3', 1, [
        [51.97317, -9.67631], [51.97487, -9.67494], [51.97613, -9.67408], [51.97666, -9.67167],
        [51.97783, -9.66893], [51.97836, -9.66687], [51.97941, -9.66584], [51.98036, -9.66446],
        [51.98185, -9.66361], [51.98280, -9.66258], [51.98375, -9.66052], [51.98438, -9.66155],
        [51.98491, -9.66275], [51.98512, -9.66103], [51.98523, -9.65794], [51.98576, -9.65433],
        [51.98597, -9.65210], [51.98618, -9.64918], [51.98682, -9.64627], [51.98735, -9.64421],
        [51.98830, -9.64335], [51.98925, -9.64421], [51.99062, -9.64455], [51.99179, -9.64403],
        [51.99306, -9.64489], [51.99411, -9.64524], [51.99538, -9.64438], [51.99623, -9.64489],
        [51.99739, -9.64386],
      ]),
    ]
    if (stationary) {
      // Hold Alpha at its last fix without jumping to a different valley.
      trails[0] = [50, 40, 30, 20, 10, 1].map((minutes, i) =>
        fix(`still-${i}`, '1', 51.98036 + i * 0.000002, -9.74086, minutes, 0))
    }
    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot(
      {
        devices: [
          device('1', 'Alpha Team', 'online', iso(1)),
          device('2', 'Bravo Team', 'online', iso(2)),
          device('3', 'Charlie Team', 'online', iso(1)),
        ],
        positions: trails.map((points) => ({ ...points[points.length - 1], id: 'pos-' + points[0].device_id })),
        breadcrumbs: trails.flat(),
      },
      connectionLost === true
        ? { mode: 'offline', consecutiveFailures: 4, recovered: false, lastSuccessAt: iso(7), warning: 'Traccar server is not answering. Showing last known positions.' }
        : { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: iso(0), warning: null },
    )
  }, { ...options, now })
  await page.waitForTimeout(1_000)
}

/**
 * The browser harness has no Traccar server to answer history requests, so participant
 * history would sit on "pending / retrying" forever. This marks the requested history as
 * fetched (the way a healthy server would) so screenshots show the normal, healthy state.
 */
async function completeParticipantBackfill(page: Page, stationary = false): Promise<void> {
  await page.evaluate(async () => {
    const [{ getBrowserHarnessStore }, { useCoverageStore }, { useParticipantStore }] = await Promise.all([
      import('/src/features/browser-validation/browser-harness-store.ts'),
      import('/src/features/tracking/coverage-store.ts'),
      import('/src/features/participants/participant-store.ts'),
    ])
    const store = getBrowserHarnessStore()
    const missionId = window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null
    if (missionId === null) throw new Error('No current mission to complete history for.')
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
    await useParticipantStore.getState().controller?.refreshBackfillCheckpoints(missionId)
    await useCoverageStore.getState().controller?.refresh()
  })
  // A fresh snapshot after the history is marked fetched lets the coverage claim settle.
  await injectTracking(page, { stationary })
  await page.evaluate(async () => {
    const { useCoverageStore } = await import('/src/features/tracking/coverage-store.ts')
    await useCoverageStore.getState().controller?.refresh()
  })
  // Fail loudly rather than photograph a half-loaded panel.
  // Mission history status lives in the Tracking panel now (DON-341).
  await openWorkspacePanel(page, 'tracking')
  await expect(page.getByTestId('coverage-status-panel')).toContainText('All mission history shown', {
    timeout: 20_000,
  })
}

/** Starts a mission with the Hill Team group and Charlie Team selected, then feeds tracking. */
async function startDemoMission(page: Page, name = 'Black Valley Search', stationary = false): Promise<void> {
  await seedRoster(page)
  await openParticipantPickers(page)
  await page.getByTestId('mission-name-input').fill(name)
  await page.getByTestId('mission-offset-input').fill('2')
  await page.getByTestId('participant-group-picker').getByText('Hill Team', { exact: true }).click()
  await page.getByTestId('participant-device-picker').getByText('Charlie Team', { exact: true }).click()
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await completeParticipantBackfill(page, stationary)
}

/**
 * Runs a capture in a taller window (same 1440 width). The right-hand rail is split into a
 * Mission Control card and a tab body that both scroll; at 900px tall the tab body is only a
 * couple of hundred pixels, so close-ups of rail panels are taken at 1440x1500 instead.
 */
async function withTallWindow(page: Page, capture: () => Promise<void>): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1500 })
  await page.waitForTimeout(800)
  try {
    await capture()
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(500)
  }
}

test.describe('manual screenshots: running a mission', () => {
  test('layers and outing guidance [DON-413]', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 680 })
    await seedCoverageMission(page, true)
    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-expand-group-coverage').click()
    await page.getByTestId('layer-expand-layer-coverage-periods').click()
    await expect(page.getByTestId('layer-tree')).toContainText('Ridge sweep')
    await page.mouse.move(0, 0)
    await shot(page, 'layers-tab', page.getByTestId('ws-layers-panel'))
  })

  test('start, tracking, devices', async ({ page }) => {
    await openHarness(page)
    await seedRoster(page)

    // Ready to start: name, offset and participants filled in, nothing started yet.
    await openParticipantPickers(page)
    await page.getByTestId('mission-name-input').fill('Black Valley Search')
    await page.getByTestId('mission-offset-input').fill('2')
    await page.getByTestId('participant-group-picker').getByText('Hill Team', { exact: true }).click()
    await page.getByTestId('participant-device-picker').getByText('Charlie Team', { exact: true }).click()
    // The start card is the whole New mission screen (DON-342).
    await shot(page, 'start-new-mission')

    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await completeParticipantBackfill(page)
    await openWorkspacePanel(page, 'people')
    await shot(page, 'app-shell')
    await page.getByRole('button', { name: 'Show position for Alpha Team' }).click()
    await shot(page, 'person-grid', page.getByTestId('person-card'))
    await page.keyboard.press('Escape')

    await withTallWindow(page, async () => {
      // During a mission Participants and Outings fold to one line [DON-300].
      await openMissionPanel(page)
      await shot(page, 'mission-control-active', page.getByTestId('ws-mission-host'))
      await openMissionSections(page, ['participants'])
      await shot(page, 'mission-participants-open', page.getByTestId('ws-mission-host'))
      await page.getByTestId('mission-participants-section-toggle').click()
      await openWorkspacePanel(page, 'tracking')
      await shot(page, 'tracking-tab', page.getByTestId('ws-tracking-panel'))
    })

    await openDevicesWorkspace(page)
    await shot(page, 'devices-workspace')
    await page.getByTestId('device-zoom-1').click()
    await page.waitForTimeout(1_800)
    await shot(page, 'device-zoom')
    await page.keyboard.press('Escape')
    // Focus Mode was retired with the old screen (DON-341); the manual describes Full map instead.
  })
})

test.describe('manual screenshots: light theme', () => {
  test('main screen and More menu in the light theme [DON-344]', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sartracker:high-contrast', 'true'))
    await openHarness(page)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await startDemoMission(page, 'Black Valley Search', true)
    await openWorkspacePanel(page, 'people')
    await shot(page, 'theme-light')
    await page.getByTestId('ws-more-button').click()
    await expect(page.getByTestId('theme-toggle')).toHaveText('Theme: Light')
    const menu = await page.getByTestId('ws-more-menu').boundingBox()
    if (menu === null) throw new Error('The More menu has no bounding box.')
    await shot(page, 'theme-menu', { x: menu.x - 8, y: 0, width: menu.width + 16, height: menu.y + menu.height + 8 })
  })
})

test.describe('manual screenshots: map, coordinates, markers and drawings', () => {
  test('maps menu, converter, toolbar, marker and search-area forms', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page)

    await page.getByTestId('basemap-menu-toggle').click()
    await shot(page, 'maps-menu', await mapArea(page, 520, 560))
    await page.getByTestId('basemap-menu-toggle').click()

    await page.getByTestId('open-coordinate-converter').click()
    await page.getByTestId('coordinate-mode-dd').click()
    await page.getByTestId('coordinate-input-latitude').fill('51.99850')
    await page.getByTestId('coordinate-input-longitude').fill('-9.74260')
    await page.getByTestId('coordinate-convert-btn').click()
    await shot(page, 'coordinate-converter', await dialogPanel(page, 'coordinate-converter-dialog'))
    await page.keyboard.press('Escape')

    await page.getByTestId('drawing-toolbar-expand').click()
    await shot(page, 'map-tools', await mapArea(page, 560, 640))

    // Trace an exercise sector above the valley.
    await armMapTool(page, 'search_area')
    const canvas = page.locator('.maplibregl-canvas').first()
    for (const [x, y] of [[420, 230], [475, 215], [527, 229], [566, 247], [608, 269], [642, 300], [594, 332], [536, 346], [508, 318], [453, 292]]) {
      await canvas.click({ position: { x, y }, force: true })
    }
    await canvas.click({ position: { x: 453, y: 292 }, button: 'right', force: true })
    await page.getByTestId('drawing-dialog').waitFor()
    await page.setViewportSize({ width: 1440, height: 1500 })
    await page.getByTestId('drawing-name-input').fill('Upper valley')
    await page.getByTestId('drawing-search-area-team-input').fill('Hill Team')
    await page.getByTestId('drawing-search-area-status-input').selectOption('Assigned')
    await shot(page, 'drawing-search-area-form', await dialogPanel(page, 'drawing-dialog'))
    await page.getByTestId('drawing-save-btn').click()
    await page.getByTestId('drawing-dialog').waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(500)

    // Casualty marker.
    await canvas.click({ button: 'right', position: { x: 330, y: 420 }, force: true })
    await page.getByTestId('marker-dialog').waitFor()
    await page.getByTestId('marker-dialog').getByText('Casualty', { exact: true }).click()
    await page.getByTestId('marker-name-input').fill('Walker with ankle injury')
    await page.getByTestId('marker-condition-input').selectOption('Medical Emergency')
    await page.getByTestId('marker-evacuation-priority-input').selectOption('Urgent')
    await page.setViewportSize({ width: 1440, height: 1500 })
    await shot(page, 'marker-casualty-form', await dialogPanel(page, 'marker-dialog'))
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByTestId('marker-save-btn').click()
    await page.getByTestId('marker-dialog').waitFor({ state: 'hidden' })
    await foldMapTools(page)
    await shot(page, 'map-with-markup')
  })
})

test.describe('manual screenshots: warnings, outings, history, pause', () => {
  test('stationary attention', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page, 'Black Valley Search', true)
    await shot(page, 'stationary-attention-map')
    await openDevicesWorkspace(page)
    await expect(page.getByTestId('acknowledge-stationary-attention')).toBeVisible()
    await shot(page, 'stationary-attention-devices')
  })

  test('offline, outings, mission history, paused, recovery', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page)

    // Tracking went offline: last-known positions stay on the map, status turns red.
    await injectTracking(page, { connectionLost: true })
    await shot(page, 'tracking-offline')
    await injectTracking(page)

    // Outings.
    await withTallWindow(page, async () => {
      await openMissionSections(page, ['outings'])
      await page.getByTestId('outing-label-input').fill('Morning search')
      await page.getByTestId('outing-start-btn').click()
      await page.getByTestId('outing-controls-section').scrollIntoViewIfNeeded()
      await shot(page, 'outings', page.getByTestId('outing-controls-section'))
      await page.getByTestId('mission-outings-section-toggle').click()
    })

    // Mission history coverage, now in the Tracking panel (DON-341).
    await withTallWindow(page, async () => {
      await openWorkspacePanel(page, 'tracking')
      await page.getByTestId('coverage-status-panel').scrollIntoViewIfNeeded()
      await shot(page, 'mission-history-coverage', page.getByTestId('coverage-status-panel'))
    })

    // Paused.
    await pressPauseResume(page)
    await expect(page.getByTestId('ws-alarm-resume')).toBeVisible()
    await shot(page, 'mission-paused')
    await withTallWindow(page, async () => {
      await openMissionPanel(page)
      await shot(page, 'mission-paused-controls', page.getByTestId('ws-mission-host'))
    })
    await page.getByTestId('ws-alarm-resume').click()
    await expect(page.getByTestId('ws-mission-phase')).toContainText('Running')

    // Restart recovery.
    await page.reload()
    await page.getByTestId('app-title').waitFor({ timeout: 20_000 })
    await page.waitForSelector('canvas', { timeout: 20_000 })
    await page.waitForTimeout(1_500)
    // The start screen offers Resume first (DON-342).
    await page.getByTestId('start-screen-resume').waitFor()
    await shot(page, 'start-resume-mission')
  })
})

/**
 * A clip of the map's top-left corner. The map starts below the top bar and any
 * banner, which is shallower than the old mast (DON-341), so the top is measured.
 */
async function mapArea(page: Page, width: number, height: number): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.getByTestId('map-container').boundingBox()
  if (box === null) throw new Error('The map is not on screen.')
  return { x: Math.round(box.x), y: Math.round(box.y), width, height }
}

/** Folds Map Tools if it is open; arming a tool may already have folded it. */
async function foldMapTools(page: Page): Promise<void> {
  const collapse = page.getByTestId('drawing-toolbar-collapse')
  if (await collapse.isVisible()) await collapse.click()
}

const ARCHIVE_PASSPHRASE = 'Synthetic!Archive123'

/** Finishes the active mission through the confirmation dialog. */
async function finishMission(page: Page): Promise<void> {
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).waitFor()
}

/** Confirms Finish. */
async function confirmFinish(page: Page): Promise<void> {
  await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
  await page.getByTestId('mission-governance-card').waitFor()
}

test.describe('manual screenshots: review, replay and search passes', () => {
  test('docked review, replay, search passes', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page)
    await openMissionSections(page, ['outings'])
    await page.getByTestId('outing-label-input').fill('Morning search')
    await page.getByTestId('outing-start-btn').click()
    await page.getByTestId('mission-outings-section-toggle').click()
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.importGpxFiles([{
        sourcePath: '/tracks/team-alpha-descent.gpx',
        fileName: 'team-alpha-descent.gpx',
        contents: `<gpx version="1.1"><trk><name>Alpha descent</name><trkseg>
          <trkpt lat="51.9985" lon="-9.7426"><time>${new Date(Date.now() - 50 * 60_000).toISOString()}</time></trkpt>
          <trkpt lat="51.9930" lon="-9.7300"><time>${new Date(Date.now() - 40 * 60_000).toISOString()}</time></trkpt>
          <trkpt lat="51.9880" lon="-9.7100"><time>${new Date(Date.now() - 30 * 60_000).toISOString()}</time></trkpt>
        </trkseg></trk></gpx>`,
      }])
    })

    await openMissionReview(page)
    await page.getByTestId('mission-review-workspace').waitFor()
    await shot(page, 'review-docked')
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await page.getByTestId('mission-replay-seek').click()
    await page.getByTestId('mission-replay-workspace').waitFor()
    await page.waitForTimeout(2_500)
    await shot(page, 'review-replay')
    await page.getByRole('button', { name: 'Search Passes', exact: true }).click()
    await page.getByTestId('search-operations-workspace').waitFor()
    await shot(page, 'review-search-passes')
  })
})

test.describe('manual screenshots: finish, archive and lock', () => {
  test('finish dialog, governance list, custody dialog, archive review, cleanup', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page, 'Black Valley Search')
    await finishMission(page)
    await shot(page, 'finish-confirm', page.getByTestId('mission-finish-dialog'))
    await confirmFinish(page)

    // A second finished mission so the Mission Governance list has a choice to make.
    await seedRoster(page)
    await page.getByTestId('mission-name-input').fill('Gap of Dunloe Training')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await finishMission(page)
    await confirmFinish(page)
    await withTallWindow(page, async () => {
      await shot(page, 'governance-card', page.getByTestId('mission-governance-card'))
    })

    // Archive & Lock: passphrase, then the one-time recovery code.
    await page.getByTestId('mission-governance-select').selectOption({ label: 'Black Valley Search' }).catch(() => undefined)
    await page.getByTestId('mission-finalize-btn').click()
    const custody = page.getByTestId('mission-archive-custody-dialog')
    await custody.waitFor()
    await page.getByTestId('archive-passphrase').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-passphrase-confirmation').fill(ARCHIVE_PASSPHRASE)
    await withTallWindow(page, async () => {
      await shot(page, 'archive-passphrase-step', await dialogPanel(page, 'mission-archive-custody-dialog'))
    })
    await page.getByTestId('archive-issue-recovery-code').click()
    const recoveryCode = (await page.getByTestId('archive-recovery-code').innerText()).trim()
    await page.getByTestId('archive-recovery-code-confirmation').fill(recoveryCode)
    await withTallWindow(page, async () => {
      await shot(page, 'archive-custody-dialog', await dialogPanel(page, 'mission-archive-custody-dialog'))
    })
    await page.getByTestId('archive-finalize').click()
    await custody.waitFor({ state: 'hidden' })

    // Saved archives in Review, then open one read-only.
    await openMissionReview(page)
    await page.getByTestId('mission-archive-review-control').waitFor()
    await withTallWindow(page, async () => {
      await shot(page, 'archive-saved-list', page.getByTestId('mission-archive-review-control'))
    })
    await page.locator('[data-testid^="archive-review-select-"]').first().click()
    await page.getByTestId('archive-review-secret').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-review-open').click()
    await page.getByTestId('mission-review-archive-banner').waitFor()
    await shot(page, 'archive-review-open')
    await page.getByTestId('mission-review-close-archive').click()

    // Optional clean-up of live rows once a verified archive exists.
    await page.locator('[data-testid^="archive-cleanup-open-"]').first().click()
    await page.getByTestId('mission-archive-cleanup-dialog').waitFor()
    await withTallWindow(page, async () => {
      await shot(page, 'archive-cleanup-dialog', await dialogPanel(page, 'mission-archive-cleanup-dialog'))
    })
  })
})

test.describe('manual screenshots: evidence gap, admin roster', () => {
  test('evidence-loss acknowledgement with and without an admin roster', async ({ page }) => {
    await openHarness(page)
    // With no Admin Roster members the dialog explains how to add one.
    await startDemoMission(page, 'Evidence Gap Drill')
    const missionId = await page.evaluate(
      () => window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null,
    )
    expect(missionId).not.toBeNull()
    await finishMission(page)
    await confirmFinish(page)
    await page.evaluate(async (id) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.injectEvidenceLoss(id)
    }, missionId!)
    await page.getByTestId('mission-finalize-btn').click()
    await page.getByTestId('archive-passphrase').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-passphrase-confirmation').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-issue-recovery-code').click()
    const code = (await page.getByTestId('archive-recovery-code').innerText()).trim()
    await page.getByTestId('archive-recovery-code-confirmation').fill(code)
    await page.getByTestId('archive-finalize').click()
    await page.getByTestId('mission-evidence-loss-dialog').waitFor()
    await withTallWindow(page, async () => {
      await shot(page, 'evidence-gap-no-admin', await dialogPanel(page, 'mission-evidence-loss-dialog'))
    })

    // Same dialog with a named admin available.
    await page.evaluate(() => {
      window.localStorage.setItem(
        'sartracker:browser-settings',
        JSON.stringify({ missionDefaults: { adminRoster: ['Ops Lead'] } }),
      )
    })
    await page.reload()
    await page.getByTestId('app-title').waitFor({ timeout: 20_000 })
    await page.waitForSelector('canvas', { timeout: 20_000 })
    await page.getByTestId('mission-governance-card').waitFor()
    await page.getByTestId('mission-finalize-btn').click()
    await page.getByTestId('archive-passphrase').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-passphrase-confirmation').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-issue-recovery-code').click()
    const code2 = (await page.getByTestId('archive-recovery-code').innerText()).trim()
    await page.getByTestId('archive-recovery-code-confirmation').fill(code2)
    await page.getByTestId('archive-finalize').click()
    await page.getByTestId('mission-evidence-loss-dialog').waitFor()
    await withTallWindow(page, async () => {
      await shot(page, 'evidence-gap-acknowledge', await dialogPanel(page, 'mission-evidence-loss-dialog'))
    })
  })
})

test.describe('manual screenshots: settings and diagnostics', () => {
  test('settings sections and diagnostics', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page)

    await page.getByTestId('open-settings-workspace').click()
    const settings = page.getByTestId('settings-workspace')
    await settings.waitFor()
    const sheet = { x: 416, y: 0, width: 1024, height: 900 }
    for (const [section, name] of [
      ['mission-defaults', 'settings-rosters'],
      ['tracking-sources', 'settings-data-sources'],
      ['mapping', 'settings-mapping'],
      ['weather-links', 'settings-weather-links'],
      ['advanced', 'settings-advanced'],
    ] as const) {
      await page.getByTestId(`settings-section-${section}`).click()
      await expect(settings).toHaveAttribute('data-active-section', section)
      await shot(page, name, sheet)
    }
    await page.keyboard.press('Escape')

    await openDiagnostics(page)
    const diagnosticsSheet = { x: 544, y: 0, width: 896, height: 900 }
    await shot(page, 'diagnostics-top', diagnosticsSheet)
    await page.getByTestId('diagnostics-export-support-bundle').evaluate((element) => {
      element.scrollIntoView({ block: 'center' })
    })
    await shot(page, 'diagnostics-export', diagnosticsSheet)
    await page.keyboard.press('Escape')

  })
})

test.describe('manual screenshots: GPX, helicopters, measuring, grid references, display', () => {
  test('gpx import, helicopter slot, measurement, marker at grid reference, high contrast', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page)

    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.importGpxFiles([{
        sourcePath: '/tracks/team-alpha-descent.gpx',
        fileName: 'team-alpha-descent.gpx',
        contents: `<gpx version="1.1"><trk><name>Alpha descent</name><trkseg>
          <trkpt lat="51.9985" lon="-9.7426"><time>${new Date(Date.now() - 50 * 60_000).toISOString()}</time></trkpt>
          <trkpt lat="51.9930" lon="-9.7300"><time>${new Date(Date.now() - 40 * 60_000).toISOString()}</time></trkpt>
          <trkpt lat="51.9880" lon="-9.7100"><time>${new Date(Date.now() - 30 * 60_000).toISOString()}</time></trkpt>
        </trkseg></trk></gpx>`,
      }])
    })
    await withTallWindow(page, async () => {
      await openWorkspacePanel(page, 'tools')
      await shot(page, 'tools-tab', page.getByTestId('ws-tools-panel'))
      await page.getByTestId('helicopter-add-slot').click()
      await page.getByTestId('helicopter-panel').scrollIntoViewIfNeeded()
      await shot(page, 'helicopter-panel', page.getByTestId('helicopter-panel'))
      await openWorkspacePanel(page, 'tracking')
    })

    // Measurement: Map Tools -> Measure -> two clicks.
    // The measurement list shows inside the open Map Tools, so it stays open for this shot.
    await page.getByTestId('drawing-toolbar-expand').click()
    await page.getByTestId('drawing-tool-measure').click({ force: true })
    const canvas = page.locator('.maplibregl-canvas').first()
    // Clear of the open Map Tools and its measurement list on the left.
    await canvas.click({ position: { x: 800, y: 560 }, force: true })
    await canvas.click({ position: { x: 960, y: 380 }, force: true })
    await page.getByTestId('measurement-panel').waitFor()
    await shot(page, 'measurement', await mapArea(page, 1040, 660))

    // Marker at a grid reference.
    await page.getByTestId('drawing-tool-marker-at-grid').click({ force: true }).catch(async () => {
      await page.getByRole('button', { name: 'Marker at GR' }).click({ force: true })
    })
    await page.getByTestId('marker-at-grid-panel').waitFor()
    await page.getByTestId('marker-at-grid-reference-input').fill('V 80962 80489')
    await shot(page, 'marker-at-grid', await mapArea(page, 800, 660))
    await foldMapTools(page)
    // The minimised Mission Control strip was retired (DON-341); the top bar names the mission.
  })
})

test.describe('manual screenshots: sealed archive that still needs verification', () => {
  test('verification retry asks for both original credentials', async ({ page }) => {
    await openHarness(page)
    await startDemoMission(page, 'Retry Drill')
    await finishMission(page)
    await confirmFinish(page)
    await page.getByTestId('mission-finalize-btn').click()
    await page.getByTestId('archive-passphrase').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-passphrase-confirmation').fill(ARCHIVE_PASSPHRASE)
    await page.getByTestId('archive-issue-recovery-code').click()
    const code = (await page.getByTestId('archive-recovery-code').innerText()).trim()
    await page.getByTestId('archive-recovery-code-confirmation').fill(code)
    await page.getByTestId('archive-finalize').click()
    await page.getByTestId('mission-archive-custody-dialog').waitFor({ state: 'hidden' })
    // Put the archive into the "sealed, not yet verified" state the harness can simulate.
    const archiveId = await page.evaluate(() => {
      const archive = window.__SARTRACKER_BROWSER_HARNESS__?.readState().missionArchives.at(-1)
      if (archive === undefined) throw new Error('Expected one synthetic archive.')
      return archive.id
    })
    await page.evaluate(async (id) => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.prepareArchiveVerificationRetryFixture(id)
    }, archiveId)
    await openMissionReview(page)
    await page.getByTestId(`archive-verify-retry-${archiveId}`).click()
    await page.getByTestId('mission-archive-verification-dialog').waitFor()
    await withTallWindow(page, async () => {
      await shot(page, 'archive-verify-retry', await dialogPanel(page, 'mission-archive-verification-dialog'))
    })
  })
})
