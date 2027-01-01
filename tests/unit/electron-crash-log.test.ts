import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createCrashLog, isRendererFaultReason } = require('../../electron/crash-log.cjs') as {
  readonly createCrashLog: (options: {
    readonly userDataPath: string
    readonly maxEntries?: number
    readonly now?: () => string
    readonly fileSystem?: CrashLogTestFileSystem
  }) => CrashLog
  readonly isRendererFaultReason: (reason: unknown) => boolean
}

type CrashEntry = {
  readonly ts: string
  readonly kind: string
  readonly summary: string
  readonly detail?: string
}

type CrashLogTestFileSystem = {
  readonly access: (filePath: string) => Promise<void>
  readonly lstat: (filePath: string) => Promise<{ readonly isFile: () => boolean }>
  readonly readFile: (filePath: string, encoding: string) => Promise<string>
}

type CrashLog = {
  readonly record: (input: {
    readonly kind: string
    readonly summary: string
    readonly detail?: string
  }) => Promise<void>
  readonly recordDurably: (input: {
    readonly kind: string
    readonly summary: string
    readonly detail?: string
  }) => Promise<void>
  readonly readRecent: (limit?: number) => Promise<readonly CrashEntry[]>
  readonly markSessionStart: () => Promise<void>
  readonly markCleanExit: (options?: { rendererRecovered: boolean }) => Promise<void>
  readonly readPreviousSession: () => Promise<{ requiresRecovery: boolean; rendererRecovered: boolean }>
  readonly hadUncleanShutdown: () => Promise<boolean>
}

