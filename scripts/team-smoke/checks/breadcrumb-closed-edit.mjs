/**
 * Packaged check for breadcrumbs of a closed search [DON-220]. On a small
 * synthetic mission: nobody is asked while it runs; once finished, and again
 * after it is archived, cleared and restored, each removal and each undo needs
 * two admins. Every recorded position must stay exactly as it was.
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { callWithTwoAdmins, setUpTwoAdmins } from '../../qualification/two-admin-approval.mjs'
import { closeWorkspace } from '../../operator-controls.mjs'
import { openMissionReview } from '../../workspace-panels.mjs'
import { launchApp } from '../lib/app.mjs'
import { ARCHIVE_PASSPHRASE, archiveMission, finishMission, resumeIfPrompted } from '../lib/operator.mjs'
import { expectProduct, NotTested } from '../lib/results.mjs'
import { withStore } from '../lib/store.mjs'

const MISSION = 'Smoke closed breadcrumbs'
const AREA = 'Smoke closed area'
const REASON = 'Smoke: drive to the site'
const ADMINS = [
  ['Qualification Admin One', 'synthetic qualification passphrase one'],
  ['Qualification Admin Two', 'synthetic qualification passphrase two'],
]
const START = Date.parse('2026-12-01T08:00:00.000Z')
/** West of -9.6 is inside the area. Three fixes are outside it. */
const LONGITUDES = [-9.7, -9.5, -9.4, -9.65, -9.3]

/** Sends one store request from the app's window and returns its value or its words of refusal. */
function send(page, method, input) {
  return page.evaluate(([name, value]) => window.sartrackerElectron.missionStore[name](value)
    .then(result => ({ result }), error => ({ refused: error.message })), [method, input])
}

/** Sends a request that must work. */
async function must(page, method, input) {
  const { result, refused } = await send(page, method, input)
  if (refused !== undefined) throw new NotTested(`${method} did not prepare the check: ${refused}`)
  return result
}

/** Approves what is on screen as both synthetic admins. */
async function approveOnScreen(page, reason) {
  const t = id => page.getByTestId(id)
  await t('admin-approval-admin').waitFor()
  const shown = await t('admin-approval-change').innerText()
  if (reason !== undefined) await t('admin-approval-reason').fill(reason)
  for (const [name, passphrase] of ADMINS) {
    await t('admin-approval-admin').selectOption({ label: name })
    await t('admin-approval-passphrase').fill(passphrase)
    await t('admin-approval-submit').click()
    if (name === ADMINS[0][0]) await t('admin-approval-progress').waitFor()
  }
  await t('admin-approval').waitFor({ state: 'detached' })
  return shown
}

/** Removes and puts back through the store's own bridge, refusing first without approval. */
async function correctThroughBridge(page, missionId, areaId) {
  const preview = () => must(page, 'previewBreadcrumbRemoval', { missionId, mode: 'outside_areas', areaIds: [areaId] })
  const removal = { missionId, token: (await preview()).token, reason: REASON }
  const { refused } = await send(page, 'confirmBreadcrumbRemoval', removal)
  expectProduct(/Two admins must approve this change/u.test(refused ?? ''), `A restored search was changed without two admins: ${refused ?? 'saved'}`)
  const { removalId } = await callWithTwoAdmins(page, 'confirmBreadcrumbRemoval', removal)
  expectProduct((await must(page, 'readBreadcrumbRemovals', missionId)).hiddenCount === 3, 'The approved removal did not hide 3 breadcrumbs.')
  const undo = { missionId, removalId }
  const again = await send(page, 'restoreBreadcrumbRemoval', undo)
  expectProduct(/Two admins must approve this change/u.test(again.refused ?? ''), `An undo used the approval of the removal: ${again.refused ?? 'saved'}`)
  await callWithTwoAdmins(page, 'restoreBreadcrumbRemoval', undo)
  expectProduct((await must(page, 'readBreadcrumbRemovals', missionId)).hiddenCount === 0, 'The approved undo did not show every breadcrumb.')
}

