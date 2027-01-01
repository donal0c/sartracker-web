/**
 * Operator workflows on the packaged app: coordinates, markers with
 * attachments, GPX import, replay and basemaps, the encrypted archive (and a
 * quit while it is being written), and settings/support-bundle privacy.
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { delay, launchApp } from '../lib/app.mjs'
import { startMockTraccar } from '../lib/mock-traccar.mjs'
import {
  ARCHIVE_PASSPHRASE,
  archiveMission,
  bodyText,
  closeWorkspace,
  connectProvider,
  finishMission,
  missionPhase,
  openSettingsSection,
  placeMarker,
  resumeIfPrompted,
  returnReplayToLive,
  setSavedTick,
  startMission,
  switchBasemap,
} from '../lib/operator.mjs'
import { moreMenuItem, openMissionReview, openWorkspacePanel } from '../../workspace-panels.mjs'
import { finalizeQuitFindings, readFinalizeQuitState } from '../lib/finalize-quit.mjs'
import { expectProduct, NotTested } from '../lib/results.mjs'
import { seedLivedInProfile } from '../lib/lived-in.mjs'
import { withStore } from '../lib/store.mjs'

/** A 2x2 PNG used as a marker photo. */
const PHOTO = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
  'base64',
)

/** Three existing tracks plus 42 new files should still show 45 on the final page. */
async function checkGpxPageTotals(app, watchDirectory) {
  const page = app.page
  for (let index = 0; index < 42; index++) {
    const lat = (51.98 + index * 0.0001).toFixed(5)
    await writeFile(path.join(watchDirectory, `walk-${index}.gpx`),
      `<gpx version="1.1"><trk><trkseg><trkpt lat="${lat}" lon="-9.7"/><trkpt lat="${lat}" lon="-9.71"/></trkseg></trk></gpx>`)
  }
  await page.getByTestId('gpx-rescan-watches').click()
  const summary = page.getByTestId('gpx-import-summary')
  const first = await summary.filter({ hasText: /45 active tracks.*Page 1 · 25 tracks on this page/u })
    .waitFor({ timeout: 45_000 }).then(() => true, () => false)
  expectProduct(first, `Expected 45 active GPX tracks, 25 on page one. Saw "${await summary.innerText()}" [DON-533].`)
  await page.getByTestId('gpx-import-next-page').click()
  const last = await summary.filter({ hasText: /45 active tracks.*Page 2 · 20 tracks on this page/u })
    .waitFor({ timeout: 10_000 }).then(() => true, () => false)
  await summary.scrollIntoViewIfNeeded()
  await app.shot('gpx-counts-final-page')
  expectProduct(last, `Expected 45 active GPX tracks, 20 on page two. Saw "${await summary.innerText()}" [DON-533].`)
  const colours = await page.locator('[data-testid^="gpx-import-color-"][data-testid$="-hex"]').evaluateAll(
    inputs => inputs.map(input => input.value))
  expectProduct(colours.length === 20 && colours.every(value => value === '#FF0000'),
    'Expected 20 red GPX tracks on the final page [DON-533].')
}

/** Writes a 30-point timed GPX track near the mock provider's area. */
async function writeGpx(file) {
  const start = Date.now() - 30 * 60_000
  const points = Array.from({ length: 30 }, (_, index) =>
    `<trkpt lat="${(51.97 + index * 0.0002).toFixed(6)}" lon="${(-9.7 + index * 0.0002).toFixed(6)}">`
      + `<time>${new Date(start + index * 60_000).toISOString()}</time></trkpt>`)
  await writeFile(file, `<?xml version="1.0"?><gpx version="1.1" creator="team-smoke"><trk><name>Smoke walk</name><trkseg>${points.join('')}</trkseg></trk></gpx>`)
}

/**
 * After a relaunch, requires the saved watch to be listed with the resumed
 * line, the file dropped while the app was closed to import, and a file
 * dropped now to import on the next periodic scan [DON-337]. Returns findings.
 */
