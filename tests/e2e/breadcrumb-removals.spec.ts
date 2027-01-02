import { expect, test, type Page } from '@playwright/test'

import { approveAsBoth, setUpTwoAdmins } from './helpers/admin-approval'
import { seedCoverageMission } from './helpers/coverage-test-setup'
import { openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'

// Synthetic data only, and nothing may leave this machine. The app's service worker fetches
// map tiles itself, which page routing does not see, so refuse every other host outright.
test.use({
  serviceWorkers: 'block',
  launchOptions: { args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] },
})

const AREA = [[-9.745, 52.008], [-9.735, 52.008], [-9.735, 52.016], [-9.745, 52.016], [-9.745, 52.008]]
/** One trail: inside, a drive well outside, then back inside. */
const TRAIL = [[-9.741, 52.0122], [-9.738, 52.0122], [-9.728, 52.0122], [-9.726, 52.0122], [-9.738, 52.0135], [-9.741, 52.0135]]

test.beforeEach(async ({ page }) => {
  page.context().on('response', response => {
    if (/^https?:/u.test(response.url())) expect(new URL(response.url()).hostname).toBe('127.0.0.1')
  })
  await page.setViewportSize({ width: 1180, height: 760 })
  await seedCoverageMission(page)
  await page.evaluate(async ({ area, trail }) => {
    const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
    const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
    const harness = window.__SARTRACKER_BROWSER_HARNESS__!
    const missionId = harness.readState().currentMissionId!
    await getBrowserHarnessStore().upsertDrawing({
      mission_id: missionId, type: 'search_area', name: 'Synthetic area', display_order: 0,
      geometry_json: JSON.stringify({ type: 'Polygon', coordinates: [area] }),
    } as never)
    await useDrawingStore.getState().controller!.refreshMission(missionId)
    const end = Date.now() - 5_000
    const breadcrumbs = trail.map(([lon, lat], index) => ({
      id: `trail-${index}`, device_id: 'alpha', lat: lat!, lon: lon!, altitude: null, speed: null, battery: null, accuracy: null,
      timestamp: new Date(end - (trail.length - index) * 60_000).toISOString(), source: 'traccar', data_origin: 'live' as const,
      cache_age_seconds: null, device_cache_stale: false,
    }))
    const device = { device_id: 'alpha', name: 'Alpha Team', status: 'online' as const, last_seen: new Date(end).toISOString(),
      unique_id: 'imei-alpha', category: null, group_id: null }
    await harness.injectTrackingSnapshot({
      devices: [device], positions: [breadcrumbs.at(-1)!], breadcrumbs, rawBreadcrumbsForPersistence: breadcrumbs,
    } as never)
    window.__SARTRACKER_MAP__!.jumpTo({ center: [-9.735, 52.0125], zoom: 14 })
  }, { area: AREA, trail: TRAIL })
  await openWorkspacePanel(page, 'tracking')
})

/** What the map has actually drawn at one place, in layers whose name matches. */
function drawnAt(page: Page, at: readonly number[], layers: string) {
  return page.evaluate(({ at, layers }) => {
    const map = window.__SARTRACKER_MAP__!
    if (!map.loaded()) return null
    const { x, y } = map.project(at as [number, number])
    const ids = map.getStyle().layers.map(layer => layer.id).filter(id => new RegExp(layers, 'u').test(id))
    return map.queryRenderedFeatures([[x - 4, y - 4], [x + 4, y + 4]], { layers: ids }).length > 0
  }, { at, layers })
}

/** The desktop store announces each change to stored lines. The browser store cannot, so ask. */
async function refreshStoredLines(page: Page) {
  await page.evaluate(async () => {
    const { useCoverageStore } = await import('/src/features/tracking/coverage-store.ts')
    await useCoverageStore.getState().controller!.refresh()
  })
}

const LINES = '^tracking-breadcrumbs-(line|lone)|^coverage-.*-line$'
const LIVE_LINE = '^tracking-breadcrumbs-line$'
const MIDDLE_OF_DRIVE = [-9.733, 52.0122]

/** Opens the removal controls and picks the synthetic area. */
async function chooseOutsideArea(page: Page) {
  const panel = page.getByTestId('breadcrumb-removals')
  await panel.getByTestId('breadcrumb-removals-toggle').click()
  await panel.getByLabel('Synthetic area').check()
  await panel.getByTestId('breadcrumb-removal-preview').click()
  return panel
}

