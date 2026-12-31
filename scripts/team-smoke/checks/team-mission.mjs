/**
 * Team mission scenario (1.2a): one mission run the way the team runs it, on a
 * profile that already holds a finished mission, against a provider shaped
 * like a real deployment (about thirty devices in Traccar groups, stationary
 * heartbeats, a stale device, 60 h of history).
 *
 * Every team-reported bug so far needed realistic or carried-over state, while
 * the other rows exercise one subsystem each in a fresh profile at defaults.
 * This row combines them: a 48 h Start Offset; a group and a device ticked
 * before Start; a second group, a late device (Now) and a history-only device
 * (Mission start) added after Start; outings; a casualty marker and a
 * two-stage delete; a search area; timed and untimed GPX; a provider outage;
 * a phone that uploads its buffered hours late (DON-305); a quit and next-day
 * relaunch; replay into the backfilled window; and finish,
 * archive and reopen with the recovery code. Stored fixes are compared with
 * what the provider holds for each device from its own start.
 */

import { realpathSync } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { delay, launchApp } from '../lib/app.mjs'
import {
  ARCHIVE_PASSPHRASE, archiveMission, bodyText, closeWorkspace, connectProvider, finishMission, returnReplayToLive,
  missionPhase, openMissionSection, outageWarning, placeMarker, resumeIfPrompted, setSavedTick, startMission, trackingStatus,
} from '../lib/operator.mjs'
import { openMissionReview, openParticipantPickers, openWorkspacePanel } from '../../workspace-panels.mjs'
import { assessDiagnosticsReport, exportDiagnosticsReport, parseDiagnosticsReport } from '../lib/diagnostics-report.mjs'
import { historyLoaded, historySettled, historyStillLoading, noEarlierHistoryAsked } from '../lib/history-status.mjs'
import { clearMapForReading, compareMapToolsPlace, readMapToolsPlace } from '../lib/map-tools-place.mjs'
import { expectProduct, keepFindings, NotTested } from '../lib/results.mjs'
import { missionFixes, withStore } from '../lib/store.mjs'
import { TEAM_DEVICES, TEAM_GROUPS, startTeamTraccar } from '../lib/team-traccar.mjs'

const HOUR = 3_600_000
const LOOKBACK_HOURS = 48
const BACKFILL_BUDGET_MS = 15 * 60_000
// DON-305: late uploads inside the recent window must be stored within one
// 5-minute anti-entropy tick, plus polling and persistence margin.
const LATE_UPLOAD_BUDGET_MS = 7 * 60_000
const MISSION = 'Team Mission Smoke'

const group = (name) => TEAM_GROUPS.find((entry) => entry.name === name)
const device = (name) => TEAM_DEVICES.find((entry) => entry.name === name)
const members = (groupName) => TEAM_DEVICES.filter((entry) => entry.groupId === group(groupName).id)

/**
 * Verifies stored fixes against the provider for every selected device from
 * its own history start, and that unselected devices are absent.
 *
 * @param {{fixFor: (id: number) => any, fixesBetween: (deviceId: number, from: number, to: number) => any[]}} mock
 * @param {{sourcePositionId: number, lat: number, lon: number, time: number}[]} fixes
 * @param {{starts: Record<number, number>, excluded: number[], until: number, tailToleranceMs?: number}} options
 * @returns {Record<number, {stored: number, expected: number}>}
 */
export function verifyTeamFixes(mock, fixes, { starts, excluded, until, tailToleranceMs = 90_000 }) {
  const deviceOf = (fix) => Math.floor(fix.sourcePositionId / 1_000_000)
  const differing = fixes.filter((fix) => {
    const served = mock.fixFor(fix.sourcePositionId)
    return served === null || served.latitude !== fix.lat || served.longitude !== fix.lon || Date.parse(served.fixTime) !== fix.time
  })
  expectProduct(differing.length === 0,
    `${differing.length}/${fixes.length} stored fixes differ from the provider (e.g. ${differing.slice(0, 3).map((fix) => fix.sourcePositionId).join(', ')}).`)
  const leaked = fixes.filter((fix) => excluded.includes(deviceOf(fix)))
  expectProduct(leaked.length === 0, `${leaked.length} fixes stored for devices that were never selected.`)
  const early = fixes.filter((fix) => starts[deviceOf(fix)] !== undefined && fix.time < starts[deviceOf(fix)])
  expectProduct(early.length === 0, `${early.length} stored fixes predate their device's history start.`)
  const perDevice = {}
  const gaps = []
  for (const [id, from] of Object.entries(starts)) {
    const stored = new Set(fixes.filter((fix) => deviceOf(fix) === Number(id)).map((fix) => fix.sourcePositionId))
    const expected = mock.fixesBetween(Number(id), from, until - tailToleranceMs)
    const missing = expected.filter((fix) => !stored.has(fix.id))
    if (missing.length > 0) gaps.push(`device ${id}: ${missing.length}/${expected.length} missing (first ${missing[0].fixTime})`)
    perDevice[id] = { stored: stored.size, expected: expected.length }
  }
  expectProduct(gaps.length === 0, `Provider fixes missing: ${gaps.slice(0, 5).join('; ')}.`)
  return perDevice
}

/** Writes a timed track and an untimed route (static evidence) into the app-owned inbox. */
async function writeGpxFiles(inbox) {
  await mkdir(inbox, { recursive: true })
  const start = Date.now() - 3 * HOUR
  const timed = Array.from({ length: 40 }, (_, index) =>
    `<trkpt lat="${(51.97 + index * 0.0002).toFixed(6)}" lon="${(-9.71 + index * 0.0002).toFixed(6)}">`
      + `<time>${new Date(start + index * 60_000).toISOString()}</time></trkpt>`)
  const untimed = Array.from({ length: 25 }, (_, index) =>
    `<trkpt lat="${(51.98 - index * 0.0002).toFixed(6)}" lon="${(-9.73 + index * 0.0003).toFixed(6)}"></trkpt>`)
  const timedFile = path.join(inbox, 'visiting-team-track.gpx')
  const untimedFile = path.join(inbox, 'planned-route-no-times.gpx')
  await writeFile(timedFile, `<?xml version="1.0"?><gpx version="1.1" creator="team-smoke"><trk><name>Visiting team track</name><trkseg>${timed.join('')}</trkseg></trk></gpx>`)
  await writeFile(untimedFile, `<?xml version="1.0"?><gpx version="1.1" creator="team-smoke"><trk><name>Planned route</name><trkseg>${untimed.join('')}</trkseg></trk></gpx>`)
  return [timedFile, untimedFile]
}

