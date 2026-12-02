/**
 * Tracking truth: with a real-time mock provider, every stored fix equals what
 * the provider served, the mission survives every interruption gap-free, and a
 * provider outage is visible and backfilled. The tracking row also starts a
 * mission with a 48 h lookback against known provider history (DON-291); it
 * cannot pass unless both parts ran. Lifecycle, outage and controls also
 * require fixes to keep arriving WHILE each event or control is in effect,
 * because backfill makes a stopped recording look complete afterwards
 * (DON-299 classes 2-3) [DON-315, DON-316].
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { delay, launchApp } from '../lib/app.mjs'
import { LOOKBACK_HOURS, startHistoryTraccar } from '../lib/history-traccar.mjs'
import { LIVE_LAG_LIMIT_STEPS, waitForStoredIds, watchLiveRecording } from '../lib/live-recording.mjs'
import { seedLivedInProfile } from '../lib/lived-in.mjs'
import { markerBehindFindings, readMarkerFixes, requireRoadSpeedFixes } from '../lib/marker-fix.mjs'
import { ROAD_DEVICE, startMockTraccar } from '../lib/mock-traccar.mjs'
import {
  addParticipantAfterStart, bodyText, closeWorkspace, connectProvider, missionPhase, openMissionSection, outageWarning,
  resumeIfPrompted, setSavedTick, startMission, startMissionWithLookback, togglePause, trackingStatus as readTrackingStatus,
} from '../lib/operator.mjs'
import { historyLoaded, historySettled, historyStillLoading, noEarlierHistoryAsked } from '../lib/history-status.mjs'
import { expectProduct, NotTested } from '../lib/results.mjs'
import { openMissionReview, openWorkspacePanel } from '../../workspace-panels.mjs'
import { missionFixes } from '../lib/store.mjs'

const WALKERS = ['Walker Alpha', 'Walker Bravo']
const PARTICIPANTS = [...WALKERS, 'Stationary Charlie']
/** Mock device ids of the walkers. */
const WALKERS_IDS = [1, 2]
/** Provider device id to display name, for volunteer-readable findings. */
const MOCK_NAMES = [[1, 'Walker Alpha'], [2, 'Walker Bravo'], [3, 'Stationary Charlie']]

/**
 * Compares stored fixes with the provider and, for walking devices, requires
 * contiguous indices ending close to the provider's latest fix.
 *
 * @returns {{fixes: number, perDevice: Record<number, {first: number, last: number, missing: number[]}>}}
 */
export function verifyFixes(mock, fixes, { firstExpectedIndex, firstExpectedByDevice = { 1: firstExpectedIndex, 2: firstExpectedIndex }, requireRecentWithin = 4, preservedFixes = [] } = {}) {
  if ([1, 2].some((device) => !Number.isSafeInteger(firstExpectedByDevice[device]) || firstExpectedByDevice[device] < 0)) {
    throw new Error('An independently captured expected first fix index is required.')
  }
  const mismatches = []
  const byDevice = new Map()
  for (const fix of fixes) {
    const served = mock.fixFor(fix.sourcePositionId)
    if (served === null || served.latitude !== fix.lat || served.longitude !== fix.lon
      || Date.parse(served.fixTime) !== fix.time) {
      mismatches.push(fix.sourcePositionId)
    }
    const device = Math.floor(fix.sourcePositionId / 1_000_000)
    byDevice.set(device, [...(byDevice.get(device) ?? []), fix.sourcePositionId % 1_000_000])
  }
  expectProduct(mismatches.length === 0,
    `${mismatches.length}/${fixes.length} stored fixes differ from the provider (e.g. ${mismatches.slice(0, 3).join(', ')}).`)
  const retained = new Map(fixes.map((fix) => [fix.sourcePositionId, fix]))
  expectProduct(preservedFixes.every((fix) => {
    const after = retained.get(fix.sourcePositionId)
    return after !== undefined && after.lat === fix.lat && after.lon === fix.lon && after.time === fix.time
  }), 'Previously stored fixes were lost or changed across the interruption.')
  const perDevice = {}
  for (const device of [1, 2]) {
    const expectedFirst = firstExpectedByDevice[device]
    const indices = [...new Set(byDevice.get(device) ?? [])].sort((a, b) => a - b)
    expectProduct(indices.length > 0, `No fixes stored for walking device ${device}.`)
    const first = indices[0]
    const last = indices[indices.length - 1]
    const present = new Set(indices)
    const missing = []
    for (let index = expectedFirst; index <= last; index += 1) if (!present.has(index)) missing.push(index)
    expectProduct(missing.length === 0, `Device ${device} has ${missing.length} missing fixes between expected ${expectedFirst} and ${last}.`)
    expectProduct(last >= expectedFirst, `Device ${device} has no eligible mission fixes.`)
    expectProduct(mock.latestIndex() - last <= requireRecentWithin,
      `Device ${device} stopped at fix ${last}; provider is at ${mock.latestIndex()}.`)
    perDevice[device] = { expectedFirst, first, last, missing }
  }
  return { fixes: fixes.length, perDevice }
}

