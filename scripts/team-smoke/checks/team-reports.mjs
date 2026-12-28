/**
 * Packaged checks for team-facing issues that previously had only browser or
 * unit coverage (release-checklist register, 30 September 2026).
 *
 * - DON-281: after crashes, Archive & Lock with an empty Admin Roster must
 *   complete, routing through Settings when an evidence-loss acknowledgement
 *   is required (13.4's "Read first" issue).
 * - DON-338 / SAR-FIELD-002: on a seeded field-scale mission (over 10,000
 *   fixes on one device; 34 devices), Breadcrumb dots and Earlier must leave
 *   the whole trail drawn, and the whole-history line must be complete.
 * - DON-288: launched without the test box's GPU workaround flag, the map must
 *   render, or the operator must see the message and "Restart with software
 *   rendering"; the button must relaunch the app with a drawn map and remember it.
 * - DON-343 / DON-340 (team feedback, 21 November 2026): Settings opens as a
 *   menu of five sections; a weather link saved there appears in the Weather
 *   menu above the map and can be clicked; the main process refuses to open an
 *   address that is not a saved weather link.
 */

import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { chromium } from 'playwright'
import Database from 'better-sqlite3'
import { assertLongTrailOrder, disclosesLongTrailError, longTrail } from '../lib/long-trail.mjs'

import { FIELD_SHAPE_MISSION_NAME, generateMissionStoreFixture } from '../../../build/seed-mission-store-runtime.js'
import { delay, launchApp } from '../lib/app.mjs'
import { startMockTraccar } from '../lib/mock-traccar.mjs'
import { archiveMission, bodyText, closeWorkspace, connectProvider, finishMission, openSettingsSection, resumeIfPrompted, startMission } from '../lib/operator.mjs'
import { describeMapNotDrawn, waitForMapDrawn } from '../lib/map-ready.mjs'
import { expectProduct, NotTested } from '../lib/results.mjs'
import { STORE_FILE, withStore } from '../lib/store.mjs'
import { boundedEvaluate, parseDotSummary, verifyWholeTrailDrawn, WHOLE_TRAIL_UI } from '../lib/whole-trail.mjs'
import { readTrailGap } from '../lib/trail-gap.mjs'
import { inspectWeatherItem, openWorkspacePanel } from '../../workspace-panels.mjs'

/** How long a map may take to load its style and tiles; software rendering is slow. */
const MAP_DRAW_TIMEOUT_MS = 120_000
/** How long the whole-history layer may take to build and report complete for a field-scale mission. */
const COVERAGE_COMPLETE_TIMEOUT_MS = 240_000
/** How long one page of exact dots may take to load. */
const DOTS_READY_TIMEOUT_MS = 90_000

/**
 * The team's DON-338 workflow on a field-scale mission: open it, choose
 * Breadcrumb dots, press Earlier. The whole trail must stay drawn throughout,
 * and the whole-history line and status must be complete [DON-338, SAR-FIELD-002].
 */
function wholeTrailCheck(id, preset) {
  return {
    check: 'Tracking matches provider exactly',
    id,
    timeoutMs: 20 * 60_000,
    run: (ctx) => runWholeTrailWorkflow(ctx, preset),
  }
}

/** The five Settings sections, in menu order [DON-343]. */
const SETTINGS_SECTIONS = ['mission-defaults', 'tracking-sources', 'mapping', 'weather-links', 'advanced']

/**
 * DON-343, DON-397 and DON-340 in the packaged app. Both system browser
 * launches stay manual so the operator can verify the loaded pages;
 * the allow-list is proved by asking the bridge for an unsaved address.
 */
