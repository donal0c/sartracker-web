import { noopMarkerAttachmentAdapter } from '../../infrastructure/marker-attachment-store/noop-marker-attachment-adapter'
import { loadRuntimeBootstrapSettings } from '../../infrastructure/settings-store/tauri-settings-store'
import { createElectronTrackingCache } from '../../infrastructure/tracking-cache/electron-tracking-cache'
import { getBrowserHarnessStore } from '../browser-validation/browser-harness-store'
import {
  hydrateTrackingFromBrowserHarness,
  installBrowserHarnessApi,
} from '../browser-validation/browser-harness-api'
import { startCoreFeatureRuntimes } from '../runtime/start-core-feature-runtimes'
import { applyAppRuntimeController } from '../runtime/app-runtime-controller'
import { useSettingsApplyStore } from '../settings/settings-apply-store'
import { useMissionStore } from './mission-store'
import { isTauriRuntimeAvailable } from '../../lib/tauri-runtime'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'
import { readTrackingRuntimeConfig } from '../tracking/tracking-runtime-config'
import { createTraccarClient } from '../tracking/traccar-client'
import { createElectronTraccarClient } from '../../infrastructure/traccar-http/electron-traccar-fetch'
import {
  createPollingManager,
  type TrackingPollerClient,
} from '../tracking/polling-manager'
import { DEFAULT_DEVICE_STALE_THRESHOLD_MS } from '../tracking/tracking-snapshot-health'
import { applyTrackingSnapshot, applyTrackingStatus } from '../tracking/tracking-store'
import { startMissionTrackingStatusBridge } from '../tracking/mission-tracking-status-bridge'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'
import { recordTrackingPollLedgerEntry } from '../diagnostics/tracking-poll-ledger'
import { startExactBreadcrumbDotRuntime } from '../tracking/start-exact-breadcrumb-dot-runtime'
import { useExactBreadcrumbDotStore } from '../tracking/exact-breadcrumb-dot-store'
import { interruptRejectedTrails } from '../tracking/suspect-fixes'
import { applyCurrentPositionRejections } from '../tracking/ingest-health-store'
import { useStationaryAttentionStore } from '../tracking/stationary-attention-store'
import { registerParticipantCatalogueSource, useParticipantStore } from '../participants/participant-store'
import { catalogueOptionsForMissionPhase } from '../participants/start-participant-runtime'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { startCoverageRuntime } from '../tracking/start-coverage-runtime'

const BROWSER_HARNESS_MAX_PERSISTED_TRACKING_POSITIONS = 2_000
const LEAFLET_FALLBACK_SEED_MISSION_NAME = 'DON-27 Leaflet fallback surface'

type BrowserHarnessContext = {
  readonly search: string
  readonly dev: boolean
  readonly tauriAvailable: boolean
  readonly electronAvailable: boolean
}

/**
 * Evaluates whether a browser harness should run for a concrete runtime
 * context. Hosted browser builds may opt in with `?missionHarness=1`; packaged
 * desktop runtimes must never be forced into the harness by a query string.
 */
export function shouldEnableMissionBrowserHarnessForContext(
  context: BrowserHarnessContext,
): boolean {
  if (new URLSearchParams(context.search).get('missionHarness') !== '1') {
    return false
  }

  return context.dev || (!context.tauriAvailable && !context.electronAvailable)
}

/**
 * Returns whether the browser mission harness should be enabled for validation.
 */
export function shouldEnableMissionBrowserHarness(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  return shouldEnableMissionBrowserHarnessForContext({
    search: window.location.search,
    dev: import.meta.env.DEV,
    tauriAvailable: isTauriRuntimeAvailable(),
    electronAvailable: isElectronRuntimeAvailable(),
  })
}

function shouldEnableBrowserHarnessLiveTracking(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  return new URLSearchParams(window.location.search).get('liveTracking') === '1'
}

/**
 * Starts a browser-only mission runtime harness for headless validation.
 *
 * The harness deliberately omits autosave and settings-reload — both depend on
 * Tauri-backed adapters and are therefore production-only. The harness also
 * passes `gpxWatchSource: undefined`: GPX file watching requires a Tauri
 * filesystem and is intentionally not available in browser-harness mode.
 */