/** Captures eligibility from setup records, never from the surviving fix rows. */
export function participantFirstIndices(mock, missionStart, participants) {
  return Object.fromEntries([1, 2].map((device) => {
    const participant = participants.find((entry) => entry.kind === 'device'
      && entry.traccar_device_id === String(device) && entry.removed_at === null)
    const from = Math.max(Date.parse(missionStart), Date.parse(participant?.effective_from))
    if (!Number.isFinite(from)) throw new Error(`Missing or invalid participant start for walker ${device}.`)
    return [device, mock.firstIndexAtOrAfter(from)]
  }))
}

/**
 * Verifies a lookback mission's stored fixes against the history provider:
 * every row equals a provider fix, nothing predates mission start (checked to
 * the second inside the provider's dense boundary band), unselected devices
 * are absent, and every provider fix from mission start until shortly before
 * the app stopped is present for each expected device.
 *
 * @param {{denseBand: {from: number, to: number}, fixFor: (id: number) => any, fixesBetween: (deviceId: number, from: number, to: number) => any[]}} mock
 * @param {{sourcePositionId: number, lat: number, lon: number, time: number}[]} fixes
 * @param {{missionStart: number, until: number, expectedDevices: number[], excludedDevices: number[], tailToleranceMs?: number}} options
 */
export function verifyLookbackFixes(mock, fixes, { missionStart, until, expectedDevices, excludedDevices, tailToleranceMs = 60_000 }) {
  if (!Number.isFinite(missionStart) || missionStart <= mock.denseBand.from || missionStart >= mock.denseBand.to) {
    throw new Error('Mission start is outside the provider\'s dense boundary band; the window edge cannot be checked to the second.')
  }
  const mismatches = fixes.filter((fix) => {
    const served = mock.fixFor(fix.sourcePositionId)
    return served === null || served.latitude !== fix.lat || served.longitude !== fix.lon || Date.parse(served.fixTime) !== fix.time
  })
  expectProduct(mismatches.length === 0,
    `${mismatches.length}/${fixes.length} stored lookback fixes differ from the provider (e.g. ${mismatches.slice(0, 3).map((fix) => fix.sourcePositionId).join(', ')}).`)
  const repeated = fixes.length - new Set(fixes.map((fix) => fix.sourcePositionId)).size
  expectProduct(repeated === 0, `${repeated} provider fix(es) stored more than once in the mission.`)
  const early = fixes.filter((fix) => fix.time < missionStart)
  expectProduct(early.length === 0, `${early.length} stored fixes predate mission start ${new Date(missionStart).toISOString()}.`)
  const deviceOf = (fix) => Math.floor(fix.sourcePositionId / 1_000_000)
  const leaked = fixes.filter((fix) => excludedDevices.includes(deviceOf(fix)))
  expectProduct(leaked.length === 0, `${leaked.length} fixes stored for a device that was never selected.`)
  const perDevice = {}
  for (const device of expectedDevices) {
    const stored = new Set(fixes.filter((fix) => deviceOf(fix) === device).map((fix) => fix.sourcePositionId))
    const expected = mock.fixesBetween(device, missionStart, until - tailToleranceMs)
    const missing = expected.filter((fix) => !stored.has(fix.id))
    expectProduct(expected.length > 0, `Provider fixture has no in-window history for device ${device}.`)
    expectProduct(missing.length === 0,
      `Device ${device}: ${missing.length}/${expected.length} in-window provider fixes missing (first ${missing[0]?.fixTime}).`)
    perDevice[device] = { stored: stored.size, expected: expected.length, first: expected[0].fixTime }
  }
  return perDevice
}