test('removes breadcrumbs outside an area after a preview, and puts them back', async ({ page }, testInfo) => {
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
  const panel = await chooseOutsideArea(page)
  const summary = panel.getByTestId('breadcrumb-removal-summary')
  await expect(summary).toContainText('2 breadcrumbs from 1 person would be removed')
  await expect(summary).toContainText('Nothing has changed yet')
  await expect.poll(() => drawnAt(page, TRAIL[2]!, '^breadcrumb-removals-preview$')).toBe(true)
  expect(await drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
  await expect(panel.getByTestId('breadcrumb-removal-confirm')).toBeDisabled()
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('preview-1180x760.png') })
  await panel.getByTestId('breadcrumb-removal-confirm').click()

  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed from the map')
  await refreshStoredLines(page)
  // Neither the drive nor a shortcut between the two walks is drawn.
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LINES)).toBe(false)
  await expect.poll(() => drawnAt(page, TRAIL[2]!, LINES)).toBe(false)
  expect(await drawnAt(page, [-9.738, 52.01285], LINES)).toBe(false)
  await expect.poll(() => drawnAt(page, [-9.7395, 52.0122], LIVE_LINE)).toBe(true)
  await expect.poll(() => drawnAt(page, TRAIL[5]!, '^tracking-devices-circle$')).toBe(true)
  await expect(page.getByTestId('coverage-status-panel')).toContainText('2 breadcrumbs removed from the map.')
  await expect(page.getByTestId('coverage-status-panel')).not.toContainText('All mission history shown')
  await panel.getByLabel('Show removed breadcrumbs in grey').check()
  await expect.poll(() => drawnAt(page, TRAIL[2]!, '^breadcrumb-removals-removed$')).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('removed-1180x760.png') })
  await openWorkspacePanel(page, 'layers')
  await expect(page.getByTestId('coverage-attention-indicator')).toContainText('2 breadcrumbs removed from the map.')

  await openWorkspacePanel(page, 'tracking')
  await panel.getByTestId('breadcrumb-removals-toggle').click()
  await expect(panel.getByTestId('breadcrumb-removal-row')).toContainText('Driving to the site')
  await panel.getByRole('button', { name: 'Put back on the map' }).click()
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('No breadcrumbs have been removed')
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
})