async function runSettingsMenuAndWeatherLinks(ctx) {
  const profile = path.join(ctx.runDir, 'profile-settings-weather')
  const app = await launchApp(ctx, { profile, label: 'settings-weather' })
  const t = (id) => app.page.getByTestId(id)
  await t('open-settings-workspace').click()
  const menu = t('settings-section-nav')
  const hasMenu = await menu.waitFor({ timeout: 15_000 }).then(() => true, () => false)
  expectProduct(hasMenu, `Settings did not open as a menu of sections (DON-343): ${(await bodyText(app.page)).slice(0, 200)}`)
  for (const section of SETTINGS_SECTIONS) {
    await t(`settings-section-${section}`).click()
    const active = await t('settings-workspace').getAttribute('data-active-section')
    expectProduct(active === section, `Choosing ${section} in the Settings menu showed ${active ?? 'nothing'}.`)
  }
  await app.shot('settings-advanced')

  await openSettingsSection(app.page, 'weather-links')
  await t('weather-link-add').click()
  await t('weather-link-name-0').fill('Smoke weather')
  await t('weather-link-url-0').fill('https://weather.example.invalid/forecast')
  await t('settings-save').click()
  const closed = await t('settings-save').waitFor({ state: 'detached', timeout: 20_000 }).then(() => true, () => false)
  expectProduct(closed, `Save & Close did not complete after adding a weather link: ${(await bodyText(app.page)).slice(0, 200)}`)
  await closeWorkspace(app.page)

  const { weather, label, weatherLeft, helpLeft } = await inspectWeatherItem(app.page)
  await app.shot('weather-label')
  expectProduct(label === 'Weather', `More showed "${label}" instead of Weather (DON-397).`)
  expectProduct(weatherLeft === helpLeft, `Weather and Help start at different positions (${weatherLeft} and ${helpLeft} px, DON-397).`)
  await weather.click()
  const link = t('weather-link-open-0')
  const shown = await link.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)
  await app.shot('weather-menu-open')
  expectProduct(shown, 'The saved weather link did not appear in the Weather menu (DON-340).')
  const clickable = await link.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const topmost = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return box.width > 0 && box.height > 0 && topmost !== null && element.contains(topmost)
  })
  expectProduct(clickable, 'The Weather menu link is covered or clipped, so a click would not reach it (DON-340).')
  await app.page.keyboard.press('Escape')

  const refusal = await app.page.evaluate(async () => {
    try {
      await window.sartrackerElectron?.openExternalUrl?.('https://not-a-saved-link.example.invalid/')
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  })
  expectProduct(refusal !== null && /not one of the weather links saved in Settings/u.test(refusal),
    `The desktop bridge did not refuse an address that is not a saved weather link: ${refusal ?? 'it was opened'}.`)
  await app.stop()
  return 'All five Settings sections opened. More showed Weather aligned with Help. The saved link was unclipped and clickable. The bridge refused an unsaved address.'
}