/** Reads each participant row's history status text. */
async function participantHistoryStatuses(page) {
  await openMissionSection(page, 'participants')
  return page.getByTestId('participant-backfill-status').allInnerTexts()
}

/**
 * Starts a mission 48 h back with known provider history while that history
 * is failing, then shows it complete, exact, visible and preserved on restart.
 */
async function lookbackPhase(ctx) {
  const name = 'Lookback Smoke'
  const mock = await startHistoryTraccar()
  ctx.cleanups.push(() => mock.close())
  mock.setHistoryFailing(true)
  const profile = path.join(ctx.runDir, 'lookback-profile')
  let app = await launchApp(ctx, { profile, label: 'lookback' })
  await connectProvider(app.page, mock.url)
  await startMissionWithLookback(app.page, { name, offsetHours: LOOKBACK_HOURS, devices: ['History Hotel', 'Walker Juliet'] })
  await addParticipantAfterStart(app.page, 'Late Lima', 'mission')
  const missionStart = Date.parse(await app.page.evaluate(async () =>
    (await window.sartrackerElectron.missionStore.getActiveMission())?.start_time))

  // While provider history fails, the incomplete state must be visible.
  await delay(20_000)
  const failingStatuses = await participantHistoryStatuses(app.page)
  await app.shot('lookback-history-failing')
  expectProduct(failingStatuses.length === 3 && failingStatuses.every(historyStillLoading),
    `History outage was not shown as incomplete: ${JSON.stringify(failingStatuses)}.`)

  mock.setHistoryFailing(false)
  const completeBy = Date.now() + 180_000
  let statuses = failingStatuses
  while (Date.now() < completeBy) {
    statuses = await participantHistoryStatuses(app.page)
    if (statuses.length === 3 && statuses.every(historyLoaded)) break
    await delay(5000)
  }
  expectProduct(statuses.every(historyLoaded),
    `Lookback history did not complete within 180 s of provider recovery: ${JSON.stringify(statuses)}.`)
  await delay(20_000)
  await app.shot('lookback-complete-map')
  // The history rows leave Mission open; All devices is in People [DON-368].
  await openWorkspacePanel(app.page, 'people')
  await app.page.getByTestId('open-devices-workspace').click()
  await delay(1500)
  const deviceList = await app.page.getByTestId('device-list-scroll').innerText()
  await app.shot('lookback-devices')
  await closeWorkspace(app.page)
  for (const device of ['History Hotel', 'Walker Juliet', 'Late Lima']) {
    expectProduct(deviceList.includes(device), `${device} is not shown in the device list after its history loaded.`)
  }
  expectProduct(!deviceList.includes('Unselected Kilo'), 'An unselected device is shown in the mission device list.')

  const stoppedAt = Date.now()
  await app.stop()
  const before = missionFixes(profile, name)
  const perDevice = verifyLookbackFixes(mock, before, {
    missionStart, until: stoppedAt, expectedDevices: [11, 12, 14], excludedDevices: [13],
  })

  // Restart: stored history is preserved and live tracking continues.
  app = await launchApp(ctx, { profile, label: 'lookback-restart' })
  await resumeIfPrompted(app.page)
  await delay(30_000)
  await app.stop()
  const after = missionFixes(profile, name)
  const retained = new Map(after.map((fix) => [fix.sourcePositionId, fix]))
  expectProduct(before.every((fix) => {
    const kept = retained.get(fix.sourcePositionId)
    return kept !== undefined && kept.lat === fix.lat && kept.lon === fix.lon && kept.time === fix.time
  }), 'Lookback fixes were lost or changed across restart.')
  const liveAfterRestart = after.filter((fix) => Math.floor(fix.sourcePositionId / 1_000_000) === 12 && fix.time > stoppedAt).length
  expectProduct(liveAfterRestart > 0, 'Walker Juliet recorded no live fixes after restart.')
  verifyLookbackFixes(mock, after, { missionStart, until: Date.now(), expectedDevices: [11, 12, 14], excludedDevices: [13], tailToleranceMs: 90_000 })

  return `${LOOKBACK_HOURS} h lookback (start ${new Date(missionStart).toISOString()}): during a history outage all 3 participant rows showed still loading; `
    + `after recovery ${before.length} stored fixes equal the provider, none before start (1 s boundary band), unselected device absent, `
    + `pre-selected and late "From mission start" devices complete ${JSON.stringify(perDevice)}; `
    + `shown in the device list; ${after.length - before.length} further fixes after restart with all earlier rows preserved.`
}

