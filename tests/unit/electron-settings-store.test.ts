import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createSettingsDraft,
  DEFAULT_APP_SETTINGS,
} from '../../src/features/settings/settings-types'

const require = createRequire(import.meta.url)
type SqliteStatement = {
  readonly run: (...params: readonly unknown[]) => unknown
}
type SqliteDatabase = {
  readonly exec: (sql: string) => void
  readonly prepare: (sql: string) => SqliteStatement
  readonly close: () => void
}
const Database = require('better-sqlite3') as new (filename: string) => SqliteDatabase
const { decodeOfficialMapTile } = require('../../electron/official-map-tile-decoder.cjs') as {
  readonly decodeOfficialMapTile: (
    bytes: Uint8Array,
    format: string,
    nativeImage: NativeImageApi,
  ) => boolean
}
const { NO_COVERAGE_TILE_BYTES } = require('../../electron/official-map-no-coverage.cjs') as {
  readonly NO_COVERAGE_TILE_BYTES: Buffer
}
const { createRuntimeLog } = require('../../electron/runtime-log.cjs') as {
  readonly createRuntimeLog: (options: { readonly userDataPath: string }) => {
    readonly append: (entry: unknown) => Promise<void>
    readonly appendDurable: (entry: unknown) => Promise<void>
  }
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  readonly createElectronSettingsStore: (options: {
    readonly userDataPath: string
    readonly safeStorage: MockSafeStorage
    readonly fetchFn?: typeof fetch
    readonly platform?: NodeJS.Platform
    readonly now?: () => Date
    readonly decodeOfficialMapTile?: (bytes: Uint8Array, format: string) => boolean | Promise<boolean>
  }) => ElectronSettingsStore
}

type ElectronSettingsStore = {
  readonly loadAppSettings: () => Promise<typeof DEFAULT_APP_SETTINGS>
  readonly saveAppSettings: (
    input: ReturnType<typeof createSettingsDraft>,
    options?: {
      readonly withOfficialMapMutation?: <T>(operation: () => Promise<T>) => Promise<T>
    },
  ) => Promise<typeof DEFAULT_APP_SETTINGS>
  readonly loadRuntimeBootstrapSettings: (forceConnect?: boolean) => Promise<{
    readonly autosaveIntervalMs: number
    readonly trackingPollIntervalMs: number
    readonly trackingConfig: {
      readonly baseUrl: string
      readonly email?: string
      readonly password?: string
      readonly token?: string
    } | null
    readonly trackingDisabledReason?: string
    readonly trackingDisabledCode?: string
    readonly unusedMissionRootsNotice?: string
  }>
  readonly testTrackingConnection: (input: ReturnType<typeof createSettingsDraft>) => Promise<{
    readonly ok: boolean
    readonly message: string
  }>
}

type MockSafeStorage = {
  readonly isEncryptionAvailable: () => boolean
  readonly getSelectedStorageBackend: () => string
  readonly encryptString: (plainText: string) => Buffer
  readonly decryptString: (encrypted: Buffer) => string
}

