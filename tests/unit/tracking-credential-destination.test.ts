import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSettingsDraft, DEFAULT_APP_SETTINGS, type AppSettings, type AppSettingsDraft, type RuntimeBootstrapSettings,
} from '../../src/features/settings/settings-types'
import { loadRuntimeBootstrapSettings, saveAppSettings, testTrackingConnection } from '../../src/infrastructure/settings-store/tauri-settings-store'

const require = createRequire(import.meta.url)
type Store = {
  loadAppSettings(): Promise<AppSettings>
  saveAppSettings(input: AppSettingsDraft, options?: { getActiveMission(): Promise<null> }): Promise<AppSettings>
  saveOrdinarySettings(input: Pick<AppSettingsDraft, 'weather'>): Promise<AppSettings>
  loadRuntimeBootstrapSettings(force: boolean): Promise<RuntimeBootstrapSettings>
  testTrackingConnection(input: AppSettingsDraft): Promise<{ ok: boolean; message: string }>
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  createElectronSettingsStore(options: Record<string, unknown>): Store
}

const SAVED = 'https://team.invalid/traccar'
const OTHER = 'https://other.invalid/traccar'
const NEEDS_LOGIN = /server address.*changed.*password or token/iu

/** Changes only the tracking connection, as a typed Settings edit does. */
function edit(settings: AppSettings, dataSource: Partial<AppSettingsDraft['dataSource']>): AppSettingsDraft {
  const draft = createSettingsDraft(settings)
  return { ...draft, dataSource: { ...draft.dataSource, ...dataSource } }
}

const LOGIN = { providerType: 'traccar_http', baseUrl: SAVED, email: 'training', secretInput: 'synthetic-saved' } as const