/** Starts a mock, the app and a mission with participants. */
async function trackedMission(ctx, label, name, profileName = 'profile', { livedIn = false, roadVehicle = false } = {}) {
  const mock = await startMockTraccar({ roadVehicle })
  ctx.cleanups.push(() => mock.close())
  const profile = path.join(ctx.runDir, profileName)
  // DON-317: tracking and lifecycle also run on a lived-in profile.
  const seeded = livedIn ? await seedLivedInProfile(ctx, profile, { providerUrl: mock.url }) : 'fresh profile'
  const app = await launchApp(ctx, { profile, label })
  await connectProvider(app.page, mock.url)
  await startMission(app.page, name, PARTICIPANTS)
  const setup = await app.page.evaluate(async () => {
    const store = window.sartrackerElectron.missionStore
    const mission = await store.getActiveMission()
    return { missionStart: mission?.start_time, participants: await store.listMissionParticipants(mission.id) }
  })
  const firstExpectedByDevice = participantFirstIndices(mock, setup.missionStart, setup.participants)
  return { mock, profile, app, firstExpectedByDevice, seeded }
}

/**
 * DON-328: after a history refresh no marker may sit behind the end of its
 * trail. A road-speed vehicle (fixes about 50 m apart) is added with history
 * from mission start, which refreshes its history; once that is complete every
 * participant's marker, read from the map, must show its newest stored fix to
 * within one poll interval.
 */
async function markerAtNewestFix(app, mock, profile, name) {
  await addParticipantAfterStart(app.page, ROAD_DEVICE.name, 'mission')
  const refreshedBy = Date.now() + 120_000
  let statuses = []
  while (Date.now() < refreshedBy) {
    statuses = await participantHistoryStatuses(app.page)
    if (statuses.length > 0 && statuses.every(historySettled)) break
    await delay(5000)
  }
  expectProduct(statuses.every(historySettled),
    `History refresh for the road-speed vehicle did not complete within 120 s: ${JSON.stringify(statuses)}.`)
  // Let several polls pass so the trail and the marker have both moved on.
  await delay(75_000)
  const stored = missionFixes(profile, name)
  const markers = await app.page.evaluate(readMarkerFixes)
  await app.shot('marker-newest-fix')
  if (markers === null) throw new NotTested('The map\'s tracking markers could not be read (map not exposed or source changed); the marker check proves nothing.')
  requireRoadSpeedFixes(stored, ROAD_DEVICE.id)
  const names = Object.fromEntries([...MOCK_NAMES, [ROAD_DEVICE.id, ROAD_DEVICE.name]])
  const findings = markerBehindFindings(markers, stored, { names })
  expectProduct(findings.length === 0, `${findings.join('; ')} (DON-328).`)
  return `${markers.length} markers each within 30 s of their newest stored fix, including a road-speed vehicle (about 50 m between fixes) after its history refresh`
}

/**
 * Mid-mission controls an operator can leave set while people are out. Each
 * entry presses the control, and `undo` puts it back; recording must keep
 * going while it is set, not only after it is undone (DON-299 class 2)
 * [DON-315].
 */