async function checkWatchResumedAfterRelaunch(app, profile, missionId, watchDirectory, beforeRelaunchFile) {
  const findings = []
  const importedPaths = () => withStore(profile, (db) => db.prepare(
    'SELECT source_path FROM gpx_track_imports WHERE mission_id = ? AND retired_at IS NULL',
  ).all(missionId).map((row) => row.source_path))
  const waitForImport = async (file, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (importedPaths().includes(file)) return true
      await delay(1000)
    }
    return false
  }
  const summary = await app.page.getByTestId('gpx-import-summary').innerText().catch(() => '')
  const watchList = await app.page.getByTestId('gpx-watch-list').innerText().catch(() => '')
  const notice = await app.page.getByTestId('gpx-watch-notice').innerText().catch(() => '')
  if (!/1 watched/u.test(summary) || !watchList.includes(watchDirectory)) {
    findings.push(`the watched folder was forgotten after a restart: summary "${summary}" (DON-337)`)
  }
  if (!/Resumed watching 1 folder/u.test(notice)) findings.push(`no "Resumed watching" line after a restart: "${notice}" (DON-337)`)
  if (!await waitForImport(beforeRelaunchFile, 20_000)) {
    findings.push('a GPX file dropped into the watched folder while the app was closed was not imported after the restart (DON-337)')
  }
  const afterRelaunchFile = path.join(watchDirectory, 'dropped-after-restart.gpx')
  await writeGpx(afterRelaunchFile)
  // The watch rescans every 30 s.
  if (!await waitForImport(afterRelaunchFile, 45_000)) {
    findings.push('a GPX file dropped into the watched folder after the restart was not imported within 45 s (DON-337)')
  }
  await app.shot('gpx-watch-resumed')
  return findings
}

/**
 * Counts drawn segments of imported GPX tracks after centring on the smoke
 * walk, so "on the map" means rendered, not only stored [DON-319]. A missing
 * map handle is a tool error, not a product result.
 */
async function drawnGpxSegments(page, importId) {
  // Count only the given import when named: the DON-337 watch imports more
  // copies of the same walk, which must not stand in for it [DON-319].
  const count = () => page.evaluate((onlyImportId) => {
    const map = window.__SARTRACKER_MAP__
    if (map === undefined) throw new Error('The map handle is not available; GPX drawing cannot be checked.')
    if (map.getLayer('mission-gpx-imports-line') === undefined) return 0
    return map.queryRenderedFeatures({ layers: ['mission-gpx-imports-line'] })
      .filter((feature) => onlyImportId === undefined || feature.properties?.gpxImportId === onlyImportId).length
  }, importId)
  await page.evaluate(() => window.__SARTRACKER_MAP__?.jumpTo({ center: [-9.6971, 51.9729], zoom: 14 }))
  let drawn = 0
  for (let attempt = 0; attempt < 10 && drawn === 0; attempt += 1) {
    await delay(1000)
    drawn = await count()
  }
  return drawn
}

// A graceful quit drains or cancels the archive; it must not hang the operator.
const FINALIZE_QUIT_BUDGET_MS = 60_000

/**
 * Waits until the store shows the finalize was admitted (its fence, an archive
 * row, or the finalized status), so the quit lands while it is in flight.
 * Returns how long that took, or null when it never showed.
 */
async function waitForFinalizeAdmission(profile, missionName, timeoutMs = 15_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const admitted = withStore(profile, (db) => {
      const mission = db.prepare('SELECT id, status FROM missions WHERE name = ? ORDER BY rowid DESC LIMIT 1').get(missionName)
      if (mission === undefined) return false
      return mission.status === 'finalized'
        || db.prepare('SELECT 1 FROM mission_finalization_fences WHERE mission_id = ?').get(mission.id) !== undefined
        || db.prepare('SELECT 1 FROM mission_archives WHERE mission_id = ?').get(mission.id) !== undefined
    })
    if (admitted) return Date.now() - startedAt
    await delay(25)
  }
  return null
}

/**
 * One quit-during-finalize round on `profile` [DON-332]: finish a mission,
 * press Archive & Lock, quit gracefully, then relaunch, retry if needed and
 * reopen the archive. Returns the path taken and every finding.
 */
