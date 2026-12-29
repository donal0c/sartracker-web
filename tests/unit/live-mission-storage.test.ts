import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const fs = require('node:fs') as typeof import('node:fs')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const platform = process.platform
let root: string
let profile: string
let share: string
let database: string
const refusal = { code: 'ERR_SARTRACKER_LIVE_STORAGE' }

describe('live SQLite storage [DON-437]', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sartracker-live-storage-'))
    profile = path.join(root, 'local')
    share = path.join(root, 'host')
    database = path.join(profile, 'mission-store.sqlite')
    fs.mkdirSync(profile)
    fs.mkdirSync(share)
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const sharedRoot = fs.realpathSync.native(share)
    const local = fs.statfsSync(root)
    // Only the mount type is simulated. Resolve real links and open real SQLite on local disk.
    vi.spyOn(fs, 'statfsSync').mockImplementation((file) => {
      const actual = fs.realpathSync.native(file)
      const shared = actual === sharedRoot || actual.startsWith(sharedRoot + path.sep)
      return { ...local, type: shared ? 0x6a656a63 : 0x794c7630 }
    })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    vi.restoreAllMocks()
    fs.rmSync(root, { force: true, recursive: true })
  })

  /** Open through the application boundary and always release a successful store. */
  function openAndClose(userDataPath = profile) {
    createElectronMissionStore({ userDataPath }).close()
  }

  it('refuses a redirected profile before creating a database, then opens and reopens locally', () => {
    const redirect = path.join(root, 'profile-link')
    fs.symlinkSync(share, redirect, 'dir')
    expect(() => openAndClose(redirect)).toThrowError(expect.objectContaining(refusal))
    expect(fs.readdirSync(share)).toEqual([])
    fs.symlinkSync(share, path.join(profile, 'archives'), 'dir')
    openAndClose()
    openAndClose()
    expect(fs.statSync(database).size).toBeGreaterThan(0)
  })

  it.each(['', '-shm', '-wal', '-journal'])('preserves redirected mission-store.sqlite%s', (suffix) => {
    const target = path.join(share, 'preserved')
    fs.writeFileSync(target, 'synthetic')
    fs.symlinkSync(target, database + suffix)
    expect(() => openAndClose()).toThrowError(expect.objectContaining(refusal))
    expect(fs.readFileSync(target, 'utf8')).toBe('synthetic')
    expect(fs.readdirSync(profile)).toEqual([path.basename(database + suffix)])
  })

  it('does not open a dangling database link or create its missing target', () => {
    fs.symlinkSync(path.join(share, 'absent'), database)
    expect(() => openAndClose()).toThrowError(expect.objectContaining(refusal))
    expect(fs.readdirSync(share)).toEqual([])
  })

  it('checks sidecars beside a linked database, leaving the original database intact', () => {
    const target = path.join(root, 'local.sqlite')
    const sharedWal = path.join(share, 'wal')
    fs.writeFileSync(target, 'preserved')
    fs.writeFileSync(sharedWal, 'synthetic')
    fs.symlinkSync(target, database)
    fs.symlinkSync(sharedWal, target + '-wal')
    expect(() => openAndClose()).toThrowError(expect.objectContaining(refusal))
    expect(fs.readFileSync(target, 'utf8')).toBe('preserved')
    expect(fs.readFileSync(sharedWal, 'utf8')).toBe('synthetic')
  })

  it.each([0xef53, 0x65735546, 0x12345678])('does not block unrelated Linux filesystem type %i', (type) => {
    vi.mocked(fs.statfsSync).mockReturnValue({ ...fs.statfsSync(root), type })
    openAndClose()
    expect(fs.statSync(database).size).toBeGreaterThan(0)
  })

  it('does not apply Linux statfs magic on another operating system', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    openAndClose(share)
    expect(fs.statfsSync).not.toHaveBeenCalled()
  })

  it('reports an inspection failure without claiming a share or opening SQLite', () => {
    vi.mocked(fs.statfsSync).mockImplementation(() => { throw new Error('test path unavailable') })
    expect(() => openAndClose()).toThrowError(expect.objectContaining({
      ...refusal,
      operatorMessage: expect.stringContaining('could not check'),
    }))
    expect(fs.readdirSync(profile)).toEqual([])
  })
})
