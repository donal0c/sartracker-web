const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const {
  changesTrackingServer, includesCredentials, LOGIN_DESTINATION_MESSAGE, reusesLoginElsewhere, SERVER_LOCK_MESSAGE,
} = require('../shared/tracking-server.mjs')

const { syncDirectoryDurably, writeFileDurably } = require('./durable-file.cjs')
const { isPackageIdentityCurrent, packageReuseFailure } = require('./official-map-package.cjs')
const { inspectOfficialMapPackageInWorker } = require('./official-map-package-inspector.cjs')
const { decodeOfficialMapTile } = require('./official-map-tile-decoder.cjs')
const { createMapInstaller } = require('./official-map-install.cjs')
const { fetchFromSameServer } = require('./traccar-fetch.cjs')
const { createTemporaryTrackingLogin } = require('./temporary-tracking-login.cjs')

const SETTINGS_FILE_NAME = 'settings.json'
// A damaged settings.json is renamed to settings.json.corrupt-<timestamp> and
// kept, never deleted, so what was lost stays inspectable [M-47].
const SETTINGS_RECOVERY_REASON = 'settings_file_unreadable'
const SETTINGS_UNREADABLE_MESSAGE =
  'Saved settings could not be read, so SAR Tracker set them aside and started with default settings. Tracking is off until you re-enter the Traccar settings (and any rosters or maps you rely on) in Settings and press Save.'
// Legacy keyring-encrypted secret file (beta.5 and earlier). Read-only now:
// kept for one-time migration into the app-owned local credential file, never
// written or deleted by this store (DON-177 migration decision (a)).
const LEGACY_SECRETS_FILE_NAME = 'secrets.json'
// App-owned local credential file (DON-177). Plaintext on a trusted team
// machine, written with best-effort 0600 permissions. Presence of an authMode
// entry is authoritative: it suppresses legacy migration so clearing a secret
// cannot be resurrected from an old secrets.json on the next boot.
const CREDENTIALS_FILE_NAME = 'credentials.json'
const CREDENTIALS_FILE_VERSION = 2
const CREDENTIAL_FILE_MODE = 0o600
const UNDECRYPTABLE_SECRET_MESSAGE =
  'Stored Traccar credentials could not be decrypted. Re-enter the password or token in Settings.'
const UNREADABLE_CREDENTIAL_MESSAGE =
  'Stored Traccar credentials could not be read. Tracking is disabled; check the local profile permissions and re-enter the password or token in Settings.'
const MISMATCHED_CREDENTIAL_MESSAGE =
  'Stored Traccar credentials do not match the saved provider settings. Tracking is disabled; re-enter the password or token in Settings.'
const DAMAGED_CREDENTIAL_MESSAGE =
  'Stored Traccar credentials are damaged. Tracking is disabled; re-enter the password or token in Settings.'
const DEFAULT_GROUP_URL_ERROR =
  "The team default group's server address is not a valid http or https URL. Choose the team default again in Settings."
const PROVIDER_URL_CREDENTIALS_ERROR =
  'Provider URL must not include embedded credentials. Enter credentials in the authentication fields.'