test('draws a late breadcrumb on a long line as soon as storage is reread, with no new poll, then undoes the removal', async ({ page }) => {
  const LATE = [-9.738, 52.0105]
  const panel = await chooseOutsideArea(page)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed from the map')
  // A long walk before the drive. Storage holds one fix of it that the live trail has thinned away.
  await page.evaluate(async late => {
    const { useTrackingStore } = await import('/src/features/tracking/tracking-store.ts')
    const { useBreadcrumbRemovalStore } = await import('/src/features/breadcrumb-removals/breadcrumb-removal-runtime.ts')
    const { hashFix, hashSourceId } = await import('/shared/fix-identity.mjs')
    const { snapshot } = useTrackingStore.getState()
    const { useParticipantStore } = await import('/src/features/participants/participant-store.ts')
    const start = Date.parse(snapshot.breadcrumbs[0]!.timestamp)
    // The walk fills the time since this person joined. Stored fixes from before that are rightly left out.
    const joined = Date.parse(useParticipantStore.getState().participants.find(person => person.traccar_device_id === 'alpha')!.effective_from)
    const step = (start - joined) / 4_996
    const walk = Array.from({ length: 4_994 }, (_, index) => ({ ...snapshot.breadcrumbs[0]!, id: `walk-${index}`,
      lon: -9.743 + index * 2e-6, lat: 52.0095, timestamp: new Date(start - (4_994 - index) * step).toISOString() }))
    useTrackingStore.setState({ snapshot: { ...snapshot, breadcrumbs: [...walk, ...snapshot.breadcrumbs] } })
    const { boundary } = useBreadcrumbRemovalStore.getState()
    const ownRead = boundary!.readBreadcrumbRemovals
    const removed = new Set(['trail-2', 'trail-3'])
    const kept = [...walk, ...snapshot.breadcrumbs].filter(fix => !removed.has(fix.id))
    const line = (rows: typeof kept) => ({
      known: Float64Array.from(rows, fix => hashFix(fix.id, Date.parse(fix.timestamp), fix.lon, fix.lat)).sort(),
      sources: Float64Array.from(rows, fix => hashSourceId(fix.id)), times: Float64Array.from(rows, fix => Date.parse(fix.timestamp)),
      xy: Float64Array.from(rows.flatMap(fix => [fix.lon, fix.lat])), accuracy: new Float64Array(rows.length).fill(5), jumps: new Uint8Array(rows.length),
    })
    const withLate = [...kept]
    withLate.splice(2_500, 0, { ...walk[2_500]!, id: 'late', lon: late[0]!, lat: late[1]!, timestamp: new Date(Date.parse(walk[2_500]!.timestamp) - step / 2).toISOString() })
    const answer = (trail: ReturnType<typeof line>) => async (missionId: string) => {
      const record = await ownRead(missionId)
      return { ...record, devices: record.devices.map(device => ({ ...device, trail })) }
    }
    Object.assign(window, {
      storedLine: async (late: boolean) => {
        boundary!.readBreadcrumbRemovals = answer(line(late ? withLate : kept))
        const before = useTrackingStore.getState().snapshot
        await useBreadcrumbRemovalStore.getState().controller!.refresh()
        return useTrackingStore.getState().snapshot === before
      },
      ownStorage: () => { boundary!.readBreadcrumbRemovals = ownRead },
    })
  }, LATE)
  const reread = (late: boolean) => page.evaluate(late => (window as unknown as { storedLine: (late: boolean) => Promise<boolean> }).storedLine(late), late)
  expect(await reread(false)).toBe(true)
  await expect.poll(() => drawnAt(page, [-9.7395, 52.0095], LIVE_LINE)).toBe(true)
  await expect.poll(() => drawnAt(page, LATE, LIVE_LINE)).toBe(false)
  expect(await reread(true)).toBe(true)
  await expect.poll(() => drawnAt(page, LATE, LIVE_LINE)).toBe(true)
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(false)

  await page.evaluate(() => (window as unknown as { ownStorage: () => void }).ownStorage())
  await panel.getByRole('button', { name: 'Put back on the map' }).click()
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
  await expect.poll(() => drawnAt(page, [-9.7395, 52.0095], LIVE_LINE)).toBe(true)
})

test('removes one clicked breadcrumb in dots, and a drag or the current position is never a choice', async ({ page }) => {
  await page.evaluate(async () => {
    const { useTrackingStyleStore } = await import('/src/features/tracking/tracking-style-store.ts')
    useTrackingStyleStore.getState().setBreadcrumbTrailMode('dots')
  })
  await expect.poll(() => drawnAt(page, TRAIL[2]!, '^tracking-breadcrumbs-dots$')).toBe(true)
  const panel = page.getByTestId('breadcrumb-removals')
  await panel.getByTestId('breadcrumb-removals-toggle').click()
  await panel.getByLabel('Ones I click on the map').check()
  const spot = await page.evaluate(at => {
    const map = window.__SARTRACKER_MAP__!
    const { x, y } = map.project(at as [number, number])
    const box = map.getCanvas().getBoundingClientRect()
    return { x: box.left + x, y: box.top + y }
  }, TRAIL[2]!)
  await page.mouse.click(spot.x + 3, spot.y)
  await expect(panel.getByTestId('breadcrumb-removal-spots')).toContainText('1 clicked so far')
  await page.mouse.move(spot.x - 60, spot.y + 60)
  await page.mouse.down()
  await page.mouse.move(spot.x - 20, spot.y + 90, { steps: 4 })
  await page.mouse.up()
  await expect(panel.getByTestId('breadcrumb-removal-spots')).toContainText('1 clicked so far')
  await panel.getByTestId('breadcrumb-removal-preview').click()
  await expect(panel.getByTestId('breadcrumb-removal-summary')).toContainText('1 breadcrumb from 1 person')
  await panel.getByTestId('breadcrumb-removal-reason').fill('Spurious fix')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect.poll(() => drawnAt(page, TRAIL[2]!, '^tracking-breadcrumbs-dots$')).toBe(false)
  await expect.poll(() => drawnAt(page, TRAIL[3]!, '^tracking-breadcrumbs-dots$')).toBe(true)
})

