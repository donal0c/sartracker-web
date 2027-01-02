/**
 * Packaged check for removing tracker breadcrumbs from the map (team request).
 * On a synthetic 25,000-fix mission: preview and remove everything outside one
 * search area, kill the app, lose the server, and put it all back. The live line
 * must then follow the recorded bends again, not cut straight across. The map
 * must never join the gap, the person's current position must stay, and no
 * stored position may change.
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'

import Database from 'better-sqlite3'

import { generateMissionStoreFixture } from '../../../build/seed-mission-store-runtime.js'
import { openWorkspacePanel } from '../../workspace-panels.mjs'
import { delay, launchApp } from '../lib/app.mjs'
import { placeLongTrail } from '../lib/long-trail.mjs'
import { describeMapNotDrawn, waitForMapDrawn } from '../lib/map-ready.mjs'
import { startMockTraccar } from '../lib/mock-traccar.mjs'
import { connectProvider, resumeIfPrompted } from '../lib/operator.mjs'
import { expectProduct, NotTested } from '../lib/results.mjs'
import { STORE_FILE, withStore } from '../lib/store.mjs'
import { boundedEvaluate } from '../lib/whole-trail.mjs'

const AREA_NAME = 'Smoke south stop'
/** West, south, east, north: the first noisy stop and first bends. No fix is on an edge, which would count as inside. */
const AREA = [-9.76, 51.99, -9.735, 52.002555]
const MAP_DRAW_TIMEOUT_MS = 120_000
const WORK_TIMEOUT_MS = 90_000
/** Long enough for a reread already under way to finish. */
const OFFLINE_SETTLE_MS = 20_000
const LINES = '^tracking-breadcrumbs-(line|lone|dots)|^coverage-'

const inArea = ({ lon, lat }) => lon > AREA[0] && lon < AREA[2] && lat > AREA[1] && lat < AREA[3]

/** The seeded person's newest position, outside the area and a minute's walk from the trail. */
const NEWEST = { lat: 52.0056, lon: -9.752 }

/** Everything recorded for every seeded position, as one fingerprint. */
function positionsFingerprint(profile, lastRow) {
  return withStore(profile, (db) => {
    const hash = createHash('sha256')
    for (const row of db.prepare('SELECT * FROM positions WHERE rowid <= ? ORDER BY rowid').raw().iterate(lastRow)) hash.update(JSON.stringify(row.map(String)))
    return hash.digest('hex')
  })
}

/** Runs in the page: which matching layers are drawn at each place, or null while the map is busy. */
function readDrawnAt({ places, pattern }) {
  const map = window.__SARTRACKER_MAP__
  if (!map || !map.loaded()) return null
  const layers = map.getStyle().layers.map(layer => layer.id).filter(id => new RegExp(pattern, 'u').test(id))
  return places.map(({ lon, lat }) => {
    const { x, y } = map.project([lon, lat])
    return [...new Set(map.queryRenderedFeatures([[x - 3, y - 3], [x + 3, y + 3]], { layers }).map(feature => feature.layer.id))]
  })
}

/** Waits until `accept` holds for what the map draws at `places`, or returns the last reading. */
async function waitForDrawn(page, places, pattern, accept) {
  const deadline = Date.now() + WORK_TIMEOUT_MS
  let drawn = null
  while (Date.now() < deadline) {
    drawn = await boundedEvaluate(page, readDrawnAt, { places, pattern }, 10_000, 'Removed breadcrumbs')
    if (drawn !== null && accept(drawn)) return { ok: true, drawn }
    await delay(500)
  }
  if (drawn === null) throw new NotTested('The map did not settle for the removed breadcrumbs check.')
  return { ok: false, drawn }
}

/** Opens the app on the mission with its live line, looking at the walk. */
async function openMission(ctx, profile, mock, label, connect) {
  const app = await launchApp(ctx, { profile, label })
  await resumeIfPrompted(app.page)
  if (connect) await connectProvider(app.page, mock.url)
  const drawn = await waitForMapDrawn(app.page, { timeoutMs: MAP_DRAW_TIMEOUT_MS })
  if (!drawn.ready) throw new NotTested(describeMapNotDrawn(drawn.state, MAP_DRAW_TIMEOUT_MS))
  await openWorkspacePanel(app.page, 'tracking')
  await boundedEvaluate(app.page, () => { window.__SARTRACKER_MAP__.jumpTo({ center: [-9.746, 52.005], zoom: 15 }) }, null, 10_000, 'Move map')
  return app
}