export default [
  {
    check: 'Settings, secrets and support bundle',
    id: 'don-343-settings-weather',
    timeoutMs: 5 * 60_000,
    manualSteps: [
      'On the installed draft .deb with a disposable profile, check More at 1180 and 1440 px for Weather in full, aligned with Help (DON-397).',
      'In Settings → Weather links, add Met Éireann (met.ie) and Yr (yr.no). Save & Close, restart the app and reopen Settings to verify both names and HTTPS addresses.',
      'Open each from More → Weather in the system browser. Verify each loaded page and final address after redirects (SAR-FIELD-003, DON-340). Record tester, time, hash, widths, browser and both outcomes.',
    ],
    run: runSettingsMenuAndWeatherLinks,
  },
  {
    check: 'Tracking matches provider exactly',
    id: 'don-345-missing-position',
    timeoutMs: 3 * 60_000,
    async run(ctx) {
      // Three devices have never reported, only two belong to this mission.
      const mock = await startMockTraccar({ withoutPositions: [1, 2, 3] })
      ctx.cleanups.push(() => mock.close())
      const app = await launchApp(ctx, { profile: path.join(ctx.runDir, 'profile'), label: 'missing-position' })
      await connectProvider(app.page, mock.url)
      await startMission(app.page, 'Missing Position Smoke', ['Walker Alpha', 'Walker Bravo'])
      const t = (id) => app.page.getByTestId(id)
      const badge = t('ws-people-no-position').filter({ hasText: /^2 no position$/ })
      const ready = await badge.waitFor({ timeout: 30_000 }).then(() => true, () => false)
      await app.shot('missing-position-map')
      expectProduct(ready, 'People did not count exactly two mission members without positions.')
      // Check the visible amber words, excluding the hidden copies used to measure the bar.
      const waiting = t('ws-tracking-headline').and(app.page.locator('.ws-health-warning'))
        .getByTestId('ws-tracking-problems').filter({ hasText: /^Awaiting positions$/ })
      expectProduct(await waiting.waitFor({ timeout: 15_000 }).then(() => true, () => false),
        'Tracking did not show Awaiting positions for the connected mission with two missing fixes.')
      expectProduct(await t('ws-exceptions').count() === 0, 'No-position warnings still cover the map.')
      await badge.click()
      await Promise.all([1, 2].map((id) => t(`ws-person-status-${id}`).waitFor({ timeout: 15_000 })))
      await app.shot('missing-position-people')
      expectProduct(await t('ws-person-3').count() === 0, 'People included a device outside the mission.')
      for (const id of [1, 2]) {
        const status = t(`ws-person-status-${id}`).filter({ hasText: /^No position yet$/ })
        expectProduct(await status.isVisible(), `People did not show the missing position for device ${id}.`)
      }
      await app.stop()
      return 'No stack on the map. The count opened both waiting mission members in People and excluded the non-participant.'
    },
  },
  wholeTrailCheck('don-338-whole-trail', 'field-trail-25k'),
  wholeTrailCheck('don-338-many-devices', 'field-34-devices'),
  {
    check: 'Tracking matches provider exactly',
    id: 'long-trail-bends',
    timeoutMs: 10 * 60_000,
    run: runLongTrailBends,
  },
  {
    check: 'Mission lifecycle and crash recovery',
    id: 'crash-archive',
    timeoutMs: 20 * 60_000,
    async run(ctx) {
      const mock = await startMockTraccar()
      ctx.cleanups.push(() => mock.close())
      const profile = path.join(ctx.runDir, 'profile')
      let app = await launchApp(ctx, { profile, label: 'crash-archive-1' })
      await connectProvider(app.page, mock.url)
      await startMission(app.page, 'Crash Archive Smoke', ['Walker Alpha', 'Walker Bravo'])
      await delay(30_000)

      // A renderer crash and a power cut, as a field laptop might see.
      const session = await app.page.context().newCDPSession(app.page)
      void session.send('Page.crash').catch(() => {})
      await Promise.race([app.exited, delay(20_000)])
      await app.kill()
      app = await launchApp(ctx, { profile, label: 'crash-archive-2' })
      await resumeIfPrompted(app.page)
      await delay(20_000)
      await app.stop('SIGKILL')
      app = await launchApp(ctx, { profile, label: 'crash-archive-3' })
      await resumeIfPrompted(app.page)
      await delay(20_000)

      await finishMission(app.page)
      await delay(1500)
      await archiveMission(app.page)
      const t = (id) => app.page.getByTestId(id)
      const dialog = t('mission-evidence-loss-dialog')
      const needsAck = await dialog.waitFor({ timeout: 20_000 }).then(() => true, () => false)
      let route = 'no evidence-loss acknowledgement was required'
      if (needsAck) {
        await app.shot('evidence-loss-dialog')
        const emptyNotice = dialog.getByTestId('admin-roster-empty-notice')
        expectProduct(await emptyNotice.isVisible().catch(() => false),
          `Evidence-loss acknowledgement with no Admin Roster gave no route to Settings: ${(await dialog.innerText()).slice(0, 200)}`)
        await t('mission-evidence-loss-reason').fill('Crashes during the release smoke.')
        await emptyNotice.getByTestId('admin-roster-open-settings').click()
        await t('settings-admin-roster').fill('Smoke Admin')
        await t('settings-save').click()
        await dialog.waitFor({ timeout: 20_000 })
        await t('mission-evidence-loss-confirm').click()
        await dialog.waitFor({ state: 'hidden', timeout: 20_000 })
        await archiveMission(app.page)
        route = 'the empty Admin Roster routed through Settings and back, then the acknowledgement was accepted'
      }
      const archived = await app.page.getByText(/Mission archived to/).first()
        .waitFor({ timeout: 180_000 }).then(() => true, () => false)
      await app.shot('archived')
      expectProduct(archived, `Archive did not complete after crashes with an empty Admin Roster (DON-281): ${(await bodyText(app.page)).slice(0, 200)}`)
      await app.stop()
      return `After a renderer crash and a SIGKILL with an empty Admin Roster, Archive & Lock completed; ${route} [DON-281].`
    },
  },
  {
    check: 'Replay, basemaps and layers',
    id: 'no-gpu-flag',
    manualSteps: ['Look at the no-gpu-flag screenshots: a drawn map, or the message and button, then the map after the software-rendering restart.'],
    async run(ctx) {
      // The team launches without the test box's workaround; so does this check.
      const appArgs = ctx.appArgs.filter((arg) => arg !== '--ignore-gpu-blocklist')
      const profile = path.join(ctx.runDir, 'profile')
      const app = await launchApp({ ...ctx, appArgs }, { profile, label: 'no-gpu-flag' })
      await delay(8000)
      const state = await app.page.evaluate(() => {
        const probe = document.createElement('canvas')
        const webgl = Boolean(probe.getContext('webgl2') ?? probe.getContext('webgl'))
        return { webgl }
      })
      if (state.webgl) {
        // A canvas exists before anything is drawn; wait for style and tiles.
        const drawn = await waitForMapDrawn(app.page, { timeoutMs: MAP_DRAW_TIMEOUT_MS })
        await app.shot('no-gpu-flag')
        await app.stop()
        expectProduct(drawn.ready,
          `WebGL is available without the flag but ${describeMapNotDrawn(drawn.state, MAP_DRAW_TIMEOUT_MS)}.`)
        return `WebGL available without the workaround flag; map loaded after ${Math.round(drawn.waitedMs / 1000)} s (${tileSummary(drawn.state)}).`
      }
      await app.shot('no-gpu-flag')

      // WebGL unavailable: the operator must see why and be offered the restart [DON-288].
      const panel = app.page.getByTestId('map-renderer-unavailable')
      const button = app.page.getByTestId('restart-with-software-rendering')
      const panelShown = await panel.isVisible().catch(() => false)
      const buttonShown = await button.isVisible().catch(() => false)
      if (!panelShown || !buttonShown) {
        const text = await bodyText(app.page).catch(() => '')
        await app.stop()
        expectProduct(false, `Without --ignore-gpu-blocklist WebGL is unavailable and the map message or restart button is missing (DON-288): ${text.slice(0, 200)}`)
      }
      // app.relaunch() reuses the launch arguments, including the DevTools port.
      // From the click on, the replacement app is always stopped and its exit verified.
      // The runner runs cleanups even when the check times out [DON-288].
      ctx.cleanups.push(() => stopListenerOnPort(app.port))
      let softwareDraw = ''
      try {
        await button.click()
        const exitCode = await Promise.race([app.exited, delay(60_000).then(() => 'timeout')])
        expectProduct(exitCode !== 'timeout', 'Restart with software rendering did not close the app within 60 s.')
        const stored = JSON.parse(await readFile(path.join(profile, 'gpu-rendering-preference.json'), 'utf8').catch(() => 'null'))
        expectProduct(stored?.softwareRendering === true, 'The software-rendering choice was not remembered in the profile.')
        const page = await connectRelaunched(app.port)
        // Software rendering is slow (about a minute on the test box): wait for
        // style and tiles, not just the canvas, before the picture [DON-288].
        const drawn = await waitForMapDrawn(page, { timeoutMs: MAP_DRAW_TIMEOUT_MS })
        await page.screenshot({ path: path.join(ctx.runDir, 'no-gpu-flag-after-restart.png') })
        expectProduct(drawn.ready,
          `After Restart with software rendering ${describeMapNotDrawn(drawn.state, MAP_DRAW_TIMEOUT_MS)}.`)
        softwareDraw = `${Math.round(drawn.waitedMs / 1000)} s (${tileSummary(drawn.state)})`
      } finally {
        await stopListenerOnPort(app.port)
      }
      return `WebGL unavailable without the flag; the operator saw the message, Restart with software rendering relaunched the app, the map loaded after ${softwareDraw}, and the choice was remembered.`
    },
  },
]