test('removes only what is inside a shape clicked on the map', async ({ page }) => {
  const panel = page.getByTestId('breadcrumb-removals')
  await panel.getByTestId('breadcrumb-removals-toggle').click()
  await panel.getByLabel('Inside a shape I draw').check()
  const corners = await page.evaluate(places => {
    const map = window.__SARTRACKER_MAP__!
    const box = map.getCanvas().getBoundingClientRect()
    return places.map(at => { const { x, y } = map.project(at as [number, number]); return { x: box.left + x, y: box.top + y } })
  }, [[-9.7295, 52.0116], [-9.7272, 52.0116], [-9.7272, 52.0128], [-9.7295, 52.0128]])
  for (const [index, { x, y }] of corners.entries()) {
    await page.mouse.click(x, y)
    await expect(panel.getByTestId('breadcrumb-removal-spots')).toContainText(`${index + 1} ${index === 0 ? 'corner' : 'corners'} so far`)
  }
  await panel.getByTestId('breadcrumb-removal-preview').click()
  await expect(panel.getByTestId('breadcrumb-removal-summary')).toContainText('1 breadcrumb from 1 person')
  await panel.getByTestId('breadcrumb-removal-reason').fill('Stray fix')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('1 breadcrumb removed from the map')
  // The leg to the removed fix goes. The recorded walk back, close by, stays.
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(false)
  await expect.poll(() => drawnAt(page, [-9.732, 52.01285], LIVE_LINE)).toBe(true)
})

test('the fallback map shows the same preview and removal, and offers only the choices it can take', async ({ page }, testInfo) => {
  await page.evaluate(() => window.history.replaceState(null, '', '/?missionHarness=1&mapRenderer=leaflet'))
  await page.reload()
  await expect(page.getByTestId('leaflet-map-container')).toBeVisible()
  const resume = page.getByTestId('start-screen-resume-btn')
  if (await resume.waitFor({ timeout: 5_000 }).then(() => true, () => false)) await resume.click()
  await openWorkspacePanel(page, 'tracking')
  /** Whether the fallback map has painted this colour at a place. */
  const paintedAt = (at: readonly number[], rgb: readonly number[]) => page.evaluate(({ at, rgb }) => {
    const map = (window as unknown as { __SARTRACKER_LEAFLET_MAP__: import('leaflet').Map }).__SARTRACKER_LEAFLET_MAP__
    map.setView([52.0125, -9.735], 14, { animate: false })
    const box = map.getContainer().getBoundingClientRect()
    const spot = map.latLngToContainerPoint([at[1]!, at[0]!])
    return [...map.getContainer().querySelectorAll('canvas')].some(canvas => {
      const own = canvas.getBoundingClientRect()
      const [x, y] = [Math.round(box.left + spot.x - own.left), Math.round(box.top + spot.y - own.top)]
      if (!canvas.classList.contains('leaflet-tile') || x < 0 || y < 0 || x >= own.width || y >= own.height) return false
      const pixel = canvas.getContext('2d')!.getImageData(x * canvas.width / own.width, y * canvas.height / own.height, 1, 1).data
      return pixel[3]! > 0 && rgb.every((value, index) => Math.abs(pixel[index]! - value) < 12)
    })
  }, { at, rgb })
  const panel = await chooseOutsideArea(page)
  await expect(panel.getByLabel('Ones I click on the map (needs the main map)')).toBeDisabled()
  await expect(panel.getByTestId('breadcrumb-removal-summary')).toContainText('2 breadcrumbs from 1 person')
  await expect.poll(() => paintedAt(TRAIL[2]!, [244, 63, 94])).toBe(true)
  // Leaflet fades new tiles in, so wait for what the operator ends up seeing.
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.leaflet-sarHistoryDots-pane .leaflet-tile')]
    .every(tile => getComputedStyle(tile).opacity === '1'))).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('fallback-1180x760.png') })
  expect(await paintedAt(TRAIL[1]!, [244, 63, 94])).toBe(false)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed from the map')
  await expect.poll(() => paintedAt(TRAIL[2]!, [244, 63, 94])).toBe(false)
  await panel.getByLabel('Show removed breadcrumbs in grey').check()
  await expect.poll(() => paintedAt(TRAIL[2]!, [168, 162, 158])).toBe(true)
})