const MAX_PROTECTED_CHANGES = 1_000
const TEMPORARY_LOGIN_TIMEOUT_MS = 15_000
const DEFAULT_INTERVAL_SECONDS = 30
const MIN_INTERVAL_SECONDS = 5
const MAX_INTERVAL_SECONDS = 3600
const MAX_OFFICIAL_MAP_ERROR_MESSAGE_LENGTH = 256
const SAFE_OFFICIAL_MAP_ERROR_MESSAGE = /^Official map package [A-Za-z0-9 .,'()\-]+\.$/u

const DEFAULT_APP_SETTINGS = Object.freeze({
  missionDefaults: Object.freeze({
    autoRefreshEnabled: true,
    autoRefreshIntervalSeconds: 30,
    autoSaveEnabled: true,
    autoSaveIntervalSeconds: 30,
    coordinatorRoster: Object.freeze([]),
    adminRoster: Object.freeze([]),
    stationaryAttentionHeartbeatMinutes: 20,
    stationaryAttentionMovementFloorM: 15,
    stationaryAttentionAccuracyFactor: 2,
    stationaryAttentionOutlierRejectM: 500,
    defaultParticipantGroup: null,
  }),
  dataSource: Object.freeze({
    providerType: 'none',
    baseUrl: '',
    authMode: 'basic',
    email: '',
    autoConnect: true,
    trackingCacheEnabled: true,
    replayEnabled: false,
    replayStart: '',
    replayDurationHours: 4,
    secretPresent: false,
  }),
  officialMaps: Object.freeze({
    sourceType: 'none',
    sourcePath: '',
    status: 'not_configured',
    username: '',
    availableSources: Object.freeze([]),
    serviceCount: 0,
    message: 'Official maps are not configured.',
    packages: Object.freeze([]),
  }),
  weather: Object.freeze({
    links: Object.freeze([]),
  }),
  advanced: Object.freeze({
    repairLayerStructureAvailable: false,
  }),
})

/**
 * Creates the Electron main-process settings store.
 */
function createElectronSettingsStore(options) {
  const userDataPath = options.userDataPath
  const settingsPath = path.join(userDataPath, SETTINGS_FILE_NAME)
  const legacySecretsPath = path.join(userDataPath, LEGACY_SECRETS_FILE_NAME)
  const credentialsPath = path.join(userDataPath, CREDENTIALS_FILE_NAME)
  const safeStorage = options.safeStorage
  const sendOnce = (url, init) => (options.fetchFn ?? fetch)(url, init)
  const platform = options.platform ?? process.platform
  const now = options.now ?? (() => new Date())
  const decodeTile = options.decodeOfficialMapTile ?? decodeOfficialMapTile
  const runtimeLog = options.runtimeLog
  let saveTail = Promise.resolve()
  const mapInstaller = createMapInstaller({
    userDataPath, decodeTile, now, statfs: options.statfs,
    getActiveMission: options.getActiveMission,
    withSavedMaps: (operation) => runExclusive(async () => {
      const saved = await readPersisted(true)
      if (saved.settingsRecovery) throw new Error('Official map package recovery needs repaired settings. Save settings first.')
      return operation(saved.officialMaps.packages)
    }),
  })

  const temporaryLogin = createTemporaryTrackingLogin({
    readSaved: async () => {
      const settings = await readPersisted()
      return { settings, secret: await readSecret(settings.dataSource.authMode, settings.credentialGeneration) }
    },
    tryLogin: async (dataSource, secret, beforeSend) => {
      try {
        const result = await testTraccarConnection(dataSource, secret, {
          signal: AbortSignal.timeout(TEMPORARY_LOGIN_TIMEOUT_MS), beforeSend,
        })
        return result.ok ? 'ok' : result.refused ? 'refused' : 'unreachable'
      } catch {
        return 'unreachable'
      }
    },
    isSearchRunning: async () => await options.getActiveMission() !== null,
  })

  return {
    temporaryLogin,
    mapInstaller,
    loadAppSettings: () => loadAppSettings(),
    saveAppSettings,
    saveOrdinarySettings,
    loadRuntimeBootstrapSettings,
    testTrackingConnection,
  }

  /**
   * Runs a task in the same queue as Save, so setting a damaged file aside can
   * never interleave with a Save that is repairing it [DON-360].
   */
  function runExclusive(task) {
    const operation = saveTail.then(task)
    saveTail = operation.catch(() => undefined)
    return operation
  }

  /**
   * Reads and normalizes settings.json. A damaged file is set aside only while
   * holding the Save queue, after reading it again there.
   *
   * @param {boolean} [holdsQueue] true when called from inside the Save queue
   */
  async function readPersisted(holdsQueue = false) {
    const file = await readSettingsFile(settingsPath)
    if (file.state === 'ok') return normalizePersistedSettings(file.parsed, null)
    if (file.state === 'missing') {
      return normalizePersistedSettings({}, await findSetAsideSettings(settingsPath))
    }
    return holdsQueue ? recoverDamagedSettings() : runExclusive(recoverDamagedSettings)
  }

  /**
   * Sets a damaged settings.json aside. Must run inside the Save queue: it reads
   * the file again first, because a Save may have repaired it, or another
   * reader set it aside, since the caller saw it damaged [DON-360].
   */
  async function recoverDamagedSettings() {
    const file = await readSettingsFile(settingsPath)
    if (file.state === 'ok') return normalizePersistedSettings(file.parsed, null)
    if (file.state === 'missing') {
      return normalizePersistedSettings({}, await findSetAsideSettings(settingsPath))
    }
    let settingsRecovery
    try {
      settingsRecovery = await setAsideDamagedSettings(settingsPath, now)
    } catch (error) {
      logSettingsEvent({
        level: 'error',
        event: 'settings_file_set_aside_failed',
        fields: { code: error?.cause?.code ?? error?.code ?? 'unknown' },
      })
      throw error
    }
    logSettingsEvent({
      level: 'error',
      event: 'settings_file_set_aside',
      fields: { setAsideFileName: settingsRecovery.setAsideFileName, reason: SETTINGS_RECOVERY_REASON },
    })
    return normalizePersistedSettings({}, settingsRecovery)
  }

  /** Records a settings recovery decision in the runtime log; never includes settings contents. */
  function logSettingsEvent(entry) {
    if (runtimeLog === undefined || runtimeLog === null) return
    void Promise.resolve()
      .then(() => runtimeLog.append(entry))
      .catch(() => undefined)
  }

  /** @param {boolean} [holdsQueue] true inside the Save queue, which must never wait for itself */
  async function loadAppSettings(holdsQueue = false) {
    const persisted = await readPersisted(holdsQueue)
    persisted.officialMaps.packages = persisted.officialMaps.packages.map(revalidateOfficialMapPackage)
    return toView(
      persisted,
      await hasSecret(persisted.dataSource.authMode, persisted.credentialGeneration),
    )
  }

  /** Serializes atomic settings replacements so roster history cannot be lost by concurrent saves. */
  function saveAppSettings(input, options = {}) {
    return runExclusive(() => persistAppSettings(input, options))
  }

  /**
   * Saves the one part of settings that never needs the passphrase. Nothing
   * else in the request is read, so an old form cannot carry a protected value
   * in with it [DON-219].
   */
  function saveOrdinarySettings(input) {
    if (!Array.isArray(input?.weather?.links)) return Promise.reject(new Error('Weather links are invalid.'))
    return runExclusive(async () => saveWeather(await readPersisted(true), input.weather))
  }

  /** Persists a settings revision and its local roster provenance in the same atomic file. */
  async function persistAppSettings(input, options) {
    // A damaged file reads as defaults (already set aside), so Save repairs it [M-47].
    const previous = await readPersisted(true)
    const existingSecretPresent = await hasSecret(
      input.dataSource.authMode,
      previous.credentialGeneration,
    )
    validateSettingsDraft(input, existingSecretPresent)
    await assertLoginDestination(previous.dataSource.baseUrl, input.dataSource)
    if (previous.settingsRecovery !== null && changesOnlyWeather(previous, input)) {
      return saveWeather(previous, input.weather)
    }
    const sourceMetadata = await readOfficialMapSourceMetadata(input.officialMaps)

    const persist = async () => {
      const candidate = mapInstaller.candidateFor(
        readOfficialMapPackageKeys(input.officialMaps?.packages), previous.officialMaps.packages,
      )
      // A late map identity or space check can still fail at settings rename.
      // A separate credential generation cannot be rolled back by that rename.
      if (candidate && (input.dataSource.clearSecret || readOptionalString(input.dataSource.secretInput).trim())) {
        throw new Error('Save tracking login changes separately. Remove the pending map, save, then add the map again.')
      }
      await mapInstaller.prepare(candidate, previous.officialMaps.packages)
      const requestedMaps = candidate ? {
        ...input.officialMaps,
        // The proxy uses the first matching tile. Preserve independent
        // registrations without letting an older file shadow this update.
        packages: [candidate, ...input.officialMaps.packages.filter((item) =>
          !mapInstaller.replaces(candidate, item) && item?.packagePath !== candidate.packagePath)],
      } : input.officialMaps
      const next = {
        missionDefaults: normalizeMissionDefaults(input.missionDefaults),
        dataSource: normalizeDataSource(input.dataSource),
        officialMaps: await normalizeOfficialMaps(
          requestedMaps,
          now,
          decodeTile,
          candidate ? { packages: [candidate, ...previous.officialMaps.packages] } : previous.officialMaps,
          sourceMetadata,
        ),
        weather: normalizeWeather(input.weather),
      }
      // After damaged settings were set aside, the earlier roster and its
      // history are unknown: record that gap, linked to the kept file, rather
      // than presenting the defaults as what was there before [DON-360].
      const gap = previous.settingsRecovery
      const settingsRecoveries = [...previous.settingsRecoveries]
      if (gap !== null) {
        settingsRecoveries.push({
          recordedAt: now().toISOString(),
          reason: SETTINGS_RECOVERY_REASON,
          setAsideFileName: gap.setAsideFileName,
        })
      }
      if (settingsRecoveries.length > 0) next.settingsRecoveries = settingsRecoveries
      // Record the removed folders in the same atomic write that removes them,
      // so the evidence survives even if the runtime log cannot be written.
      const unusedRoots = previous.unusedMissionRoots
      const removesUnusedRoots = describeUnusedMissionRoots(unusedRoots) !== null
      const rootRemovals = [
        ...previous.unusedMissionRootRemovals,
        ...(removesUnusedRoots ? [{ recordedAt: now().toISOString(), ...unusedRoots }] : []),
      ]
      if (rootRemovals.length > 0) next.unusedMissionRootRemovals = rootRemovals
      const history = [...previous.adminRosterHistory]
      if (JSON.stringify(previous.missionDefaults.adminRoster) !== JSON.stringify(next.missionDefaults.adminRoster)) {
        if (history.length >= 10_000) throw new Error('Administrator roster history is full. Contact support before changing it.')
        history.push(gap === null
          ? { recordedAt: now().toISOString(), authority: 'trusted_local_settings',
            previous: previous.missionDefaults.adminRoster, next: next.missionDefaults.adminRoster }
          : { recordedAt: now().toISOString(), authority: 'trusted_local_settings',
            previous: null, previousUnknownReason: SETTINGS_RECOVERY_REASON,
            setAsideFileName: gap.setAsideFileName, next: next.missionDefaults.adminRoster })
      }
      if (history.length > 0) next.adminRosterHistory = history

      // Check inside the serialized save, after map preparation and before
      // either file changes. SQLite also sees a mission held for recovery.
      if (changesTrackingServer(previous.dataSource.baseUrl, next.dataSource.baseUrl)) {
        let mission
        try {
          mission = await options.getActiveMission()
        } catch {
          throw new Error('Could not check for an unfinished mission. Tracking server unchanged. Try again.')
        }
        if (mission !== null) throw new Error(SERVER_LOCK_MESSAGE)
      }
      // Access can end while maps or the mission are being checked, so ask
      // again here, before either file changes [DON-219].
      const access = await options.authorizeChange?.()
      const changed = access === 'unlocked' ? describeProtectedChanges(previous, next, input.dataSource) : []
      const protectedChanges = [
        ...previous.protectedChanges,
        ...(changed.length === 0 ? [] : [{ recordedAt: now().toISOString(), authority: 'local_settings_passphrase', changed }]),
      ].slice(-MAX_PROTECTED_CHANGES)
      if (protectedChanges.length > 0) next.protectedChanges = protectedChanges
      const credentialGeneration = await updateSecrets(
        input.dataSource,
        previous.credentialGeneration,
      )
      if (credentialGeneration !== undefined) {
        next.credentialGeneration = credentialGeneration
      }
      await writeJsonAtomically(settingsPath, next, {
        beforeRename: () => mapInstaller.checkCandidate(candidate),
      })
      // Only a stored change ends a temporary password: after a failed save it
      // may be all that keeps tracking connected [DON-221].
      if (['providerType', 'baseUrl', 'authMode', 'email'].some((key) => previous.dataSource[key] !== next.dataSource[key])
        || input.dataSource.clearSecret || readOptionalString(input.dataSource.secretInput).trim() !== '') temporaryLogin.drop()
      if (gap !== null) {
        logSettingsEvent({
          level: 'warn',
          event: 'settings_file_repaired',
          fields: { setAsideFileName: gap.setAsideFileName },
        })
      }
      if (removesUnusedRoots) {
        logSettingsEvent({
          level: 'warn',
          event: 'unused_mission_roots_removed',
          fields: { primary: unusedRoots.primary !== '', backup: unusedRoots.backup !== '' },
        })
      }
      // Publication is already durable. A cleanup warning must not prevent
      // the renderer from applying the committed revision.
      let mapNotice
      if (candidate && !isPackageIdentityCurrent(candidate.packagePath, candidate.attestation)) {
        next.officialMaps.packages = next.officialMaps.packages.map(revalidateOfficialMapPackage)
        mapNotice = 'Settings saved but the map changed during activation. Do not rely on it. Reinstall from the original.'
      } else {
        try {
          await removeDeletedAppOwnedOfficialMapPackages(previous.officialMaps.packages, next.officialMaps.packages, userDataPath)
          await mapInstaller.published(candidate)
        } catch {
          mapNotice = 'Settings saved. An old map file may still use disk space. Restart SAR Tracker and check the available space.'
        }
      }
      const view = toView(
        next,
        await hasSecret(next.dataSource.authMode, next.credentialGeneration),
      )
      if (!mapNotice) return view
      logSettingsEvent({ level: 'warn', event: 'map_cleanup_failed', fields: {} })
      return { ...view, mapNotice }
    }

    const withOfficialMapMutation = options?.withOfficialMapMutation
    if (shouldGuardOfficialMapMutation(input.officialMaps, previous.officialMaps, sourceMetadata) &&
        typeof withOfficialMapMutation === 'function') {
      return withOfficialMapMutation(persist)
    }
    return persist()
  }

  /**
   * Refuses to reuse the saved login at another address. Any sign-in type
   * counts, and an unreadable login counts too: either could be picked up by a
   * later save [DON-219].
   */
  async function assertLoginDestination(savedBaseUrl, dataSource) {
    if (!reusesLoginElsewhere(savedBaseUrl, dataSource)) return
    const credentials = await readCredentials(credentialsPath)
    const legacy = await readLegacySecrets()
    const mayHoldLogin = credentials.readError === true || legacy.readError === true
      || ['basic', 'bearer'].some((mode) => credentials.traccar?.[mode] === undefined
        ? legacy[mode]?.encrypted !== undefined
        : credentials.traccar[mode]?.secret !== null)
    if (mayHoldLogin) throw new Error(LOGIN_DESTINATION_MESSAGE)
  }

  /**
   * Replaces only the weather links, leaving every other saved value exactly as
   * it is on disk. While damaged settings wait to be re-entered, the new file
   * keeps naming the one set aside, so the warning survives [DON-219].
   */
  async function saveWeather(previous, weather) {
    const file = await readSettingsFile(settingsPath)
    if (file.state === 'damaged') throw new Error('Saved settings changed while saving. Close Settings and try again.')
    const next = {
      ...(file.state === 'ok' ? file.parsed : {}),
      weather: normalizeWeather(weather),
      ...(previous.settingsRecovery === null ? {} : { settingsRecoveryPending: previous.settingsRecovery }),
    }
    await writeJsonAtomically(settingsPath, next)
    return loadAppSettings(true)
  }

  async function loadRuntimeBootstrapSettings(forceConnect = false) {
    const persisted = await readPersisted()
    const hasUnusedRoots = describeUnusedMissionRoots(persisted.unusedMissionRoots) !== null
    const temporaryPassword = temporaryLogin.passwordFor(persisted)
    const secretResult = temporaryPassword !== null ? { value: temporaryPassword } : await readSecret(
      persisted.dataSource.authMode,
      persisted.credentialGeneration,
    )
    // Damaged settings were set aside: say so instead of "not configured", so
    // the team's Traccar config is never dropped without telling the operator.
    const disabledReason = persisted.settingsRecovery !== null
      ? SETTINGS_UNREADABLE_MESSAGE
      : resolveTrackingDisabledReason({
        persisted,
        secretResult,
        forceConnect,
      })
    // The saved password or token is unreadable, undecryptable or from another
    // save: say so by code, so the top bar can ask for it again (DON-353).
    const credentialsUnreadable =
      secretResult.unsafeReason !== undefined && disabledReason === secretResult.unsafeReason
    const shouldConnect =
      disabledReason === undefined &&
      persisted.dataSource.providerType === 'traccar_http' &&
      persisted.missionDefaults.autoRefreshEnabled &&
      (forceConnect || persisted.dataSource.autoConnect) &&
      secretResult.value !== null

    return {
      autosaveEnabled: persisted.missionDefaults.autoSaveEnabled,
      autosaveIntervalMs: persisted.missionDefaults.autoSaveIntervalSeconds * 1000,
      trackingPollIntervalMs: persisted.missionDefaults.autoRefreshIntervalSeconds * 1000,
      trackingCacheEnabled: persisted.dataSource.trackingCacheEnabled,
      stationaryAttentionConfig: {
        heartbeatWindowMs: persisted.missionDefaults.stationaryAttentionHeartbeatMinutes * 60_000,
        heartbeatToleranceMs:
          persisted.missionDefaults.stationaryAttentionHeartbeatMinutes * 60_000 * 0.1,
        movementFloorM: persisted.missionDefaults.stationaryAttentionMovementFloorM,
        accuracyFactor: persisted.missionDefaults.stationaryAttentionAccuracyFactor,
        outlierRejectM: persisted.missionDefaults.stationaryAttentionOutlierRejectM,
      },
      trackingConfig: shouldConnect
        ? createTrackingConfig(persisted.dataSource, secretResult.value)
        : null,
      ...(disabledReason === undefined ? {} : { trackingDisabledReason: disabledReason }),
      ...(persisted.settingsRecovery !== null
        ? { trackingDisabledCode: 'tracking_settings_unreadable' }
        : credentialsUnreadable ? { trackingDisabledCode: 'tracking_credentials_unreadable' } : {}),
      ...(hasUnusedRoots ? { unusedMissionRootsNotice: UNUSED_MISSION_ROOTS_STARTUP_NOTICE } : {}),
    }
  }

  /** Tests the form, or with `savedOnly` the saved connection whatever the form holds. */
  async function testTrackingConnection(draft, { savedOnly = false } = {}) {
    const persisted = await readPersisted()
    const input = savedOnly
      ? { ...draft, missionDefaults: persisted.missionDefaults, dataSource: { ...persisted.dataSource, secretInput: '', clearSecret: false } }
      : draft
    const existingSecretPresent = await hasSecret(
      input.dataSource.authMode,
      persisted.credentialGeneration,
    )
    validateSettingsDraft(input, existingSecretPresent)
    await assertLoginDestination(persisted.dataSource.baseUrl, input.dataSource)

    if (input.dataSource.providerType !== 'traccar_http') {
      return { ok: false, message: 'Select the Traccar HTTP provider first.' }
    }

    const secret = await resolveDraftSecret(input.dataSource, persisted.credentialGeneration)
    if (secret === null) {
      return { ok: false, message: 'A provider secret is required before testing the connection.' }
    }

    const result = await testTraccarConnection(input.dataSource, secret)
    return savedOnly ? { ...result, message: `Tested the saved connection, not unsaved changes. ${result.message}` } : result
  }

  /**
   * Reads the login for a connection test. `credentialGeneration` comes from the
   * same settings read as the address, so a login saved meanwhile for another
   * server does not match and is refused rather than sent [DON-219].
   */
  async function resolveDraftSecret(dataSource, credentialGeneration) {
    if (dataSource.clearSecret) {
      return null
    }

    const nextSecret = readOptionalString(dataSource.secretInput).trim()
    if (nextSecret !== '') {
      return nextSecret
    }

    const result = await readSecret(dataSource.authMode, credentialGeneration)
    if (result.unsafeReason !== undefined) {
      throw new Error(result.unsafeReason)
    }
    return result.value
  }

  async function updateSecrets(dataSource, previousGeneration) {
    const secretInput = readOptionalString(dataSource.secretInput).trim()
    if (dataSource.clearSecret) {
      // Authoritative clear: persist an explicit "no secret" entry so a legacy
      // secrets.json cannot resurrect the credential on the next boot.
      return writeCredential(dataSource.authMode, null)
    }

    if (secretInput === '') {
      return previousGeneration
    }

    return writeCredential(dataSource.authMode, secretInput)
  }

  async function hasSecret(authMode, expectedGeneration) {
    const credentials = await readCredentials(credentialsPath)
    if (credentials.readError === true) {
      return false
    }
    const entry = credentials.traccar?.[authMode]
    if (entry !== undefined) {
      if (!isCredentialEntry(entry) || !credentialGenerationMatches(entry.generation, expectedGeneration)) {
        return false
      }
      return typeof entry.secret === 'string' && entry.secret !== ''
    }
    // Generated settings prove that an app-owned credential entry previously
    // existed. Its absence is loss/mismatch, never permission to resurrect a
    // stale beta.5 secret.
    if (readCredentialGeneration(expectedGeneration) !== undefined) {
      return false
    }
    // No app-owned entry yet: fall back to the legacy file's presence so the
    // Settings "stored secret present" view is accurate before first migration.
    const legacy = await readLegacySecrets()
    if (legacy.readError === true) {
      return false
    }
    return legacy[authMode]?.encrypted !== undefined
  }

  async function readSecret(authMode, expectedGeneration) {
    const credentials = await readCredentials(credentialsPath)
    if (credentials.readError === true) {
      return { value: null, unsafeReason: UNREADABLE_CREDENTIAL_MESSAGE }
    }
    const entry = credentials.traccar?.[authMode]
    if (entry !== undefined) {
      // Only an object entry can be paired with these settings at all.
      if (!isCredentialEntry(entry)) {
        return { value: null, unsafeReason: DAMAGED_CREDENTIAL_MESSAGE }
      }
      if (!credentialGenerationMatches(entry.generation, expectedGeneration)) {
        return { value: null, unsafeReason: MISMATCHED_CREDENTIAL_MESSAGE }
      }
      // App-owned entry is authoritative. An explicit null means the operator
      // cleared the secret; do not migrate from the legacy file.
      if (entry.secret === null) {
        return { value: null }
      }
      if (typeof entry.secret === 'string' && entry.secret !== '') {
        return { value: entry.secret }
      }
      // writeCredential stores only a non-empty string or null. Anything else
      // (a number, an empty string, no secret at all) is damage, which must
      // ask for the secret again rather than read as never configured (DON-353).
      return { value: null, unsafeReason: DAMAGED_CREDENTIAL_MESSAGE }
    }

    if (readCredentialGeneration(expectedGeneration) !== undefined) {
      return { value: null, unsafeReason: MISMATCHED_CREDENTIAL_MESSAGE }
    }

    return migrateLegacySecret(authMode)
  }

  /**
   * One-time migration of a beta.5-style keyring-encrypted secret into the
   * app-owned local credential file. The legacy secrets.json is never modified
   * or deleted (DON-177 decision (a)).
   */
  async function migrateLegacySecret(authMode) {
    const legacy = await readLegacySecrets()
    if (legacy.readError === true) {
      return { value: null, unsafeReason: UNREADABLE_CREDENTIAL_MESSAGE }
    }
    const encrypted = legacy[authMode]?.encrypted
    if (encrypted === undefined) {
      return { value: null }
    }

    // Electron's Linux safeStorage decrypt call is synchronous and can block
    // the entire main process while GNOME Keyring is locked or unavailable.
    // Current credentials are app-owned; legacy beta.5 ciphertext must fail
    // safe with an operator re-entry prompt instead of risking a blank startup.
    if (platform === 'linux') {
      return { value: null, unsafeReason: UNDECRYPTABLE_SECRET_MESSAGE }
    }

    if (!safeStorage.isEncryptionAvailable()) {
      return { value: null, unsafeReason: UNDECRYPTABLE_SECRET_MESSAGE }
    }

    let decrypted
    try {
      decrypted = safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
    } catch {
      return { value: null, unsafeReason: UNDECRYPTABLE_SECRET_MESSAGE }
    }

    // Legacy settings have no credential generation. Keep the migrated pair
    // coherent by writing a generation-less authoritative entry; the next
    // operator credential save upgrades both files to a shared generation.
    await writeMigratedCredential(authMode, decrypted)
    return { value: decrypted }
  }

  async function readLegacySecrets() {
    try {
      return readObject(await readJson(legacySecretsPath, {}))
    } catch {
      // A legacy credential read failure is still a credential failure. Keep
      // the mission shell available and let runtime bootstrap report tracking
      // as disabled instead of allowing migration to abort startup.
      return { readError: true }
    }
  }

  /**
   * Writes the active authMode credential to the app-owned local file. A null
   * secret persists an authoritative "cleared" entry. Other authMode entries
   * are dropped so only one provider credential is ever stored at a time.
   */
  async function writeCredential(authMode, secret) {
    const generation = randomUUID()
    const next = {
      version: CREDENTIALS_FILE_VERSION,
      traccar: {
        [authMode]: {
          secret: typeof secret === 'string' ? secret : null,
          generation,
        },
      },
    }
    await writeJsonAtomically(credentialsPath, next, { mode: CREDENTIAL_FILE_MODE })
    return generation
  }

  async function writeMigratedCredential(authMode, secret) {
    const next = {
      version: CREDENTIALS_FILE_VERSION,
      traccar: {
        [authMode]: { secret },
      },
    }
    await writeJsonAtomically(credentialsPath, next, { mode: CREDENTIAL_FILE_MODE })
  }

  /** `beforeSend` runs before every request, redirects included, and stops it by throwing. */
  async function testTraccarConnection(dataSource, secret, { signal, beforeSend } = {}) {
    const fetchFn = (url, init) => fetchFromSameServer(async (...request) => {
      await beforeSend?.()
      return sendOnce(...request)
    }, url, init)
    const baseUrl = normalizeBaseUrl(dataSource.baseUrl)

    if (dataSource.authMode === 'basic') {
      const sessionResponse = await fetchFn(`${baseUrl}/api/session`, {
        method: 'POST',
        ...(signal === undefined ? {} : { signal }),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          email: dataSource.email.trim(),
          password: secret,
        }).toString(),
      })

      if (!sessionResponse.ok) {
        return {
          ok: false, message: `Authentication failed: ${sessionResponse.status}`,
          ...(signal === undefined ? {} : { refused: isRefusal(sessionResponse) }),
        }
      }

      const devicesResponse = await fetchFn(`${baseUrl}/api/devices`, {
        ...(signal === undefined ? {} : { signal }),
        headers: {
          Accept: 'application/json',
          Authorization: `Basic ${Buffer.from(`${dataSource.email.trim()}:${secret}`).toString('base64')}`,
        },
      })

      return {
        ok: devicesResponse.ok,
        message: devicesResponse.ok
          ? 'Connection successful.'
          : `Device fetch failed: ${devicesResponse.status}`,
        ...(signal === undefined ? {} : { refused: isRefusal(devicesResponse) }),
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
}

/** True when the server answered and said no to the login itself. */
function isRefusal(response) {
  return response.status === 401 || response.status === 403
}

/**
 * Normalizes parsed settings.json contents. `settingsRecovery` names the kept
 * damaged file while settings have not been saved since it was set aside.
 *
 * @param {Record<string, unknown>} parsed parsed settings object, or {} for defaults
 * @param {{ setAsideFileName: string } | null} settingsRecovery
 */
function normalizePersistedSettings(parsed, settingsRecovery) {
  return {
    settingsRecovery: settingsRecovery ?? readPendingSettingsRecovery(parsed.settingsRecoveryPending),
    settingsRecoveries: readSettingsRecoveries(parsed.settingsRecoveries),
    protectedChanges: Array.isArray(parsed.protectedChanges) ? parsed.protectedChanges : [],
    unusedMissionRoots: readUnusedMissionRoots(parsed.missionDefaults),
    unusedMissionRootRemovals: readUnusedMissionRootRemovals(parsed.unusedMissionRootRemovals),
    credentialGeneration: readCredentialGeneration(parsed.credentialGeneration),
    adminRosterHistory: readAdminRosterHistory(parsed.adminRosterHistory),
    missionDefaults: normalizeMissionDefaults({
      ...DEFAULT_APP_SETTINGS.missionDefaults,
      ...readObject(parsed.missionDefaults),
      coordinatorRoster: readStringArray(parsed.missionDefaults?.coordinatorRoster),
      adminRoster: readStringArray(parsed.missionDefaults?.adminRoster),
    }),
    dataSource: normalizeDataSource({
      ...DEFAULT_APP_SETTINGS.dataSource,
      ...readObject(parsed.dataSource),
      secretPresent: false,
    }),
    officialMaps: normalizePersistedOfficialMaps(parsed.officialMaps),
    weather: {
      links: normalizeWeatherLinks(parsed.weather?.links),
    },
  }
}

/**
 * Reads the folders an earlier version let the team save as mission roots.
 * They never had any effect, so the team must be told [audit B10].
 */
function readUnusedMissionRoots(missionDefaults) {
  const saved = readObject(missionDefaults)
  return {
    primary: readOptionalString(saved.primaryMissionRoot).trim(),
    backup: readOptionalString(saved.backupMissionRoot).trim(),
  }
}

/**
 * Reads the record of removed mission roots so later saves keep it. No decision
 * depends on it, so an unexpected value is carried over rather than refused or dropped.
 */
function readUnusedMissionRootRemovals(value) {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

/**
 * The main-screen warning. It has a fixed length and names no folder, because a
 * saved value can be any length and must not push live alarms off the screen [audit B10].
 */
const UNUSED_MISSION_ROOTS_STARTUP_NOTICE =
  'A mission folder saved in Settings never controlled where mission data or its backup was kept. Do not rely on a separate backup there. Open Settings to see the folder; saving Settings removes this message.'

/** Says, for Settings, which saved folders never had any effect, or null when none were saved [audit B10]. */
function describeUnusedMissionRoots(roots) {
  const folders = [
    ...(roots?.primary ? [`Primary mission root: ${roots.primary}`] : []),
    ...(roots?.backup ? [`Backup mission root: ${roots.backup}`] : []),
  ]
  if (folders.length === 0) return null
  return `An earlier version let you save a mission folder in Settings, but that setting never controlled where SAR Tracker kept mission data or its backup. Do not rely on a separate backup there. ${folders.join('. ')}. Mission data and its backup copy are in the SAR Tracker data folder on this computer. This message is removed when you save Settings.`
}

/**
 * Reads settings.json without changing it. A file that is not a JSON object
 * (empty, truncated, garbage) is `damaged`; a file that cannot be read at all
 * still throws [M-47].
 *
 * @param {string} settingsPath absolute path of settings.json
 * @returns {Promise<{ state: 'ok', parsed: Record<string, unknown> } | { state: 'missing' } | { state: 'damaged' }>}
 */
async function readSettingsFile(settingsPath) {
  let raw
  try {
    raw = await fs.readFile(settingsPath, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { state: 'missing' }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { state: 'ok', parsed }
  }
  return { state: 'damaged' }
}

/**
 * Renames a damaged settings.json aside and records the rename durably.
 * Callers hold the Save queue.
 */
async function setAsideDamagedSettings(settingsPath, now) {
  const stamp = now().toISOString().replace(/[:.]/gu, '-')
  const setAsidePath = `${settingsPath}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`
  try {
    await fs.rename(settingsPath, setAsidePath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const existing = await findSetAsideSettings(settingsPath)
      if (existing !== null) return existing
    }
    throw new Error(
      `Saved settings could not be read and could not be set aside (${error?.code ?? 'unknown error'}). Check that SAR Tracker can write to ${path.dirname(settingsPath)}.`,
      { cause: error },
    )
  }
  await syncDirectoryDurably(path.dirname(settingsPath))
  return { setAsideFileName: path.basename(setAsidePath) }
}

/**
 * Reads the marker left when only weather links were saved after damage: the
 * other settings are still defaults nobody has confirmed [DON-219].
 */
function readPendingSettingsRecovery(value) {
  if (value === undefined) return null
  if (typeof value?.setAsideFileName !== 'string' || !value.setAsideFileName.startsWith(`${SETTINGS_FILE_NAME}.corrupt-`)) {
    throw new Error('The record of damaged settings is invalid. Contact support before saving settings.')
  }
  return { setAsideFileName: value.setAsideFileName }
}

/**
 * Names the kinds of protected setting a save changed, never their values. The
 * shared passphrase cannot show who made the change [DON-219].
 */
function describeProtectedChanges(previous, next, dataSource) {
  const { coordinatorRoster, adminRoster, ...defaults } = previous.missionDefaults
  const { coordinatorRoster: nextCoordinators, adminRoster: nextAdmins, ...nextDefaults } = next.missionDefaults
  const maps = (value) => [value.sourceType, value.sourcePath, readOfficialMapPackageKeys(value.packages)]
  const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b)
  return [
    ['rosters', differs([coordinatorRoster, adminRoster], [nextCoordinators, nextAdmins])],
    ['mission_defaults', differs(defaults, nextDefaults)],
    ['tracking_connection', differs(previous.dataSource, next.dataSource)],
    ['tracking_login', Boolean(dataSource.clearSecret) || readOptionalString(dataSource.secretInput).trim() !== ''],
    ['maps', differs(maps(previous.officialMaps), maps(next.officialMaps))],
  ].filter(([, isChanged]) => isChanged).map(([name]) => name)
}

/** True when a draft differs from the loaded settings in its weather links and nothing else. */
function changesOnlyWeather(previous, input) {
  const maps = (value) => [value?.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none',
    readOptionalString(value?.sourcePath).trim(), readOfficialMapPackageKeys(value?.packages)]
  const other = (value) => JSON.stringify([
    normalizeMissionDefaults(value.missionDefaults), normalizeDataSource(value.dataSource), maps(value.officialMaps),
  ])
  return !input.dataSource.clearSecret && readOptionalString(input.dataSource.secretInput).trim() === ''
    && other(previous) === other(input)
    && JSON.stringify(normalizeWeather(previous.weather)) !== JSON.stringify(normalizeWeather(input.weather))
}

/** Finds the newest set-aside settings file while settings.json is missing. */
async function findSetAsideSettings(settingsPath) {
  let names
  try {
    names = await fs.readdir(path.dirname(settingsPath))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  const prefix = `${path.basename(settingsPath)}.corrupt-`
  const setAside = names.filter((name) => name.startsWith(prefix)).sort()
  return setAside.length === 0 ? null : { setAsideFileName: setAside[setAside.length - 1] }
}

/**
 * Reads the durable record of settings files set aside and later repaired by
 * Save [DON-360]. A malformed record is refused rather than dropped.
 */
function readSettingsRecoveries(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 1_000 || value.some((entry) =>
    entry === null || typeof entry !== 'object' || entry.reason !== SETTINGS_RECOVERY_REASON
    || typeof entry.recordedAt !== 'string' || Number.isNaN(Date.parse(entry.recordedAt))
    || typeof entry.setAsideFileName !== 'string' || !entry.setAsideFileName.startsWith(`${SETTINGS_FILE_NAME}.corrupt-`))) {
    throw new Error('The record of repaired settings is invalid. Contact support before saving settings.')
  }
  return value
}

/**
 * A roster history entry's `previous` is either the roster that was saved, or
 * null with the reason it is unknown and the kept file it was lost from [DON-360].
 */
function isKnownOrRecordedUnknownPrevious(entry) {
  if (Array.isArray(entry.previous)) return true
  return entry.previous === null
    && entry.previousUnknownReason === SETTINGS_RECOVERY_REASON
    && typeof entry.setAsideFileName === 'string'
}

/** Retains local configuration provenance without presenting it as authenticated user identity. */
function readAdminRosterHistory(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 10_000 || value.some((entry) =>
    entry === null || typeof entry !== 'object' || entry.authority !== 'trusted_local_settings'
    || typeof entry.recordedAt !== 'string' || Number.isNaN(Date.parse(entry.recordedAt))
    || !isKnownOrRecordedUnknownPrevious(entry) || !Array.isArray(entry.next)
    || [...(entry.previous ?? []), ...entry.next].some((name) => typeof name !== 'string'))) {
    throw new Error('Administrator roster history is invalid. Contact support before saving settings.')
  }
  return value
}

/**
 * Reads the app-owned local credential file. Absence permits one-time legacy
 * migration; corruption must remain distinguishable and disable tracking so a
 * stale legacy credential can never be resurrected.
 */
/**
 * Whether a stored credential entry has the object shape writeCredential
 * writes; its secret is checked separately.
 *
 * @param {unknown} entry one authMode entry from credentials.json
 * @returns {boolean} true for a plain object entry
 */
function isCredentialEntry(entry) {
  return typeof entry === 'object' && entry !== null && !Array.isArray(entry)
}

async function readCredentials(credentialsPath) {
  let raw
  try {
    raw = await fs.readFile(credentialsPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { version: CREDENTIALS_FILE_VERSION, traccar: {} }
    }
    return { version: CREDENTIALS_FILE_VERSION, traccar: {}, readError: true }
  }

  try {
    const parsed = readObject(JSON.parse(raw))
    return { ...parsed, traccar: readObject(parsed.traccar) }
  } catch {
    return { version: CREDENTIALS_FILE_VERSION, traccar: {}, readError: true }
  }
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return fallback
    }
    throw error
  }
}