export async function startMissionBrowserHarness(): Promise<void> {
  if (typeof window === 'undefined') {
    return
  }

  installBrowserHarnessApi()

  const browserStore = getBrowserHarnessStore()
  await seedLeafletFallbackSurfaceIfRequested(browserStore)
  // Intentional: GPX file watching is not available in browser-harness mode, so
  // gpxWatchSource is omitted entirely (with exactOptionalPropertyTypes a
  // present-but-undefined property is rejected at the type boundary).
  await startCoreFeatureRuntimes({
    missionStore: browserStore,
    attachmentAdapter: noopMarkerAttachmentAdapter,
    missionModelEnabled: isMissionModelEnabled(),
  })
  const stopExactBreadcrumbDots = startExactBreadcrumbDotRuntime(browserStore)
  const stopCoverage = startCoverageRuntime(browserStore)

  await hydrateTrackingFromBrowserHarness()

  let activeTrackingStop: () => void = () => undefined
  let reloadGeneration = 0
  let disposed = false
  // Save & Close keeps a connection the coordinator already has [DON-352].
  let trackingConnectionApplied = false

  const reloadSettings = async (options?: { readonly forceConnect?: boolean }) => {
    if (disposed) {
      throw new Error('Browser harness runtime has already been disposed.')
    }

    const generation = ++reloadGeneration
    const runtimeSettings = await loadRuntimeBootstrapSettings(
      (options?.forceConnect ?? false) || trackingConnectionApplied,
    )
    const envTrackingConfig =
      shouldEnableBrowserHarnessLiveTracking() ? readTrackingRuntimeConfig() : null
    const electronRuntime = isElectronRuntimeAvailable()
    const trackingConfig = runtimeSettings.trackingConfig ?? envTrackingConfig
    const { startTrackingRuntime } = await import('../tracking/start-tracking-runtime')
    useStationaryAttentionStore.getState().setPollInterval(runtimeSettings.trackingPollIntervalMs)
    const stopTracking = await startTrackingRuntime({
      config: trackingConfig,
      createClient: electronRuntime ? createElectronTraccarClient : createTraccarClient,
      createPoller: (client, hooks) =>
        createPollingManager(client as TrackingPollerClient, {
          intervalMs: runtimeSettings.trackingPollIntervalMs,
          ...(runtimeSettings.trackingMinimumPollIntervalMs === undefined
            ? {}
            : { minimumIntervalMs: runtimeSettings.trackingMinimumPollIntervalMs }),
          staleThresholdMs: DEFAULT_DEVICE_STALE_THRESHOLD_MS,
          maxBackoffMs: 60_000,
          getPollingMode: () => {
            const phase = useMissionStore.getState().phase
            return phase === 'active' || phase === 'paused' ? phase : 'idle'
          },
          getHistoryResetKey: () => useMissionStore.getState().currentMission?.id ?? null,
          getInitialBreadcrumbFrom: () => {
            const mission = useMissionStore.getState().currentMission
            return mission === null ? null : new Date(mission.start_time)
          },
          getParticipantDeviceIds: () =>
            isMissionModelEnabled()
              ? useParticipantStore.getState().scope.historicalDeviceIdsThrough(
                  new Date().toISOString(),
                )
              : null,
          getParticipantHistoryStarts: (deviceIds, from, until) => {
            if (!isMissionModelEnabled()) return {}
            const scope = useParticipantStore.getState().scope
            return Object.fromEntries(deviceIds.flatMap((deviceId) => {
              const historyFrom = scope.firstEvidenceTimestampAtOrAfter(
                deviceId,
                from.toISOString(),
                until.toISOString(),
              )
              return historyFrom === null ? [] : [[deviceId, historyFrom]]
            }))
          },
          ...hooks,
          onCurrentPositionRejections: (rows, context) => {
            interruptRejectedTrails(context.missionId, rows, false)
            applyCurrentPositionRejections(rows)
          },
          onBreadcrumbRejections: (rows, context) => interruptRejectedTrails(context.missionId, rows, false),
        }),
      cache: electronRuntime
        ? createElectronTrackingCache()
        : { read: async () => null, write: async (contents: string) => contents },
      missionStore: browserStore,
      applySnapshot: applyTrackingSnapshot,
      applyStatus: applyTrackingStatus,
      missionModelEnabled: isMissionModelEnabled(),
      readParticipationScope: () => useParticipantStore.getState().scope,
      readParticipationScopeMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
      applyParticipantRoster: (devices, options) =>
        useParticipantStore.getState().controller?.applyRoster(devices, undefined, options),
      applyParticipantGroups: (groups, options) =>
        useParticipantStore.getState().controller?.applyGroups(groups, options),
      // The startup read keeps its devices whenever no mission is running,
      // including with a finished mission open [DON-402].
      applyParticipantCatalogue: (catalogue) =>
        useParticipantStore.getState().controller?.applyCatalogue(
          catalogue,
          catalogueOptionsForMissionPhase(useMissionStore.getState().phase),
        ),
      clearParticipantCatalogue: () =>
        useParticipantStore.getState().controller?.clearCatalogue(),
      resetParticipantConnection: () =>
        useParticipantStore.getState().controller?.resetConnection(),
      supersedeParticipantCatalogue: () =>
        useParticipantStore.getState().controller?.supersedeCatalogue(),
      applyParticipantRosterError: (message) =>
        useParticipantStore.getState().controller?.reportRosterError(message),
      registerParticipantCatalogueSource,
      notifyParticipantBackfillChange: async (missionId) => {
        if (useMissionStore.getState().currentMission?.id !== missionId) return
        await useParticipantStore.getState().controller?.refreshBackfillCheckpoints(missionId)
      },
      recordDiagnosticEvent,
      recordTrackingPollDiagnostic: recordTrackingPollLedgerEntry,
      notifyDurablePositionChange: (changedPositionCount) => {
        useExactBreadcrumbDotStore.getState().controller?.notifyDurableChange(
          changedPositionCount,
        )
      },
      maxPersistedPositionsPerSnapshot: BROWSER_HARNESS_MAX_PERSISTED_TRACKING_POSITIONS,
      writeCache: electronRuntime && runtimeSettings.trackingCacheEnabled,
      ...(runtimeSettings.trackingDisabledReason === undefined
        ? {}
        : { idleWarning: runtimeSettings.trackingDisabledReason }),
      ...(runtimeSettings.trackingDisabledCode === undefined
        ? {}
        : { idleWarningCode: runtimeSettings.trackingDisabledCode }),
    })
    const stopTrackingStatusBridge = trackingConfig === null
      ? () => undefined
      : startMissionTrackingStatusBridge({
          applySnapshot: applyTrackingSnapshot,
          applyStatus: applyTrackingStatus,
        })

    if (generation !== reloadGeneration) {
      stopTracking()
      stopTrackingStatusBridge()
      return
    }

    const previousTrackingStop = activeTrackingStop
    activeTrackingStop = () => {
      stopTrackingStatusBridge()
      stopTracking()
    }
    previousTrackingStop()
    trackingConnectionApplied = trackingConfig !== null
    useSettingsApplyStore.getState().recordAppliedServer(trackingConfig?.baseUrl)
  }

  await applyAppRuntimeController({
    reloadSettings: async (options) => {
      const endChange = useParticipantStore.getState().controller?.beginTrackingChange()
      try {
        await reloadSettings(options)
      } finally {
        endChange?.()
      }
    },
    isTrackingConnected: () => trackingConnectionApplied,
    // The browser harness never downloads participant history, so it says so
    // rather than pretend a retry started (DON-376).
    retryParticipantHistory: async () => ({
      kind: 'unavailable',
      reason: 'Browser testing mode does not fetch earlier tracks.',
    }),
    dispose: async () => {
      if (disposed) {
        return
      }

      disposed = true
      reloadGeneration += 1
      const previousTrackingStop = activeTrackingStop
      activeTrackingStop = () => undefined
      previousTrackingStop()
      stopExactBreadcrumbDots()
      stopCoverage()
    },
  })

  await reloadSettings()
}