describe('a saved tracking login goes only to the server it was saved for [DON-219]', () => {
  let directory: string
  let fetchFn: ReturnType<typeof vi.fn>
  let store: Store
  const settingsText = () => readFile(path.join(directory, 'settings.json'), 'utf8')

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-credential-destination-'))
    fetchFn = vi.fn(async () => new Response('[]', { status: 200 }))
    const real = createElectronSettingsStore({ userDataPath: directory, platform: 'linux', fetchFn })
    // Main supplies the mission check with each Save.
    store = { ...real, saveAppSettings: input => real.saveAppSettings(input, { getActiveMission: async () => null }) }
    await store.saveAppSettings(edit(DEFAULT_APP_SETTINGS, LOGIN))
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    await rm(directory, { recursive: true, force: true })
  })

  it.each([
    OTHER, 'http://team.invalid/traccar', 'https://team.invalid:8443/traccar', 'https://team.invalid/another',
  ])('never tests the saved login against an unsaved address: %s', async (baseUrl) => {
    await expect(store.testTrackingConnection(edit(await store.loadAppSettings(), { baseUrl }))).rejects.toThrow(NEEDS_LOGIN)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('still tests the saved server, and a new address with a newly typed login', async () => {
    const saved = await store.loadAppSettings()
    await expect(store.testTrackingConnection(edit(saved, { baseUrl: SAVED + '/' }))).resolves.toMatchObject({ ok: true })
    fetchFn.mockClear()
    await store.testTrackingConnection(edit(saved, { baseUrl: OTHER, secretInput: 'synthetic-new' }))
    expect(JSON.stringify(fetchFn.mock.calls)).toContain('synthetic-new')
    expect(JSON.stringify(fetchFn.mock.calls)).not.toContain('synthetic-saved')
  })

  it('never pairs the saved login with a changed address on Save', async () => {
    const before = await settingsText()
    await expect(store.saveAppSettings(edit(await store.loadAppSettings(), { baseUrl: OTHER }))).rejects.toThrow(NEEDS_LOGIN)
    expect(await settingsText()).toBe(before)
    expect((await store.loadRuntimeBootstrapSettings(true)).trackingConfig).toMatchObject({ baseUrl: SAVED })
  })

  it.each([
    ['tracking turned off', { providerType: 'none' }],
    ['the other sign-in type', { providerType: 'none', authMode: 'bearer' }],
  ] as const)('does not let %s carry the login to a new address in two saves', async (_label, change) => {
    await expect(store.saveAppSettings(edit(await store.loadAppSettings(), { ...change, baseUrl: OTHER })))
      .rejects.toThrow(NEEDS_LOGIN)
  })

  it('does not carry the login across a blank address', async () => {
    await store.saveAppSettings(edit(await store.loadAppSettings(), { providerType: 'none', baseUrl: '' }))
    await expect(store.saveAppSettings(edit(await store.loadAppSettings(), { providerType: 'traccar_http', baseUrl: OTHER })))
      .rejects.toThrow(NEEDS_LOGIN)
  })

  it('accepts a changed address with a new login or after clearing the old one', async () => {
    await store.saveAppSettings(edit(await store.loadAppSettings(), { baseUrl: OTHER, secretInput: 'synthetic-new' }))
    expect((await store.loadRuntimeBootstrapSettings(true)).trackingConfig)
      .toEqual({ baseUrl: OTHER, email: 'training', password: 'synthetic-new' })
    await store.saveAppSettings(edit(await store.loadAppSettings(), { baseUrl: SAVED, clearSecret: true }))
    expect((await store.loadRuntimeBootstrapSettings(true)).trackingConfig).toBeNull()
  })

  it('does not hand an old login to whatever address is typed after settings were damaged', async () => {
    // A login migrated from beta.5 has no generation, so it still matches blank settings.
    await writeFile(path.join(directory, 'credentials.json'), JSON.stringify({
      version: 2, traccar: { basic: { secret: 'synthetic-saved' } },
    }))
    await writeFile(path.join(directory, 'settings.json'), '{')
    const damaged = await store.loadAppSettings()
    await expect(store.saveAppSettings(edit(damaged, { ...LOGIN, baseUrl: OTHER, secretInput: '' }))).rejects.toThrow(NEEDS_LOGIN)
    await expect(store.testTrackingConnection(edit(damaged, { ...LOGIN, baseUrl: OTHER, secretInput: '' })))
      .rejects.toThrow(NEEDS_LOGIN)
  })

  it('never sends a login saved during a connection test to the earlier server', async () => {
    const draft = createSettingsDraft(await store.loadAppSettings())
    const files = require('node:fs/promises') as typeof import('node:fs/promises')
    const read = files.readFile.bind(files)
    const reads: Record<string, number> = {}
    let saved = false
    const spy = vi.spyOn(files, 'readFile').mockImplementation((async (...input: Parameters<typeof read>) => {
      const name = path.basename(String(input[0]))
      reads[name] = (reads[name] ?? 0) + 1
      // The other server and its login are saved between the test's own reads.
      if (!saved && reads[name] === 2) {
        saved = true
        await store.saveAppSettings(edit(DEFAULT_APP_SETTINGS, { ...LOGIN, baseUrl: OTHER, secretInput: 'synthetic-new' }))
      }
      return read(...input)
    }) as typeof read)
    const result = await store.testTrackingConnection(draft).catch((error: Error) => ({ ok: false, message: error.message }))
    spy.mockRestore()
    expect(saved).toBe(true)
    expect(JSON.stringify(fetchFn.mock.calls)).not.toContain('synthetic-new')
    expect(result.ok).toBe(false)
  })

  it('cannot block later saves when settings are damaged just after a weather save', async () => {
    const files = require('node:fs/promises') as typeof import('node:fs/promises')
    const rename = files.rename.bind(files)
    let damaged = false
    const spy = vi.spyOn(files, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (!damaged && path.basename(String(to)) === 'settings.json') {
        damaged = true
        await writeFile(String(to), '{')
      }
    })
    const settle = <T,>(work: Promise<T>) => Promise.race([
      work.then(() => 'settled', () => 'settled'), new Promise(resolve => setTimeout(() => resolve('blocked'), 1_500)),
    ])
    const ordinary = store.saveOrdinarySettings({ weather: { links: [] } })
    expect(await settle(ordinary)).toBe('settled')
    spy.mockRestore()
    expect(await settle(store.saveOrdinarySettings({ weather: { links: [] } }))).toBe('settled')
  })

  it.each([
    ['saving a token', { secretInput: 'synthetic-token' }],
    ['clearing the login', { clearSecret: true }],
  ] as const)('forgets every browser login after %s for another server', async (_label, change) => {
    const browserFetch = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', browserFetch)
    await saveAppSettings(edit(DEFAULT_APP_SETTINGS, LOGIN))
    const moved = await saveAppSettings(edit(DEFAULT_APP_SETTINGS, { ...LOGIN, secretInput: '', baseUrl: OTHER, authMode: 'bearer', ...change }))
    await expect(testTrackingConnection(edit(moved, { authMode: 'basic' }))).resolves.toMatchObject({ ok: false })
    const back = await saveAppSettings(edit(moved, { authMode: 'basic' }))
    expect(back.dataSource.secretPresent).toBe(false)
    expect(JSON.stringify(browserFetch.mock.calls)).not.toContain('synthetic-saved')
  })

  it('keeps the earlier browser login with its own server when a new one cannot be stored', async () => {
    await saveAppSettings(edit(DEFAULT_APP_SETTINGS, LOGIN))
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
    await expect(saveAppSettings(edit(DEFAULT_APP_SETTINGS, { ...LOGIN, baseUrl: OTHER, secretInput: 'synthetic-new' }))).rejects.toThrow('Quota')
    await expect(saveAppSettings(edit(DEFAULT_APP_SETTINGS, { ...LOGIN, secretInput: '', clearSecret: true }))).rejects.toThrow('Quota')
    setItem.mockRestore()
    expect((await loadRuntimeBootstrapSettings(true)).trackingConfig).toEqual({ baseUrl: SAVED, email: 'training', password: 'synthetic-saved' })
  })

  it('does not send a browser login to a server saved by another tab', async () => {
    const browserFetch = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', browserFetch)
    const saved = await saveAppSettings(edit(DEFAULT_APP_SETTINGS, LOGIN))
    const key = 'sartracker:browser-settings'
    const stored = JSON.parse(window.localStorage.getItem(key)!)
    window.localStorage.setItem(key, JSON.stringify({ ...stored, dataSource: { ...stored.dataSource, baseUrl: OTHER } }))
    expect((await loadRuntimeBootstrapSettings(true)).trackingConfig).toBeNull()
    await expect(testTrackingConnection(edit(saved, { baseUrl: OTHER }))).resolves.toMatchObject({ ok: false })
    expect(browserFetch).not.toHaveBeenCalled()
  })

  it('never pairs a new desktop login with the earlier server when settings cannot be written', async () => {
    const files = require('node:fs/promises') as typeof import('node:fs/promises')
    const rename = files.rename.bind(files)
    const spy = vi.spyOn(files, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'settings.json') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      return rename(from, to)
    })
    await expect(store.saveAppSettings(edit(DEFAULT_APP_SETTINGS, { ...LOGIN, baseUrl: OTHER, secretInput: 'synthetic-new' }))).rejects.toThrow()
    spy.mockRestore()
    expect(await store.loadRuntimeBootstrapSettings(true)).toMatchObject({ trackingConfig: null, trackingDisabledCode: 'tracking_credentials_unreadable' })
    await store.testTrackingConnection(edit(await store.loadAppSettings(), {})).catch(() => undefined)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('applies the same rule in browser testing mode', async () => {
    const browserFetch = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', browserFetch)
    const saved = await saveAppSettings(edit(DEFAULT_APP_SETTINGS, LOGIN))
    await expect(testTrackingConnection(edit(saved, { baseUrl: OTHER }))).resolves.toMatchObject({
      ok: false, message: expect.stringMatching(NEEDS_LOGIN),
    })
    await expect(saveAppSettings(edit(saved, { baseUrl: OTHER }))).rejects.toThrow(NEEDS_LOGIN)
    expect(browserFetch).not.toHaveBeenCalled()
  })

  describe('unrelated changes while settings are damaged', () => {
    const weather = { links: [{ name: 'Forecast', url: 'https://weather.invalid' }] }

    it('keeps the re-enter warning after saving only a weather link, across restart', async () => {
      await writeFile(path.join(directory, 'settings.json'), '{"dataSource":')
      const damaged = await store.loadAppSettings()
      const saved = await store.saveAppSettings({ ...createSettingsDraft(damaged), weather })
      expect(saved.settingsRecoveryNotice).toContain('could not be read')
      const restarted = createElectronSettingsStore({ userDataPath: directory, platform: 'linux' })
      expect(await restarted.loadAppSettings()).toMatchObject({
        weather, settingsRecoveryNotice: expect.stringContaining('settings.json.corrupt-'),
      })
      expect((await restarted.loadRuntimeBootstrapSettings(true)).trackingDisabledCode).toBe('tracking_settings_unreadable')
      expect((await readdir(directory)).filter(name => name.includes('.corrupt-'))).toHaveLength(1)
    })

    it('still records the unknown earlier admin list when the settings are really repaired later', async () => {
      await writeFile(path.join(directory, 'settings.json'), '{')
      await store.saveAppSettings({ ...createSettingsDraft(await store.loadAppSettings()), weather })
      const pending = createSettingsDraft(await store.loadAppSettings())
      const repaired = await store.saveAppSettings({
        ...pending, missionDefaults: { ...pending.missionDefaults, adminRoster: ['Synthetic Admin'] },
      })
      expect(repaired.settingsRecoveryNotice).toBeUndefined()
      const persisted = JSON.parse(await settingsText())
      expect(persisted.weather).toEqual(weather)
      expect(persisted.settingsRecoveries).toHaveLength(1)
      expect(persisted.adminRosterHistory).toEqual([expect.objectContaining({
        previous: null, previousUnknownReason: 'settings_file_unreadable', next: ['Synthetic Admin'],
      })])
    })
  })
})

