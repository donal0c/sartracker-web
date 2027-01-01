import { invoke } from '@tauri-apps/api/core'
import {
  changesTrackingServer, LOGIN_DESTINATION_MESSAGE, reusesLoginElsewhere, SERVER_LOCK_MESSAGE, trackingServerKey,
} from '../../../shared/tracking-server.mjs'
import { useMissionStore } from '../../features/mission/mission-store'
import { useSettingsApplyStore } from '../../features/settings/settings-apply-store'

import { isTauriRuntimeAvailable } from '../../lib/tauri-runtime'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'
import {
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type AppSettingsDraft,
  type RuntimeBootstrapSettings,
  type TrackingAuthMode,
} from '../../features/settings/settings-types'
import {
  HOSTED_TRACCAR_HTTPS_BASE_URL,
  getHostedTraccarBaseUrlError,
  normalizeWeatherLinks,
  type SettingsValidationContext,
} from '../../features/settings/settings-validation'
import { createElectronTraccarFetch } from '../traccar-http/electron-traccar-fetch'

const BROWSER_SETTINGS_STORAGE_KEY = 'sartracker:browser-settings'
/** The one login typed in this tab, with the only server it may be sent to. */
let browserLogin: { readonly server: string | null; readonly authMode: TrackingAuthMode; readonly secret: string } | null = null
let tauriSaveTail = Promise.resolve()

type TestConnectionResult = {
  readonly ok: boolean
  readonly message: string
}

/**
 * Loads the persisted app settings, using a browser fallback for validation runs.
 */
export async function loadAppSettings(): Promise<AppSettings> {
  if (isTauriRuntimeAvailable()) {
    return invoke<AppSettings>('load_app_settings')
  }

  if (isElectronRuntimeAvailable()) {
    return getElectronSettingsBridge().loadAppSettings()
  }

  return readBrowserSettings()
}

/**
 * Saves the app settings and secret updates, using a browser fallback for validation runs.
 */
export async function saveAppSettings(input: AppSettingsDraft): Promise<AppSettings> {
  if (isTauriRuntimeAvailable()) {
    const save = tauriSaveTail.then(async () => {
      const previous = await loadAppSettings()
      if (useMissionStore.getState().phase !== 'idle' &&
        changesTrackingServer(previous.dataSource.baseUrl, input.dataSource.baseUrl)) {
        throw new Error(SERVER_LOCK_MESSAGE)
      }
      assertLoginDestination(previous, input)
      return notifySettingsUpdated(await invoke<AppSettings>('save_app_settings', { input }))
    })
    tauriSaveTail = save.then(() => undefined, () => undefined)
    return save
  }

  if (isElectronRuntimeAvailable()) {
    return notifySettingsUpdated(await getElectronSettingsBridge().saveAppSettings(input))
  }

  // Keep the browser read and write synchronous so a stale draft cannot
  // replace an address another save has just configured.
  if (useMissionStore.getState().phase !== 'idle' &&
    changesTrackingServer(readBrowserSettings().dataSource.baseUrl, input.dataSource.baseUrl)) {
    throw new Error(SERVER_LOCK_MESSAGE)
  }
  assertLoginDestination(readBrowserSettings(), input)
  const next = toBrowserSettings(input)
  // Storage can refuse. The login changes only once its server is stored.
  window.localStorage.setItem(BROWSER_SETTINGS_STORAGE_KEY, JSON.stringify(withoutBrowserSecretState(next)))
  updateBrowserSecret(input)
  return notifySettingsUpdated(next)
}

/**
 * Saves weather links only. This never needs the settings passphrase, and the
 * desktop app reads nothing else from it [DON-219].
 */
export async function saveOrdinarySettings({ weather }: Pick<AppSettingsDraft, 'weather'>): Promise<AppSettings> {
  const save = window.sartrackerElectron?.saveOrdinarySettings
  if (save === undefined) throw new Error('Weather links can only be saved separately in the desktop app.')
  return notifySettingsUpdated(await save({ weather }))
}

/**
 * Tests the current provider settings without requiring a save first.
 */
