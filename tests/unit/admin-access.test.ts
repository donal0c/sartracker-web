import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
type Admin = { adminId: string; adminName: string; enrolledAt: string; enrolledBy: string }
type Reply = {
  code: string; copyWarning?: boolean; ticket?: string; recoveryCode?: string; retryAfterMs?: number
  proof?: Admin & { verifiedAt: string }; admin?: Admin
}
type Access = {
  list(): Promise<{ state: string; copyWarning: boolean; admins: Admin[] }>
  verify(input: unknown): Promise<Reply>
  beginEnrolment(input: unknown): Promise<Reply>
  beginReset(input: unknown): Promise<Reply>
  beginRecovery(input: unknown): Promise<Reply>
  confirm(input: unknown): Promise<Reply>
  cancel(ticket: string): void
  revokeAll(): void
}
const { createAdminAccess } = require('../../electron/admin-access.cjs') as {
  createAdminAccess(options: Record<string, unknown>): Access
}
const { createSettingsAccess } = require('../../electron/settings-access.cjs') as {
  createSettingsAccess(options: Record<string, unknown>): {
    request(sender: object, input: object): Promise<{ code: string; copyWarning?: boolean; ticket?: string; recoveryCode?: string }>
    isSharedPassphrase(value: unknown): Promise<boolean>
  }
}

const FIRST = 'synthetic passphrase one'
const SECOND = 'synthetic passphrase two'
const THIRD = 'synthetic passphrase three'
const SHARED = 'synthetic shared settings words'
const FILES = ['admin-access.json', 'admin-access.backup.json', 'admin-access.enrolled.json'] as const

