import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
type Reply = {
  code: string; state: string; ticket?: string; recoveryCode?: string; retryAfterMs?: number
  expiresInMs?: number; copyWarning?: boolean
}
type Sender = EventEmitter & { id: number; isDestroyed(): boolean }
type Access = {
  status(sender: Sender): Promise<Reply>
  request(sender: Sender, input: Record<string, unknown>): Promise<Reply>
  assertAllowed(sender: Sender): Promise<string>
  revokeAll(): void
}
const { createSettingsAccess } = require('../../electron/settings-access.cjs') as {
  createSettingsAccess(options: Record<string, unknown>): Access
}

const FIRST = 'synthetic passphrase one'
const SECOND = 'synthetic passphrase two'
const FILES = ['settings-access.json', 'settings-access.backup.json', 'settings-access.enrolled.json'] as const

describe('local settings protection [DON-219, DON-221]', () => {
  let directory: string
  let clock: number
  let log: ReturnType<typeof vi.fn>
  let nextSender = 1
  const file = (name: string) => path.join(directory, name)
  const open = () => createSettingsAccess({ userDataPath: directory, monotonic: () => clock, log })
  const sender = (): Sender => Object.assign(new EventEmitter(), { id: nextSender++, isDestroyed: () => false })

  /** Runs the whole first setup and returns the code the team lead wrote down. */
  async function setUp(access: Access, window: Sender, passphrase = FIRST) {
    const begun = await access.request(window, { action: 'beginSetup', passphrase })
    expect(begun.code).toBe('confirm')
    expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'done', state: 'unlocked' })
    return begun.recoveryCode!
  }
  const unlock = (access: Access, window: Sender, passphrase: string) =>
    access.request(window, { action: 'unlock', passphrase })

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-settings-access-'))
    clock = 0
    log = vi.fn()
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('says plainly that protection is not set up, and then blocks nothing', async () => {
    const access = open()
    expect(await access.status(sender())).toMatchObject({ state: 'unconfigured' })
    expect(await access.assertAllowed(sender())).toBe('unconfigured')
    expect(await readdir(directory)).toEqual([])
  })

  it('changes nothing until the recovery code is typed back', async () => {
    const access = open()
    const window = sender()
    const begun = await access.request(window, { action: 'beginSetup', passphrase: FIRST })
    expect(begun.recoveryCode).toMatch(/^(?:[0-9A-Z]{5}-){7}[0-9A-Z]{5}$/u)
    expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: 'A'.repeat(40) }))
      .toMatchObject({ code: 'mismatch', state: 'unconfigured' })
    expect(await access.request(sender(), { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'expired' })
    expect(await readdir(directory)).toEqual([])
    await access.request(window, { action: 'lock' })
    expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'expired', state: 'unconfigured' })
  })

  it('stores no passphrase or recovery code, and keeps its files private', async () => {
    const access = open()
    const code = await setUp(access, sender())
    expect((await readdir(directory)).sort()).toEqual([...FILES].sort())
    for (const name of FILES) {
      const contents = await readFile(file(name), 'utf8')
      for (const secret of [FIRST, code, code.replaceAll('-', '')]) expect(contents).not.toContain(secret)
      if (process.platform !== 'win32') expect((await stat(file(name))).mode & 0o777).toBe(0o600)
    }
    expect(JSON.stringify(log.mock.calls)).not.toMatch(new RegExp(`${FIRST}|${code}`, 'u'))
  })

  it.each(['', 'short', 'x'.repeat(1025), 42, '            '])('refuses the unusable passphrase %j', async (passphrase) => {
    expect(await open().request(sender(), { action: 'beginSetup', passphrase })).toMatchObject({ code: 'weak', state: 'unconfigured' })
  })

  it('accepts the longest allowed accented passphrase after restart, typed either way', async () => {
    const passphrase = 'é'.repeat(512)
    await setUp(open(), sender(), passphrase)
    expect(await unlock(open(), sender(), passphrase.normalize('NFD'))).toMatchObject({ code: 'done' })
  })

  it('is locked after restart and opens only for the window that entered the passphrase', async () => {
    await setUp(open(), sender())
    const access = open()
    const [one, two] = [sender(), sender()]
    expect(await access.status(one)).toMatchObject({ state: 'locked' })
    await expect(access.assertAllowed(one)).rejects.toThrow(/settings are locked/iu)
    expect(await unlock(access, one, SECOND)).toMatchObject({ code: 'wrong', state: 'locked' })
    expect(await unlock(access, one, FIRST)).toMatchObject({ code: 'done', state: 'unlocked' })
    expect(await access.assertAllowed(one)).toBe('unlocked')
    await expect(access.assertAllowed(two)).rejects.toThrow(/settings are locked/iu)
  })

  it('cannot be set up a second time over existing protection', async () => {
    const access = open()
    await setUp(access, sender())
    expect(await access.request(sender(), { action: 'beginSetup', passphrase: SECOND })).toMatchObject({ code: 'exists' })
    expect(await unlock(open(), sender(), FIRST)).toMatchObject({ code: 'done' })
  })

  it('lets only one of two windows finish first setup', async () => {
    const access = open()
    const [one, two] = [sender(), sender()]
    const first = await access.request(one, { action: 'beginSetup', passphrase: FIRST })
    const second = await access.request(two, { action: 'beginSetup', passphrase: SECOND })
    const replies = await Promise.all([
      access.request(one, { action: 'confirm', ticket: first.ticket, recoveryCode: first.recoveryCode }),
      access.request(two, { action: 'confirm', ticket: second.ticket, recoveryCode: second.recoveryCode }),
    ])
    expect(replies.filter(reply => reply.code === 'done')).toHaveLength(1)
  })

  it.each([
    ['closing Settings', async (access: Access, window: Sender) => { await access.request(window, { action: 'lock' }) }],
    ['a page reload', async (_access: Access, window: Sender) => {
      window.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    }],
    ['a renderer crash', async (_access: Access, window: Sender) => { window.emit('render-process-gone', {}) }],
    ['the computer sleeping or locking', async (access: Access) => { access.revokeAll() }],
    ['ten idle minutes', async () => { clock += 10 * 60_000 }],
  ])('locks again after %s', async (_label, end) => {
    const access = open()
    const window = sender()
    await setUp(access, window)
    await end(access, window)
    expect(await access.status(window)).toMatchObject({ state: 'locked' })
    await expect(access.assertAllowed(window)).rejects.toThrow(/settings are locked/iu)
  })

  it('stays open while in use, but cannot be revived once it has expired', async () => {
    const access = open()
    const window = sender()
    await setUp(access, window)
    clock += 9 * 60_000
    expect(await access.request(window, { action: 'touch' })).toMatchObject({ state: 'unlocked', expiresInMs: 600_000 })
    clock += 9 * 60_000
    expect(await access.status(window)).toMatchObject({ state: 'unlocked', expiresInMs: 60_000 })
    clock += 60_000
    expect(await access.request(window, { action: 'touch' })).toMatchObject({ state: 'locked' })
  })

  it('does not open for a window that closed Settings while the passphrase was being checked', async () => {
    const access = open()
    const window = sender()
    await setUp(access, window)
    await access.request(window, { action: 'lock' })
    const checking = unlock(access, window, FIRST)
    await access.request(window, { action: 'lock' })
    expect(await checking).toMatchObject({ code: 'cancelled', state: 'locked' })
  })

  it('checks one passphrase at a time and slows repeated mistakes without ever locking out', async () => {
    await setUp(open(), sender())
    const access = open()
    const window = sender()
    const pair = await Promise.all([unlock(access, window, SECOND), unlock(access, window, SECOND)])
    expect(pair.map(reply => reply.code).sort()).toEqual(['busy', 'wrong'])
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const reply = await unlock(access, window, SECOND)
      if (reply.code === 'wait') {
        expect(reply.retryAfterMs).toBeGreaterThan(0)
        expect(reply.retryAfterMs).toBeLessThanOrEqual(30_000)
        clock += reply.retryAfterMs!
      }
    }
    clock += 30_000
    expect(await unlock(access, window, FIRST)).toMatchObject({ code: 'done', state: 'unlocked' })
  })

  describe('one-use recovery', () => {
    it('sets a new passphrase and code, and spends the old ones', async () => {
      const oldCode = await setUp(open(), sender())
      const access = open()
      const window = sender()
      const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: oldCode.toLowerCase().replaceAll('-', ' '), passphrase: SECOND })
      expect(begun).toMatchObject({ code: 'confirm', state: 'locked' })
      expect(begun.recoveryCode).not.toBe(oldCode)
      expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
        .toMatchObject({ code: 'done', state: 'unlocked' })

      const restarted = open()
      expect(await unlock(restarted, sender(), FIRST)).toMatchObject({ code: 'wrong' })
      expect(await restarted.request(sender(), { action: 'beginRecovery', recoveryCode: oldCode, passphrase: FIRST })).toMatchObject({ code: 'wrong' })
      expect(await unlock(restarted, sender(), SECOND)).toMatchObject({ code: 'done' })
      expect(await restarted.request(sender(), { action: 'beginRecovery', recoveryCode: begun.recoveryCode, passphrase: FIRST })).toMatchObject({ code: 'confirm' })
    })

    it('leaves the old passphrase and code working when interrupted before the new code is confirmed', async () => {
      const code = await setUp(open(), sender())
      await open().request(sender(), { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
      const restarted = open()
      expect(await unlock(restarted, sender(), FIRST)).toMatchObject({ code: 'done' })
      expect(await restarted.request(sender(), { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })).toMatchObject({ code: 'confirm' })
    })

    it('uses one code once even when two windows recover together', async () => {
      const code = await setUp(open(), sender())
      const access = open()
      const [one, two] = [sender(), sender()]
      const first = await access.request(one, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
      const second = await access.request(two, { action: 'beginRecovery', recoveryCode: code, passphrase: 'synthetic passphrase three' })
      expect(await access.request(one, { action: 'confirm', ticket: first.ticket, recoveryCode: first.recoveryCode })).toMatchObject({ code: 'done' })
      expect(await access.request(two, { action: 'confirm', ticket: second.ticket, recoveryCode: second.recoveryCode })).toMatchObject({ code: 'expired' })
      expect(await unlock(open(), sender(), SECOND)).toMatchObject({ code: 'done' })
    })

    it.each([0, 1, 2])('leaves exactly one working passphrase if storage stops at write %i', async (failAt) => {
      const code = await setUp(open(), sender())
      const access = open()
      const window = sender()
      const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
      const fs = require('node:fs/promises') as typeof import('node:fs/promises')
      const rename = fs.rename.bind(fs)
      let writes = 0
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (writes++ >= failAt) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return rename(from, to)
      })
      const reply = await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      vi.restoreAllMocks()
      expect(reply).toMatchObject(failAt === 0 ? { code: 'storage', state: 'locked' } : { code: 'done', copyWarning: true })

      const restarted = open()
      const [working, spent] = failAt === 0 ? [FIRST, SECOND] : [SECOND, FIRST]
      expect(await unlock(restarted, sender(), spent)).toMatchObject({ code: 'wrong' })
      expect(await unlock(restarted, sender(), working)).toMatchObject({ code: 'done', copyWarning: false })
      const copies = await Promise.all(FILES.slice(0, 2).map(name => readFile(file(name), 'utf8')))
      expect(copies[0]).toBe(copies[1])
    })
  })

  it.each([
    ['the spare copy', [FILES[1]]],
    ['the marker', [FILES[2]]],
    ['the spare copy and the marker', [FILES[1], FILES[2]]],
  ] as const)('never revives a spent passphrase or code when %s could not be saved and the main copy is then lost', async (_label, blocked) => {
    const code = await setUp(open(), sender())
    const access = open()
    const window = sender()
    const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
    const fs = require('node:fs/promises') as typeof import('node:fs/promises')
    const rename = fs.rename.bind(fs)
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (blocked.some(name => String(to) === file(name))) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      return rename(from, to)
    })
    expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'done', copyWarning: true })
    vi.restoreAllMocks()
    await rm(file(FILES[0]))

    const restarted = open()
    expect((await unlock(restarted, sender(), FIRST)).code).not.toBe('done')
    expect((await restarted.request(sender(), { action: 'beginRecovery', recoveryCode: code, passphrase: FIRST })).code).not.toBe('confirm')
    expect((await restarted.request(sender(), { action: 'beginSetup', passphrase: FIRST })).code).not.toBe('confirm')
  })

  it('keeps the old passphrase working when the spare copy cannot be retired first', async () => {
    const code = await setUp(open(), sender())
    const access = open()
    const window = sender()
    const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
    const fs = require('node:fs/promises') as typeof import('node:fs/promises')
    const remove = fs.rm.bind(fs)
    vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === file(FILES[1])) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return remove(target, options)
    })
    expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
      .toMatchObject({ code: 'storage', state: 'locked' })
    vi.restoreAllMocks()
    expect(await unlock(open(), sender(), FIRST)).toMatchObject({ code: 'done' })
  })

  describe('damage and loss', () => {
    it('keeps a marker damaged during recovery instead of writing over it', async () => {
      const code = await setUp(open(), sender())
      const access = open()
      const window = sender()
      const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
      await writeFile(file(FILES[2]), '{"version":')
      expect(await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode }))
        .toMatchObject({ code: 'done', copyWarning: false })
      const kept = (await readdir(directory)).filter(entry => entry.startsWith(`${FILES[2]}.damaged-`))
      expect(kept).toHaveLength(1)
      expect(await readFile(file(kept[0]!), 'utf8')).toBe('{"version":')
      expect(await unlock(open(), sender(), SECOND)).toMatchObject({ code: 'done', copyWarning: false })
      expect((await unlock(open(), sender(), FIRST)).code).not.toBe('done')
    })

    it.each([FILES[0], FILES[1]])('repairs %s from the good copy and keeps the damaged one', async (name) => {
      await setUp(open(), sender())
      await writeFile(file(name), '{"version":')
      const access = open()
      expect(await unlock(access, sender(), FIRST)).toMatchObject({ code: 'done', copyWarning: false })
      const kept = (await readdir(directory)).filter(entry => entry.startsWith(`${name}.damaged-`))
      expect(kept).toHaveLength(1)
      expect(await readFile(file(kept[0]!), 'utf8')).toBe('{"version":')
    })

    it.each([
      ['both copies missing', async () => { await rm(file(FILES[0])); await rm(file(FILES[1])) }],
      ['both copies damaged', async () => { await writeFile(file(FILES[0]), ''); await writeFile(file(FILES[1]), '[]') }],
      ['one missing and one unreadable', async () => {
        await rm(file(FILES[0])); await rm(file(FILES[1])); await mkdir(file(FILES[1]))
      }],
      ['a changed field', async () => {
        for (const name of FILES.slice(0, 2)) {
          const value = JSON.parse(await readFile(file(name), 'utf8'))
          value.record.generation += 1
          await writeFile(file(name), JSON.stringify(value))
        }
      }],
    ])('stays locked with %s: no new setup and no bypass', async (_label, damage) => {
      const code = await setUp(open(), sender())
      await damage()
      const access = open()
      const window = sender()
      expect(await access.status(window)).toMatchObject({ state: 'damaged' })
      await expect(access.assertAllowed(window)).rejects.toThrow(/protection files/iu)
      expect(await access.request(window, { action: 'beginSetup', passphrase: SECOND })).toMatchObject({ code: 'damaged' })
      expect(await unlock(access, window, FIRST)).toMatchObject({ code: 'damaged' })
      expect(await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })).toMatchObject({ code: 'damaged' })
    })

    it('can be set up again only after support moves every protection file away, as documented', async () => {
      const code = await setUp(open(), sender())
      const { rename } = require('node:fs/promises') as typeof import('node:fs/promises')
      await mkdir(file('settings-access-retired-2027-01-01'))
      const retired = (name: string) => path.join(directory, 'settings-access-retired-2027-01-01', name)
      await rename(file(FILES[0]), retired(FILES[0]))
      await rename(file(FILES[1]), retired(FILES[1]))
      expect(await open().status(sender())).toMatchObject({ state: 'damaged' })
      await rename(file(FILES[2]), retired(FILES[2]))
      expect(await open().status(sender())).toMatchObject({ state: 'unconfigured' })
      await setUp(open(), sender(), SECOND)
      expect(await unlock(open(), sender(), FIRST)).toMatchObject({ code: 'wrong' })
      expect(await open().request(sender(), { action: 'beginRecovery', recoveryCode: code, passphrase: FIRST })).toMatchObject({ code: 'wrong' })
    })

    it('ends access already granted when the protection files are lost', async () => {
      const access = open()
      const window = sender()
      await setUp(access, window)
      await rm(file(FILES[0])); await rm(file(FILES[1]))
      await expect(access.assertAllowed(window)).rejects.toThrow(/protection files/iu)
    })

    it('never brings back a spent code from an older copy', async () => {
      const code = await setUp(open(), sender())
      const older = await readFile(file(FILES[1]), 'utf8')
      const access = open()
      const window = sender()
      const begun = await access.request(window, { action: 'beginRecovery', recoveryCode: code, passphrase: SECOND })
      await access.request(window, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      await writeFile(file(FILES[1]), older)
      await writeFile(file(FILES[0]), 'damaged')
      expect(await open().status(sender())).toMatchObject({ state: 'damaged' })
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not treat unreadable files as never set up', async () => {
      await setUp(open(), sender())
      for (const name of FILES) await chmod(file(name), 0)
      expect(await open().status(sender())).toMatchObject({ state: 'damaged' })
    })
  })
})