/** Tile counts for evidence, e.g. "12 tiles loaded, 0 errored". */
function tileSummary(state) {
  return `${state.tiles.loaded} tiles loaded, ${state.tiles.errored} errored`
}

/** Connects to the app that relaunched itself on the same DevTools port and returns its window. */
async function connectRelaunched(port) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const ok = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok).catch(() => false)
    if (ok) break
    await delay(500)
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  let page
  while (page === undefined && Date.now() < deadline) {
    page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => !candidate.url().startsWith('devtools'))
    if (page === undefined) await delay(250)
  }
  expectProduct(page !== undefined, 'The app did not reopen a window after Restart with software rendering.')
  return page
}

/**
 * Stops the process listening on the DevTools port (the relaunched app, which
 * the runner did not start), escalating to SIGKILL and verifying it is gone.
 */
async function stopListenerOnPort(port) {
  const listeners = async () => {
    try {
      const { stdout } = await promisify(execFile)('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'])
      return stdout.split(/\s+/u).filter(Boolean).map(Number)
    } catch (error) {
      // lsof exits 1 when nothing listens; anything else means it could not check.
      if (error?.code === 1) return []
      throw new Error(`Could not check for the relaunched app on port ${port}: ${error?.message ?? error}`)
    }
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const pids = await listeners()
    if (pids.length === 0) return
    for (const pid of pids) {
      try { process.kill(pid, signal) } catch { /* already gone */ }
    }
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline && (await listeners()).length > 0) await delay(500)
  }
  if ((await listeners()).length > 0) throw new Error(`The relaunched app on port ${port} would not stop.`)
}