/** In Review: previews freely, gives up once, then removes and puts back with two admins each time. */
async function removeAndPutBack(page: Page, screenshot: string) {
  const approvals = () => page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.readState().missionEvents
    .filter(({ event_type }) => event_type === 'closed_edit_approved').length)
  const before = await approvals()
  const panel = await chooseOutsideArea(page)
  await expect(panel.getByTestId('breadcrumb-removal-summary')).toContainText('2 breadcrumbs from 1 person would be removed. They are red below.')
  await expect(page.getByTestId('admin-approval')).toHaveCount(0)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(page.getByTestId('admin-approval-change')).toContainText('Driving to the site')
  await expect(page.getByTestId('admin-approval-cancel')).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: screenshot })
  await page.getByTestId('admin-approval-cancel').dblclick()
  await expect(panel.getByTestId('breadcrumb-removals-problem')).toContainText('The breadcrumbs were not removed. Not changed. Two admins did not approve it.')
  await expect(panel.getByTestId('breadcrumb-removal-reason')).toHaveValue('Driving to the site')
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('No breadcrumbs have been removed')
  expect(await approvals()).toBe(before)

  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await approveAsBoth(page)
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed from the map')
  await panel.getByRole('button', { name: 'Put back on the map' }).click()
  await approveAsBoth(page, 'Removed by mistake.')
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('No breadcrumbs have been removed')
  expect(await approvals()).toBe(before + 2)
}

test('a finished mission needs two admins for each change, and none can be made while it is locked [DON-220]', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const passphrase = 'Synthetic!Archive123'
  const mission = await page.evaluate(() => {
    const state = window.__SARTRACKER_BROWSER_HARNESS__!.readState()
    return state.missions.find(({ id }) => id === state.currentMissionId)!
  })
  await setUpTwoAdmins(page)
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
  await openMissionReview(page)
  await expect(page.getByTestId('mission-review-workspace')).toContainText(mission.name)
  await expect(page.getByTestId('breadcrumb-removals-closed')).toContainText('Two admins must approve')
  const positions = () => page.evaluate(() => JSON.stringify(window.__SARTRACKER_BROWSER_HARNESS__!.readState().positions))
  const recorded = await positions()
  await removeAndPutBack(page, testInfo.outputPath('finished-approval-1180x760.png'))
  expect(await positions()).toBe(recorded)
  await page.evaluate(async () => {
    const { useMissionReviewWorkspaceStore } = await import('/src/features/mission-review/mission-review-workspace-store.ts')
    useMissionReviewWorkspaceStore.getState().closeWorkspace()
  })
  await openMissionPanel(page)
  await page.getByTestId('mission-finalize-btn').click()
  await page.getByTestId('archive-passphrase').fill(passphrase)
  await page.getByTestId('archive-passphrase-confirmation').fill(passphrase)
  await page.getByTestId('archive-issue-recovery-code').click()
  await page.getByTestId('archive-recovery-code-confirmation').fill((await page.getByTestId('archive-recovery-code').innerText()).trim())
  await page.getByTestId('archive-finalize').click()
  await expect(page.getByTestId('mission-archive-custody-dialog')).toBeHidden()
  await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')
  await openMissionReview(page)
  await expect(page.getByTestId('breadcrumb-removals')).toHaveCount(0)
  await page.getByTestId(`archive-cleanup-open-${mission.id}`).click()
  await page.getByTestId('archive-cleanup-secret').fill(passphrase)
  await page.getByTestId('archive-cleanup-confirmation').fill(mission.name)
  await page.getByTestId('archive-cleanup-start').click()
  await expect(page.getByTestId('mission-archive-cleanup-dialog')).toContainText('Live-store archival completed.')
  await page.getByTestId('archive-cleanup-close').click()
  await page.locator('[data-testid^="archive-review-select-"]').first().click()
  await page.getByTestId('archive-review-secret').fill(passphrase)
  await page.getByTestId('archive-review-open').click()
  await expect(page.getByTestId('breadcrumb-removals')).toHaveCount(0)
  await page.getByTestId('archive-review-correction-reason').fill('Remove the drive to the site.')
  await page.getByTestId('archive-review-restore-correction').click()
  await approveAsBoth(page)

  await removeAndPutBack(page, testInfo.outputPath('restored-approval-1180x760.png'))
  expect(await positions()).toBe(recorded)
})