export function midMissionControls(page) {
  const t = (id) => page.getByTestId(id)
  // The tracking layers are the People panel's Everyone ticks in the new layout (DON-353).
  const everyoneTicks = (ids) => ({
    async press() {
      await openWorkspacePanel(page, 'people')
      for (const id of ids) {
        const result = await setSavedTick(t(id), false)
        if (!result.ok) throw new Error(`The People tick ${id}: ${result.reason}.`)
      }
    },
    async undo() {
      await openWorkspacePanel(page, 'people')
      for (const id of ids) {
        const result = await setSavedTick(t(id), true)
        if (!result.ok) throw new Error(`The People tick ${id}: ${result.reason}.`)
      }
    },
  })
  return [
    { label: 'every location was hidden', ...everyoneTicks(['ws-all-positions']) },
    { label: 'every trail was hidden', ...everyoneTicks(['ws-all-trails']) },
    { label: 'every location and trail was hidden', ...everyoneTicks(['ws-all-positions', 'ws-all-trails']) },
    {
      // Full map replaced Focus Mode: the button closes the side panel and reads "Show panel" until pressed again.
      label: 'Full map was on',
      async press() {
        await t('ws-full-map').click()
        await t('ws-full-map').filter({ hasText: 'Show panel' }).waitFor()
      },
      async undo() {
        await t('ws-full-map').click()
        await t('ws-full-map').filter({ hasText: 'Full map' }).waitFor()
      },
    },
    {
      // All devices is in the People panel's header.
      label: 'the Devices workspace was open',
      async press() {
        await openWorkspacePanel(page, 'people')
        await t('open-devices-workspace').click()
      },
      undo: () => closeWorkspace(page),
    },
    {
      label: 'Review was open',
      press: () => openMissionReview(page),
      undo: () => closeWorkspace(page),
    },
    {
      label: 'Replay was showing',
      async press() {
        await openMissionReview(page)
        await page.getByRole('button', { name: 'Replay', exact: true }).click()
        await t('mission-replay-seek').click()
      },
      async undo() {
        await t('mission-replay-return-live').click()
        await closeWorkspace(page)
      },
    },
    (() => {
      const toggle = t('basemap-menu-toggle')
      const label = async () => (await toggle.innerText()).replace(/\s+/gu, ' ')
      let original = null
      return {
        label: 'the basemap was switched',
        async press() {
          original = { label: await label() }
          await toggle.click()
          await delay(400)
          const buttons = page.locator('[data-testid^="basemap-btn-"]')
          const ids = await buttons.evaluateAll((nodes) => nodes.map((node) => ({
            id: node.getAttribute('data-testid'), active: node.className.includes('bg-amber-300'), enabled: !node.disabled,
          })))
          original.id = ids.find((entry) => entry.active)?.id ?? null
          const other = ids.find((entry) => !entry.active && entry.enabled)
          if (original.id === null || other === undefined) throw new Error(`No second basemap to switch to: ${JSON.stringify(ids)}.`)
          await t(other.id).click()
          await delay(2000)
          if (await label() === original.label) throw new Error(`The basemap stayed "${original.label}" after choosing ${other.id}; the control was not pressed.`)
        },
        async undo() {
          await toggle.click()
          await delay(400)
          await t(original.id).click()
          await delay(2000)
          const restored = await label()
          if (restored !== original.label) throw new Error(`Restoring the basemap left "${restored}", not "${original.label}".`)
        },
      }
    })(),
  ]
}