describe('redirects never carry a tracking login to another server [DON-219]', () => {
  const servers: Server[] = []
  const seen: { where: string; method: string; authorization: string | undefined; body: string }[] = []
  const { fetchFromSameServer } = (() => {
    try { return require('../../electron/traccar-fetch.cjs') } catch { return { fetchFromSameServer: undefined } }
  })() as { fetchFromSameServer: (fetchFn: typeof fetch, url: string, init: RequestInit) => Promise<Response> }

  /** One loopback server that records exactly what reached it. */
  async function listen(where: string, reply: (request: IncomingMessage, response: ServerResponse) => void) {
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        seen.push({ where, method: request.method!, authorization: request.headers.authorization, body })
        reply(request, response)
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
    seen.length = 0
  })

  it.each([301, 302, 303, 307, 308])('refuses a %i to another server without contacting it', async (status) => {
    const other = await listen('other', (_request, response) => response.end('[]'))
    const team = await listen('team', (_request, response) => response.writeHead(status, { location: other + '/api/session' }).end())
    await expect(fetchFromSameServer(fetch, team + '/api/session', {
      method: 'POST', body: 'email=training&password=synthetic-saved', headers: { Authorization: 'Basic synthetic' },
    })).rejects.toThrow(/redirected to a different address/iu)
    expect(seen.map(entry => entry.where)).toEqual(['team'])
  })

  it('follows a redirect on the same server as before', async () => {
    const team = await listen('team', (request, response) => request.url === '/api/devices'
      ? response.writeHead(307, { location: '/traccar/api/devices' }).end() : response.end('[1]'))
    const response = await fetchFromSameServer(fetch, team + '/api/devices', { headers: { Authorization: 'Basic synthetic' } })
    expect(await response.text()).toBe('[1]')
    expect(seen).toHaveLength(2)
    expect(seen[1]!.authorization).toBe('Basic synthetic')
  })

  it('stops a redirect loop', async () => {
    const team = await listen('team', (_request, response) => response.writeHead(302, { location: '/again' }).end())
    await expect(fetchFromSameServer(fetch, team, {})).rejects.toThrow(/too many/iu)
    expect(seen.length).toBeLessThanOrEqual(6)
  })
})
