import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSettingsDraft, DEFAULT_APP_SETTINGS, type AppSettings, type AppSettingsDraft, type RuntimeBootstrapSettings,
} from '../../src/features/settings/settings-types'

const require = createRequire(import.meta.url)
type Store = {
  loadAppSettings(): Promise<AppSettings>
  saveAppSettings(input: AppSettingsDraft, options: { getActiveMission(): Promise<unknown> }): Promise<AppSettings>
  saveOrdinarySettings(input: Pick<AppSettingsDraft, 'weather'>): Promise<AppSettings>
  loadRuntimeBootstrapSettings(force: boolean): Promise<RuntimeBootstrapSettings>
  temporaryLogin: { use(password: unknown): Promise<{ code: string }>; isActive(): Promise<boolean>; drop(): void }
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  createElectronSettingsStore(options: Record<string, unknown>): Store
}
const TEAM = 'https://team.invalid'
const TEMPORARY = 'synthetic-temporary'

describe('temporary tracking password during a search [DON-221]', () => {
  let directory: string
  let store: Store
  let mission: { id: string } | null
  let accepted: string
  let fetchFn: ReturnType<typeof vi.fn>

  const open = () => createElectronSettingsStore({
    userDataPath: directory, platform: 'linux', fetchFn, getActiveMission: async () => mission,
  })
  const save = async (dataSource: Partial<AppSettingsDraft['dataSource']>, rest: Partial<AppSettingsDraft> = {}) => {
    const draft = createSettingsDraft(await store.loadAppSettings())
    return store.saveAppSettings({ ...draft, ...rest, dataSource: { ...draft.dataSource, ...dataSource } },
      { getActiveMission: async () => null })
  }
  const password = async () => (await store.loadRuntimeBootstrapSettings(true)).trackingConfig?.password ?? null

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sar-temporary-login-'))
    mission = { id: 'synthetic' }
    accepted = TEMPORARY
    fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      const sent = url.endsWith('/api/session') ? new URLSearchParams(String(init.body)).get('password')
        : Buffer.from(String((init.headers as Record<string, string>).Authorization).slice(6), 'base64').toString().split(':')[1]
      return new Response('[]', { status: sent === accepted ? 200 : 401 })
    })
    store = open()
    await save({ providerType: 'traccar_http', baseUrl: TEAM, email: 'training', secretInput: 'synthetic-saved' })
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('is used for the saved server and account only, after the server refused the saved login', async () => {
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'active' })
    expect((await store.loadRuntimeBootstrapSettings(true)).trackingConfig)
      .toEqual({ baseUrl: TEAM, email: 'training', password: TEMPORARY })
    expect(await store.temporaryLogin.isActive()).toBe(true)
    expect(new Set(fetchFn.mock.calls.map(([url]) => new URL(url).origin))).toEqual(new Set([TEAM]))
    expect(fetchFn.mock.calls.filter(([url]) => url.endsWith('/session'))
      .map(([, init]) => new URLSearchParams(init.body).get('email'))).toEqual(['training', 'training'])
  })

  it('works when the saved login cannot be read', async () => {
    await writeFile(path.join(directory, 'credentials.json'), '{')
    expect((await store.loadRuntimeBootstrapSettings(true)).trackingDisabledCode).toBe('tracking_credentials_unreadable')
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'active' })
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig?.password).toBe(TEMPORARY)
    expect(runtime.trackingDisabledCode).toBeUndefined()
  })

  it('is refused outside a search, while the saved login works, or when it is wrong or cannot be checked', async () => {
    mission = null
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'noMission' })
    expect(fetchFn).not.toHaveBeenCalled()
    mission = { id: 'synthetic' }
    expect(await store.temporaryLogin.use('synthetic-wrong')).toEqual({ code: 'refused' })
    expect(await store.temporaryLogin.use('  ')).toEqual({ code: 'invalid' })
    expect(await store.temporaryLogin.use({ baseUrl: 'https://other.invalid' })).toEqual({ code: 'invalid' })
    accepted = 'synthetic-saved'
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'savedWorks' })
    fetchFn.mockRejectedValue(new Error('offline synthetic-temporary'))
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'unreachable' })
    fetchFn.mockImplementation(async () => new Response('', { status: 503 }))
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'unreachable' })
    expect(await password()).toBe('synthetic-saved')
  })

  it('is not offered for tokens, whose account cannot be checked, or without a saved login', async () => {
    await save({ authMode: 'bearer', secretInput: 'synthetic-token' })
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'unavailable' })
    await save({ authMode: 'basic', clearSecret: true })
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'unavailable' })
    await writeFile(path.join(directory, 'settings.json'), '{')
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'unavailable' })
  })

  it.each<[string, Partial<AppSettingsDraft['dataSource']>]>([
    ['a new saved password', { secretInput: 'synthetic-newer' }],
    ['the same password saved again', { secretInput: 'synthetic-saved' }],
    ['a cleared login', { clearSecret: true }],
    ['another account', { email: 'other' }],
    ['another server', { baseUrl: 'https://other.invalid', secretInput: 'synthetic-newer' }],
    ['tracking turned off', { providerType: 'none' }],
  ])('is dropped by %s and does not come back', async (_label, change) => {
    await store.temporaryLogin.use(TEMPORARY)
    await save(change)
    expect(await store.temporaryLogin.isActive()).toBe(false)
    expect(await password()).not.toBe(TEMPORARY)
    await save({ providerType: 'traccar_http', baseUrl: TEAM, email: 'training', secretInput: 'synthetic-saved' })
    expect(await password()).toBe('synthetic-saved')
  })

  it('stays through unrelated saves, and ends when the app closes', async () => {
    await store.temporaryLogin.use(TEMPORARY)
    await store.saveOrdinarySettings({ weather: { links: [] } })
    await save({}, { missionDefaults: { ...DEFAULT_APP_SETTINGS.missionDefaults, adminRoster: ['Synthetic Admin'] } })
    expect(await password()).toBe(TEMPORARY)
    store = open()
    expect(await store.temporaryLogin.isActive()).toBe(false)
    expect(await password()).toBe('synthetic-saved')
  })

  it('is not accepted if the saved login changes or the search ends while it is being checked', async () => {
    const answer = fetchFn.getMockImplementation()!
    fetchFn.mockImplementationOnce(async (...input: unknown[]) => {
      await save({ secretInput: 'synthetic-newer' })
      return answer(...input)
    })
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'changed' })
    expect(await password()).toBe('synthetic-newer')
    fetchFn.mockImplementationOnce(async (...input: unknown[]) => {
      mission = null
      return answer(...input)
    })
    expect(await store.temporaryLogin.use(TEMPORARY)).toEqual({ code: 'changed' })
    expect(await password()).toBe('synthetic-newer')
  })

  it('checks one password at a time', async () => {
    const [first, second] = await Promise.all([store.temporaryLogin.use(TEMPORARY), store.temporaryLogin.use(TEMPORARY)])
    expect([first.code, second.code]).toEqual(['active', 'busy'])
  })

  it('is never written to a file', async () => {
    await store.temporaryLogin.use(TEMPORARY)
    await store.saveOrdinarySettings({ weather: { links: [] } })
    for (const name of await readdir(directory)) {
      expect(await readFile(path.join(directory, name), 'utf8')).not.toContain(TEMPORARY)
    }
  })
})