/**
 * Seeds a field-shape mission into a fresh profile, then drives the team's
 * workflow and checks the drawn map after each step [DON-338].
 *
 * @param {import('../lib/app.mjs').SmokeContext} ctx
 * @param {string} preset a field-shape preset from build/seed-mission-store-lib.js
 * @returns {Promise<string>} evidence
 */
export async function runWholeTrailWorkflow(ctx, preset) {
  const profile = path.join(ctx.runDir, 'profile')
  await mkdir(profile, { recursive: true })
  const fixture = await generateMissionStoreFixture({ preset, outputPath: path.join(ctx.runDir, 'fixture', `${preset}.sqlite`) })
  await copyFile(fixture.outputPath, path.join(profile, STORE_FILE))
  const { stored, names } = storedTrail(profile)
  const expectedTotal = fixture.manifest.workload.realPositionRows
  if (stored.length !== expectedTotal) {
    throw new NotTested(`The seeded profile holds ${stored.length} fixes, not the ${expectedTotal} the ${preset} fixture declares.`)
  }

  const app = await launchApp(ctx, { profile, label: preset })
  const t = (testId) => app.page.getByTestId(testId)
  await resumeIfPrompted(app.page)
  // Only a configured poller restores the live line from SQLite. The local
  // provider's devices are outside the seeded participant list.
  if (preset === 'field-trail-25k') {
    const mock = await startMockTraccar()
    ctx.cleanups.push(() => mock.close())
    await connectProvider(app.page, mock.url)
  }
  const drawn = await waitForMapDrawn(app.page, { timeoutMs: MAP_DRAW_TIMEOUT_MS })
  if (!drawn.ready) throw new NotTested(`Before the trail could be checked, ${describeMapNotDrawn(drawn.state, MAP_DRAW_TIMEOUT_MS)}.`)
  const steps = []

  // The whole-history layer must finish for the stored mission.
  await openWorkspacePanel(app.page, WHOLE_TRAIL_UI.trackingPanel)
  const complete = await t(WHOLE_TRAIL_UI.coverageComplete).waitFor({ timeout: COVERAGE_COMPLETE_TIMEOUT_MS }).then(() => true, () => false)
  await app.shot('coverage')
  expectProduct(complete, `The mission history status did not reach "All mission history shown" within ${COVERAGE_COMPLETE_TIMEOUT_MS / 1000} s for a stored, fully reconciled mission: "${await panelText(app.page)}" [DON-338 / REN-2]`)
  const coverage = await shotAfter(app, 'coverage-line', verifyWholeTrailDrawn(app.page, stored, { step: 'Whole-history line', names, layers: 'coverage' }))
  steps.push(`whole-history line complete and drawn through all fixes (${coverage.layers.length} layer(s))`)

  // Control: in the default Solid line the live trail and the whole-history
  // line together draw every fix. If nothing at all is drawn the seed or launch
  // is wrong, and the dots result would mean nothing.
  const control = await shotAfter(app, 'solid-line',
    verifyWholeTrailDrawn(app.page, stored, { step: 'Solid line (default)', mode: 'line', names, nothingDrawnIsNotTested: true }))
  steps.push(`Solid line: all ${control.fixes.toLocaleString('en-GB')} fixes of ${control.devices} device(s) on the drawn trail`)
  // Only the single-device fixture has an isolated gap with no other trails nearby.
  if (preset === 'field-trail-25k') {
    await verifySignalGap(app, stored, true)
    steps.push('Live and history dashes without a solid crossing [DON-400]')
  }

  // The team's path into dots: "Inspect exact fixes".
  await t(WHOLE_TRAIL_UI.showDots).click()
  const firstPage = await waitForDotPage(app.page, null)
  if (preset === 'field-trail-25k') await verifySignalGap(app, stored, false)
  const firstCounts = parseDotSummary(firstPage)
  expectProduct(firstCounts !== null && firstCounts.total === stored.length,
    `The Breadcrumb dots status does not give the whole mission's fix count (${stored.length.toLocaleString('en-GB')}): "${firstPage}" [DON-338]`)
  // SAR-FIELD-007: no line, lone fix or current location can cover a missing dot.
  const dotsOnly = { ...WHOLE_TRAIL_UI, trailLayerPattern: '^tracking-breadcrumbs-dots(-history)?$' }
  await shotAfter(app, 'mission-dots', verifyWholeTrailDrawn(app.page, stored, {
    step: 'Whole mission in dots before paging', names, mode: 'dots', layers: 'trail', ui: dotsOnly,
  }))
  steps.push('old and recent fixes covered by dots alone before paging')

  // Earlier: the operator looks for the rest of the trail.
  const earlier = t(WHOLE_TRAIL_UI.earlier)
  // Locator errors propagate (NOT TESTED); only a confirmed absent or disabled
  // Earlier reaches the one-page count guard below.
  if (await earlier.isVisible() && await earlier.isEnabled()) {
    await earlier.click()
    await waitForDotPage(app.page, firstPage)
    await shotAfter(app, 'mission-dots-earlier', verifyWholeTrailDrawn(app.page, stored, {
      step: 'Whole mission in dots after Earlier', names, mode: 'dots', layers: 'trail', ui: dotsOnly,
    }))
  } else {
    // No Earlier button is only right when the first page already shows every dot.
    expectProduct(firstCounts.shown === firstCounts.total,
      `The Breadcrumb dots page shows ${firstCounts.shown.toLocaleString('en-GB')} of ${firstCounts.total.toLocaleString('en-GB')} fixes but offers no Earlier page, so the rest cannot be reached: "${firstPage}" [DON-338]`)
    steps.push(`no Earlier page offered (all ${firstCounts.total.toLocaleString('en-GB')} dots on one page)`)
  }
  await t('coverage-show-line').click()
  await t(WHOLE_TRAIL_UI.coverageComplete).waitFor({ timeout: COVERAGE_COMPLETE_TIMEOUT_MS })
  await shotAfter(app, 'line-restored', verifyWholeTrailDrawn(app.page, stored, {
    step: 'History restored after dots', names, mode: 'line', layers: 'coverage',
  }))
  steps.push('only dots while inspecting, then history lines restored without dots [DON-409]')
  await app.stop()
  return `${preset} (${stored.length.toLocaleString('en-GB')} fixes, synthetic): ${steps.join('; ')} [DON-338, SAR-FIELD-002].`
}

