import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { asLostHistorySigner } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
type Row = Record<string, unknown>
type Approval = { approvalId: string; title: string; lines: string[]; reason: string | null; approvedBy: string[] }
type Reply = { code: string; state: string; ready: boolean; admins: { adminId: string; adminName: string }[]; approval?: Approval; ticket?: string; recoveryCode?: string }
type Sender = EventEmitter & { id: number; isDestroyed(): boolean }
type Method = (...args: unknown[]) => Promise<Row>
type Authority = {
  request(sender: Sender, input: Row): Promise<Reply>
  run<T>(sender: Sender, method: string, args: unknown[], task: () => Promise<T>): Promise<T>
  revokeAll(): void
}
const { createAdminAuthority } = require('../../electron/admin-authority.cjs') as { createAdminAuthority(options: Row): Authority }
const { createSettingsAccess } = require('../../electron/settings-access.cjs') as {
  createSettingsAccess(options: Row): { request(sender: Sender, input: Row): Promise<Row>; status(sender: Sender): Promise<{ state: string }>; isSharedPassphrase(value: string): Promise<boolean> }
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: Row): Record<string, Method> & { close(): void }
}

const Database = require('better-sqlite3') as new (file: string) => { prepare(sql: string): { run(...values: unknown[]): unknown }; close(): void }