describe('electron settings store', () => {
  let userDataPath: string | null = null

  afterEach(async () => {
    vi.restoreAllMocks()
    if (userDataPath !== null) {
      await rm(userDataPath, { recursive: true, force: true })
      userDataPath = null
    }
  })

  it('drops the never-used mission root settings from an older file without losing anything else [audit B10]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const kept = {
      ...draft.missionDefaults,
      autoRefreshIntervalSeconds: 45,
      autoSaveIntervalSeconds: 77,
      coordinatorRoster: ['Coordinator One'],
      adminRoster: ['Admin One'],
      stationaryAttentionHeartbeatMinutes: 25,
    }
    const weather = { links: [{ name: 'Forecast', url: 'https://weather.example.com' }] }
    await store.saveAppSettings({ ...draft, missionDefaults: kept, weather })
    const settingsPath = path.join(userDataPath as string, 'settings.json')
    const current = JSON.parse(await readFile(settingsPath, 'utf8'))
    const legacy = {
      ...current,
      missionDefaults: {
        ...current.missionDefaults,
        primaryMissionRoot: '/synthetic/primary',
        backupMissionRoot: '/synthetic/backup',
      },
    }
    await writeFile(settingsPath, JSON.stringify(legacy))

    const loaded = await store.loadAppSettings()

    expect(loaded).not.toHaveProperty('settingsRecoveryNotice')
    expect(loaded.missionDefaults).toEqual({ ...kept, defaultParticipantGroup: null })
    expect(loaded.weather).toEqual(weather)
    // Reading alone never rewrites the operator's file.
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual(legacy)

    // A save drops the old keys even if a caller still sends them.
    await store.saveAppSettings(createSettingsDraft({
      ...loaded,
      missionDefaults: { ...loaded.missionDefaults, ...{ backupMissionRoot: '/synthetic/backup' } },
    }))

    // Everything else, including the roster history, is exactly as it was. The
    // removal itself is recorded in the same atomic write.
    expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({
      ...current,
      unusedMissionRootRemovals: [{
        recordedAt: expect.any(String),
        primary: '/synthetic/primary',
        backup: '/synthetic/backup',
      }],
    })
    expect(current.missionDefaults).not.toHaveProperty('primaryMissionRoot')
    expect(current.missionDefaults).not.toHaveProperty('backupMissionRoot')
  })

  it.each([
    ['both folders', '/synthetic/primary', ' /synthetic/usb ', ['Primary mission root: /synthetic/primary', 'Backup mission root: /synthetic/usb']],
    ['only a backup folder', '', '/synthetic/usb', ['Backup mission root: /synthetic/usb']],
  ])('warns that a saved mission root never had any effect until Settings are saved: %s [audit B10]', async (_label, primary, backup, named) => {
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const store = await createStore({ backend: 'gnome_libsecret', runtimeLog })
    await writeFile(path.join(userDataPath as string, 'settings.json'), JSON.stringify({
      missionDefaults: { primaryMissionRoot: primary, backupMissionRoot: backup },
    }))

    // Reading does not use the warning up: it is there every time until a save.
    await store.loadAppSettings()
    const loaded = await store.loadAppSettings()

    for (const text of named) expect(loaded.unusedMissionRootsNotice).toContain(text)
    expect(loaded.unusedMissionRootsNotice?.includes('Primary mission root')).toBe(primary !== '')
    // True even when the saved folder was the real SAR Tracker data folder.
    expect(loaded.unusedMissionRootsNotice).toContain('never controlled where SAR Tracker kept mission data or its backup')
    expect(loaded.unusedMissionRootsNotice).not.toContain('never wrote')
    // The startup read warns too, so nobody has to open Settings to see it. It
    // names no folder: that text shares the main screen with live alarms.
    const startupNotice = (await store.loadRuntimeBootstrapSettings()).unusedMissionRootsNotice
    expect(startupNotice).toContain('never controlled where mission data or its backup was kept')
    expect(startupNotice).toContain('Open Settings to see the folder')
    expect(startupNotice).not.toContain('/synthetic/')
    expect(runtimeLog.append).not.toHaveBeenCalled()

    const saved = await store.saveAppSettings(createSettingsDraft(loaded))

    expect(saved).not.toHaveProperty('unusedMissionRootsNotice')
    expect(await store.loadAppSettings()).not.toHaveProperty('unusedMissionRootsNotice')
    expect(await store.loadRuntimeBootstrapSettings()).not.toHaveProperty('unusedMissionRootsNotice')
    expect(runtimeLog.append).toHaveBeenCalledExactlyOnceWith({
      level: 'warn',
      event: 'unused_mission_roots_removed',
      fields: { primary: primary !== '', backup: true },
    })
  })

  it('keeps the startup warning short however long the saved mission roots are [audit B10]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const primary = 'p'.repeat(8_000)
    const backup = 'b'.repeat(8_000)
    await writeFile(path.join(userDataPath as string, 'settings.json'), JSON.stringify({
      missionDefaults: { primaryMissionRoot: primary, backupMissionRoot: backup },
    }))

    expect((await store.loadRuntimeBootstrapSettings()).unusedMissionRootsNotice?.length).toBeLessThan(250)
    // Settings scrolls, so it still gives the full saved values.
    const full = (await store.loadAppSettings()).unusedMissionRootsNotice
    expect(full).toContain(primary)
    expect(full).toContain(backup)
  })

  it('keeps a record of the removed mission roots when the runtime log cannot be written [audit B10]', async () => {
    const store = await createStore({
      backend: 'gnome_libsecret',
      now: () => new Date('2026-12-30T10:00:00.000Z'),
      runtimeLog: { append: (entry) => realLog().append(entry) },
    })
    const realLog = () => createRuntimeLog({ userDataPath: userDataPath as string })
    // A file where the logs folder should be makes every real log write fail.
    await writeFile(path.join(userDataPath as string, 'logs'), 'not a folder')
    await expect(realLog().appendDurable({ level: 'warn', event: 'probe' })).rejects.toThrow()
    const settingsPath = path.join(userDataPath as string, 'settings.json')
    await writeFile(settingsPath, JSON.stringify({
      missionDefaults: { primaryMissionRoot: '', backupMissionRoot: '/synthetic/usb' },
    }))

    await store.saveAppSettings(createSettingsDraft(await store.loadAppSettings()))
    const record = [{ recordedAt: '2026-12-30T10:00:00.000Z', primary: '', backup: '/synthetic/usb' }]
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).unusedMissionRootRemovals).toEqual(record)

    // Later saves keep the record and add nothing to it.
    await store.saveAppSettings(createSettingsDraft(await store.loadAppSettings()))
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).unusedMissionRootRemovals).toEqual(record)
  })

  it('gives no mission root warning when the old settings were left blank [audit B10]', async () => {
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const store = await createStore({ backend: 'gnome_libsecret', runtimeLog })
    await writeFile(path.join(userDataPath as string, 'settings.json'), JSON.stringify({
      missionDefaults: { primaryMissionRoot: '', backupMissionRoot: '  ' },
    }))

    const loaded = await store.loadAppSettings()
    await store.saveAppSettings(createSettingsDraft(loaded))

    expect(loaded).not.toHaveProperty('unusedMissionRootsNotice')
    expect(await store.loadRuntimeBootstrapSettings()).not.toHaveProperty('unusedMissionRootsNotice')
    expect(JSON.parse(await readFile(path.join(userDataPath as string, 'settings.json'), 'utf8')))
      .not.toHaveProperty('unusedMissionRootRemovals')
    expect(runtimeLog.append).not.toHaveBeenCalled()
  })

  it('persists settings under userData and keeps the Traccar secret out of settings JSON', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.missionDefaults.autoRefreshIntervalSeconds = 45
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu/'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'
    draft.weather.links = [{ name: 'Met Éireann', url: 'https://www.met.ie/' }]

    const saved = await store.saveAppSettings(draft)

    expect(saved.dataSource).toMatchObject({
      providerType: 'traccar_http',
      baseUrl: 'https://kmrtsar.eu',
      email: 'sean',
      secretPresent: true,
    })
    expect(saved.weather.links).toEqual([{ name: 'Met Éireann', url: 'https://www.met.ie' }])
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toEqual({
      baseUrl: 'https://kmrtsar.eu',
      email: 'sean',
      password: 'field-secret',
    })
    const rawSettings = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(rawSettings).not.toContain('secretInput')
    expect(rawSettings).not.toContain('field-secret')
    // DON-177: the secret lives in the app-owned local credential file, not
    // settings.json and not the legacy keyring-encrypted secrets.json.
    const rawCredentials = await readFile(path.join(userDataPath!, 'credentials.json'), 'utf8')
    expect(rawCredentials).toContain('field-secret')
    await expect(access(path.join(userDataPath!, 'secrets.json'))).rejects.toThrow()
  })

  it('remembers the team default group for the Start step [DON-296]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    expect((await store.loadAppSettings()).missionDefaults.defaultParticipantGroup).toBeNull()

    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const saved = await store.saveAppSettings({
      ...draft,
      missionDefaults: { ...draft.missionDefaults, defaultParticipantGroup: { groupId: ' 7 ', name: ' KMRT ' } },
    })

    expect(saved.missionDefaults.defaultParticipantGroup).toEqual({ groupId: '7', name: 'KMRT' })
    expect((await store.loadAppSettings()).missionDefaults.defaultParticipantGroup)
      .toEqual({ groupId: '7', name: 'KMRT' })
  })

  it.each([
    ['an empty id', { groupId: '  ', name: 'KMRT' }],
    ['a non-string id', { groupId: 7, name: 'KMRT' }],
    ['a control character', { groupId: '7', name: 'KM\u0000RT' }],
    ['an oversized name', { groupId: '7', name: 'K'.repeat(201) }],
  ])('stores no default group for %s [DON-296]', async (_label, group) => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const saved = await store.saveAppSettings({
      ...draft,
      missionDefaults: { ...draft.missionDefaults, defaultParticipantGroup: group as never },
    })
    expect(saved.missionDefaults.defaultParticipantGroup).toBeNull()
  })

  it('stores the team default with the server and account it was chosen on, never a secret [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const connection = { baseUrl: ' https://tracking.example.test ', authMode: 'basic', account: ' Coordinator@Example.test ' }
    const saved = await store.saveAppSettings({
      ...draft,
      missionDefaults: {
        ...draft.missionDefaults,
        defaultParticipantGroup: { groupId: '7', name: 'Hill Team', connection, password: 'nope' } as never,
      },
    })
    const expected = {
      groupId: '7', name: 'Hill Team',
      connection: { baseUrl: 'https://tracking.example.test', authMode: 'basic', account: 'coordinator@example.test' },
    }
    expect(saved.missionDefaults.defaultParticipantGroup).toEqual(expected)
    expect((await store.loadAppSettings()).missionDefaults.defaultParticipantGroup).toEqual(expected)
    const raw = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(raw).not.toContain('nope')
  })

  it('keeps no token identity for a token login, and stores a token-login default without a connection [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://tracking.example.test'
    draft.dataSource.authMode = 'bearer'
    draft.dataSource.secretInput = 'synthetic-token-account-a'
    const saved = await store.saveAppSettings({
      ...draft,
      missionDefaults: {
        ...draft.missionDefaults,
        defaultParticipantGroup: {
          groupId: '7', name: 'Hill Team',
          connection: { baseUrl: 'https://tracking.example.test', authMode: 'bearer', account: 'anything' },
        } as never,
      },
    })
    expect(saved.dataSource).not.toHaveProperty('accountFingerprint')
    expect(saved.missionDefaults.defaultParticipantGroup).toEqual({ groupId: '7', name: 'Hill Team' })
    await expect(access(path.join(userDataPath!, 'account-fingerprint.key'))).rejects.toThrow()
    const raw = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(raw).not.toContain('synthetic-token')
  })

  it('refuses a default whose connection URL embeds credentials, exactly as the provider URL is refused [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    for (const baseUrl of ['https://someone:synthetic@tracking.example.test', 'https://tracking.example.test/?token=synthetic', 'https://someone:synthetic@']) {
      await expect(store.saveAppSettings({
        ...draft,
        missionDefaults: {
          ...draft.missionDefaults,
          defaultParticipantGroup: { groupId: '7', name: 'Hill Team', connection: { baseUrl, authMode: 'basic', account: 'coordinator' } },
        },
      })).rejects.toThrow(/must not include embedded credentials|not a valid http or https URL/u)
    }
    const raw = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8').catch(() => '')
    expect(raw).not.toContain('synthetic')
  })

  it('refuses a default whose server URL does not parse [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    for (const baseUrl of ['https://', 'not a url', 'ftp://tracking.example.test']) {
      await expect(store.saveAppSettings({
        ...draft,
        missionDefaults: {
          ...draft.missionDefaults,
          defaultParticipantGroup: { groupId: '7', name: 'Hill Team', connection: { baseUrl, authMode: 'basic', account: 'coordinator' } },
        },
      })).rejects.toThrow("The team default group's server address is not a valid http or https URL")
    }
  })

  it('drops a stored default connection URL that embeds credentials when loading [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await store.saveAppSettings(createSettingsDraft(DEFAULT_APP_SETTINGS))
    const settingsPath = path.join(userDataPath!, 'settings.json')
    const persisted = JSON.parse(await readFile(settingsPath, 'utf8'))
    persisted.missionDefaults.defaultParticipantGroup = {
      groupId: '7', name: 'Hill Team',
      connection: { baseUrl: 'https://someone:synthetic@tracking.example.test', authMode: 'basic', account: 'coordinator' },
    }
    await writeFile(settingsPath, JSON.stringify(persisted))
    expect((await store.loadAppSettings()).missionDefaults.defaultParticipantGroup).toEqual({ groupId: '7', name: 'Hill Team' })
  })

  it('keeps the default but drops a malformed connection, so it is treated as chosen elsewhere [DON-402]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const saved = await store.saveAppSettings({
      ...draft,
      missionDefaults: {
        ...draft.missionDefaults,
        defaultParticipantGroup: { groupId: '7', name: 'Hill Team', connection: { baseUrl: 'https://tracking.example.test', authMode: 'magic', account: '' } } as never,
      },
    })
    expect(saved.missionDefaults.defaultParticipantGroup).toEqual({ groupId: '7', name: 'Hill Team' })
  })

  it('atomically retains administrator roster changes across concurrent settings saves', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const first = createSettingsDraft(DEFAULT_APP_SETTINGS)
    const second = createSettingsDraft(DEFAULT_APP_SETTINGS)
    first.missionDefaults.adminRoster = ['Alice']
    second.missionDefaults.adminRoster = ['Bob']
    await Promise.all([store.saveAppSettings(first), store.saveAppSettings(second)])
    const persisted = JSON.parse(await readFile(path.join(userDataPath!, 'settings.json'), 'utf8'))
    expect(persisted.adminRosterHistory).toEqual([
      { recordedAt: expect.any(String), authority: 'trusted_local_settings', previous: [], next: ['Alice'] },
      { recordedAt: expect.any(String), authority: 'trusted_local_settings', previous: ['Alice'], next: ['Bob'] },
    ])
    await store.saveAppSettings(second)
    expect(JSON.parse(await readFile(path.join(userDataPath!, 'settings.json'), 'utf8'))
      .adminRosterHistory).toHaveLength(2)
  })

  it('persists the Traccar secret with restrictive file permissions where supported', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'

    await store.saveAppSettings(draft)

    const stats = await stat(path.join(userDataPath!, 'credentials.json'))
    // Best-effort 0600 on POSIX; never block startup if the platform cannot set it.
    if (process.platform !== 'win32') {
      expect(stats.mode & 0o777).toBe(0o600)
    }
  })

  it('does not advertise Traccar auth settings if the credential write fails [DON-237]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await mkdir(path.join(userDataPath!, 'credentials.json'), { recursive: true })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'

    await expect(store.saveAppSettings(draft)).rejects.toThrow()

    const rawSettings = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8').catch(
      () => '',
    )
    expect(rawSettings).not.toContain('traccar_http')
    expect(rawSettings).not.toContain('kmrtsar.eu')
  })

  it('reads a saved local credential after a fresh store restart without any keyring', async () => {
    const first = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'
    await first.saveAppSettings(draft)

    // New store instance over the same userData, with a safeStorage that always
    // throws — proves runtime no longer depends on the OS keyring once the local
    // credential exists.
    const second = createElectronSettingsStore({
      userDataPath: userDataPath!,
      safeStorage: createBrokenSafeStorage(),
      platform: 'linux',
    })
    const runtime = await second.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toEqual({
      baseUrl: 'https://kmrtsar.eu',
      email: 'sean',
      password: 'field-secret',
    })
  })

  it('starts a fresh install with tracking disabled and a clear warning when no credential exists', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe('A provider secret is required before tracking can start.')
    expect(runtime.trackingDisabledCode).toBeUndefined()
  })

  it('keeps the shell operable with tracking disabled when the credential file is unreadable [WAR04-SET-01]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )
    await mkdir(path.join(userDataPath!, 'credentials.json'))

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('could not be read')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  it('does not pair settings with a credential from another save generation [WAR04-SET-02]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        credentialGeneration: 'settings-generation',
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://old.example.invalid',
          authMode: 'basic',
          email: 'old@example.test',
          autoConnect: true,
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(userDataPath!, 'credentials.json'),
      JSON.stringify({
        version: 2,
        traccar: {
          basic: { secret: 'new-secret', generation: 'credential-generation' },
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('do not match')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  // A matching entry whose secret is not a string or an explicit null is
  // damaged, not cleared: tracking must ask for it again, not read as merely
  // unconfigured (DON-353).
  it.each([
    ['a number', { secret: 42, generation: 'same-generation' }],
    ['no secret property', { generation: 'same-generation' }],
    ['an empty string', { secret: '', generation: 'same-generation' }],
    ['a null entry', null],
    ['a string entry', 'not-an-object'],
  ])('reports a matching-generation credential with %s as damaged [DON-353]', async (_shape, entry) => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        credentialGeneration: 'same-generation',
        dataSource: { providerType: 'traccar_http', baseUrl: 'https://kmrtsar.eu', authMode: 'basic', email: 'sean', autoConnect: true },
      }),
      'utf8',
    )
    await writeFile(path.join(userDataPath!, 'credentials.json'), JSON.stringify({ version: 2, traccar: { basic: entry } }), 'utf8')

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('damaged')
    expect(runtime.trackingDisabledReason).toContain('re-enter the password or token in Settings')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  it('treats an explicit null secret as an operator clear, not damage [DON-353]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        credentialGeneration: 'same-generation',
        dataSource: { providerType: 'traccar_http', baseUrl: 'https://kmrtsar.eu', authMode: 'basic', email: 'sean', autoConnect: true },
      }),
      'utf8',
    )
    await writeFile(
      path.join(userDataPath!, 'credentials.json'),
      JSON.stringify({ version: 2, traccar: { basic: { secret: null, generation: 'same-generation' } } }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe('A provider secret is required before tracking can start.')
    expect(runtime.trackingDisabledCode).toBeUndefined()
  })

  it('rejects Traccar provider URLs with embedded credentials before persistence [DON-207]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://operator:field-secret@kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'

    await expect(store.saveAppSettings(draft)).rejects.toThrow(
      /Provider URL must not include embedded credentials/,
    )
  })

  it('rejects credential-bearing provider query and fragment forms before persistence [WAR04-PRV-02]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    for (const baseUrl of [
      'https://kmrtsar.eu/api?session=secret',
      'https://kmrtsar.eu/api?ses%73ion=secret',
      'https://kmrtsar.eu/api#token=secret',
      'https://kmrtsar.eu/api?access_token=secret',
      'https://kmrtsar.eu/api#auth_token=secret',
      'https://kmrtsar.eu/api?refresh-token=secret',
    ]) {
      const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
      draft.dataSource.providerType = 'traccar_http'
      draft.dataSource.baseUrl = baseUrl
      draft.dataSource.email = 'sean'
      draft.dataSource.secretInput = 'separate-secret'

      await expect(store.saveAppSettings(draft)).rejects.toThrow(
        /Provider URL must not include embedded credentials/,
      )
    }
    await expect(access(path.join(userDataPath!, 'credentials.json'))).rejects.toThrow()
  })

  it('disables runtime tracking when persisted provider URLs contain embedded credentials [DON-207]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'
    await store.saveAppSettings(draft)

    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        missionDefaults: {
          autoRefreshEnabled: true,
        },
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://operator:field-secret@kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe(
      'Provider URL must not include embedded credentials. Enter credentials in the authentication fields.',
    )
  })

  it('normalizes corrupt persisted tracking intervals to a safe runtime cadence [DON-208]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })

    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        missionDefaults: {
          autoRefreshIntervalSeconds: 'bad',
          autoSaveIntervalSeconds: 'bad',
        },
      }),
      'utf8',
    )
    await expect(store.loadRuntimeBootstrapSettings()).resolves.toMatchObject({
      autosaveIntervalMs: 30_000,
      trackingPollIntervalMs: 30_000,
    })

    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        missionDefaults: {
          autoRefreshIntervalSeconds: 0,
          autoSaveIntervalSeconds: 0,
        },
      }),
      'utf8',
    )
    await expect(store.loadRuntimeBootstrapSettings()).resolves.toMatchObject({
      autosaveIntervalMs: 5_000,
      trackingPollIntervalMs: 5_000,
    })

    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        missionDefaults: {
          autoRefreshIntervalSeconds: 9_999,
          autoSaveIntervalSeconds: 9_999,
        },
      }),
      'utf8',
    )
    await expect(store.loadRuntimeBootstrapSettings()).resolves.toMatchObject({
      autosaveIntervalMs: 3_600_000,
      trackingPollIntervalMs: 3_600_000,
    })
  })

  it('normalizes corrupt stationary-attention settings to reviewed defaults [DON-269]', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    await writeFile(path.join(userDataPath!, 'settings.json'), JSON.stringify({
      missionDefaults: {
        stationaryAttentionHeartbeatMinutes: -1,
        stationaryAttentionMovementFloorM: 'bad',
        stationaryAttentionAccuracyFactor: 99,
        stationaryAttentionOutlierRejectM: 1,
      },
    }), 'utf8')
    await expect(store.loadRuntimeBootstrapSettings()).resolves.toMatchObject({
      stationaryAttentionConfig: {
        heartbeatWindowMs: 1_200_000,
        movementFloorM: 15,
        accuracyFactor: 2,
        outlierRejectM: 500,
      },
    })
  })

  it('normalizes bare-domain weather links before persistence', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.weather.links = [{ name: 'Met Éireann', url: 'met.ie' }]

    const saved = await store.saveAppSettings(draft)

    expect(saved.weather.links).toEqual([{ name: 'Met Éireann', url: 'https://met.ie' }])
    const rawSettings = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(rawSettings).toContain('https://met.ie')
    expect(rawSettings).not.toContain('"url":"met.ie"')
  })

  it('persists official map source metadata without copying the MapGenie password into settings JSON', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const sourcePath = path.join(userDataPath!, 'mountainrescue_org.txt')
    await writeFile(
      sourcePath,
      [
        'Customer: Mountain Rescue Ireland',
        'Username: mountainrescue_org',
        'Password: field-secret',
        'discovery ITM https://ogcmapgenie.osi.ie/data/rest/services/ITM/discovery/MapServer/wmts',
        'basemap_premium ITM https://ogcmapgenie.osi.ie/data/rest/services/ITM/basemap_premium/MapServer/wmts',
      ].join('\n'),
      'utf8',
    )
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.sourceType = 'mapgenie_file'
    draft.officialMaps.sourcePath = sourcePath

    const saved = await store.saveAppSettings(draft)

    expect(saved.officialMaps).toMatchObject({
      sourceType: 'mapgenie_file',
      sourcePath,
      status: 'configured',
      username: 'mountainrescue_org',
      availableSources: ['official_discovery_topo', 'official_premium_basemap'],
      serviceCount: 2,
    })
    const rawSettings = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(rawSettings).toContain(sourcePath)
    expect(rawSettings).not.toContain('field-secret')
    expect(rawSettings).not.toContain('Password')
  })

  it('registers a valid local MBTiles official map package with safe metadata only', async () => {
    const verifiedAt = '2026-06-05T10:11:12.000Z'
    const store = await createStore({
      backend: 'gnome_libsecret',
      now: () => new Date(verifiedAt),
    })
    const packagePath = path.join(userDataPath!, 'reeks-standard-60km-z16.mbtiles')
    createMbtilesPackage(packagePath)
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath,
      },
    ]

    const saved = await store.saveAppSettings(draft)

    expect(saved.officialMaps.packages).toHaveLength(1)
    expect(saved.officialMaps.packages[0]).toMatchObject({
      sourceType: 'mbtiles',
      mapId: 'official_discovery_topo',
      packagePath,
      status: 'ready',
      bounds: [-10.25, 51.85, -9.45, 52.35],
      minZoom: 9,
      maxZoom: 16,
      tileCount: 2,
      tileFormat: 'png',
      verifiedAt,
      attestation: {
        version: 1,
        schemaVersion: 1,
        decoderPolicy: 'native-raster-256-or-512-opaque-v1',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        identity: expect.any(String),
      },
      message: 'Official Discovery Topo package is ready.',
    })
    expect(saved.officialMaps.packages[0]?.id).toMatch(/^official_discovery_topo-[a-f0-9]{12}$/u)
    expect(saved.officialMaps.packages[0]?.id).not.toContain(packagePath)
    expect(saved.officialMaps.packages[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
    const rawSettings = await readFile(path.join(userDataPath!, 'settings.json'), 'utf8')
    expect(rawSettings).toContain(packagePath)
    expect(rawSettings).not.toContain('tile-bytes')
  })

  it('reuses a trusted unchanged package validation on an unrelated settings save', async () => {
    let decodeCalls = 0
    const store = await createStore({
      backend: 'gnome_libsecret',
      decodeOfficialMapTile: () => {
        decodeCalls += 1
        return true
      },
    })
    const packagePath = path.join(userDataPath!, 'reeks-standard-60km-z16.mbtiles')
    createMbtilesPackage(packagePath)
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath,
      },
    ]

    await store.saveAppSettings(draft)
    const firstSaveDecodeCalls = decodeCalls
    const loaded = await store.loadAppSettings()
    loaded.missionDefaults.autoRefreshIntervalSeconds = 45
    const saved = await store.saveAppSettings(loaded)

    expect(firstSaveDecodeCalls).toBeGreaterThan(0)
    expect(decodeCalls).toBe(firstSaveDecodeCalls)
    expect(saved.officialMaps.packages[0]).toMatchObject({
      status: 'ready',
      packagePath,
      attestation: {
        version: 1,
        schemaVersion: 1,
        decoderPolicy: 'native-raster-256-or-512-opaque-v1',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        identity: expect.any(String),
      },
    })
  })

  it('guards only package-changing or stale-package saves inside the serialized save', async () => {
    let mutationCalls = 0
    const withOfficialMapMutation = async <T,>(operation: () => Promise<T>): Promise<T> => {
      mutationCalls += 1
      return operation()
    }
    const store = await createStore({ backend: 'gnome_libsecret' })
    const ordinaryDraft = createSettingsDraft(DEFAULT_APP_SETTINGS)

    await store.saveAppSettings(ordinaryDraft, { withOfficialMapMutation })
    expect(mutationCalls).toBe(0)

    const packagePath = path.join(userDataPath!, 'reeks-standard-60km-z16.mbtiles')
    createMbtilesPackage(packagePath)
    const packageDraft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    packageDraft.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath,
      },
    ]
    await store.saveAppSettings(packageDraft, { withOfficialMapMutation })
    expect(mutationCalls).toBe(1)

    const unchanged = createSettingsDraft(await store.loadAppSettings())
    unchanged.missionDefaults.autoRefreshIntervalSeconds = 45
    await store.saveAppSettings(unchanged, { withOfficialMapMutation })
    expect(mutationCalls).toBe(1)

    await writeFile(packagePath, 'replacement package bytes', 'utf8')
    const stale = createSettingsDraft(await store.loadAppSettings())
    await store.saveAppSettings(stale, { withOfficialMapMutation })
    expect(mutationCalls).toBe(2)
  })

  it('guards same-path source metadata changes while bypassing an unchanged configured save', async () => {
    let mutationCalls = 0
    const withOfficialMapMutation = async <T,>(operation: () => Promise<T>): Promise<T> => {
      mutationCalls += 1
      return operation()
    }
    const store = await createStore({ backend: 'gnome_libsecret' })
    const sourcePath = path.join(userDataPath!, 'mountainrescue_org.txt')
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.sourceType = 'mapgenie_file'
    draft.officialMaps.sourcePath = sourcePath

    await writeFile(sourcePath, 'Username: mountainrescue_org\ndiscovery ITM\n', 'utf8')
    const initial = await store.saveAppSettings(draft, { withOfficialMapMutation })
    expect(initial.officialMaps).toMatchObject({
      status: 'configured',
      availableSources: ['official_discovery_topo'],
    })

    const unchanged = createSettingsDraft(await store.loadAppSettings())
    unchanged.missionDefaults.autoRefreshIntervalSeconds = 45
    await store.saveAppSettings(unchanged, { withOfficialMapMutation })
    expect(mutationCalls).toBe(1)

    await writeFile(sourcePath, 'Username: mountainrescue_org\ndiscovery ITM\nbasemap_premium ITM\n', 'utf8')
    const addedSource = createSettingsDraft(await store.loadAppSettings())
    addedSource.missionDefaults.autoRefreshIntervalSeconds = 50
    const configuredAgain = await store.saveAppSettings(addedSource, { withOfficialMapMutation })
    expect(configuredAgain.officialMaps).toMatchObject({
      status: 'configured',
      availableSources: ['official_discovery_topo', 'official_premium_basemap'],
    })
    expect(mutationCalls).toBe(2)

    await writeFile(sourcePath, 'Username: mountainrescue_org\nbasemap_premium ITM\n', 'utf8')
    const removedSource = createSettingsDraft(await store.loadAppSettings())
    removedSource.missionDefaults.autoRefreshIntervalSeconds = 55
    const invalidated = await store.saveAppSettings(removedSource, { withOfficialMapMutation })
    expect(invalidated.officialMaps).toMatchObject({
      status: 'invalid',
      availableSources: ['official_premium_basemap'],
    })
    expect(mutationCalls).toBe(3)
  })

  it('keeps missing and invalid local official map packages visible without throwing', async () => {
    const verifiedAt = '2026-06-05T10:11:12.000Z'
    const store = await createStore({
      backend: 'gnome_libsecret',
      now: () => new Date(verifiedAt),
    })
    const missingPath = path.join(userDataPath!, 'missing.mbtiles')
    const invalidPath = path.join(userDataPath!, 'not-a-database.mbtiles')
    await writeFile(invalidPath, 'not sqlite', 'utf8')
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: missingPath,
      },
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: invalidPath,
      },
    ]

    const saved = await store.saveAppSettings(draft)

    expect(saved.officialMaps.packages).toEqual([
      expect.objectContaining({
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: missingPath,
        status: 'missing',
        bounds: null,
        minZoom: null,
        maxZoom: null,
        tileCount: 0,
        verifiedAt,
        message: 'Official map package file was not found.',
      }),
      expect.objectContaining({
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: invalidPath,
        status: 'invalid',
        bounds: null,
        minZoom: null,
        maxZoom: null,
        tileCount: 0,
        verifiedAt,
        message: 'Official map package could not be read as MBTiles.',
      }),
    ])
  })

  it('retains a sanitized package validation reason for malformed metadata', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const packagePath = path.join(userDataPath!, 'missing-format.mbtiles')
    createMalformedMbtilesPackage(packagePath)
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath,
      },
    ]

    const saved = await store.saveAppSettings(draft)

    expect(saved.officialMaps.packages[0]).toMatchObject({
      status: 'invalid',
      message: 'Official map package metadata is invalid.',
    })
  })

  it('removes app-owned official map package files when the registration is removed', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const appOwnedPackagePath = path.join(
      userDataPath!,
      'official-map-packages',
      'official_discovery_topo.mbtiles',
    )
    await mkdir(path.dirname(appOwnedPackagePath), { recursive: true })
    createMbtilesPackage(appOwnedPackagePath)
    const externalPackagePath = path.join(userDataPath!, 'external.mbtiles')
    createMbtilesPackage(externalPackagePath)
    const initial = createSettingsDraft(DEFAULT_APP_SETTINGS)
    initial.officialMaps.packages = [
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: appOwnedPackagePath,
      },
      {
        sourceType: 'mbtiles',
        mapId: 'official_discovery_topo',
        packagePath: externalPackagePath,
      },
    ]
    await store.saveAppSettings(initial)

    const next = createSettingsDraft(await store.loadAppSettings())
    next.officialMaps.packages = next.officialMaps.packages.filter(
      (mapPackage) => mapPackage.packagePath !== appOwnedPackagePath,
    )
    await store.saveAppSettings(next)

    await expect(access(appOwnedPackagePath)).rejects.toThrow()
    await expect(access(externalPackagePath)).resolves.toBeUndefined()
  })

  it('preserves an existing secret when saving non-secret settings', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const initial = createSettingsDraft(DEFAULT_APP_SETTINGS)
    initial.dataSource.providerType = 'traccar_http'
    initial.dataSource.baseUrl = 'https://kmrtsar.eu'
    initial.dataSource.email = 'sean'
    initial.dataSource.secretInput = 'first-secret'
    await store.saveAppSettings(initial)

    const loaded = await store.loadAppSettings()
    const next = createSettingsDraft(loaded)
    next.missionDefaults.autoSaveIntervalSeconds = 60
    await store.saveAppSettings(next)

    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toMatchObject({ password: 'first-secret' })
  })

  it('clears the current secret when requested', async () => {
    const store = await createStore({ backend: 'gnome_libsecret' })
    const initial = createSettingsDraft(DEFAULT_APP_SETTINGS)
    initial.dataSource.providerType = 'traccar_http'
    initial.dataSource.baseUrl = 'https://kmrtsar.eu'
    initial.dataSource.email = 'sean'
    initial.dataSource.secretInput = 'first-secret'
    await store.saveAppSettings(initial)

    const clearDraft = createSettingsDraft(await store.loadAppSettings())
    clearDraft.dataSource.clearSecret = true
    const saved = await store.saveAppSettings(clearDraft)

    expect(saved.dataSource.secretPresent).toBe(false)
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe('A provider secret is required before tracking can start.')
    expect(runtime.trackingDisabledCode).toBeUndefined()
  })

  it('persists a Traccar secret on Linux even when safeStorage would fall back to basic_text', async () => {
    // DON-177: local app-owned credential storage no longer depends on the OS
    // keyring, so a basic_text safeStorage backend must NOT block saving.
    const store = await createStore({ backend: 'basic_text', platform: 'linux' })
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'field-secret'

    const saved = await store.saveAppSettings(draft)

    expect(saved.dataSource.secretPresent).toBe(true)
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toMatchObject({ password: 'field-secret' })
  })

  it('clears the stored credential authoritatively so a legacy secrets.json cannot resurrect it', async () => {
    // DON-177: Clear must persist an authoritative "no secret" state, otherwise
    // the next boot would re-migrate from the still-present legacy secrets.json.
    const store = await createStore({ backend: 'gnome_libsecret', platform: 'darwin' })
    await seedLegacySecret(userDataPath!, 'basic', 'legacy-secret')
    // First boot migrates the legacy secret into the local credential file.
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )
    const migrated = await store.loadRuntimeBootstrapSettings(true)
    expect(migrated.trackingConfig).toMatchObject({ password: 'legacy-secret' })

    const clearDraft = createSettingsDraft(await store.loadAppSettings())
    clearDraft.dataSource.providerType = 'traccar_http'
    clearDraft.dataSource.baseUrl = 'https://kmrtsar.eu'
    clearDraft.dataSource.email = 'sean'
    clearDraft.dataSource.clearSecret = true
    const saved = await store.saveAppSettings(clearDraft)

    expect(saved.dataSource.secretPresent).toBe(false)
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe('A provider secret is required before tracking can start.')
    expect(runtime.trackingDisabledCode).toBeUndefined()
  })

  it('migrates a decryptable legacy secrets.json into the local credential file and leaves it intact', async () => {
    const store = await createStore({ backend: 'gnome_libsecret', platform: 'darwin' })
    await seedLegacySecret(userDataPath!, 'basic', 'legacy-secret')
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toEqual({
      baseUrl: 'https://kmrtsar.eu',
      email: 'sean',
      password: 'legacy-secret',
    })
    // Migration must remain coherent on every later startup, not only the
    // bootstrap that performed the migration.
    const restartedRuntime = await store.loadRuntimeBootstrapSettings(true)
    expect(restartedRuntime.trackingConfig).toEqual({
      baseUrl: 'https://kmrtsar.eu',
      email: 'sean',
      password: 'legacy-secret',
    })
    // New local credential file now holds the secret...
    const rawCredentials = await readFile(path.join(userDataPath!, 'credentials.json'), 'utf8')
    expect(rawCredentials).toContain('legacy-secret')
    // ...and the legacy secrets.json is left untouched (decision (a)).
    await expect(access(path.join(userDataPath!, 'secrets.json'))).resolves.toBeUndefined()
  })

  it('fails closed when credentials.json is corrupt instead of resurrecting a legacy secret', async () => {
    const store = await createStore({ backend: 'gnome_libsecret', platform: 'darwin' })
    await seedLegacySecret(userDataPath!, 'basic', 'stale-legacy-secret')
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )
    await writeFile(path.join(userDataPath!, 'credentials.json'), '{not-json', 'utf8')

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('could not be read')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  it('keeps the shell operable when the legacy credential file is corrupt', async () => {
    const store = await createStore({ backend: 'gnome_libsecret', platform: 'darwin' })
    await writeFile(path.join(userDataPath!, 'secrets.json'), '{not-json', 'utf8')
    await writeFile(
      path.join(userDataPath!, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('could not be read')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  it('fails closed when current generated credentials are missing instead of resurrecting a legacy secret', async () => {
    const store = await createStore({ backend: 'gnome_libsecret', platform: 'darwin' })
    await seedLegacySecret(userDataPath!, 'basic', 'stale-legacy-secret')
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'current-secret'
    await store.saveAppSettings(draft)
    await rm(path.join(userDataPath!, 'credentials.json'))

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toContain('do not match')
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
  })

  it('starts without tracking when only an undecryptable legacy secrets.json exists', async () => {
    const decryptString = vi.fn(() => 'must-not-run')
    const store = createElectronSettingsStore({
      userDataPath: (userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-electron-settings-'))),
      safeStorage: createMockSafeStorage('gnome_libsecret', decryptString),
      platform: 'linux',
    })
    // Legacy ciphertext present but undecryptable on this session (locked/changed keyring).
    await writeFile(
      path.join(userDataPath, 'secrets.json'),
      JSON.stringify({ basic: { encrypted: Buffer.from('stale-ciphertext', 'utf8').toString('base64') } }),
      'utf8',
    )
    await writeFile(
      path.join(userDataPath, 'settings.json'),
      JSON.stringify({
        dataSource: {
          providerType: 'traccar_http',
          baseUrl: 'https://kmrtsar.eu',
          authMode: 'basic',
          email: 'sean',
          autoConnect: true,
        },
      }),
      'utf8',
    )

    const runtime = await store.loadRuntimeBootstrapSettings(true)

    expect(runtime.trackingConfig).toBeNull()
    expect(runtime.trackingDisabledReason).toBe(
      'Stored Traccar credentials could not be decrypted. Re-enter the password or token in Settings.',
    )
    expect(runtime.trackingDisabledCode).toBe('tracking_credentials_unreadable')
    expect(decryptString).not.toHaveBeenCalled()
    // Migration must not delete or rewrite the legacy file (decision (a)).
    await expect(access(path.join(userDataPath, 'secrets.json'))).resolves.toBeUndefined()
  })

  it('lets the operator re-enter a credential after an undecryptable legacy secret, without keyring', async () => {
    const store = createElectronSettingsStore({
      userDataPath: (userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-electron-settings-'))),
      safeStorage: createBrokenSafeStorage(),
      platform: 'linux',
    })
    await writeFile(
      path.join(userDataPath, 'secrets.json'),
      JSON.stringify({ basic: { encrypted: Buffer.from('stale-ciphertext', 'utf8').toString('base64') } }),
      'utf8',
    )

    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.dataSource.providerType = 'traccar_http'
    draft.dataSource.baseUrl = 'https://kmrtsar.eu'
    draft.dataSource.email = 'sean'
    draft.dataSource.secretInput = 'replacement-secret'
    const saved = await store.saveAppSettings(draft)

    expect(saved.dataSource.secretPresent).toBe(true)
    const runtime = await store.loadRuntimeBootstrapSettings(true)
    expect(runtime.trackingConfig).toMatchObject({ password: 'replacement-secret' })
  })

  it('uses the encrypted secret from main when testing a connection without a new secret input', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.url === 'https://kmrtsar.eu/api/session') {
        return new Response(JSON.stringify({ id: 1 }), { status: 200 })
      }
      if (request.url === 'https://kmrtsar.eu/api/devices') {
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    const store = await createStore({ backend: 'gnome_libsecret', fetchFn })
    const initial = createSettingsDraft(DEFAULT_APP_SETTINGS)
    initial.dataSource.providerType = 'traccar_http'
    initial.dataSource.baseUrl = 'https://kmrtsar.eu'
    initial.dataSource.email = 'sean'
    initial.dataSource.secretInput = 'stored-secret'
    await store.saveAppSettings(initial)

    const testDraft = createSettingsDraft(await store.loadAppSettings())
    const result = await store.testTrackingConnection(testDraft)

    expect(result).toEqual({ ok: true, message: 'Connection successful.' })
    expect(fetchFn).toHaveBeenCalledWith(
      'https://kmrtsar.eu/api/session',
      expect.objectContaining({
        body: 'email=sean&password=stored-secret',
      }),
    )
  })

  describe('damaged settings.json [M-47]', () => {
    it.each([
      ['empty', ''],
      ['truncated', '{"dataSource":'],
      ['not an object', '[1,2,3]'],
      ['null', 'null'],
    ])('starts with tracking off and a visible notice when settings.json is %s, keeping the bad file', async (_label, contents) => {
      const store = await createStore({ backend: 'gnome_libsecret' })
      await writeFile(path.join(userDataPath!, 'settings.json'), contents, 'utf8')

      const runtime = await store.loadRuntimeBootstrapSettings(true)
      const settings = await store.loadAppSettings() as typeof DEFAULT_APP_SETTINGS & {
        readonly settingsRecoveryNotice?: string
      }

      expect(runtime.trackingConfig).toBeNull()
      expect(runtime.trackingDisabledReason).toContain('could not be read')
      expect(runtime.trackingDisabledReason).toContain('Traccar')
      expect(runtime.trackingDisabledCode).toBe('tracking_settings_unreadable')
      expect(settings.settingsRecoveryNotice).toContain('set them aside')
      expect(settings.settingsRecoveryNotice).toContain('settings.json.corrupt-')
      expect(settings.dataSource.providerType).toBe('none')
      const setAside = (await readdir(userDataPath!)).filter((name) => name.startsWith('settings.json.corrupt-'))
      expect(setAside).toHaveLength(1)
      expect(await readFile(path.join(userDataPath!, setAside[0]!), 'utf8')).toBe(contents)
    })

    it('keeps the notice on a fresh store until Settings are saved', async () => {
      const store = await createStore({ backend: 'gnome_libsecret' })
      await writeFile(path.join(userDataPath!, 'settings.json'), '{', 'utf8')
      await store.loadAppSettings()

      const restarted = createElectronSettingsStore({
        userDataPath: userDataPath!,
        safeStorage: createMockSafeStorage('gnome_libsecret'),
        platform: 'linux',
        decodeOfficialMapTile: decodeOpaqueTile,
      })
      const runtime = await restarted.loadRuntimeBootstrapSettings(true)

      expect(runtime.trackingDisabledCode).toBe('tracking_settings_unreadable')
    })

    it('lets Settings Save repair a damaged settings.json', async () => {
      const store = await createStore({ backend: 'gnome_libsecret' })
      await writeFile(path.join(userDataPath!, 'settings.json'), '{"dataSource":', 'utf8')
      const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
      draft.dataSource.providerType = 'traccar_http'
      draft.dataSource.baseUrl = 'https://kmrtsar.eu'
      draft.dataSource.email = 'sean'
      draft.dataSource.secretInput = 'field-secret'

      const saved = await store.saveAppSettings(draft) as typeof DEFAULT_APP_SETTINGS & {
        readonly settingsRecoveryNotice?: string
      }

      expect(saved.dataSource.baseUrl).toBe('https://kmrtsar.eu')
      expect(saved.settingsRecoveryNotice).toBeUndefined()
      const restarted = createElectronSettingsStore({
        userDataPath: userDataPath!,
        safeStorage: createMockSafeStorage('gnome_libsecret'),
        platform: 'linux',
        decodeOfficialMapTile: decodeOpaqueTile,
      })
      const reloaded = await restarted.loadAppSettings() as typeof DEFAULT_APP_SETTINGS & {
        readonly settingsRecoveryNotice?: string
      }
      expect(reloaded.dataSource.baseUrl).toBe('https://kmrtsar.eu')
      expect(reloaded.settingsRecoveryNotice).toBeUndefined()
      const runtime = await restarted.loadRuntimeBootstrapSettings(true)
      expect(runtime.trackingConfig).toEqual({
        baseUrl: 'https://kmrtsar.eu',
        email: 'sean',
        password: 'field-secret',
      })
      expect((await readdir(userDataPath!)).some((name) => name.startsWith('settings.json.corrupt-'))).toBe(true)
    })

    it('never sets aside a file that Save repaired while a stale reader was paused [DON-360]', async () => {
      const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
      const store = await createStore({ backend: 'gnome_libsecret' })
      const settingsPath = path.join(userDataPath!, 'settings.json')
      await writeFile(settingsPath, '{"dataSource":', 'utf8')
      const realReadFile = fsPromises.readFile.bind(fsPromises)
      let releaseStaleReader: () => void = () => undefined
      const staleReaderPaused = new Promise<void>((pausedResolve) => {
        let paused = false
        vi.spyOn(fsPromises, 'readFile').mockImplementation(async (...args: Parameters<typeof fsPromises.readFile>) => {
          const contents = await realReadFile(...args)
          if (!paused && String(args[0]) === settingsPath) {
            paused = true
            pausedResolve()
            await new Promise<void>((release) => { releaseStaleReader = release })
          }
          return contents
        })
      })
      const staleRead = store.loadAppSettings()
      await staleReaderPaused
      await store.loadAppSettings()
      const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
      draft.dataSource.providerType = 'traccar_http'
      draft.dataSource.baseUrl = 'https://kmrtsar.eu'
      draft.dataSource.email = 'sean'
      draft.dataSource.secretInput = 'field-secret'
      await store.saveAppSettings(draft)

      releaseStaleReader()
      await staleRead

      const persisted = JSON.parse(await readFile(settingsPath, 'utf8'))
      expect(persisted.dataSource.baseUrl).toBe('https://kmrtsar.eu')
      expect((await readdir(userDataPath!)).filter((name) => name.startsWith('settings.json.corrupt-')))
        .toHaveLength(1)
    })

    it('records the settings gap durably on Save instead of inventing roster history [DON-360]', async () => {
      const store = await createStore({ backend: 'gnome_libsecret' })
      const settingsPath = path.join(userDataPath!, 'settings.json')
      await writeFile(settingsPath, '{"missionDefaults":{"adminRoster":["Old"]},"adminRosterHistory":[', 'utf8')
      await store.loadAppSettings()
      const setAsideFileName = (await readdir(userDataPath!)).find((name) => name.startsWith('settings.json.corrupt-'))
      const first = createSettingsDraft(DEFAULT_APP_SETTINGS)
      first.missionDefaults.adminRoster = ['Alice']

      await store.saveAppSettings(first)
      const afterRepair = JSON.parse(await readFile(settingsPath, 'utf8'))

      expect(afterRepair.settingsRecoveries).toEqual([{
        recordedAt: expect.any(String),
        reason: 'settings_file_unreadable',
        setAsideFileName,
      }])
      expect(afterRepair.adminRosterHistory).toEqual([{
        recordedAt: expect.any(String),
        authority: 'trusted_local_settings',
        previous: null,
        previousUnknownReason: 'settings_file_unreadable',
        setAsideFileName,
        next: ['Alice'],
      }])

      const second = createSettingsDraft(DEFAULT_APP_SETTINGS)
      second.missionDefaults.adminRoster = ['Bob']
      const restarted = createElectronSettingsStore({
        userDataPath: userDataPath!,
        safeStorage: createMockSafeStorage('gnome_libsecret'),
        platform: 'linux',
        decodeOfficialMapTile: decodeOpaqueTile,
      })
      await restarted.saveAppSettings(second)
      const later = JSON.parse(await readFile(settingsPath, 'utf8'))
      expect(later.settingsRecoveries).toHaveLength(1)
      expect(later.adminRosterHistory).toHaveLength(2)
      expect(later.adminRosterHistory[1]).toEqual(expect.objectContaining({ previous: ['Alice'], next: ['Bob'] }))
    })

    it('logs setting a damaged file aside and its repair without the file contents [DON-360]', async () => {
      const runtimeLog = { append: vi.fn(async () => undefined) }
      const store = await createStore({ backend: 'gnome_libsecret', runtimeLog })
      await writeFile(path.join(userDataPath!, 'settings.json'), '{"dataSource":{"baseUrl":"https://secret-host.example"', 'utf8')

      await store.loadAppSettings()
      await store.saveAppSettings(createSettingsDraft(DEFAULT_APP_SETTINGS))

      expect(runtimeLog.append).toHaveBeenCalledWith({
        level: 'error',
        event: 'settings_file_set_aside',
        fields: { setAsideFileName: expect.stringMatching(/^settings\.json\.corrupt-/u), reason: 'settings_file_unreadable' },
      })
      expect(runtimeLog.append).toHaveBeenCalledWith({
        level: 'warn',
        event: 'settings_file_repaired',
        fields: { setAsideFileName: expect.stringMatching(/^settings\.json\.corrupt-/u) },
      })
      expect(JSON.stringify(runtimeLog.append.mock.calls)).not.toContain('secret-host')
    })

    it('logs when a damaged file cannot be set aside [DON-360]', async () => {
      const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
      const runtimeLog = { append: vi.fn(async () => undefined) }
      const store = await createStore({ backend: 'gnome_libsecret', runtimeLog })
      await writeFile(path.join(userDataPath!, 'settings.json'), '{', 'utf8')
      vi.spyOn(fsPromises, 'rename').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))

      await expect(store.loadAppSettings()).rejects.toThrow('could not be set aside')
      expect(runtimeLog.append).toHaveBeenCalledWith({
        level: 'error',
        event: 'settings_file_set_aside_failed',
        fields: { code: 'EACCES' },
      })
    })

    it('still fails loudly when settings.json cannot be read at all', async () => {
      const store = await createStore({ backend: 'gnome_libsecret' })
      await mkdir(path.join(userDataPath!, 'settings.json'))

      await expect(store.loadRuntimeBootstrapSettings(true)).rejects.toThrow()
    })

    it('fsyncs the settings file before renaming it and the folder after', async () => {
      const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
      const store = await createStore({ backend: 'gnome_libsecret' })
      const events: string[] = []
      const realOpen = fsPromises.open.bind(fsPromises)
      const realRename = fsPromises.rename.bind(fsPromises)
      vi.spyOn(fsPromises, 'open').mockImplementation(async (...args: Parameters<typeof fsPromises.open>) => {
        const handle = await realOpen(...args)
        const target = String(args[0])
        const realSync = handle.sync.bind(handle)
        handle.sync = async () => {
          events.push(`sync:${target === userDataPath ? 'dir' : path.basename(target).split('.').slice(0, 2).join('.')}`)
          return realSync()
        }
        return handle
      })
      vi.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
        events.push(`rename:${path.basename(String(to))}`)
        return realRename(from, to)
      })
      const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
      draft.missionDefaults.autoRefreshIntervalSeconds = 45

      await store.saveAppSettings(draft)

      const settingsEvents = events.slice(events.indexOf('sync:settings.json'))
      expect(settingsEvents.slice(0, 3)).toEqual(['sync:settings.json', 'rename:settings.json', 'sync:dir'])
    })
  })

  async function createStore(options: {
    readonly backend: string
    readonly platform?: NodeJS.Platform
    readonly fetchFn?: typeof fetch
    readonly now?: () => Date
    readonly decryptString?: (encrypted: Buffer) => string
    readonly decodeOfficialMapTile?: (bytes: Uint8Array, format: string) => boolean | Promise<boolean>
    readonly runtimeLog?: { append: (entry: unknown) => Promise<unknown> }
  }): Promise<ElectronSettingsStore> {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-electron-settings-'))
    return createElectronSettingsStore({
      userDataPath,
      safeStorage: createMockSafeStorage(options.backend, options.decryptString),
      fetchFn: options.fetchFn,
      platform: options.platform ?? 'linux',
      now: options.now,
      // Existing settings tests use the deterministic opaque PNG fixture below;
      // keep the native-image boundary explicit while the freshness tests cover
      // malformed and replacement lifecycle behavior.
      decodeOfficialMapTile: options.decodeOfficialMapTile ?? decodeOpaqueTile,
      runtimeLog: options.runtimeLog,
    } as Parameters<typeof createElectronSettingsStore>[0])
  }
})