async function runClosedBreadcrumbs(ctx) {
  const profile = path.join(ctx.runDir, 'profile-closed-breadcrumbs')
  let app = await launchApp(ctx, { profile, label: 'closed-breadcrumbs-1' })
  try {
    const { id: missionId } = await must(app.page, 'createMission', { name: MISSION, start_time: new Date(START).toISOString() })
    await must(app.page, 'upsertDevice', { mission_id: missionId, device_id: 'a', name: 'Smoke walker', color: '#123456', last_seen: null, status: 'online' })
    await must(app.page, 'addPositionsBulk', { mission_id: missionId, positions: LONGITUDES.map((lon, minute) => ({
      source_position_id: `a-${minute}`, device_id: 'a', lat: 52, lon, timestamp_source: 'fix', timestamp: new Date(START + minute * 60_000).toISOString(),
    })) })
    const { id: areaId } = await must(app.page, 'upsertDrawing', { mission_id: missionId, type: 'search_area', name: AREA, display_order: 0,
      geometry_json: JSON.stringify({ type: 'Polygon', coordinates: [[[-9.8, 51.9], [-9.6, 51.9], [-9.6, 52.1], [-9.8, 52.1], [-9.8, 51.9]]] }) })
    const positions = () => withStore(profile, db => JSON.stringify(db.prepare('SELECT * FROM positions WHERE mission_id = ? ORDER BY id').all(missionId)))
    const events = () => withStore(profile, db => db.prepare(`SELECT event_type FROM mission_events WHERE mission_id = ?
      AND event_type IN ('closed_edit_approved', 'breadcrumbs_removed', 'breadcrumbs_restored') ORDER BY rowid`).pluck().all(missionId))
    const recorded = positions()

    const { token } = await must(app.page, 'previewBreadcrumbRemoval', { missionId, mode: 'outside_areas', areaIds: [areaId] })
    const live = await send(app.page, 'confirmBreadcrumbRemoval', { missionId, token, reason: REASON })
    expectProduct(live.refused === undefined, `A running search asked for approval: ${live.refused}`)
    await must(app.page, 'restoreBreadcrumbRemoval', { missionId, removalId: live.result.removalId })
    expectProduct(!events().includes('closed_edit_approved'), 'A running search recorded an approval.')

    await app.stop()
    app = await launchApp(ctx, { profile, label: 'closed-breadcrumbs-2' })
    await setUpTwoAdmins(app.page)
    await resumeIfPrompted(app.page)
    await finishMission(app.page)
    await openMissionReview(app.page)
    const t = id => app.page.getByTestId(id)
    await t('breadcrumb-removals-toggle').click()
    await t('breadcrumb-removals').getByLabel(AREA).check()
    await t('breadcrumb-removal-preview').click()
    await t('breadcrumb-removal-reason').fill(REASON)
    await t('breadcrumb-removal-confirm').click()
    await t('admin-approval-cancel').click()
    await t('breadcrumb-removals-problem').getByText('Two admins did not approve it').waitFor()
    expectProduct(events().length === 2, 'A removal that was not approved changed the record.')
    await t('breadcrumb-removal-confirm').click()
    await t('admin-approval-admin').waitFor()
    await app.shot('approve-removal')
    const removal = await approveOnScreen(app.page)
    for (const words of ['Breadcrumbs: 3', AREA, 'Smoke walker (3)', REASON]) expectProduct(removal.includes(words), `The admins were not shown "${words}": ${removal}`)
    await t('breadcrumb-removals-count').getByText('3 breadcrumbs removed from the map').waitFor()
    await t('breadcrumb-removals').getByRole('button', { name: 'Put back on the map' }).click()
    const undo = await approveOnScreen(app.page, 'Smoke: removed by mistake')
    for (const words of ['Breadcrumbs: 3', 'Reason given then', REASON]) expectProduct(undo.includes(words), `The admins were not shown "${words}" for the undo: ${undo}`)
    await t('breadcrumb-removals-count').getByText('No breadcrumbs have been removed').waitFor()
    await app.shot('finished-undone')
    expectProduct(events().slice(2).join() === 'closed_edit_approved,breadcrumbs_removed,closed_edit_approved,breadcrumbs_restored', `The record of the finished search is wrong: ${events().join()}`)
    expectProduct(positions() === recorded, 'Changing breadcrumbs of a finished search changed the recorded positions.')
    await closeWorkspace(app.page)

    await archiveMission(app.page)
    await t('mission-unlock-btn').waitFor({ timeout: 90_000 })
    const locked = await send(app.page, 'previewBreadcrumbRemoval', { missionId, mode: 'outside_areas', areaIds: [areaId] })
    expectProduct(/two admins must reopen it first/u.test(locked.refused ?? ''), `A locked search was not refused: ${locked.refused ?? 'previewed'}`)
    const archive = (await must(app.page, 'listMissionArchives', missionId)).find(({ status }) => status === 'verified')
    await must(app.page, 'startMissionCleanup', { missionId, archiveId: archive.id, operationId: randomUUID(), slotType: 'passphrase', secret: ARCHIVE_PASSPHRASE, confirmation: MISSION })
    expectProduct(positions() === '[]', 'The live copy was not cleared after archiving.')
    const operationId = randomUUID()
    const { sessionId } = await app.page.evaluate(input => window.sartrackerElectron.archiveReview.open(input),
      { archiveId: archive.id, operationId, containerVersion: 2, slotType: 'passphrase', secret: ARCHIVE_PASSPHRASE })
    await callWithTwoAdmins(app.page, 'restoreMissionForCorrection', { mission_id: missionId, archiveId: archive.id, operationId, sessionId, reason: 'Smoke: correct breadcrumbs' })
    await correctThroughBridge(app.page, missionId, areaId)
    expectProduct(positions() === recorded, 'Archiving, restoring and changing breadcrumbs changed the recorded positions.')
    return 'A running search asked nobody. A finished search, and the same one restored from its archive, needed two admins for the removal and two again for the undo. Every recorded position stayed the same.'
  } finally {
    await app.stop()
  }
}

export default [{
  check: 'Encrypted archive create and reopen',
  id: 'breadcrumb-closed-edit',
  timeoutMs: 10 * 60_000,
  run: runClosedBreadcrumbs,
}]