/**
 * Atomically and durably replaces a JSON file: the contents are fsynced before
 * the rename and the folder after it, so a power cut cannot leave a renamed
 * but empty file [M-47].
 */
async function writeJsonAtomically(filePath, payload, options = {}) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  // The umask applies to 0o666, matching the previous default file mode.
  const mode = typeof options.mode === 'number' ? options.mode : 0o666
  await writeFileDurably(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    mode,
    createTemporarySuffix: () => `${process.pid}.${randomUUID()}`,
    // Enforce a restrictive mode again in case the umask widened it.
    // Best-effort: chmod must not block saving where POSIX modes are absent.
    beforeRename: typeof options.mode === 'number'
      ? async (temporaryPath) => {
        try {
          await fs.chmod(temporaryPath, options.mode)
        } catch {
          // ignore — permission hardening is best-effort (see DON-177 scope)
        }
      }
      : options.beforeRename,
  })
}

function toView(persisted, secretPresent) {
  const unusedMissionRootsNotice = describeUnusedMissionRoots(persisted.unusedMissionRoots)
  return {
    missionDefaults: persisted.missionDefaults,
    dataSource: {
      ...persisted.dataSource,
      secretPresent,
    },
    officialMaps: persisted.officialMaps,
    weather: persisted.weather,
    advanced: DEFAULT_APP_SETTINGS.advanced,
    ...(persisted.settingsRecovery === null || persisted.settingsRecovery === undefined
      ? {}
      : {
        settingsRecoveryNotice: `${SETTINGS_UNREADABLE_MESSAGE} The damaged file was kept as ${persisted.settingsRecovery.setAsideFileName} in the SAR Tracker data folder.`,
      }),
    ...(unusedMissionRootsNotice === null ? {} : { unusedMissionRootsNotice }),
  }
}