/** Exercise the real reload and the live line alone on a disposable copy. */
async function runLongTrailBends(ctx) {
  const profile = path.join(ctx.runDir, 'profile-long-trail')
  await mkdir(profile, { recursive: true })
  const fixture = await generateMissionStoreFixture({
    preset: 'field-trail-25k', outputPath: path.join(ctx.runDir, 'fixture', 'switchbacks.sqlite'),
  })
  const file = path.join(profile, STORE_FILE)
  await copyFile(fixture.outputPath, file)
  const route = longTrail()
  const db = new Database(file)
  try {
    const rows = db.prepare("SELECT rowid AS key, timestamp FROM positions WHERE timestamp_source = 'fix' ORDER BY timestamp").all()
    if (rows.length !== route.length) throw new NotTested('Unexpected switchback fixture size.')
    assertLongTrailOrder(rows.map(row => Date.parse(row.timestamp)))
    const move = db.prepare('UPDATE positions SET lat = ?, lon = ? WHERE rowid = ?')
    db.transaction(() => {
      rows.forEach(({ key }, i) => move.run(route[i].lat, route[i].lon, key))
    })()
  } finally {
    db.close()
  }
  const { stored, names } = storedTrail(profile)
  const walk = stored.sort((a, b) => a.time - b.time).filter((_, i) => route[i].walking)
  // An unconfigured profile draws only Mission History. Connect the local
  // provider so the actual poller reads the live line back from SQLite.
  const mock = await startMockTraccar()
  ctx.cleanups.push(() => mock.close())
  const app = await launchApp(ctx, { profile, label: 'long-trail-bends' })
  try {
    await resumeIfPrompted(app.page)
    await connectProvider(app.page, mock.url)
    const drawn = await waitForMapDrawn(app.page, { timeoutMs: MAP_DRAW_TIMEOUT_MS })
    if (!drawn.ready) throw new NotTested(describeMapNotDrawn(drawn.state, MAP_DRAW_TIMEOUT_MS))
    await openWorkspacePanel(app.page, 'tracking')
    const notice = app.page.getByTestId('breadcrumb-display-summary')
    const shown = await notice.waitFor({ timeout: 60_000 }).then(() => true, () => false)
    const status = shown ? await notice.innerText()
      : await app.page.getByTestId('ws-tracking-panel').innerText({ timeout: 2_000 }).catch(() => 'No Tracking panel')
    await app.shot('trail-status')
    expectProduct(shown && disclosesLongTrailError(status),
      `Expected 5,000 of 25,000 fixes with error above 25 m. Tracking showed: ${status.slice(0, 300)}`)
    await shotAfter(app, 'walking-bends', verifyWholeTrailDrawn(app.page, walk, {
      step: 'Walking switchbacks', names, layers: 'trail', toleranceMetres: 25,
      ui: { ...WHOLE_TRAIL_UI, trailLayerPattern: '^tracking-breadcrumbs-line$' },
    }))
    return 'Live line alone covers the walking bends after reload, and Tracking discloses simplification [SAR-FIELD-007].'
  } finally {
    await app.stop()
  }
}