describe('personal admin proof [DON-220]', () => {
  let directory: string
  let clock: number
  let log: ReturnType<typeof vi.fn>
  let allow: ReturnType<typeof vi.fn>
  let shared: (value: unknown) => Promise<boolean>
  const file = (name: string) => path.join(directory, name)
  const open = () => createAdminAccess({
    userDataPath: directory, monotonic: () => clock, log,
    isSharedPassphrase: (value: unknown) => shared(value), authorizeChange: allow,
  })

  /** Runs one whole synthetic enrolment. */
  async function enrol(access: Access, adminName: string, passphrase: string) {
    const begun = await access.beginEnrolment({ adminName, passphrase })
    expect(begun.code).toBe('confirm')
    const done = await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })
    expect(done.code).toBe('done')
    return { adminId: done.admin!.adminId, recoveryCode: begun.recoveryCode! }
  }

  /** Sets up real settings protection beside the admin files, with SHARED as its passphrase. */
  async function protectSettings() {
    const settings = createSettingsAccess({ userDataPath: directory })
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
    const begun = await settings.request(sender, { action: 'beginSetup', passphrase: SHARED })
    expect(await settings.request(sender, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'done' })
    shared = settings.isSharedPassphrase
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-admin-access-'))
    clock = 0
    log = vi.fn()
    // After the first two, answers as if the first two enrolled had approved.
    allow = vi.fn(async ({ enrolled }: { enrolled: number }) => ({
      how: 'synthetic_test',
      approvedBy: enrolled < 2 ? [] : (await open().list()).admins.slice(0, 2).map((admin) => admin.adminId),
    }))
    shared = async () => false
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  describe('proof', () => {
    it('proves each admin by their own passphrase only, offline and after restart', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      const access = open()
      const proof = await access.verify({ adminId: one.adminId, passphrase: FIRST })
      expect(proof).toMatchObject({ code: 'done', proof: { adminId: one.adminId, adminName: 'Admin One', enrolledBy: 'synthetic_test' } })
      expect(Date.parse(proof.proof!.verifiedAt)).not.toBeNaN()
      expect(await access.verify({ adminId: two.adminId, passphrase: SECOND })).toMatchObject({ code: 'done', proof: { adminId: two.adminId } })
      expect(two.adminId).not.toBe(one.adminId)
      expect(await access.verify({ adminId: one.adminId, passphrase: SECOND })).toEqual({ code: 'wrong' })
      expect(await access.verify({ adminId: two.adminId, passphrase: FIRST })).toEqual({ code: 'wrong' })
    })

    it.each([
      ['a name alone', { adminName: 'Admin One' }, 'unknown'],
      ['a name as the id', { adminId: 'Admin One', passphrase: FIRST }, 'unknown'],
      ['nothing', undefined, 'unknown'],
    ])('accepts no proof from %s', async (_label, input, code) => {
      await enrol(open(), 'Admin One', FIRST)
      expect(await open().verify(input)).toEqual({ code })
    })

    it('accepts neither an absent passphrase nor the recovery code as a passphrase', async () => {
      const { adminId, recoveryCode } = await enrol(open(), 'Admin One', FIRST)
      expect(await open().verify({ adminId })).toEqual({ code: 'wrong' })
      expect(await open().verify({ adminId, passphrase: recoveryCode })).toEqual({ code: 'wrong' })
    })

    it('slows repeated mistakes for that admin only, and never locks them out', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      const access = open()
      for (let attempt = 0; attempt < 3; attempt += 1) expect((await access.verify({ adminId: one.adminId, passphrase: THIRD })).code).toBe('wrong')
      const waiting = await access.verify({ adminId: one.adminId, passphrase: FIRST })
      expect(waiting).toMatchObject({ code: 'wait' })
      expect(waiting.retryAfterMs).toBeGreaterThan(0)
      expect(waiting.retryAfterMs).toBeLessThanOrEqual(30_000)
      expect(await access.verify({ adminId: two.adminId, passphrase: SECOND })).toMatchObject({ code: 'done' })
      clock += waiting.retryAfterMs!
      expect(await access.verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
    })

    it('runs one check at a time and discards one still running when access is revoked', async () => {
      const { adminId } = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const pair = await Promise.all([access.verify({ adminId, passphrase: FIRST }), access.verify({ adminId, passphrase: FIRST })])
      expect(pair.map((reply) => reply.code).sort()).toEqual(['busy', 'done'])
      const checking = access.verify({ adminId, passphrase: FIRST })
      access.revokeAll()
      expect(await checking).toEqual({ code: 'cancelled' })
    })

    it('accepts the longest accented name and passphrase, typed either way', async () => {
      const adminName = 'é'.repeat(80)
      const { adminId } = await enrol(open(), adminName, 'é'.repeat(512))
      expect(await open().verify({ adminId, passphrase: 'é'.repeat(512).normalize('NFD') })).toMatchObject({ code: 'done', proof: { adminName } })
      expect(await open().beginEnrolment({ adminName: 'é'.repeat(81), passphrase: SECOND })).toEqual({ code: 'name' })
    })
  })

  describe('a passphrase several people know', () => {
    it('refuses the shared settings passphrase when choosing one and when recovering', async () => {
      await protectSettings()
      expect(await open().beginEnrolment({ adminName: 'Admin One', passphrase: SHARED })).toEqual({ code: 'shared' })
      const { adminId, recoveryCode } = await enrol(open(), 'Admin One', FIRST)
      expect(await open().beginRecovery({ adminId, recoveryCode, passphrase: SHARED })).toEqual({ code: 'shared' })
      expect(await open().verify({ adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
    })

    it('stops accepting a personal passphrase that later becomes the shared one', async () => {
      const { adminId } = await enrol(open(), 'Admin One', SHARED)
      expect(await open().verify({ adminId, passphrase: SHARED })).toMatchObject({ code: 'done' })
      await protectSettings()
      expect(await open().verify({ adminId, passphrase: SHARED })).toEqual({ code: 'shared' })
    })

    it('refuses a passphrase another admin already uses', async () => {
      await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      expect(await open().beginEnrolment({ adminName: 'Admin Three', passphrase: FIRST })).toEqual({ code: 'shared' })
      expect(await open().beginRecovery({ ...two, passphrase: FIRST })).toEqual({ code: 'shared' })
    })

    it('gives no proof while the shared passphrase cannot be checked', async () => {
      const { adminId } = await enrol(open(), 'Admin One', FIRST)
      await protectSettings()
      await writeFile(file('settings-access.json'), '{')
      await writeFile(file('settings-access.backup.json'), '{')
      expect(await open().verify({ adminId, passphrase: FIRST })).toEqual({ code: 'unchecked' })
    })
  })

  describe('enrolment', () => {
    it('saves nothing until the recovery code is typed back', async () => {
      const access = open()
      const begun = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: 'A'.repeat(40) })).toEqual({ code: 'mismatch' })
      expect(await readdir(directory)).toEqual([])
      access.cancel(begun.ticket!)
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'expired' })
      expect(await access.list()).toEqual({ state: 'unconfigured', copyWarning: false, admins: [] })
    })

    it.each([null, undefined, true, 'two_admins', { how: 'Free text', approvedBy: [] }, { how: 'first_setup' }])('refuses when the rule answers %j', async (answer) => {
      allow.mockResolvedValue(answer)
      expect(await open().beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })).toEqual({ code: 'not_allowed' })
    })

    it('asks the rule again at the moment of saving', async () => {
      const access = open()
      const begun = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      allow.mockResolvedValue(null)
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'not_allowed' })
      expect(await readdir(directory)).toEqual([])
    })

    it('cannot be created without an enrolment rule or the shared-passphrase check', () => {
      expect(() => createAdminAccess({ userDataPath: directory, isSharedPassphrase: shared })).toThrow(/enrolment rule/u)
      expect(() => createAdminAccess({ userDataPath: directory, authorizeChange: allow })).toThrow(/shared-passphrase/u)
    })

    it.each(['admin one', ' Admin  One ', 'ADMIN ONE'])('treats %j as the same person as Admin One', async (adminName) => {
      await enrol(open(), 'Admin One', FIRST)
      expect(await open().beginEnrolment({ adminName, passphrase: SECOND })).toEqual({ code: 'exists' })
    })

    it.each([['', FIRST, 'name'], ['Line\nbreak', FIRST, 'name'], [42, FIRST, 'name'], ['Admin One', 'short', 'weak'], ['Admin One', undefined, 'weak']])(
      'refuses the name %j with passphrase %j', async (adminName, passphrase, code) => {
        expect(await open().beginEnrolment({ adminName, passphrase })).toEqual({ code })
      })

    it('lets only the first of two prepared enrolments save, losing neither admin silently', async () => {
      const [access, other] = [open(), open()]
      const one = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      const two = await other.beginEnrolment({ adminName: 'Admin Two', passphrase: SECOND })
      expect(await access.confirm({ ticket: one.ticket, recoveryCode: one.recoveryCode })).toMatchObject({ code: 'done' })
      expect(await other.confirm({ ticket: two.ticket, recoveryCode: two.recoveryCode })).toEqual({ code: 'expired' })
      expect((await open().list()).admins.map((admin) => admin.adminName)).toEqual(['Admin One'])
    })

    it('stores and logs no secret, returns no hash, and keeps its files private', async () => {
      const access = open()
      const { adminId, recoveryCode } = await enrol(access, 'Admin One', FIRST)
      await access.verify({ adminId, passphrase: SECOND })
      const proof = await access.verify({ adminId, passphrase: FIRST })
      expect((await readdir(directory)).sort()).toEqual([...FILES].sort())
      for (const name of FILES) {
        const contents = await readFile(file(name), 'utf8')
        for (const secret of [FIRST, recoveryCode, recoveryCode.replaceAll('-', '')]) expect(contents).not.toContain(secret)
        if (process.platform !== 'win32') expect((await stat(file(name))).mode & 0o777).toBe(0o600)
      }
      expect(JSON.stringify([log.mock.calls, proof, await access.list()])).not.toMatch(new RegExp(`${FIRST}|${SECOND}|${recoveryCode}|[0-9a-f]{64}`, 'u'))
    })
  })

  describe('adding or resetting after the first two', () => {
    it('refuses one approver, an unknown approver, or first setup used again', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      for (const approvedBy of [[], [one.adminId], [one.adminId, one.adminId], [one.adminId, 'someone']]) {
        allow.mockResolvedValue({ how: 'first_setup', approvedBy })
        expect(await open().beginEnrolment({ adminName: 'Admin Three', passphrase: THIRD })).toEqual({ code: 'not_allowed' })
        expect(await open().beginReset({ adminId: two.adminId, passphrase: THIRD })).toEqual({ code: 'not_allowed' })
      }
    })

    it('resets an admin for two others, never with that admin as one of them', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      const three = await enrol(open(), 'Admin Three', THIRD)
      allow.mockResolvedValue({ how: 'two_admins', approvedBy: [one.adminId, three.adminId] })
      const next = 'synthetic passphrase four'
      expect(await open().beginReset({ adminId: three.adminId, passphrase: next })).toEqual({ code: 'not_allowed' })
      allow.mockResolvedValue({ how: 'two_admins', approvedBy: [one.adminId, two.adminId] })
      const access = open()
      const begun = await access.beginReset({ adminId: three.adminId, passphrase: next })
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toMatchObject({ code: 'done', admin: { adminId: three.adminId, adminName: 'Admin Three' } })
      expect(await open().verify({ adminId: three.adminId, passphrase: THIRD })).toEqual({ code: 'wrong' })
      expect(await open().beginRecovery({ ...three, passphrase: THIRD })).toEqual({ code: 'wrong' })
      expect(await open().verify({ adminId: three.adminId, passphrase: next })).toMatchObject({ code: 'done' })
      const { record } = JSON.parse(await readFile(file(FILES[0]), 'utf8'))
      expect(record.history.at(-1)).toMatchObject({ action: 'reset', adminId: three.adminId, how: 'two_admins', approvedBy: [one.adminId, two.adminId] })
    })
  })

  describe('one-use recovery', () => {
    it('replaces the passphrase and code, keeps the same person, and leaves others alone', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      const before = (await open().list()).admins.find((admin) => admin.adminId === one.adminId)
      const access = open()
      const begun = await access.beginRecovery({ adminId: one.adminId, recoveryCode: one.recoveryCode.toLowerCase().replaceAll('-', ' '), passphrase: THIRD })
      expect(begun.code).toBe('confirm')
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'done', admin: before, copyWarning: false })

      const restarted = open()
      expect(await restarted.verify({ adminId: one.adminId, passphrase: FIRST })).toEqual({ code: 'wrong' })
      expect(await restarted.beginRecovery({ ...one, passphrase: FIRST })).toEqual({ code: 'wrong' })
      expect(await restarted.verify({ adminId: one.adminId, passphrase: THIRD })).toMatchObject({ code: 'done' })
      expect(await restarted.verify({ adminId: two.adminId, passphrase: SECOND })).toMatchObject({ code: 'done' })
      expect(await restarted.beginRecovery({ adminId: one.adminId, recoveryCode: begun.recoveryCode, passphrase: FIRST })).toMatchObject({ code: 'confirm' })
    })

    it('does not let one admin recover another', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const two = await enrol(open(), 'Admin Two', SECOND)
      expect(await open().beginRecovery({ adminId: two.adminId, recoveryCode: one.recoveryCode, passphrase: THIRD })).toEqual({ code: 'wrong' })
    })

    it('leaves the old passphrase and code working when interrupted or expired before confirming', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const begun = await access.beginRecovery({ ...one, passphrase: SECOND })
      clock += 30 * 60_000
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'expired' })
      expect(await open().verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
      expect(await open().beginRecovery({ ...one, passphrase: SECOND })).toMatchObject({ code: 'confirm' })
    })

    it('uses one code once when two recoveries are prepared together', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const [left, right] = [open(), open()]
      const first = await left.beginRecovery({ ...one, passphrase: SECOND })
      const second = await right.beginRecovery({ ...one, passphrase: THIRD })
      expect(await left.confirm({ ticket: first.ticket, recoveryCode: first.recoveryCode })).toMatchObject({ code: 'done' })
      expect(await right.confirm({ ticket: second.ticket, recoveryCode: second.recoveryCode })).toEqual({ code: 'expired' })
      expect(await open().verify({ adminId: one.adminId, passphrase: SECOND })).toMatchObject({ code: 'done' })
    })

    it.each([0, 1, 2])('leaves exactly one working passphrase if storage stops at write %i', async (failAt) => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const begun = await access.beginRecovery({ ...one, passphrase: SECOND })
      const fs = require('node:fs/promises') as typeof import('node:fs/promises')
      const rename = fs.rename.bind(fs)
      let writes = 0
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (writes++ >= failAt) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return rename(from, to)
      })
      const reply = await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      vi.restoreAllMocks()
      expect(reply.code).toBe(failAt === 0 ? 'storage' : 'done')
      const [working, spent] = failAt === 0 ? [FIRST, SECOND] : [SECOND, FIRST]
      expect(await open().verify({ adminId: one.adminId, passphrase: working })).toMatchObject({ code: 'done' })
      expect(await open().verify({ adminId: one.adminId, passphrase: spent })).toEqual({ code: 'wrong' })
    })
  })

  describe('review findings', () => {
    /** Lets a test act while one of the awaited checks is still running. */
    const gate = () => {
      let open = () => undefined as void
      let reached = () => undefined as void
      const opened = new Promise<void>((resolve) => { open = resolve })
      const waiting = new Promise<void>((resolve) => { reached = resolve })
      return { open: () => open(), waiting, hold: async () => { reached(); await opened } }
    }

    it('lets exactly one of two truly simultaneous recoveries succeed', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const [left, right] = [open(), open()]
      const first = await left.beginRecovery({ ...one, passphrase: SECOND })
      const second = await right.beginRecovery({ ...one, passphrase: THIRD })
      const replies = await Promise.all([
        left.confirm({ ticket: first.ticket, recoveryCode: first.recoveryCode }),
        right.confirm({ ticket: second.ticket, recoveryCode: second.recoveryCode }),
      ])
      expect(replies.map((reply) => reply.code).sort()).toEqual(['done', 'expired'])
      const [kept, lost] = replies[0]!.code === 'done' ? [SECOND, THIRD] : [THIRD, SECOND]
      expect(await open().verify({ adminId: one.adminId, passphrase: kept })).toMatchObject({ code: 'done' })
      expect(await open().verify({ adminId: one.adminId, passphrase: lost })).toEqual({ code: 'wrong' })
    })

    it.each([
      ['cancelled', (access: Access, ticket: string) => access.cancel(ticket), 'cancelled'],
      ['revoked', (access: Access) => access.revokeAll(), 'cancelled'],
      ['expired', () => { clock += 30 * 60_000 }, 'expired'],
    ])('saves nothing when %s while permission is still being checked', async (_label, interrupt, code) => {
      const access = open()
      const begun = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      const held = gate()
      allow.mockImplementation(async () => { await held.hold(); return { how: 'synthetic_test', approvedBy: [] } })
      const confirming = access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      await held.waiting
      interrupt(access, begun.ticket!)
      held.open()
      expect(await confirming).toEqual({ code })
      expect(await readdir(directory)).toEqual([])
    })

    it('keeps the old recovery code if the new passphrase became shared before saving', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const begun = await access.beginRecovery({ ...one, passphrase: SHARED })
      await protectSettings()
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'shared' })
      expect(await open().verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
      expect(await open().beginRecovery({ ...one, passphrase: SECOND })).toMatchObject({ code: 'confirm' })
    })

    it.each([1, 2])('says so when only some files were saved (stopped at write %i)', async (failAt) => {
      const access = open()
      const begun = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      const fs = require('node:fs/promises') as typeof import('node:fs/promises')
      const rename = fs.rename.bind(fs)
      let writes = 0
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (writes++ >= failAt) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return rename(from, to)
      })
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toMatchObject({ code: 'done', copyWarning: true })
      vi.restoreAllMocks()
      expect(log.mock.calls.flat()).toContainEqual(expect.objectContaining({ event: 'admin_access_copy_failed' }))
      // The next read repairs the copies, and only then is the warning gone.
      expect(await open().list()).toMatchObject({ state: 'configured', copyWarning: false })
    })

    it('reports files damaged before confirming as damage, not as a late answer', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const begun = await access.beginRecovery({ ...one, passphrase: SECOND })
      for (const name of FILES.slice(0, 2)) await writeFile(file(name), '{')
      expect(await access.confirm({ ticket: begun.ticket, recoveryCode: begun.recoveryCode })).toEqual({ code: 'damaged' })
    })

    it('stops promptly and frees the check when revoked, instead of finishing every comparison', async () => {
      const ids = []
      for (const [name, passphrase] of [['Admin One', FIRST], ['Admin Two', SECOND], ['Admin Three', THIRD]]) ids.push(await enrol(open(), name!, passphrase!))
      const held = gate()
      shared = async () => { await held.hold(); return false }
      const access = open()
      const recovering = access.beginRecovery({ ...ids[0]!, passphrase: 'synthetic passphrase four' })
      await held.waiting
      access.revokeAll()
      held.open()
      const before = performance.now()
      expect(await recovering).toEqual({ code: 'cancelled' })
      // One hash takes tens of milliseconds; none may start after the revoke.
      expect(performance.now() - before).toBeLessThan(25)
      shared = async () => false
      expect(await access.verify({ adminId: ids[0]!.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
    })

    it('answers cancelled, not shared, when revoked during the shared check', async () => {
      const held = gate()
      shared = async () => { await held.hold(); return true }
      const access = open()
      const beginning = access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      await held.waiting
      access.revokeAll()
      held.open()
      expect(await beginning).toEqual({ code: 'cancelled' })
    })

    it('treats a hash stored as a list as damage', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const { createHash } = require('node:crypto') as typeof import('node:crypto')
      for (const name of FILES.slice(0, 2)) {
        const { record, version } = JSON.parse(await readFile(file(name), 'utf8'))
        record.admins[0].passphrase.hash = [record.admins[0].passphrase.hash]
        await writeFile(file(name), JSON.stringify({ version, record, seal: createHash('sha256').update(JSON.stringify(record)).digest('hex') }))
      }
      expect(await open().verify({ adminId: one.adminId, passphrase: FIRST })).toEqual({ code: 'damaged' })
    })

    it('keeps one waiting change: a newer one, or any save, ends the earlier', async () => {
      const access = open()
      const early = await access.beginEnrolment({ adminName: 'Admin One', passphrase: FIRST })
      const late = await access.beginEnrolment({ adminName: 'admin one', passphrase: SECOND })
      expect(await access.confirm({ ticket: early.ticket, recoveryCode: early.recoveryCode })).toEqual({ code: 'expired' })
      expect(await access.confirm({ ticket: late.ticket, recoveryCode: late.recoveryCode })).toMatchObject({ code: 'done' })
    })

    it('slows repeated wrong recovery codes without slowing the passphrase', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      const access = open()
      const wrong = { adminId: one.adminId, recoveryCode: 'A'.repeat(40), passphrase: SECOND }
      for (let attempt = 0; attempt < 3; attempt += 1) expect((await access.beginRecovery(wrong)).code).toBe('wrong')
      expect(await access.beginRecovery({ ...one, passphrase: SECOND })).toMatchObject({ code: 'wait' })
      expect(await access.verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
    })

    it('limits how many admins can be enrolled, which limits how long one check can take', async () => {
      await enrol(open(), 'Admin One', FIRST)
      const { createHash } = require('node:crypto') as typeof import('node:crypto')
      for (const name of FILES.slice(0, 2)) {
        const { record, version } = JSON.parse(await readFile(file(name), 'utf8'))
        record.admins = Array.from({ length: 20 }, (_, index) => ({ ...record.admins[0], adminId: `id-${index}`, adminName: `Admin ${index}` }))
        await writeFile(file(name), JSON.stringify({ version, record, seal: createHash('sha256').update(JSON.stringify(record)).digest('hex') }))
      }
      expect(await open().beginEnrolment({ adminName: 'One more', passphrase: SECOND })).toEqual({ code: 'full' })
    })
  })

  describe('damage and loss', () => {
    it.each([
      ['both copies damaged', async () => { for (const name of FILES.slice(0, 2)) await writeFile(file(name), '{') }],
      ['both copies lost', async () => { for (const name of FILES.slice(0, 2)) await rm(file(name)) }],
      ['an older copy put back', async () => {
        const old = await readFile(file(FILES[0]), 'utf8')
        await enrol(open(), 'Admin Two', SECOND)
        for (const name of FILES.slice(0, 2)) await writeFile(file(name), old)
      }],
    ])('is damaged, not empty, with %s', async (_label, harm) => {
      const one = await enrol(open(), 'Admin One', FIRST)
      await harm()
      const access = open()
      expect(await access.list()).toMatchObject({ state: 'damaged', admins: [] })
      expect(await access.verify({ adminId: one.adminId, passphrase: FIRST })).toEqual({ code: 'damaged' })
      expect(await access.beginRecovery({ ...one, passphrase: SECOND })).toEqual({ code: 'damaged' })
      expect(await access.beginEnrolment({ adminName: 'Someone Else', passphrase: THIRD })).toEqual({ code: 'damaged' })
    })

    it('repairs one damaged copy and keeps what it replaced', async () => {
      const one = await enrol(open(), 'Admin One', FIRST)
      await writeFile(file(FILES[0]), '{')
      expect(await open().verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
      expect((await readdir(directory)).filter((name) => name.includes('.damaged-'))).toHaveLength(1)
    })

    it('keeps admin proof and settings protection in separate files', async () => {
      await protectSettings()
      const one = await enrol(open(), 'Admin One', FIRST)
      for (const name of await readdir(directory)) if (name.startsWith('settings-access.')) await rm(file(name))
      expect(await open().verify({ adminId: one.adminId, passphrase: FIRST })).toMatchObject({ code: 'done' })
    })
  })
})