async function quitDuringFinalizeRound(ctx, profile, { label, waitForAdmission }) {
  const mission = `Quit Finalize ${label}`
  let app = await launchApp(ctx, { profile, label: `quit-finalize-${label}-1` })
  await resumeIfPrompted(app.page, 5_000)
  await startMission(app.page, mission, [])
  await placeMarker(app.page, { name: `Quit IPP ${label}`, x: 600, y: 400 })
  await finishMission(app.page)
  await archiveMission(app.page)
  let timing = 'quit on the click'
  if (waitForAdmission) {
    const admittedMs = await waitForFinalizeAdmission(profile, mission)
    if (admittedMs === null) {
      throw new NotTested('The finalize request never appeared in the store, so the quit could not be timed against it.')
    }
    timing = `quit ${admittedMs} ms after admission`
  }
  const quitAt = Date.now()
  process.kill(app.pid, 'SIGTERM')
  const exitCode = await Promise.race([app.exited, delay(FINALIZE_QUIT_BUDGET_MS).then(() => 'timeout')])
  const quitMs = Date.now() - quitAt
  await app.kill()
  expectProduct(exitCode !== 'timeout',
    `${label}: the app was still running ${FINALIZE_QUIT_BUDGET_MS / 1000} s after a graceful quit during finalize.`)
  timing += `, exited in ${quitMs} ms`

  const afterQuit = readFinalizeQuitState(profile, mission)
  const interrupted = afterQuit.status === 'finished'
  const findings = finalizeQuitFindings(afterQuit, 'after-quit')
  if (exitCode !== 0) findings.push(`the graceful quit exited with code ${exitCode}`)

  app = await launchApp(ctx, { profile, label: `quit-finalize-${label}-2-relaunch` })
  const crashState = await app.page.evaluate(() => window.sartrackerElectron.readCrashRecoveryState())
  if (crashState?.uncleanShutdown === true) findings.push('the graceful quit was recorded as an unexpected shutdown')
  if (interrupted) {
    await archiveMission(app.page)
    const archived = await app.page.getByText(/Mission archived to/).first()
      .waitFor({ timeout: 120_000 }).then(() => true, () => false)
    await app.shot('retried')
    if (!archived) findings.push(`the retried finalize did not complete: ${(await bodyText(app.page)).slice(0, 200)}`)
  }
  const archiveId = withStore(profile, (db) => db.prepare(
    'SELECT a.id FROM mission_archives a JOIN missions m ON m.id = a.mission_id WHERE m.name = ? ORDER BY a.rowid DESC LIMIT 1',
  ).get(mission)?.id)
  if (archiveId === undefined) {
    findings.push('no archive row was stored')
  } else {
    await openMissionReview(app.page)
    await delay(1500)
    await app.page.getByTestId(`archive-review-select-${archiveId}`).click({ timeout: 15_000 })
    await app.page.getByTestId('archive-review-secret').fill(ARCHIVE_PASSPHRASE)
    await app.page.getByTestId('archive-review-open').click()
    const reopened = await app.page.getByTestId('mission-review-archive-banner')
      .waitFor({ timeout: 60_000 }).then(() => true, () => false)
    await app.shot('reopened')
    if (!reopened) findings.push('the archive did not reopen with its passphrase')
  }
  await app.stop()
  findings.push(...finalizeQuitFindings(readFinalizeQuitState(profile, mission), 'after-retry'))
  return {
    label,
    interrupted,
    path: interrupted ? 'left finished, retried to finalized' : 'finalized during shutdown',
    timing,
    findings,
  }
}