describe('electron crash log', () => {
  let userDataPath: string | null = null

  afterEach(async () => {
    vi.restoreAllMocks()
    if (userDataPath !== null) {
      await rm(userDataPath, { recursive: true, force: true })
      userDataPath = null
    }
  })

  it('records structured crash entries and reads them most-recent-last', async () => {
    const log = await createLog()
    await log.record({ kind: 'uncaughtException', summary: 'TypeError: boom' })
    await log.record({ kind: 'render-process-gone', summary: 'crashed (exit 139)' })

    const entries = await log.readRecent()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ kind: 'uncaughtException', summary: 'TypeError: boom' })
    expect(entries[1]).toMatchObject({ kind: 'render-process-gone' })
  })

  it('lets fatal callers observe a failed durable crash-log write', async () => {
    const log = await createLog()
    const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
    const open = vi.spyOn(fsPromises, 'open').mockRejectedValue(new Error('disk is full'))

    try {
      await expect(log.recordDurably({
        kind: 'uncaughtException',
        summary: 'disk failure',
      })).rejects.toThrow('disk is full')
    } finally {
      open.mockRestore()
    }

    await expect(log.record({
      kind: 'uncaughtException',
      summary: 'subsequent write',
    })).resolves.toBeUndefined()
    await expect(log.readRecent()).resolves.toMatchObject([
      { summary: 'subsequent write' },
    ])
  })

  it('syncs the profile directory when it first creates crashes/', async () => {
    const log = await createLog()
    const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
    const open = vi.spyOn(fsPromises, 'open')

    try {
      await log.recordDurably({ kind: 'uncaughtException', summary: 'first crash' })
      expect(open).toHaveBeenCalledWith(userDataPath, 'r')
      open.mockClear()
      await log.recordDurably({ kind: 'uncaughtException', summary: 'second crash' })
      expect(open).not.toHaveBeenCalledWith(userDataPath, 'r')
    } finally {
      open.mockRestore()
    }
  })

  it('caps stored crash entries to the most recent N', async () => {
    const log = await createLog({ maxEntries: 3 })
    for (let index = 0; index < 10; index += 1) {
      await log.record({ kind: 'uncaughtException', summary: `crash ${index}` })
    }

    const entries = await log.readRecent()
    expect(entries).toHaveLength(3)
    expect(entries.map((entry) => entry.summary)).toEqual(['crash 7', 'crash 8', 'crash 9'])
  })

  it('redacts secrets and home paths in crash detail', async () => {
    const log = await createLog()
    await log.record({
      kind: 'uncaughtException',
      summary: 'Error opening mission',
      detail: 'at /home/eoc/.config/sartracker-web/mission-store.sqlite token=abc123',
    })

    const entry = (await log.readRecent())[0]!
    expect(String(entry.detail)).not.toContain('eoc')
    expect(String(entry.detail)).toContain('[redacted]')
    expect(String(entry.detail)).not.toContain('abc123')
  })

  it('redacts authorization headers and URL-embedded credentials [DON-237]', async () => {
    const log = await createLog()
    await log.record({
      kind: 'unhandledRejection',
      summary: 'Fetch failed Authorization: Bearer bearer-secret',
      detail: 'GET https://operator:field-secret@kmrtsar.eu/api/devices Authorization: Basic abc123',
    })

    const [entry] = await log.readRecent()
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('bearer-secret')
    expect(serialized).not.toContain('field-secret')
    expect(serialized).not.toContain('abc123')
    expect(serialized).toContain('[redacted]')
  })

  it('redacts archive custody secrets from persisted crash history [DON-248]', async () => {
    const passphraseSentinel = 'Crash-Archive-Passphrase-Sentinel-9!'
    const recoveryCodeSentinel = 'CRASH-RECOVERY-SENTINEL-7Z'
    const log = await createLog()
    await log.record({
      kind: 'unhandledRejection',
      summary: `Archive failed pass_phrase=${passphraseSentinel}`,
      detail: `Recovery retry recovery-code: ${recoveryCodeSentinel}`,
    })

    const serialized = JSON.stringify(await log.readRecent())
    expect(serialized).not.toContain(passphraseSentinel)
    expect(serialized).not.toContain(recoveryCodeSentinel)
    expect(serialized).toContain('[redacted]')
  })

  it('detects an unclean shutdown until a clean exit is marked', async () => {
    const log = await createLog()
    // A fresh install with no recorded exit is treated as clean (no false alarm).
    await expect(log.hadUncleanShutdown()).resolves.toBe(false)

    await log.markCleanExit()
    await expect(log.hadUncleanShutdown()).resolves.toBe(false)

    // A crash recorded after the last clean exit marks the next start as unclean.
    await log.record({ kind: 'render-process-gone', summary: 'crashed' })
    await expect(log.hadUncleanShutdown()).resolves.toBe(true)

    // Marking a clean exit clears the flag again.
    await log.markCleanExit()
    await expect(log.hadUncleanShutdown()).resolves.toBe(false)
  })

  it('reports the recovered renderer once and never hides a later fault', async () => {
    const log = await createLog()
    await log.markSessionStart()
    await log.record({ kind: 'render-process-gone', summary: 'crashed' })
    await log.markCleanExit({ rendererRecovered: true })
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: false, rendererRecovered: true })
    await log.record({ kind: 'uncaughtException', summary: 'later fault' })
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: true, rendererRecovered: false })
    await log.markSessionStart()
    await log.markCleanExit()
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: false, rendererRecovered: false })
  })

  it('does not reopen the same crash after the clock moves back and a second normal quit', async () => {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-recovery-'))
    let time = '2027-01-01T15:00:00.000Z'
    const log = createCrashLog({ userDataPath, now: () => time })
    await log.markSessionStart()
    await log.record({ kind: 'render-process-gone', summary: 'crashed' })
    time = '2027-01-01T14:00:00.000Z'
    await log.markCleanExit({ rendererRecovered: true })
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: false, rendererRecovered: true })
    await log.markSessionStart()
    time = '2027-01-01T14:10:00.000Z'
    await log.markCleanExit()
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: false, rendererRecovered: false })
    // A genuinely new fault may even repeat the old timestamp and summary.
    time = '2027-01-01T15:00:00.000Z'
    await log.record({ kind: 'render-process-gone', summary: 'crashed' })
    await expect(log.readPreviousSession()).resolves.toEqual({ requiresRecovery: true, rendererRecovered: false })
  })

  it('still checks legacy crash records against timestamp-only clean exits', async () => {
    const log = await createLog()
    await log.record({ kind: 'uncaughtException', summary: 'legacy' })
    const marker = path.join(userDataPath!, 'crashes', 'last-clean-exit')
    await writeFile(marker, '2025-12-31T23:59:59.000Z')
    await expect(log.hadUncleanShutdown()).resolves.toBe(true)
    await writeFile(marker, '2026-01-02T00:00:00.000Z')
    await expect(log.hadUncleanShutdown()).resolves.toBe(false)
  })

  it('detects a hard process loss without relying on a crash callback', async () => {
    const log = await createLog()
    await log.markSessionStart()

    await expect(log.hadUncleanShutdown()).resolves.toBe(true)

    await log.markCleanExit()
    await expect(log.hadUncleanShutdown()).resolves.toBe(false)
  })

  it('fails closed when active-session marker access fails for a reason other than absence [DON-276]', async () => {
    const log = await createLog()
    const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
    const access = vi.spyOn(fsPromises, 'access').mockRejectedValue(
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    )

    try {
      await expect(log.hadUncleanShutdown()).rejects.toThrow('permission denied')
    } finally {
      access.mockRestore()
    }
  })

  it('rejects a non-regular crash log before a read can wait on a FIFO', async () => {
    const fileSystem: CrashLogTestFileSystem = {
      access: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
      lstat: vi.fn(async () => ({ isFile: () => false })),
      readFile: vi.fn(async () => ''),
    }
    const log = await createLog({ fileSystem })
    const crashLogPath = path.join(userDataPath!, 'crashes', 'crash-log.json')

    await expect(log.hadUncleanShutdown()).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_NON_REGULAR_FILE',
    })
    expect(fileSystem.lstat).toHaveBeenCalledWith(crashLogPath)
    expect(fileSystem.readFile).not.toHaveBeenCalled()
  })

  it('treats only genuine fault reasons as renderer crashes', () => {
    // Normal teardown reasons must NOT be recorded as crashes.
    expect(isRendererFaultReason('clean-exit')).toBe(false)
    expect(isRendererFaultReason(undefined)).toBe(false)
    expect(isRendererFaultReason(null)).toBe(false)
    // Genuine fault reasons must be recorded.
    expect(isRendererFaultReason('crashed')).toBe(true)
    expect(isRendererFaultReason('oom')).toBe(true)
    expect(isRendererFaultReason('abnormal-exit')).toBe(true)
    expect(isRendererFaultReason('launch-failed')).toBe(true)
    expect(isRendererFaultReason('integrity-failure')).toBe(true)
  })

  async function createLog(
    overrides: {
      readonly maxEntries?: number
      readonly fileSystem?: CrashLogTestFileSystem
    } = {},
  ): Promise<CrashLog> {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-crash-log-'))
    let counter = 0
    return createCrashLog({
      userDataPath,
      maxEntries: overrides.maxEntries,
      fileSystem: overrides.fileSystem,
      now: () => {
        counter += 1
        return new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString()
      },
    })
  }
})