async function seedLeafletFallbackSurfaceIfRequested(
  browserStore: ReturnType<typeof getBrowserHarnessStore>,
): Promise<void> {
  if (new URLSearchParams(window.location.search).get('leafletFallbackSeed') !== '1') {
    return
  }

  const existingSeedMission = (await browserStore.listMissions()).find(
    (mission) => mission.name === LEAFLET_FALLBACK_SEED_MISSION_NAME,
  )
  if (existingSeedMission !== undefined) {
    return
  }

  const mission = await browserStore.createMission({
    name: LEAFLET_FALLBACK_SEED_MISSION_NAME,
    start_time: '2026-05-31T14:00:00.000Z',
  })

  await browserStore.upsertDevice({
    mission_id: mission.id,
    device_id: 'alpha',
    name: 'Alpha Team',
    color: '#38bdf8',
    status: 'online',
    last_seen: '2026-05-31T14:10:00.000Z',
  })
  await browserStore.addPosition({
    mission_id: mission.id,
    device_id: 'alpha',
    name: 'Alpha Team',
    lat: 51.9989,
    lon: -9.7444,
    speed: 3.1,
    battery: 83,
    timestamp: '2026-05-31T14:08:00.000Z',
  })
  await browserStore.addPosition({
    mission_id: mission.id,
    device_id: 'alpha',
    name: 'Alpha Team',
    lat: 51.99917,
    lon: -9.74406,
    speed: 3.5,
    battery: 82,
    timestamp: '2026-05-31T14:10:00.000Z',
  })
  await browserStore.upsertMarker({
    id: 'marker-lkp',
    mission_id: mission.id,
    type: 'ipp_lkp',
    name: 'LKP',
    lat: 51.9999,
    lon: -9.7434,
    irish_grid_e: 490000,
    irish_grid_n: 590000,
    display_order: 1,
  })
  await browserStore.upsertDrawing({
    id: 'drawing-sector-alpha',
    mission_id: mission.id,
    type: 'search_area',
    name: 'Sector Alpha',
    color: '#F59E0B',
    width: 2,
    label: 'Sector Alpha',
    display_order: 1,
    geometry_json: JSON.stringify({
      type: 'Polygon',
      coordinates: [[[-9.758, 51.992], [-9.738, 52.008], [-9.718, 51.992], [-9.758, 51.992]]],
    }),
    metadata_json: JSON.stringify({
      kind: 'search_area',
      team: null,
      status: 'Planned',
      poaPercent: null,
      terrain: null,
      notes: null,
      areaSqM: 100,
    }),
  })
}