function validateSettingsDraft(input, existingSecretPresent) {
  // The default's server URL is refused as the provider URL is: it must parse
  // as http(s), and must not embed credentials [DON-402].
  const defaultConnectionUrl = input.missionDefaults?.defaultParticipantGroup?.connection?.baseUrl
  if (defaultConnectionUrl !== undefined) {
    if (baseUrlIncludesCredentials(defaultConnectionUrl)) throw new Error(PROVIDER_URL_CREDENTIALS_ERROR)
    if (!isParsableHttpUrl(defaultConnectionUrl)) throw new Error(DEFAULT_GROUP_URL_ERROR)
  }
  if (input.dataSource.providerType === 'traccar_http') {
    if (normalizeBaseUrl(input.dataSource.baseUrl) === '') {
      throw new Error('Enter a Traccar base URL first.')
    }
    if (baseUrlIncludesCredentials(input.dataSource.baseUrl)) {
      throw new Error(PROVIDER_URL_CREDENTIALS_ERROR)
    }

    if (input.dataSource.authMode === 'basic' && input.dataSource.email.trim() === '') {
      throw new Error('Email is required for basic authentication.')
    }

    if (
      !existingSecretPresent &&
      !input.dataSource.clearSecret &&
      readOptionalString(input.dataSource.secretInput).trim() === ''
    ) {
      throw new Error('A provider secret is required before saving Traccar settings.')
    }
  }
}

