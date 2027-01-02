import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { normalizeTraccarBreadcrumbPosition } from '../../src/features/tracking/traccar-normalization'
import { createIngestEvidenceFinalizationBoundary } from '../../src/features/tracking/ingest-evidence-finalization-boundary'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import { fix, goodReply } from './helpers/synthetic-tracking-server'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
type Row = Record<string, unknown>
type Report = { ready: boolean; blocked: string | null; gaps: Row[] }
type Reply = { code: string; admins: { adminId: string; adminName: string }[]; ticket?: string; recoveryCode?: string; lostHistory?: Report
  approval?: { approvalId: string; title: string; lines: string[]; needed: number; approvedBy: string[] } }
type Sender = EventEmitter & { id: number; isDestroyed(): boolean }
type Method = (...args: unknown[]) => Promise<Row>
type Authority = {
  request(sender: Sender, input: Row): Promise<Reply>
  run<T>(sender: Sender, method: string, args: unknown[], task: () => Promise<T>): Promise<T>
  noteTrackingReply(url: string, status: number, text?: string): void
  noteSettingsSaved(): Promise<void>
  revokeAll(): void
}
const { createAdminAuthority } = require('../../electron/admin-authority.cjs') as { createAdminAuthority(options: Row): Authority }
const { readUsablePositionTime } = require('../../electron/usable-position.cjs') as { readUsablePositionTime(row: unknown): number | null }
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: Row): Record<string, Method> & { close(): void }
}
const { buildLostHistoryRecord } = require('../../electron/lost-history.cjs') as { buildLostHistoryRecord(input: Row): Row }
const Database = require('better-sqlite3') as new (file: string) => { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): Row[]; get(...values: unknown[]): Row }; close(): void }