export async function testTrackingConnection(input: AppSettingsDraft): Promise<TestConnectionResult> {
  if (isTauriRuntimeAvailable()) {
    assertLoginDestination(await loadAppSettings(), input)
    return invoke<TestConnectionResult>('test_tracking_connection', { input })
  }

  if (input.dataSource.providerType !== 'traccar_http') {
    return { ok: false, message: 'Select the Traccar HTTP provider first.' }
  }

  if (input.dataSource.baseUrl.trim() === '') {
    return { ok: false, message: 'Enter a Traccar base URL first.' }
  }

  if (isElectronRuntimeAvailable()) {
    const bridge = getElectronSettingsBridge()
    if (bridge.testTrackingConnection !== undefined) {
      return bridge.testTrackingConnection(input)
    }
  }

  const hostedUrlError = getHostedTraccarBaseUrlError(
    input.dataSource.baseUrl,
    createBrowserSettingsValidationContext(),
  )
  if (hostedUrlError !== undefined) {
    return { ok: false, message: hostedUrlError }
  }

  if (reusesSavedLogin(readBrowserSettings(), input)) return { ok: false, message: LOGIN_DESTINATION_MESSAGE }

  const secret = resolveBrowserSecret(input)
  if (secret === null) {
    return { ok: false, message: 'A provider secret is required before testing the connection.' }
  }

  return testBrowserTrackingConnection(input, secret)
}

/**
 * Loads the runtime bootstrap settings used by autosave and tracking startup/reload.
 */
export async function loadRuntimeBootstrapSettings(
  forceConnect = false,
): Promise<RuntimeBootstrapSettings> {
  if (isTauriRuntimeAvailable()) {
    return invoke<RuntimeBootstrapSettings>('load_runtime_bootstrap_settings', { forceConnect })
  }

  if (isElectronRuntimeAvailable()) {
    return getElectronSettingsBridge().loadRuntimeBootstrapSettings(forceConnect)
  }

  const settings = readBrowserSettings()
  const secret = browserSecretFor(settings.dataSource) ?? undefined
  const hostedUrlError = getHostedTraccarBaseUrlError(
    settings.dataSource.baseUrl,
    createBrowserSettingsValidationContext(),
  )
  const trackingDisabledReason = resolveBrowserTrackingDisabledReason({
    settings,
    secretPresent: secret !== undefined,
    hostedUrlError,
    forceConnect,
  })
  const shouldConnect =
    settings.dataSource.providerType === 'traccar_http' &&
    (forceConnect || settings.dataSource.autoConnect) &&
    settings.missionDefaults.autoRefreshEnabled &&
    secret !== undefined &&
    hostedUrlError === undefined

  return {
    autosaveEnabled: settings.missionDefaults.autoSaveEnabled,
    autosaveIntervalMs: settings.missionDefaults.autoSaveIntervalSeconds * 1000,
    trackingPollIntervalMs: settings.missionDefaults.autoRefreshIntervalSeconds * 1000,
    trackingCacheEnabled: settings.dataSource.trackingCacheEnabled,
    stationaryAttentionConfig: {
      heartbeatWindowMs: (settings.missionDefaults.stationaryAttentionHeartbeatMinutes ?? 20) * 60_000,
      heartbeatToleranceMs:
        (settings.missionDefaults.stationaryAttentionHeartbeatMinutes ?? 20) * 60_000 * 0.1,
      movementFloorM: settings.missionDefaults.stationaryAttentionMovementFloorM ?? 15,
      accuracyFactor: settings.missionDefaults.stationaryAttentionAccuracyFactor ?? 2,
      outlierRejectM: settings.missionDefaults.stationaryAttentionOutlierRejectM ?? 500,
    },
    trackingConfig:
      shouldConnect
        ? {
            baseUrl: settings.dataSource.baseUrl,
            ...(settings.dataSource.authMode === 'basic'
              ? {
                  email: settings.dataSource.email,
                  password: secret,
                }
              : { token: secret }),
          }
        : null,
    ...(trackingDisabledReason !== undefined ? { trackingDisabledReason } : {}),
  }
}