function createMbtilesPackage(packagePath: string): void {
  const db = new Database(packagePath)
  try {
    db.exec(`
      CREATE TABLE metadata (name TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE tiles (
        zoom_level INTEGER NOT NULL,
        tile_column INTEGER NOT NULL,
        tile_row INTEGER NOT NULL,
        tile_data BLOB NOT NULL
      );
    `)
    const insertMetadata = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)')
    insertMetadata.run('name', 'Reeks standard 60km z16')
    insertMetadata.run('format', 'png')
    insertMetadata.run('bounds', '-10.25,51.85,-9.45,52.35')
    insertMetadata.run('minzoom', '9')
    insertMetadata.run('maxzoom', '16')
    const insertTile = db.prepare(
      'INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)',
    )
    insertTile.run(9, 246, 166, NO_COVERAGE_TILE_BYTES)
    insertTile.run(16, 31514, 21318, NO_COVERAGE_TILE_BYTES)
  } finally {
    db.close()
  }
}

/** Creates a structurally valid package whose required format metadata is missing. */
function createMalformedMbtilesPackage(packagePath: string): void {
  const db = new Database(packagePath)
  try {
    db.exec(`
      CREATE TABLE metadata (name TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE tiles (
        zoom_level INTEGER NOT NULL,
        tile_column INTEGER NOT NULL,
        tile_row INTEGER NOT NULL,
        tile_data BLOB NOT NULL
      );
    `)
    const insertMetadata = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)')
    insertMetadata.run('bounds', '-10.25,51.85,-9.45,52.35')
    insertMetadata.run('minzoom', '12')
    insertMetadata.run('maxzoom', '12')
    db.prepare(
      'INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)',
    ).run(12, 1935, 2743, Buffer.from('tile'))
  } finally {
    db.close()
  }
}