const MINUTE = 60_000
const PASSPHRASES: Record<string, string> = { One: 'synthetic passphrase one', Two: 'synthetic passphrase two' }
const CONFIRMATION = 'Rang the server host. The tracker was deleted on 1 January and there is no copy.'
const REASON = 'The tracker was deleted from the server during the search.'
const LOST = { confirmation: CONFIRMATION, reason: REASON }
const custody = { passphrase: 'Four calm words 2026!', recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' }

/** The server has a usable position for whatever was asked. */
const WORKING = Symbol('working')

describe('finishing with tracker history that is gone for good [DON-220]', () => {
  let directory: string
  let clock: number
  let store: ReturnType<typeof createElectronMissionStore>
  let authority: Authority
  let window: Sender
  let ids: Record<string, string>
  let missionId: string
  let from: string
  let to: string
  let asked: URL[]
  /** What the synthetic server answers to each history request. */
  let history: (deviceId: string, from: string, to: string) => [status: number, body?: unknown]
  let devices: [number, unknown?]
  let connection: Row | null

  const open = (extra: Row = {}) => createElectronMissionStore({ userDataPath: directory, ...extra })
  const build = () => createAdminAuthority({
    userDataPath: directory, monotonic: () => clock,
    settingsAccess: { status: async () => ({ state: 'unlocked' }), isSharedPassphrase: async () => false },
    readMission: store.getMission, readSubject: store.readClosedEditSubject, readMissingHistory: store.readMissingHistory,
    readConnection: async () => connection,
    fetchFn: async (input: string) => {
      const url = new URL(input)
      asked.push(url)
      const [status, body] = url.pathname === '/api/devices' ? devices : history(url.searchParams.get('deviceId')!, url.searchParams.get('from')!, url.searchParams.get('to')!)
      if (status === 0) throw new Error('synthetic network fault')
      if (body === WORKING) return new Response(goodReply(input, devices[1], from), { status })
      return new Response(typeof body === 'string' ? body : JSON.stringify(body ?? 'synthetic refusal'), { status })
    },
  })
  /** As the desktop app does it: once when the reply starts, and a 200 again with its whole text. */
  function hear(url: string, status: number, text?: string) {
    authority.noteTrackingReply(url, status)
    if (status === 200) authority.noteTrackingReply(url, 200, text ?? goodReply(url, devices[1], from))
  }
  const ask = (input: Row, who = window) => authority.request(who, input)
  const finish = (...args: unknown[]) => authority.run(window, 'finishMission', [missionId, ...args], () => store.finishMission!(missionId, ...args))
  const confirm = () => ask({ action: 'confirmLostHistory', missionId, ...LOST })
  /** As the window does it: the server is asked again first. Finish is tried even when that fails, and has to refuse by itself. */
  async function confirmAndFinish() {
    const { lostHistory } = await confirm()
    return finish(LOST).catch((error: Error) => { throw new Error(`${error.message} ${lostHistory?.blocked ?? ''}`) })
  }
  const check = async () => (await ask({ action: 'checkLostHistory', missionId })).lostHistory!
  /** Lets the app be refused often enough, for long enough. */
  async function exhaust() {
    for (let count = 0; count < 3; count += 1) {
      await check()
      clock += 8 * MINUTE
    }
  }
  async function signOff(who = 'One', passphrase = PASSPHRASES[who]) {
    const reply = await ask({ action: 'askLostHistory', missionId, ...LOST })
    if (reply.approval === undefined) return reply
    return ask({ action: 'approve', approvalId: reply.approval.approvalId, adminId: ids[who], passphrase, reason: '' })
  }
  async function enrol(who: string) {
    const begun = await ask({ action: 'beginEnrolment', adminName: `Admin ${who}`, passphrase: PASSPHRASES[who] })
    const done = await ask({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
    ids[who] = done.admins.find((admin) => admin.adminName === `Admin ${who}`)!.adminId
  }
  /** One position clear of the edges, so that two questions side by side never contradict each other. */
  const inside = (deviceId: string, start: string) => fix(deviceId, new Date(Date.parse(start) + MINUTE).toISOString())
  const sql = <T>(task: (db: InstanceType<typeof Database>) => T): T => {
    const db = new Database(path.join(directory, 'mission-store.sqlite'))
    try { return task(db) } finally { db.close() }
  }
  const events = async (type: string) => (await store.listMissionEvents!(missionId) as unknown as { event_type: string; details_json: string }[])
    .filter((event) => event.event_type === type).map((event) => JSON.parse(event.details_json) as Row)
  const checkpoints = async () => await store.listParticipantBackfillCheckpoints!(missionId) as unknown as Row[]

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-lost-history-'))
    clock = 0
    ids = {}
    asked = []
    window = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
    connection = { baseUrl: 'http://synthetic.invalid', token: 'synthetic' }
    store = open()
    from = new Date(Date.now() - 5 * 60 * MINUTE).toISOString()
    const mission = await store.createMission!({ name: 'Synthetic search', start_time: from })
    missionId = mission.id as string
    for (const [device_id, name] of [['5', 'Aoife’s tracker'], ['6', 'Base tracker']]) {
      await store.upsertDevice!({ mission_id: missionId, device_id, name, color: '#ff0000', last_seen: null, status: 'offline' })
    }
    await store.selectMissionParticipants!({
      mission_id: missionId, groups: [], devices: [{ traccar_device_id: '5' }], selected_by: 'Synthetic',
    })
    to = (await checkpoints())[0]!.window_to as string
    devices = [200, [{ id: 5, name: 'Aoife’s tracker' }, { id: 6, name: 'Base tracker' }]]
    history = (deviceId) => deviceId === '5' ? [400] : [200, WORKING]
    authority = build()
    await enrol('One')
    await enrol('Two')
  })
  afterEach(async () => {
    store.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('finishes with one admin’s own proof and records exactly what is missing', async () => {
    await expect(finish()).rejects.toThrow(/history backfill checkpoint\(s\) are incomplete/u)
    await exhaust()
    expect(await signOff()).toMatchObject({ code: 'done', approval: { approvedBy: ['Admin One'], needed: 1 } })
    expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })

    const [record] = await events('mission_finished_with_lost_history')
    expect(record).toMatchObject({
      admin_name: 'Admin One', confirmation: CONFIRMATION, reason: REASON, proved_by_app: false, approval_rule: 'one_admin',
      approvals: [{ admin_name: 'Admin One' }],
      gaps: [{ traccar_device_id: '5', device_name: 'Aoife’s tracker', missing_from: from, missing_to: to, saved_positions: 0, server_answer: 'refused', listed_on_server: true }],
    })
    expect((record!.gaps as Row[])[0]!.refusals).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(record)).not.toContain(PASSPHRASES.One)
    // Nothing now claims that the history came.
    expect(await checkpoints()).toMatchObject([{ completed: 0, reconciled_until: from }])
    expect((await store.readCoverageManifest!(missionId)).backfillIncomplete).toBe(true)
  })

  it('names only the part still missing when some of it arrived', async () => {
    const half = new Date(Date.parse(from) + 2 * 60 * MINUTE).toISOString()
    await store.upsertParticipantBackfillCheckpoint!({
      mission_id: missionId, traccar_device_id: '5', window_from: from, window_to: to, reconciled_until: half, completed: false,
    })
    await store.addPosition!({
      mission_id: missionId, device_id: '5', source_position_id: 'p1', lat: 52.05, lon: -9.5, timestamp: new Date(Date.parse(half) + MINUTE).toISOString(), timestamp_source: 'fix', data_origin: 'live',
    })
    await exhaust()
    await signOff()
    await confirmAndFinish()
    expect((await events('mission_finished_with_lost_history'))[0]!.gaps).toMatchObject([{ missing_from: half, missing_to: to, saved_positions: 1 }])
  })

  it('asks the server about every part of the missing period', async () => {
    const late = new Date(Date.parse(from) + 4 * 60 * MINUTE).toISOString()
    history = (deviceId, _start, end) => deviceId === '6' ? [200, WORKING] : end > late ? [200, WORKING] : [400]
    await exhaust()
    expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/server now answers/u) })
  })

  describe('who can sign it off', () => {
    beforeEach(exhaust)

    it('needs that admin’s own passphrase, never a name alone', async () => {
      expect(await signOff('One', 'not the passphrase')).toMatchObject({ code: 'wrong' })
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
      await expect(finish({ ...LOST, admin_name: 'Admin One' })).rejects.toThrow(/Not finished/u)
      await expect(store.finishMission!(missionId, LOST)).rejects.toThrow(/signed off/u)
      expect((await store.getMission!(missionId)).status).toBe('active')
    })

    it('needs how it was confirmed, and a reason', async () => {
      expect(await ask({ action: 'askLostHistory', missionId, confirmation: ' ', reason: REASON })).toMatchObject({ code: 'confirmation' })
      expect(await ask({ action: 'askLostHistory', missionId, confirmation: CONFIRMATION, reason: '' })).toMatchObject({ code: 'reason' })
    })

    it('covers only the words that were signed, once', async () => {
      await signOff()
      await expect(finish({ ...LOST, confirmation: 'Somebody said so.' })).rejects.toThrow(/Not finished/u)
      await confirmAndFinish()
      await expect(confirmAndFinish()).rejects.toThrow()
    })

    it('ends after five minutes, on sleep and on a change of server', async () => {
      await signOff()
      clock += 5 * MINUTE
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
      await signOff()
      authority.revokeAll()
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
      await signOff()
      connection = { ...connection, token: 'another login' }
      await authority.noteSettingsSaved()
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
    })

    it('does not approve a change to a closed search', async () => {
      await signOff()
      await confirmAndFinish()
      const marker = { mission_id: missionId, type: 'clue', name: 'Glove', lat: 52.05, lon: -9.5, irish_grid_e: 480000, irish_grid_n: 580000, display_order: 0, label_size: 14 }
      await expect(authority.run(window, 'upsertMarker', [marker], () => store.upsertMarker!(marker))).rejects.toThrow(/Two admins must approve/u)
    })

    it('stops when the history arrives, or more goes missing, after the sign-off', async () => {
      await signOff()
      hear(`http://synthetic.invalid/api/positions?deviceId=5&from=${from}&to=${to}`, 200)
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)

      await exhaust()
      await signOff()
      await store.addMissionParticipant!({ mission_id: missionId, kind: 'device', ref: '6', effective_from: from, confirmed_by: 'Synthetic' })
      await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
      expect(await events('mission_finished_with_lost_history')).toEqual([])
    })
  })

  describe('what never counts as gone for good', () => {
    it.each<[string, () => void, RegExp]>([
      ['a server that cannot be reached', () => { devices = [0] }, /could not be reached/u],
      ['a server fault', () => { history = (id) => id === '5' ? [500] : [200, WORKING] }, /could not be reached|fault/u],
      ['a refused login', () => { devices = [401] }, /login/u],
      ['an account not allowed to see the tracker', () => { history = (id) => id === '5' ? [403] : [200, WORKING] }, /login/u],
      ['a busy server', () => { history = (id) => id === '5' ? [429] : [200, WORKING] }, /could not be reached|fault/u],
      ['a server that refuses every tracker’s history', () => { history = () => [400] }, /refuses history for other trackers/u],
      ['a different or rebuilt server', () => { devices = [200, [{ id: 5, name: 'Someone else' }, { id: 6, name: 'Another team' }]] }, /different or rebuilt/u],
      ['a server with no other tracker to compare', () => { devices = [200, [{ id: 5, name: 'Aoife’s tracker' }]] }, /no other tracker/u],
      ['a server that answers', () => { history = () => [200, []] }, /server now answers/u],
      ['no tracking connection', () => { connection = null }, /not connected/u],
    ])('%s', async (_name, arrange, words) => {
      await exhaust()
      arrange()
      const report = await check()
      expect(report).toMatchObject({ ready: false, blocked: expect.stringMatching(words) })
      expect(await ask({ action: 'askLostHistory', missionId, ...LOST })).toMatchObject({ code: 'not_lost' })
    })

    it('a few quick refusals', async () => {
      for (let count = 0; count < 5; count += 1) await check()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/15 minutes/u) })
      clock += 20 * MINUTE
      // One burst is one try, however long ago it was.
      expect(await check()).toMatchObject({ ready: false })
    })

    it('counts what normal tracking was told, and starts again once the server answers', async () => {
      const url = `http://synthetic.invalid/api/positions?deviceId=5&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
      for (let count = 0; count < 3; count += 1) {
        hear(url, 400)
        clock += 8 * MINUTE
      }
      expect(await check()).toMatchObject({ ready: true })
      hear(url, 200)
      expect(await check()).toMatchObject({ ready: false })
    })

    it('a saved file waiting to be written, damage, or an unrelated blocker', async () => {
      await exhaust()
      sql((db) => db.prepare(`INSERT INTO gpx_import_batches (id, mission_id, status, total_files, started_at, updated_at)
        VALUES ('b1', ?, 'running', 1, ?, ?)`).run(missionId, from, from))
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/GPX/u) })
    })
  })

  describe('the comparison tracker has to answer the same question', () => {
    it('refuses when the server rejects every request longer than an hour', async () => {
      history = (_deviceId, start, end) => Date.parse(end) - Date.parse(start) > 60 * MINUTE ? [400] : [200, WORKING]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/refuses history for other trackers/u) })
      expect(await ask({ action: 'askLostHistory', missionId, ...LOST })).toMatchObject({ code: 'not_lost' })
    })

    it('refuses when the server no longer keeps the later part for anyone', async () => {
      const late = new Date(Date.parse(from) + 4 * 60 * MINUTE).toISOString()
      history = (deviceId, _start, end) => deviceId === '5' || end > late ? [400] : [200, WORKING]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/refuses history for other trackers/u) })
    })

    it('asks about exactly the same periods for both trackers', async () => {
      await check()
      const periods = (id: string) => asked.filter((url) => url.searchParams.get('deviceId') === id)
        .map((url) => `${url.searchParams.get('from')}|${url.searchParams.get('to')}`)
      expect(periods('5')).toHaveLength(3)
      expect(periods('6')).toEqual(periods('5'))
    })

    it('does not count refusals from while the whole server was refusing', async () => {
      history = () => [400]
      await exhaust()
      history = (deviceId) => deviceId === '5' ? [400] : [200, WORKING]
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\./u) })
      await exhaust()
      expect(await check()).toMatchObject({ ready: true })
    })

    describe('refusals ordinary tracking met while other trackers were refused too', () => {
      const note = (deviceId: string, status: number, start = from) =>
        hear(`http://synthetic.invalid/api/positions?deviceId=${deviceId}&from=${encodeURIComponent(start)}`, status)
      const later = () => new Date(Date.parse(from) + clock).toISOString()

      it('count for nothing once the other tracker works again', async () => {
        for (let count = 0; count < 2; count += 1) {
          note('5', 400)
          note('6', 400, later())
          clock += 8 * MINUTE
        }
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\. The count started again/u) })
        clock += 8 * MINUTE
        expect(await check()).toMatchObject({ ready: false })
        clock += 8 * MINUTE
        expect(await check()).toMatchObject({ ready: true })
      })

      it('count for nothing when ordinary tracking saw it recover first', async () => {
        note('6', 400, later())
        note('5', 400)
        clock += 8 * MINUTE
        note('5', 400)
        note('6', 200, later())
        clock += 8 * MINUTE
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\./u) })
      })

      it('count for nothing when a second missing tracker then loads', async () => {
        note('5', 400)
        note('8', 400)
        clock += 8 * MINUTE
        note('5', 400)
        note('8', 200)
        clock += 8 * MINUTE
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\./u) })
      })

      it('count for nothing when later history of the same missing period then loads', async () => {
        const half = new Date(Date.parse(from) + 2 * 60 * MINUTE).toISOString()
        note('5', 400)
        clock += 8 * MINUTE
        note('5', 400)
        note('5', 200, half)
        clock += 8 * MINUTE
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\. The count started again/u) })
        await exhaust()
        expect(await check()).toMatchObject({ ready: true })
      })

      it('count for nothing while everyone’s current positions were refused, and wait for those to work', async () => {
        let live: [number, unknown] = [400, null]
        history = (deviceId) => deviceId === '5' ? [400] : deviceId === null ? live : [200, WORKING]
        const all = (status: number) => hear('http://synthetic.invalid/api/positions', status)
        note('5', 400)
        all(400)
        await exhaust()
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/everyone’s current positions/u) })
        // Neither a broken reply to ordinary tracking, nor one without a position, shows that it works again.
        for (const text of ['<html>Log in</html>', '[{"id":1', '[{]', '', '[]']) hear('http://synthetic.invalid/api/positions', 200, text)
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/everyone’s current positions/u) })
        live = [200, []]
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/reported a fault/u) })
        live = [200, [fix('6', from)]]
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/So far: 1\./u) })
        await exhaust()
        expect(await check()).toMatchObject({ ready: true })
      })

      it('are not cleared by a broken reply about the other tracker', async () => {
        devices = [200, [...devices[1] as Row[], { id: 7, name: 'Second base' }]]
        history = (deviceId) => deviceId === '6' ? [200, WORKING] : [400]
        note('7', 400, later())
        for (const text of ['<html>Log in</html>', '[{"id":1', '[{]', '']) {
          hear(`http://synthetic.invalid/api/positions?deviceId=7&from=${encodeURIComponent(later())}`, 200, text)
        }
        await exhaust()
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/other trackers too/u) })
      })

      it('allow nothing when another tracker is refused behind the check’s back', async () => {
        await exhaust()
        history = (deviceId) => {
          if (deviceId === '6') note('7', 400)
          return deviceId === '5' ? [400] : [200, WORKING]
        }
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/refused something else, during this check/u) })
      })

      it('stays off while any listed tracker is still refused, and ends when it is answered', async () => {
        devices = [200, [...devices[1] as Row[], { id: 7, name: 'Second base' }]]
        history = (deviceId) => deviceId === '6' ? [200, WORKING] : [400]
        note('7', 400, later())
        await exhaust()
        expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/other trackers too/u) })
        history = (deviceId) => deviceId === '5' ? [400] : [200, WORKING]
        await exhaust()
        expect(await check()).toMatchObject({ ready: true })
      })
    })

    it.each<[string, (start: string) => unknown]>([
      ['a login page', () => '<!doctype html><html><body>Log in</body></html>'],
      ['an error object', () => ({ message: 'not available' })],
      ['a reply cut short', () => '[{"id":1'],
      ['an empty reply', () => ''],
      ['a list of something else', () => [{ id: 6, name: 'Base tracker' }]],
      ['another tracker’s history', (start) => [fix('7', start)]],
      ['history from another time', () => [fix('6', '2020-01-01T00:00:00.000Z')]],
    ])('does not accept %s as working history', async (_name, body) => {
      history = (deviceId, start) => deviceId === '5' ? [400] : [200, body(start)]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/could not be reached or reported a fault/u) })
    })

    it.each<[string, Row]>([
      ['no latitude', { latitude: undefined }],
      ['impossible coordinates', { latitude: 999, longitude: 999 }],
      ['coordinates 0,0', { latitude: 0, longitude: 0 }],
      ['a position marked invalid', { valid: false }],
      ['no position id', { id: null }],
    ])('does not accept %s as working history', async (_name, change) => {
      history = (deviceId, start) => deviceId === '5' ? [400] : [200, [{ ...inside('6', start), ...change }]]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/No other tracker that was asked has a usable position/u) })
      history = (deviceId, start) => deviceId === '5' ? [400] : [200, [{ ...inside('6', start), ...change }, inside('6', start)]]
      await exhaust()
      expect(await check()).toMatchObject({ ready: true })
    })

    it('stays off when the server lost everyone’s history, whether or not the search knows the tracker', async () => {
      history = (deviceId) => deviceId === '5' ? [400] : [200, []]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/lost everyone/u) })
      sql((db) => db.prepare("DELETE FROM devices WHERE device_id = '5'").run())
      history = () => [200, []]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/lost everyone/u) })
    })

    it('needs a position in every period, which different trackers may give', async () => {
      devices = [200, [...devices[1] as Row[], { id: 7, name: 'Second base' }]]
      const middle = new Date(Date.parse(from) + 2 * 60 * MINUTE).toISOString()
      history = (deviceId, start) => deviceId === '5' ? [400] : deviceId === '6' && start < middle ? [200, WORKING] : [200, []]
      await exhaust()
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/No other tracker/u) })
      history = (deviceId, start) => deviceId === '5' ? [400] : (deviceId === '6') === (start < middle) ? [200, WORKING] : [200, []]
      await exhaust()
      await signOff()
      await confirmAndFinish()
      expect((await events('mission_finished_with_lost_history'))[0]).toMatchObject({ server_answered_for_device_ids: ['6', '7'] })
    })

    it('leaves no sliver at the end that is too short to hold a position', async () => {
      await store.upsertParticipantBackfillCheckpoint!({
        mission_id: missionId, traccar_device_id: '5', window_from: from, window_to: to, reconciled_until: new Date(Date.parse(to) - 4 * 60 * MINUTE - 6).toISOString(), completed: false,
      })
      expect((await check()).blocked).toMatch(/at least 3 times/u)
      const lengths = asked.filter((url) => url.searchParams.get('deviceId') === '5')
        .map((url) => Date.parse(url.searchParams.get('to')!) - Date.parse(url.searchParams.get('from')!))
      expect(lengths).toHaveLength(3)
      expect(Math.min(...lengths)).toBeGreaterThan(79 * MINUTE)
      expect(Math.max(...lengths)).toBeLessThanOrEqual(120 * MINUTE)
    })

    it('accepts real history for the comparison tracker', async () => {
      history = (deviceId, start) => deviceId === '5' ? [400] : [200, [inside('6', start)]]
      await exhaust()
      expect(await check()).toMatchObject({ ready: true })
    })

    it('does not say the missing tracker answered when it was a login page', async () => {
      await exhaust()
      history = (deviceId) => deviceId === '5' ? [200, '<html>Log in</html>'] : [200, WORKING]
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/could not be reached or reported a fault/u) })
    })
  })

  describe('permission ends when the server stops proving it', () => {
    beforeEach(exhaust)
    const expectRefused = async (words: RegExp = /Not finished/u) => {
      await expect(confirmAndFinish()).rejects.toThrow(words)
      expect((await store.getMission!(missionId)).status).toBe('active')
      expect(await events('mission_finished_with_lost_history')).toEqual([])
    }

    it.each<[string, () => void]>([
      ['a refused login', () => { devices = [401] }],
      ['a server that cannot be reached', () => { devices = [0] }],
      ['no connection', () => { connection = null }],
      ['a fault for the comparison tracker', () => { history = (id) => id === '5' ? [400] : [503] }],
    ])('a later check that finds %s', async (_name, arrange) => {
      const before = { devices, history, connection }
      await signOff()
      arrange()
      expect(await check()).toMatchObject({ ready: false })
      ;({ devices, history, connection } = before)
      // Working again does not bring the old signature back.
      await expectRefused()
      // No connection is another login, so the waiting time starts again too.
      await exhaust()
      await signOff()
      expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
    })

    it.each<[string, string, number]>([
      ['a refused login', '/api/session', 401],
      ['a refused list of trackers', '/api/devices', 401],
      ['a request that never got through', '/api/positions', 0],
      ['a server fault', '/api/positions?deviceId=6&from=2027-01-01T00:00:00Z', 502],
      ['a hidden tracker', '/api/positions?deviceId=5&from=2027-01-01T00:00:00Z', 403],
    ])('ordinary tracking meets %s', async (_name, route, status) => {
      await signOff()
      hear(`http://synthetic.invalid${route}`, status)
      const before = asked.length
      await expectRefused()
      expect(asked).toHaveLength(before)
    })

    it('ordinary tracking being refused this tracker again changes nothing', async () => {
      await signOff()
      hear('http://synthetic.invalid/api/devices', 200)
      hear(`http://synthetic.invalid/api/positions?deviceId=5&from=${encodeURIComponent(from)}`, 400)
      expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
    })

    it.each<[string, () => void, RegExp]>([
      ['the login is refused', () => { devices = [401] }, /Not finished.*login/u],
      ['the server is gone', () => { devices = [0] }, /Not finished.*could not be reached/u],
      ['the history is back', () => { history = () => [200, []] }, /Not finished.*now answers/u],
      ['every tracker is refused', () => { history = () => [400] }, /Not finished.*other trackers/u],
    ])('asks the server again at Finish, and stops when %s', async (_name, arrange, words) => {
      await signOff()
      arrange()
      await expectRefused(words)
      // That signature is used up, even if the server recovers.
      devices = [200, [{ id: 5, name: 'Aoife’s tracker' }, { id: 6, name: 'Base tracker' }]]
      history = (deviceId) => deviceId === '5' ? [400] : [200, WORKING]
      await expectRefused()
    })

    it('a login refused after the last check, just before the record is written', async () => {
      await signOff()
      expect(await confirm()).toMatchObject({ code: 'done' })
      const late = authority.run(window, 'finishMission', [missionId, LOST], async () => {
        hear('http://synthetic.invalid/api/devices', 401)
        return store.finishMission!(missionId, LOST)
      })
      await expect(late).rejects.toThrow(/Not finished/u)
      expect((await store.getMission!(missionId)).status).toBe('active')
      expect(await events('mission_finished_with_lost_history')).toEqual([])
    })

    describe('at the last step, after the server was asked again', () => {
      const at = (hours: number) => encodeURIComponent(new Date(Date.parse(from) + hours * 60 * MINUTE).toISOString())
      const note = (route: string, status: number) => hear(`http://synthetic.invalid${route}`, status)
      const part = (deviceId: string, start: number, end: number) => `/api/positions?deviceId=${deviceId}&from=${at(start)}&to=${at(end)}`
      /** Finish, with something happening between taking the signature and writing the record. */
      const finishWhile = (happens: () => void) => authority.run(window, 'finishMission', [missionId, LOST], async () => {
        happens()
        return store.finishMission!(missionId, LOST)
      })
      beforeEach(async () => {
        devices = [200, [...devices[1] as Row[], { id: 7, name: 'Second base' }]]
        await signOff()
        expect(await confirm()).toMatchObject({ code: 'done' })
      })

      const ENDS: [string, () => void][] = [
        ['the comparison tracker is refused', () => note(part('6', 0, 2), 400)],
        ['another tracker is refused for another time', () => note(part('7', 4, 6), 410)],
        ['another tracker is refused and then works', () => { note(part('7', 4, 6), 404); note(part('7', 4, 6), 200) }],
        ['everyone’s current positions are refused', () => note('/api/positions', 404)],
        ['everyone’s current positions are refused and then work', () => { note('/api/positions', 400); note('/api/positions', 200) }],
        ['the list of trackers is refused', () => note('/api/devices', 404)],
        ['the list of groups meets a fault', () => note('/api/groups', 503)],
        ['the login is refused for groups', () => note('/api/groups', 401)],
        ['the second part of the missing period loads', () => note(part('5', 2, 4), 200)],
        ['a few minutes inside the missing period load', () => note(part('5', 3, 3.1), 200)],
        ['a wider period around the missing one loads', () => note(part('5', -1, 9), 200)],
        ['the time right up to the missing period loads', () => note(part('5', -2, 0), 200)],
        ['the missing tracker answers with no readable end', () => note(`/api/positions?deviceId=5&from=${at(3)}`, 200)],
        ['the computer sleeps or locks', () => authority.revokeAll()],
        ['the page reloads', () => { window.emit('did-start-navigation', { isMainFrame: true }) }],
        ['the window closes', () => { window.emit('destroyed') }],
      ]
      it.each(ENDS)('refuses when %s before Finish', async (_name, happens) => {
        happens()
        await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
        expect((await store.getMission!(missionId)).status).toBe('active')
        expect(await events('mission_finished_with_lost_history')).toEqual([])
      })
      it.each(ENDS)('refuses when %s just before the record is written', async (_name, happens) => {
        await expect(finishWhile(happens)).rejects.toThrow(/Not finished/u)
        expect((await store.getMission!(missionId)).status).toBe('active')
        expect(await events('mission_finished_with_lost_history')).toEqual([])
        // The signature was used up. A new one works once the server does again.
        await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
        await exhaust()
        await signOff()
        expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
      })

      // Every other shape and status is in lost-history-evidence.test.ts.
      it.each([['brackets around nonsense', '[{]'], ['a login page', '<html>Log in</html>'], ['half a list', '[{"id":1']])('refuses when a reply is %s', async (_name, text) => {
        await expect(finishWhile(() => hear(`http://synthetic.invalid${part('6', 0, 2)}`, 200, text))).rejects.toThrow(/Not finished/u)
        expect(await events('mission_finished_with_lost_history')).toEqual([])
      })

      it.each<[string, () => void]>([
        ['the comparison tracker no longer has the position it had', () => hear(`http://synthetic.invalid${part('6', -1, 2)}`, 200, '[]')],
        ['the comparison tracker has only other positions there', () => hear(`http://synthetic.invalid${part('6', -1, 2)}`, 200, JSON.stringify([fix('6', new Date(Date.parse(from) + MINUTE).toISOString())]))],
        ['another tracker’s positions are all unusable', () => hear(`http://synthetic.invalid${part('7', 5, 6)}`, 200, JSON.stringify([{ ...fix('7', new Date(Date.parse(from) + 5.5 * 60 * MINUTE).toISOString()), latitude: 999 }]))],
        ['the positions are another tracker’s', () => hear(`http://synthetic.invalid${part('7', 5, 6)}`, 200, JSON.stringify([fix('6', new Date(Date.parse(from) + 5.5 * 60 * MINUTE).toISOString())]))],
        ['nobody has a current position', () => hear('http://synthetic.invalid/api/positions', 200, '[]')],
        ['the comparison tracker leaves the list', () => hear('http://synthetic.invalid/api/devices', 200, '[{"id":5,"name":"Aoife’s tracker"},{"id":7,"name":"Second base"}]')],
        ['the missing tracker leaves the list', () => hear('http://synthetic.invalid/api/devices', 200, '[{"id":6,"name":"Base tracker"},{"id":7,"name":"Second base"}]')],
        ['the list is another server’s', () => hear('http://synthetic.invalid/api/devices', 200, '[{"id":5,"name":"Someone"},{"id":6,"name":"Else"}]')],
        ['the missing tracker starts to answer, and the rest never comes', () => authority.noteTrackingReply(`http://synthetic.invalid${part('5', 2, 4)}`, 200)],
      ])('refuses when a readable reply shows that %s', async (_name, happens) => {
        await expect(finishWhile(happens)).rejects.toThrow(/Not finished/u)
      })

      it('refuses when a tracker that is not on the server’s list is refused again', async () => {
        note(part('8', 0, 2), 400)
        await exhaust()
        await signOff()
        expect(await confirm()).toMatchObject({ code: 'done' })
        await expect(finishWhile(() => note(part('8', 0, 2), 400))).rejects.toThrow(/Not finished/u)
      })

      it('refuses when the real save is waiting its turn and the computer locks', async () => {
        const waiting = finish(LOST)
        authority.revokeAll()
        await expect(waiting).rejects.toThrow(/Not finished/u)
        expect((await store.getMission!(missionId)).status).toBe('active')
      })

      it('refuses when the signature is cancelled while Finish waits', async () => {
        await signOff()
        const { approval } = await ask({ action: 'askLostHistory', missionId, ...LOST })
        await ask({ action: 'approve', approvalId: approval!.approvalId, adminId: ids.One, passphrase: PASSPHRASES.One, reason: '' })
        await confirm()
        await expect(finishWhile(() => { void ask({ action: 'cancelApproval', approvalId: approval!.approvalId }) })).rejects.toThrow(/Not finished/u)
      })

      it.each<[string, () => void]>([
        ['ordinary tracking goes on working', () => {
          note('/api/devices', 200); note('/api/positions', 200); note('/api/groups', 200); note(part('6', 0, 2), 200); note(part('7', 4, 6), 200)
        }],
        ['the missing tracker is refused again, for any time', () => { note(part('5', 0, 2), 400); note(part('5', 2, 4), 404); note(part('5', 6, 7), 400) }],
        ['the missing tracker answers only for another time', () => { note(part('5', -2, -0.01), 200); note(part('5', 6, 7), 200) }],
        ['the account may not see groups', () => { note('/api/groups', 403); note('/api/groups', 404) }],
        ['another window reloads', () => { void ask({ action: 'status' }, Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false })) }],
      ])('still finishes when %s', async (_name, happens) => {
        expect(await finishWhile(happens)).toMatchObject({ status: 'finished' })
      })
    })

    it.each<[string, () => void]>([
      ['the list of trackers turns empty', () => hear('http://synthetic.invalid/api/devices', 200, '[]')],
      ['the comparison history is withdrawn', () => hear(`http://synthetic.invalid/api/positions?deviceId=6&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, 200, '[]')],
      ['the server refuses something else', () => hear('http://synthetic.invalid/api/devices', 404)],
    ])('%s at any moment from the signature to the saved Finish', async (_name, happens) => {
      const stays = async () => {
        await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
        expect((await store.getMission!(missionId)).status).toBe('active')
      }
      const sign = async () => { await exhaust(); expect(await signOff()).toMatchObject({ code: 'done' }) }
      const quiet = history
      // While the last check is asking.
      await sign()
      let count = 0
      history = (...question) => { if (count++ === 2) happens(); return quiet(...question) }
      expect(await confirm()).toMatchObject({ code: 'not_lost' })
      history = quiet
      await stays()
      // While the last check still reads what is missing, before it has asked anything.
      const real = store.readMissingHistory!
      let hook = () => {}
      store.readMissingHistory = async (id) => { const saved = await real(id); hook(); return saved }
      authority = build()
      await sign()
      hook = happens
      expect(await confirm()).toMatchObject({ code: 'not_lost' })
      hook = () => {}
      await stays()
      // Between the last check and Finish, and while Finish waits for the record.
      await sign()
      expect(await confirm()).toMatchObject({ code: 'done' })
      happens()
      await stays()
      await sign()
      expect(await confirm()).toMatchObject({ code: 'done' })
      await expect(authority.run(window, 'finishMission', [missionId, LOST], async () => { happens(); return store.finishMission!(missionId, LOST) })).rejects.toThrow(/Not finished/u)
      expect(await events('mission_finished_with_lost_history')).toEqual([])
      // Undisturbed, it still goes through.
      await sign()
      expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
    })

    describe('for a tracker this search has no record of', () => {
      const forget = () => sql((db) => db.prepare("DELETE FROM devices WHERE device_id = '5'").run())
      const sign = async () => { await exhaust(); expect(await signOff()).toMatchObject({ code: 'done' }) }
      const stays = async (finishing: Promise<unknown>) => {
        await expect(finishing).rejects.toThrow(/Not finished/u)
        expect((await store.getMission!(missionId)).status).toBe('active')
        expect(await events('mission_finished_with_lost_history')).toEqual([])
      }
      const finishWhile = (happens: () => unknown) => authority.run(window, 'finishMission', [missionId, LOST], async () => { await happens(); return store.finishMission!(missionId, LOST) })

      it('refuses when everything was refused and the second half is then empty', async () => {
        forget()
        await sign()
        const late = new Date(Date.parse(from) + 2.5 * 60 * MINUTE).toISOString()
        history = (deviceId, _start, end) => deviceId === '6' ? [200, WORKING] : end > late ? [200, []] : [400]
        expect(await confirm()).toMatchObject({ code: 'not_lost' })
        await stays(finish(LOST))
      })

      it('refuses when it was empty and any of it is refused just before the record is written', async () => {
        forget()
        history = (deviceId) => deviceId === '6' ? [200, WORKING] : [200, []]
        await sign()
        expect(await confirm()).toMatchObject({ code: 'done' })
        const middle = new Date(Date.parse(from) + 3 * 60 * MINUTE).toISOString()
        await stays(finishWhile(() => hear(`http://synthetic.invalid/api/positions?deviceId=5&from=${middle}&to=${to}`, 400)))
        await sign()
        expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
        expect((await events('mission_finished_with_lost_history'))[0]!.gaps).toMatchObject([{ device_name: null, server_answer: 'none' }])
      })

      it('refuses when the search gets a record of it after the last check, because its history can then be saved', async () => {
        forget()
        await sign()
        expect(await confirm()).toMatchObject({ code: 'done' })
        await stays(finishWhile(() => store.upsertDevice!({ mission_id: missionId, device_id: '5', name: 'Aoife’s tracker', color: '#ff0000', last_seen: null, status: 'offline' })))
      })
    })

    it.each<[string, () => void]>([
      ['a broken reply', () => hear('http://synthetic.invalid/api/positions', 200, '[{]')],
      ['a request nobody answered', () => hear('http://synthetic.invalid/api/devices', 0)],
      ['the computer sleeping', () => authority.revokeAll()],
    ])('%s while the server is being asked', async (_name, happens) => {
      history = (deviceId) => {
        if (deviceId === '5') happens()
        return deviceId === '5' ? [400] : [200, WORKING]
      }
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/during this check/u) })
      history = (deviceId) => deviceId === '5' ? [400] : [200, WORKING]
      // Trying again is a new question, with its own answer.
      expect(await check()).toMatchObject({ ready: true })
    })

    it('reads no ordinary reply in full unless there is a permission to keep', async () => {
      const parse = vi.spyOn(JSON, 'parse')
      const text = `[{"id":1,"deviceId":6,"synthetic":"marker"}]`
      const read = () => parse.mock.calls.filter(([input]) => input === text).length
      const url = `http://synthetic.invalid/api/positions?deviceId=6&from=${encodeURIComponent(from)}`
      hear(url, 200, text)
      expect(read()).toBe(0)
      await check()
      clock += 5 * MINUTE + 1
      hear(url, 200, text)
      expect(read()).toBe(0)
      await check()
      hear(url, 200, text)
      expect(read()).toBe(1)
      hear(url, 200, text)
      expect(read()).toBe(1)
      parse.mockRestore()
    })

    it('a login refused while the server is being asked', async () => {
      history = (deviceId) => {
        if (deviceId === '5') hear('http://synthetic.invalid/api/devices', 401)
        return deviceId === '5' ? [400] : [200, WORKING]
      }
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(/during this check/u) })
    })

    it('sleep or a cancelled signature while Finish is asking the server', async () => {
      await signOff()
      history = (deviceId) => {
        authority.revokeAll()
        return deviceId === '5' ? [400] : [200, WORKING]
      }
      await expectRefused()
    })
  })

  describe('recording goes on until the last decision', () => {
    /** The real gate in the window: while it is closed, no new position is saved to this search. */
    function gate() {
      const delivery = createRejectionEvidenceDelivery({ missionStore: {} as never, applyRejections: () => undefined, applyEvidenceHealth: () => undefined })
      const boundary = createIngestEvidenceFinalizationBoundary({
        finishMission: (_id: string, signOff?: unknown) => finish(signOff), finalizeMission: async () => undefined, unlockFinalizedMission: async () => undefined,
      }, delivery)
      const isRecording = () => {
        const observation = delivery.beginMissionObservation(missionId)
        observation.complete()
        return observation.missionId === missionId
      }
      return { finishInWindow: () => boundary.finishMission!(missionId, LOST), isRecording }
    }

    it.each([['and then finishes', true], ['and then refuses', false]])('keeps saving while the server is asked, %s', async (_name, works) => {
      const { finishInWindow, isRecording } = gate()
      await exhaust()
      await signOff()
      const recording: boolean[] = []
      history = (deviceId) => {
        recording.push(isRecording())
        return deviceId === '5' ? [400] : works ? [200, WORKING] : [503]
      }
      await confirm()
      if (works) await finishInWindow()
      else await expect(finishInWindow()).rejects.toThrow(/Not finished/u)
      expect(recording.length).toBeGreaterThan(1)
      expect(recording).not.toContain(false)
      expect(isRecording()).toBe(!works)
    })

    it('asks the server nothing during Finish itself, and refuses without a fresh answer', async () => {
      await exhaust()
      await signOff()
      const before = asked.length
      await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
      expect(asked).toHaveLength(before)
      await signOff()
      expect(await confirm()).toMatchObject({ code: 'done' })
      clock += MINUTE + 1
      await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
      await signOff()
      await confirm()
      const confirmed = asked.length
      await finish(LOST)
      expect(asked).toHaveLength(confirmed)
    })

    it('refuses when more goes missing, or the answer grows old, after the last question', async () => {
      await exhaust()
      await signOff()
      await confirm()
      await store.addMissionParticipant!({ mission_id: missionId, kind: 'device', ref: '6', effective_from: from, confirmed_by: 'Synthetic' })
      await expect(finish(LOST)).rejects.toThrow(/Not finished/u)
      expect((await store.getMission!(missionId)).status).toBe('active')
    })

    it('refuses when the answer grows old while Finish waits for the record', async () => {
      await exhaust()
      await signOff()
      await confirm()
      await expect(authority.run(window, 'finishMission', [missionId, LOST], async () => {
        clock += MINUTE + 1
        return store.finishMission!(missionId, LOST)
      })).rejects.toThrow(/Not finished/u)
    })
  })

  it('judges a position exactly as ordinary tracking does', () => {
    const good = { ...fix('6', '2027-01-02T10:00:00.000+00:00'), valid: true }
    const changes: Row[] = [
      {}, { latitude: '52.1' }, { latitude: '' }, { latitude: ' ' }, { latitude: null }, { latitude: 90 }, { latitude: -90.1 }, { longitude: 180 }, { longitude: 181 },
      { latitude: 0, longitude: 0 }, { latitude: 0 }, { latitude: true }, { latitude: [52] }, { latitude: Infinity }, { id: 0 }, { id: 1.5 }, { id: 'x' }, { id: '7' }, { deviceId: -1 },
      { valid: false }, { valid: null }, { valid: 'true' }, { fixTime: null, deviceTime: good.fixTime }, { fixTime: '2027-02-30T10:00:00Z' }, { fixTime: '2028-02-29T10:00:00Z' },
      { fixTime: '2027-01-02' }, { fixTime: '2027-01-02T10:00:00' }, { fixTime: '2027-01-02T24:00:00Z' }, { fixTime: '2027-01-02T10:00:00+14:00' }, { fixTime: '2027-01-02T10:00:00+14:01' },
      { fixTime: '2027-01-02T10:00:60Z' }, { fixTime: 1 }, { fixTime: ' 2027-01-02T10:00:00z ' },
    ]
    for (const change of changes) {
      const row = { ...good, ...change }
      let expected: number | null = null
      try { expected = Date.parse(normalizeTraccarBreadcrumbPosition(row as never, 'live').timestamp) } catch { /* not kept */ }
      expect(readUsablePositionTime(row), JSON.stringify(change)).toBe(expected)
    }
  })

  describe('evidence still being saved, or damaged, is not lost history', () => {
    const scopeOf = () => createHash('sha256').update(missionId).digest('hex').slice(0, 16)
    const reopen = async (extra: Row, whileClosed = async () => {}) => {
      await (store.prepareClose as unknown as (() => Promise<void>) | undefined)?.()
      store.close()
      await whileClosed()
      store = open(extra)
      authority = build()
      await exhaust()
    }
    const rejected = () => ({
      deliveryId: 'synthetic-delivery', anomalyKey: 'source:123', deviceId: '5', sourcePositionId: '123',
      reasonClass: 'invalid_coordinates', receivedAt: from,
      canonicalEvidence: { content_fingerprint: '0123456789abcdef', source_position_id: '123', device_id: '5', latitude: 200 },
    })
    const deliver = () => store.recordIngestRejections!({ mission_id: missionId, rejections: [rejected()] })
    const lose = () => store.recordIngestEvidenceLoss!({ mission_id: missionId, reason: 'renderer_pending_evidence_lost' })
    const incident = { incident_id: 'synthetic-incident' }
    const stage = () => store.stageRendererEvidenceIncident!({ ...incident, scopes: [{ mission_id: missionId, scope_reason: 'active_mission' }] })
    const reason = async () => (await store.getIngestEvidenceHealth!(missionId)).reason
    const expectBlocked = async (words: RegExp) => {
      expect(await check()).toMatchObject({ ready: false, blocked: expect.stringMatching(words) })
      expect(await ask({ action: 'askLostHistory', missionId, ...LOST })).toMatchObject({ code: 'not_lost' })
    }

    it('blocks while the window still holds evidence, and lets go once it is saved', async () => {
      await exhaust()
      await stage()
      expect(await reason()).toBe('renderer_evidence_pending')
      await expectBlocked(/still being saved/u)
      await store.resolveRendererEvidenceIncidents!({ ...incident, outcome: 'drained' })
      expect(await check()).toMatchObject({ ready: true })
    })

    it('stops Finish itself when that begins after the signature', async () => {
      await exhaust()
      await signOff()
      expect(await confirm()).toMatchObject({ code: 'done' })
      const late = authority.run(window, 'finishMission', [missionId, LOST], async () => {
        await stage()
        return store.finishMission!(missionId, LOST)
      })
      await expect(late).rejects.toThrow(/still being saved/u)
      expect((await store.getMission!(missionId)).status).toBe('active')
    })

    it('blocks for a saved file that has not reached the record', async () => {
      await reopen({ ingestEvidenceFaultInjection: { failProjection: true } })
      await deliver()
      expect(await store.getIngestEvidenceHealth!(missionId)).toMatchObject({ pendingCount: 1 })
      await expectBlocked(/still being saved/u)
    })

    it.each(['outbox_removal_failed', 'ledger_projection_failed'])('blocks for %s with nothing else waiting', async (failure) => {
      await reopen({}, () => writeFile(path.join(directory, 'ingest-anomaly-outbox', `degraded-health-${scopeOf()}.json.marker`),
        JSON.stringify({ reasons: [failure], recoveryKeys: {}, lossGeneration: 0, rendererEvidenceContexts: {} })))
      expect(await store.getIngestEvidenceHealth!(missionId)).toMatchObject({ state: 'degraded', reason: failure, pendingCount: 0, corruptCount: 0 })
      await expectBlocked(/damaged or its storage has failed/u)
    })

    it('blocks for a damaged saved file', async () => {
      await writeFile(path.join(directory, 'ingest-anomaly-outbox', `${scopeOf()}-${'b'.repeat(64)}.json.corrupt`), 'synthetic damage')
      expect(await store.getIngestEvidenceHealth!(missionId)).toMatchObject({ corruptCount: 1 })
      await exhaust()
      await expectBlocked(/damaged/u)
    })

    it('allows an earlier loss that has its own sign-off', async () => {
      await lose()
      await exhaust()
      await signOff()
      expect(await confirmAndFinish()).toMatchObject({ status: 'finished' })
    })

    it.each<[string, Row, () => Promise<unknown>]>([
      ['storage that has failed', { ingestEvidenceFaultInjection: { failStage: true } }, deliver],
      ['evidence that could not be read', {}, () => store.recordIngestRejections!({ mission_id: missionId, rejections: [{ ...rejected(), canonicalEvidence: null }] })],
      ['evidence the window still holds', {}, stage],
    ])('an earlier loss does not hide %s', async (_name, extra, fail) => {
      await reopen(extra)
      await lose()
      await fail()
      // The one reason shown is still the earlier loss.
      expect(await reason()).toBe('renderer_pending_evidence_lost')
      await expectBlocked(/still being saved|damaged/u)
    })
  })

  it('keeps each period’s own answer when two periods start missing at the same time', async () => {
    const mid = new Date(Date.parse(from) + 2 * 60 * MINUTE).toISOString()
    await store.upsertParticipantBackfillCheckpoint!({
      mission_id: missionId, traccar_device_id: '5', window_from: from, window_to: to, reconciled_until: mid, completed: false,
    })
    sql((db) => db.prepare(`INSERT INTO participant_backfill_checkpoints
      SELECT mission_id, traccar_device_id, ?, window_to, reconciled_until, completed, updated_at FROM participant_backfill_checkpoints`).run(mid))
    const missing = (await store.readMissingHistory!(missionId)).missing as Row[]
    expect(missing.map((gap) => gap.missingFrom)).toEqual([mid, mid])
    const approval = {
      approvalId: 'synthetic', reason: REASON, approvers: [{ admin_name: 'Admin One' }],
      evidence: { confirmation: CONFIRMATION, comparedWith: ['6'], checkedAt: from,
        gaps: missing.map((gap, index) => ({ ...gap, answer: index === 0 ? 'refused' : 'none', listed: true, tries: 3 + index, firstAt: from })) },
    }
    expect(buildLostHistoryRecord({ approval, missing }).gaps).toMatchObject([
      { window_from: from, server_answer: 'refused', refusals: 3 }, { window_from: mid, server_answer: 'none', refusals: 4 },
    ])
  })

  it('lets a tracker with no saved record go when the server holds nothing for it', async () => {
    sql((db) => db.prepare("DELETE FROM devices WHERE device_id = '5'").run())
    history = (deviceId) => deviceId === '5' ? [200, []] : [200, WORKING]
    await exhaust()
    await signOff()
    await confirmAndFinish()
    expect((await events('mission_finished_with_lost_history'))[0]!.gaps).toMatchObject([{ traccar_device_id: '5', device_name: null, server_answer: 'none' }])
  })

  it('leaves an ordinary Finish alone, and refuses the exception when nothing is missing', async () => {
    await store.upsertParticipantBackfillCheckpoint!({
      mission_id: missionId, traccar_device_id: '5', window_from: from, window_to: to, reconciled_until: to, completed: true,
    })
    expect(await ask({ action: 'askLostHistory', missionId, ...LOST })).toMatchObject({ code: 'not_lost', lostHistory: { blocked: expect.stringMatching(/Nothing is missing/u) } })
    expect(await finish()).toMatchObject({ status: 'finished' })
    expect(await store.listMissions!()).toMatchObject([{ id: missionId }])
    expect((await store.listMissions!() as unknown as Row[])[0]).not.toHaveProperty('lost_history')
  })

  it('keeps the warning through restart, lock, archive clean-up, restore and the next callout', async () => {
    await exhaust()
    await signOff()
    await confirmAndFinish()
    const warning = { adminName: 'Admin One', confirmation: CONFIRMATION, reason: REASON, gaps: [{ deviceId: '5', missingFrom: from, missingTo: to }] }
    const expectWarning = async () => {
      const mission = (await store.listMissions!() as unknown as Row[]).find((row) => row.id === missionId)
      expect(mission).toMatchObject({ lost_history: warning })
    }
    const review = () => store.readMissionReview!({ missionId, includeTelemetry: false, auditLimit: 1 })
    await expectWarning()
    expect(await review()).toMatchObject({ lostHistory: warning })

    await (store.prepareClose as unknown as (() => Promise<void>) | undefined)?.()
    store.close()
    store = open()
    await expectWarning()

    await store.finalizeMission!(missionId, custody)
    expect(await review()).toMatchObject({ lostHistory: warning })
    await withTwoAdmins(store).unlockFinalizedMission!({ mission_id: missionId, reason: 'Synthetic correction.' })
    await expectWarning()
    expect(await review()).toMatchObject({ lostHistory: warning })

    const next = await store.createMission!({ name: 'Next callout' })
    expect(next).toMatchObject({ status: 'active' })
    expect(await store.finishMission!(next.id)).toMatchObject({ status: 'finished' })
  }, 60_000)

  it('shows the admin every missing period, and a cancelled sign-off finishes nothing', async () => {
    await exhaust()
    const asked = (await ask({ action: 'askLostHistory', missionId, ...LOST })).approval!
    expect(asked.lines.filter((line) => line.startsWith('Missing:'))).toHaveLength(1)
    await ask({ action: 'approve', approvalId: asked.approvalId, adminId: ids.One, passphrase: PASSPHRASES.One, reason: '' })
    await ask({ action: 'cancelApproval', approvalId: asked.approvalId })
    await expect(confirmAndFinish()).rejects.toThrow(/Not finished/u)
    // Asking again is a new question, with nobody's signature on it.
    const again = (await ask({ action: 'askLostHistory', missionId, ...LOST })).approval!
    expect(again).toMatchObject({ approvedBy: [] })
    expect(again.approvalId).not.toBe(asked.approvalId)
    expect(await events('mission_finished_with_lost_history')).toEqual([])
  })

  it('lists more than ten missing periods in full before it is signed', async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({ deviceId: `${100 + index}`, deviceName: `Lost ${index + 1}`, windowFrom: from, missingFrom: from, missingTo: to, savedPositions: 0 }))
    const real = store.readMissingHistory!
    store.readMissingHistory = async (id) => ({ ...await real(id), missing: many, stamp: 'synthetic' })
    history = (deviceId) => Number(deviceId) >= 100 ? [400] : [200, WORKING]
    authority = build()
    await exhaust()
    const { approval } = await ask({ action: 'askLostHistory', missionId, ...LOST })
    expect(approval!.lines.filter((line) => line.startsWith('Missing:'))).toHaveLength(12)
  })

  it('leaves saved days and tracks alone, and records the same tracker in the next callout', async () => {
    const position = (id: string, timestamp: string) => ({
      source_position_id: id, device_id: '5', lat: 52, lon: -9.7, timestamp, timestamp_source: 'fix', data_origin: 'live',
    })
    await store.createOuting!({ mission_id: missionId, label: 'Day 1' })
    await store.addPositionsBulk!({ mission_id: missionId, positions: [position('1', from)] })
    const days = await store.listOutings!(missionId)
    const tracks = await store.listPositions!(missionId, '5')
    expect(days).toHaveLength(1)
    expect(tracks).toHaveLength(1)
    await exhaust()
    await signOff()
    await confirmAndFinish()
    expect(await store.listOutings!(missionId)).toEqual(days)
    expect(await store.listPositions!(missionId, '5')).toEqual(tracks)

    const next = (await store.createMission!({ name: 'Next callout' })).id as string
    await store.upsertDevice!({ mission_id: next, device_id: '5', name: 'Aoife’s tracker', color: '#ff0000', last_seen: null, status: 'online' })
    await store.addPositionsBulk!({ mission_id: next, positions: [position('2', new Date().toISOString())] })
    expect(await store.listPositions!(next, '5')).toHaveLength(1)
    expect(await store.listPositions!(missionId, '5')).toEqual(tracks)
    expect((await store.getMission!(next)).lost_history).toBeUndefined()
    await store.finishMission!(next)
    expect((await store.listMissionEvents!(next) as unknown as Row[]).map((event) => event.event_type)).not.toContain('mission_finished_with_lost_history')
  })

  it('still warns when its own record cannot be read', async () => {
    await exhaust()
    await signOff()
    await confirmAndFinish()
    sql((db) => db.prepare("UPDATE mission_events SET details_json = '{}' WHERE event_type = 'mission_finished_with_lost_history'").run())
    expect(((await store.listMissions!()) as unknown as Row[])[0]).toMatchObject({ lost_history: { unreadable: true, gaps: [] } })
  })
})

describe('accepting other lost evidence [DON-220]', () => {
  it('no longer accepts a name from the Admin Roster', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'sar-loss-name-'))
    const store = createElectronMissionStore({ userDataPath: directory, readAdminRoster: async () => ['Roster Name'] })
    try {
      const mission = await store.createMission!({ name: 'Synthetic search' })
      await store.recordIngestEvidenceLoss!({ mission_id: mission.id, reason: 'renderer_pending_evidence_lost' })
      await store.finishMission!(mission.id)
      const input = { mission_id: mission.id, admin_name: 'Roster Name', reason: 'Crash.' }
      await expect(store.acknowledgeIngestEvidenceLoss!(input)).rejects.toThrow(/admin must sign/u)
      const signed = await withTwoAdmins(store).acknowledgeIngestEvidenceLoss!({ mission_id: mission.id, reason: 'Crash.' })
      expect(signed).toMatchObject({ acknowledgedLoss: { adminName: 'Duty Admin' } })
    } finally {
      store.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