function resolveBrowserTrackingDisabledReason(input: {
  readonly settings: AppSettings
  readonly secretPresent: boolean
  readonly hostedUrlError: string | undefined
  readonly forceConnect: boolean
}): string | undefined {
  if (input.settings.dataSource.providerType !== 'traccar_http') {
    return 'Tracking is not configured.'
  }

  if (input.hostedUrlError !== undefined) {
    return input.hostedUrlError
  }

  if (!input.settings.missionDefaults.autoRefreshEnabled) {
    return 'Tracking auto-refresh is disabled in Settings.'
  }

  if (!input.secretPresent) {
    return 'Browser testing does not persist Traccar passwords. Re-enter the password and Save, Connect & Close to reconnect.'
  }

  if (!input.forceConnect && !input.settings.dataSource.autoConnect) {
    return 'Tracking auto-connect is off. Use Save, Connect & Close to start live tracking.'
  }

  return undefined
}

function notifySettingsUpdated(settings: AppSettings): AppSettings {
  useSettingsApplyStore.getState().recordSavedServer(settings.dataSource.baseUrl)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('sartracker:settings-updated'))
  }
  return settings
}

function createBrowserSettingsValidationContext(): SettingsValidationContext | undefined {
  if (typeof window === 'undefined' || window.location.protocol !== 'https:') {
    return undefined
  }

  return {
    hostedBrowserMode: true,
    hostedRecommendedBaseUrl: HOSTED_TRACCAR_HTTPS_BASE_URL,
  }
}

function readBrowserSettings(): AppSettings {
  if (typeof window === 'undefined') {
    return DEFAULT_APP_SETTINGS
  }

  try {
    const raw = window.localStorage.getItem(BROWSER_SETTINGS_STORAGE_KEY)
    if (raw === null) {
      return DEFAULT_APP_SETTINGS
    }

    const parsed = JSON.parse(raw) as AppSettings
    return {
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        ...withoutRetiredMissionRoots(parsed.missionDefaults),
      },
      dataSource: {
        ...DEFAULT_APP_SETTINGS.dataSource,
        ...parsed.dataSource,
        secretPresent: browserSecretFor({ ...DEFAULT_APP_SETTINGS.dataSource, ...parsed.dataSource }) !== null,
      },
      officialMaps: {
        ...DEFAULT_APP_SETTINGS.officialMaps,
        ...parsed.officialMaps,
        availableSources: Array.isArray(parsed.officialMaps?.availableSources)
          ? parsed.officialMaps.availableSources
          : DEFAULT_APP_SETTINGS.officialMaps.availableSources,
        packages: Array.isArray(parsed.officialMaps?.packages)
          ? parsed.officialMaps.packages
          : DEFAULT_APP_SETTINGS.officialMaps.packages,
      },
      weather: {
        ...DEFAULT_APP_SETTINGS.weather,
        ...parsed.weather,
        links: normalizeWeatherLinks(parsed.weather?.links ?? []),
      },
      advanced: {
        ...DEFAULT_APP_SETTINGS.advanced,
        ...parsed.advanced,
      },
    }
  } catch {
    return DEFAULT_APP_SETTINGS
  }
}

/** Drops the retired mission root settings, which older saved settings may still hold [audit B10]. */
function withoutRetiredMissionRoots(saved: AppSettings['missionDefaults']): AppSettings['missionDefaults'] {
  const retired = new Set(['primaryMissionRoot', 'backupMissionRoot'])
  return Object.fromEntries(
    Object.entries(saved ?? {}).filter(([key]) => !retired.has(key)),
  ) as AppSettings['missionDefaults']
}

function getElectronSettingsBridge() {
  const bridge = window.sartrackerElectron
  if (bridge === undefined) {
    throw new Error('Electron settings bridge is not available.')
  }
  return bridge
}