/** Reads the visible tracking health text (see operator.mjs). */
export { trackingStatus }

/** Adds a participant during the mission with an explicit history choice. */
export async function addAfterStart(page, kind, label, historyFrom) {
  const t = (id) => page.getByTestId(id)
  await openMissionSection(page, 'participants')
  await t('participant-add-kind').selectOption(kind)
  await delay(300)
  await t('participant-add-ref').selectOption({ label })
  await t(`participant-history-start-${historyFrom}`).check()
  await t('participant-add-btn').click()
  await delay(1500)
}

/** Waits until every participant row reports its history complete. */
export async function waitForBackfill(page, budgetMs) {
  const started = Date.now()
  let statuses = []
  while (Date.now() - started < budgetMs) {
    await openMissionSection(page, 'participants')
    statuses = await page.getByTestId('participant-backfill-status').allInnerTexts()
    if (statuses.length > 0 && statuses.every(historySettled)) {
      return { seconds: Math.round((Date.now() - started) / 1000), statuses }
    }
    await delay(10_000)
  }
  return { seconds: null, statuses }
}

/**
 * Clicks the map canvas at a position relative to the canvas with Playwright's
 * normal waiting. If the click still fails because something on top (the map
 * warnings list, a panel) covers the point, the check is NOT TESTED and names
 * the cover: the warnings list grows with the number of people needing
 * attention, so fixed points can land under it.
 * @param {import('playwright').Page} page
 * @param {{ x: number, y: number }} position
 * @param {{ button?: 'left' | 'right' }} [options]
 */
export async function clickMap(page, position, options = {}) {
  const canvas = page.locator('.maplibregl-canvas').first()
  try {
    await canvas.click({ position, timeout: 15_000, ...options })
  } catch (error) {
    const cover = await canvas.evaluate((element, point) => {
      const box = element.getBoundingClientRect()
      const hit = document.elementFromPoint(box.left + point.x, box.top + point.y)
      if (hit === null || hit === element) return null
      const owner = hit.closest('[data-testid]')
      return owner?.getAttribute('data-testid') ?? hit.tagName.toLowerCase()
    }, position).catch(() => null)
    if (cover !== null) {
      throw new NotTested(`map point (${position.x}, ${position.y}) is covered by "${cover}"; move the smoke's click point`)
    }
    throw error
  }
}

/**
 * Finds two clear map points about 140 px apart, scanning the canvas, so a
 * tool panel or the warnings list never takes a measure click.
 * @param {import('playwright').Page} page
 * @returns {Promise<[{ x: number, y: number }, { x: number, y: number }]>}
 */
async function findClearMapPair(page) {
  const pair = await page.locator('.maplibregl-canvas').first().evaluate((element) => {
    const box = element.getBoundingClientRect()
    const clear = (x, y) => document.elementFromPoint(box.left + x, box.top + y) === element
    for (let y = Math.round(box.height * 0.3); y < box.height * 0.85; y += 40) {
      for (let x = Math.round(box.width * 0.15); x < box.width * 0.75; x += 40) {
        if (clear(x, y) && clear(x + 140, y + 60)) return [{ x, y }, { x: x + 140, y: y + 60 }]
      }
    }
    return null
  })
  if (pair === null) throw new NotTested('no clear pair of map points for Measure; panels cover the map')
  return pair
}

/** Draws a three-point search area and saves it with a name. */
async function drawSearchArea(page, name) {
  await page.getByTestId('drawing-toolbar-expand').click().catch(() => {})
  await page.getByTestId('drawing-tool-search_area').click()
  // Fold Map Tools so the open list (beside Maps since DON-381) cannot take a
  // drawing click; the tool stays armed and its hint stays under the toggle.
  await page.getByTestId('drawing-toolbar-collapse').click()
  await page.getByTestId('drawing-toolbar-expand').waitFor({ timeout: 5_000 })
  for (const position of [{ x: 440, y: 220 }, { x: 620, y: 220 }, { x: 540, y: 360 }]) {
    await clickMap(page, position)
    await delay(300)
  }
  await clickMap(page, { x: 540, y: 360 }, { button: 'right' })
  await page.getByTestId('drawing-dialog').waitFor({ timeout: 10_000 })
  await page.getByTestId('drawing-name-input').fill(name)
  await page.getByTestId('drawing-save-btn').click()
  await delay(1500)
  await page.getByTestId('drawing-toolbar-collapse').click().catch(() => {})
  await delay(500)
}

/** Places a casualty marker, first confirming save is blocked until required fields are set. */
export async function placeCasualty(page, { name, x, y }) {
  const t = (id) => page.getByTestId(id)
  await clickMap(page, { x, y }, { button: 'right' })
  await t('marker-dialog').waitFor({ timeout: 10_000 })
  await t('marker-dialog').getByText('Casualty', { exact: true }).click()
  await t('marker-name-input').fill(name)
  const blocked = await t('marker-save-btn').isDisabled()
  await t('marker-condition-input').selectOption('Medical Emergency')
  await t('marker-evacuation-priority-input').selectOption('Urgent')
  await t('marker-save-btn').click()
  await delay(2000)
  return blocked
}

/** Opens the marker at a point and deletes it through the two-stage confirmation. */
async function deleteMarkerAt(page, { x, y }) {
  const t = (id) => page.getByTestId(id)
  await clickMap(page, { x, y })
  await t('marker-dialog').waitFor({ timeout: 10_000 })
  await t('marker-delete-btn').click()
  const confirmationShown = await t('marker-delete-confirmation').isVisible()
  await t('marker-delete-keep-btn').click()
  const keptOpen = await t('marker-dialog').isVisible()
  await t('marker-delete-btn').click()
  await t('marker-delete-confirm-btn').click()
  await delay(1500)
  return { confirmationShown, keptOpen }
}

/** Starts, then ends, an outing with a label. */
async function startOuting(page, label) {
  await openMissionSection(page, 'outings')
  await page.getByTestId('outing-label-input').fill(label)
  await page.getByTestId('outing-start-btn').click()
  await delay(1500)
}