test('keeps the choice and says so when the removal cannot be saved', async ({ page }) => {
  await page.evaluate(async () => {
    const { useBreadcrumbRemovalStore } = await import('/src/features/breadcrumb-removals/breadcrumb-removal-runtime.ts')
    const boundary = useBreadcrumbRemovalStore.getState().boundary as unknown as { confirmBreadcrumbRemoval: unknown }
    const real = boundary.confirmBreadcrumbRemoval
    boundary.confirmBreadcrumbRemoval = async () => {
      boundary.confirmBreadcrumbRemoval = real
      throw new Error('The disk is full.')
    }
  })
  const panel = await chooseOutsideArea(page)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-problem')).toContainText('The breadcrumbs were not removed. The disk is full.')
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('No breadcrumbs have been removed')
  await expect(panel.getByTestId('breadcrumb-removal-reason')).toHaveValue('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-problem')).toHaveCount(0)
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed')
})

test('hides the live line, never the current position, while the removed list cannot be read', async ({ page }, testInfo) => {
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
  await page.evaluate(async () => {
    const { useBreadcrumbRemovalStore } = await import('/src/features/breadcrumb-removals/breadcrumb-removal-runtime.ts')
    const { boundary, controller } = useBreadcrumbRemovalStore.getState()
    const store = boundary as unknown as { readBreadcrumbRemovals: unknown }
    const real = store.readBreadcrumbRemovals
    store.readBreadcrumbRemovals = async () => {
      store.readBreadcrumbRemovals = real
      throw new Error('The record is busy.')
    }
    await controller!.retry()
  })
  const panel = page.getByTestId('breadcrumb-removals')
  await expect(panel.getByTestId('breadcrumb-removals-read-error')).toContainText('live trail lines are hidden')
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(false)
  await expect.poll(() => drawnAt(page, TRAIL[5]!, '^tracking-devices-circle$')).toBe(true)
  await expect(page.getByText('Live trails unavailable').first()).toBeVisible()
  await panel.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('lines-hidden-1180x760.png') })
  await panel.getByRole('button', { name: 'Retry' }).click()
  await expect(panel.getByTestId('breadcrumb-removals-read-error')).toHaveCount(0)
  await expect.poll(() => drawnAt(page, MIDDLE_OF_DRIVE, LIVE_LINE)).toBe(true)
})

test('needs a new preview when a chosen area is taken off the map, and lets it be unticked', async ({ page }, testInfo) => {
  const panel = await chooseOutsideArea(page)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await page.evaluate(async () => {
    const { useDrawingStore } = await import('/src/features/drawings/drawing-store.ts')
    const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
    const { controller, drawings } = useDrawingStore.getState()
    const area = drawings.find(drawing => drawing.name === 'Synthetic area')!
    await getBrowserHarnessStore().deleteDrawing(area.id)
    await controller!.refreshMission(area.mission_id)
  })
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-problem')).toContainText('search area was changed or taken off the map')
  await panel.getByTestId('breadcrumb-removal-preview').click()
  await expect(panel.getByTestId('breadcrumb-removals-problem')).toContainText('Untick it')
  const gone = panel.getByRole('checkbox', { name: /no longer on the map/u })
  await gone.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('area-gone-1180x760.png') })
  await gone.click()
  await expect(panel.getByRole('checkbox', { name: /no longer on the map/u })).toHaveCount(0)
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('No breadcrumbs have been removed')
})

test('Replay shows what had been removed by the chosen time, with a clear count and a choice', async ({ page }, testInfo) => {
  const panel = await chooseOutsideArea(page)
  await panel.getByTestId('breadcrumb-removal-reason').fill('Driving to the site')
  await panel.getByTestId('breadcrumb-removal-confirm').click()
  await expect(panel.getByTestId('breadcrumb-removals-count')).toContainText('2 breadcrumbs removed')
  await page.evaluate(async () => {
    const { useMissionReviewWorkspaceStore } = await import('/src/features/mission-review/mission-review-workspace-store.ts')
    useMissionReviewWorkspaceStore.getState().openWorkspace()
  })
  await page.getByRole('button', { name: 'Replay', exact: true }).click()
  await page.getByTestId('mission-replay-seek').click()
  const removed = page.getByTestId('replay-removed-breadcrumbs')
  await expect(removed).toContainText('2 breadcrumbs had been removed from the map by this time. Hidden here.')
  await removed.getByLabel('Show breadcrumbs already removed').check()
  await expect(removed).toContainText('Shown in grey.')
  await removed.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('replay-1180x760.png') })
})