/** Check a real pair of SQLite fixes, including after switching to dots. */
async function verifySignalGap(app, stored, lineMode) {
  const fixes = [...stored].sort((a, b) => a.time - b.time)
  const i = fixes.findIndex((f, index) => index > 0 && f.time - fixes[index - 1].time >= 20 * 60_000)
  if (i < 1) throw new NotTested('The signal gap fixture has no missing interval.')
  const middle = { lon: (fixes[i].lon + fixes[i - 1].lon) / 2, lat: (fixes[i].lat + fixes[i - 1].lat) / 2 }
  const evaluate = (fn, arg) => boundedEvaluate(app.page, fn, arg, 10_000, 'Signal gap')
  const prior = await evaluate(({ lon, lat }) => {
    const map = window.__SARTRACKER_MAP__
    if (!map) return null
    const view = { center: map.getCenter().toArray(), zoom: map.getZoom() }
    map.jumpTo({ center: [lon, lat], zoom: 16 })
    return view
  }, middle)
  if (!prior) throw new NotTested('No map handle for the signal gap check.')
  const deadline = Date.now() + 30_000
  let observed
  do {
    observed = await evaluate(readTrailGap, middle)
    if (observed && observed.live === lineMode && observed.history === lineMode && !observed.solid) break
    await delay(250)
  } while (Date.now() < deadline)
  await app.shot(lineMode ? 'signal-gap-lines' : 'signal-gap-dots')
  await evaluate(view => { window.__SARTRACKER_MAP__.jumpTo(view) }, prior)
  if (!observed) throw new NotTested('The map did not settle for the signal gap check.')
  expectProduct(observed.live === lineMode && observed.history === lineMode && !observed.solid,
    `Signal gap in ${lineMode ? 'line' : 'dots'} mode: ${JSON.stringify(observed)} [DON-400]`)
}

