import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
type Row = Record<string, unknown>
type Approval = { approvalId: string; title: string; lines: string[]; reason: string | null }
type Reply = { code: string; admins: { adminId: string; adminName: string }[]; approval?: Approval; ticket?: string; recoveryCode?: string }
type Sender = EventEmitter & { id: number; isDestroyed(): boolean }
type Method = (...args: unknown[]) => Promise<Row>
type Authority = {
  request(sender: Sender, input: Row): Promise<Reply>
  revokeAll(): void
  run<T>(sender: Sender, method: string, args: unknown[], task: () => Promise<T>): Promise<T>
}
const { createAdminAuthority } = require('../../electron/admin-authority.cjs') as { createAdminAuthority(options: Row): Authority }
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: Row): Record<string, Method> & { close(): void }
}
const Database = require('better-sqlite3') as new (file: string, options?: Row) => {
  prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): Row[] }; close(): void
}

const PEOPLE = { One: 'synthetic passphrase one', Two: 'synthetic passphrase two' }
const CUSTODY = { passphrase: 'Four calm words 2026!', recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' }
const START = Date.parse('2026-12-01T08:00:00.000Z')
const SQUARE = (west: number, east: number) => JSON.stringify({ type: 'Polygon', coordinates: [[[west, 51.9], [east, 51.9], [east, 52.1], [west, 52.1], [west, 51.9]]] })

const MISMATCH = 'Warning: the saved summary of this removal does not match its breadcrumbs. Who, when and how many above come from the recorded positions. The reason and how they were chosen may be wrong.'
const DAMAGED = 'Saved removal: damaged. It hides no breadcrumbs now. Putting it back only clears the warning.'

// Real passphrase hashing and real archives take seconds on a busy computer.
vi.setConfig({ testTimeout: 30_000 })

describe('breadcrumbs of a closed search [DON-220]', () => {
  let directory: string
  let store: ReturnType<typeof createElectronMissionStore>
  let authority: Authority
  let ids: Record<string, string>
  let missionId: string
  let areaId: string
  const sender = (id: number): Sender => Object.assign(new EventEmitter(), { id, isDestroyed: () => false })
  const window = sender(1)

  const call = (method: string, input: unknown, from = window) => authority.run(from, method, [input], () => store[method]!(input))
  /** What the app says when it refuses, or '' when it does not. */
  const refusal = (method: string, input: unknown, from = window) => call(method, input, from).then(() => '', (error: Error) => error.message)
  const approvalIn = (message: string) => /\[admin-approval:([0-9a-f-]{36})\]/u.exec(message)?.[1]
  /** Sends a request that must need two admins, and returns what they are shown. */
  async function asked(method: string, input: unknown): Promise<Approval> {
    const message = await refusal(method, input)
    expect(message).toMatch(/Two admins must approve this change/u)
    return (await authority.request(window, { action: 'readApproval', approvalId: approvalIn(message) })).approval!
  }
  const approve = async (approvalId: string, who: keyof typeof PEOPLE, reason = 'Wrong route.') =>
    (await authority.request(window, { action: 'approve', approvalId, adminId: ids[who], passphrase: PEOPLE[who], reason })).code
  async function approveBoth(approvalId: string) {
    expect([await approve(approvalId, 'One'), await approve(approvalId, 'Two')]).toEqual(['done', 'done'])
  }
  async function setUpAdmins() {
    for (const [name, passphrase] of Object.entries(PEOPLE)) {
      const begun = await authority.request(window, { action: 'beginEnrolment', adminName: `Admin ${name}`, passphrase })
      const { admins } = await authority.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      ids[name] = admins.find(({ adminName }) => adminName === `Admin ${name}`)!.adminId
    }
  }
  const rows = (sql: string) => {
    const db = new Database(path.join(directory, 'mission-store.sqlite'), { readonly: true })
    try { return db.prepare(sql).all(missionId) } finally { db.close() }
  }
  const write = (sql: string, ...values: unknown[]) => {
    const db = new Database(path.join(directory, 'mission-store.sqlite'))
    try { db.prepare(sql).run(...values) } finally { db.close() }
  }
  const positions = () => rows('SELECT * FROM positions WHERE mission_id = ? ORDER BY id')
  const record = () => rows(`SELECT event_type, details_json FROM mission_events WHERE mission_id = ?
    AND (event_type LIKE 'breadcrumbs_%' OR event_type = 'closed_edit_approved') ORDER BY rowid`)
    .map(({ event_type, details_json }) => ({ type: event_type, details: JSON.parse(String(details_json)) as Row }))
  const outside = () => ({ missionId, mode: 'outside_areas', areaIds: [areaId] })
  const hidden = async () => (await store.readBreadcrumbRemovals!(missionId)).hiddenCount
  const preview = async () => String((await call('previewBreadcrumbRemoval', outside())).token)
  const removal = async (reason = 'Drive to the site') => ({ missionId, token: await preview(), reason })

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-closed-crumbs-'))
    ids = {}
    store = createElectronMissionStore({ userDataPath: directory })
    authority = createAdminAuthority({
      userDataPath: directory, readMission: store.getMission, readSubject: store.readClosedEditSubject,
      settingsAccess: { status: async () => ({ state: 'unlocked' }), isSharedPassphrase: async () => false },
    })
    missionId = String((await store.createMission!({ name: 'Synthetic crumbs', start_time: new Date(START).toISOString() })).id)
    for (const [device_id, name] of [['a', 'Alpha Team'], ['b', 'Bravo Team']]) await store.upsertDevice!({ mission_id: missionId, device_id, name, color: '#123456', status: 'online' })
    await store.addPositionsBulk!({ mission_id: missionId, positions: [['a', -9.7], ['a', -9.5], ['a', -9.4], ['b', -9.7], ['b', -9.3]].map(([device_id, lon], minute) => ({
      source_position_id: `${device_id}-${minute}`, device_id, lat: 52, lon, timestamp_source: 'fix', timestamp: new Date(START + minute * 60_000).toISOString(),
    })) })
    areaId = String((await store.upsertDrawing!({ mission_id: missionId, type: 'search_area', name: 'North Corrie', geometry_json: SQUARE(-9.8, -9.6), display_order: 0 })).id)
  })
  afterEach(async () => {
    await store.prepareClose!().catch(() => undefined)
    store.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('never asks while the search is running, even with no admins set up', async () => {
    const before = positions()
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    expect(await hidden()).toBe(3)
    await call('restoreBreadcrumbRemoval', { missionId, removalId })
    expect(await hidden()).toBe(0)
    expect(record().map(({ type }) => type)).toEqual(['breadcrumbs_removed', 'breadcrumbs_removed_part', 'breadcrumbs_removed_part', 'breadcrumbs_restored'])
    expect(positions()).toEqual(before)
  })

  it('previews freely once finished, and needs two admins to remove and two again to put back', async () => {
    await setUpAdmins()
    await store.finishMission!(missionId)
    const before = positions()
    const input = await removal('Drive to the site\nand back')
    expect(record()).toEqual([])
    const first = await asked('confirmBreadcrumbRemoval', input)
    expect(first).toMatchObject({ title: 'Remove breadcrumbs from the map', reason: 'Drive to the site\nand back' })
    expect(first.lines).toEqual([
      'Search: Synthetic crumbs', 'Breadcrumbs: 3, hidden on the map only. No recorded position changes.',
      'Chosen: outside search areas North Corrie', expect.stringMatching(/^Recorded: 1 Dec 2026, \d\d:01:00 to 1 Dec 2026, \d\d:04:00$/u),
      'People: Alpha Team (2), Bravo Team (1)',
    ])
    expect(await approve(first.approvalId, 'One')).toBe('done')
    expect(await approve(first.approvalId, 'One')).toBe('same')
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(/Two admins/u)
    expect(await hidden()).toBe(0)
    expect(await approve(first.approvalId, 'Two')).toBe('done')
    const { removalId } = await call('confirmBreadcrumbRemoval', input)
    expect(await hidden()).toBe(3)

    const undo = { missionId, removalId }
    const second = await asked('restoreBreadcrumbRemoval', undo)
    expect(second.title).toBe('Put breadcrumbs back on the map')
    expect(second.lines).toEqual([
      'Search: Synthetic crumbs', 'Breadcrumbs: 3, shown on the map again. No recorded position changes.',
      expect.stringMatching(/^Removed: \d/u), 'Reason given then: Drive to the site and back', 'Chosen: outside search areas North Corrie',
      expect.stringMatching(/^Recorded: 1 Dec 2026/u), 'People: Alpha Team (2), Bravo Team (1)',
    ])
    expect(await hidden()).toBe(3)
    await approveBoth(second.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect(await hidden()).toBe(0)
    expect(positions()).toEqual(before)
    const saved = record()
    expect(saved.map(({ type }) => type)).toEqual([
      'closed_edit_approved', 'breadcrumbs_removed', 'breadcrumbs_removed_part', 'breadcrumbs_removed_part', 'closed_edit_approved', 'breadcrumbs_restored',
    ])
    expect(saved[0]!.details).toMatchObject({ approval_rule: 'two_admins', lines: first.lines, approvals: [{ admin_name: 'Admin One' }, { admin_name: 'Admin Two' }] })
    expect(saved[4]!.details).toMatchObject({ approval_rule: 'two_admins', lines: second.lines, reason: 'Wrong route.' })
  })

  it('uses an approval only for that preview, that reason, that window, and once', async () => {
    await setUpAdmins()
    await store.finishMission!(missionId)
    const input = await removal()
    const { approvalId } = await asked('confirmBreadcrumbRemoval', input)
    await approveBoth(approvalId)
    expect(approvalIn(await refusal('confirmBreadcrumbRemoval', { ...input, reason: 'Another reason' }))).not.toBe(approvalId)
    expect(approvalIn(await refusal('confirmBreadcrumbRemoval', input, sender(2)))).not.toBe(approvalId)
    // A new preview of the same choice is a new request, and ends the old one.
    const again = { ...input, token: await preview() }
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(/preview is out of date/u)
    const fresh = await asked('confirmBreadcrumbRemoval', again)
    expect(fresh.approvalId).not.toBe(approvalId)
    await approveBoth(fresh.approvalId)
    await call('confirmBreadcrumbRemoval', again)
    expect(await refusal('confirmBreadcrumbRemoval', again)).toMatch(/preview is out of date/u)
    expect(record().filter(({ type }) => type === 'closed_edit_approved')).toHaveLength(1)
  })

  it('changes nothing when the approval is cancelled or anything else in the search changed first', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    const undo = { missionId, removalId }
    const cancelled = await asked('restoreBreadcrumbRemoval', undo)
    await approveBoth(cancelled.approvalId)
    await authority.request(window, { action: 'cancelApproval', approvalId: cancelled.approvalId })
    const first = await asked('restoreBreadcrumbRemoval', undo)
    await approveBoth(first.approvalId)
    write(`INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json) VALUES ('other', ?, 'marker_updated', ?, '{}')`, missionId, new Date().toISOString())
    expect((await asked('restoreBreadcrumbRemoval', undo)).approvalId).not.toBe(first.approvalId)
    expect(await hidden()).toBe(3)
  })

  it('asks when Finish lands between the preview and the change', async () => {
    const early = await removal()
    const late = await call('confirmBreadcrumbRemoval', early)
    const input = { missionId, token: String((await call('previewBreadcrumbRemoval', { ...outside(), mode: 'inside_areas' })).token), reason: 'Late' }
    await setUpAdmins()
    const [, remove, undo] = await Promise.all([
      store.finishMission!(missionId), refusal('confirmBreadcrumbRemoval', input), refusal('restoreBreadcrumbRemoval', { missionId, removalId: late.removalId }),
    ])
    // Whichever won, nothing was saved to a finished search without approval.
    const order = rows('SELECT event_type FROM mission_events WHERE mission_id = ? ORDER BY rowid').map(({ event_type }) => event_type)
    expect(order.slice(order.indexOf('mission_finished')).filter((type) => String(type).startsWith('breadcrumbs_'))).toEqual([])
    for (const message of [remove, undo]) expect(message === '' || /Two admins must approve/u.test(message)).toBe(true)
    expect(await refusal('restoreBreadcrumbRemoval', { missionId, removalId: late.removalId })).toMatch(/Two admins must approve|already back/u)
  })

  it('refuses before asking anyone when the change could not be saved anyway', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await call('restoreBreadcrumbRemoval', { missionId, removalId })
    await setUpAdmins()
    const input = await removal()
    await store.finishMission!(missionId)
    for (const [message, method, request] of [
      [/already back on the map/u, 'restoreBreadcrumbRemoval', { missionId, removalId }],
      [/not in the mission record/u, 'restoreBreadcrumbRemoval', { missionId, removalId: 'unknown' }],
      [/preview is out of date/u, 'confirmBreadcrumbRemoval', { ...input, token: 'unknown' }],
      [/Enter a reason/u, 'confirmBreadcrumbRemoval', { ...input, reason: ' ' }],
      [/characters that cannot be saved/u, 'confirmBreadcrumbRemoval', { ...input, reason: 'a\u0000b' }],
    ] as const) expect(await refusal(method, request)).toMatch(message)
    write('UPDATE drawings SET geometry_json = ? WHERE id = ?', SQUARE(-9.8, -9.45), areaId)
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(/search area was changed/u)
  })

  it('does not remove when the area was redrawn after both approved', async () => {
    await setUpAdmins()
    await store.finishMission!(missionId)
    const input = await removal()
    await approveBoth((await asked('confirmBreadcrumbRemoval', input)).approvalId)
    write('UPDATE drawings SET geometry_json = ? WHERE id = ?', SQUARE(-9.8, -9.45), areaId)
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(/search area was changed/u)
    expect(record()).toEqual([])
  })

  it('stays shut while locked, whatever was approved before, and needs both again after it is reopened', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    const undo = { missionId, removalId }
    await approveBoth((await asked('restoreBreadcrumbRemoval', undo)).approvalId)
    await store.finalizeMission!(missionId, CUSTODY)
    for (const [method, input] of [['restoreBreadcrumbRemoval', undo], ['previewBreadcrumbRemoval', outside()]] as const) {
      const message = await refusal(method, input)
      expect(message).toMatch(/two admins must reopen it first/u)
      expect(approvalIn(message)).toBeUndefined()
    }
    const reopen = { mission_id: missionId, reason: 'Correct the breadcrumbs.' }
    await approveBoth((await asked('unlockFinalizedMission', reopen)).approvalId)
    await call('unlockFinalizedMission', reopen)
    // Neither the earlier approval nor the one that reopened it is enough.
    const fresh = await asked('restoreBreadcrumbRemoval', undo)
    expect(await hidden()).toBe(3)
    await approveBoth(fresh.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect(await hidden()).toBe(0)
  })

  it('refuses everything when the record of the reopening is damaged', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    await store.finalizeMission!(missionId, CUSTODY)
    const reopen = { mission_id: missionId, reason: 'Correct the breadcrumbs.' }
    await approveBoth((await asked('unlockFinalizedMission', reopen)).approvalId)
    await call('unlockFinalizedMission', reopen)
    const input = await removal()
    write(`UPDATE mission_events SET details_json = '{"admin_name":"x"' WHERE mission_id = ? AND event_type = 'mission_unlocked'`, missionId)
    for (const [method, request] of [
      ['previewBreadcrumbRemoval', outside()], ['confirmBreadcrumbRemoval', input], ['restoreBreadcrumbRemoval', { missionId, removalId }],
    ] as const) {
      const message = await refusal(method, request)
      expect(message).not.toBe('')
      expect(approvalIn(message)).toBeUndefined()
    }
    expect(await hidden()).toBe(3)
  })

  it('can always put back a damaged removal, and says that it is damaged', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    write("DELETE FROM mission_events WHERE mission_id = ? AND event_type = 'breadcrumbs_removed'", missionId)
    const undo = { missionId, removalId }
    const approval = await asked('restoreBreadcrumbRemoval', undo)
    expect(approval.lines).toContain(DAMAGED)
    await approveBoth(approval.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect((await store.readBreadcrumbRemovals!(missionId)).unreadableCount).toBe(0)
  })

  it('never hides who is affected: too many people to name is refused, but can still be put back', async () => {
    const long = '山'.repeat(150)
    for (let index = 0; index < 101; index += 1) await store.upsertDevice!({ mission_id: missionId, device_id: `x${index}`, name: `${long}${index}`, color: '#123456', status: 'online' })
    await store.addPositionsBulk!({ mission_id: missionId, positions: Array.from({ length: 101 }, (_, index) => ({
      source_position_id: `x-${index}`, device_id: `x${index}`, lat: 52, lon: -9.4, timestamp_source: 'fix', timestamp: new Date(START + index * 1_000).toISOString(),
    })) })
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    const undo = { missionId, removalId }
    const approval = await asked('restoreBreadcrumbRemoval', undo)
    expect(approval.lines).toContain('People: 103')
    await approveBoth(approval.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    const message = await refusal('confirmBreadcrumbRemoval', await removal())
    expect(message).toMatch(/Choose fewer people/u)
    expect(approvalIn(message)).toBeUndefined()
    // Every approval has to fit the size limit archives put on one record.
    for (const row of rows("SELECT length(CAST(details_json AS BLOB)) AS size FROM mission_events WHERE mission_id = ? AND event_type = 'closed_edit_approved'")) expect(Number(row.size)).toBeLessThan(64 * 1024)
  })

  /** Saves a search pass that uses these positions as evidence. */
  async function linkPass(track_evidence_ids: unknown[], id?: unknown) {
    const day = (await store.listOutings!(missionId) as unknown as Row[])[0] ?? await store.createOuting!({ mission_id: missionId, label: 'Day 1' })
    const area = await store.upsertSearchArea!({ mission_id: missionId, name: 'North face', updated_by: 'Synthetic', geometry_json: SQUARE(-9.8, -9.6) })
    const assigned = await store.upsertSearchAssignment!({
      mission_id: missionId, outing_id: day.id, search_area_id: area.id, team_id: 'Hill Team', participant_ids: [], coordinator_name: 'Synthetic', assigned_at: day.started_at,
    })
    return store.upsertSearchPass!({
      ...id === undefined ? {} : { id }, mission_id: missionId, search_area_id: area.id, assignment_id: assigned.id, started_at: new Date(Date.now() - 1).toISOString(), ended_at: new Date().toISOString(),
      outcome: 'full', coordinator_name: 'Synthetic', participant_ids: [], clue_ids: [], track_evidence_ids,
    })
  }
  const outsideId = () => positions().find(({ lon }) => lon === -9.3)!.id
  const editHeader = (path: string, value: unknown) => write(`UPDATE mission_events SET details_json = json_set(details_json, ?, json(?))
    WHERE mission_id = ? AND event_type = 'breadcrumbs_removed'`, path, JSON.stringify(value), missionId)

  it.each([
    ['the area is renamed', /search area was changed/u, 'Chosen: outside search areas South Corrie',
      () => store.upsertDrawing!({ id: areaId, mission_id: missionId, type: 'search_area', name: 'South Corrie', geometry_json: SQUARE(-9.8, -9.6), display_order: 0 })],
    ['a search pass uses one of the positions', /search pass was changed/u, 'Search passes using these positions as evidence: 1. Those records do not change.', () => linkPass([outsideId()])],
    ['a person is renamed', /name of a person/u, 'People: Alpha Team (2), Charlie Team (1)',
      () => store.upsertDevice!({ mission_id: missionId, device_id: 'b', name: 'Charlie Team', color: '#123456', status: 'online' })],
  ] as const)('drops a preview once %s, in a running and a finished search', async (_, message, line, change) => {
    const input = await removal()
    await change()
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(message)
    await setUpAdmins()
    await store.finishMission!(missionId)
    const late = await refusal('confirmBreadcrumbRemoval', input)
    expect(late).toMatch(message)
    expect(approvalIn(late)).toBeUndefined()
    await expect(store.readClosedEditSubject!('breadcrumb_removal', input)).rejects.toThrow(message)
    expect((await asked('confirmBreadcrumbRemoval', await removal())).lines).toContain(line)
    expect(record()).toEqual([])
  })

  it.each([
    ['the area was renamed', /search area was changed/u, () => write("UPDATE drawings SET name = 'South Corrie' WHERE id = ?", areaId)],
    ['a person was renamed', /name of a person/u, () => write("UPDATE devices SET name = 'Charlie Team' WHERE device_id = 'b' AND mission_id = ?", missionId)],
    ['a search pass took another position', /search pass was changed/u, () => write(`INSERT INTO search_pass_evidence_links (pass_id, version_sequence, link_kind, target_id)
      SELECT id, version_sequence, 'track', ? FROM search_passes WHERE mission_id = ?`, outsideId(), missionId)],
  ] as const)('does not use an approval once %s after both gave it', async (_, message, change) => {
    await linkPass([])
    await setUpAdmins()
    await store.finishMission!(missionId)
    const input = await removal()
    await approveBoth((await asked('confirmBreadcrumbRemoval', input)).approvalId)
    change()
    expect(await refusal('confirmBreadcrumbRemoval', input)).toMatch(message)
    expect(record()).toEqual([])
  })

  const PART = "mission_id = ? AND event_type = 'breadcrumbs_removed_part' AND json_extract(details_json, '$.part') = 0"
  it.each([
    ['a missing piece', () => write(`DELETE FROM mission_events WHERE ${PART}`, missionId)],
    ['an altered piece', () => write(`UPDATE mission_events SET details_json = json_set(details_json, '$.position_ids[0]', 'another') WHERE ${PART}`, missionId)],
    ['an unreadable piece', () => write(`UPDATE mission_events SET details_json = '{' WHERE ${PART}`, missionId)],
    ['another fingerprint', () => editHeader('$.digest', 'x')],
    ['no reason', () => editHeader('$.reason', null)],
    ['another version', () => editHeader('$.version', 2)],
    ['another number of pieces', () => editHeader('$.part_count', 9)],
    ['no count', () => editHeader('$.position_count', null)],
  ] as const)('tells admins and the audit log the truth about a removal with %s', async (_, damage) => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    damage()
    expect(await store.readBreadcrumbRemovals!(missionId)).toMatchObject({ hiddenCount: 0, unreadableCount: 1, removals: [{ id: removalId, readable: false }] })
    const undo = { missionId, removalId }
    const approval = await asked('restoreBreadcrumbRemoval', undo)
    expect(approval.lines).toEqual(['Search: Synthetic crumbs', DAMAGED])
    await approveBoth(approval.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect(await store.readBreadcrumbRemovals!(missionId)).toMatchObject({ hiddenCount: 0, unreadableCount: 0 })
    // It put no breadcrumbs back, so the record must not say that it did.
    expect(JSON.parse(String(rows("SELECT details_json FROM mission_events WHERE mission_id = ? AND event_type = 'breadcrumbs_restored'")[0]!.details_json)))
      .toEqual({ removal_id: removalId, position_count: null, damaged: true })
  })

  it('never shows admins an empty value from a readable removal with gaps in its description', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal())
    await setUpAdmins()
    await store.finishMission!(missionId)
    for (const [field, value] of [['$.from', null], ['$.to', 'never'], ['$.device_ids', null], ['$.device_count', null], ['$.selection', { mode: 'other', areas: [{}, null] }]] as const) editHeader(field, value)
    const { lines } = await asked('restoreBreadcrumbRemoval', { missionId, removalId })
    expect(lines).toEqual(expect.arrayContaining([
      'Breadcrumbs: 3, shown on the map again. No recorded position changes.', 'Chosen: not recorded, areas not recorded, not recorded',
      expect.stringMatching(/^Recorded: 1 Dec 2026, \d\d:01:00 to 1 Dec 2026, \d\d:04:00$/u), 'People: Alpha Team (2), Bravo Team (1)', MISMATCH,
    ]))
    expect(lines.join()).not.toMatch(/undefined|null|Invalid/u)
  })

  it('refuses a reason in a running search that could not be approved later', async () => {
    const input = await removal()
    expect(await refusal('confirmBreadcrumbRemoval', { ...input, reason: 'a\u0001b' })).toMatch(/characters that cannot be saved/u)
    expect(await refusal('confirmBreadcrumbRemoval', { ...input, reason: 'x'.repeat(4_001) })).toMatch(/too long/u)
    expect(record()).toEqual([])
  })

  it('can always undo a removal, however long its reason and names and whatever characters they hold', async () => {
    const { removalId } = await call('confirmBreadcrumbRemoval', await removal('"'.repeat(4_000)))
    await setUpAdmins()
    await store.finishMission!(missionId)
    // The most an earlier version could save, with names just short of the most that are listed.
    const names = Array.from({ length: 33 }, (_, index) => `${'山'.repeat(160)}${index}`)
    editHeader('$.reason', `Start${'\u0001'.repeat(3_990)}end`)
    editHeader('$.selection.areas', names.map((name) => ({ id: name, name })))
    editHeader('$.device_ids', names)
    const undo = { missionId, removalId }
    const approval = await asked('restoreBreadcrumbRemoval', undo)
    expect(approval.lines).toContain('Reason given then: Start end')
    expect(approval.lines.join()).toContain(names[32])
    const reason = '"'.repeat(4_000)
    expect([await approve(approval.approvalId, 'One', reason), await approve(approval.approvalId, 'Two', reason)]).toEqual(['done', 'done'])
    await call('restoreBreadcrumbRemoval', undo)
    expect(await hidden()).toBe(0)
    expect(Number(rows("SELECT length(CAST(details_json AS BLOB)) AS size FROM mission_events WHERE mission_id = ? AND event_type = 'closed_edit_approved'")[0]!.size)).toBeLessThan(64 * 1024)
  })

  it('describes a removal by what was asked, whatever else the request carries', async () => {
    const earlier = await call('confirmBreadcrumbRemoval', { ...await removal(), token: String((await call('previewBreadcrumbRemoval', { ...outside(), mode: 'inside_areas' })).token) })
    await setUpAdmins()
    await store.finishMission!(missionId)
    const approval = await asked('confirmBreadcrumbRemoval', { ...await removal(), removalId: earlier.removalId })
    expect(approval.title).toBe('Remove breadcrumbs from the map')
    expect(approval.lines).toContain('People: Alpha Team (2), Bravo Team (1)')
  })

  const TRUE_LINES = ['Breadcrumbs: 2, shown on the map again. No recorded position changes.', 'People: Alpha Team (2)', expect.stringMatching(/^Recorded: 1 Dec 2026, \d\d:01:00 to 1 Dec 2026, \d\d:02:00$/u)]
  /** Removes two breadcrumbs, both of them Alpha's. */
  const removeAlpha = async () => String((await call('confirmBreadcrumbRemoval', {
    missionId, token: String((await call('previewBreadcrumbRemoval', { ...outside(), deviceIds: ['a'] })).token), reason: 'Drive to the site',
  })).removalId)

  it.each([
    ['another person', '$.device_ids', ['b']],
    ['one person too many', '$.device_ids', ['a', 'b']],
    ['nobody', '$.device_ids', []],
    ['no list of people', '$.device_ids', null],
    ['another number of people', '$.device_count', 7],
    ['an earlier start', '$.from', '2026-11-01T08:00:00.000Z'],
    ['a later end', '$.to', '2026-12-09T08:00:00.000Z'],
  ] as const)('shows admins whose breadcrumbs return, from the positions, when the summary names %s', async (_, field, value) => {
    const removalId = await removeAlpha()
    await setUpAdmins()
    await store.finishMission!(missionId)
    editHeader(field, value)
    expect(await store.readBreadcrumbRemovals!(missionId)).toMatchObject({ hiddenCount: 2, unreadableCount: 0 })
    const { lines } = await asked('restoreBreadcrumbRemoval', { missionId, removalId })
    expect(lines).toEqual(expect.arrayContaining([...TRUE_LINES, MISMATCH]))
    expect(lines.join()).not.toContain('Bravo')
  })

  it('goes by who recorded each position, even when the pieces and their fingerprint name somebody else', async () => {
    const removalId = await removeAlpha()
    await setUpAdmins()
    await store.finishMission!(missionId)
    const ids = (record().find(({ type }) => type === 'breadcrumbs_removed_part')!.details).position_ids
    write(`UPDATE mission_events SET details_json = json_set(details_json, '$.device_id', 'b') WHERE ${PART}`, missionId)
    editHeader('$.device_ids', ['b'])
    editHeader('$.digest', createHash('sha256').update(`${JSON.stringify(['b', ids])}\n`).digest('hex'))
    const undo = { missionId, removalId }
    const approval = await asked('restoreBreadcrumbRemoval', undo)
    expect(approval.lines).toEqual(expect.arrayContaining([...TRUE_LINES, MISMATCH]))
    await approveBoth(approval.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect(await hidden()).toBe(0)
  })

  it('counts only breadcrumbs that are still recorded', async () => {
    const removalId = await removeAlpha()
    await setUpAdmins()
    await store.finishMission!(missionId)
    write('DELETE FROM positions WHERE mission_id = ? AND lon = -9.5', missionId)
    const { lines } = await asked('restoreBreadcrumbRemoval', { missionId, removalId })
    expect(lines).toEqual(expect.arrayContaining(['Breadcrumbs: 1, shown on the map again. No recorded position changes.', 'People: Alpha Team (1)', MISMATCH]))
  })

  it.each([
    ['the summary names somebody else', () => editHeader('$.device_ids', ['b'])],
    ['the reason in the summary changes', () => editHeader('$.reason', 'Another reason')],
    ['the saved choice changes', () => editHeader('$.selection.areas[0].name', 'South Corrie')],
    ['the person is renamed', () => write("UPDATE devices SET name = 'Charlie Team' WHERE device_id = 'a' AND mission_id = ?", missionId)],
    ['a piece is lost', () => write(`DELETE FROM mission_events WHERE ${PART}`, missionId)],
  ] as const)('needs both admins again when %s after they approved the undo', async (_, change) => {
    const removalId = await removeAlpha()
    await setUpAdmins()
    await store.finishMission!(missionId)
    const undo = { missionId, removalId }
    const first = await asked('restoreBreadcrumbRemoval', undo)
    await approveBoth(first.approvalId)
    change()
    const second = await asked('restoreBreadcrumbRemoval', undo)
    expect(second.approvalId).not.toBe(first.approvalId)
    expect(second.lines).not.toEqual(first.lines)
    expect(record().map(({ type }) => type)).not.toContain('breadcrumbs_restored')
    await approveBoth(second.approvalId)
    await call('restoreBreadcrumbRemoval', undo)
    expect(record().find(({ type }) => type === 'closed_edit_approved')!.details.lines).toEqual(second.lines)
  })

  it('saves no undo when the approval is ended while the removal is being read', async () => {
    const removalId = await removeAlpha()
    await setUpAdmins()
    await store.finishMission!(missionId)
    const undo = { missionId, removalId }
    await approveBoth((await asked('restoreBreadcrumbRemoval', undo)).approvalId)
    const saving = refusal('restoreBreadcrumbRemoval', undo)
    authority.revokeAll()
    expect(await saving).toMatch(/Two admins must approve/u)
    expect(await hidden()).toBe(2)
  })

  it.each([['the right person', ['a'], ['a']], ['somebody else', ['b'], ['a']], ['nobody', null, ['a']]] as const)(
    'redraws the lines of whoever the breadcrumbs belong to when the summary names %s', async (_, device_ids, redrawn) => {
      const removalId = await removeAlpha()
      for (const id of ['a', 'b']) write(`INSERT INTO coverage_chunks (mission_id, device_id, period_kind, content_rev, updated_at) VALUES (?, ?, 'unassigned', 5, ?)
        ON CONFLICT DO UPDATE SET content_rev = 5`, missionId, id, new Date(START).toISOString())
      editHeader('$.device_ids', device_ids)
      await call('restoreBreadcrumbRemoval', { missionId, removalId })
      expect(rows('SELECT DISTINCT device_id FROM coverage_chunks WHERE mission_id = ? AND content_rev > 5').map(({ device_id }) => device_id)).toEqual(redrawn)
    })
})