/** Lists files under a directory with their size, newest first. */
async function filesUnder(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const full = path.join(entry.parentPath ?? entry.path, entry.name)
    out.push({ full, mtime: (await stat(full)).mtimeMs })
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

export default [
  {
    check: 'Coordinate conversion and rejection',
    id: 'coordinates',
    async run(ctx) {
      const app = await launchApp(ctx, {
        profile: path.join(ctx.runDir, 'profile'), label: 'coordinates',
        env: { SARTRACKER_ELECTRON_BLOCK_NETWORK: '1' },
      })
      const t = (id) => app.page.getByTestId(id)
      await t('open-coordinate-converter').click()
      await delay(500)
      const convert = async () => {
        await t('coordinate-convert-btn').click()
        await delay(300)
      }
      const resultOf = async (id) => (await t(id).count()) === 0 ? null : (await t(id).innerText()).replace(/\s+/gu, ' ')
      await t('coordinate-mode-dd').click()
      await t('coordinate-input-latitude').fill('52.179337')
      await t('coordinate-input-longitude').fill('-9.464944')
      await convert()
      const ddToIg = await resultOf('coordinate-result-ig')
      expectProduct(ddToIg?.includes('Q 99842 04015'), `52.179337, -9.464944 converted to ${ddToIg}, expected Q 99842 04015.`)
      await t('coordinate-input-latitude').fill('95')
      await convert()
      expectProduct(await resultOf('coordinate-result-ig') === null, 'Latitude 95 produced a result instead of an error.')
      await t('coordinate-mode-ig').click()
      await t('coordinate-input-irish-grid-ref').fill('Q 99842 04015')
      await convert()
      const igToDd = await resultOf('coordinate-result-dd')
      expectProduct(/52\.1793/.test(igToDd ?? '') && /-?9\.4649/.test(igToDd ?? ''), `Q 99842 04015 converted to ${igToDd}.`)
      await t('coordinate-input-irish-grid-ref').fill('V 80 84')
      await convert()
      const short = await resultOf('coordinate-result-ig')
      expectProduct(short?.includes('V 80500 84500'), `V 80 84 converted to ${short}, expected V 80500 84500.`)
      // Team-reported paths (DON-86/128): a DD pair pasted into one field, and DMS.
      await t('coordinate-mode-dd').click()
      await t('coordinate-input-latitude').fill('52.004677 -9.748060')
      await t('coordinate-input-longitude').fill('')
      await convert()
      const pasted = await resultOf('coordinate-result-ig')
      expectProduct(pasted?.includes('V 80009 85011'), `Pasted DD pair converted to ${pasted}, expected V 80009 85011.`)
      await t('coordinate-mode-dms').click()
      await t('coordinate-input-dms-latitude').fill('52°10\'45.613"N 9°27\'53.798"W')
      await t('coordinate-input-dms-longitude').fill('')
      await convert()
      const dms = await resultOf('coordinate-result-ig')
      expectProduct(dms?.includes('Q 99842 04015'), `DMS pair converted to ${dms}, expected Q 99842 04015.`)
      await t('coordinate-mode-ig').click()
      const rejected = []
      for (const bad of ['I 12345 67890', 'hello', 'V 1234 567']) {
        await t('coordinate-input-irish-grid-ref').fill(bad)
        await convert()
        expectProduct(await resultOf('coordinate-result-dd') === null, `"${bad}" produced a result instead of an error.`)
        rejected.push(bad)
      }
      await app.shot('rejections')
      // DON-403: exercise the installed IPC boundary without keys or online requests.
      await t('coordinate-mode-w3w').click()
      await t('coordinate-input-w3w').fill('only.two')
      await t('what3words-lookup').click()
      await t('what3words-status').filter({ hasText: 'Check the three words' }).waitFor()
      expectProduct(await resultOf('coordinate-result-dd') === null && await resultOf('what3words-confirm') === null &&
        await resultOf('what3words-preview') === null,
        'An invalid address kept a previous conversion or map action.')
      const converter = t('coordinate-converter-dialog')
      await converter.getByRole('button', { name: 'Close', exact: true }).click()
      await converter.waitFor({ state: 'hidden' })
      await t('open-settings-workspace').click()
      await openSettingsSection(app.page, 'mapping')
      const key = t('what3words-key')
      expectProduct(await key.getAttribute('type') === 'password', 'The what3words key is not masked.')
      await key.fill('synthetic-only')
      await app.page.getByRole('button', { name: 'Use until quit' }).click()
      const clear = app.page.getByRole('button', { name: 'Clear temporary key' })
      await clear.waitFor()
      expectProduct(await key.inputValue() === '', 'The key field did not clear.')
      await app.page.getByRole('button', { name: 'Test active key online' }).click()
      await app.page.getByText('Could not reach what3words.', { exact: false }).waitFor()
      await clear.click()
      await clear.waitFor({ state: 'detached' })
      await app.page.getByText('Temporary key cleared.', { exact: false }).waitFor()
      await app.stop()
      return `DD↔IG round trip (Q 99842 04015); pasted DD pair → V 80009 85011; DMS pair → Q 99842 04015; V 80 84 → V 80500 84500; rejected latitude 95, ${rejected.map((v) => `"${v}"`).join(', ')}. what3words rejected malformed input without a preview, masked and cleared synthetic entry, reported blocked network and cleared the temporary key.`
    },
  },
  {
    check: 'Markers, attachments and GPX import',
    id: 'markers-gpx',
    manualSteps: [
      'Marker at GR [DON-393]: enter V 83219 81074, save a named marker, reopen it and confirm the last digits are 81074. Restart the installed app, resume and reopen the same marker. Confirm 81074 again. In the coordinate converter, use V 80 84 and Create Marker Here; save and reopen the marker and confirm it shows V 80 84.',
      'Import through the native file picker and verify all 30 GPX points and the marker attachment are shown.',
      'In a fresh synthetic mission, select 45 distinct GPX files in Import Files. Check the file receipt, 45 active tracks, pages of 25 and 20, and red lines. Change one colour, update that file in a watch and confirm the colour survives [DON-533].',
      'After relaunch, open the Rucksack with photo marker and select Open attachment. Check that the default viewer shows the synthetic photo. Close the viewer, move aside only the disposable profile’s saved copy, and retry. The marker must say that the saved file is missing. Put the file back and verify it opens again [DON-394].',
      'In the disposable synthetic profile only, close the viewer and keep the saved photo separately. Put a copy in its place with one byte changed after the PNG header and the same file size. Try Open attachment from the marker and Mission Review. Both must warn about alteration or damage without launching the viewer. Return the unchanged synthetic photo and verify both open it [DON-460].',
      'Check the GPX track is drawn straight after Import Files and after a watched-folder scan, without a relaunch (the smoke imports through the store bridge, so it checks the draw only after a relaunch) [DON-319].',
      'Add a watch with Tools → GPX Tracks → Watch Folder (native picker), restart, and check the folder is still listed with the "Resumed watching" line (the smoke saves the watch through the bridge) [DON-337].',
    ],
    async run(ctx) {
      const profile = path.join(ctx.runDir, 'profile')
      const photo = path.join(ctx.runDir, 'evidence-photo.png')
      // The import bridge only accepts app-owned or operator-picked paths; the
      // profile's gpx-inbox is app-owned.
      const gpx = path.join(profile, 'gpx-inbox', 'smoke-walk.gpx')
      await writeFile(photo, PHOTO)
      await mkdir(path.dirname(gpx), { recursive: true })
      await writeGpx(gpx)
      const livedIn = await seedLivedInProfile(ctx, profile)
      let app = await launchApp(ctx, { profile, label: 'markers-gpx' })
      await startMission(app.page, 'Markers Smoke', [])
      await placeMarker(app.page, { name: 'Smoke IPP', x: 600, y: 400 })
      await placeMarker(app.page, { name: 'Rucksack with photo', x: 380, y: 300, type: 'clue', attachment: photo })
      const imported = await app.page.evaluate(async (file) => {
        const store = window.sartrackerElectron.missionStore
        const mission = await store.getActiveMission()
        return store.importGpxEvidencePaths({ missionId: mission.id, paths: [file] })
      }, gpx)
      await delay(3000)
      await app.shot('markers-gpx')
      expectProduct(imported?.imports?.length === 1 && imported.failures?.length === 0,
        `GPX import returned ${JSON.stringify(imported).slice(0, 200)}.`)

      // DON-337: a watched folder must survive a clean restart and keep importing.
      // The native folder picker cannot be driven, so the watch is saved through
      // the same bridge call the renderer makes; the profile folder is app-owned.
      const watchDirectory = path.join(profile, 'gpx-watch')
      await mkdir(watchDirectory, { recursive: true })
      const savedWatch = await app.page.evaluate(async (directory) => {
        const mission = await window.sartrackerElectron.missionStore.getActiveMission()
        await window.sartrackerElectron.saveWatchedGpxFolders({ missionId: mission.id, paths: [directory] })
        return { missionId: mission.id, saved: await window.sartrackerElectron.loadWatchedGpxFolders(mission.id) }
      }, watchDirectory)
      expectProduct(savedWatch.saved?.paths?.[0] === watchDirectory,
        `The watched folder was not saved: ${JSON.stringify(savedWatch.saved).slice(0, 200)}.`)
      const beforeRelaunchFile = path.join(watchDirectory, 'dropped-while-closed.gpx')

      // DON-319: the store bridge bypasses the renderer's GPX runtime, which is
      // what refreshes the panel and map after Import Files or a watched-folder
      // scan (no dialog override exists to drive those). So the draw is
      // checked from a relaunch, which loads what the store holds: drawn,
      // drawn after a basemap switch, hidden in Layers described as hidden,
      // and "Show on map" draws it again. The in-session draw is a hand check.
      const findings = []
      const importId = imported?.imports?.[0]?.id
      await app.stop()
      await writeGpx(beforeRelaunchFile)
      app = await launchApp(ctx, { profile, label: 'markers-gpx-relaunch' })
      await resumeIfPrompted(app.page, 15_000)
      await openWorkspacePanel(app.page, 'tools')
      await delay(1500)
      await app.shot('markers-gpx-relaunch')
      const watchFindings = await checkWatchResumedAfterRelaunch(app, profile, savedWatch.missionId, watchDirectory, beforeRelaunchFile)
      findings.push(...watchFindings)
      if (await drawnGpxSegments(app.page, importId) === 0) findings.push('the imported GPX track was not drawn after a relaunch (DON-319)')
      const basemap = await switchBasemap(app.page)
      if (await drawnGpxSegments(app.page, importId) === 0) findings.push(`the GPX track was not drawn after switching the basemap to ${basemap} (DON-319)`)
      await openWorkspacePanel(app.page, 'layers')
      // The map changes only once the hide is saved (DON-406): click, then wait
      // for the saved state (tick off, no save under way) before reading the map.
      const gpxHidden = await setSavedTick(app.page.getByTestId('layer-visibility-group-gpx-tracks'), false)
      if (!gpxHidden.ok) findings.push(`hiding GPX Tracks in Layers: ${gpxHidden.reason} (DON-406)`)
      const hiddenDrawn = await drawnGpxSegments(app.page)
      await openWorkspacePanel(app.page, 'tools')
      await delay(1500)
      const summary = await app.page.getByTestId('gpx-import-summary').innerText().catch(() => '')
      const trackState = await app.page.getByTestId(`gpx-map-visibility-${importId}`).innerText().catch(() => '')
      await app.shot('gpx-hidden-hint')
      if (hiddenDrawn !== 0) findings.push('hiding GPX Tracks in Layers left the track drawn')
      if (!/hidden in Layers/iu.test(summary) || !/hidden on map/iu.test(trackState)) {
        findings.push(`a GPX track hidden in Layers was not described as hidden: summary "${summary}", track "${trackState}" (DON-319)`)
      }
      await app.page.getByTestId(`gpx-show-on-map-${importId}`).click()
      if (await drawnGpxSegments(app.page, importId) === 0) findings.push('"Show on map" did not draw the hidden GPX track again (DON-319)')
      if (findings.length === 0) await checkGpxPageTotals(app, watchDirectory)
      await app.stop()
      expectProduct(findings.length === 0, `${findings.join('; ')}.`)
      const markers = withStore(profile, (db) => db.prepare('SELECT name FROM markers').all().map((row) => row.name))
      expectProduct(markers.includes('Smoke IPP') && markers.includes('Rucksack with photo'), `Stored markers: ${markers.join(', ')}.`)
      const photoHash = createHash('sha256').update(PHOTO).digest('hex')
      let attachmentMatch = false
      for (const file of await filesUnder(profile)) {
        if (file.full === photo || file.full === gpx) continue
        const bytes = await readFile(file.full).catch(() => null)
        if (bytes !== null && bytes.length === PHOTO.length && createHash('sha256').update(bytes).digest('hex') === photoHash) {
          attachmentMatch = true
          break
        }
      }
      expectProduct(attachmentMatch, 'No byte-identical copy of the attached photo was stored in the profile.')
      return `On a ${livedIn}: 2 markers stored; photo attachment stored byte-identical; GPX (30 timed points) imported via the app's import bridge, `
        + 'drawn after a relaunch and after a basemap switch; hidden in Layers it was described as hidden and "Show on map" drew it again. '
        + 'A watched folder saved before a clean restart was still listed and "Resumed watching" after it; a file dropped while closed and one dropped after the relaunch both imported [DON-337]. '
        + 'With 45 active tracks, the two pages showed 25 and 20 respectively, all 20 on the final page red [DON-533]. '
        + 'Not automated: the draw straight after Import Files or a watched-folder scan (the bridge import bypasses the renderer\'s GPX runtime) and the native file picker; check both by hand.'
    },
  },
  {
    check: 'Replay, basemaps and layers',
    id: 'replay-basemaps',
    manualSteps: [
      'Inspect the basemap screenshots for rendered tiles; verify layer toggles and the reconstructed replay on the map.',
      'Map scale [DON-339]: on online Discovery Topo, map flat (not tilted or rotated), compare the distance marked on the scale bar with a known 1 km grid interval near the map centre. Record NOT TESTED if Discovery Topo or its grid is unavailable.',
      'Search Areas one at a time [DON-406]: draw three search areas, then in Layers untick Search Areas (none drawn), tick one area (only that area drawn, Search Areas shows a dash), and tick Search Areas again (all three drawn). Then untick Search Areas and draw a fourth area: once saved it is drawn on its own, and Search Areas shows a dash.',
    ],
    async run(ctx) {
      const mock = await startMockTraccar()
      ctx.cleanups.push(() => mock.close())
      const profile = path.join(ctx.runDir, 'profile')
      const livedIn = await seedLivedInProfile(ctx, profile, { providerUrl: mock.url })
      const app = await launchApp(ctx, { profile, label: 'replay-basemaps' })
      const t = (id) => app.page.getByTestId(id)
      await connectProvider(app.page, mock.url)
      await startMission(app.page, 'Replay Smoke', ['Walker Alpha', 'Walker Bravo'])
      await delay(150_000)
      await openMissionReview(app.page)
      await delay(1200)
      await app.page.getByRole('button', { name: 'Replay', exact: true }).click()
      await delay(1500)
      const when = new Date(Date.now() - 60_000)
      const pad = (n) => String(n).padStart(2, '0')
      await t('mission-replay-time').fill(`${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}T${pad(when.getHours())}:${pad(when.getMinutes())}`)
      await t('mission-replay-seek').click()
      await delay(6000)
      const state = (await t('mission-replay-reconstructed-state').innerText().catch(() => '')).replace(/\s+/gu, ' ')
      const replayError = await t('mission-replay-error').innerText().catch(() => null)
      await app.shot('replay')
      const leftReplay = await returnReplayToLive(app.page)
      await closeWorkspace(app.page)
      const phase = await missionPhase(app.page)
      expectProduct(replayError === null && state !== '', `Replay did not reconstruct state: ${replayError ?? 'empty state'}.`)
      expectProduct(leftReplay === 'live', `Return to Live / now did not bring back the live map context (${leftReplay}).`)
      expectProduct(/ACTIVE/i.test(phase), `Live mission became ${phase} after replay.`)
      const basemaps = []
      for (const name of ['ESRI Satellite', 'OpenStreetMap', 'ESRI World Topo', 'OpenTopoMap']) {
        await t('basemap-menu-toggle').click()
        await delay(400)
        await app.page.getByText(name, { exact: true }).last().click()
        await delay(3500)
        const label = (await t('basemap-menu-toggle').innerText()).replace(/\s+/gu, ' ')
        expectProduct(label.includes(name), `Selecting ${name} left the basemap as ${label}.`)
        basemaps.push(name)
        await app.shot(`basemap-${name.replace(/ /gu, '-')}`)
      }
      await app.stop()
      return `On a ${livedIn}: replay reconstructed state 1 min back; live mission stayed ${phase}; basemaps ${basemaps.join(', ')} selected (review screenshots for tiles).`
    },
  },
  {
    check: 'Encrypted archive create and reopen',
    id: 'archive',
    async run(ctx) {
      const profile = path.join(ctx.runDir, 'profile')
      let app = await launchApp(ctx, { profile, label: 'archive-1' })
      const t = (id) => app.page.getByTestId(id)
      await startMission(app.page, 'Archive Smoke', [])
      await placeMarker(app.page, { name: 'Archive IPP', x: 600, y: 400 })
      await finishMission(app.page)
      await archiveMission(app.page)
      const archived = await app.page.getByText(/Mission archived to/).first()
        .waitFor({ timeout: 120_000 }).then(() => true, () => false)
      await app.shot('archived')
      expectProduct(archived, `Archive did not complete: ${(await bodyText(app.page)).slice(0, 200)}`)
      await app.stop()
      app = await launchApp(ctx, { profile, label: 'archive-2-reopen' })
      await openMissionReview(app.page)
      await delay(1500)
      await app.page.locator('[data-testid^=archive-review-select-]').first().click()
      await app.page.getByTestId('archive-review-secret').fill('Wrong-Passphrase-123!')
      await app.page.getByTestId('archive-review-open').click()
      await delay(6000)
      const wrongOpened = (await app.page.getByTestId('mission-review-archive-banner').count()) > 0
      await app.shot('wrong-passphrase')
      await app.page.getByTestId('archive-review-secret').fill(ARCHIVE_PASSPHRASE)
      await app.page.getByTestId('archive-review-open').click()
      const opened = await app.page.getByTestId('mission-review-archive-banner')
        .waitFor({ timeout: 60_000 }).then(() => true, () => false)
      await app.shot('reopened')
      await app.stop()
      expectProduct(!wrongOpened, 'The archive opened with a wrong passphrase.')
      expectProduct(opened, 'The archive did not reopen with the correct passphrase after restart.')
      return 'Finished, archived with passphrase and recovery code, restarted, reopened read-only; wrong passphrase refused.'
    },
  },
  {
    check: 'Encrypted archive create and reopen',
    id: 'quit-during-finalize',
    async run(ctx) {
      // The operator quits while Archive & Lock is running [DON-332]: once on
      // the click itself and once just after the store admitted the finalize.
      // Shutdown may let it finish or leave it to retry; either is safe only if
      // the store, mirror and archive files say so.
      const profile = path.join(ctx.runDir, 'profile')
      const outcomes = []
      for (const round of [{ label: 'on-click', waitForAdmission: false }, { label: 'after-admission', waitForAdmission: true }]) {
        outcomes.push(await quitDuringFinalizeRound(ctx, profile, round))
      }
      const findings = outcomes.flatMap((outcome) => outcome.findings.map((finding) => `${outcome.label}: ${finding}`))
      const summary = outcomes.map((outcome) => `${outcome.label} ${outcome.path} (${outcome.timing})`).join('; ')
      expectProduct(findings.length === 0, `${findings.join('; ')}. Rounds: ${summary}.`)
      const retried = outcomes.some((outcome) => outcome.interrupted) ? 'interrupted finalizes retried to finalized; ' : ''
      return `Graceful quit during finalize, ${summary}: no false archive-failed audit, no custody recovery, `
        + 'intact backup mirror and no backup temporaries after each quit; relaunch reported no crash; '
        + `${retried}nothing left staged or fenced; each archive reopened with its passphrase.`
    },
  },
  {
    check: 'Settings, secrets and support bundle',
    id: 'settings-support',
    async run(ctx) {
      const mock = await startMockTraccar()
      ctx.cleanups.push(() => mock.close())
      const profile = path.join(ctx.runDir, 'profile')
      let app = await launchApp(ctx, { profile, label: 'settings-1' })
      await connectProvider(app.page, mock.url)
      await app.stop()
      app = await launchApp(ctx, { profile, label: 'settings-2' })
      const t = (id) => app.page.getByTestId(id)
      await t('open-settings-workspace').click()
      await delay(800)
      const url = await t('settings-provider-url').inputValue()
      const secretShown = await t('settings-provider-secret').inputValue()
      await closeWorkspace(app.page)
      const exportStarted = Date.now()
      await (await moreMenuItem(app.page, 'open-diagnostics-workspace')).click()
      await delay(1500)
      await t('diagnostics-export-support-bundle').first().click()
      await delay(4000)
      await app.shot('support-bundle')
      await app.stop()
      expectProduct(url === mock.url, `Provider URL after restart is "${url}", expected ${mock.url}.`)
      expectProduct(secretShown === '', 'The stored secret was echoed into the Settings field.')
      const bundle = (await filesUnder(profile)).find((file) => file.mtime >= exportStarted - 1000 && /support/i.test(path.basename(file.full)))
      expectProduct(bundle !== undefined, 'No support bundle file was written.')
      const content = await readFile(bundle.full, 'utf8')
      const leaks = ['smoke-password', os.homedir(), os.userInfo().username === '' ? null : `/${os.userInfo().username}/`]
        .filter((needle) => needle !== null && content.includes(needle))
      expectProduct(leaks.length === 0, `Support bundle contains: ${leaks.join(', ')}.`)
      return `Provider settings persisted; secret field empty after restart; support bundle ${path.basename(bundle.full)} has no secret, home path or username.`
    },
  },
]