/** Stored fixes and device names of the seeded field-shape mission. */
function storedTrail(profile) {
  return withStore(profile, (db) => {
    const mission = db.prepare('SELECT id FROM missions WHERE name = ? ORDER BY rowid DESC LIMIT 1').get(FIELD_SHAPE_MISSION_NAME)
    if (mission === undefined) throw new NotTested('The field-shape mission is not in the seeded profile.')
    const names = Object.fromEntries(db.prepare('SELECT device_id, name FROM devices WHERE mission_id = ?').raw().all(mission.id))
    const stored = db.prepare("SELECT device_id, lat, lon, timestamp FROM positions WHERE mission_id = ? AND timestamp_source = 'fix'")
      .raw().all(mission.id)
      .map(([deviceId, lat, lon, timestamp]) => ({ deviceId: String(deviceId), lat: Number(lat), lon: Number(lon), time: Date.parse(timestamp) }))
    return { stored, names }
  })
}

/**
 * Waits for a dots page whose status differs from `previous`; fails with the
 * operator-visible message if the dots cannot be shown.
 */
async function waitForDotPage(page, previous) {
  const deadline = Date.now() + DOTS_READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const unavailable = page.getByTestId(WHOLE_TRAIL_UI.dotsUnavailable)
    if (await unavailable.isVisible().catch(() => false)) {
      expectProduct(false, `Breadcrumb dots could not be shown: "${(await unavailable.innerText().catch(() => '')).trim()}" [DON-338]`)
    }
    const summary = page.getByTestId(WHOLE_TRAIL_UI.dotsSummary)
    const text = (await summary.innerText({ timeout: 1000 }).catch(() => '')).replace(/\s+/gu, ' ').trim()
    if (text !== '' && text !== previous) return text
    await delay(1000)
  }
  expectProduct(false, `No Breadcrumb dots page was shown within ${DOTS_READY_TIMEOUT_MS / 1000} s${previous === null ? '' : ` after Earlier (still "${previous}")`} [DON-338]`)
  return ''
}

/** The coverage panel's visible text, for a FAIL row. */
async function panelText(page) {
  return (await page.getByTestId(WHOLE_TRAIL_UI.coveragePanel).innerText({ timeout: 2000 }).catch(() => '(no coverage panel shown)'))
    .replace(/\s+/gu, ' ').trim().slice(0, 240)
}

/** Saves a screenshot once `check` settles (pass or fail), so a FAIL row has its picture. */
async function shotAfter(app, name, check) {
  try {
    return await check
  } finally {
    await app.shot(name).catch(() => undefined)
  }
}