/** The whole operator workflow, with a power cut between removing and putting back. */
async function runBreadcrumbRemoval(ctx) {
  const profile = path.join(ctx.runDir, 'profile-breadcrumb-removals')
  await mkdir(profile, { recursive: true })
  const fixture = await generateMissionStoreFixture({
    preset: 'field-trail-25k', outputPath: path.join(ctx.runDir, 'fixture', 'removals.sqlite'),
  })
  const file = path.join(profile, STORE_FILE)
  await copyFile(fixture.outputPath, file)
  const route = placeLongTrail(file)
  const [west, south, east, north] = AREA
  const db = new Database(file)
  try {
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO drawings (id, mission_id, type, name, geometry_json, created_at, updated_at)
      SELECT 'smoke-removal-area', id, 'search_area', ?, ?, ?, ? FROM missions LIMIT 1`)
      .run(AREA_NAME, JSON.stringify({ type: 'Polygon', coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] }), now, now)
  } finally {
    db.close()
  }
  const { lastRow, deviceId } = withStore(profile, store => store.prepare(
    'SELECT MAX(rowid) AS lastRow, MIN(device_id) AS deviceId FROM positions').get())
  const before = positionsFingerprint(profile, lastRow)
  // Three places along the walk outside the area, and the newest position.
  const walk = [400, 560, 720].map(step => route[12_000 + step])
  const newest = [NEWEST]
  // The live line itself, not only stored lines or dots, must pass through each place.
  const everywhere = reading => reading.every(ids => ids.includes('tracking-breadcrumbs-line') && ids.some(id => id.startsWith('coverage-')))
  const nowhere = reading => reading.every(ids => ids.length === 0)

  const mock = await startMockTraccar({ extraDevices: [{ id: Number(deviceId), name: 'Smoke walker', mode: 'stale', ...NEWEST }] })
  ctx.cleanups.push(() => mock.close())
  let app = await openMission(ctx, profile, mock, 'breadcrumb-removals-1', true)
  try {
    const t = (id) => app.page.getByTestId(id)
    const whole = await waitForDrawn(app.page, walk, LINES, everywhere)
    if (!whole.ok) throw new NotTested(`The whole trail was not drawn before the removal: ${JSON.stringify(whole.drawn)}`)
    const marker = await waitForDrawn(app.page, newest, '^tracking-devices-circle$', reading => reading[0].length > 0)
    if (!marker.ok) throw new NotTested('The current position was not drawn before the removal.')
    await delay(2_000)
    // Counted here from the recorded positions, not by the app's own selection.
    const expected = withStore(profile, store => store.prepare(
      "SELECT lat, lon FROM positions WHERE device_id = ? AND timestamp_source = 'fix'").all(deviceId)).filter(fix => !inArea(fix)).length
    const count = new Intl.NumberFormat('en-IE').format(expected)

    await t('breadcrumb-removals-toggle').click()
    await t('breadcrumb-removals').getByLabel(AREA_NAME).check()
    await t('breadcrumb-removal-preview').click()
    const summary = t('breadcrumb-removal-summary')
    const previewed = await summary.waitFor({ timeout: WORK_TIMEOUT_MS }).then(() => true, () => false)
    const text = previewed ? await summary.innerText() : await t('breadcrumb-removals').innerText()
    await app.shot('preview')
    expectProduct(previewed && text.includes(`${count} breadcrumbs`), `Expected a preview of ${count} breadcrumbs. Shown: ${text.slice(0, 300)}`)
    await t('breadcrumb-removal-reason').fill('Smoke: outside the search area')
    await t('breadcrumb-removal-confirm').click()
    const gone = await waitForDrawn(app.page, walk, LINES, nowhere)
    await app.shot('removed')
    expectProduct(gone.ok, `Removed breadcrumbs are still drawn: ${JSON.stringify(gone.drawn)}`)
    const notice = await t('breadcrumb-removals-count').innerText()
    expectProduct(notice.includes(`${count} breadcrumbs removed from the map`), `The map does not say how many are removed: ${notice}`)
    const current = await waitForDrawn(app.page, newest, '^tracking-devices-circle$', reading => reading[0].length > 0)
    expectProduct(current.ok, 'Removing breadcrumbs hid the current position.')

    await app.stop('SIGKILL')
    // With the quick-start copy of the trail lost or too old, the line comes from the saved mission.
    await rm(path.join(profile, 'tracking-cache.json'), { force: true })
    app = await openMission(ctx, profile, mock, 'breadcrumb-removals-2', false)
    // Wait for the kept part, so an unfinished map is not taken for a removal.
    const kept = await waitForDrawn(app.page, [route[12_000 + 100]], LINES, everywhere)
    expectProduct(kept.ok, `Breadcrumbs inside the area are missing after a restart: ${JSON.stringify(kept.drawn)}`)
    const stillGone = await waitForDrawn(app.page, walk, LINES, nowhere)
    await app.shot('after-restart')
    expectProduct(stillGone.ok, `Removed breadcrumbs came back after a restart: ${JSON.stringify(stillGone.drawn)}`)

    // Lose the server first. While it answers, the app soon rereads the saved trail and repairs a wrong line.
    mock.setOffline(true)
    await delay(OFFLINE_SETTLE_MS)
    await t('breadcrumb-removals-toggle').click()
    await t('breadcrumb-removals').getByRole('button', { name: 'Put back on the map' }).click()
    const back = await waitForDrawn(app.page, walk, LINES, everywhere)
    await app.shot('put-back')
    expectProduct(back.ok, `Breadcrumbs put back are not all drawn: ${JSON.stringify(back.drawn)}`)
    expectProduct(positionsFingerprint(profile, lastRow) === before, 'Removing breadcrumbs changed the recorded positions.')
    const audit = withStore(profile, store => store.prepare(
      "SELECT event_type FROM mission_events WHERE event_type IN ('breadcrumbs_removed', 'breadcrumbs_restored') ORDER BY rowid").pluck().all())
    expectProduct(audit.join() === 'breadcrumbs_removed,breadcrumbs_restored', `The audit log is missing a step: ${audit.join()}`)
    return `${count} breadcrumbs removed, kept off through a power cut and put back. The current position stayed and no stored position changed.`
  } finally {
    await app.stop()
  }
}

export default [{
  check: 'Tracking matches provider exactly',
  id: 'breadcrumb-removals',
  timeoutMs: 15 * 60_000,
  run: runBreadcrumbRemoval,
}]