/**
 * Keeps only the mission defaults the app uses. Older settings files may also
 * hold `primaryMissionRoot` and `backupMissionRoot`: nothing ever read them, so
 * they are left out here and leave the file at the next save. Until then
 * `readUnusedMissionRoots` tells a team that saved one [audit B10].
 */
function normalizeMissionDefaults(input) {
  return {
    autoRefreshEnabled: Boolean(input.autoRefreshEnabled),
    autoRefreshIntervalSeconds: normalizeIntervalSeconds(input.autoRefreshIntervalSeconds),
    autoSaveEnabled: Boolean(input.autoSaveEnabled),
    autoSaveIntervalSeconds: normalizeIntervalSeconds(input.autoSaveIntervalSeconds),
    coordinatorRoster: normalizeRoster(input.coordinatorRoster),
    adminRoster: normalizeRoster(input.adminRoster),
    stationaryAttentionHeartbeatMinutes: normalizeBoundedNumber(input.stationaryAttentionHeartbeatMinutes, 5, 60, 20),
    stationaryAttentionMovementFloorM: normalizeBoundedNumber(input.stationaryAttentionMovementFloorM, 5, 100, 15),
    stationaryAttentionAccuracyFactor: normalizeBoundedNumber(input.stationaryAttentionAccuracyFactor, 1, 5, 2),
    stationaryAttentionOutlierRejectM: normalizeBoundedNumber(input.stationaryAttentionOutlierRejectM, 100, 5_000, 500),
    defaultParticipantGroup: normalizeDefaultParticipantGroup(input.defaultParticipantGroup),
  }
}