const SHARED = 'synthetic shared settings words'
const PASSPHRASES = { One: 'synthetic passphrase one', Two: 'synthetic passphrase two', Three: 'synthetic passphrase three' }
const MARKER = { type: 'ipp_lkp', name: 'IPP', lat: 52.0599, lon: -9.5045, irish_grid_e: 480000, irish_grid_n: 580000, display_order: 0, label_size: 14 }
const custody = { passphrase: 'Four calm words 2026!', recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' }

// Real passphrase hashing and real archives take seconds on a busy computer, as in the other archive suites.
vi.setConfig({ testTimeout: 30_000 })

describe('two admins for every change to a closed search [DON-220]', () => {
  let directory: string
  let clock: number
  let store: ReturnType<typeof createElectronMissionStore>
  let settings: ReturnType<typeof createSettingsAccess>
  let authority: Authority
  let window: Sender
  let ids: Record<string, string>

  const sender = (id: number): Sender => Object.assign(new EventEmitter(), { id, isDestroyed: () => false })
  const ask = (input: Row, from = window) => authority.request(from, input)
  /** Sends one store request the way the app's window does. */
  const call = (method: string, ...args: unknown[]) => authority.run(window, method, args, () => store[method]!(...args))
  /** Sends a request that must need approval, and returns that approval. */
  async function refused(method: string, ...args: unknown[]): Promise<Approval> {
    const error = await call(method, ...args).then(() => null, (reason: Error) => reason)
    const approvalId = /\[admin-approval:([0-9a-f-]{36})\]/u.exec(error?.message ?? '')?.[1]
    expect(error?.message).toMatch(/Two admins must approve/u)
    return (await ask({ action: 'readApproval', approvalId })).approval!
  }
  const approve = (approvalId: string, who: keyof typeof PASSPHRASES, more: Row = {}) =>
    ask({ action: 'approve', approvalId, adminId: ids[who], passphrase: PASSPHRASES[who], reason: 'Wrong label on the day.', ...more })
  async function approveBoth(approvalId: string) {
    expect((await approve(approvalId, 'One')).code).toBe('done')
    expect((await approve(approvalId, 'Two')).approval?.approvedBy).toEqual(['Admin One', 'Admin Two'])
  }
  async function enrol(who: keyof typeof PASSPHRASES) {
    const begun = await ask({ action: 'beginEnrolment', adminName: `Admin ${who}`, passphrase: PASSPHRASES[who] })
    if (begun.code !== 'confirm') return begun
    const done = await ask({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
    ids[who] = done.admins.find((admin) => admin.adminName === `Admin ${who}`)?.adminId ?? ''
    return done
  }
  async function closedSearch(locked = false) {
    const mission = await store.createMission!({ name: 'Synthetic closed search', first_day: 'Day 1' })
    const marker = await store.upsertMarker!({ mission_id: mission.id, ...MARKER, name: 'Glove' })
    await store.finishMission!(mission.id)
    if (locked) await store.finalizeMission!(mission.id, custody)
    const [day] = await store.listOutings!(mission.id) as unknown as Row[]
    return { mission, marker, day: day! }
  }
  const events = async (missionId: unknown) => (await store.listMissionEvents!(missionId) as unknown as { event_type: string; details_json: string }[])
    .map((event) => ({ type: event.event_type, details: JSON.parse(event.details_json ?? 'null') as Row }))

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-two-admins-'))
    clock = 0
    ids = {}
    window = sender(1)
    const monotonic = () => clock
    settings = createSettingsAccess({ userDataPath: directory, monotonic })
    store = createElectronMissionStore({ userDataPath: directory, readAdminRoster: async () => ['Roster Name', 'Other Name'] })
    authority = createAdminAuthority({
      userDataPath: directory, monotonic, settingsAccess: settings, readMission: store.getMission, readSubject: store.readClosedEditSubject,
    })
    const setup = await settings.request(window, { action: 'beginSetup', passphrase: SHARED })
    await settings.request(window, { action: 'confirm', ticket: setup.ticket, recoveryCode: setup.recoveryCode })
  })
  afterEach(async () => {
    store.close()
    await rm(directory, { recursive: true, force: true })
  })

  describe('who can become an admin', () => {
    it('sets up the first two only while protected settings are unlocked', async () => {
      await settings.request(window, { action: 'lock' })
      expect((await enrol('One')).code).toBe('not_allowed')
      await settings.request(window, { action: 'unlock', passphrase: SHARED })
      expect((await enrol('One')).code).toBe('done')
      expect(await enrol('Two')).toMatchObject({ code: 'done', ready: true })
    })

    it('does not use settings protection that was never set up', async () => {
      const bare = createAdminAuthority({
        userDataPath: directory, settingsAccess: { ...settings, status: async () => ({ state: 'unconfigured' }) }, readMission: store.getMission, readSubject: store.readClosedEditSubject,
      })
      expect((await bare.request(window, { action: 'beginEnrolment', adminName: 'Admin One', passphrase: PASSPHRASES.One })).code).toBe('not_allowed')
    })

    it('refuses the shared passphrase, or one person’s passphrase, for both', async () => {
      expect((await ask({ action: 'beginEnrolment', adminName: 'Admin One', passphrase: SHARED })).code).toBe('shared')
      await enrol('One')
      expect((await ask({ action: 'beginEnrolment', adminName: 'Admin Two', passphrase: PASSPHRASES.One })).code).toBe('shared')
    })

    it('needs two enrolled admins for a third, even with settings unlocked and names on the roster', async () => {
      await enrol('One')
      await enrol('Two')
      expect((await settings.status(window)).state).toBe('unlocked')
      expect((await enrol('Three')).code).toBe('not_allowed')
      const { approval } = await ask({ action: 'askToAdd', adminName: 'Admin Three' })
      expect((await approve(approval!.approvalId, 'One')).code).toBe('done')
      expect((await approve(approval!.approvalId, 'One')).code).toBe('same')
      expect((await enrol('Three')).code).toBe('not_allowed')
      expect((await approve(approval!.approvalId, 'Two')).code).toBe('done')
      // Approved for this name only.
      expect((await ask({ action: 'beginEnrolment', adminName: 'Someone Else', passphrase: PASSPHRASES.Three })).code).toBe('not_allowed')
      expect((await enrol('Three')).code).toBe('done')
      // And once only.
      expect((await ask({ action: 'beginEnrolment', adminName: 'Admin Four', passphrase: 'synthetic passphrase four' })).code).toBe('not_allowed')
    })

    it('resets someone only with two others, so the last two can never reset each other', async () => {
      await enrol('One')
      await enrol('Two')
      expect((await ask({ action: 'askToReset', adminId: ids.Two })).code).toBe('too_few')
      const add = await ask({ action: 'askToAdd', adminName: 'Admin Three' })
      await approveBoth(add.approval!.approvalId)
      await enrol('Three')
      const reset = await ask({ action: 'askToReset', adminId: ids.Three })
      expect((await approve(reset.approval!.approvalId, 'Three')).code).toBe('excluded')
      await approveBoth(reset.approval!.approvalId)
      const begun = await ask({ action: 'beginReset', adminId: ids.Three, passphrase: 'synthetic passphrase four' })
      expect((await ask({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })).code).toBe('done')
    })
  })

  describe('closed searches', () => {
    beforeEach(async () => {
      await enrol('One')
      await enrol('Two')
    })

    it.each([
      ['a day name', 'renameOuting', () => ({ label: 'Day one' })],
      ['an end time', 'editOutingBoundaries', (day: Row) => ({ ended_at: new Date(Date.parse(String(day.started_at)) + 1).toISOString() })],
    ])('needs both for %s, records both, and needs both again to undo it', async (_label, method, change) => {
      const { mission, day } = await closedSearch()
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      const input = { mission_id: mission.id, outing_id: day.id, ...change(day) }
      const approval = await refused(method, input)
      expect(approval).toMatchObject({ reason: null, approvedBy: [] })
      expect(approval.lines.join('\n')).toMatch(/Search: Synthetic closed search[\s\S]*→/u)
      await approve(approval.approvalId, 'One')
      await refused(method, input)
      expect(await store.listOutings!(mission.id)).toEqual([day])
      await approve(approval.approvalId, 'Two')
      await call(method, input)
      const recorded = await events(mission.id)
      expect(recorded.at(-2)).toMatchObject({
        type: 'closed_edit_approved',
        details: { admin_name: 'Admin One', reason: 'Wrong label on the day.', approval_rule: 'two_admins', approvals: [{ admin_name: 'Admin One', admin_id: ids.One }, { admin_name: 'Admin Two', admin_id: ids.Two }] },
      })
      expect(JSON.stringify(recorded)).not.toMatch(/synthetic passphrase/u)
      await refused(method, { mission_id: mission.id, outing_id: day.id, label: day.label, ended_at: day.ended_at })
      // The same request again is a new change too.
      if (method === 'renameOuting') await refused(method, { ...input, label: 'Day 1' })
    })

    it('lists the approval before its change, however long the change takes', async () => {
      const { mission, marker } = await closedSearch()
      await approveBoth((await refused('deleteMarker', marker.id)).approvalId)
      // The change takes its own time first, then is saved later.
      const RealDate = Date
      let later = 0
      globalThis.Date = class extends RealDate {
        constructor(...value: []) { super(...value); if (value.length === 0) this.setTime(RealDate.now() + (later += 5)) }
      } as DateConstructor
      try {
        await call('deleteMarker', marker.id)
      } finally {
        globalThis.Date = RealDate
      }
      expect((await events(mission.id)).slice(-2).map(({ type }) => type)).toEqual(['closed_edit_approved', 'marker_deleted'])
    })

    it('uses an approval for those exact contents, once', async () => {
      const { mission, marker } = await closedSearch()
      const input = { ...marker, name: 'Left glove' }
      await approveBoth((await refused('upsertMarker', input)).approvalId)
      await refused('upsertMarker', { ...input, lat: 53 })
      await refused('deleteMarker', marker.id)
      expect(await call('upsertMarker', input)).toMatchObject({ name: 'Left glove' })
      await refused('upsertMarker', { ...input, name: 'Glove' })
      expect((await events(mission.id)).filter(({ type }) => type === 'closed_edit_approved')).toHaveLength(1)
    })

    it('ends an approval when anything else changes in the search first', async () => {
      const { mission, marker, day } = await closedSearch()
      const first = { ...marker, name: 'Left glove' }
      const second = { mission_id: mission.id, outing_id: day.id, label: 'Day one' }
      await approveBoth((await refused('upsertMarker', first)).approvalId)
      await approveBoth((await refused('renameOuting', second)).approvalId)
      await call('renameOuting', second)
      const again = await refused('upsertMarker', first)
      expect(again.approvedBy).toEqual([])
      expect(await store.getMarker!(marker.id)).toMatchObject({ name: 'Glove' })
    })

    it.each([
      ['it is too old', () => { clock += 10 * 60_000 }],
      ['the computer slept or locked', () => authority.revokeAll()],
      ['the page reloaded', () => { window.emit('did-start-navigation', { isMainFrame: true }) }],
    ])('needs approval again once %s', async (_label, interrupt) => {
      const { marker } = await closedSearch()
      await approveBoth((await refused('deleteMarker', marker.id)).approvalId)
      interrupt()
      expect((await refused('deleteMarker', marker.id)).approvedBy).toEqual([])
    })

    it('needs approval again when the computer locks while an approved change waits to be saved', async () => {
      const { mission, marker } = await closedSearch()
      await approveBoth((await refused('deleteMarker', marker.id)).approvalId)
      await expect(authority.run(window, 'deleteMarker', [marker.id], async () => {
        authority.revokeAll()
        return store.deleteMarker!(marker.id)
      })).rejects.toThrow(/Two admins must approve/u)
      expect(await store.getMarker!(marker.id)).toMatchObject({ name: 'Glove' })
      expect((await events(mission.id)).some(({ type }) => type === 'closed_edit_approved')).toBe(false)
    })

    it('does not let another window use, read or finish an approval', async () => {
      const { marker } = await closedSearch()
      const approval = await refused('deleteMarker', marker.id)
      const other = sender(2)
      expect((await ask({ action: 'readApproval', approvalId: approval.approvalId }, other)).code).toBe('expired')
      expect((await ask({ action: 'approve', approvalId: approval.approvalId, adminId: ids.One, passphrase: PASSPHRASES.One, reason: 'x' }, other)).code).toBe('expired')
      await approveBoth(approval.approvalId)
      await expect(authority.run(other, 'deleteMarker', [marker.id], () => store.deleteMarker!(marker.id))).rejects.toThrow(/Two admins/u)
    })

    it('refuses a name, the shared passphrase, someone else’s passphrase or a blank reason', async () => {
      const { marker } = await closedSearch()
      const { approvalId } = await refused('deleteMarker', marker.id)
      expect((await ask({ action: 'approve', approvalId, adminId: 'Roster Name', passphrase: PASSPHRASES.One, reason: 'x' })).code).toBe('unknown')
      expect((await approve(approvalId, 'One', { passphrase: SHARED })).code).toBe('wrong')
      expect((await approve(approvalId, 'One', { passphrase: PASSPHRASES.Two })).code).toBe('wrong')
      expect((await approve(approvalId, 'One', { reason: ' ' })).code).toBe('reason')
    })

    it('records nothing when the approved change is refused for another reason', async () => {
      const { mission, day } = await closedSearch()
      const input = { mission_id: mission.id, outing_id: day.id, ended_at: '2000-01-01T00:00:00.000Z' }
      await approveBoth((await refused('editOutingBoundaries', input)).approvalId)
      await expect(call('editOutingBoundaries', input)).rejects.toThrow(/end must be after/u)
      expect((await events(mission.id)).some(({ type }) => type === 'closed_edit_approved')).toBe(false)
    })

    it('needs both to reopen a locked search, then both again for each change', async () => {
      const { mission, marker } = await closedSearch(true)
      const input = { mission_id: mission.id, reason: 'Marker is in the wrong place.' }
      const approval = await refused('unlockFinalizedMission', input)
      expect(approval).toMatchObject({ title: 'Reopen a locked search', reason: 'Marker is in the wrong place.' })
      await approveBoth(approval.approvalId)
      expect(await call('unlockFinalizedMission', input)).toMatchObject({ status: 'finished' })
      expect((await events(mission.id)).at(-1)).toMatchObject({
        type: 'mission_unlocked', details: { admin_name: 'Admin One', reason: input.reason, approvals: [{ admin_name: 'Admin One' }, { admin_name: 'Admin Two' }] },
      })
      await refused('deleteMarker', marker.id)
      // Locking it again is an ordinary operation, and keeps the record.
      await expect(store.finalizeMission!(mission.id, custody)).resolves.toMatchObject({ mission: { status: 'finalized' } })
      await refused('unlockFinalizedMission', input)
    })

    it('does not reopen a later lock with an approval given for an earlier one [DON-278]', async () => {
      const { mission } = await closedSearch(true)
      const [first, second] = ['First request.', 'Second request.'].map((reason) => ({ mission_id: mission.id, reason }))
      const approval = await refused('unlockFinalizedMission', first)
      await approveBoth(approval.approvalId)
      await approveBoth((await refused('unlockFinalizedMission', second)).approvalId)
      await call('unlockFinalizedMission', second)
      await store.finalizeMission!(mission.id, custody)
      expect((await refused('unlockFinalizedMission', first)).approvalId).not.toBe(approval.approvalId)
      await expect(store.getMission!(mission.id)).resolves.toMatchObject({ status: 'finalized' })
    })

    it('still reads and locks again a search one named person reopened before this rule, and now needs both for a change', async () => {
      const { mission, marker } = await closedSearch(true)
      const input = { mission_id: mission.id, reason: 'Reopened by an earlier version.' }
      await approveBoth((await refused('unlockFinalizedMission', input)).approvalId)
      await call('unlockFinalizedMission', input)
      const db = new Database(path.join(directory, 'mission-store.sqlite'))
      const old = JSON.stringify({ admin_name: 'Roster Name', reason: input.reason, resulting_status: 'finished' })
      db.prepare("UPDATE mission_events SET details_json = ? WHERE mission_id = ? AND event_type = 'mission_unlocked'").run(old, mission.id)
      db.close()

      expect((await events(mission.id)).at(-1)).toEqual({ type: 'mission_unlocked', details: JSON.parse(old) })
      const approval = await refused('deleteMarker', marker.id)
      await approveBoth(approval.approvalId)
      await call('deleteMarker', marker.id)
      const locked = await store.finalizeMission!(mission.id, custody) as unknown as { archive: Row }
      expect(locked.archive).toMatchObject({ supplement_authority: 'Roster Name', supplement_reason: input.reason })
    })

    it('cannot be bypassed by naming admins or calling the store without an approval', async () => {
      const { mission, marker } = await closedSearch(true)
      await expect(store.unlockFinalizedMission!({ mission_id: mission.id, admin_name: 'Roster Name', reason: 'x' })).rejects.toThrow(/Two admins/u)
      await expect(store.deleteMarker!(marker.id)).rejects.toThrow(/two admins/u)
      await expect(store.getMission!(mission.id)).resolves.toMatchObject({ status: 'finalized' })
    })

    it('leaves a running search alone', async () => {
      const mission = await store.createMission!({ name: 'Synthetic running search', first_day: 'Day 1' })
      const [day] = await store.listOutings!(mission.id) as unknown as Row[]
      await call('renameOuting', { mission_id: mission.id, outing_id: day!.id, label: 'Day one' })
      await call('upsertMarker', { mission_id: mission.id, ...MARKER, name: 'Glove' })
      expect((await events(mission.id)).some(({ type }) => type === 'closed_edit_approved')).toBe(false)
    })
  })

  describe('what an approval covers, and when it ends', () => {
    const shown = (value: unknown) => new Date(String(value)).toLocaleString('en-IE', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    })
    /** Adds the third admin, so that one can be reset by the other two. */
    async function enrolThird() {
      await approveBoth((await ask({ action: 'askToAdd', adminName: 'Admin Three' })).approval!.approvalId)
      expect((await enrol('Three')).code).toBe('done')
    }
    /** Whether the contents of one ordinary save are read at all before the save. */
    async function readsOrdinarySave() {
      let reads = 0
      const input = Object.defineProperty({}, 'name', { enumerable: true, get: () => { reads += 1; return 'Glove' } })
      await authority.run(window, 'upsertMarker', [input], async () => null)
      return reads > 0
    }
    beforeEach(async () => {
      await enrol('One')
      await enrol('Two')
    })

    it.each([
      ['before a passphrase is chosen', async () => { await ask({ action: 'cancel' }) }],
      ['at the recovery code', async () => {
        expect((await ask({ action: 'beginReset', adminId: ids.Three, passphrase: 'synthetic passphrase four' })).code).toBe('confirm')
        await ask({ action: 'cancel' })
      }],
      ['because the code came too late', async () => {
        const begun = await ask({ action: 'beginReset', adminId: ids.Three, passphrase: 'synthetic passphrase four' })
        expect((await ask({ action: 'confirm', ticket: 'another', recoveryCode: begun.recoveryCode })).code).toBe('expired')
      }],
    ])('ends the approval of a reset given up %s', async (_label, giveUp) => {
      await enrolThird()
      const first = await ask({ action: 'askToReset', adminId: ids.Three })
      await approveBoth(first.approval!.approvalId)
      await giveUp()
      expect((await ask({ action: 'beginReset', adminId: ids.Three, passphrase: 'synthetic passphrase five' })).code).toBe('not_allowed')
      const again = (await ask({ action: 'askToReset', adminId: ids.Three })).approval!
      expect(again.approvalId).not.toBe(first.approval!.approvalId)
      expect(again.approvedBy).toEqual([])
      expect((await ask({ action: 'approve', approvalId: again.approvalId, adminId: ids.One, passphrase: '', reason: '' })).code).not.toBe('done')
    })

    it('never answers a new question with an approval that was already finished', async () => {
      const first = (await ask({ action: 'askToAdd', adminName: 'Admin Three' })).approval!
      await approveBoth(first.approvalId)
      const again = (await ask({ action: 'askToAdd', adminName: 'Admin Three' })).approval!
      expect(again).toMatchObject({ approvedBy: [] })
      expect((await ask({ action: 'approve', approvalId: first.approvalId, adminId: ids.One, passphrase: '', reason: '' })).code).toBe('expired')
      expect((await enrol('Three')).code).toBe('not_allowed')
    })

    it('keeps the approval while a mistyped passphrase or code can still be put right', async () => {
      await approveBoth((await ask({ action: 'askToAdd', adminName: 'Admin Three' })).approval!.approvalId)
      expect((await ask({ action: 'beginEnrolment', adminName: 'Admin Three', passphrase: PASSPHRASES.One })).code).toBe('shared')
      const begun = await ask({ action: 'beginEnrolment', adminName: 'Admin Three', passphrase: PASSPHRASES.Three })
      expect((await ask({ action: 'confirm', ticket: begun.ticket, recoveryCode: 'wrong' })).code).toBe('mismatch')
      expect((await ask({ action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })).code).toBe('done')
    })

    it('leaves another window’s approval alone when one window cancels', async () => {
      const { marker } = await closedSearch()
      const approval = await refused('deleteMarker', marker.id)
      await approveBoth(approval.approvalId)
      await ask({ action: 'cancel' }, sender(2))
      await ask({ action: 'cancel' })
      expect(await call('deleteMarker', marker.id)).toBe(true)
    })

    it('does not read ordinary saves while another kind of approval is waiting to be used', async () => {
      const { marker } = await closedSearch()
      await approveBoth((await refused('deleteMarker', marker.id)).approvalId)
      expect(await readsOrdinarySave()).toBe(false)
      await approveBoth((await ask({ action: 'askToAdd', adminName: 'Admin Three' })).approval!.approvalId)
      expect(await readsOrdinarySave()).toBe(false)
    })

    it('says a name is taken or the list is full before anyone is asked to approve', async () => {
      expect((await ask({ action: 'askToAdd', adminName: ' admin  TWO ' })).code).toBe('exists')
      await enrolThird()
      const reset = (await ask({ action: 'askToReset', adminId: ids.Three })).approval as Approval & { excludeAdminId?: string }
      expect(reset.excludeAdminId).toBe(ids.Three)
    })

    it('shows, and then saves, the end time that was asked for', async () => {
      const { mission, day } = await closedSearch()
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      await expect(call('endOuting', { mission_id: mission.id, outing_id: day.id })).rejects.toThrow(/time this day ended/u)
      const input = { mission_id: mission.id, outing_id: day.id, ended_at: new Date().toISOString() }
      const approval = await refused('endOuting', input)
      expect(approval.lines).toContain(`ended at: blank → ${shown(input.ended_at)}`)
      await approveBoth(approval.approvalId)
      await new Promise((resolve) => { setTimeout(resolve, 20) })
      expect(await call('endOuting', input)).toMatchObject({ ended_at: input.ended_at })
    })

    it('never lets the clock choose a helicopter’s time on a closed search', async () => {
      const mission = await store.createMission!({ name: 'Synthetic closed search' })
      const saved = await store.upsertHelicopter!({ mission_id: mission.id, slot_key: 'slot_1', call_sign: 'Rescue 115', hex_id: null, lat: 52, lon: -9.7 })
      await store.finishMission!(mission.id)
      const rest: Row = { ...saved }
      delete rest.last_update
      const change = { ...rest, lat: 52.1, expected: saved }
      await expect(call('upsertHelicopter', change)).rejects.toThrow(/Enter Last Update/u)
      await expect(call('upsertHelicopter', { ...change, last_update: null })).rejects.toThrow(/Enter Last Update/u)
      const time = '2027-01-01T12:00:00.000Z'
      const approval = await refused('upsertHelicopter', { ...change, last_update: time })
      expect(approval.lines).toContain(`last update: ${shown(saved.last_update)} → ${shown(time)}`)
      // A change that leaves the position alone keeps its saved time.
      await refused('upsertHelicopter', { ...rest, call_sign: 'Rescue 117', expected: saved })
    })

    it('names the track, the day it leaves and the day it goes to', async () => {
      const mission = await store.createMission!({ name: 'Synthetic closed search', first_day: 'Day 1' })
      const [first] = await store.listOutings!(mission.id) as unknown as Row[]
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      await store.endOuting!({ mission_id: mission.id, outing_id: first!.id })
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      const second = await store.createOuting!({ mission_id: mission.id, label: 'Day 2' })
      const track = await store.upsertGpxImport!({
        mission_id: mission.id, source_path: '/synthetic/private/route.gpx', file_name: 'route.gpx', display_name: 'Ridge route',
        geometry_json: JSON.stringify({ type: 'LineString', coordinates: [[-9.7, 52], [-9.6, 52.1]] }), metadata_json: null,
      })
      const move = (outing_id: unknown, expected_revision_sequence: number) =>
        ({ import_id: track.id, outing_id, expected_source_path: '/synthetic/private/route.gpx', expected_revision_sequence })
      await store.assignGpxImportToOuting!(move(first!.id, Number(track.revision_sequence)))
      await store.finishMission!(mission.id)
      const { lines } = await refused('assignGpxImportToOuting', move(second.id, Number(track.revision_sequence) + 1))
      expect(lines).toEqual(['Search: Synthetic closed search', 'Item: Ridge route', 'search day: Day 1 → Day 2'])
    })

    it('names the day, helicopter, area, team and assignment each change is about', async () => {
      const mission = await store.createMission!({ name: 'Synthetic closed search', first_day: 'Day 1' })
      const [day] = await store.listOutings!(mission.id) as unknown as Row[]
      const clue = await store.upsertMarker!({ mission_id: mission.id, ...MARKER, type: 'clue', name: 'Glove' })
      const aircraft = { mission_id: mission.id, slot_key: 'slot_1', call_sign: 'Rescue 115', hex_id: 'abc123', lat: 52, lon: -9.7, last_update: '2027-01-01T12:00:00.000Z' }
      const helicopter = await store.upsertHelicopter!(aircraft)
      const area = await store.upsertSearchArea!({
        mission_id: mission.id, name: 'North face', updated_by: 'Synthetic',
        geometry_json: JSON.stringify({ type: 'Polygon', coordinates: [[[-9.7, 52], [-9.6, 52], [-9.6, 52.1], [-9.7, 52]]] }),
      })
      for (const [device_id, name] of [['5', 'Aoife'], ['6', 'Brian']]) {
        await store.upsertDevice!({ mission_id: mission.id, device_id, name, color: '#ff0000', last_seen: null, status: 'offline' })
      }
      await store.selectMissionParticipants!({
        mission_id: mission.id, groups: [], devices: [{ traccar_device_id: '5' }], selected_by: 'Synthetic',
      })
      const people = await store.listMissionParticipants!(mission.id) as unknown as Row[]
      const assignment = { mission_id: mission.id, search_area_id: area.id, outing_id: day!.id, team_id: 'Hill Team', participant_ids: people.map((person) => person.id) }
      const assigned = await store.upsertSearchAssignment!(assignment)
      await asLostHistorySigner(String(mission.id), store, () => store.finishMission!(mission.id, { confirmation: 'Synthetic.', reason: 'Synthetic.' }))

      const day1 = await refused('upsertMarker', { ...clue, received_day_id: day!.id, expected_day: null, expected_day_revision: clue.day_revision ?? null })
      expect(day1.lines).toEqual(expect.arrayContaining(['Item: Glove', 'received day: blank → Day 1']))
      expect(day1.lines.join()).not.toContain('expected')
      const gone = await refused('deleteHelicopter', helicopter.id, helicopter)
      expect(gone.lines).toContain('Item: Rescue 115')
      const moved = await refused('upsertHelicopter', { ...helicopter, hex_id: 'def456' })
      expect(moved.lines).toEqual(expect.arrayContaining(['Item: Rescue 115', 'hex id: abc123 → def456']))
      const given = await refused('upsertSearchAssignment', { ...assignment, id: 'synthetic-assignment-2' })
      expect(given.lines).toEqual(expect.arrayContaining(['search area: North face', 'search day: Day 1', 'team: Hill Team', 'participants: Aoife']))
      const pass = await refused('upsertSearchPass', {
        mission_id: mission.id, search_area_id: area.id, assignment_id: assigned.id, started_at: String(day!.started_at),
        ended_at: null, outcome: 'full', coordinator_name: 'Synthetic',
      })
      expect(pass.lines).toEqual(expect.arrayContaining(['search area: North face', 'assignment: Hill Team, North face, Day 1', 'outcome: full']))
    })

    it('lists every change, never a count of ones it left out', async () => {
      const { marker } = await closedSearch()
      const { lines } = await refused('upsertMarker', {
        ...marker, name: 'n', description: 'd', lat: 53, lon: -9, irish_grid_e: 1, irish_grid_n: 2, display_order: 3, subject_category: 's',
        clue_type: 'c', confidence: 0.5, found_by: 'f', hazard_type: 'h', severity: 'v', condition: 'x', treatment: 't', evacuation_priority: 'p', label_size: 20,
      })
      expect(lines.join()).not.toMatch(/more changes/u)
      expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/^label size: /u)]))
    })

    it('shows a reason smuggled into another change, and still asks the admins for theirs', async () => {
      const { marker, mission } = await closedSearch()
      const smuggled = `${'x'.repeat(5_000)}\u0000`
      const input = { ...marker, name: 'Left glove', reason: smuggled }
      const approval = await refused('upsertMarker', input)
      expect(approval.reason).toBeNull()
      expect((await approve(approval.approvalId, 'One', { reason: smuggled })).code).toBe('reason')
      await approveBoth(approval.approvalId)
      await call('upsertMarker', input)
      const recorded = (await events(mission.id)).find(({ type }) => type === 'closed_edit_approved')!
      expect(recorded.details.reason).toBe('Wrong label on the day.')
      expect(JSON.stringify(recorded).length).toBeLessThan(5_000)
    })

    it.each([
      ['endOuting', { ended_at: '2099-01-01T00:00:00.000Z' }], ['renameOuting', { label: 'Day one' }], ['editOutingBoundaries', { label: 'Day one' }],
    ])('refuses %s when the record of the reopening is damaged, as for every other change', async (method, change) => {
      const { mission, marker, day } = await closedSearch(true)
      const unlock = { mission_id: mission.id, reason: 'Synthetic.' }
      await approveBoth((await refused('unlockFinalizedMission', unlock)).approvalId)
      await call('unlockFinalizedMission', unlock)
      const db = new Database(path.join(directory, 'mission-store.sqlite'))
      db.prepare("UPDATE mission_events SET details_json = '{}' WHERE mission_id = ? AND event_type = 'mission_unlocked'").run(mission.id)
      db.close()
      await expect(call('deleteMarker', marker.id)).rejects.toThrow(/authorization audit is invalid/u)
      await expect(call(method, { mission_id: mission.id, outing_id: day.id, ...change })).rejects.toThrow(/authorization audit is invalid/u)
    })

    it('signs for lost evidence with the longest reason its own record takes, and no unreadable characters', async () => {
      const mission = await store.createMission!({ name: 'Synthetic closed search' })
      await store.recordIngestEvidenceLoss!({ mission_id: mission.id, reason: 'renderer_pending_evidence_lost' })
      await store.finishMission!(mission.id)
      const accept = (reason: string) => call('acknowledgeIngestEvidenceLoss', { mission_id: mission.id, reason }).then(() => '', (error: Error) => error.message)
      expect(await accept('Bad\u0000text')).toMatch(/characters that cannot be saved/u)
      const reason = '山'.repeat(2_000)
      const approvalId = /\[admin-approval:([0-9a-f-]{36})\]/u.exec(await accept(reason))![1]
      expect((await ask({ action: 'readApproval', approvalId })).approval).toMatchObject({ reason, needed: 1 })
      expect((await approve(approvalId!, 'One')).code).toBe('done')
      expect(await accept(reason)).toBe('')
      expect((await events(mission.id)).at(-1)).toMatchObject({ type: 'mission_evidence_loss_acknowledged', details: { reason, approval_rule: 'one_admin' } })
    })

    it('records no approval for an approved change that changed nothing', async () => {
      const { mission, day } = await closedSearch()
      const input = { mission_id: mission.id, outing_id: day.id, started_at: day.started_at, label: day.label }
      await approveBoth((await refused('editOutingBoundaries', input)).approvalId)
      await call('editOutingBoundaries', input)
      expect((await events(mission.id)).map(({ type }) => type)).not.toContain('closed_edit_approved')
    })

    it('records one approval when both the times and the name change', async () => {
      const { mission, day } = await closedSearch()
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      const input = { mission_id: mission.id, outing_id: day.id, ended_at: new Date().toISOString(), label: 'Day one' }
      await approveBoth((await refused('editOutingBoundaries', input)).approvalId)
      await call('editOutingBoundaries', input)
      expect((await events(mission.id)).slice(-3).map(({ type }) => type)).toEqual(['closed_edit_approved', 'outing_boundaries_edited', 'outing_renamed'])
    })

    it('checks that a restore is possible before two admins are asked', async () => {
      const running = await store.createMission!({ name: 'Synthetic running search' })
      const check = store.assertUnlockApproved!
      await expect(check('no-such-search', 'archive')).rejects.toThrow(/not found/iu)
      await expect(check(running.id, 'archive')).rejects.toThrow(/Only finalized/u)
      await store.finishMission!(running.id)
      await expect(check(running.id, 'archive')).rejects.toThrow(/Only finalized/u)
      await store.finalizeMission!(running.id, custody)
      await expect(check(running.id, 'another-archive')).rejects.toThrow(/not the current finalization/u)
    })
  })

  it('says where to set admins up when there are not two', async () => {
    const { marker } = await closedSearch()
    await enrol('One')
    await expect(call('deleteMarker', marker.id)).rejects.toThrow(/Open Settings, Mission defaults, Admin sign-off/u)
  })
})