/** Uses the production decoder against a deterministic opaque native-image seam. */
function decodeOpaqueTile(bytes: Uint8Array, format: string): boolean {
  return decodeOfficialMapTile(bytes, format, createOpaqueNativeImage())
}

/** Supplies the narrow native-image shape needed by the Node settings tests. */
function createOpaqueNativeImage(): NativeImageApi {
  return {
    createFromBuffer: () => ({
      getSize: () => ({ width: 256, height: 256 }),
      isEmpty: () => false,
      toBitmap: () => {
        const bitmap = Buffer.alloc(256 * 256 * 4)
        for (let offset = 3; offset < bitmap.length; offset += 4) bitmap[offset] = 0xff
        return bitmap
      },
    }),
  }
}

type NativeImageApi = {
  readonly createFromBuffer: (bytes: Buffer) => {
    readonly getSize: () => { readonly width: number; readonly height: number }
    readonly isEmpty: () => boolean
    readonly toBitmap: () => Buffer
  }
}

function createMockSafeStorage(
  backend: string,
  decryptString?: (encrypted: Buffer) => string,
): MockSafeStorage {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: (plainText) => Buffer.from(`encrypted:${plainText}`, 'utf8'),
    decryptString: decryptString ?? ((encrypted) =>
      encrypted.toString('utf8').replace(/^encrypted:/, '')),
  }
}

/**
 * safeStorage stand-in whose decrypt always throws — models a locked/changed
 * Linux login keyring or copied profile state, exactly the field failure mode.
 */
function createBrokenSafeStorage(): MockSafeStorage {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (plainText) => Buffer.from(`encrypted:${plainText}`, 'utf8'),
    decryptString: () => {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
    },
  }
}

/**
 * Writes a legacy beta.5-style secrets.json entry whose ciphertext decrypts
 * under the default mock safeStorage (`encrypted:<value>` round-trip).
 */
async function seedLegacySecret(
  targetUserDataPath: string,
  authMode: 'basic' | 'bearer',
  secret: string,
): Promise<void> {
  const encrypted = Buffer.from(`encrypted:${secret}`, 'utf8').toString('base64')
  await writeFile(
    path.join(targetUserDataPath, 'secrets.json'),
    JSON.stringify({ [authMode]: { encrypted } }),
    'utf8',
  )
}