/**
 * Keeps a team default group only when both its Traccar id and display name
 * are bounded, printable text; anything else stores no default [DON-296].
 */
function normalizeDefaultParticipantGroup(input) {
  if (input === null || typeof input !== 'object') return null
  const groupId = typeof input.groupId === 'string' ? input.groupId.trim() : ''
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const printable = (value, maximum) =>
    value !== '' && value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value)
  if (!printable(groupId, 64) || !printable(name, 200)) return null
  const connection = normalizeDefaultGroupConnection(input.connection, printable)
  return connection === null ? { groupId, name } : { groupId, name, connection }
}

/**
 * Keeps only the server URL, sign-in mode and sign-in name a default group
 * was chosen with; never a secret. Malformed input stores none, so the
 * default is treated as chosen elsewhere and is not ticked [DON-402].
 */
function normalizeDefaultGroupConnection(input, printable) {
  if (input === null || typeof input !== 'object') return null
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/u, '') : ''
  // Only a username (basic) login can bind the default; a token login never
  // auto-ticks it, so no token-related identity is kept (Donal, 2 Dec) [DON-402].
  if (input.authMode !== 'basic') return null
  const account = typeof input.account === 'string' ? input.account.trim().toLowerCase() : ''
  if (!isParsableHttpUrl(baseUrl) || !printable(baseUrl, 2048) || !printable(account, 320)) return null
  // Never keep a URL with embedded credentials, as for the provider URL.
  if (baseUrlIncludesCredentials(baseUrl)) return null
  return { baseUrl, authMode: 'basic', account }
}

function normalizeBoundedNumber(value, minimum, maximum, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= minimum && number <= maximum ? number : fallback
}

function normalizeDataSource(input) {
  const replayEnabled = input.providerType === 'traccar_http' && Boolean(input.replayEnabled)
  return {
    providerType: input.providerType === 'traccar_http' ? 'traccar_http' : 'none',
    baseUrl: normalizeBaseUrl(input.baseUrl),
    authMode: input.authMode === 'bearer' ? 'bearer' : 'basic',
    email: readOptionalString(input.email).trim(),
    autoConnect: Boolean(input.autoConnect),
    trackingCacheEnabled: Boolean(input.trackingCacheEnabled),
    replayEnabled,
    replayStart: replayEnabled ? readOptionalString(input.replayStart).trim() : '',
    replayDurationHours: Number(input.replayDurationHours),
  }
}

function normalizeBaseUrl(baseUrl) {
  return readOptionalString(baseUrl).trim().replace(/\/+$/, '')
}

function readCredentialGeneration(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function credentialGenerationMatches(actualGeneration, expectedGeneration) {
  const actual = readCredentialGeneration(actualGeneration)
  const expected = readCredentialGeneration(expectedGeneration)
  return actual === expected
}

function normalizeIntervalSeconds(input) {
  const numeric = Number(input)
  if (!Number.isFinite(numeric)) {
    return DEFAULT_INTERVAL_SECONDS
  }
  return Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, Math.trunc(numeric)))
}