export default [
  {
    check: 'Tracking matches provider exactly',
    id: 'tracking',
    async run(ctx) {
      const name = 'Tracking Exactness Smoke'
      const { mock, profile, app, firstExpectedByDevice, seeded } = await trackedMission(ctx, 'tracking', name, 'profile', { livedIn: true, roadVehicle: true })
      await delay(90_000)
      await app.shot('tracking')
      const marker = await markerAtNewestFix(app, mock, profile, name)
      await app.stop()
      const result = verifyFixes(mock, missionFixes(profile, name), { firstExpectedByDevice })
      const lookback = await lookbackPhase(ctx)
      return `On a ${seeded}: ${result.fixes} stored fixes, 0 differ from provider coordinates/time; walkers contiguous `
        + `(${JSON.stringify(result.perDevice)}). ${marker}. ${lookback}`
    },
  },
  {
    // Recording while a control is set is part of tracking truth [DON-315].
    check: 'Tracking matches provider exactly',
    id: 'controls',
    timeoutMs: 20 * 60_000,
    async run(ctx) {
      const name = 'Controls Smoke'
      const { mock, profile, app, firstExpectedByDevice } = await trackedMission(ctx, 'controls', name, 'controls-profile')
      const findings = await watchLiveRecording({
        mock, profile, missionName: name, devices: WALKERS_IDS, label: 'the mission had just started', durationMs: 100_000, graceMs: 40_000,
      })
      const pressed = []
      for (const control of midMissionControls(app.page)) {
        await control.press()
        await delay(1000)
        await app.shot(`controls-${pressed.length + 1}`)
        findings.push(...await watchLiveRecording({
          mock, profile, missionName: name, devices: WALKERS_IDS, label: control.label, durationMs: 75_000,
        }))
        await control.undo()
        pressed.push(control.label)
      }
      await app.stop()
      const result = verifyFixes(mock, missionFixes(profile, name), { firstExpectedByDevice })
      expectProduct(findings.length === 0, `${findings.join('; ')}.`)
      return `Walkers kept recording live (within ${LIVE_LAG_LIMIT_STEPS} fixes of the provider) while ${pressed.join(', ')}; `
        + `${result.fixes} fixes, walkers gap-free ${JSON.stringify(result.perDevice)}.`
    },
  },
  {
    check: 'Mission lifecycle and crash recovery',
    id: 'lifecycle',
    manualSteps: [
      'Close with the window X, reopen and confirm no false unexpected-shutdown report and no evidence-health warning in Tracking.',
      'During the renderer-crash phase, confirm the "SAR Tracker map window reopened" notice is on screen and tells you to check that tracking is live.',
    ],
    async run(ctx) {
      const name = 'Lifecycle Smoke'
      const findings = []
      let { mock, profile, app, firstExpectedByDevice, seeded } = await trackedMission(ctx, 'lifecycle-1', name, 'profile', { livedIn: true })
      // Walkers must record live after each relaunch, not only be backfilled
      // at the end. The first poll after a launch is the grace period [DON-316].
      const requireLive = async (label, durationMs) => {
        findings.push(...await watchLiveRecording({
          mock, profile, missionName: name, devices: WALKERS_IDS, label, durationMs, graceMs: 40_000,
        }))
      }
      // DON-318: the mock serves only valid fixes, so no rejected-position
      // evidence is ever held. No kill, crash or quit may then claim it was
      // lost and block Finish/Archive (Eamonn, 13.5).
      const requireEvidenceHealthy = async (after) => {
        const health = await app.page.evaluate(async () => {
          const store = window.sartrackerElectron.missionStore
          const mission = await store.getActiveMission()
          return mission === null ? null : store.getIngestEvidenceHealth(mission.id)
        })
        if (health?.state !== 'healthy') {
          findings.push(`after ${after}, evidence health was ${health?.state ?? 'unreadable'} (${health?.reason ?? 'no reason'}) with no rejected position held (DON-318)`)
        }
      }
      await requireLive('the mission had just started', 100_000)
      const preservedFixes = missionFixes(profile, name)

      // Pause, then kill the main process as a power cut would.
      expectProduct(await togglePause(app.page) === 'PAUSED', 'Pause did not show PAUSED.')
      await app.stop('SIGKILL')
      app = await launchApp(ctx, { profile, label: 'lifecycle-2-after-sigkill' })
      expectProduct(await resumeIfPrompted(app.page), 'No recovery prompt after SIGKILL.')
      const phaseAfterKill = await missionPhase(app.page)
      if (phaseAfterKill !== 'PAUSED') findings.push(`mission paused before SIGKILL came back ${phaseAfterKill} after Resume`)
      if (phaseAfterKill === 'PAUSED') await togglePause(app.page)
      await requireEvidenceHealthy('SIGKILL')
      await requireLive('resumed after SIGKILL', 100_000)

      // A renderer crash reopens the map window in the same process, with a
      // notice [M-45] [DON-359]. The process must stay up, the replacement
      // window must show the app, and walkers must keep recording live there.
      const crashedPage = app.page
      const session = await crashedPage.context().newCDPSession(crashedPage)
      void session.send('Page.crash').catch(() => {})
      const replacement = await waitForReplacementPage(crashedPage, () => app.alive(), 60_000)
      expectProduct(app.alive(), 'The app process exited after a renderer crash instead of reopening the map window.')
      expectProduct(replacement !== null, 'No replacement map window opened within 60 s of a renderer crash.')
      app.page = replacement
      app.page.on('dialog', (dialog) => { void dialog.accept().catch(() => {}) })
      await app.page.getByTestId('app-shell').waitFor({ state: 'attached', timeout: 60_000 })
      await app.shot('renderer-crash-replacement')
      // The notice is a native dialog CDP cannot read; its runtime-log record
      // is the evidence that it was raised. Its wording is a manual step.
      const recovered = await waitForRuntimeEvent(profile, 'renderer_window_recovered', 30_000)
      if (!recovered) findings.push('the reopened map window left no renderer_window_recovered record, so its notice was not raised')
      await resumeIfPrompted(app.page, 15_000)
      expectProduct(await missionPhase(app.page) === 'ACTIVE', 'Mission not ACTIVE in the reopened map window.')
      await requireEvidenceHealthy('a renderer crash')
      await requireLive('in the window reopened after a renderer crash', 100_000)

      // Quit normally from the reopened window: the next launch must still
      // report the crash, because a renderer fault keeps the session unclean.
      await app.stop('SIGTERM')
      app = await launchApp(ctx, { profile, label: 'lifecycle-3-after-renderer-crash' })
      const crashStateAfterRendererCrash = await app.page.evaluate(() => window.sartrackerElectron.readCrashRecoveryState())
      if (crashStateAfterRendererCrash?.uncleanShutdown !== true) findings.push('a renderer crash followed by a normal quit was not reported as an unexpected shutdown on the next launch')
      expectProduct(await resumeIfPrompted(app.page), 'No recovery prompt after renderer crash.')
      expectProduct(await missionPhase(app.page) === 'ACTIVE', 'Mission not ACTIVE after resuming from renderer crash.')
      await requireEvidenceHealthy('a renderer crash and normal quit')
      await requireLive('resumed after a renderer crash and normal quit', 100_000)

      // Graceful quit, then a normal relaunch must not claim a crash. The
      // window X button cannot be driven faithfully over CDP; check it by hand.
      await app.stop('SIGTERM')
      app = await launchApp(ctx, { profile, label: 'lifecycle-4-after-graceful-quit' })
      const crashState = await app.page.evaluate(() => window.sartrackerElectron.readCrashRecoveryState())
      if (crashState?.uncleanShutdown === true) findings.push('a graceful quit was recorded as an unexpected shutdown')
      await resumeIfPrompted(app.page, 15_000)
      await requireEvidenceHealthy('a graceful quit')
      await requireLive('resumed after a graceful quit', 100_000)

      // Graceful quit.
      await app.stop('SIGTERM')
      const result = verifyFixes(mock, missionFixes(profile, name), { firstExpectedByDevice, requireRecentWithin: 6, preservedFixes })
      const summary = `pause, SIGKILL, renderer crash and graceful quit; ${result.fixes} fixes, walkers gap-free `
        + `${JSON.stringify(result.perDevice)}`
      expectProduct(findings.length === 0, `${findings.join('; ')}. Data: ${summary}.`)
      return `On a ${seeded}: ${summary}; walkers recorded live after start and after each relaunch; pause state preserved; graceful quit not reported as a crash; evidence health stayed healthy after each. Window X close: check by hand.`
    },
  },
  {
    check: 'Provider outage warning and backfill',
    id: 'outage',
    async run(ctx) {
      const name = 'Smoke Mission O'
      const { mock, profile, app, firstExpectedByDevice } = await trackedMission(ctx, 'outage', name)
      const trackingStatus = () => readTrackingStatus(app.page)
      await delay(30_000)
      // One phone loses signal: the other walker must keep recording live,
      // and the held stretch must arrive whole when signal returns [DON-316].
      mock.holdDevice(1)
      const oneDeviceFindings = await watchLiveRecording({
        mock, profile, missionName: name, devices: [2], label: 'Walker Alpha had no signal', durationMs: 75_000,
      })
      // The held stretch must arrive from the phone's own late upload, before
      // the provider outage below triggers a global recovery.
      const heldIds = []
      for (let index = mock.latestIndexFor(1) + 1; index <= mock.latestIndex(); index += 1) heldIds.push(1_000_000 + index)
      mock.releaseDevice(1)
      const heldStored = await waitForStoredIds({
        ids: heldIds, timeoutMs: 90_000, read: () => missionFixes(profile, name).map((fix) => fix.sourcePositionId),
      })
      if (!heldStored) oneDeviceFindings.push(`${heldIds.length} fixes Walker Alpha uploaded on regaining signal were not stored within 90 s`)
      if (heldIds.length < 5) throw new NotTested(`Only ${heldIds.length} fixes were held; the no-signal phase proves nothing.`)
      expectProduct(oneDeviceFindings.length === 0, `${oneDeviceFindings.join('; ')}.`)
      await delay(20_000)
      const before = await trackingStatus()
      // Evidence is the alarm strip plus the headline's warning, both on screen;
      // one already showing before the outage proves nothing about it.
      const alarmBefore = await outageWarning(app.page)
      if (alarmBefore !== '') throw new NotTested(`The tracking alarm was already showing before the outage: "${alarmBefore.slice(0, 160)}".`)
      const preservedFixes = missionFixes(profile, name)
      mock.setOffline(true)
      const outageStarted = Date.now()
      let warned = ''
      // Hold the full 90 s outage whatever the UI shows, sampling the alarm and headline.
      while (Date.now() - outageStarted < 90_000) {
        await delay(5000)
        const status = await outageWarning(app.page)
        if (warned === '' && status !== '') {
          warned = status
          await app.shot('during-outage')
        }
      }
      mock.setOffline(false)
      await delay(60_000)
      await app.shot('after-outage')
      await app.stop()
      expectProduct(warned !== '', `No tracking alarm with a visible warning during a 90 s provider outage. Status stayed: "${before.slice(0, 160)}".`)
      const result = verifyFixes(mock, missionFixes(profile, name), { firstExpectedByDevice, preservedFixes })
      return `While Walker Alpha had no signal for 75 s, Walker Bravo kept recording live and Alpha's held fixes arrived on release, before the outage. `
        + `During the 90 s outage the tracking status showed "${warned.slice(0, 160)}"; after reconnect ${result.fixes} fixes, `
        + `walkers gap-free ${JSON.stringify(result.perDevice)}.`
    },
  },
]

/**
 * Waits for a new app page in the same browser after the given page's
 * renderer crashed, failing fast if the process exits [DON-359].
 *
 * @param {import('playwright').Page} crashedPage
 * @param {() => boolean} isRunning
 * @param {number} timeoutMs
 * @returns {Promise<import('playwright').Page | null>}
 */
async function waitForReplacementPage(crashedPage, isRunning, timeoutMs) {
  const context = crashedPage.context()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isRunning()) {
    const page = context.pages().find((candidate) =>
      candidate !== crashedPage && !candidate.isClosed() && !candidate.url().startsWith('devtools'))
    if (page !== undefined) return page
    await delay(500)
  }
  return null
}

/**
 * Polls the profile's runtime log for one event name.
 *
 * @param {string} profile app user-data folder
 * @param {string} event
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function waitForRuntimeEvent(profile, event, timeoutMs) {
  const file = path.join(profile, 'logs', 'runtime.log')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = await readFile(file, 'utf8').catch(() => '')
    if (text.split('\n').some((line) => line.includes(`"event":"${event}"`))) return true
    await delay(1000)
  }
  return false
}