/** Follow Layers guidance and hide the only outing in a fresh mission [DON-413]. */
export async function hideFirstOuting(page) {
  await openWorkspacePanel(page, 'layers')
  const guidance = page.getByTestId('layer-tracking-guidance')
  await page.getByTestId('layer-row-group-coverage').waitFor()
  const copy = await guidance.innerText()
  expectProduct(/People.*Location.*Trail/u.test(copy) && copy.includes('All devices → Breadcrumb Display')
    && copy.includes('Earlier tracks → Outings') && copy.includes('purple history line'),
    'Layers must explain where to change a person’s marker, trail, display mode and history [DON-413].')
  for (const id of ['group-coverage', 'layer-coverage-periods']) {
    const arrow = page.getByTestId(`layer-expand-${id}`)
    if ((await arrow.innerText()).trim() === '▸') await arrow.click()
  }
  const outing = page.locator('[data-testid^="layer-visibility-feature-coverage-period-outing-"]')
  expectProduct(await outing.isChecked(), 'The first outing was already hidden [DON-413].')
  const hidden = await setSavedTick(outing, false)
  expectProduct(hidden.ok, `Could not hide the first outing [DON-413]: ${hidden.reason}`)
  return outing
}

/** Formats a time for a datetime-local input in the machine's zone. */
function localInput(time) {
  const when = new Date(time)
  const pad = (n) => String(n).padStart(2, '0')
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}T${pad(when.getHours())}:${pad(when.getMinutes())}`
}

/** Record an unsuccessful restore without cutting short independent mission checks.
 * Returns missing tool evidence separately so it can be reported after the scenario.
 */
export async function checkRetiredTrack({ source, revision, restore, close, findings, notes }) {
  const missing = []
  let directory
  let moved
  try {
    directory = await mkdtemp(path.join(path.dirname(source), '.restore-'))
    const backup = path.join(directory, 'original')
    await rename(source, backup)
    moved = backup
    try {
      const restored = await restore()
      if (restored?.retired_at !== null || restored.revision_sequence !== revision || restored.events !== 1) {
        findings.push('Restore failed to bring back the same saved GPX revision with one audit event [DON-323]')
      } else {
        notes.push('Tools restored the retired GPX track without its file, with one audit event and no new revision [DON-323]')
      }
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.message?.includes('panel did not open from the top bar')) {
        findings.push(`Retired track controls did not complete Restore [DON-323]: ${error.message.split('\n')[0]}`)
      } else {
        missing.push(error.message)
      }
    } finally {
      try { await close() } catch (error) { missing.push(error.message) }
    }
  } catch (error) {
    missing.push(error.message)
  } finally {
    try {
      if (moved) {
        // Unlike rename, link refuses to replace a file created while the panel was open.
        await link(moved, source)
        await unlink(moved)
      }
      if (directory) await rmdir(directory)
    } catch (error) {
      missing.push(`Check the GPX fixture in ${directory}: ${error.message}`)
    }
  }
  return missing.length === 0 ? null : `Retired GPX check [DON-323]: ${missing.join('; ')}`
}

export default [
  {
    check: 'Team mission scenario',
    id: 'team-mission',
    timeoutMs: 45 * 60_000,
    manualSteps: [
      'Inspect the scenario screenshots: tracks for both groups on the map, stationary and stale indicators, casualty marker and search area visible.',
      'Wave-1 hand steps [DON-372 to DON-377], after the automated run, on the same installed artifact with a disposable profile and the approved Live Traccar device. Start a mission with that device in its own row, a 48 h Start Offset and People → All devices → Breadcrumb Display set to Solid line, then do steps 1 to 3 in order.',
      '1. Positions [DON-372, DON-377, DON-386], while the person is still taking part: before the pointer enters the map, the bottom bar says Map centre; with the pointer on the map it says Cursor position; neither names a person. Click their name in People. Check the grid, age and separate last contact against the test data. Go to them, then click their current dot and compare the same details. The bar still names nobody. Close the card. Their People → All devices card shows Position with the Irish Grid reference first.',
      '2. Finish and Try again [DON-376]: disconnect the laptop network so earlier history is still pending, then press Mission → Finish → Confirm Finish. It must be refused with "still fetching earlier tracks" and a Try again button. Reconnect the network and press Try again. PASS: the dialog says Fetching earlier tracks again and the mission stays active. NOT TESTED: history finished loading before the refusal or the retry could be seen. FAIL: with the network back and history still pending, Try again does not start fetching. Close the dialog with Cancel.',
      '3. Remove [DON-373, DON-374]: confirm the person has a visible marker and a saved trail. In Mission → Change who\'s taking part, press Remove on their row, then Keep: nobody is removed. Disconnect the network, press Remove and confirm: they leave the map and People at once. Reconnect and check their saved track is still in Review.',
      'Measure, remove one [DON-407], on any running mission, in this order. (a) Right-click empty ground to save a marker, and draw a search area with Map Tools → Search Area. (b) Map Tools → Measure: make two measurements; each list row and its map label carry the same number (#1, #2), and Layers → Measurements lists the same #1 and #2. (c) Press Measure and click one point only, so a measurement is in progress. (d) Press Remove on #1: it asks "Remove measurement #1 (…)?"; press Escape: the question closes and the measurement in progress keeps its first point. (e) Double-click Remove on #1: at most #1 goes (if the question is still showing, press its red Remove); #2 keeps its row, line and label. (f) Press Escape to stop measuring, then Clear Measurements and Clear All: no measurements are left. PASS: all of that, and the marker and search area are still on the map throughout. FAIL: #2, the marker, the search area or the measurement in progress disappears at any step.',
      'Zoom [DON-405]. In a running test mission with a visible device reporting a position, try both a compact (1180×640) and a wide window. Open People → All devices, select the person and press Zoom To Device. Check the list narrows on the right, the person stays visible on the map, and People remains accessible. Try Zoom from the row, then Full width and close. Record any size you cannot check as NOT TESTED.',
    ],
    async run(ctx) {
      const findings = []
      try {
        return await this.scenario(ctx, findings)
      } catch (error) {
        throw keepFindings(findings, error)
      }
    },
    /**
     * The scenario itself; product failures go into findings as they are seen.
     * @param {object} ctx
     * @param {string[]} findings
     */
    async scenario(ctx, findings) {
      const notes = []
      let missingRestoreEvidence = null
      const mock = await startTeamTraccar()
      ctx.cleanups.push(() => mock.close())
      // A walker's phone lost signal 5 h to 1 h ago and has not uploaded that
      // stretch yet, so the backfill cannot see it (DON-305).
      const lateWalker = members('KMRT Hasty').filter((entry) => entry.kind === 'walk')[1]
      const heldIds = mock.holdBack(lateWalker.id, mock.t0 - 5 * HOUR, mock.t0 - HOUR)
      const profile = path.join(ctx.runDir, 'profile')
      const [timedGpx, untimedGpx] = await writeGpxFiles(path.join(profile, 'gpx-inbox'))

      // A lived-in profile: yesterday's training mission, finished.
      const sessionStartedAt = Date.now()
      let app = await launchApp(ctx, { profile, label: 'team-1-previous-mission' })
      await connectProvider(app.page, mock.url)
      await startMission(app.page, 'Yesterday Training', [])
      // DON-381: where Map Tools sits before any warning is named on the map (nobody is tracked yet),
      // on the full map, as the day-two readings are.
      await clearMapForReading(app.page)
      const toolsBeforeWarnings = await readMapToolsPlace(app.page)
      // DON-387: exercise both gestures on the same clear point before any tracking or drawings.
      const trainingPoint = { x: 500, y: 300 }
      await clickMap(app.page, trainingPoint)
      const markerDialog = app.page.getByTestId('marker-dialog')
      await delay(700)
      if (await markerDialog.isVisible()) {
        findings.push('An ordinary map click opened New Marker (DON-387)')
        await app.page.getByTestId('marker-close-btn').click()
        await markerDialog.waitFor({ state: 'hidden' })
      }
      await placeMarker(app.page, { name: 'Training IPP', ...trainingPoint })
      await finishMission(app.page)
      await delay(2000)

      // Start 48 h back with a group and one device ticked before Start.
      const t = (id) => app.page.getByTestId(id)
      await openWorkspacePanel(app.page, 'mission')
      await t('mission-name-input').fill(MISSION)
      await t('mission-offset-input').fill(String(LOOKBACK_HOURS))
      // Both pickers sit in folds that start closed; open them and wait for the entries.
      const devicePicker = await openParticipantPickers(app.page, { require: 'device' })
      const groupPicker = await openParticipantPickers(app.page, { require: 'group' })
      await groupPicker.getByText('KMRT Hasty', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
      await groupPicker.getByText('KMRT Hasty', { exact: true }).click()
      await devicePicker.getByText('Dog Handler', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
      await devicePicker.getByText('Dog Handler', { exact: true }).click()
      const missionStartPressedAt = Date.now()
      await t('mission-start-btn').click()
      await openMissionSection(app.page, 'participants', { timeoutMs: 20_000 })
      await t('participant-management').waitFor({ timeout: 20_000 })
      await delay(1500)
      const missionStart = Date.parse(await app.page.evaluate(async () =>
        (await window.sartrackerElectron.missionStore.getActiveMission())?.start_time))
      expectProduct(Number.isFinite(missionStart) && Math.abs(mock.t0 - LOOKBACK_HOURS * HOUR - missionStart) < 10 * 60_000,
        `Mission start ${new Date(missionStart).toISOString()} is not about ${LOOKBACK_HOURS} h before now.`)

      // After Start: a second group and a history-only device from mission start; a late joiner from now.
      await addAfterStart(app.page, 'group', 'KMRT Search', 'mission')
      await addAfterStart(app.page, 'device', 'Drone Operator', 'mission')
      const lateFrom = Date.now()
      await addAfterStart(app.page, 'device', 'Late Joiner', 'now')

      const backfill = await waitForBackfill(app.page, BACKFILL_BUDGET_MS)
      await app.shot('backfill')
      expectProduct(backfill.seconds !== null,
        `Participant history did not complete within ${BACKFILL_BUDGET_MS / 60_000} min: ${JSON.stringify(backfill.statuses).slice(0, 300)}.`)
      notes.push(`backfill of ${backfill.statuses.length} participant rows complete in ${backfill.seconds} s`)
      const lateStatus = backfill.statuses.find(noEarlierHistoryAsked)
      if (lateStatus === undefined) findings.push('the late "Now" participant did not say no earlier positions were asked for')

      // The phone regains signal and uploads the buffered stretch in one burst.
      // Checked before the quit below, while the rest of the scenario runs.
      const heldStored = () => {
        const stored = new Set(missionFixes(profile, MISSION).map((fix) => fix.sourcePositionId))
        return heldIds.filter((id) => stored.has(id)).length
      }
      expectProduct(heldStored() === 0, `${heldStored()} held-back fixes were stored before the phone uploaded them; the late-upload phase proves nothing.`)
      const lateUploadedAt = mock.releaseHeld()
      // Observe recovery on its own clock while the scenario continues, so the
      // deadline is measured from when the burst is complete, not when checked.
      let lateCompleteAt = null
      const lateWatch = setInterval(() => {
        try {
          if (lateCompleteAt === null && heldStored() === heldIds.length) lateCompleteAt = Date.now()
        } catch { /* store busy; the next sample retries */ }
      }, 5_000)
      ctx.cleanups.push(async () => clearInterval(lateWatch))

      // Safety indicators with realistic state.
      await delay(20_000)
      const status = await trackingStatus(app.page)
      await app.shot('indicators')
      if (!/not moving/i.test(status)) findings.push(`no "not moving" warning for devices still for hours: "${status.slice(0, 160)}"`)
      if (!/stale/i.test(status)) findings.push(`no stale warning for a device silent 70 min: "${status.slice(0, 160)}"`)
      // DON-307: the Mission panel must close while yesterday's finished
      // mission awaits Archive & Lock, leaving the mission in the top bar.
      // Automation errors propagate (NOT TESTED); only a panel that stays open is a product finding.
      await openWorkspacePanel(app.page, 'mission')
      await t('ws-mission-close').click()
      const panelClosed = await t('ws-mission-host').waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, (error) => {
        if (error?.name === 'TimeoutError') return false
        throw error
      })
      const topBarShown = await t('current-mission-name').isVisible()
      if (!panelClosed || !topBarShown) findings.push('The Mission panel would not close while an earlier finished mission awaited Archive & Lock (DON-307)')
      await openWorkspacePanel(app.page, 'people')
      await t('open-devices-workspace').click()
      await delay(1500)
      const deviceList = await t('device-list-scroll').innerText()
      await app.shot('devices')
      // DON-295: nothing in Devices may narrow the mission. Hide one participant
      // across several polls as an operator would: it and the others must keep
      // recording while hidden, and the exact comparison at the end must hold.
      const narrowing = await app.page.locator('[data-testid^="device-active-toggle-"], [data-testid="device-filter-active"]').count()
      if (narrowing > 0) findings.push(`Devices still offers ${narrowing} control(s) that narrow the mission participants (DON-295)`)
      const dog = String(device('Dog Handler').id)
      const walker = String(members('KMRT Hasty').find((entry) => entry.kind === 'walk').id)
      const storedCounts = () => withStore(profile, (db) => Object.fromEntries(db.prepare(
        'SELECT p.device_id AS id, count(*) AS n FROM positions p JOIN missions m ON m.id = p.mission_id WHERE m.name = ? GROUP BY p.device_id',
      ).all(MISSION).map((row) => [String(row.id), Number(row.n)])))
      await t(`device-visibility-${dog}`).click()
      const hiddenFrom = storedCounts()
      await delay(70_000) // several live polls (walkers report every 20 s)
      const hiddenTo = storedCounts()
      await t(`device-visibility-${dog}`).click()
      await delay(500)
      for (const [label, id] of [['hidden Dog Handler', dog], ['KMRT Hasty walker', walker]]) {
        if (!((hiddenTo[id] ?? 0) > (hiddenFrom[id] ?? 0))) {
          findings.push(`${label} stored no new fixes while a device was hidden in Devices (${hiddenFrom[id] ?? 0} → ${hiddenTo[id] ?? 0}; DON-295)`)
        }
      }
      await closeWorkspace(app.page)
      for (const selected of [...members('KMRT Hasty'), ...members('KMRT Search'), device('Dog Handler'), device('Drone Operator'), device('Late Joiner')]) {
        if (!deviceList.includes(selected.name)) findings.push(`${selected.name} missing from the device list`)
      }
      for (const unselected of [...members('Visiting Team'), ...members('Unselected Team')]) {
        if (deviceList.includes(unselected.name)) findings.push(`unselected ${unselected.name} shown in the device list`)
      }

      // Outing 1: casualty marker, search area, other teams' GPX.
      await startOuting(app.page, 'Day 1 hasty search')
      const casualtyBlocked = await placeCasualty(app.page, { name: 'Casualty Subject', x: 700, y: 420 })
      if (!casualtyBlocked) findings.push('casualty marker could be saved before its required fields were set')
      await placeMarker(app.page, { name: 'Glove found', x: 360, y: 460, type: 'clue' })
      await drawSearchArea(app.page, 'Sector A1')
      const imported = await app.page.evaluate(async (paths) => {
        const store = window.sartrackerElectron.missionStore
        const mission = await store.getActiveMission()
        return store.importGpxEvidencePaths({ missionId: mission.id, paths })
      }, [timedGpx, untimedGpx])
      if (imported?.imports?.length !== 2 || imported?.failures?.length !== 0) {
        findings.push(`GPX import of a timed and an untimed file returned ${JSON.stringify(imported).slice(0, 200)}`)
      }
      // DON-306/309: retire a track; a renamed copy imports as a new track;
      // re-importing the same file deliberately brings the same track back,
      // and Replay keeps it hidden for the time it was retired.
      const retireTarget = imported?.imports?.[0]?.id
      expectProduct(typeof retireTarget === 'string',
        `GPX import returned no track to retire, so the DON-306/309 restore step cannot run: ${JSON.stringify(imported).slice(0, 200)}`)
      const copyGpx = timedGpx.replace(/\.gpx$/u, ' (copy).gpx')
      await copyFile(timedGpx, copyGpx)
      const reimport = await app.page.evaluate(async ({ importId, path: sourcePath, copy, revision }) => {
        const store = window.sartrackerElectron.missionStore
        const mission = await store.getActiveMission()
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        // GPX only: a device filter naming no device drops every Traccar fix
        // (GPX is filtered by outing), so thousands of older fixes cannot push
        // the track past the first page; later pages are followed anyway.
        const shows = async (at) => {
          const query = {
            missionId: mission.id, selectedTime: new Date(at).toISOString(), timezone: 'Europe/Dublin',
            trackLimit: 500, objectLimit: 100, deviceIds: ['smoke-no-such-device'],
          }
          let page = await store.readMissionReplay(query, `smoke-don-309-${at}`)
          const matches = (rows) => (rows ?? []).some((row) => row.track_id === importId && row.source_type === 'gpx_point')
          let found = matches(page.tracks)
          for (let pages = 1; !found && page.nextCursor !== null && pages < 20; pages += 1) {
            page = await store.readMissionReplayTrackChunk({ ...query, cursor: page.nextCursor }, `smoke-don-309-${at}-${pages}`)
            found = matches(page.tracks)
          }
          if (!found && page.nextCursor !== null) throw new Error('Replay still had pages after 20; the DON-309 step cannot decide.')
          return found
        }
        const beforeRetire = Date.now()
        await pause(3000)
        await store.deleteGpxImport(importId, sourcePath, revision)
        const copied = await store.importGpxEvidencePaths({ missionId: mission.id, paths: [copy] })
        await pause(3000)
        const insideGap = Date.now()
        await pause(3000)
        const again = await store.importGpxEvidencePaths({ missionId: mission.id, paths: [sourcePath] })
        await pause(3000)
        const afterRestore = Date.now()
        return {
          copied, again,
          replay: { beforeRetire: await shows(beforeRetire), insideGap: await shows(insideGap), afterRestore: await shows(afterRestore) },
        }
      }, { importId: retireTarget, path: imported.imports[0].source_path, copy: copyGpx, revision: imported.imports[0].revision_sequence })
      if (reimport.copied?.imports?.length !== 1 || reimport.copied?.failures?.length !== 0
        || reimport.copied?.imports?.[0]?.id === retireTarget) {
        findings.push(`a renamed copy of a retired GPX file did not import as a new track (DON-306): ${JSON.stringify(reimport.copied).slice(0, 200)}`)
      }
      if (reimport.again?.imports?.length !== 1 || reimport.again?.failures?.length !== 0
        || reimport.again?.imports?.[0]?.id !== retireTarget) {
        findings.push(`re-importing a retired GPX file did not bring the same track back (DON-309): ${JSON.stringify(reimport.again).slice(0, 200)}`)
      }
      const { beforeRetire, insideGap, afterRestore } = reimport.replay
      if (!beforeRetire || insideGap || !afterRestore) {
        findings.push(`Replay of a restored GPX track was not truthful (DON-309): shown before retirement ${beforeRetire}, `
          + `while retired ${insideGap} (expected false), after restore ${afterRestore}`)
      }
      // DON-320: the team keeps GPX files in a watched folder. Two rescans that
      // meet the unchanged retired file must add no import issue, and a
      // watched scan never restores it (DON-309). The call is the one the
      // Rescan Watches control makes; adding the folder needs the native picker.
      const rescans = await app.page.evaluate(async ({ paths, importId, sourcePath, revision }) => {
        const store = window.sartrackerElectron.missionStore
        const mission = await store.getActiveMission()
        await store.deleteGpxImport(importId, sourcePath, revision)
        const issueCount = async () =>
          (await store.listGpxImportIssues({ missionId: mission.id, limit: 100 })).entries.length
        const before = await issueCount()
        const results = []
        for (let pass = 0; pass < 2; pass += 1) {
          results.push(await store.importGpxEvidencePaths({
            missionId: mission.id, paths, skipRetiredSources: true,
          }))
        }
        return { before, after: await issueCount(), results }
      }, { paths: [timedGpx, untimedGpx, copyGpx], importId: retireTarget,
        sourcePath: reimport.again?.imports?.[0]?.source_path, revision: reimport.again?.imports?.[0]?.revision_sequence })
      if (rescans.after !== rescans.before || rescans.results.some((result) => (result?.failures?.length ?? 0) !== 0)) {
        findings.push(`watched-folder rescans of a retired GPX file added import issues (${rescans.before} → ${rescans.after}; DON-320): ${JSON.stringify(rescans.results).slice(0, 200)}`)
      }
      // Persisted state, not only the returned ids: the track stays retired
      // and nothing active stands in for its file.
      const afterRescans = withStore(profile, (db) => ({
        target: db.prepare('SELECT retired_at, revision_sequence FROM gpx_track_imports WHERE id = ?').get(retireTarget),
        activeForFile: db.prepare(`SELECT COUNT(*) AS count FROM gpx_track_imports
          WHERE retired_at IS NULL AND id != ? AND source_path IN (?, ?)`).get(retireTarget, timedGpx, realpathSync(timedGpx)).count,
      }))
      if (rescans.results.some((result) => (result?.imports ?? []).some((entry) => entry?.id === retireTarget))
        || afterRescans.target?.retired_at == null || afterRescans.activeForFile !== 0) {
        findings.push(`a watched-folder rescan restored or replaced a retired GPX track (DON-309): ${JSON.stringify(afterRescans)}`)
      } else {
        // DON-323: the saved track must return via Tools even without its original file.
        missingRestoreEvidence = await checkRetiredTrack({
          source: timedGpx, revision: afterRescans.target.revision_sequence, findings, notes,
          close: () => closeWorkspace(app.page),
          restore: async () => {
            const timeout = 10_000
            await openWorkspacePanel(app.page, 'tools')
            await t('gpx-retired-toggle').click({ timeout })
            const restore = t(`gpx-restore-${retireTarget}`)
            await restore.scrollIntoViewIfNeeded({ timeout })
            await app.shot('retired-gpx').catch((error) => { throw new NotTested(error.message) })
            await restore.click({ timeout })
            await t(`gpx-import-list-${retireTarget}`).waitFor({ state: 'visible', timeout })
            await restore.waitFor({ state: 'detached', timeout })
            return withStore(profile, (db) => db.prepare(`SELECT revision_sequence, retired_at,
              (SELECT COUNT(*) FROM mission_events WHERE event_type = 'gpx_import_restored'
                AND json_extract(details_json, '$.gpx_import_id') = ?
                AND json_extract(details_json, '$.previous_retired_at') = ?) AS events
              FROM gpx_track_imports WHERE id = ?`).get(retireTarget, afterRescans.target.retired_at, retireTarget))
          },
        })
        if (missingRestoreEvidence) notes.push(`NOT TESTED: ${missingRestoreEvidence}`)
      }
      // DON-322: a malformed (non-retired) GPX in the watched folder reports
      // once, not on every rescan.
      const malformedGpx = timedGpx.replace(/\.gpx$/u, ' (malformed).gpx')
      await writeFile(malformedGpx, '<gpx version="1.1"><trk><trkseg><trkpt lat="51.9"', 'utf8')
      const malformedRescans = await app.page.evaluate(async (paths) => {
        const store = window.sartrackerElectron.missionStore
        const mission = await store.getActiveMission()
        const issueCount = async () =>
          (await store.listGpxImportIssues({ missionId: mission.id, limit: 100 })).entries.length
        const before = await issueCount()
        for (let pass = 0; pass < 2; pass += 1) {
          await store.importGpxEvidencePaths({ missionId: mission.id, paths, skipRetiredSources: true })
        }
        return { before, after: await issueCount() }
      }, [malformedGpx])
      if (malformedRescans.after !== malformedRescans.before + 1) {
        findings.push(`two watched-folder rescans of one malformed GPX file added ${malformedRescans.after - malformedRescans.before} import issues, not 1 (DON-322)`)
      }

      // Provider outage: visible, then backfilled.
      // Evidence is the alarm strip plus the headline's warning, both on screen;
      // one already showing before the outage proves nothing about it.
      const beforeOutage = await outageWarning(app.page)
      if (beforeOutage !== '') throw new NotTested(`The tracking alarm was already showing before the outage: "${beforeOutage.slice(0, 160)}".`)
      mock.setOffline(true)
      let outageShown = ''
      const outageStarted = Date.now()
      while (Date.now() - outageStarted < 60_000) {
        await delay(5000)
        const during = await outageWarning(app.page)
        if (outageShown === '' && during !== '') {
          outageShown = during
          await app.shot('outage')
        }
      }
      mock.setOffline(false)
      if (outageShown === '') findings.push('no visible warning during a 60 s provider outage')
      await delay(40_000)
      await openMissionSection(app.page, 'outings')
      await t('outing-end-btn').click()
      await delay(1500)

      // DON-305: every late-uploaded fix is stored within one sweep tick.
      while (lateCompleteAt === null && Date.now() - lateUploadedAt < LATE_UPLOAD_BUDGET_MS) await delay(5_000)
      clearInterval(lateWatch)
      const lateStoredCount = heldStored()
      const lateSeconds = lateCompleteAt === null ? null : Math.round((lateCompleteAt - lateUploadedAt) / 1000)
      expectProduct(lateCompleteAt !== null && lateCompleteAt - lateUploadedAt <= LATE_UPLOAD_BUDGET_MS,
        `${heldIds.length - lateStoredCount}/${heldIds.length} fixes that ${lateWalker.name}'s phone uploaded late (fix times 5 h to 1 h old) `
          + `were not all stored within ${LATE_UPLOAD_BUDGET_MS / 60_000} min (complete after ${lateSeconds ?? 'never'} s; DON-305).`)
      notes.push(`${heldIds.length} late-uploaded fixes (5 h to 1 h old) all stored ${lateSeconds} s after upload (sampled every 5 s)`)

      // DON-321: after this long session of steady polling, the report the team
      // exports still holds the events from before Start, and routine tracking
      // breadcrumbs are thinned instead of filling the log.
      const diagnosticsReport = await exportDiagnosticsReport(app.page, profile)
      const diagnostics = assessDiagnosticsReport(parseDiagnosticsReport(diagnosticsReport.text), {
        sessionStartedAt,
        missionStartedAt: missionStartPressedAt,
      })
      expectProduct(diagnostics.problems.length === 0,
        `Diagnostics report ${diagnosticsReport.name} after a long session: ${diagnostics.problems.join(' ')} (${diagnostics.summary}; DON-321).`)
      notes.push(`diagnostics report kept the pre-Start events (${diagnostics.summary})`)

      const readPeopleTicks = async () => {
        await openWorkspacePanel(app.page, 'people')
        return Promise.all(['ws-all-positions', 'ws-all-trails'].map((id) => t(id).getAttribute('aria-checked')))
      }
      const beforeOuting = await readPeopleTicks()
      const outing = await hideFirstOuting(app.page)
      await app.shot('first-outing-hidden')
      const afterOuting = await readPeopleTicks()
      expectProduct(beforeOuting.every((tick, index) => tick !== null && tick === afterOuting[index]),
        'Hiding an outing changed Location or Trail in People [DON-413].')
      await openWorkspacePanel(app.page, 'layers')
      const restored = await setSavedTick(outing, true)
      expectProduct(restored.ok, `Could not restore the outing [DON-413]: ${restored.reason}`)
      notes.push('Layers guidance shown, first outing hidden and restored independently of People [DON-413]')

      // Overnight: quit, stay closed, relaunch next day and resume.
      await app.stop('SIGTERM')
      await delay(90_000)
      app = await launchApp(ctx, { profile, label: 'team-2-next-day' })
      const resumed = await resumeIfPrompted(app.page, 20_000)
      const phaseNextDay = await missionPhase(app.page)
      expectProduct(phaseNextDay === 'ACTIVE', `Mission was ${phaseNextDay} after the next-day relaunch (recovery prompt ${resumed ? 'accepted' : 'not shown'}).`)
      await startOuting(app.page, 'Day 2 line search')
      await delay(45_000)

      // DON-381 (13.8): with the warnings named on the map, Map Tools is where
      // it was before any warning showed, apart from them, and every warning
      // is readable. No warnings, or a different map width, is NOT TESTED.
      // Starting the outing left the Mission panel docked: close it so both readings use the full map.
      await clearMapForReading(app.page)
      const placeChecks = []
      placeChecks.push(compareMapToolsPlace(toolsBeforeWarnings, await readMapToolsPlace(app.page), 'Map Tools closed'))

      // Map Tools after a relaunch on a lived-in catalog (DON-118): Measure must work.
      // Measure points are found, not fixed: the warnings list stacks down the
      // right-hand side as people stop moving, and the Measure panel opens too.
      await app.page.getByTestId('drawing-toolbar-expand').click().catch(() => {})
      await app.page.getByTestId('drawing-tool-measure').click()
      await delay(500)
      const [measureFrom, measureTo] = await findClearMapPair(app.page)
      await clickMap(app.page, measureFrom)
      await delay(400)
      await clickMap(app.page, measureTo)
      await delay(1500)
      // A count that cannot be read is missing evidence, not a wrong count.
      const measured = (await app.page.getByTestId('measurement-count').innerText({ timeout: 10_000 }).catch((error) => {
        throw new NotTested(`the Measure count could not be read after relaunch: ${error.message.split('\n')[0]}`)
      })).trim()
      if (measured !== '1') findings.push(`Measure after relaunch recorded ${measured} measurements, expected 1`)
      placeChecks.push(compareMapToolsPlace(toolsBeforeWarnings, await readMapToolsPlace(app.page), 'Map Tools open with Measure'))
      for (const placeCheck of placeChecks) {
        findings.push(...placeCheck.findings)
        if (placeCheck.notTested !== null) notes.push(`NOT TESTED (DON-381 Map Tools place): ${placeCheck.notTested}`)
      }
      await app.shot('measure-after-relaunch')
      await app.page.getByTestId('drawing-toolbar-collapse').click().catch(() => {})
      await delay(500)
      // Dock the Mission panel again, as starting the outing left it, so the clue
      // placed on day one at (360, 460) is at the same canvas point for the delete below.
      await openMissionSection(app.page, 'outings')

      // Two-stage delete of the clue.
      const deletion = await deleteMarkerAt(app.page, { x: 360, y: 460 })
      if (!deletion.confirmationShown || !deletion.keptOpen) findings.push('marker delete did not require a second confirmation, or Keep did not keep it')

      // Replay into the backfilled window (24 h after mission start).
      await openMissionReview(app.page)
      await delay(1500)
      await app.page.getByRole('button', { name: 'Replay', exact: true }).click()
      await delay(1500)
      await app.page.getByTestId('mission-replay-time').fill(localInput(missionStart + 24 * HOUR))
      await app.page.getByTestId('mission-replay-seek').click()
      await delay(8000)
      // Wait for either outcome in one window: an error Replay shows is a product
      // result; neither the error nor the state appearing is missing evidence.
      await app.page.locator('[data-testid="mission-replay-error"], [data-testid="mission-replay-reconstructed-state"]').first()
        .waitFor({ timeout: 10_000 }).catch((error) => {
          throw new NotTested(`Replay showed neither its state nor an error: ${error.message.split('\n')[0]}`)
        })
      const replayError = await app.page.getByTestId('mission-replay-error').innerText({ timeout: 1_000 }).catch(() => null)
      const replayState = replayError !== null ? '' : (await app.page.getByTestId('mission-replay-reconstructed-state').innerText({ timeout: 5_000 }).catch((error) => {
        throw new NotTested(`the Replay state could not be read: ${error.message.split('\n')[0]}`)
      })).replace(/\s+/gu, ' ')
      if (replayError !== null || replayState === '') findings.push(`replay 24 h into the backfilled window failed: ${replayError ?? 'empty state'}`)
      const replayRecords = /(\d+) \/ (\d+) selected-time records read/u.exec(await bodyText(app.page))
      await app.shot('replay-day-1')
      const leftReplay = await returnReplayToLive(app.page)
      if (leftReplay !== 'live') findings.push(`Return to Live / now did not bring back the live map context (${leftReplay})`)
      await closeWorkspace(app.page)
      // Replay folds evidence at max(fixTime, recorded_at), so history fetched by
      // the lookback backfill is not "known" at earlier replay times. Whether the
      // team expects tracks there is an open question (DON-293); report the count.
      notes.push(`replay at start+24 h read ${replayRecords === null ? 'an unknown number of' : replayRecords[2]} records (open question DON-293)`)

      await openMissionSection(app.page, 'outings')
      await t('outing-end-btn').click()
      await delay(1500)
      const until = Date.now()
      await app.shot('before-finish')

      // Exactness for every selected device from its own start; nothing for unselected devices.
      const starts = Object.fromEntries([
        ...members('KMRT Hasty'), ...members('KMRT Search'), device('Dog Handler'), device('Drone Operator'),
      ].map((entry) => [entry.id, missionStart]))
      starts[device('Late Joiner').id] = lateFrom + 5000
      const fixes = missionFixes(profile, MISSION)
      const perDevice = verifyTeamFixes(mock, fixes, {
        starts,
        excluded: [...members('Visiting Team'), ...members('Unselected Team')].map((entry) => entry.id),
        until,
      })
      const lateEarly = fixes.filter((fix) => Math.floor(fix.sourcePositionId / 1_000_000) === device('Late Joiner').id
        && fix.time < lateFrom - 5000)
      if (lateEarly.length > 0) findings.push(`${lateEarly.length} Late Joiner fixes from before it was added with "Now"`)

      // Finish, archive, relaunch and reopen with the recovery code.
      await finishMission(app.page)
      const governanceSelect = t('mission-governance-select')
      const governanceName = ((await governanceSelect.count()) > 0
        ? await governanceSelect.locator('option:checked').innerText()
        : await t('mission-governance-card').innerText().catch(() => '')).replace(/\s+/gu, ' ')
      expectProduct(governanceName.includes(MISSION),
        `Archive & Lock offered a different mission after finishing "${MISSION}": "${governanceName.slice(0, 120)}" (DON-294).`)
      let recoveryCode = ''
      await openWorkspacePanel(app.page, 'mission')
      await t('mission-finalize-btn').click()
      await delay(800)
      await t('archive-passphrase').fill(ARCHIVE_PASSPHRASE)
      await t('archive-passphrase-confirmation').fill(ARCHIVE_PASSPHRASE)
      await t('archive-issue-recovery-code').click()
      await delay(500)
      recoveryCode = (await t('archive-recovery-code').innerText()).trim()
      await t('archive-recovery-code-confirmation').fill(recoveryCode)
      await t('archive-finalize').click()
      const archived = await app.page.getByText(/Mission archived to/).first()
        .waitFor({ timeout: 180_000 }).then(() => true, () => false)
      await app.shot('archived')
      expectProduct(archived, `Archive did not complete: ${(await bodyText(app.page)).slice(0, 200)}`)
      await app.stop()
      // The archive row button shows only the archive label; the mission name is
      // on its enclosing entry. Select the row by the archive id in the store.
      const archiveId = withStore(profile, (db) => db.prepare(
        'SELECT a.id FROM mission_archives a JOIN missions m ON m.id = a.mission_id WHERE m.name = ? ORDER BY a.rowid DESC LIMIT 1',
      ).get(MISSION)?.id)
      expectProduct(archiveId !== undefined, `No archive row was stored for "${MISSION}".`)
      app = await launchApp(ctx, { profile, label: 'team-3-reopen' })
      await openMissionReview(app.page)
      await delay(1500)
      await app.page.getByTestId(`archive-review-select-${archiveId}`).click({ timeout: 15_000 })
      await app.page.getByTestId('archive-review-slot-recovery').click()
      await app.page.getByTestId('archive-review-secret').fill(recoveryCode)
      await app.page.getByTestId('archive-review-open').click()
      const reopened = await app.page.getByTestId('mission-review-archive-banner')
        .waitFor({ timeout: 90_000 }).then(() => true, (error) => {
          // Not open after 90 s is the product result; anything else (a closed window) is missing evidence.
          if (error?.name === 'TimeoutError') return false
          throw new NotTested(`the archive reopen could not be watched: ${error?.message?.split('\n')[0] ?? error}`)
        })
      if (!reopened) findings.push('the archive did not reopen with its recovery code')
      await app.shot('reopened-with-recovery-code')
      await app.stop()

      const statuses = withStore(profile, (db) => Object.fromEntries(db.prepare('SELECT name, status FROM missions').all().map((row) => [row.name, row.status])))
      if (statuses[MISSION] !== 'finalized' || statuses['Yesterday Training'] !== 'finished') {
        findings.push(`archive locked the wrong mission: ${JSON.stringify(statuses)}`)
      }
      const drawings = withStore(profile, (db) => db.prepare('SELECT name FROM drawings').all().map((row) => row.name))
      if (!drawings.includes('Sector A1')) findings.push('search area Sector A1 was not stored')
      const summary = `${fixes.length} fixes across ${Object.keys(perDevice).length} selected devices equal the provider from each device's start `
        + `(48 h lookback; group + device before Start; group, history-only device and late "Now" device after Start); `
        + `unselected groups absent; ${notes.join('; ')}; overnight quit and next-day resume; outage shown "${outageShown.slice(0, 80)}"`
      expectProduct(findings.length === 0, `${findings.join('; ')}. Data: ${summary}.`)
      if (missingRestoreEvidence) throw new NotTested(summary)
      return `${summary}; Measure works after relaunch; stationary and stale indicators shown; casualty required fields enforced; two-stage delete; `
        + 'search area, timed and untimed GPX stored; replay into the backfilled window; archive reopened with the recovery code.'
    },
  },
]