/** True when a URL parses as http or https [DON-402]. */
function isParsableHttpUrl(value) {
  try {
    const parsed = new URL(normalizeBaseUrl(value))
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function baseUrlIncludesCredentials(baseUrl) {
  try {
    return includesCredentials(new URL(normalizeBaseUrl(baseUrl)))
  } catch {
    return false
  }
}

async function normalizeOfficialMaps(input, now, decodeTile, previousOfficialMaps, sourceMetadata) {
  const packages = await normalizeOfficialMapPackages(
    input?.packages,
    now,
    decodeTile,
    previousOfficialMaps?.packages,
  )

  return {
    ...sourceMetadata,
    packages,
  }
}

function normalizePersistedOfficialMaps(input) {
  const parsed = readObject(input)
  const sourceType = parsed.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none'

  return {
    ...DEFAULT_APP_SETTINGS.officialMaps,
    sourceType,
    sourcePath: readOptionalString(parsed.sourcePath).trim(),
    status:
      sourceType === 'none'
        ? 'not_configured'
        : ['configured', 'missing', 'invalid'].includes(parsed.status)
          ? parsed.status
          : 'not_configured',
    username: readOptionalString(parsed.username).trim(),
    availableSources: readOfficialMapSources(parsed.availableSources),
    serviceCount: Number.isFinite(Number(parsed.serviceCount)) ? Number(parsed.serviceCount) : 0,
    message: readOptionalString(parsed.message).trim() || 'Official map source status unavailable.',
    packages: normalizePersistedOfficialMapPackages(parsed.packages),
  }
}

async function normalizeOfficialMapPackages(input, now, decodeTile, previousPackages) {
  if (!Array.isArray(input)) {
    return []
  }

  const output = []
  const seen = new Set()
  const trustedPreviousPackages = Array.isArray(previousPackages) ? previousPackages : []
  for (const candidate of input) {
    const parsed = readObject(candidate)
    const packagePath = readOptionalString(parsed.packagePath).trim()
    if (packagePath === '') {
      continue
    }
    const mapId = readOfficialMapId(parsed.mapId)
    const dedupeKey = `${mapId}\0${packagePath}`
    if (seen.has(dedupeKey)) {
      continue
    }
    seen.add(dedupeKey)
    const previousPackage = findReusableOfficialMapPackage(mapId, packagePath, trustedPreviousPackages)
    if (previousPackage !== undefined) {
      output.push({
        ...previousPackage,
        id: createOfficialMapPackageId(mapId, packagePath),
        sourceType: 'mbtiles',
        mapId,
        packagePath,
        message: packageStatusMessage(mapId, 'ready'),
      })
      continue
    }
    output.push(await validateOfficialMapPackage({ mapId, packagePath, now, decodeTile }))
  }
  return output
}

/** Decides whether the serialized settings operation must hold the package mutation guard. */
function shouldGuardOfficialMapMutation(input, previousOfficialMaps, nextSourceMetadata) {
  const nextSourceType = input?.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none'
  const nextSourcePath = nextSourceType === 'mapgenie_file'
    ? readOptionalString(input?.sourcePath).trim()
    : ''
  const previousSourceType = previousOfficialMaps?.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none'
  const previousSourcePath = previousSourceType === 'mapgenie_file'
    ? readOptionalString(previousOfficialMaps?.sourcePath).trim()
    : ''
  if (nextSourceType !== previousSourceType || nextSourcePath !== previousSourcePath) {
    return true
  }
  if (nextSourceType === 'mapgenie_file' &&
      officialMapSourceFingerprint(nextSourceMetadata) !== officialMapSourceFingerprint(previousOfficialMaps)) {
    return true
  }

  const nextKeys = readOfficialMapPackageKeys(input?.packages)
  const previousPackages = Array.isArray(previousOfficialMaps?.packages)
    ? previousOfficialMaps.packages
    : []
  const previousKeys = previousPackages.map((mapPackage) => [mapPackage.mapId, mapPackage.packagePath])
  if (
    nextKeys.length !== previousKeys.length ||
    nextKeys.some(([mapId, packagePath], index) =>
      previousKeys[index]?.[0] !== mapId || previousKeys[index]?.[1] !== packagePath)
  ) {
    return true
  }

  return nextKeys.some(([mapId, packagePath]) =>
    findReusableOfficialMapPackage(mapId, packagePath, previousPackages) === undefined)
}

/** Reads the source metadata snapshot used to decide whether cached map state must be invalidated. */
async function readOfficialMapSourceMetadata(input) {
  const sourceType = input?.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none'
  const sourcePath = readOptionalString(input?.sourcePath).trim()
  if (sourceType === 'none') {
    return {
      ...DEFAULT_APP_SETTINGS.officialMaps,
      sourceType,
      sourcePath: '',
    }
  }
  if (sourcePath === '') {
    return {
      ...DEFAULT_APP_SETTINGS.officialMaps,
      sourceType,
      sourcePath,
      status: 'missing',
      message: 'Choose the MapGenie source file before enabling official maps.',
    }
  }

  try {
    const metadata = parseMapGenieSourceDetails(await fs.readFile(sourcePath, 'utf8'))
    return {
      sourceType,
      sourcePath,
      ...metadata,
    }
  } catch (error) {
    return {
      ...DEFAULT_APP_SETTINGS.officialMaps,
      sourceType,
      sourcePath,
      status: error?.code === 'ENOENT' ? 'missing' : 'invalid',
      message: error?.code === 'ENOENT'
        ? 'MapGenie source file was not found.'
        : 'MapGenie source file could not be read.',
    }
  }
}

/** Returns the persisted source fields that can change proxy fallback and renderer validity. */
function officialMapSourceFingerprint(source) {
  const parsed = readObject(source)
  return JSON.stringify({
    sourceType: parsed.sourceType === 'mapgenie_file' ? 'mapgenie_file' : 'none',
    sourcePath: readOptionalString(parsed.sourcePath).trim(),
    status: readOptionalString(parsed.status),
    username: readOptionalString(parsed.username).trim(),
    availableSources: readOfficialMapSources(parsed.availableSources),
    serviceCount: Number.isFinite(Number(parsed.serviceCount)) ? Number(parsed.serviceCount) : 0,
    message: readOptionalString(parsed.message).trim(),
  })
}

/** Returns the normalized package identities from an untrusted settings draft. */
function readOfficialMapPackageKeys(input) {
  if (!Array.isArray(input)) return []
  const seen = new Set()
  const keys = []
  for (const candidate of input) {
    const parsed = readObject(candidate)
    const packagePath = readOptionalString(parsed.packagePath).trim()
    if (packagePath === '') continue
    const mapId = readOfficialMapId(parsed.mapId)
    const key = `${mapId}\0${packagePath}`
    if (seen.has(key)) continue
    seen.add(key)
    keys.push([mapId, packagePath])
  }
  return keys
}

/** Reuses only metadata from a prior persisted package whose current identity is still trusted. */
function findReusableOfficialMapPackage(mapId, packagePath, previousPackages) {
  return previousPackages.find((storedPackage) =>
    storedPackage?.status === 'ready' &&
    storedPackage.mapId === mapId &&
    storedPackage.packagePath === packagePath &&
    isReusableOfficialMapMetadata(storedPackage) &&
    isPackageIdentityCurrent(packagePath, storedPackage.attestation))
}

/** Confirms the persisted fields came from a complete package inspection before reuse. */
function isReusableOfficialMapMetadata(mapPackage) {
  const bounds = readOfficialMapBounds(mapPackage.bounds)
  return (
    bounds !== null &&
    Number.isSafeInteger(mapPackage.minZoom) &&
    mapPackage.minZoom >= 0 &&
    mapPackage.minZoom <= 30 &&
    Number.isSafeInteger(mapPackage.maxZoom) &&
    mapPackage.maxZoom >= mapPackage.minZoom &&
    mapPackage.maxZoom <= 30 &&
    Number.isSafeInteger(mapPackage.tileCount) &&
    mapPackage.tileCount > 0 &&
    ['png', 'jpg', 'jpeg', 'webp'].includes(mapPackage.tileFormat) &&
    Number.isSafeInteger(mapPackage.sizeBytes) &&
    mapPackage.sizeBytes > 0 &&
    typeof mapPackage.createdAt === 'string' &&
    Number.isFinite(Date.parse(mapPackage.createdAt)) &&
    typeof mapPackage.verifiedAt === 'string' &&
    Number.isFinite(Date.parse(mapPackage.verifiedAt))
  )
}

function normalizePersistedOfficialMapPackages(input) {
  if (!Array.isArray(input)) {
    return []
  }

  return input
    .map((candidate) => {
      const parsed = readObject(candidate)
      const packagePath = readOptionalString(parsed.packagePath).trim()
      if (packagePath === '') {
        return null
      }
      const mapId = readOfficialMapId(parsed.mapId)
      const status = ['ready', 'missing', 'invalid'].includes(parsed.status)
        ? parsed.status
        : 'invalid'
      return {
        id: readOfficialMapPackageId(parsed.id, mapId, packagePath),
        sourceType: 'mbtiles',
        mapId,
        packagePath,
        status,
        bounds: readOfficialMapBounds(parsed.bounds),
        minZoom: readOptionalNumber(parsed.minZoom),
        maxZoom: readOptionalNumber(parsed.maxZoom),
        tileCount: readNonNegativeInteger(parsed.tileCount),
        tileFormat: readOptionalString(parsed.tileFormat).trim(),
        sizeBytes: readNonNegativeInteger(parsed.sizeBytes),
        createdAt: readOptionalString(parsed.createdAt).trim(),
        verifiedAt: readOptionalString(parsed.verifiedAt).trim(),
        attestation: readOfficialMapAttestation(parsed.attestation),
        message:
          readOptionalString(parsed.message).trim() ||
          packageStatusMessage(mapId, status),
      }
    })
    .filter(Boolean)
}

async function validateOfficialMapPackage(input) {
  const verifiedAt = input.now().toISOString()
  const base = {
    id: createOfficialMapPackageId(input.mapId, input.packagePath),
    sourceType: 'mbtiles',
    mapId: input.mapId,
    packagePath: input.packagePath,
    bounds: null,
    minZoom: null,
    maxZoom: null,
    tileCount: 0,
    tileFormat: '',
    sizeBytes: 0,
    createdAt: '',
    verifiedAt,
  }

  try {
    const stats = await fs.stat(input.packagePath)
    if (!stats.isFile()) {
      return {
        ...base,
        status: 'invalid',
        createdAt: toIsoTimestamp(stats.birthtime),
        message: 'Official map package path is not a file.',
      }
    }

    const metadata = await inspectOfficialMapPackageInWorker(input.packagePath, {
      sizeBytes: stats.size,
      decodeTile: input.decodeTile,
      now: input.now,
    })
    return {
      ...base,
      ...metadata,
      status: 'ready',
      message: packageStatusMessage(input.mapId, 'ready'),
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ...base,
        status: 'missing',
        message: 'Official map package file was not found.',
      }
    }
    return {
      ...base,
      status: 'invalid',
      message: safeOfficialMapPackageErrorMessage(error),
    }
  }
}

/** Preserves only the already-sanitized package errors safe for operator display. */
function safeOfficialMapPackageErrorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : ''
  return message.length <= MAX_OFFICIAL_MAP_ERROR_MESSAGE_LENGTH &&
    SAFE_OFFICIAL_MAP_ERROR_MESSAGE.test(message) &&
    message !== 'Official map package verification failed.' &&
    message !== 'Official map package could not be verified.'
    ? message
    : 'Official map package could not be read as MBTiles.'
}