function toBrowserSettings(input: AppSettingsDraft): AppSettings {
  const replayEnabled =
    input.dataSource.providerType === 'traccar_http' && input.dataSource.replayEnabled
  const secret = resolveBrowserSecret(input)

  return {
    missionDefaults: withoutRetiredMissionRoots(input.missionDefaults),
    dataSource: {
      providerType: input.dataSource.providerType,
      baseUrl: input.dataSource.baseUrl,
      authMode: input.dataSource.authMode,
      email: input.dataSource.email,
      autoConnect: input.dataSource.autoConnect,
      trackingCacheEnabled: input.dataSource.trackingCacheEnabled,
      replayEnabled,
      replayStart: replayEnabled ? input.dataSource.replayStart : '',
      replayDurationHours: input.dataSource.replayDurationHours,
      secretPresent: secret !== null,
    },
    officialMaps: input.officialMaps,
    weather: {
      links: normalizeWeatherLinks(input.weather.links),
    },
    advanced: DEFAULT_APP_SETTINGS.advanced,
  }
}

/** The browser and legacy desktop stores follow the same rule as Electron main [DON-219]. */
function reusesSavedLogin(saved: AppSettings, input: AppSettingsDraft): boolean {
  return (saved.dataSource.secretPresent || input.dataSource.secretPresent || browserLogin !== null)
    && reusesLoginElsewhere(saved.dataSource.baseUrl, input.dataSource)
}

function assertLoginDestination(saved: AppSettings, input: AppSettingsDraft): void {
  if (reusesSavedLogin(saved, input)) throw new Error(LOGIN_DESTINATION_MESSAGE)
}

/** The login typed in this tab, if it belongs to exactly this server and sign-in type. */
function browserSecretFor({ baseUrl, authMode }: Pick<AppSettings['dataSource'], 'baseUrl' | 'authMode'>): string | null {
  return browserLogin?.authMode === authMode && browserLogin.server === trackingServerKey(baseUrl) ? browserLogin.secret : null
}

/** Keeps one login at most, like Electron, so none outlives the server it was typed for. */
function updateBrowserSecret(input: AppSettingsDraft): void {
  const nextSecret = input.dataSource.secretInput.trim()
  if (!input.dataSource.clearSecret && nextSecret === '') return
  const { baseUrl, authMode } = input.dataSource
  browserLogin = input.dataSource.clearSecret ? null : { server: trackingServerKey(baseUrl), authMode, secret: nextSecret }
}

function resolveBrowserSecret(input: AppSettingsDraft): string | null {
  if (input.dataSource.clearSecret) {
    return null
  }

  const nextSecret = input.dataSource.secretInput.trim()
  if (nextSecret !== '') {
    return nextSecret
  }

  return browserSecretFor(input.dataSource)
}

function withoutBrowserSecretState(settings: AppSettings): AppSettings {
  return {
    ...settings,
    dataSource: {
      ...settings.dataSource,
      secretPresent: false,
    },
  }
}

async function testBrowserTrackingConnection(
  input: AppSettingsDraft,
  secret: string,
): Promise<TestConnectionResult> {
  const baseUrl = input.dataSource.baseUrl.trim().replace(/\/+$/, '')
  const fetchFn = isElectronRuntimeAvailable()
    ? createElectronTraccarFetch({ timeoutMs: 10_000 })
    : window.fetch.bind(window)

  if (input.dataSource.authMode === 'basic') {
    const sessionResponse = await fetchFn(`${baseUrl}/api/session`, {
      method: 'POST',
      // A redirected form post would repeat the password at the new address.
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        email: input.dataSource.email.trim(),
        password: secret,
      }).toString(),
    })

    if (!sessionResponse.ok) {
      return { ok: false, message: `Authentication failed: ${sessionResponse.status}` }
    }

    const devicesResponse = await fetchFn(`${baseUrl}/api/devices`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${window.btoa(`${input.dataSource.email.trim()}:${secret}`)}`,
      },
    })

    return {
      ok: devicesResponse.ok,
      message: devicesResponse.ok
        ? 'Connection successful.'
        : `Device fetch failed: ${devicesResponse.status}`,
    }
  }

  const devicesResponse = await fetchFn(`${baseUrl}/api/devices`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${secret}`,
    },
  })

  return {
    ok: devicesResponse.ok,
    message: devicesResponse.ok
      ? 'Connection successful.'
      : `Device fetch failed: ${devicesResponse.status}`,
  }
}