async function removeDeletedAppOwnedOfficialMapPackages(previousPackages, nextPackages, userDataPath) {
  const nextPaths = new Set(
    nextPackages
      .map((mapPackage) => path.resolve(mapPackage.packagePath))
      .filter((packagePath) => isAppOwnedOfficialMapPackagePath(packagePath, userDataPath)),
  )

  for (const mapPackage of previousPackages) {
    const packagePath = path.resolve(mapPackage.packagePath)
    if (!isAppOwnedOfficialMapPackagePath(packagePath, userDataPath) || nextPaths.has(packagePath)) {
      continue
    }
    await fs.rm(packagePath, { force: true })
  }
}

function isAppOwnedOfficialMapPackagePath(packagePath, userDataPath) {
  const libraryDirectory = path.resolve(userDataPath, 'official-map-packages')
  return packagePath === libraryDirectory || packagePath.startsWith(`${libraryDirectory}${path.sep}`)
}

/** Reads only an attestation issued by the current content-validation contract. */
function readOfficialMapAttestation(input) {
  if (input?.version !== 1 || input.schemaVersion !== 1 || input.decoderPolicy !== 'native-raster-256-or-512-opaque-v1' || typeof input.identity !== 'string' || input.identity.length === 0 ||
      input.identity.length > 1024 || typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) return undefined
  return {version: 1, schemaVersion: 1, decoderPolicy: input.decoderPolicy, identity: input.identity, sha256: input.sha256}
}

/** A persisted ready label is withdrawn as soon as its filesystem identity no longer matches. */
function revalidateOfficialMapPackage(mapPackage) {
  if (mapPackage.status !== 'ready') return mapPackage
  const message = packageReuseFailure(mapPackage.packagePath, mapPackage.attestation)
  if (!message) return mapPackage
  return {...mapPackage, status: 'invalid', verifiedAt: '', attestation: undefined, message}
}

function readOfficialMapBounds(input) {
  const values = Array.isArray(input)
    ? input
    : readOptionalString(input)
        .split(',')
        .map((value) => value.trim())
  if (values.length !== 4) {
    return null
  }
  const numbers = values.map((value) => Number(value))
  const [west, south, east, north] = numbers
  if (
    numbers.every(Number.isFinite) &&
    west >= -180 &&
    west <= 180 &&
    east >= -180 &&
    east <= 180 &&
    south >= -90 &&
    south <= 90 &&
    north >= -90 &&
    north <= 90 &&
    west < east &&
    south < north
  ) {
    return [west, south, east, north]
  }
  return null
}

function readOfficialMapId(input) {
  const allowed = new Set(OFFICIAL_SOURCE_PATTERNS.map(([id]) => id))
  const value = readOptionalString(input).trim()
  return allowed.has(value) ? value : 'official_discovery_topo'
}

function readOfficialMapPackageId(input, mapId, packagePath) {
  const value = readOptionalString(input).trim()
  if (new RegExp(`^${mapId}-[a-f0-9]{12}$`, 'u').test(value)) {
    return value
  }
  return createOfficialMapPackageId(mapId, packagePath)
}

function createOfficialMapPackageId(mapId, packagePath) {
  const digest = createHash('sha256').update(`${mapId}\0${packagePath}`).digest('hex').slice(0, 12)
  return `${mapId}-${digest}`
}

function packageStatusMessage(mapId, status) {
  if (status === 'ready') {
    return `${officialMapLabel(mapId)} package is ready.`
  }
  if (status === 'missing') {
    return 'Official map package file was not found.'
  }
  return 'Official map package could not be read as MBTiles.'
}

function officialMapLabel(mapId) {
  const labels = {
    official_discovery_topo: 'Official Discovery Topo',
    official_premium_basemap: 'Official Premium Basemap',
    official_aerial_imagery: 'Official Aerial Imagery',
    official_high_resolution_imagery: 'Official High-Resolution Imagery',
  }
  return labels[mapId] ?? 'Official map'
}

function readOptionalNumber(input) {
  const value = Number(input)
  return Number.isFinite(value) ? value : null
}

function readNonNegativeInteger(input) {
  const value = Number(input)
  return Number.isInteger(value) && value >= 0 ? value : 0
}

function toIsoTimestamp(input) {
  return input instanceof Date && Number.isFinite(input.getTime()) ? input.toISOString() : ''
}

function normalizeWeather(input) {
  return {
    links: normalizeWeatherLinks(input?.links),
  }
}

function normalizeWeatherLinks(input) {
  if (!Array.isArray(input)) {
    return []
  }

  return input
    .map((link) => ({
      name: readOptionalString(link?.name).trim(),
      url: normalizeWeatherUrl(link?.url),
    }))
    .filter((link) => link.name !== '')
}

function normalizeWeatherUrl(input) {
  const raw = readOptionalString(input).trim()
  if (raw === '') {
    return ''
  }

  try {
    const url = new URL(addWeatherSchemeIfMissing(raw))
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return raw
  }
}

const OFFICIAL_SOURCE_PATTERNS = [
  ['official_discovery_topo', /\bdiscovery\b/i],
  ['official_premium_basemap', /\bbasemap_premium\b/i],
  ['official_aerial_imagery', /\bortho\b/i],
  ['official_high_resolution_imagery', /\bNational_High_Resolution_Imagery\b/i],
]

function parseMapGenieSourceDetails(contents) {
  const username = /^Username:\s*(\S+)/im.exec(contents)?.[1] ?? ''
  const availableSources = OFFICIAL_SOURCE_PATTERNS
    .filter(([, pattern]) => pattern.test(contents))
    .map(([id]) => id)
  const hasDiscovery = availableSources.includes('official_discovery_topo')

  return {
    status: hasDiscovery ? 'configured' : 'invalid',
    username,
    availableSources,
    serviceCount: availableSources.length,
    message: hasDiscovery
      ? 'Official Discovery Topo source configured.'
      : 'MapGenie source file is missing the Discovery Topo service.',
  }
}

function readOfficialMapSources(input) {
  const allowed = new Set(OFFICIAL_SOURCE_PATTERNS.map(([id]) => id))
  return readStringArray(input).filter((source) => allowed.has(source))
}

function addWeatherSchemeIfMissing(input) {
  if (input.includes(':') || input.startsWith('/')) {
    return input
  }
  return `https://${input}`
}

function normalizeRoster(input) {
  const output = []
  for (const value of readStringArray(input)) {
    const trimmed = value.trim()
    if (trimmed !== '' && !output.includes(trimmed)) {
      output.push(trimmed)
    }
  }
  return output
}

function resolveTrackingDisabledReason(input) {
  if (input.persisted.dataSource.providerType !== 'traccar_http') {
    return 'Tracking is not configured.'
  }

  if (!input.persisted.missionDefaults.autoRefreshEnabled) {
    return 'Tracking auto-refresh is disabled in Settings.'
  }

  if (baseUrlIncludesCredentials(input.persisted.dataSource.baseUrl)) {
    return PROVIDER_URL_CREDENTIALS_ERROR
  }

  if (input.secretResult.unsafeReason !== undefined) {
    return input.secretResult.unsafeReason
  }

  if (input.secretResult.value === null) {
    return 'A provider secret is required before tracking can start.'
  }

  if (!input.forceConnect && !input.persisted.dataSource.autoConnect) {
    return 'Tracking auto-connect is off. Use Save, Connect & Close to start live tracking.'
  }

  return undefined
}

function createTrackingConfig(dataSource, secret) {
  if (dataSource.authMode === 'basic') {
    return {
      baseUrl: dataSource.baseUrl,
      email: dataSource.email,
      password: secret,
    }
  }

  return {
    baseUrl: dataSource.baseUrl,
    token: secret,
  }
}

function readObject(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {}
  }
  return input
}

function readStringArray(input) {
  if (!Array.isArray(input)) {
    return []
  }
  return input.filter((value) => typeof value === 'string')
}

function readOptionalString(input) {
  return typeof input === 'string' ? input : ''
}

module.exports = {
  createElectronSettingsStore,
}
