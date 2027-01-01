import { changesTrackingServer, SERVER_LOCK_MESSAGE, trackingServerKey } from '../../../shared/tracking-server.mjs'
import { rememberSuspectFixes } from './suspect-fixes'
import { getNewestBreadcrumbByDevice } from './newest-known-fix'
import { createDeviceColor } from './tracking-color'
import { createRuntimeCleanup } from '../runtime/runtime-cleanup'
import { createCurrentTransportFreshness } from './current-transport-freshness'
import { mergeDeferredTrackingCache } from './merge-deferred-tracking-cache'
import { HISTORY_PIECE_ROW_BUDGET } from './split-history-chunk'
import {
  cachedTrailCuts,
  createCachedTrackingSnapshot,
  limitTrackingCacheBreadcrumbs,
  parseTrackingCachePayload,
  serializeTrackingCachePayload,
} from './tracking-cache-payload'
import {
  annotateTrackingSnapshotHealth,
  calculateCacheAgeMs,
  DEFAULT_DEVICE_STALE_THRESHOLD_MS,
  FIX_TIME_AHEAD_TOLERANCE_MS,
  isTrackingCacheUsable,
  restoreSuspectContacts,
} from './tracking-snapshot-health'
import type { PersistJoinableHistoryChunks } from './live-chunk-writer'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
  NormalizedTraccarGroup,
  TrackingConnectionStatus,
  TrackingSnapshot,
} from './tracking-types'
import type { ParticipationScope } from '../participants/participation-scope'
import type { ParticipantCatalogue, ParticipantCatalogueSource } from '../participants/participant-catalogue'
import {
  createTrackingPositionCoordinateKey,
} from './tracking-position-identity'
import { normalizeTrackingIsoTimestamp } from './tracking-timestamp'
import type { DiagnosticEventInput } from '../diagnostics/diagnostic-event-log'
import type { TrackingPollLedgerEntry } from '../diagnostics/tracking-poll-ledger'
import type {
  BreadcrumbHistoryCheckpointSeed,
  CanonicalBreadcrumbSeed,
  TrackingHistoryChunkPersistenceInput,
  TrackingHistoryRequestInput,
  TrackingHistoryChunkPersistenceResult,
  TrackingHistoryStoreAnswer,
  TrackingMissionEvidenceTransfer,
  TrackingSnapshotContext,
} from './polling-manager'
import { readRefusedSourcePositions, withoutRefusedPositions } from './store-refused-positions'
import { recordHistoryAdmissionFailure, recoverHistoryAdmission } from './coverage-store'
import type { BreadcrumbSelectionMetadata } from './breadcrumb-accumulator'
import type {
  BreadcrumbNormalizationResult,
  DeviceRosterNormalizationResult,
  GroupListNormalizationResult,
} from './traccar-client'
import type { CurrentPositionRejection } from './ingest-health'
import { useMissionStore } from '../mission/mission-store'
import type {
  ParticipantBackfillCheckpoint,
  ParticipantHistoryExclusion,
  ParticipantHistoryLeftOutRows,
  PersistTrackingHistoryBatchInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import {
  BACKFILL_CHUNK_MILLISECONDS,
  ParticipantHistoryWrongDeviceError,
  runParticipantBackfillPass,
} from '../participants/participant-backfill-runtime'
import { createParticipantHistoryExclusionReader } from '../participants/participant-history-exclusions'
import { describeParticipantHistoryFailure } from '../participants/participant-history-failures'
import { applyParticipantHistoryExclusions, applyParticipantHistoryFailures } from '../participants/participant-store'
import {
  PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED,
  type ParticipantHistoryRetryOutcome,
} from './participant-history-retry'
import { classifyHistoryWindowFailure } from './breadcrumb-history-reconciler'
import { createOperationalPositionRetention } from '../participants/operational-position-retention'
import type { IngestEvidenceLossReason } from '../../domain/tracking-ingest-evidence'
import {
  filterCanonicalFixTimeEvidencePositions,
  filterCanonicalFixTimeEvidenceSnapshot,
} from './canonical-fix-time-evidence'
import { describeTrackingWarningForDiagnostics } from './tracking-status-diagnostics'
import { appendTrackingWarnings, type TrackingWarning, type TrackingWarningCode } from './tracking-warnings'
import {
  buildStoreWriteWarnings,
  mergeStoreWriteTotals,
  type StoreWriteOutcome,
  type StoreWriteTotals,
} from './store-write-outcome'

const PARTICIPANT_BACKFILL_MIN_WINDOW_MS = 5 * 60 * 1_000
const PARTICIPANT_BACKFILL_MAX_RETRY_DELAY_MS = 30_000
const PARTICIPANT_BACKFILL_GROWTH_SUCCESS_COUNT = 4
/** Try again while tracking is being replaced or stopped (DON-376). */
const PARTICIPANT_HISTORY_RETRY_RESTARTING: ParticipantHistoryRetryOutcome = Object.freeze({
  kind: 'unavailable', reason: 'Tracking is restarting. Wait a moment, then press Try again.',
})

/** Per-checkpoint retry state for participant backfill, kept in memory only. */
type ParticipantBackfillRetryState = {
  failureCount: number
  retryAtMs: number
  windowMs: number
  successCount: number
}

/** The active mission's incomplete participant history, as one pass sees it. */
type ParticipantBackfillWork = {
  readonly missionId: string
  readonly fetchable: readonly ParticipantBackfillCheckpoint[]
  readonly missingDeviceIds: readonly string[]
}

/** What one participant backfill pass leaves for the scheduler. */
type ParticipantBackfillPassResult =
  | { readonly kind: 'continue' }
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting'; readonly retryAtMs: number }

/** Identifies one participant backfill checkpoint across passes. */
function participantBackfillKey(checkpoint: ParticipantBackfillCheckpoint): string {
  return `${checkpoint.mission_id}|${checkpoint.traccar_device_id}|${checkpoint.window_from}`
}

/** True when a write acknowledgement carries the store's write outcome counts. */
function isStoreWriteOutcome(value: unknown): value is StoreWriteOutcome {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Record<keyof StoreWriteOutcome, unknown>>
  return typeof candidate.rejectedPositionCount === 'number'
    && typeof candidate.sourceIdentityConflictCount === 'number'
}

export type TrackingRuntimeConfig = {
  readonly baseUrl: string
  readonly email?: string
  readonly password?: string
  readonly token?: string
  readonly recordRequestDiagnostic?: (entry: TrackingPollLedgerEntry) => void
}

type ParticipantRosterClient = {
  readonly authenticate: () => Promise<void>
  readonly getDevices: () => Promise<readonly NormalizedTrackingDevice[]>
  readonly getDevicesWithReport?: () => Promise<DeviceRosterNormalizationResult>
  readonly getGroups: () => Promise<readonly NormalizedTraccarGroup[]>
  readonly getGroupsWithReport?: () => Promise<GroupListNormalizationResult>
  readonly getCurrentPositions: () => Promise<readonly NormalizedTrackingPosition[]>
}

type TrackingRuntimeClientFactory = (config: TrackingRuntimeConfig) => unknown

type TrackingRuntimePoller = {
  readonly start: () => void
  readonly stop: () => Promise<void>
  readonly requestPollNow?: () => void
}

type TrackingRuntimePollerFactory = (
  client: unknown,
  hooks: {
    readonly onSnapshot: (
      snapshot: TrackingSnapshot,
      context?: TrackingSnapshotContext,
    ) => Promise<void>
    readonly onCurrentSnapshot: (
      snapshot: TrackingSnapshot,
      context: TrackingSnapshotContext,
      observation: TrackingMissionEvidenceTransfer,
    ) => void
    readonly waitForCurrentEvidenceCapacity: (signal: AbortSignal) => Promise<void>
    readonly reserveCurrentEvidenceCapacity?: (signal: AbortSignal) => Promise<() => void>
    readonly onStatusChange: (status: TrackingConnectionStatus) => void
    readonly getInitialBreadcrumbs: (
      signal?: AbortSignal,
    ) => Promise<readonly NormalizedTrackingPosition[]>
    readonly getInitialBreadcrumbTotals: (
      signal?: AbortSignal,
    ) => Promise<Readonly<Record<string, number>>>
    readonly getInitialBreadcrumbSelectionMetadata: (
      signal?: AbortSignal,
    ) => Promise<
      Readonly<Record<string, BreadcrumbSelectionMetadata>>
    >
    readonly getInitialHistoryCheckpoints: (signal?: AbortSignal) => Promise<
      Readonly<Record<string, BreadcrumbHistoryCheckpointSeed>>
    >
    readonly getCanonicalBreadcrumbs?: (
      expectedMissionId: string,
      signal?: AbortSignal,
    ) => Promise<CanonicalBreadcrumbSeed>
    readonly persistHistoryChunk?: (
      input: TrackingHistoryChunkPersistenceInput,
    ) => Promise<TrackingHistoryChunkPersistenceResult>
    readonly persistHistoryRequest?: (input: TrackingHistoryRequestInput) => Promise<void>
    readonly persistHistoryRequests?: (
      inputs: readonly TrackingHistoryRequestInput[],
    ) => Promise<readonly PromiseSettledResult<void>[]>
    readonly persistJoinableHistoryChunks?: PersistJoinableHistoryChunks
    readonly persistHistoryChunks?: (
      inputs: readonly TrackingHistoryChunkPersistenceInput[],
    ) => Promise<TrackingHistoryStoreAnswer>
    readonly onTrailStoreAgreementChange?: (awaitingAgreement: boolean) => void
    readonly onPollDiagnostic: (entry: TrackingPollLedgerEntry) => void
  },
) => TrackingRuntimePoller

type TrackingRuntimeCache = {
  readonly read: () => Promise<string | null>
  readonly write: (contents: string) => Promise<string>
}

type TrackingRuntimeLogger = {
  readonly warn: (message: string, error: unknown) => void
}

type PersistedPositionKeyCache = {
  readonly missionId: string
  readonly keys: Set<string>
}

const MAX_RESTART_BREADCRUMBS_PER_DEVICE = 5_000
const DEFAULT_PARTICIPANT_SCOPE_READY_TIMEOUT_MS = 5_000
const MAX_TRUSTED_OPERATIONAL_SCOPE_AGE_MS = 30_000
const SNAPSHOT_DIAGNOSTIC_HEARTBEAT_MS = 10 * 60_000
const GROWING_SNAPSHOT_DIAGNOSTIC_FIELDS = new Set([
  'breadcrumbCount',
  'retainedBreadcrumbCount',
  'observedBreadcrumbCount',
])
const TRACKING_CACHE_MISSION_WARNING =
  'Tracking cache could not be matched to this mission; waiting for fresh current positions.'

export type TrackingRuntimeMissionStore = {
  readonly getActiveMission: () => Promise<{ readonly id: string } | null>
  readonly listDevices?: (missionId: string) => Promise<readonly {
    readonly device_id: string
  }[]>
  readonly listPositions: (missionId: string) => Promise<readonly {
    readonly id?: string
    readonly source_position_id?: string | null
    readonly device_id: string
    readonly lat?: number
    readonly lon?: number
    readonly altitude?: number | null
    readonly speed?: number | null
    readonly battery?: number | null
    readonly accuracy?: number | null
    readonly source?: string | null
    readonly timestamp: string
    readonly timestamp_source?: 'fix' | null
    readonly data_origin?: 'live' | 'cache'
  }[]>
  readonly listRecentPositions?: (
    missionId: string,
    perDeviceLimit: number,
  ) => Promise<readonly {
    readonly id?: string
    readonly source_position_id?: string | null
    readonly device_id: string
    readonly lat?: number
    readonly lon?: number
    readonly altitude?: number | null
    readonly speed?: number | null
    readonly battery?: number | null
    readonly accuracy?: number | null
    readonly source?: string | null
    readonly timestamp: string
    readonly timestamp_source?: 'fix' | null
    readonly data_origin?: 'live' | 'cache'
  }[]>
  readonly listBreadcrumbPositions?: (
    missionId: string,
    perDeviceLimit: number,
    requestId?: string,
  ) => Promise<{
    readonly positions: readonly {
      readonly id?: string
      readonly source_position_id?: string | null
      readonly device_id: string
      readonly lat?: number
      readonly lon?: number
      readonly altitude?: number | null
      readonly speed?: number | null
      readonly battery?: number | null
      readonly accuracy?: number | null
      readonly source?: string | null
      readonly timestamp: string
      readonly timestamp_source?: 'fix' | null
      readonly data_origin?: 'live' | 'cache'
    }[]
    readonly deviceTotals: readonly {
      readonly device_id: string
      readonly total: number
    }[]
    readonly deviceSelections?: readonly {
      readonly device_id: string
      readonly geometryErrorBoundMetres: number | null
      readonly targetGeometryErrorSatisfied: boolean
      readonly timeBucketWidthMs?: number | null
      readonly spatialBucketWidthDegrees?: number | null
    }[]
    readonly droppedPositionCount?: number
  }>
  readonly cancelBreadcrumbQuery?: (requestId: string) => Promise<boolean>
  readonly subscribeBreadcrumbQueryProgress?: (
    requestId: string,
    listener: (progress: { readonly receivedPositions: number; readonly totalPositions: number }) => void,
  ) => () => void
  readonly upsertDevice: (input: {
    readonly mission_id: string
    readonly device_id: string
    readonly name: string
    readonly color: string
    readonly status: 'online' | 'offline' | 'unknown'
    readonly last_seen?: string | null
    readonly suspect_contact?: true
    readonly group_id?: string | null
    readonly unique_id?: string | null
    readonly participant_provenance?: 'legacy_auto'
  }) => Promise<unknown>
  readonly upsertDevicesBulk?: (input: {
    readonly mission_id: string
    readonly devices: readonly {
      readonly device_id: string
      readonly name: string
      readonly color: string
      readonly status: 'online' | 'offline' | 'unknown'
      readonly last_seen?: string | null
      readonly suspect_contact?: true
      readonly group_id?: string | null
      readonly unique_id?: string | null
    }[]
    readonly participant_provenance?: 'legacy_auto'
  }) => Promise<unknown>
  readonly addPosition: (input: {
    readonly source_position_id?: string | null
    readonly mission_id: string
    readonly device_id: string
    readonly lat: number
    readonly lon: number
    readonly altitude?: number | null
    readonly speed?: number | null
    readonly battery?: number | null
    readonly accuracy?: number | null
    readonly source?: string | null
    readonly timestamp?: string | null
    readonly timestamp_source?: 'fix' | null
    readonly data_origin?: 'live' | 'cache'
  }) => Promise<unknown>
  readonly addPositionsBulk?: (input: {
    readonly mission_id: string
    readonly positions: readonly {
      readonly source_position_id?: string | null
      readonly device_id: string
      readonly lat: number
      readonly lon: number
      readonly altitude?: number | null
      readonly speed?: number | null
      readonly battery?: number | null
      readonly accuracy?: number | null
      readonly source?: string | null
      readonly timestamp?: string | null
      readonly timestamp_source?: 'fix' | null
      readonly data_origin?: 'live' | 'cache'
    }[]
  }) => Promise<unknown>
  readonly persistTrackingHistoryBatch?: (
    input: PersistTrackingHistoryBatchInput,
  ) => Promise<unknown>
  readonly persistTrackingPositionsBulk?: (input: PersistTrackingHistoryBatchInput) => Promise<{
    readonly changedPositionCount: number
    readonly insertedPositionCount: number
    readonly skippedAmbiguousLegacyAdoptionCount: number
  } & StoreWriteOutcome>
  readonly listTrackingHistoryCheckpoints?: (missionId: string) => Promise<readonly {
    readonly mission_id: string
    readonly device_id: string
    readonly history_from: string
    readonly reconciled_until: string
  }[]>
  readonly listParticipantBackfillCheckpoints?: (
    missionId: string,
  ) => Promise<readonly ParticipantBackfillCheckpoint[]>
  readonly upsertParticipantBackfillCheckpoint?: (input: {
    readonly mission_id: string
    readonly traccar_device_id: string
    readonly window_from: string
    readonly window_to: string
    readonly reconciled_until: string
    readonly completed: boolean
    readonly left_out?: ParticipantHistoryLeftOutRows
    readonly received_none?: boolean
  }) => Promise<unknown>
  /** What settled participant history had to leave out, per device. */
  readonly listParticipantHistoryExclusions?: (
    missionId: string,
  ) => Promise<readonly ParticipantHistoryExclusion[]>
}

export type StartTrackingRuntimeDependencies = {
  readonly config: TrackingRuntimeConfig | null
  readonly createClient: TrackingRuntimeClientFactory
  readonly createPoller: TrackingRuntimePollerFactory
  readonly cache: TrackingRuntimeCache
  readonly missionStore: TrackingRuntimeMissionStore
  readonly applySnapshot: (snapshot: TrackingSnapshot) => void
  readonly applyStatus: (status: TrackingConnectionStatus) => void
  readonly idleWarning?: string
  /** Why tracking is idle, as a problem code, when it is more than "not configured" (DON-353). */
  readonly idleWarningCode?: TrackingWarningCode
  readonly maxPersistedPositionsPerSnapshot?: number
  readonly writeCache?: boolean
  readonly logger?: TrackingRuntimeLogger
  readonly recordDiagnosticEvent?: (event: DiagnosticEventInput) => void | Promise<void>
  readonly recordMissionEvidenceLoss?:
    | ((missionId: string, reason: IngestEvidenceLossReason) => Promise<void>)
    | undefined
  readonly recordBreadcrumbRejections?: (
    rejections: readonly CurrentPositionRejection[],
    context: { readonly missionId: string; readonly observedAt: string },
  ) => Promise<void>
  readonly beginMissionEvidenceObservation?: (missionId: string) => {
    readonly missionId: string | null
    readonly complete: () => void
  }
  readonly registerMissionEvidenceSettler?: (
    settler: (missionId: string) => Promise<void>,
  ) => () => void
  readonly recordTrackingPollDiagnostic?: (entry: TrackingPollLedgerEntry) => void
  readonly notifyDurablePositionChange?: (changedPositionCount: number) => void
  /** Refreshes the participant projection after a durable backfill checkpoint changes. */
  readonly notifyParticipantBackfillChange?: (missionId: string) => void | Promise<void>
  readonly missionModelEnabled?: boolean
  readonly readParticipationScope?: () => ParticipationScope
  readonly readParticipationScopeMissionId?: () => string | null
  readonly readParticipationScopeStatus?: () => 'loading' | 'ready' | 'error'
  readonly subscribeParticipationScope?: (
    listener: (reason?: 'scope' | 'status') => void,
  ) => () => void
  readonly applyParticipantRoster?: (
    devices: readonly TrackingSnapshot['devices'][number][],
    options?: { readonly complete: boolean, readonly rosterObservationId?: string, readonly lastKnown?: boolean, readonly readStartedAt?: number },
  ) => void | Promise<void>
  readonly applyParticipantGroups?: (
    groups: readonly NormalizedTraccarGroup[],
    options?: { readonly rejectedCount?: number, readonly devicesUnread?: boolean, readonly readStartedAt?: number },
  ) => void | Promise<void>
  /**
   * Accepts one startup catalogue read (groups and devices together) through
   * the participant runtime's acceptance path; resolves to why it was not
   * accepted cleanly, or null [DON-402].
   */
  readonly applyParticipantCatalogue?: (
    catalogue: ParticipantCatalogue,
  ) => Promise<string | null | undefined> | undefined
  /** Forgets the participant group list when tracking disconnects [DON-402]. */
  readonly clearParticipantCatalogue?: () => void
  /** Resets the participant draft and catalogue for a different server or account [DON-402]. */
  readonly resetParticipantConnection?: () => void
  /**
   * Marks the participant catalogue as read on an earlier connection when
   * tracking reconnects on the same server and username: a new password or
   * token, or a plain reconnect [DON-402].
   */
  readonly supersedeParticipantCatalogue?: () => void
  readonly applyParticipantRosterError?: (message: string | null) => void
  /**
   * Registers the on-demand Traccar catalogue reader used when mission setup
   * or Add group opens [DON-330]. Returns the function that unregisters it.
   */
  readonly registerParticipantCatalogueSource?: (
    source: ParticipantCatalogueSource,
  ) => () => void
  /** Test-only override for the bounded participant-scope admission deadline. */
  readonly participantScopeReadyTimeoutMs?: number
  readonly now?: () => Date
}

const DEFAULT_TRACKING_RUNTIME_LOGGER: TrackingRuntimeLogger = {
  warn: (message, error) => {
    console.warn(message, error)
  },
}

const trackingCacheIdentityTokens = new WeakMap<object, number>()
export type { ParticipantHistoryRetryOutcome }

export type TrackingRuntimeStop = (() => Promise<void>) & {
  readonly reconfigure?: (dependencies: StartTrackingRuntimeDependencies) => Promise<void>
  /**
   * Fetches incomplete participant history now, skipping any backoff still
   * running, without touching the live connection. Never finishes a mission.
   */
  readonly retryParticipantHistoryNow?: () => Promise<ParticipantHistoryRetryOutcome>
}
const breadcrumbRendererSessionId = createBreadcrumbRendererSessionId()
let nextTrackingCacheIdentityToken = 1
let nextTrackingRuntimeGeneration = 0
let activeTrackingRuntimeGeneration = 0
let clearActiveBreadcrumbTransferStatus: (() => void) | null = null
let trackingPersistenceTail: Promise<void> = Promise.resolve()
let trackingCacheWriteTail: Promise<unknown> = Promise.resolve()
let breadcrumbStorageQueryTail: Promise<void> = Promise.resolve()

/**
 * Starts the tracking runtime behind an explicit orchestration boundary.
 */
export async function startTrackingRuntime(
  dependencies: StartTrackingRuntimeDependencies,
): Promise<TrackingRuntimeStop> {
  clearActiveBreadcrumbTransferStatus?.()
  clearActiveBreadcrumbTransferStatus = null
  const runtimeGeneration = ++nextTrackingRuntimeGeneration
  activeTrackingRuntimeGeneration = runtimeGeneration
  const now = dependencies.now ?? (() => new Date())
  const logger = dependencies.logger ?? DEFAULT_TRACKING_RUNTIME_LOGGER
  let persistedPositionKeyCache: PersistedPositionKeyCache | null = null
  let latestTrackingStatus: TrackingConnectionStatus | null = null
  // Routine breadcrumbs are recorded only when they say something new, so a
  // long mission cannot push lifecycle and evidence events out of the report.
  let lastStatusDiagnosticKey: string | null = null
  let lastSnapshotDiagnostic: { readonly key: string; readonly atMs: number } | null = null
  // Repeats not recorded since the last breadcrumb of that kind; the next one
  // carries the count so the report shows the thinning.
  let suppressedStatusDiagnostics = 0
  let suppressedSnapshotDiagnostics = 0
  let breadcrumbTransferProgress: NonNullable<TrackingConnectionStatus['savedHistoryTransfer']> | null = null
  const retirementFailures = new Map<TrackingRuntimePoller, unknown>()
  let trackingCacheWarningActive = false
  let trackingCacheMissionWarningActive = false
  let trackingCacheReadWarningActive = false
  let cachedOperationalDataWarning: string | null = null
  let missionPersistenceWarningActive = false
  // The poller's live trail may be missing fixes a write committed without a
  // confirmed answer; the storage warning stays until it has re-read the
  // store [DON-338 round 10].
  let trailAwaitingStoreAgreement = false
  // Distinct fixes the store refused and reused Traccar ids it kept as
  // conflicts, for the active mission [DON-338 STO-1, STO-3].
  let storeWriteTotals: StoreWriteTotals | null = null
  let droppedPersistedBreadcrumbCount = 0
  let lastDroppedBreadcrumbDiagnosticKey: string | null = null
  let nextBreadcrumbQueryRequestSequence = 0
  let selectedSeedController: AbortController | undefined
  let participantBackfillInFlight = false
  let participantBackfillTask: Promise<void> | null = null
  const participantBackfillRetryStates = new Map<string, ParticipantBackfillRetryState>()
  let lastParticipantBackfillKey: string | null = null
  let lastParticipantBackfillMissingDevicesKey: string | null = null
  let participantBackfillMissingDevices: {
    readonly missionId: string
    readonly deviceIds: readonly string[]
  } | null = null
  /** Checkpoints whose last answer held another device's rows, until one settles. */
  const participantBackfillWrongDevice = new Map<string, ParticipantBackfillCheckpoint>()
  /** Why each checkpoint's last try failed, until it settles, or the mission or connection changes [DON-472]. */
  const participantBackfillFailures = new Map<string, {
    readonly missionId: string
    readonly deviceId: string
    readonly reason: string
  }>()
  let participantBackfillRetryTimer: ReturnType<typeof setTimeout> | null = null
  // Try again pressed while a pass was running: run another as soon as it ends.
  let participantBackfillRetryRequested = false
  // Try again presses still waiting for a pass to say what it really did.
  let participantHistoryRetryWaiters: Array<(outcome: ParticipantHistoryRetryOutcome) => void> = []
  let participantBackfillWakeRequested = false
  const participantScopeWaiters = new Set<() => void>()
  const participantScopeReadyTimeoutMs = dependencies.participantScopeReadyTimeoutMs
    ?? DEFAULT_PARTICIPANT_SCOPE_READY_TIMEOUT_MS
  let acceptingRuntimeUpdates = true
  /** Clears only this runtime's advisory status before another runtime takes ownership. */
  const clearBreadcrumbTransferStatus = () => {
    if (runtimeGeneration !== activeTrackingRuntimeGeneration) return
    if (breadcrumbTransferProgress !== null) {
      breadcrumbTransferProgress = null
      refreshTrackingStatus()
    }
  }
  clearActiveBreadcrumbTransferStatus = clearBreadcrumbTransferStatus
  const operationalPositionRetention = createOperationalPositionRetention()
  const currentTransportFreshness = createCurrentTransportFreshness()
  let deferredOperationalSnapshot: {
    readonly snapshot: TrackingSnapshot
    readonly historyResetKey: string | null
    readonly cachedAt?: string
  } | null = null
  let trustedOperationalScope: {
    readonly contextKey: string
    readonly scope: ParticipationScope
    readonly acceptedAt: number
  } | null = null
  /**
   * The snapshot last published to the live map, already participation
   * filtered, before transport freshness is applied. A removal narrows it at
   * once, even when no further poll arrives [DON-374]. It is never used to
   * add anyone or to refresh a fix: that waits for the next poll.
   */
  let lastPublishedOperational: {
    readonly snapshot: TrackingSnapshot
    readonly contextKey: string
    readonly trailDeviceIds: ReadonlySet<string>
  } | null = null
  let liveCurrentSnapshotContextKey: string | null | undefined
  const currentContacts = new Set<string>()
  let savedCutIndex: {
    rows: readonly { deviceId: string; time: number | null }[]
    times: Map<string, Set<number>>
    latest: Map<string, number>
  } | undefined
  let cacheReadActive = true
  let pendingMissionCache: {
    readonly snapshot: TrackingSnapshot
    readonly missionId: string | null
    readonly cachedAt: string
  } | null = null
  const participantBackfillAbortController = new AbortController()
  let unregisterMissionEvidenceSettler: () => void = () => undefined
  const participantHistoryExclusions = createParticipantHistoryExclusionReader({
    read: () => dependencies.missionStore.listParticipantHistoryExclusions,
    currentMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
    isActive: () => acceptingRuntimeUpdates && runtimeGeneration === activeTrackingRuntimeGeneration,
    onChange: () => { refreshTrackingStatus() },
    publish: applyParticipantHistoryExclusions,
    logger,
  })

  /** Shares the current mission's failure reasons, unless this runtime has stopped or been replaced. */
  function publishParticipantBackfillFailures(): void {
    if (!acceptingRuntimeUpdates || runtimeGeneration !== activeTrackingRuntimeGeneration) return
    const missionId = useMissionStore.getState().currentMission?.id ?? null
    const current = [...participantBackfillFailures.values()].filter((failure) => failure.missionId === missionId)
    applyParticipantHistoryFailures(missionId === null || current.length === 0 ? null : {
      missionId, byDeviceId: Object.fromEntries(current.map((failure) => [failure.deviceId, failure.reason])),
    })
  }
  publishParticipantBackfillFailures()

  if (dependencies.config === null) {
    latestTrackingStatus = {
      mode: 'idle',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: null,
      warning: dependencies.idleWarning ?? 'Tracking is not configured.',
      warningCodes: [dependencies.idleWarningCode ?? 'tracking_not_configured'],
    }
    dependencies.applyStatus(latestTrackingStatus)
    // Saved trails still show without a connection, so what is missing from
    // them must too. This reads only the mission store.
    const unsubscribeMission = useMissionStore.subscribe((state, previousState) => {
      if (state.currentMission?.id === previousState.currentMission?.id) return
      if (runtimeGeneration !== activeTrackingRuntimeGeneration) return
      participantHistoryExclusions.clear()
      refreshTrackingStatus()
      void participantHistoryExclusions.refresh()
    })
    void participantHistoryExclusions.refresh()

    return Object.assign(
      async () => {
        participantHistoryExclusions.dispose()
        acceptingRuntimeUpdates = false
        unsubscribeMission()
        invalidateTrackingRuntimeGeneration(runtimeGeneration)
      },
      { retryParticipantHistoryNow: async () => PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED },
    )
  }

  const { createDeferredMissionEvidenceQueue } = await import('./deferred-mission-evidence')
  const deferredMissionEvidence = createDeferredMissionEvidenceQueue<TrackingSnapshot>({
    capacity: 8,
    isPaused: missionId => useMissionStore.getState().currentMission?.id === missionId &&
      readParticipationScopeStatus() !== 'ready',
    beginObservation: dependencies.beginMissionEvidenceObservation ?? ((missionId) => ({
      missionId,
      complete: () => undefined,
    })),
    persist: async (missionId, snapshot) => {
      if (
        readParticipationScopeStatus() !== 'ready' ||
        useMissionStore.getState().currentMission?.id !== missionId
      ) {
        throw new Error(
          'Deferred mission evidence cannot be scoped to its accepting mission.',
        )
      }
      await enqueueMissionPersistence(
        limitSnapshotForMissionPersistence(
          filterMissionEvidenceSnapshot(snapshot),
          dependencies.maxPersistedPositionsPerSnapshot,
        ),
        missionId,
      )
      await applyMissionPersistenceResult(
        { status: 'fulfilled', value: undefined },
        missionId,
      )
    },
    onPersistenceFailure: (_missionId, error) => {
      logger.warn('Deferred mission persistence failed.', error)
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : null
      const failureCode = typeof code === 'string' && /^(?:SQLITE_[A-Z_]{1,48}|E[A-Z]{1,24})$/u.test(code)
        ? code
        : error instanceof Error && error.name === 'AbortError' ? 'ABORTED' : 'PERSISTENCE_FAILED'
      void Promise.resolve(dependencies.recordDiagnosticEvent?.({
        level: 'warn', category: 'tracking', event: 'tracking_deferred_persistence_failure',
        fields: { failureCode },
      })).catch((diagnosticError: unknown) => logger.warn('Persistence failure diagnostic could not be recorded.', diagnosticError))
    },
    onEvidenceLoss: (_missionId, reason) => {
      void Promise.resolve().then(() => dependencies.recordDiagnosticEvent?.({
        level: 'warn', category: 'tracking', event: 'tracking_deferred_evidence_loss',
        fields: { reason, lostPayloadCount: 1 },
      })).catch((error: unknown) => logger.warn('Evidence-loss diagnostic could not be recorded.', error))
    },
    markEvidenceLoss: async (missionId, reason) => {
      await retainMissionEvidenceLoss(
        missionId,
        reason,
        new Error(
          'Accepted tracking evidence could not be participation-scoped before release.',
        ),
      )
    },
    payloadKey: createMissionEvidencePayloadKey,
  })
  const trackingCacheWriteLane = createLatestTrackingCacheWriteLane({
    write: (contents) => enqueueTrackingCacheWrite(
      runtimeGeneration,
      dependencies.cache,
      contents,
    ),
    onFailure: (error) => {
      logger.warn('Tracking cache update failed.', error)
      if (
        runtimeGeneration === activeTrackingRuntimeGeneration &&
        !trackingCacheWarningActive
      ) {
        trackingCacheWarningActive = true
        refreshTrackingStatus()
        void dependencies.recordDiagnosticEvent?.({
          level: 'warn',
          category: 'tracking',
          event: 'tracking_cache_write_failed',
          fields: {},
        })
      }
    },
    onSuccess: () => {
      if (
        runtimeGeneration === activeTrackingRuntimeGeneration &&
        trackingCacheWarningActive
      ) {
        trackingCacheWarningActive = false
        refreshTrackingStatus()
        void dependencies.recordDiagnosticEvent?.({
          level: 'info',
          category: 'tracking',
          event: 'tracking_cache_write_recovered',
          fields: {},
        })
      }
    },
  })

  const cacheReadMissionId = currentOperationalMissionId() ??
    useMissionStore.getState().recoverableMission?.id ?? null
  let cacheReadPromise: Promise<string | null>
  try {
    cacheReadPromise = dependencies.cache.read()
  } catch (error) {
    cacheReadPromise = Promise.reject(error)
  }
  let startupContacts: readonly NormalizedTrackingPosition[] = []
  let startupCachedAt: string | null = null
  const cacheReady = cacheReadPromise.then(
    (cachedContents) => {
      if (!cacheReadActive || !acceptingRuntimeUpdates ||
        runtimeGeneration !== activeTrackingRuntimeGeneration) return
      applyCachedTrackingContents(cachedContents, cacheReadMissionId)
    },
    (error: unknown) => {
      if (!cacheReadActive || !acceptingRuntimeUpdates ||
        runtimeGeneration !== activeTrackingRuntimeGeneration) return
      trackingCacheReadWarningActive = true
      latestTrackingStatus ??= {
        mode: 'offline',
        consecutiveFailures: 0,
        recovered: false,
        lastSuccessAt: null,
        warning: null,
      }
      logger.warn('Tracking cache could not be read.', error)
      dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
    },
  )

  let client = dependencies.createClient({
    ...dependencies.config,
    ...(dependencies.recordTrackingPollDiagnostic === undefined
      ? {}
      : { recordRequestDiagnostic: dependencies.recordTrackingPollDiagnostic }),
  })
  let pollerGeneration = 0
  const retiringPollers = new Map<TrackingRuntimePoller, Promise<void>>()
  const initialClient = client
  let unregisterCatalogueSource: () => void = () => undefined
  // Every participant catalogue read (startup preload or on-demand refresh)
  // takes the next number. Groups and devices are tracked apart: a preload
  // publishes each part only if no later read has supplied that part, so an
  // older answer never overwrites a newer one, and a newer read that fails
  // (wholly or for one part) does not discard a usable older one [DON-402].
  let catalogueReadSequence = 0
  const lastAppliedCatalogueRead = { groups: 0, devices: 0 }
  /** The newest-read guard a preload with this sequence uses for each part. */
  const catalogueReadGuard = (readSequence: number): CatalogueReadGuard => ({
    isNewest: (part) => readSequence > lastAppliedCatalogueRead[part],
    claim: (part) => {
      if (readSequence <= lastAppliedCatalogueRead[part]) return false
      lastAppliedCatalogueRead[part] = readSequence
      return true
    },
  })
  // The server and account the participant draft was built against; a new
  // one resets the draft, because provider IDs are not identities across
  // servers or accounts [DON-402]. Kept in memory only.
  let lastConnection: TrackingRuntimeConfig | null = dependencies.config
  // Keep the address through a disconnect, never the previous mission's lock.
  let missionServer = dependencies.config?.baseUrl ?? ''
  /** Replaces the registered catalogue reader with one bound to the current client. */
  function registerCatalogueSourceForCurrentClient(): void {
    unregisterCatalogueSource()
    unregisterCatalogueSource = () => undefined
    const sourceClient = client
    if (dependencies.missionModelEnabled !== true || sourceClient === null) return
    const register = dependencies.registerParticipantCatalogueSource
    if (register === undefined) return
    unregisterCatalogueSource = register(async () => {
      const isCurrent = (): boolean => acceptingRuntimeUpdates &&
        runtimeGeneration === activeTrackingRuntimeGeneration && client === sourceClient
      if (!isCurrent()) return null
      const readSequence = ++catalogueReadSequence
      const discovery = await fetchParticipantCatalogue(sourceClient)
      if (!isCurrent()) return null
      // An older preload may still supply groups after a group outage, but
      // it must not overwrite the devices supplied by this refresh.
      if (discovery.devices !== null) {
        if (discovery.groupReadError === undefined) {
          lastAppliedCatalogueRead.groups = Math.max(lastAppliedCatalogueRead.groups, readSequence)
        }
        lastAppliedCatalogueRead.devices = Math.max(lastAppliedCatalogueRead.devices, readSequence)
      }
      return discovery
    })
  }
  registerCatalogueSourceForCurrentClient()
  if (dependencies.missionModelEnabled === true) {
    const readSequence = ++catalogueReadSequence
    void preloadParticipantDiscovery(
      client,
      dependencies,
      logger,
      () => acceptingRuntimeUpdates &&
        runtimeGeneration === activeTrackingRuntimeGeneration && client === initialClient,
      catalogueReadGuard(readSequence),
    )
  }
  /** Makes one device's history target durable before its request may go to Traccar. */
  const recordHistoryRequest = async (input: TrackingHistoryRequestInput): Promise<void> => {
    if (!acceptingRuntimeUpdates) throw new Error('Tracking generation stopped before history request recording.')
    let requestedFrom = input.historyFrom
    let recorded = false
    try {
      await enqueueTrackingPersistence(runtimeGeneration, async () => {
        if (!acceptingRuntimeUpdates) throw new Error('Tracking generation stopped before history request recording.')
        const mission = await dependencies.missionStore.getActiveMission()
        if (mission?.id !== input.expectedMissionId) throw new Error('Mission changed before history request was recorded.')
        await waitForParticipantScopeReady(input.expectedMissionId)
        const scoped = scopeHistoryPersistenceInput({ ...input, phase: 'initial', reconciledUntil: input.requestedUntil, positions: [] })
        if (scoped.historyFrom === null) throw new Error('No authorized mission history exists in this request window.')
        requestedFrom = scoped.historyFrom
        const persist = dependencies.missionStore.persistTrackingPositionsBulk ?? dependencies.missionStore.persistTrackingHistoryBatch
        if (persist === undefined) throw new Error('Durable history request recording is unavailable.')
        await persist({ mission_id: mission.id, positions: [], checkpoints: [], requests: [{
          device_id: input.deviceId, history_from: scoped.historyFrom, requested_until: input.requestedUntil,
        }] })
        recorded = true
      })
      if (!recorded) throw new Error('Tracking generation stopped before history request recording.')
      await recoverHistoryAdmission(input.expectedMissionId, input.deviceId, requestedFrom, input.requestedUntil)
    } catch (error) {
      recordHistoryAdmissionFailure(input.expectedMissionId, input.deviceId, requestedFrom, input.requestedUntil)
      logger.warn('History request target could not be saved; retrieval will retry without a completeness claim.', error)
      throw error
    }
  }

  /**
   * Makes several devices' history targets durable in one transaction. A device
   * with no authorized window never enters it, and if the shared write fails
   * each device is recorded on its own, so one bad device blocks only itself
   * and every failure stays visible per device [audit P1].
   */
  const recordHistoryRequests = async (
    inputs: readonly TrackingHistoryRequestInput[],
  ): Promise<readonly PromiseSettledResult<void>[]> => {
    let recordedFrom: readonly (string | null)[] = []
    try {
      await enqueueTrackingPersistence(runtimeGeneration, async () => {
        if (!acceptingRuntimeUpdates) throw new Error('Tracking generation stopped before history request recording.')
        const missionId = inputs[0]?.expectedMissionId
        if (missionId === undefined || inputs.some((input) => input.expectedMissionId !== missionId)) {
          throw new Error('Grouped history requests must belong to one mission.')
        }
        const mission = await dependencies.missionStore.getActiveMission()
        if (mission?.id !== missionId) throw new Error('Mission changed before history requests were recorded.')
        await waitForParticipantScopeReady(missionId)
        const scopedFrom = inputs.map((input) => scopeHistoryPersistenceInput({
          ...input, phase: 'initial', reconciledUntil: input.requestedUntil, positions: [],
        }).historyFrom)
        const requests = inputs.flatMap((input, index) => {
          const historyFrom = scopedFrom[index]
          return historyFrom === null || historyFrom === undefined
            ? []
            : [{ device_id: input.deviceId, history_from: historyFrom, requested_until: input.requestedUntil }]
        })
        const persist = dependencies.missionStore.persistTrackingPositionsBulk ?? dependencies.missionStore.persistTrackingHistoryBatch
        if (persist === undefined) throw new Error('Durable history request recording is unavailable.')
        if (requests.length > 0) await persist({ mission_id: missionId, positions: [], checkpoints: [], requests })
        recordedFrom = scopedFrom
      })
    } catch (error) {
      logger.warn('History request targets could not be saved together; saving each tracker separately.', error)
    }
    return Promise.allSettled(inputs.map(async (input, index) => {
      const from = recordedFrom[index]
      // Not recorded by the shared write: record it alone, with its own failure handling.
      if (from === null || from === undefined) return recordHistoryRequest(input)
      try {
        await recoverHistoryAdmission(input.expectedMissionId, input.deviceId, from, input.requestedUntil)
      } catch (error) {
        recordHistoryAdmissionFailure(input.expectedMissionId, input.deviceId, from, input.requestedUntil)
        logger.warn('History request target could not be saved; retrieval will retry without a completeness claim.', error)
        throw error
      }
    }))
  }
  /** Waits for its own turn in the save queue, then runs one save. */
  const inOwnTurn: RunTrackingSave = (save) => enqueueTrackingPersistence(runtimeGeneration, save)
  /** Saves several devices' chunks of one phase in one transaction. */
  const persistChunksTogether = async (
    phase: 'initial' | 'incremental',
    inputs: readonly TrackingHistoryChunkPersistenceInput[],
    runSave: RunTrackingSave,
  ): Promise<TrackingHistoryStoreAnswer> => {
    let changedPositionCount = 0
    let keptPositions: readonly NormalizedTrackingPosition[] = []
    // Fixes handed to the store whose saving has not been confirmed.
    let unconfirmedPositionCount = 0
    try {
      await runSave(async () => {
        const firstInput = inputs[0]
        if (firstInput === undefined) {
          return
        }
        if (
          firstInput.phase !== phase ||
          firstInput.expectedMissionId === null ||
          inputs.some(
            (input) =>
              input.phase !== phase ||
              input.expectedMissionId !== firstInput.expectedMissionId,
          )
        ) {
          throw new Error(
            `Tracking history wave must contain ${phase} chunks for one mission.`,
          )
        }
        const activeMission = await dependencies.missionStore.getActiveMission()
        if (activeMission?.id !== firstInput.expectedMissionId) {
          throw new Error(
            'Tracking history mission changed before the wave could be persisted.',
          )
        }
        await waitForParticipantScopeReady(firstInput.expectedMissionId)
        const scopedInputs = inputs.map(scopeHistoryPersistenceInput)
        const sentPositions = scopedInputs.flatMap(({ positions: scopedPositions }) => scopedPositions)
        const positions = scopedInputs.flatMap(({ positions: scopedPositions }) =>
          scopedPositions.map((position) => ({
            source_position_id: position.id,
            device_id: position.device_id,
            lat: position.lat,
            lon: position.lon,
            altitude: position.altitude,
            speed: position.speed,
            battery: position.battery,
            accuracy: position.accuracy,
            source: position.source,
            timestamp: position.timestamp,
            timestamp_source: 'fix' as const,
            data_origin: position.data_origin,
          })),
        )
        const checkpoints = scopedInputs.flatMap(({ input, historyFrom }) =>
          historyFrom === null
            ? []
            : [{
                device_id: input.deviceId,
                history_from: historyFrom,
                ...(input.reconciledFrom === undefined ? {} : { reconciled_from: input.reconciledFrom }),
                reconciled_until: input.reconciledUntil,
              }])
        unconfirmedPositionCount = positions.length
        if (
          dependencies.missionStore.persistTrackingPositionsBulk !== undefined
        ) {
          const persisted = await dependencies.missionStore.persistTrackingPositionsBulk({
            mission_id: activeMission.id,
            positions,
            checkpoints,
          })
          applyStoreWriteOutcome(activeMission.id, persisted)
          changedPositionCount = persisted.changedPositionCount
          // Only what was sent and kept may be drawn; a missing or
          // malformed answer fails this write, so nothing from it is
          // drawn [DON-338].
          keptPositions = withoutRefusedPositions(
            sentPositions,
            readRefusedSourcePositions(persisted, sentPositions),
          )
          return
        }
        const persisted = await dependencies.missionStore.persistTrackingHistoryBatch?.({
          mission_id: activeMission.id,
          positions,
          checkpoints,
        })
        changedPositionCount = Array.isArray(persisted)
          ? persisted.length
          : positions.length
        // A legacy writer names no refused rows; never reached in the
        // Electron app, whose bridge always offers the bulk writer.
        keptPositions = sentPositions
      })
      dependencies.notifyDurablePositionChange?.(changedPositionCount)
      if (
        runtimeGeneration === activeTrackingRuntimeGeneration &&
        missionPersistenceWarningActive
      ) {
        missionPersistenceWarningActive = false
        refreshTrackingStatus()
      }
      return { keptPositions }
    } catch (error) {
      // The store may have committed before its answer was lost or
      // unreadable. The retry then finds those fixes already stored and
      // reports no change, so ask for the recorded dots to be read
      // again now [audit P1].
      if (unconfirmedPositionCount > 0) {
        dependencies.notifyDurablePositionChange?.(unconfirmedPositionCount)
      }
      // Each chunk of a failed group is saved on its own next, and that write
      // records any fix truly not saved. A loss recorded here would claim fixes
      // that are about to be stored [audit P1] [DON-464].
      logger.warn('Tracking fixes could not be saved together; saving each tracker separately.', error)
      throw error
    }
  }
  /**
   * Saves the live chunks that joined one turn of the save queue. If the shared
   * transaction fails, each chunk is saved on its own within the same turn, so
   * no save queued later can reach the store before them [audit P1].
   */
  const persistJoinableHistoryChunks: PersistJoinableHistoryChunks = (takeInputs) => {
    const answers: Promise<TrackingHistoryStoreAnswer>[] = []
    /** Adds one chunk's own save, which also records its loss if it fails. */
    const saveAlone = (input: TrackingHistoryChunkPersistenceInput, runSave: RunTrackingSave): void => {
      const answer = hooks.persistHistoryChunk(input, runSave)
      // The poller receives this failure once the whole turn has ended.
      answer.catch(() => undefined)
      answers.push(answer)
    }
    const turn = inOwnTurn(async () => {
      const inputs = takeInputs()
      if (inputs.length > 1) {
        try {
          const answer = await persistChunksTogether('incremental', inputs, (save) => save())
          answers.push(...inputs.map(() => Promise.resolve(answer)))
          return
        } catch {
          // Already logged; each chunk below settles for itself.
        }
      }
      for (const input of inputs) {
        let written: Promise<void> = Promise.resolve()
        saveAlone(input, (save) => (written = runInTrackingGeneration(runtimeGeneration, save)))
        // Only the write itself holds the turn, not the recording of its loss.
        await written.catch(() => undefined)
      }
    })
    const queuedAs = trackingPersistenceTail
    return {
      isLastQueued: () => trackingPersistenceTail === queuedAs,
      answers: turn.catch((reason: unknown) => {
        // The turn never started, so nothing was saved: every chunk is a loss.
        for (const input of takeInputs()) saveAlone(input, () => Promise.reject(reason))
      }).then(() => answers),
    }
  }
  const hooks = {
    onTrailStoreAgreementChange: (awaitingAgreement) => {
      if (
        runtimeGeneration !== activeTrackingRuntimeGeneration ||
        trailAwaitingStoreAgreement === awaitingAgreement
      ) return
      trailAwaitingStoreAgreement = awaitingAgreement
      refreshTrackingStatus()
    },
    persistHistoryRequest: recordHistoryRequest,
    persistHistoryRequests: recordHistoryRequests,
    ...(dependencies.missionStore.listBreadcrumbPositions === undefined
      ? {}
      : {
          getCanonicalBreadcrumbs: (
            expectedMissionId: string,
            signal?: AbortSignal,
          ) => enqueueCanonicalBreadcrumbQuery(expectedMissionId, signal),
        }),
    ...(dependencies.missionStore.persistTrackingPositionsBulk === undefined &&
      dependencies.missionStore.persistTrackingHistoryBatch === undefined
      ? {}
      : {
          persistHistoryChunks: (inputs: readonly TrackingHistoryChunkPersistenceInput[]) =>
            persistChunksTogether('initial', inputs, inOwnTurn),
          persistJoinableHistoryChunks,
        }),
    persistHistoryChunk: async (
      input: TrackingHistoryChunkPersistenceInput,
      runSave: RunTrackingSave = inOwnTurn,
    ): Promise<TrackingHistoryChunkPersistenceResult> => {
      let changedPositionCount = 0
      let keptPositions: readonly NormalizedTrackingPosition[] = []
      try {
        await runSave(async () => {
          const activeMission = await dependencies.missionStore.getActiveMission()
          if (
            input.expectedMissionId === null ||
            activeMission?.id !== input.expectedMissionId
          ) {
            throw new Error(
              'Tracking history mission changed before the chunk could be persisted.',
            )
          }
          await waitForParticipantScopeReady(input.expectedMissionId)
          const scopedInput = scopeHistoryPersistenceInput(input)
          // Legacy writers below name no refused rows, so what they were sent
          // is what they kept. The Electron bridge always offers the bulk
          // writer, so the app never reaches them [DON-338 round 10].
          const legacyKept: readonly NormalizedTrackingPosition[] = scopedInput.positions
          const positions = scopedInput.positions.map((position) => ({
            source_position_id: position.id,
            device_id: position.device_id,
            lat: position.lat,
            lon: position.lon,
            altitude: position.altitude,
            speed: position.speed,
            battery: position.battery,
            accuracy: position.accuracy,
            source: position.source,
            timestamp: position.timestamp,
            timestamp_source: 'fix' as const,
            data_origin: position.data_origin,
          }))
          if (
            dependencies.missionStore.persistTrackingPositionsBulk !== undefined
          ) {
            const persisted = await dependencies.missionStore.persistTrackingPositionsBulk({
              mission_id: activeMission.id,
              positions,
              checkpoints: scopedInput.historyFrom === null
                ? []
                : [{
                    device_id: input.deviceId,
                    history_from: scopedInput.historyFrom,
                    reconciled_until: input.reconciledUntil,
                    ...(input.reconciledFrom === undefined ? {} : { reconciled_from: input.reconciledFrom }),
                  }],
            })
            applyStoreWriteOutcome(activeMission.id, persisted)
            changedPositionCount = persisted.changedPositionCount
            // Only what was sent and kept may be drawn; a missing or
            // malformed answer fails this write, so nothing from it is drawn
            // [DON-338].
            keptPositions = withoutRefusedPositions(
              scopedInput.positions,
              readRefusedSourcePositions(persisted, scopedInput.positions),
            )
            return
          }
          if (
            dependencies.missionStore.persistTrackingHistoryBatch !== undefined
          ) {
            const persisted = await dependencies.missionStore.persistTrackingHistoryBatch({
              mission_id: activeMission.id,
              positions,
              checkpoints: scopedInput.historyFrom === null
                ? []
                : [{
                    device_id: input.deviceId,
                    history_from: scopedInput.historyFrom,
                    reconciled_until: input.reconciledUntil,
                    ...(input.reconciledFrom === undefined ? {} : { reconciled_from: input.reconciledFrom }),
                  }],
            })
            changedPositionCount = Array.isArray(persisted) ? persisted.length : 0
            keptPositions = legacyKept
            return
          }
          if (positions.length === 0) {
            return
          }
          if (dependencies.missionStore.addPositionsBulk !== undefined) {
            const persisted = await dependencies.missionStore.addPositionsBulk({
              mission_id: activeMission.id,
              positions,
            })
            changedPositionCount = Array.isArray(persisted)
              ? persisted.length
              : positions.length
            keptPositions = legacyKept
            return
          }
          for (const position of positions) {
            await dependencies.missionStore.addPosition({
              mission_id: activeMission.id,
              ...position,
            })
            changedPositionCount += 1
          }
          keptPositions = legacyKept
        })
        if (
          runtimeGeneration === activeTrackingRuntimeGeneration &&
          missionPersistenceWarningActive
        ) {
          missionPersistenceWarningActive = false
          refreshTrackingStatus()
        }
        dependencies.notifyDurablePositionChange?.(changedPositionCount)
        return { changed: changedPositionCount > 0, keptPositions }
      } catch (error) {
        await retainMissionPersistenceFailure(
          error,
          input.expectedMissionId,
          'Tracking history chunk persistence failed.',
        )
        throw error
      }
    },
    waitForCurrentEvidenceCapacity: (signal) => deferredMissionEvidence.waitForCapacity(signal),
    reserveCurrentEvidenceCapacity: (signal) => deferredMissionEvidence.reserveCapacity(signal),
    onCurrentSnapshot: (snapshot, context, observation) => {
      const publishOperational = !context.suppressOperationalPublication &&
        isOperationalMissionCurrent(context.historyResetKey)
      if (publishOperational) {
        applyParticipantRosterWithoutBlocking(snapshot.devices, context)
        snapshot = protectOmittedContacts(snapshot)
      }
      const missionEvidenceId = context.missionEvidenceId === undefined
        ? context.historyResetKey
        : context.missionEvidenceId
      if (missionEvidenceId !== null) {
        const admitted = deferredMissionEvidence.enqueueOwned(
          missionEvidenceId,
          createCurrentMissionEvidenceSnapshot(snapshot),
          observation,
        )
        if (!admitted) {
          throw new Error(
            'Current tracking evidence observation did not match its accepting mission.',
          )
        }
        observation.claim()
        if (readParticipationScopeStatus() !== 'loading') {
          deferredMissionEvidence.requestFlushMission(missionEvidenceId)
        }
      }

      // Custody above is independent: a stale operational callback must still
      // settle evidence already accepted by its original mission.
      if (!publishOperational) return

      clearRejectedCacheWarningOnLivePositions(snapshot)
      // An accepted empty current response is still authoritative. It must
      // prevent a slower startup cache read from resurrecting stale positions.
      liveCurrentSnapshotContextKey = context.historyResetKey
      for (const fix of snapshot.positions) currentContacts.add(fix.device_id)
      currentTransportFreshness.observeCurrent(snapshot)
      const operationalSnapshot = filterOperationalSnapshot(
        snapshot,
        context.historyResetKey ?? 'no-active-mission',
      )
      if (operationalSnapshot === null) {
        deferredOperationalSnapshot = {
          snapshot,
          historyResetKey: context.historyResetKey,
        }
        refreshTrackingStatus()
      } else {
        publishOperationalSnapshot(operationalSnapshot)
      }
      if (dependencies.writeCache !== false && context.suppressTrackingCache !== true) {
        void queueTrackingCacheWrite(snapshot, context.historyResetKey)
      }
    },
    onSnapshot: async (snapshot, context) => {
      const snapshotMissionId = context === undefined
        ? currentOperationalMissionId() : context.historyResetKey
      const publishOperational = !context?.suppressOperationalPublication &&
        isOperationalMissionCurrent(snapshotMissionId)
      if (publishOperational) {
        clearRejectedCacheWarningOnLivePositions(snapshot)
        // History/fallback publication is also an accepted live context. It
        // must fence a slower startup cache read just like the current path.
        liveCurrentSnapshotContextKey = snapshotMissionId
      }
      if (publishOperational) {
        applyParticipantRosterWithoutBlocking(snapshot.devices, context)
        snapshot = protectOmittedContacts(snapshot)
      }
      const missionEvidenceId = context?.missionEvidenceId === undefined
        ? context?.historyResetKey ?? null
        : context.missionEvidenceId
      const missionEvidenceAccepted = context?.missionEvidenceId !== null
      const operationalSnapshot = filterOperationalSnapshot(
        snapshot,
        snapshotMissionId ?? 'no-active-mission',
        publishOperational,
      )
      const sideEffects: Promise<unknown>[] = []
      let missionPersistenceResultIndex: number | null = null
      if (operationalSnapshot === null) {
        if (publishOperational) deferredOperationalSnapshot = {
          snapshot,
          historyResetKey: snapshotMissionId,
        }
      } else if (publishOperational) {
        deferredOperationalSnapshot = null
        publishOperationalSnapshot(operationalSnapshot)
      }

      // A recently trusted selection can keep the map useful during a read.
      // Only a verified selection can decide which fixes enter mission history.
      const scopeStatus = readParticipationScopeStatus()
      if (operationalSnapshot === null || scopeStatus !== 'ready') {
        if (missionEvidenceAccepted && missionEvidenceId !== null) {
          if (scopeStatus === 'error') {
            missionPersistenceResultIndex = sideEffects.length
            sideEffects.push(Promise.reject(new Error('Participant selection is unavailable.')))
          } else if (!deferredMissionEvidence.enqueue(missionEvidenceId, snapshot)) {
            missionPersistenceResultIndex = sideEffects.length
            sideEffects.push(Promise.reject(new Error(
              'Mission evidence scope closed before deferred evidence was retained.',
            )))
          }
        }
        if (publishOperational) refreshTrackingStatus()
      } else if (missionEvidenceAccepted) {
        const missionEvidenceSnapshot = filterMissionEvidenceSnapshot(snapshot)
        missionPersistenceResultIndex = sideEffects.length
        sideEffects.push(enqueueMissionPersistence(
          limitSnapshotForMissionPersistence(
            missionEvidenceSnapshot,
            dependencies.maxPersistedPositionsPerSnapshot,
          ),
          missionEvidenceId,
        ))
      }
      const shouldWriteTrackingCache =
        dependencies.writeCache !== false && context?.suppressTrackingCache !== true && publishOperational

      if (shouldWriteTrackingCache) {
        sideEffects.push(queueTrackingCacheWrite(snapshot, snapshotMissionId))
      }

      await Promise.allSettled(sideEffects).then(async (results) => {
        const missionPersistenceResult = missionPersistenceResultIndex === null
          ? undefined
          : results[missionPersistenceResultIndex]
        await applyMissionPersistenceResult(missionPersistenceResult, missionEvidenceId)
      })
    },
    onStatusChange: (status) => {
      latestTrackingStatus = status
      dependencies.applyStatus(decorateTrackingStatus(status))
      // The warning's fixed problem identifiers mark a changed problem, so a
      // shrinking device list during catch-up is one problem and no names
      // reach the report [DON-321]. A long outage is recorded at 1, 2, 4, 8…
      // failures rather than on every retry.
      const warning = describeTrackingWarningForDiagnostics(status)
      const fields = {
        mode: status.mode,
        consecutiveFailures: status.consecutiveFailures,
        recovered: status.recovered,
        hasWarning: status.warning !== null,
        ...(warning ?? {}),
      }
      const statusKey = JSON.stringify([
        status.mode,
        failureCountBucket(status.consecutiveFailures),
        status.recovered,
        warning,
      ])
      if (statusKey === lastStatusDiagnosticKey) {
        suppressedStatusDiagnostics += 1
        return
      }
      lastStatusDiagnosticKey = statusKey
      const repeatsSuppressed = suppressedStatusDiagnostics
      suppressedStatusDiagnostics = 0
      void dependencies.recordDiagnosticEvent?.({
        level: status.mode === 'online' ? 'info' : 'warn',
        category: 'tracking',
        event: 'tracking_status_changed',
        fields: repeatsSuppressed > 0 ? { ...fields, repeatsSuppressed } : fields,
      })
    },
    onPollDiagnostic: (entry) => {
      dependencies.recordTrackingPollDiagnostic?.(entry)
    },
  } satisfies Partial<Parameters<TrackingRuntimePollerFactory>[1]>
  let poller = createOwnedPoller()

  /** Gives old transports evidence settlement rights without publication rights. */
  function createOwnedPoller(
    nextDependencies = dependencies,
    nextClient = client,
  ): TrackingRuntimePoller {
    const generation = pollerGeneration + 1
    // Legacy adapters without per-callback context stay bound to their
    // construction identity. Native pollers provide an explicit mission key.
    const fallbackMissionId = currentOperationalMissionId()
    const seedController = new AbortController()
    const candidate = nextDependencies.createPoller(nextClient, {
      ...hooks,
      ...createSeedHooks(seedController.signal),
      onCurrentSnapshot: (snapshot, context, observation) => hooks.onCurrentSnapshot(snapshot, {
        ...context, suppressOperationalPublication: generation !== pollerGeneration,
      }, observation),
      onSnapshot: (snapshot, context) => hooks.onSnapshot(snapshot, {
        ...context,
        // An implicit operational identity is not evidence admission.
        ...(context === undefined ? { missionEvidenceId: null } : {}),
        historyResetKey: context?.historyResetKey === undefined ? fallbackMissionId : context.historyResetKey,
        suppressOperationalPublication: generation !== pollerGeneration,
      }),
      onStatusChange: (status) => {
        if (generation === pollerGeneration) hooks.onStatusChange(status)
      },
      onTrailStoreAgreementChange: (awaitingAgreement) => {
        if (generation === pollerGeneration) hooks.onTrailStoreAgreementChange?.(awaitingAgreement)
      },
    })
    pollerGeneration = generation
    selectedSeedController?.abort()
    selectedSeedController = seedController
    // A new poller seeds its trail from the store, so a read-back the retired
    // one still owed is no longer needed.
    if (trailAwaitingStoreAgreement) {
      trailAwaitingStoreAgreement = false
      refreshTrackingStatus()
    }
    return candidate
  }

  /** Retains every retiring transport until final disposal joins its custody. */
  function retirePoller(previous: TrackingRuntimePoller): void {
    if (retiringPollers.has(previous)) return
    let stopping: Promise<void>
    try {
      // Revokes publication synchronously, before any queued response resumes.
      stopping = Promise.resolve(previous.stop())
    } catch (error) {
      stopping = Promise.reject(error)
    }
    const retirement = stopping.then(() => {
      if (retirementFailures.delete(previous)) refreshTrackingStatus()
    }).catch((error: unknown) => {
      retirementFailures.set(previous, error)
      logger.warn('Retiring tracking transport could not settle its evidence.', error)
      refreshTrackingStatus()
    }).finally(() => retiringPollers.delete(previous))
    retiringPollers.set(previous, retirement)
  }

  const unsubscribeMissionWake = useMissionStore.subscribe((state, previousState) => {
    if (state.phase === 'idle') missionServer = dependencies.config?.baseUrl ?? ''
    const missionId = state.currentMission?.id ?? null
    const previousMissionId = previousState.currentMission?.id ?? null
    if (missionId !== previousMissionId) {
      deferredOperationalSnapshot = null
      lastPublishedOperational = null
      operationalPositionRetention.reset()
      trustedOperationalScope = null
      liveCurrentSnapshotContextKey = undefined
      currentContacts.clear()
      currentTransportFreshness.reset()
      cachedOperationalDataWarning = null
      participantBackfillFailures.clear()
      publishParticipantBackfillFailures()
      participantHistoryExclusions.clear()
      refreshTrackingStatus()
      void participantHistoryExclusions.refresh()
      if (isOperationalMissionCurrent(missionId)) {
        dependencies.applySnapshot({ devices: [], positions: [], breadcrumbs: [] })
      }
    }
    if (pendingMissionCache !== null) {
      if (pendingMissionCache.missionId === missionId) {
        publishDeferredOperationalSnapshot()
      } else if (state.phase !== 'recovery' || state.recoverableMission?.id !== pendingMissionCache.missionId) {
        pendingMissionCache = null
      }
    }
    if (state.phase !== previousState.phase || missionId !== previousMissionId) {
      poller.requestPollNow?.()
    }
  })
  const unsubscribeParticipationScope = dependencies.subscribeParticipationScope?.((reason = 'scope') => {
    if (!acceptingRuntimeUpdates || runtimeGeneration !== activeTrackingRuntimeGeneration) return
    if (readParticipationScopeStatus() === 'ready') {
      if (deferredOperationalSnapshot !== null || pendingMissionCache !== null) {
        publishDeferredOperationalSnapshot()
      } else {
        narrowLiveMapToParticipants()
      }
      const currentMissionId = useMissionStore.getState().currentMission?.id
      if (currentMissionId !== undefined) {
        deferredMissionEvidence.requestFlushMission(currentMissionId)
      }
      if (reason === 'status') {
        poller.requestPollNow?.()
        scheduleParticipantBackfill()
      }
    }
    refreshTrackingStatus()
  }) ?? (() => undefined)
  try {
    unregisterMissionEvidenceSettler =
      dependencies.registerMissionEvidenceSettler?.((missionId) =>
        deferredMissionEvidence.settleMissionForFinish(
          missionId,
          readParticipationScopeStatus() === 'ready' &&
            useMissionStore.getState().currentMission?.id === missionId,
        )) ?? (() => undefined)
    poller.start()
    // Preserve the established immediate-cache behavior for an already
    // resolved read, without making a slow cache read a renderer startup gate.
    await Promise.resolve()
  } catch (error) {
    cacheReadActive = false
    unregisterMissionEvidenceSettler()
    unsubscribeMissionWake()
    unsubscribeParticipationScope()
    throw error
  }
  void participantHistoryExclusions.refresh()
  let selectedTransportStopped = false
  let evidenceSettled = false
  /** Admission may close only when no transport can transfer another observation. */
  const producersStopped = (): boolean => selectedTransportStopped &&
    retiringPollers.size === 0 && retirementFailures.size === 0
  const stop = createRuntimeCleanup([
    () => {
      clearBreadcrumbTransferStatus()
      if (clearActiveBreadcrumbTransferStatus === clearBreadcrumbTransferStatus) clearActiveBreadcrumbTransferStatus = null
      participantBackfillFailures.clear()
      publishParticipantBackfillFailures()
      participantHistoryExclusions.dispose()
      acceptingRuntimeUpdates = false
      selectedSeedController?.abort()
      settleParticipantHistoryRetry(PARTICIPANT_HISTORY_RETRY_RESTARTING)
      unregisterCatalogueSource()
      cacheReadActive = false
      for (const cancel of participantScopeWaiters) cancel()
      pendingMissionCache = null
      deferredOperationalSnapshot = null
      unsubscribeMissionWake()
      unsubscribeParticipationScope()
    },
    async () => { await poller.stop(); selectedTransportStopped = true },
    async () => {
      await Promise.all([...retiringPollers.values()])
      for (const previous of retirementFailures.keys()) retirePoller(previous)
      await Promise.all([...retiringPollers.values()])
      if (retirementFailures.size > 0) {
        throw new AggregateError([...retirementFailures.values()], 'Retiring tracking evidence remains unsettled.')
      }
    },
    async () => {
      try {
        if (participantBackfillRetryTimer !== null) clearTimeout(participantBackfillRetryTimer)
        participantBackfillRetryTimer = null
        if (participantBackfillTask !== null) await participantBackfillTask
      } finally {
        participantBackfillAbortController.abort()
      }
    },
    async () => {
      const canPersist = (missionId: string): boolean =>
        readParticipationScopeStatus() === 'ready' &&
        useMissionStore.getState().currentMission?.id === missionId
      if (!producersStopped()) {
        await deferredMissionEvidence.drainAccepted(canPersist)
        throw new Error('Tracking producers remain unsettled; evidence admission stays open for retry.')
      }
      await deferredMissionEvidence.settleForStop(canPersist)
      evidenceSettled = true
      unregisterMissionEvidenceSettler()
    },
    async () => {
      await trackingCacheWriteLane.settle(producersStopped())
      if (!producersStopped()) throw new Error('Tracking cache admission remains open until producers stop.')
    },
    () => {
      if (!producersStopped() || !evidenceSettled) throw new Error('Tracking evidence ownership remains active for shutdown retry.')
      invalidateTrackingRuntimeGeneration(runtimeGeneration)
    },
  ])
  return Object.assign(stop, { reconfigure, retryParticipantHistoryNow })

  /**
   * Try again on a refused Finish (DON-376): clears every participant
   * history backoff so the next pass starts now, then starts it unless one is
   * already running. The live transport and positions are left alone, and the
   * durable checkpoints still decide when Finish is allowed.
   */
  async function retryParticipantHistoryNow(): Promise<ParticipantHistoryRetryOutcome> {
    if (!acceptingRuntimeUpdates || participantBackfillAbortController.signal.aborted) {
      return PARTICIPANT_HISTORY_RETRY_RESTARTING
    }
    if (dependencies.missionModelEnabled !== true ||
      dependencies.missionStore.listParticipantBackfillCheckpoints === undefined ||
      dependencies.missionStore.upsertParticipantBackfillCheckpoint === undefined ||
      (dependencies.missionStore.persistTrackingPositionsBulk === undefined &&
        dependencies.missionStore.persistTrackingHistoryBatch === undefined)) {
      return { kind: 'unavailable', reason: 'This version is not fetching earlier tracks. Tell your technical lead.' }
    }
    if (!hasBreadcrumbClient(client)) return PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED
    // The answer comes from the pass that actually runs this request: it
    // reports "started" only as it sends the history request, and any read
    // failure or nothing-to-fetch reaches the operator instead of the log.
    const outcome = new Promise<ParticipantHistoryRetryOutcome>((resolve) => {
      participantHistoryRetryWaiters.push(resolve)
    })
    clearParticipantBackfillBackoff()
    if (participantBackfillInFlight) {
      participantBackfillRetryRequested = true
    } else if (!scheduleParticipantBackfill()) {
      settleParticipantHistoryRetry(PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED)
    }
    const result = await outcome
    if (result.kind === 'started') {
      void Promise.resolve().then(() => dependencies.recordDiagnosticEvent?.({
        level: 'info', category: 'tracking', event: 'participant_history_retry_requested',
        fields: { unfetchableDevices: result.unfetchableDeviceCount },
      })).catch((error: unknown) => logger.warn('Participant history retry diagnostic could not be recorded.', error))
    }
    return result
  }

  /** Answers every Try again press still waiting on a pass. */
  function settleParticipantHistoryRetry(outcome: ParticipantHistoryRetryOutcome): void {
    const waiters = participantHistoryRetryWaiters
    participantHistoryRetryWaiters = []
    for (const resolve of waiters) resolve(outcome)
  }

  /** Words for Try again when the only devices left have no saved mission record. */
  function describeUnfetchableOnly(deviceIds: readonly string[]): ParticipantHistoryRetryOutcome {
    const devices = deviceIds.length === 1 ? `device ${deviceIds[0]}` : `devices ${deviceIds.join(', ')}`
    return {
      kind: 'unavailable',
      reason: `SAR Tracker has no saved record of ${devices} in this mission, so ${deviceIds.length === 1 ? 'its' : 'their'} earlier tracks cannot be fetched. See the PARTICIPANT HISTORY UNAVAILABLE warning.`,
    }
  }

  /** Lets every backed-off participant history checkpoint be fetched at once. */
  function clearParticipantBackfillBackoff(): void {
    for (const state of participantBackfillRetryStates.values()) state.retryAtMs = 0
    if (participantBackfillRetryTimer !== null) {
      clearTimeout(participantBackfillRetryTimer)
      participantBackfillRetryTimer = null
    }
  }


  /** Changes transport settings while one runtime retains all evidence custody. */
  async function reconfigure(next: StartTrackingRuntimeDependencies): Promise<void> {
    if (!acceptingRuntimeUpdates) throw new Error('Tracking runtime has already been disposed.')
    const unfinished = useMissionStore.getState().phase !== 'idle'
    if (unfinished && next.config !== null && changesTrackingServer(missionServer, next.config.baseUrl)) {
      throw new Error(SERVER_LOCK_MESSAGE)
    }
    // Construct the client before retiring a working transport. A malformed
    // configuration must not stop the existing current-position request path.
    const nextClient = next.config === null ? null : next.createClient({
      ...next.config,
      ...(next.recordTrackingPollDiagnostic === undefined
        ? {} : { recordRequestDiagnostic: next.recordTrackingPollDiagnostic }),
    })
    const previous = poller
    const candidate = nextClient === null
      ? { start: () => undefined, stop: async () => undefined }
      : createOwnedPoller(next, nextClient)
    if (!unfinished || next.config !== null) missionServer = next.config?.baseUrl ?? ''
    const serverChanged = normalizedServerUrl(dependencies.config?.baseUrl) !== normalizedServerUrl(next.config?.baseUrl)
    // Traccar lists groups and devices per account, so a different server or
    // account than the draft was built against is a different list [DON-402].
    const connectionReplaced = next.config !== null && lastConnection !== null &&
      !isSameConnection(lastConnection, next.config)
    if (serverChanged) {
      // Provider-local device ids are not identities across different servers.
      currentContacts.clear()
      startupContacts = []
      operationalPositionRetention.reset()
      pendingMissionCache = null
      trackingCacheMissionWarningActive = false
      trackingCacheReadWarningActive = false
      trustedOperationalScope = null
    }
    cacheReadActive = false
    currentTransportFreshness.reset()
    dependencies = next
    if (serverChanged && lastPublishedOperational !== null) {
      // The old server's markers cannot be checked against who is taking part
      // now: the same device id can be another person on the new server. Clear
      // the map until the new server answers [DON-374].
      lastPublishedOperational = null
      // The empty map is not showing cached positions any more.
      cachedOperationalDataWarning = null
      if (runtimeGeneration === activeTrackingRuntimeGeneration) {
        dependencies.applySnapshot({ devices: [], positions: [], breadcrumbs: [] })
      }
    }
    deferredOperationalSnapshot = null
    client = nextClient
    participantBackfillFailures.clear()
    publishParticipantBackfillFailures()
    if (nextClient === null) {
      pollerGeneration++
      selectedSeedController?.abort()
    }
    // Any new client is a new connection: a different server or account, a
    // new password or token, or a plain reconnect. Answers already in flight
    // belong to the old one, and the catalogue it read is no longer
    // confirmed for this one [DON-402].
    const connectionRenewed = nextClient !== null && lastConnection !== null && !connectionReplaced
    if ((connectionReplaced || connectionRenewed || nextClient === null) &&
      runtimeGeneration === activeTrackingRuntimeGeneration) {
      const invalidated = ++catalogueReadSequence
      lastAppliedCatalogueRead.groups = invalidated
      lastAppliedCatalogueRead.devices = invalidated
      if (connectionReplaced) next.resetParticipantConnection?.()
      else if (connectionRenewed) next.supersedeParticipantCatalogue?.()
      else next.clearParticipantCatalogue?.()
    }
    if (next.config !== null) lastConnection = next.config
    poller = candidate
    registerCatalogueSourceForCurrentClient()
    for (const failed of retirementFailures.keys()) retirePoller(failed)
    retirePoller(previous)
    latestTrackingStatus = {
      mode: 'idle', consecutiveFailures: 0, recovered: false,
      lastSuccessAt: latestTrackingStatus?.lastSuccessAt ?? null,
      warning: nextClient === null ? (next.idleWarning ?? 'Tracking is not configured.')
        : 'Reconnecting tracking — retained positions are last known until a fresh response arrives.',
      warningCodes: [nextClient === null ? (next.idleWarningCode ?? 'tracking_not_configured') : 'tracking_reconnecting'],
    }
    dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
    try {
      poller.start()
      if (nextClient !== null && next.missionModelEnabled === true) {
        const readSequence = ++catalogueReadSequence
        void preloadParticipantDiscovery(nextClient, next, logger, () =>
          acceptingRuntimeUpdates && client === nextClient &&
          runtimeGeneration === activeTrackingRuntimeGeneration,
        catalogueReadGuard(readSequence))
      }
    } catch (error) {
      cacheReadActive = false
      latestTrackingStatus = { ...latestTrackingStatus, mode: 'offline', consecutiveFailures: 1,
        warning: 'Tracking could not reconnect. Retry Reconnect and check the provider settings.',
        warningCodes: ['tracking_reconnect_failed'] }
      dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
      throw error
    }
  }

  /**
   * Roster notifications can arrive on every poll. Include radios shown only
   * by a trail, but index them once per immutable trail, even for cached maps.
   */
  function rememberOperationalSnapshot(snapshot: TrackingSnapshot): void {
    let trailDeviceIds: ReadonlySet<string>
    if (lastPublishedOperational?.snapshot.breadcrumbs === snapshot.breadcrumbs) {
      trailDeviceIds = lastPublishedOperational.trailDeviceIds
    } else {
      const ids = new Set<string>()
      for (const fix of snapshot.breadcrumbs) ids.add(fix.device_id)
      trailDeviceIds = ids
    }
    lastPublishedOperational = { snapshot, contextKey: currentOperationalContextKey(), trailDeviceIds }
  }

  /** Index a recovery record once, independent of how often the roster polls. */
  function savedContacts() {
    const saved = useMissionStore.getState().currentMission?.suspect_fixes
    if (!saved?.length) return undefined
    if (savedCutIndex?.rows !== saved) {
      const times = new Map<string, Set<number>>()
      const latest = new Map<string, number>()
      for (const { deviceId, time } of saved) {
        if (time === null) continue
        const values = times.get(deviceId) ?? new Set<number>()
        values.add(time)
        times.set(deviceId, values)
        latest.set(deviceId, Math.max(time, latest.get(deviceId) ?? -Infinity))
      }
      savedCutIndex = { rows: saved, times, latest }
    }
    return savedCutIndex
  }

  /** A roster can repeat the rejected packet time while the current response
   * omits that radio. Guard only an exact match, before cache and roster writes. */
  function protectOmittedContacts(snapshot: TrackingSnapshot): TrackingSnapshot {
    const times = savedContacts()?.times
    if (!times) return snapshot
    const present = new Set(snapshot.positions.map(p => p.device_id))
    const newest = getNewestBreadcrumbByDevice(snapshot.breadcrumbs)
    let changed = false
    const devices = snapshot.devices.map(device => {
      const id = device.device_id
      if (device.suspect_contact || !device.last_seen || present.has(id) || currentContacts.has(id)) return device
      const time = Date.parse(device.last_seen)
      if ((newest.get(id)?.ms ?? -Infinity) > time || !times.get(id)?.has(time)) return device
      changed = true
      return { ...device, suspect_contact: true as const, last_seen: null, status: 'unknown' as const }
    })
    return changed ? { ...snapshot, devices } : snapshot
  }

  /** Publishes one participant-scoped map snapshot without awaiting durable work. */
  function publishOperationalSnapshot(snapshot: TrackingSnapshot): void {
    const saved = savedContacts()
    const previous = saved && new Map(saved.latest)
    if (previous) for (const id of currentContacts) previous.delete(id)
    snapshot = restoreSuspectContacts(snapshot, now(), previous)
    if (startupCachedAt && cacheReadMissionId === currentOperationalMissionId() &&
      isTrackingCacheUsable(startupCachedAt, now()) && snapshot.devices.some(d => d.suspect_contact && !d.last_seen)) {
      // Some contacts exist only in the cache (including unverified clocks).
      // Keep the original cache age and never submit them as mission evidence.
      const scope = trustedOperationalScope?.scope
      const waiting = new Set(scope?.waitingForClockAt(now().toISOString()).map((row) => row.deviceId))
      const age = Math.floor(calculateCacheAgeMs(startupCachedAt, now()) / 1000)
      const prior = startupContacts.filter(p => !currentContacts.has(p.device_id) &&
        (dependencies.missionModelEnabled !== true || waiting.has(p.device_id) || scope?.includesAt(p.device_id, p.timestamp)))
        .map(p => ({ ...p, cache_age_seconds: age }))
      const restored = restoreSuspectContacts({ ...snapshot, breadcrumbs: prior }, now())
      snapshot = { ...snapshot, devices: restored.devices, positions: restored.positions }
    }
    deferredOperationalSnapshot = null
    rememberOperationalSnapshot(snapshot)
    cachedOperationalDataWarning = describeCachedOperationalData(snapshot)
    dependencies.applySnapshot(currentTransportFreshness.decorate(snapshot))
    refreshTrackingStatus()
    scheduleParticipantBackfill()
    recordSnapshotDiagnostic(snapshot)
  }

  /** Records a snapshot summary when it changes, else at most every heartbeat interval. */
  function recordSnapshotDiagnostic(snapshot: TrackingSnapshot): void {
    const fields = buildTrackingSnapshotDiagnosticFields(snapshot)
    // Breadcrumb counts grow with every fix, so they ride on the heartbeat
    // rather than forcing a breadcrumb per poll on a busy mission.
    const key = JSON.stringify(Object.entries(fields)
      .filter(([name]) => !GROWING_SNAPSHOT_DIAGNOSTIC_FIELDS.has(name)))
    const atMs = now().getTime()
    // A clock moved backwards counts as elapsed, so the heartbeat never stalls.
    if (
      lastSnapshotDiagnostic !== null &&
      lastSnapshotDiagnostic.key === key &&
      atMs >= lastSnapshotDiagnostic.atMs &&
      atMs - lastSnapshotDiagnostic.atMs < SNAPSHOT_DIAGNOSTIC_HEARTBEAT_MS
    ) {
      suppressedSnapshotDiagnostics += 1
      return
    }
    lastSnapshotDiagnostic = { key, atMs }
    const repeatsSuppressed = suppressedSnapshotDiagnostics
    suppressedSnapshotDiagnostics = 0
    void dependencies.recordDiagnosticEvent?.({
      level: 'info',
      category: 'tracking',
      event: 'tracking_snapshot_applied',
      fields: repeatsSuppressed > 0 ? { ...fields, repeatsSuppressed } : fields,
    })
  }

  /** Applies a startup cache result after the current-position producer is live. */
  function applyCachedTrackingContents(
    cachedContents: string | null,
    cachedMissionId: string | null,
  ): void {
    if (cachedContents === null) return
    const cachedSnapshot = safelyParseCachedSnapshot(cachedContents, logger)
    if (cachedSnapshot?.mission_id === cachedMissionId && isTrackingCacheUsable(cachedSnapshot.cached_at, now())) {
      startupCachedAt = cachedSnapshot.cached_at
      startupContacts = cachedSnapshot.positions.some(p => p.lat === 0 && p.lon === 0)
        ? createCachedTrackingSnapshot(cachedSnapshot).positions : cachedSnapshot.positions
    }
    // A live response has priority over a late cache read, even when the
    // participant scope is temporarily unavailable and the response is being
    // retained behind the last trusted scope.
    if (liveCurrentSnapshotContextKey !== undefined &&
      liveCurrentSnapshotContextKey === cachedMissionId) return

    const cacheMatchesMission = cachedSnapshot?.mission_id !== undefined &&
      cachedSnapshot.mission_id === cachedMissionId &&
      isOperationalMissionCurrent(cachedMissionId)
    const cacheMatchesRecovery = cachedMissionId !== null &&
      cachedSnapshot?.mission_id === cachedMissionId &&
      isOperationalMissionCurrent(null) &&
      useMissionStore.getState().phase === 'recovery' &&
      useMissionStore.getState().recoverableMission?.id === cachedMissionId
    if (cachedSnapshot === null || (!cacheMatchesMission && !cacheMatchesRecovery)) {
      trackingCacheReadWarningActive = cachedSnapshot === null
      trackingCacheMissionWarningActive = cachedSnapshot !== null
      // A live status, including an accepted empty current response, remains
      // authoritative when a late cache belongs to another context.
      if (latestTrackingStatus === null) {
        latestTrackingStatus = {
          mode: 'idle', consecutiveFailures: 0, recovered: false, lastSuccessAt: null,
          warning: null,
        }
        if (runtimeGeneration === activeTrackingRuntimeGeneration) {
          dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
        }
      }
    }
    if (cachedSnapshot !== null &&
      (cacheMatchesMission || cacheMatchesRecovery) &&
      isTrackingCacheUsable(cachedSnapshot.cached_at, now())) {
      const cuts = cachedTrailCuts(cachedSnapshot)
      rememberSuspectFixes(cachedMissionId, cuts)
      const healthyCachedSnapshot = annotateTrackingSnapshotHealth(
        createCachedTrackingSnapshot(cachedSnapshot, cuts),
        {
          now: now(),
          cacheAgeMs: calculateCacheAgeMs(cachedSnapshot.cached_at, now()),
          deviceStaleThresholdMs: DEFAULT_DEVICE_STALE_THRESHOLD_MS,
        },
      )
      const operationalCachedSnapshot = cacheMatchesRecovery
        ? null : filterOperationalSnapshot(healthyCachedSnapshot)
      if (operationalCachedSnapshot === null) {
        // Keep proven cache rows separate from live callbacks until both
        // mission identity and participation permit operational publication.
        pendingMissionCache = {
          snapshot: healthyCachedSnapshot,
          missionId: cachedMissionId,
          cachedAt: cachedSnapshot.cached_at,
        }
      } else {
        cachedOperationalDataWarning = describeCachedOperationalData(operationalCachedSnapshot)
        rememberOperationalSnapshot(operationalCachedSnapshot)
        dependencies.applySnapshot(currentTransportFreshness.decorate(operationalCachedSnapshot))
      }
      // Cold-start visibility: until the first live poll succeeds, the operator
      // is looking at last-known cached positions. Surface that explicitly so
      // they cannot mistake cached data for a live feed.
      latestTrackingStatus = {
        mode: 'offline',
        consecutiveFailures: 0,
        recovered: false,
        lastSuccessAt: cachedSnapshot.cached_at,
        warning: null,
      }
      dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
    }
  }

  /** Publishes deferred live/cache positions only for their resumed, trusted mission. */
  function publishDeferredOperationalSnapshot(): void {
    const recovery = pendingMissionCache
    if (recovery !== null && isOperationalMissionCurrent(recovery.missionId)) {
      if (readParticipationScopeStatus() !== 'ready') return
      pendingMissionCache = null
      if (isTrackingCacheUsable(recovery.cachedAt, now())) {
        const cached = refreshDeferredCacheHealth(recovery.snapshot, recovery.cachedAt)
        const live = deferredOperationalSnapshot?.historyResetKey === recovery.missionId
          ? deferredOperationalSnapshot.snapshot : null
        // Current rows win per device, while an empty/partial poll cannot erase
        // the proven same-mission recovery rows before participation is ready.
        deferredOperationalSnapshot = {
          historyResetKey: recovery.missionId,
          snapshot: live === null ? cached : mergeDeferredTrackingCache(cached, live),
          cachedAt: recovery.cachedAt,
        }
      }
    }
    const pending = deferredOperationalSnapshot
    if (pending === null) return
    if (!isOperationalMissionCurrent(pending.historyResetKey)) {
      deferredOperationalSnapshot = null
      return
    }
    if (pending.cachedAt !== undefined && !isTrackingCacheUsable(pending.cachedAt, now())) {
      deferredOperationalSnapshot = null
      return
    }
    const candidate = pending.cachedAt === undefined ? pending.snapshot
      : refreshDeferredCacheHealth(pending.snapshot, pending.cachedAt)
    const snapshot = filterOperationalSnapshot(candidate, pending.historyResetKey ?? 'no-active-mission')
    if (snapshot === null) return
    publishOperationalSnapshot(snapshot)
    void dependencies.recordDiagnosticEvent?.({
      level: 'info', category: 'tracking', event: 'tracking_snapshot_applied_after_participant_hydration',
      fields: buildTrackingSnapshotDiagnosticFields(snapshot),
    })
  }

  /** Re-evaluates cache health at publication after an operator or hydration wait. */
  function refreshDeferredCacheHealth(snapshot: TrackingSnapshot, cachedAt: string): TrackingSnapshot {
    const observedAt = now()
    return annotateTrackingSnapshotHealth(snapshot, {
      now: observedAt, cacheAgeMs: calculateCacheAgeMs(cachedAt, observedAt),
      deviceStaleThresholdMs: DEFAULT_DEVICE_STALE_THRESHOLD_MS,
    })
  }

  /** Clears rejected-cache advice only when an accepted live current row arrives. */
  function clearRejectedCacheWarningOnLivePositions(snapshot: TrackingSnapshot): void {
    if (!snapshot.positions.some((position) => position.data_origin === 'live')) return
    trackingCacheMissionWarningActive = false
    trackingCacheReadWarningActive = false
  }

  /** Detects cached presentation data independently of provider connectivity. */
  function describeCachedOperationalData(snapshot: TrackingSnapshot): string | null {
    if (snapshot.positions.some((position) => position.data_origin === 'cache')) {
      return 'Showing last known positions from cache in this view.'
    }
    return snapshot.breadcrumbs.some((position) => position.data_origin === 'cache')
      ? 'Showing restored trail history from cache in this view.' : null
  }

  /** Admits one latest-state cache update to the bounded cache writer. */
  function queueTrackingCacheWrite(snapshot: TrackingSnapshot, missionId: string | null): Promise<void> {
    // An idle recovery poll must not replace the saved mission cache before
    // the operator chooses Resume or dismisses recovery.
    if (useMissionStore.getState().phase === 'recovery') return Promise.resolve()
    const cachedAt = now().toISOString()
    // Capture this mission's knowledge before the asynchronous cache lane.
    const markForCache = operationalPositionRetention.markForCache
    return trackingCacheWriteLane.enqueue(
      JSON.stringify([missionId, createTrackingCacheDataKey(snapshot)]),
      async () => {
        // A suspect first poll can beat both the restart seed and cache read.
        // Wait only on the disk lane. Never submit cached fixes as new evidence.
        let contact = restoreSuspectContacts(snapshot, now())
        if (missionId === cacheReadMissionId && contact.devices.some(d => d.suspect_contact && !d.last_seen)) {
          await cacheReady
          if (startupCachedAt && isTrackingCacheUsable(startupCachedAt, now())) {
            const prior = startupContacts.filter(p => !currentContacts.has(p.device_id))
            contact = restoreSuspectContacts({ ...contact, breadcrumbs: prior }, now())
          }
        }
        // Thinned with the live line's rule; its simplification is persisted
        // so a restore discloses it [DON-338].
        const limited = await limitTrackingCacheBreadcrumbs(snapshot.breadcrumbs, {
          metadata: snapshot.breadcrumbMetadata,
        })
        return serializeTrackingCachePayload({
          mission_id: missionId,
          cached_at: cachedAt,
          devices: contact.devices,
          positions: contact.positions.map(markForCache),
          breadcrumbs: limited.breadcrumbs.map(markForCache),
          ...(limited.metadata === undefined ? {} : { breadcrumb_metadata: limited.metadata }),
        })
      },
    )
  }

  /** Retains only current evidence fields while durable persistence is pending. */
  function createCurrentMissionEvidenceSnapshot(
    snapshot: TrackingSnapshot,
  ): TrackingSnapshot {
    return {
      devices: snapshot.devices,
      positions: filterCanonicalFixTimeEvidencePositions(snapshot.positions),
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    }
  }

  /**
   * Starts the next participant backfill pass. Passes rotate across the
   * mission's incomplete checkpoints, so one device whose history keeps
   * failing waits out its own backoff while the others keep moving [DON-338].
   */
  function scheduleParticipantBackfill(): boolean {
    if (participantBackfillInFlight) {
      // A wake-up (new snapshot, scope change) while a pass runs must not be
      // lost: that pass may have read the mission before the change.
      participantBackfillWakeRequested = true
      return false
    }
    if (
      dependencies.missionModelEnabled !== true ||
      participantBackfillAbortController.signal.aborted ||
      dependencies.missionStore.listParticipantBackfillCheckpoints === undefined ||
      dependencies.missionStore.upsertParticipantBackfillCheckpoint === undefined ||
      (dependencies.missionStore.persistTrackingPositionsBulk === undefined &&
        dependencies.missionStore.persistTrackingHistoryBatch === undefined) ||
      !hasBreadcrumbClient(client)
    ) return false

    participantBackfillInFlight = true
    let result: ParticipantBackfillPassResult = { kind: 'idle' }
    const task = runNextParticipantBackfillPass().then((passResult) => {
      result = passResult
    }).catch((error) => {
      if (!participantBackfillAbortController.signal.aborted) {
        logger.warn('Participant history backfill pass failed; it will retry.', error)
      }
    }).finally(() => {
      participantBackfillInFlight = false
      if (participantBackfillTask === task) participantBackfillTask = null
      if (!acceptingRuntimeUpdates || participantBackfillAbortController.signal.aborted) {
        settleParticipantHistoryRetry(PARTICIPANT_HISTORY_RETRY_RESTARTING)
        return
      }
      const wakeRequested = participantBackfillWakeRequested
      participantBackfillWakeRequested = false
      if (participantBackfillRetryRequested) {
        participantBackfillRetryRequested = false
        clearParticipantBackfillBackoff()
        scheduleParticipantBackfill()
      } else if (result.kind === 'continue' || wakeRequested) {
        scheduleParticipantBackfill()
      } else if (result.kind === 'waiting') {
        scheduleParticipantBackfillRetry(result.retryAtMs)
      }
      // A Try again press that no pass picked up must not wait for ever.
      if (!participantBackfillInFlight) settleParticipantHistoryRetry(PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED)
    })
    participantBackfillTask = task
    return true
  }

  /** Wakes participant backfill when the earliest backed-off checkpoint may retry. */
  function scheduleParticipantBackfillRetry(retryAtMs: number): void {
    if (participantBackfillRetryTimer !== null) return
    participantBackfillRetryTimer = setTimeout(() => {
      participantBackfillRetryTimer = null
      scheduleParticipantBackfill()
    }, Math.max(0, retryAtMs - Date.now()))
  }

  /**
   * Picks the next incomplete checkpoint whose backoff has passed, after the
   * one picked last, so every device gets its turn.
   */
  function selectParticipantBackfillCheckpoint(
    checkpoints: readonly ParticipantBackfillCheckpoint[],
    nowMs: number,
  ): ParticipantBackfillCheckpoint | undefined {
    const eligible = checkpoints
      .filter((candidate) => candidate.completed !== 1 &&
        (participantBackfillRetryStates.get(participantBackfillKey(candidate))?.retryAtMs ?? 0) <= nowMs)
      .sort((left, right) => {
        const leftKey = participantBackfillKey(left)
        const rightKey = participantBackfillKey(right)
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
      })
    return eligible.find((candidate) =>
      lastParticipantBackfillKey !== null && participantBackfillKey(candidate) > lastParticipantBackfillKey)
      ?? eligible[0]
  }

  /**
   * Records a failed pass for one checkpoint: backs it off, narrows its window
   * when the reply was oversized or slow, and logs it. The durable cursor is
   * untouched, so the failed range is neither claimed nor skipped.
   */
  function noteParticipantBackfillFailure(
    checkpoint: ParticipantBackfillCheckpoint,
    state: ParticipantBackfillRetryState,
    error: unknown,
  ): void {
    state.failureCount += 1
    state.successCount = 0
    if (error instanceof ParticipantHistoryWrongDeviceError) {
      participantBackfillWrongDevice.set(participantBackfillKey(checkpoint), checkpoint)
      refreshTrackingStatus()
    }
    const retryDelayMs = Math.min(
      1_000 * 2 ** (state.failureCount - 1),
      PARTICIPANT_BACKFILL_MAX_RETRY_DELAY_MS,
    )
    state.retryAtMs = Date.now() + retryDelayMs
    if (classifyHistoryWindowFailure(error) !== null) {
      state.windowMs = Math.max(PARTICIPANT_BACKFILL_MIN_WINDOW_MS, Math.floor(state.windowMs / 2))
    }
    logger.warn('Participant history backfill failed for a device; other devices continue and it will retry.', {
      deviceId: checkpoint.traccar_device_id,
      reconciledUntil: checkpoint.reconciled_until,
      windowTo: checkpoint.window_to,
      failureCount: state.failureCount,
      retryDelayMs,
      windowMs: state.windowMs,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  /**
   * Keeps the participant devices whose history cannot be downloaded, because
   * the mission has no device record for them, in a lasting operator warning
   * that names them; logs each change once and clears when none remain [M-34].
   */
  function noteParticipantBackfillMissingDevices(
    missionId: string,
    deviceIds: readonly string[],
  ): void {
    const key = deviceIds.length === 0 ? null : `${missionId}:${deviceIds.join(',')}`
    if (key === lastParticipantBackfillMissingDevicesKey) return
    lastParticipantBackfillMissingDevicesKey = key
    participantBackfillMissingDevices = key === null ? null : { missionId, deviceIds }
    if (key !== null) {
      logger.warn(
        'Participant history backfill is waiting for devices with no mission device record; other devices continue.',
        { missionId, deviceIds },
      )
      void dependencies.recordDiagnosticEvent?.({
        level: 'warn',
        category: 'tracking',
        event: 'participant_history_unavailable',
        fields: { deviceCount: deviceIds.length },
      })
    }
    refreshTrackingStatus()
  }

  /** The lasting warning for participants whose history request was answered with another device's rows. */
  function participantHistoryWrongDeviceWarning(currentMissionId: string | null): TrackingWarning | null {
    // Nothing is being asked while disconnected, so "keeps trying" would be false.
    if (dependencies.config === null) return null
    const deviceIds = [...new Set([...participantBackfillWrongDevice.values()]
      .filter((checkpoint) => checkpoint.mission_id === currentMissionId)
      .map((checkpoint) => checkpoint.traccar_device_id))].sort()
    if (deviceIds.length === 0) return null
    const devices = `${deviceIds.length === 1 ? 'device' : 'devices'} ${deviceIds.join(', ')}`
    return {
      code: 'participant_history_unavailable',
      text: `PARTICIPANT HISTORY REFUSED — asked for the earlier history of Traccar ${devices}, the tracking server sent positions for a different device. They are not on the trail, that history is still missing and Finish stays blocked. SAR Tracker keeps trying; if this does not clear, tell your technical lead.`,
    }
  }

  /** The lasting warning for participant history that cannot be downloaded [M-34]. */
  function participantHistoryUnavailableWarning(currentMissionId: string | null): TrackingWarning | null {
    const missing = participantBackfillMissingDevices
    if (missing === null || missing.missionId !== currentMissionId) return null
    const devices = missing.deviceIds.length === 1
      ? `device ${missing.deviceIds[0]} has`
      : `devices ${missing.deviceIds.join(', ')} have`
    return {
      code: 'participant_history_unavailable',
      text: `PARTICIPANT HISTORY UNAVAILABLE — Traccar ${devices} no saved record in this mission, so earlier history cannot be downloaded and Finish stays blocked. Add it as a participant again while it is reporting so the app records it; its history then downloads. If it is not coming back, tell your technical lead.`,
    }
  }

  /**
   * Reads the active mission's incomplete participant history, split into the
   * checkpoints that can be fetched and the devices that cannot because the
   * mission has no saved record of them [M-34]. Null when no mission runs.
   */
  async function readParticipantBackfillWork(): Promise<ParticipantBackfillWork | null> {
    const activeMission = await dependencies.missionStore.getActiveMission()
    if (activeMission === null) return null
    const checkpoints = await dependencies.missionStore.listParticipantBackfillCheckpoints?.(
      activeMission.id,
    ) ?? []
    const incomplete = checkpoints.filter((candidate) => candidate.completed !== 1)
    if (incomplete.length === 0 || dependencies.missionStore.listDevices === undefined) {
      return { missionId: activeMission.id, fetchable: incomplete, missingDeviceIds: [] }
    }
    const devices = await dependencies.missionStore.listDevices(activeMission.id)
    const durableDeviceIds = new Set(devices.map((device) => device.device_id))
    // History for a device with no mission record cannot be stored yet. Skip
    // only that device, by name, so it never stalls everyone else's backfill
    // [M-34]. Its checkpoint stays incomplete and truthful.
    const missingDeviceIds = [...new Set(incomplete
      .filter((candidate) => !durableDeviceIds.has(candidate.traccar_device_id))
      .map((candidate) => candidate.traccar_device_id))].sort()
    return {
      missionId: activeMission.id,
      fetchable: incomplete.filter((candidate) => durableDeviceIds.has(candidate.traccar_device_id)),
      missingDeviceIds,
    }
  }

  /**
   * Runs one participant backfill pass. Try again presses waiting when it
   * begins are answered from what this pass really does (DON-376).
   */
  async function runNextParticipantBackfillPass(): Promise<ParticipantBackfillPassResult> {
    const retryWaiters = participantHistoryRetryWaiters
    participantHistoryRetryWaiters = []
    if (retryWaiters.length > 0) clearParticipantBackfillBackoff()
    const answerRetry = (outcome: ParticipantHistoryRetryOutcome): void => {
      for (const resolve of retryWaiters.splice(0)) resolve(outcome)
    }
    try {
      return await runParticipantBackfillPassFor(answerRetry)
    } finally {
      // Any path above that did not send a request says so plainly.
      answerRetry(participantBackfillAbortController.signal.aborted || !acceptingRuntimeUpdates
        ? PARTICIPANT_HISTORY_RETRY_RESTARTING
        : { kind: 'unavailable', reason: 'SAR Tracker could not start fetching earlier tracks. Press Try again.' })
    }
  }

  async function runParticipantBackfillPassFor(
    answerRetry: (outcome: ParticipantHistoryRetryOutcome) => void,
  ): Promise<ParticipantBackfillPassResult> {
    // Participant backfill consumes only durability acknowledgement, never returned rows.
    const persistChunk = dependencies.missionStore.persistTrackingPositionsBulk
      ?? dependencies.missionStore.persistTrackingHistoryBatch
    if (!hasBreadcrumbClient(client) || persistChunk === undefined) {
      answerRetry(PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED)
      return { kind: 'idle' }
    }
    let work: ParticipantBackfillWork | null
    try {
      work = await readParticipantBackfillWork()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      answerRetry({
        kind: 'unavailable',
        reason: `SAR Tracker could not read which earlier tracks are still missing (${message}). Press Try again; restart SAR Tracker if this keeps happening.`,
      })
      throw error
    }
    if (work === null) {
      answerRetry({ kind: 'unavailable', reason: 'No mission is running.' })
      return { kind: 'idle' }
    }
    noteParticipantBackfillMissingDevices(work.missionId, work.missingDeviceIds)
    const incomplete = work.fetchable
    if (incomplete.length === 0) {
      answerRetry(work.missingDeviceIds.length === 0 ? { kind: 'complete' } : describeUnfetchableOnly(work.missingDeviceIds))
      return { kind: 'idle' }
    }
    // The read awaited: tracking may have stopped or lost its connection
    // meanwhile. Check again, with no await before the request is sent.
    if (!acceptingRuntimeUpdates || participantBackfillAbortController.signal.aborted) {
      answerRetry(PARTICIPANT_HISTORY_RETRY_RESTARTING)
      return { kind: 'idle' }
    }
    const requestClient = client
    if (!hasBreadcrumbClient(requestClient)) {
      answerRetry(PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED)
      return { kind: 'idle' }
    }
    const checkpoint = selectParticipantBackfillCheckpoint(incomplete, Date.now())
    if (checkpoint === undefined) {
      const retryAtMs = Math.min(...incomplete.map((candidate) =>
        participantBackfillRetryStates.get(participantBackfillKey(candidate))?.retryAtMs ?? 0))
      return { kind: 'waiting', retryAtMs }
    }
    const key = participantBackfillKey(checkpoint)
    lastParticipantBackfillKey = key
    const state = participantBackfillRetryStates.get(key)
      ?? { failureCount: 0, retryAtMs: 0, windowMs: BACKFILL_CHUNK_MILLISECONDS, successCount: 0 }
    participantBackfillRetryStates.set(key, state)
    const observation = dependencies.beginMissionEvidenceObservation?.(
      checkpoint.mission_id,
    ) ?? { missionId: checkpoint.mission_id, complete: () => undefined }
    if (observation.missionId === null) {
      answerRetry({ kind: 'unavailable', reason: 'The mission is changing. Wait a moment, then press Try again.' })
      throw new Error('Participant history evidence scope closed before backfill admission.')
    }
    // The history request is sent next: Try again really started a fetch.
    answerRetry({ kind: 'started', unfetchableDeviceCount: work.missingDeviceIds.length })
    try {
      let leftOut: ParticipantHistoryLeftOutRows | null
      try {
        leftOut = await runParticipantBackfillPass({
          checkpoint,
          getBreadcrumbsWithReport: requestClient.getBreadcrumbsWithReport,
          ...(dependencies.recordBreadcrumbRejections === undefined
            ? {}
            : { recordRejections: dependencies.recordBreadcrumbRejections }),
          persistChunk: async (input) => {
            const acknowledgement = await persistChunk(input)
            // Refused fixes and reused ids reach the operator as on every other write path [DON-338].
            if (isStoreWriteOutcome(acknowledgement)) {
              applyStoreWriteOutcome(input.mission_id, acknowledgement)
            }
            return acknowledgement
          },
          updateCheckpoint: (input) => {
            const save = () => dependencies.missionStore.upsertParticipantBackfillCheckpoint!(input)
            return input.left_out === undefined ? save() : participantHistoryExclusions.refreshAfter(save)
          },
          signal: participantBackfillAbortController.signal,
          windowMs: state.windowMs,
        })
      } catch (error) {
        if (participantBackfillAbortController.signal.aborted) throw error
        noteParticipantBackfillFailure(checkpoint, state, error)
        // A replaced connection's late failure says nothing about the new one.
        if (requestClient === client) {
          participantBackfillFailures.set(key, {
            missionId: checkpoint.mission_id,
            deviceId: checkpoint.traccar_device_id,
            reason: describeParticipantHistoryFailure(error),
          })
          publishParticipantBackfillFailures()
        }
        return { kind: 'continue' }
      }
      if (leftOut !== null) {
        void dependencies.recordDiagnosticEvent?.({
          level: 'warn',
          category: 'tracking',
          event: 'participant_history_rows_rejected',
          fields: { rejectedRows: leftOut.rejected_count, usableRows: leftOut.usable_count },
        })
      }
      if (participantBackfillWrongDevice.delete(key)) refreshTrackingStatus()
      if (participantBackfillFailures.delete(key)) publishParticipantBackfillFailures()
      state.failureCount = 0
      state.retryAtMs = 0
      state.successCount += 1
      if (
        state.windowMs < BACKFILL_CHUNK_MILLISECONDS &&
        state.successCount >= PARTICIPANT_BACKFILL_GROWTH_SUCCESS_COUNT
      ) {
        state.windowMs = Math.min(BACKFILL_CHUNK_MILLISECONDS, state.windowMs * 2)
        state.successCount = 0
      }
      const nextCheckpoints = await dependencies.missionStore.listParticipantBackfillCheckpoints?.(
        checkpoint.mission_id,
      ) ?? []
      const nextCheckpoint = nextCheckpoints.find((candidate) =>
        candidate.traccar_device_id === checkpoint.traccar_device_id &&
        candidate.window_from === checkpoint.window_from)
      const checkpointAdvanced = nextCheckpoint !== undefined && (
        nextCheckpoint.completed !== checkpoint.completed ||
        nextCheckpoint.reconciled_until !== checkpoint.reconciled_until)
      if (nextCheckpoint?.completed === 1) participantBackfillRetryStates.delete(key)
      const currentMission = await dependencies.missionStore.getActiveMission()
      if (
        acceptingRuntimeUpdates &&
        runtimeGeneration === activeTrackingRuntimeGeneration &&
        currentMission?.id === checkpoint.mission_id
      ) {
        await dependencies.notifyParticipantBackfillChange?.(checkpoint.mission_id)
      }
      return checkpointAdvanced && nextCheckpoints.some((candidate) => candidate.completed !== 1)
        ? { kind: 'continue' }
        : { kind: 'idle' }
    } finally {
      observation.complete()
    }
  }

  function enqueueMissionPersistence(
    snapshot: TrackingSnapshot,
    expectedMissionId: string | null,
  ): Promise<void> {
    return enqueueTrackingPersistence(runtimeGeneration, async () => {
      persistedPositionKeyCache = await persistTrackingSnapshot(
        snapshot,
        dependencies.missionStore,
        persistedPositionKeyCache,
        expectedMissionId,
        dependencies.notifyDurablePositionChange,
        dependencies.missionModelEnabled !== true,
        applyStoreWriteOutcome,
      )
      scheduleParticipantBackfill()
    })
  }

  function enqueueCanonicalBreadcrumbQuery(
    expectedMissionId: string,
    signal?: AbortSignal,
  ): Promise<CanonicalBreadcrumbSeed> {
    return enqueueBreadcrumbStorageQuery(expectedMissionId, signal).then(
      (canonical) => ({
        positions: canonical.positions,
        totalObservedByDevice: canonical.totalObservedByDevice,
        selectionMetadataByDevice: canonical.selectionMetadataByDevice,
      }),
    )
  }

  function enqueueBreadcrumbStorageQuery(
    expectedMissionId: string,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof getInitialPersistedBreadcrumbs>>> {
    const run = breadcrumbStorageQueryTail.then(() =>
      loadBreadcrumbStorageQuery(expectedMissionId, signal),
    )
    breadcrumbStorageQueryTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function loadBreadcrumbStorageQuery(
    expectedMissionId: string,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof getInitialPersistedBreadcrumbs>>> {
    throwIfBreadcrumbQueryAborted(signal)
    // Reload can replace dependencies before cancellation reaches this query.
    const { missionStore } = dependencies
    const activeMission = await missionStore.getActiveMission()
    throwIfBreadcrumbQueryAborted(signal)
    if (activeMission?.id !== expectedMissionId) {
      throw new Error(
        'Tracking history mission changed before breadcrumbs could be loaded.',
      )
    }

    const requestId =
      `tracking-breadcrumb-${breadcrumbRendererSessionId}-${runtimeGeneration}-${++nextBreadcrumbQueryRequestSequence}`
    if (acceptingRuntimeUpdates && runtimeGeneration === activeTrackingRuntimeGeneration) {
      breadcrumbTransferProgress = { missionId: expectedMissionId, state: 'loading', receivedPositions: 0, totalPositions: 0 }
      refreshTrackingStatus()
    }
    const unsubscribeProgress = missionStore.subscribeBreadcrumbQueryProgress?.(requestId, (progress) => {
      if (signal?.aborted || !acceptingRuntimeUpdates
        || runtimeGeneration !== activeTrackingRuntimeGeneration) return
      breadcrumbTransferProgress = { ...progress, missionId: expectedMissionId, state: 'loading' }
      refreshTrackingStatus()
    })
    const cancelActiveQuery = () => {
      void missionStore.cancelBreadcrumbQuery?.(requestId).catch(
        () => undefined,
      )
    }
    signal?.addEventListener('abort', cancelActiveQuery, { once: true })
    let completed = false
    try {
      throwIfBreadcrumbQueryAborted(signal)
      let canonical: Awaited<ReturnType<typeof getInitialPersistedBreadcrumbs>>
      try {
        canonical = await getInitialPersistedBreadcrumbs(
          missionStore,
          expectedMissionId,
          requestId,
        )
      } catch (error) {
        if (signal?.aborted === true) {
          throwIfBreadcrumbQueryAborted(signal)
        }
        throw error
      }
      throwIfBreadcrumbQueryAborted(signal)
      const currentMission = await missionStore.getActiveMission()
      throwIfBreadcrumbQueryAborted(signal)
      if (currentMission?.id !== expectedMissionId) {
        throw new Error(
          'Tracking history mission changed while breadcrumbs were loading.',
        )
      }
      completed = true
      return canonical
    } finally {
      signal?.removeEventListener('abort', cancelActiveQuery)
      unsubscribeProgress?.()
      breadcrumbTransferProgress = signal?.aborted ? null : {
        receivedPositions: breadcrumbTransferProgress?.receivedPositions ?? 0,
        totalPositions: breadcrumbTransferProgress?.totalPositions ?? 0,
        missionId: expectedMissionId, state: completed ? 'complete' : 'failed',
      }
      if (acceptingRuntimeUpdates && runtimeGeneration === activeTrackingRuntimeGeneration) {
        refreshTrackingStatus()
      }
    }
  }

  /** Each poller shares only its current seed attempt, never the mission's first read. */
  function createSeedHooks(retired: AbortSignal) {
    type Seed = Awaited<ReturnType<typeof getInitialPersistedBreadcrumbs>>
    let pending: { signal: AbortSignal | undefined; promise: Promise<Seed> } | undefined

    /** Join the four parallel hooks before even looking up the active mission. */
    function loadInitialPersistedBreadcrumbs(signal?: AbortSignal): Promise<Seed> {
      if (pending && pending.signal === signal) return pending.promise
      const combined = signal ? AbortSignal.any([retired, signal]) : retired
      const promise = readSeed(combined).finally(() => {
        if (pending?.promise === promise) pending = undefined
      })
      pending = { signal, promise }
      return promise
    }

    /** Reject a late result even when a transport doesn't cancel its own seed. */
    async function readSeed(signal: AbortSignal): Promise<Seed> {
      throwIfBreadcrumbQueryAborted(signal)
      const mission = await dependencies.missionStore.getActiveMission()
      throwIfBreadcrumbQueryAborted(signal)
      const seed = await (mission === null
        ? getInitialPersistedBreadcrumbs(dependencies.missionStore, null)
        : enqueueBreadcrumbStorageQuery(mission.id, signal))
      throwIfBreadcrumbQueryAborted(signal)
      return seed
    }

    return {
      getInitialBreadcrumbs: async (signal?: AbortSignal) => {
        const seed = await loadInitialPersistedBreadcrumbs(signal)
        throwIfBreadcrumbQueryAborted(retired)
        throwIfBreadcrumbQueryAborted(signal)
        droppedPersistedBreadcrumbCount = seed.droppedPositionCount
        const droppedBreadcrumbDiagnosticKey =
          seed.droppedPositionCount > 0
            ? `${seed.missionId ?? 'no-mission'}:${seed.droppedPositionCount}`
            : null
        if (
          droppedBreadcrumbDiagnosticKey !== null &&
          droppedBreadcrumbDiagnosticKey !== lastDroppedBreadcrumbDiagnosticKey
        ) {
          lastDroppedBreadcrumbDiagnosticKey = droppedBreadcrumbDiagnosticKey
          void dependencies.recordDiagnosticEvent?.({
            level: 'warn',
            category: 'tracking',
            event: 'tracking_breadcrumb_rows_dropped',
            fields: {
              droppedPositionCount: seed.droppedPositionCount,
            },
          })
        }
        refreshTrackingStatus()
        if (seed.missionId !== null) {
          persistedPositionKeyCache = {
            missionId: seed.missionId,
            keys: new Set(
              seed.positions.flatMap((position) =>
                createIncomingPositionCacheKeys(position),
              ),
            ),
          }
        }
        return seed.positions
      },
      getInitialBreadcrumbTotals: async (signal?: AbortSignal) => {
        return (await loadInitialPersistedBreadcrumbs(signal)).totalObservedByDevice
      },
      getInitialBreadcrumbSelectionMetadata: async (signal?: AbortSignal) => {
        return (await loadInitialPersistedBreadcrumbs(signal)).selectionMetadataByDevice
      },
      getInitialHistoryCheckpoints: async (signal?: AbortSignal) => {
        return (await loadInitialPersistedBreadcrumbs(signal)).historyCheckpointsByDevice
      },
    }
  }

  function decorateTrackingStatus(
    status: TrackingConnectionStatus,
  ): TrackingConnectionStatus {
    const scopeWarning = participantScopeWarning()
    const combined = appendTrackingWarnings(
      status,
      retirementFailures.size === 0 ? null
        : {
            code: 'evidence_custody_unsettled',
            text: 'TRACKING REPLACEMENT EVIDENCE UNSETTLED — current polling may continue, but previous evidence custody has not completed. Check diagnostics.',
          },
      droppedPersistedBreadcrumbCount > 0
        ? {
            code: 'persisted_breadcrumbs_dropped',
            text: formatDroppedPersistedBreadcrumbWarning(droppedPersistedBreadcrumbCount),
          }
        : null,
      trackingCacheWarningActive
        ? {
            code: 'cache_update_failed',
            text: 'TRACKING FALLBACK CACHE UPDATE FAILED — live fixes remain visible, but the last-known tracking view may be unavailable after restart while Traccar is offline.',
          }
        : null,
      trackingCacheMissionWarningActive
        ? { code: 'cache_mission_mismatch', text: TRACKING_CACHE_MISSION_WARNING } : null,
      trackingCacheReadWarningActive
        ? { code: 'cache_unreadable', text: 'Tracking cache could not be read; waiting for fresh current positions.' } : null,
      cachedOperationalDataWarning === null ? null
        : { code: 'cached_operational_data', text: cachedOperationalDataWarning },
      missionPersistenceWarningActive || trailAwaitingStoreAgreement
        ? {
            code: 'mission_storage_failed',
            text: 'MISSION BREADCRUMB STORAGE FAILED — current fixes remain visible, but new trail history may not survive restart.',
          }
        : null,
      ...buildStoreWriteWarnings(storeWriteTotals, useMissionStore.getState().currentMission?.id ?? storeWriteTotals?.missionId ?? null),
      scopeWarning === null ? null : { code: 'participant_scope', text: scopeWarning },
      participantHistoryUnavailableWarning(
        useMissionStore.getState().currentMission?.id ?? participantBackfillMissingDevices?.missionId ?? null,
      ),
      participantHistoryWrongDeviceWarning(useMissionStore.getState().currentMission?.id ?? null),
      participantHistoryExclusions.warning(now().getTime()),
    )
    return {
      ...status,
      ...combined,
      ...(breadcrumbTransferProgress === null ? {} : { savedHistoryTransfer: breadcrumbTransferProgress }),
    }
  }

  /**
   * Folds a tracking write acknowledgement into the operator warnings. A
   * refused fix or a reused Traccar id is recorded by the store; this keeps
   * it visible until the mission changes [DON-338 STO-1, STO-3].
   */
  function applyStoreWriteOutcome(missionId: string, outcome: StoreWriteOutcome): void {
    if (runtimeGeneration !== activeTrackingRuntimeGeneration) return
    const next = mergeStoreWriteTotals(storeWriteTotals, missionId, outcome)
    const changed = storeWriteTotals === null
      || next.missionId !== storeWriteTotals.missionId
      || next.rejectedPositionTotal !== storeWriteTotals.rejectedPositionTotal
      || next.sourceIdentityConflictTotal !== storeWriteTotals.sourceIdentityConflictTotal
    storeWriteTotals = next
    if (!changed || (next.rejectedPositionTotal === 0 && next.sourceIdentityConflictTotal === 0)) return
    logger.warn('Mission storage refused fixes or kept reused Traccar ids as conflicts.', {
      rejectedPositionTotal: next.rejectedPositionTotal,
      sourceIdentityConflictTotal: next.sourceIdentityConflictTotal,
    })
    void dependencies.recordDiagnosticEvent?.({
      level: 'warn',
      category: 'tracking',
      event: 'tracking_store_write_anomalies',
      fields: {
        rejectedPositionTotal: next.rejectedPositionTotal,
        sourceIdentityConflictTotal: next.sourceIdentityConflictTotal,
      },
    })
    refreshTrackingStatus()
  }

  function refreshTrackingStatus(): void {
    if (latestTrackingStatus !== null) {
      dependencies.applyStatus(decorateTrackingStatus(latestTrackingStatus))
    }
  }

  /** Retains an accepted persistence failure before its mission observation settles. */
  async function retainMissionPersistenceFailure(
    error: unknown,
    missionId: string | null,
    message: string,
  ): Promise<void> {
    if (missionId === null) {
      logger.warn(message, error)
      throw new Error('Evidence marker unavailable.')
    }
    await retainMissionEvidenceLoss(
      missionId,
      'mission_persistence_failed',
      error,
      message,
    )
  }

  /** Makes one accepted-evidence loss durable before releasing queue ownership. */
  async function retainMissionEvidenceLoss(
    missionId: string,
    reason: IngestEvidenceLossReason,
    error: unknown,
    message = 'Mission evidence could not be retained.',
  ): Promise<void> {
    logger.warn(message, error)
    if (
      runtimeGeneration === activeTrackingRuntimeGeneration &&
      !missionPersistenceWarningActive
    ) {
      missionPersistenceWarningActive = true
      refreshTrackingStatus()
      void dependencies.recordDiagnosticEvent?.({
        level: 'warn',
        category: 'tracking',
        event: 'tracking_mission_persistence_failed',
        fields: {},
      })
    }
    if (dependencies.recordMissionEvidenceLoss === undefined) {
      throw new Error('Evidence marker unavailable.')
    }
    await dependencies.recordMissionEvidenceLoss(
      missionId,
      reason,
    )
  }

  /** Publishes failure and recovery only when a mission persistence attempt settled. */
  async function applyMissionPersistenceResult(
    result: PromiseSettledResult<unknown> | undefined,
    missionId: string | null,
  ): Promise<void> {
    if (result === undefined) return
    if (result.status === 'rejected') {
      await retainMissionPersistenceFailure(
        result.reason,
        missionId,
        'Mission persistence failed.',
      )
      return
    }
    if (
      runtimeGeneration === activeTrackingRuntimeGeneration &&
      missionPersistenceWarningActive
    ) {
      missionPersistenceWarningActive = false
      refreshTrackingStatus()
      void dependencies.recordDiagnosticEvent?.({
        level: 'info',
        category: 'tracking',
        event: 'tracking_mission_persistence_recovered',
        fields: {},
      })
    }
  }

  /** Applies current visibility only after the mission participant scope is trustworthy. */
  function filterOperationalSnapshot(
    snapshot: TrackingSnapshot,
    contextKey = currentOperationalContextKey(),
    retainCurrentPositions = true,
  ): TrackingSnapshot | null {
    if (dependencies.missionModelEnabled !== true) return snapshot
    const scopeStatus = readParticipationScopeStatus()
    const scope = dependencies.readParticipationScope?.()
    const effectiveScope = scopeStatus === 'ready' && scope !== undefined
      ? scope
      : hasUsableTrustedScope(contextKey)
        ? trustedOperationalScope?.scope ?? null
        : null
    if (effectiveScope === null) {
      if (retainCurrentPositions && trustedOperationalScope !== null && !hasUsableTrustedScope(contextKey)) {
        trustedOperationalScope = null
        lastPublishedOperational = null
        dependencies.applySnapshot({ devices: [], positions: [], breadcrumbs: [] })
      }
      return null
    }
    if (scopeStatus === 'ready' && scope !== undefined) {
      trustedOperationalScope = { contextKey, scope, acceptedAt: now().getTime() }
    }
    // Retiring fallback/history callbacks may settle evidence, but cannot alter
    // the last-known positions that a later selected response will retain.
    if (!retainCurrentPositions) return effectiveScope.filterSnapshot(snapshot, now().toISOString())
    return operationalPositionRetention.apply(snapshot, effectiveScope, now(), contextKey)
  }

  /**
   * Takes anyone no longer taking part off the live map as soon as the
   * participation scope says so, instead of at the next poll, which may never
   * come during an outage [DON-374]. It only narrows what is already on the
   * map: nobody is added and no fix is refreshed, so nothing stale or from
   * another server can reappear. A scope refresh that removes nobody does not
   * republish.
   */
  function narrowLiveMapToParticipants(): void {
    const last = lastPublishedOperational
    if (last === null || last.contextKey !== currentOperationalContextKey()) return
    if (!isOperationalMissionCurrent(currentOperationalMissionId())) return
    const scope = dependencies.readParticipationScope?.()
    if (scope === undefined || typeof scope.operationalDeviceIdsAt !== 'function') return
    const observedAt = now().toISOString()
    const takingPart = new Set(scope.operationalDeviceIdsAt(observedAt))
    // A later poll that falls back to the trusted scope must not redraw
    // someone this removal took off the map.
    trustedOperationalScope = { contextKey: last.contextKey, scope, acceptedAt: now().getTime() }
    if (last.snapshot.devices.every(device => takingPart.has(device.device_id)) &&
        last.snapshot.positions.every(position => takingPart.has(position.device_id)) &&
        [...last.trailDeviceIds].every(id => takingPart.has(id))) return
    publishOperationalSnapshot(scope.filterSnapshot(last.snapshot, observedAt))
  }

  /** Keeps retained current positions isolated to one mission runtime context. */
  function currentOperationalContextKey(): string {
    return currentOperationalMissionId() ?? 'no-active-mission'
  }

  /** Returns whether retained participant selection is still safe to use. */
  function hasUsableTrustedScope(contextKey: string): boolean {
    if (trustedOperationalScope?.contextKey !== contextKey) return false
    return now().getTime() - trustedOperationalScope.acceptedAt <= MAX_TRUSTED_OPERATIONAL_SCOPE_AGE_MS
  }

  /** Captures mission identity without treating explicit idle as an unknown key. */
  function currentOperationalMissionId(): string | null {
    return useMissionStore.getState().currentMission?.id ?? null
  }

  /** Checks operational ownership before retention, freshness or publication. */
  function isOperationalMissionCurrent(missionId: string | null): boolean {
    const missionState = useMissionStore.getState()
    const phase = missionState.phase
    const mission = missionState.currentMission
    const missionPhaseAllowsPublication = missionId === null
      ? phase !== 'active'
      : phase === 'active' || phase === 'paused'
    const missionRecordAllowsPublication = missionId === null ||
      mission?.status === 'active' || mission?.status === 'paused'
    return acceptingRuntimeUpdates && runtimeGeneration === activeTrackingRuntimeGeneration &&
      missionId === currentOperationalMissionId() && missionPhaseAllowsPublication &&
      missionRecordAllowsPublication
  }

  /** Applies evidence windows independently from immediate current-position visibility. */
  function filterMissionEvidenceSnapshot(snapshot: TrackingSnapshot): TrackingSnapshot {
    const canonicalSnapshot = filterCanonicalFixTimeEvidenceSnapshot(snapshot)
    if (dependencies.missionModelEnabled !== true) return canonicalSnapshot
    const scope = dependencies.readParticipationScope?.()
    return scope?.filterEvidenceSnapshot(canonicalSnapshot, now().toISOString()) ?? {
      ...canonicalSnapshot,
      devices: [],
      positions: [],
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    }
  }

  /** Filters every fetched history row and clamps its durable cursor to mission evidence scope. */
  function scopeHistoryPersistenceInput(input: TrackingHistoryChunkPersistenceInput): {
    readonly input: TrackingHistoryChunkPersistenceInput
    readonly positions: readonly NormalizedTrackingPosition[]
    readonly historyFrom: string | null
  } {
    const canonicalPositions = filterCanonicalFixTimeEvidencePositions(input.positions)
    if (dependencies.missionModelEnabled !== true) {
      return { input, positions: canonicalPositions, historyFrom: input.historyFrom }
    }
    if (readParticipationScopeStatus() !== 'ready') {
      throw new Error(
        'Participant selection is unavailable; tracking history cannot be persisted safely.',
      )
    }
    // Another mission's selection, or none after leaving, would silently filter
    // these fixes out; failing records them as possibly missing. With no fixes
    // nothing is lost, and no history is claimed as read [DON-462].
    if (dependencies.readParticipationScopeMissionId !== undefined &&
        dependencies.readParticipationScopeMissionId() !== input.expectedMissionId) {
      if (canonicalPositions.length === 0) return { input, positions: [], historyFrom: null }
      throw new Error('Participant selection now belongs to another mission; tracking history cannot be persisted safely.')
    }
    const scope = dependencies.readParticipationScope?.()
    if (scope === undefined) {
      throw new Error(
        'Participant selection is unavailable; tracking history cannot be persisted safely.',
      )
    }
    return {
      input,
      positions: canonicalPositions.filter((position) =>
        scope.includesAt(position.device_id, position.timestamp)),
      historyFrom: scope.firstEvidenceTimestampAtOrAfter(
        input.deviceId,
        input.historyFrom,
        input.reconciledUntil,
      ),
    }
  }

  /** Waits for an in-flight participant refresh before admitting durable history. */
  async function waitForParticipantScopeReady(expectedMissionId: string): Promise<void> {
    const status = readParticipationScopeStatus()
    if (status === 'ready') return
    if (status === 'error' || dependencies.subscribeParticipationScope === undefined) {
      throw new Error(
        'Participant selection is unavailable; tracking history cannot be persisted safely.',
      )
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timeout: ReturnType<typeof setTimeout> | null = null
      let unsubscribeScope: () => void = () => undefined
      let unsubscribeMission: () => void = () => undefined
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        participantScopeWaiters.delete(cancel)
        if (timeout !== null) clearTimeout(timeout)
        unsubscribeScope()
        unsubscribeMission()
        if (error === undefined) resolve()
        else reject(error)
      }
      const cancel = (): void => settle(new Error(
        'Tracking runtime stopped while participant selection was loading.',
      ))
      const timeoutWait = (): void => settle(new Error(
        'Participant selection is unavailable; tracking history cannot be persisted safely.',
      ))
      const observe = (): void => {
        if (!acceptingRuntimeUpdates) {
          cancel()
          return
        }
        const participantMissionId = dependencies.readParticipationScopeMissionId === undefined
          ? useMissionStore.getState().currentMission?.id ?? null
          : dependencies.readParticipationScopeMissionId()
        if (participantMissionId !== expectedMissionId) {
          settle(new Error('Mission changed before participant selection became ready.'))
          return
        }
        const nextStatus = readParticipationScopeStatus()
        if (nextStatus === 'ready') {
          settle()
        } else if (nextStatus === 'error') {
          settle(new Error(
            'Participant selection is unavailable; tracking history cannot be persisted safely.',
          ))
        }
      }
      participantScopeWaiters.add(cancel)
      unsubscribeScope = dependencies.subscribeParticipationScope!(observe)
      unsubscribeMission = useMissionStore.subscribe(observe)
      timeout = setTimeout(timeoutWait, participantScopeReadyTimeoutMs)
      observe()
    })
  }

  /** Treats a missing scope as unavailable while retaining legacy test/runtime compatibility. */
  function readParticipationScopeStatus(): 'loading' | 'ready' | 'error' {
    if (dependencies.missionModelEnabled !== true) return 'ready'
    return dependencies.readParticipationScopeStatus?.()
      ?? (dependencies.readParticipationScope === undefined ? 'error' : 'ready')
  }

  /** Keeps a scope failure operator-visible without presenting an empty map as cached truth. */
  function participantScopeWarning(): string | null {
    const status = readParticipationScopeStatus()
    if (status === 'ready') return null
    const hasTrustedScope = hasUsableTrustedScope(currentOperationalContextKey())
    return status === 'loading'
      ? hasTrustedScope
        ? 'PARTICIPANT SELECTION LOADING — current positions remain visible under the last trusted selection while mission participation reloads.'
        : 'PARTICIPANT SELECTION LOADING — current positions will appear as soon as mission participation is ready.'
      : hasTrustedScope
        ? 'PARTICIPANT SELECTION UNAVAILABLE — current positions remain visible under the last trusted selection; mission history and new selection changes are held until participation reloads.'
        : 'PARTICIPANT SELECTION UNAVAILABLE — current positions cannot be shown until mission participation reloads.'
  }

  /** Keeps current-position publication independent of participant SQLite writes. */
  function applyParticipantRosterWithoutBlocking(
    devices: readonly NormalizedTrackingDevice[],
    context: TrackingSnapshotContext | undefined,
  ): void {
    // Polling emits an application-owned empty idle snapshot before a mission.
    // It is not a roster observation and must not erase GET-only discovery.
    if (
      context?.participantRosterAuthoritative === false &&
      devices.length === 0 &&
      (dependencies.readParticipationScopeStatus === undefined ||
        readParticipationScopeStatus() === 'ready')
    ) return
    try {
      // The fetch id lets the participant runtime tell a repeat delivery of
      // one roster from a second roster (DON-300 item 8, box run 5a).
      // The poller says when it passed on its previous roster [DON-402].
      const lastKnown = {
        ...(context?.participantRosterLastKnown === true ? { lastKnown: true } : {}),
        // When the read started, to order it against group reads [DON-402].
        ...(context?.participantRosterReadStartedAt === undefined ? {} : { readStartedAt: context.participantRosterReadStartedAt }),
      }
      const update = context?.participantRosterAuthoritative === false
        ? dependencies.applyParticipantRoster?.(devices, { complete: false, ...lastKnown })
        : context?.rosterObservationId === undefined
          ? Object.keys(lastKnown).length > 0
            ? dependencies.applyParticipantRoster?.(devices, { complete: true, ...lastKnown })
            : dependencies.applyParticipantRoster?.(devices)
          : dependencies.applyParticipantRoster?.(devices, { complete: true, rosterObservationId: context.rosterObservationId, ...lastKnown })
      void Promise.resolve(update).catch((error) => {
        logger.warn('Participant roster reconciliation failed.', error)
      })
    } catch (error) {
      logger.warn('Participant roster reconciliation failed.', error)
    }
  }
}

async function preloadParticipantDiscovery(
  client: unknown,
  dependencies: Pick<
    StartTrackingRuntimeDependencies,
    'applyParticipantGroups' | 'applyParticipantRoster' | 'applyParticipantRosterError' | 'applyParticipantCatalogue'
  >,
  logger: TrackingRuntimeLogger,
  isCurrent: () => boolean,
  guard?: CatalogueReadGuard,
): Promise<void> {
  if (!isParticipantRosterClient(client)) {
    if (isCurrent()) {
      dependencies.applyParticipantRosterError?.(
        'Participant selection is unavailable because the tracking client cannot read the Traccar roster.',
      )
    }
    return
  }
  try {
    // One start time for both reads, so their answers order against later reads [DON-402].
    const readStartedAt = Date.now()
    await client.authenticate()
    const [roster, groups] = await Promise.allSettled([
      readRoster(client),
      readGroupList(client),
      // Current fixes stay on the same bulk GET path. They are intentionally
      // not published to the operational map until participation is known, so
      // their failure must not discard a usable roster and group list [DON-402].
      client.getCurrentPositions().catch((error: unknown) => {
        logger.warn('Participant discovery current-position read failed; groups and devices are still applied.', error)
      }),
    ])
    if (!isCurrent()) return
    // Groups and devices are accepted together or not at all, as on master:
    // if either read failed, nothing is applied and the error is shown [DON-402].
    if (roster.status === 'rejected' || groups.status === 'rejected') {
      if (!(guard?.isNewest('devices') ?? true) || !(guard?.isNewest('groups') ?? true)) return
      const deviceFailure = roster.status === 'rejected'
      const reason = roster.status === 'rejected' ? roster.reason : groups.status === 'rejected' ? groups.reason : null
      logger.warn(deviceFailure ? 'Participant roster preload failed.' : 'Participant group preload failed.', reason)
      dependencies.applyParticipantRosterError?.(deviceFailure
        ? `Participant roster could not be loaded. Device-level fallback remains available after tracking reconnects: ${errorText(reason)}`
        : `Traccar groups could not be read, so the group list shown may be out of date or empty. Individual devices remain available. Opening Settings reads the groups again: ${errorText(reason)}`)
      return
    }
    if (!(guard?.isNewest('groups') ?? true)) return
    if (guard && !guard.isNewest('devices')) {
      guard.claim('groups')
      await dependencies.applyParticipantGroups?.(groups.value.accepted, { rejectedCount: groups.value.rejectedCount, readStartedAt })
      return
    }
    guard?.claim('devices')
    guard?.claim('groups')
    let problem: string | null = null
    if (dependencies.applyParticipantCatalogue !== undefined) {
      problem = await dependencies.applyParticipantCatalogue({
        groups: groups.value.accepted,
        groupsRejectedCount: groups.value.rejectedCount,
        devices: roster.value.accepted,
        rosterComplete: roster.value.complete,
        readStartedAt,
      }) ?? null
    } else {
      await Promise.all([
        roster.value.complete
          ? dependencies.applyParticipantRoster?.(roster.value.accepted)
          : dependencies.applyParticipantRoster?.(roster.value.accepted, { complete: false }),
        dependencies.applyParticipantGroups?.(groups.value.accepted),
      ])
    }
    // Re-checked after the await, as master does: an older connection's
    // completion never clears a newer connection's error [DON-402].
    if (isCurrent()) dependencies.applyParticipantRosterError?.(problem)
  } catch (error) {
    logger.warn('Participant roster preload failed.', error)
    if (isCurrent()) {
      dependencies.applyParticipantRosterError?.(
        `Participant roster could not be loaded. Device-level fallback remains available after tracking reconnects: ${errorText(error)}`,
      )
    }
  }
}

/**
 * Reads the authorised groups and devices once, without publishing or
 * enrolling anything. Throws a volunteer-readable error when it cannot.
 */
async function fetchParticipantCatalogue(client: unknown): Promise<ParticipantCatalogue> {
  if (!isParticipantRosterClient(client)) {
    throw new Error('The tracking client cannot read the Traccar groups.')
  }
  const readStartedAt = Date.now()
  await client.authenticate()
  // Keep the usable half when the group endpoint alone fails.
  const [roster, groups] = await Promise.allSettled([readRoster(client), readGroupList(client)])
  if (groups.status === 'rejected') {
    if (roster.status === 'rejected' || !roster.value.complete) throw groups.reason
    return {
      groups: [], groupReadError: errorText(groups.reason), devices: roster.value.accepted,
      rosterComplete: true, readStartedAt,
    }
  }
  if (roster.status === 'rejected') {
    return {
      groups: groups.value.accepted,
      groupsRejectedCount: groups.value.rejectedCount,
      devices: null,
      rosterComplete: false,
      deviceReadError: errorText(roster.reason),
      readStartedAt,
    }
  }
  return {
    groups: groups.value.accepted,
    devices: roster.value.accepted,
    rosterComplete: roster.value.complete,
    groupsRejectedCount: groups.value.rejectedCount,
    readStartedAt,
  }
}

/** Lets a preload publish groups and devices only while no newer read has supplied them [DON-402]. */
type CatalogueReadGuard = {
  readonly isNewest: (part: 'groups' | 'devices') => boolean
  readonly claim: (part: 'groups' | 'devices') => boolean
}

/** Reads the device roster with its completeness. */
async function readRoster(client: ParticipantRosterClient): Promise<{
  readonly accepted: readonly NormalizedTrackingDevice[]
  readonly complete: boolean
}> {
  return client.getDevicesWithReport?.() ?? client.getDevices().then((accepted) => ({ accepted, complete: true }))
}

/** An error's message, for an operator-facing sentence. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * True when two configurations are the same server URL and username, as in
 * decision A: the Start draft and the team default are kept. A new password
 * or token on the same login still ends the kept catalogue (see
 * `supersedeParticipantCatalogue`) [DON-402].
 */
function isSameConnection(previous: TrackingRuntimeConfig, next: TrackingRuntimeConfig): boolean {
  return normalizedServerUrl(previous.baseUrl) === normalizedServerUrl(next.baseUrl) &&
    (previous.email ?? '').trim().toLowerCase() === (next.email ?? '').trim().toLowerCase()
}

/** Match valid addresses canonically, keeping malformed values distinct from a disconnect. */
function normalizedServerUrl(baseUrl?: string): string | undefined {
  if (baseUrl === undefined) return undefined
  return trackingServerKey(baseUrl) ?? baseUrl.trim().replace(/\/+$/u, '')
}

/** Reads the group list with its unreadable-row count when the client reports one [DON-402]. */
async function readGroupList(client: ParticipantRosterClient): Promise<GroupListNormalizationResult> {
  if (client.getGroupsWithReport !== undefined) return client.getGroupsWithReport()
  return { accepted: await client.getGroups(), rejectedCount: 0 }
}

function isParticipantRosterClient(client: unknown): client is ParticipantRosterClient {
  if (typeof client !== 'object' || client === null) return false
  const candidate = client as Partial<ParticipantRosterClient>
  return (
    typeof candidate.authenticate === 'function' &&
    typeof candidate.getDevices === 'function' &&
    typeof candidate.getGroups === 'function' &&
    typeof candidate.getCurrentPositions === 'function'
  )
}

function hasBreadcrumbClient(client: unknown): client is Pick<ParticipantRosterClient, never> & {
  readonly getBreadcrumbsWithReport: (
    deviceId: string,
    from: Date,
    to: Date,
    signal?: AbortSignal,
  ) => Promise<BreadcrumbNormalizationResult>
} {
  return typeof client === 'object' && client !== null &&
    typeof (client as { readonly getBreadcrumbsWithReport?: unknown }).getBreadcrumbsWithReport === 'function'
}

function createBreadcrumbRendererSessionId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}

function throwIfBreadcrumbQueryAborted(signal?: AbortSignal): void {
  if (signal?.aborted !== true) {
    return
  }
  const error = new Error('Canonical breadcrumb query was cancelled.')
  error.name = 'AbortError'
  throw error
}

function invalidateTrackingRuntimeGeneration(runtimeGeneration: number): void {
  if (activeTrackingRuntimeGeneration === runtimeGeneration) {
    activeTrackingRuntimeGeneration = ++nextTrackingRuntimeGeneration
  }
}

/** Runs one mission save, either in its own turn of the save queue or inside a turn already held. */
type RunTrackingSave = (save: () => Promise<void>) => Promise<void>

/** Runs one mission save unless the tracking runtime that accepted it has been replaced. */
async function runInTrackingGeneration(
  runtimeGeneration: number,
  operation: () => Promise<void>,
): Promise<void> {
  if (runtimeGeneration !== activeTrackingRuntimeGeneration) {
    throw new Error('Tracking runtime changed before accepted mission evidence could be persisted.')
  }
  await operation()
}

function enqueueTrackingPersistence(
  runtimeGeneration: number,
  operation: () => Promise<void>,
): Promise<void> {
  const run = trackingPersistenceTail.then(() => runInTrackingGeneration(runtimeGeneration, operation))
  trackingPersistenceTail = run.catch(() => undefined)
  return run
}

function enqueueTrackingCacheWrite(
  runtimeGeneration: number,
  cache: TrackingRuntimeCache,
  contents: string,
): Promise<unknown> {
  const run = trackingCacheWriteTail.then(() =>
    runtimeGeneration === activeTrackingRuntimeGeneration
      ? cache.write(contents)
      : null,
  )
  trackingCacheWriteTail = run.catch(() => undefined)
  return run
}

type TrackingCacheWriteLaneEntry = {
  readonly key: string
  readonly serialize: () => string | Promise<string>
  readonly completion: Promise<void>
  readonly resolve: () => void
}

type LatestTrackingCacheWriteLane = {
  readonly enqueue: (key: string, serialize: () => string | Promise<string>) => Promise<void>
  readonly settle: (closeAdmission?: boolean) => Promise<void>
}

/**
 * Bounds latest-state cache work to one active write and one replaceable
 * pending payload. Superseded cache states need no loss marker because the
 * cache is recovery state, not the mission evidence ledger.
 */
function createLatestTrackingCacheWriteLane(dependencies: {
  readonly write: (contents: string) => Promise<unknown>
  readonly onFailure: (error: unknown) => void
  readonly onSuccess: () => void
}): LatestTrackingCacheWriteLane {
  let activeEntry: TrackingCacheWriteLaneEntry | null = null
  let pendingEntry: TrackingCacheWriteLaneEntry | null = null
  let lastDurableKey: string | null = null
  let accepting = true

  /** Creates one externally awaitable lane entry without a rejecting promise. */
  function createEntry(
    key: string,
    serialize: () => string | Promise<string>,
  ): TrackingCacheWriteLaneEntry {
    let resolve = (): void => undefined
    const completion = new Promise<void>((settle) => {
      resolve = settle
    })
    return { key, serialize, completion, resolve }
  }

  /** Runs one write and advances directly to the single latest pending value. */
  async function runEntry(entry: TrackingCacheWriteLaneEntry): Promise<void> {
    try {
      const contents = await Promise.resolve().then(entry.serialize)
      await dependencies.write(contents)
      lastDurableKey = entry.key
      dependencies.onSuccess()
    } catch (error) {
      dependencies.onFailure(error)
    } finally {
      if (activeEntry === entry) {
        activeEntry = null
        const nextEntry = pendingEntry
        pendingEntry = null
        if (nextEntry !== null) startEntry(nextEntry)
      }
      entry.resolve()
    }
  }

  /** Starts one entry without exposing its contained rejection. */
  function startEntry(entry: TrackingCacheWriteLaneEntry): void {
    activeEntry = entry
    void runEntry(entry)
  }

  return {
    enqueue: (key, serialize) => {
      if (!accepting) return Promise.resolve()
      if (pendingEntry?.key === key) return pendingEntry.completion
      if (activeEntry?.key === key && pendingEntry === null) {
        return activeEntry.completion
      }
      if (activeEntry === null && key === lastDurableKey) {
        return Promise.resolve()
      }

      const entry = createEntry(key, serialize)
      if (activeEntry === null) {
        startEntry(entry)
      } else {
        pendingEntry?.resolve()
        pendingEntry = entry
      }
      return entry.completion
    },
    settle: async (closeAdmission = true) => {
      if (closeAdmission) accepting = false
      while (activeEntry !== null || pendingEntry !== null) {
        const currentCompletion = activeEntry?.completion
        if (currentCompletion === undefined) throw new Error('Tracking cache settlement lost its active writer.')
        await currentCompletion
      }
    },
  }
}

/** Creates an exact semantic identity for one bounded persistence payload. */
function createMissionEvidencePayloadKey(snapshot: TrackingSnapshot): string {
  const canonicalSnapshot = filterCanonicalFixTimeEvidenceSnapshot(snapshot)
  /** Projects only fields that can change durable position state. */
  const projectPosition = (position: NormalizedTrackingPosition) => ({
    source_position_id: position.id,
    device_id: position.device_id,
    lat: position.lat,
    lon: position.lon,
    altitude: position.altitude,
    speed: position.speed,
    battery: position.battery,
    accuracy: position.accuracy,
    source: position.source,
    timestamp: position.timestamp,
    timestamp_source: 'fix' as const,
    data_origin: position.data_origin,
  })
  return JSON.stringify({
    devices: canonicalSnapshot.devices.map((device) => ({
      device_id: device.device_id,
      name: device.name,
      status: device.status,
      last_seen: device.last_seen,
      suspect_contact: device.suspect_contact,
      group_id: device.group_id ?? null,
      unique_id: device.unique_id,
    })),
    positions: canonicalSnapshot.positions.map(projectPosition),
    breadcrumbs: getBreadcrumbsForMissionPersistence(canonicalSnapshot)
      .map(projectPosition),
  })
}

function createTrackingCacheDataKey(snapshot: TrackingSnapshot): string {
  return [
    getTrackingCacheIdentityToken(snapshot.devices),
    getTrackingCacheIdentityToken(snapshot.positions),
    getTrackingCacheIdentityToken(snapshot.breadcrumbs),
  ].join(':')
}

function getTrackingCacheIdentityToken(value: object): number {
  const existing = trackingCacheIdentityTokens.get(value)
  if (existing !== undefined) {
    return existing
  }

  const nextToken = nextTrackingCacheIdentityToken
  nextTrackingCacheIdentityToken += 1
  trackingCacheIdentityTokens.set(value, nextToken)
  return nextToken
}

/** Groups consecutive failures by power of two so an outage logs O(log n) breadcrumbs. */
function failureCountBucket(consecutiveFailures: number): number {
  return consecutiveFailures <= 0 ? 0 : Math.floor(Math.log2(consecutiveFailures)) + 1
}

function buildTrackingSnapshotDiagnosticFields(
  snapshot: TrackingSnapshot,
): Record<string, number> {
  const budgets = snapshot.breadcrumbMetadata?.deviceBudgets ?? []
  const finiteGeometryBounds = budgets.flatMap((budget) =>
    typeof budget.geometryErrorBoundMetres === 'number' &&
    Number.isFinite(budget.geometryErrorBoundMetres)
      ? [budget.geometryErrorBoundMetres]
      : [],
  )
  return {
    deviceCount: snapshot.devices.length,
    currentPositionCount: snapshot.positions.length,
    breadcrumbCount: snapshot.breadcrumbs.length,
    retainedBreadcrumbCount: snapshot.breadcrumbMetadata?.totalRetained ?? snapshot.breadcrumbs.length,
    observedBreadcrumbCount: snapshot.breadcrumbMetadata?.totalObserved ?? snapshot.breadcrumbs.length,
    truncatedDeviceCount: budgets.filter((budget) => budget.truncated).length,
    degradedGeometryDeviceCount: budgets.filter(
      (budget) => budget.truncated && budget.targetGeometryErrorSatisfied === false,
    ).length,
    maximumGeometryErrorBoundMetres:
      finiteGeometryBounds.length === 0 ? 0 : Math.max(...finiteGeometryBounds),
  }
}

function limitSnapshotForMissionPersistence(
  snapshot: TrackingSnapshot,
  maxPersistedPositionsPerSnapshot: number | undefined,
): TrackingSnapshot {
  if (maxPersistedPositionsPerSnapshot === undefined) {
    return snapshot
  }

  const maxBreadcrumbs = Math.max(0, maxPersistedPositionsPerSnapshot - snapshot.positions.length)
  const persistenceBreadcrumbs = getBreadcrumbsForMissionPersistence(snapshot)
  if (persistenceBreadcrumbs.length <= maxBreadcrumbs) {
    return snapshot
  }

  const limitedPersistenceBreadcrumbs = [...persistenceBreadcrumbs]
    .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp))
    .slice(maxBreadcrumbs === 0 ? persistenceBreadcrumbs.length : -maxBreadcrumbs)

  if (snapshot.rawBreadcrumbsForPersistence !== undefined) {
    return {
      ...snapshot,
      rawBreadcrumbsForPersistence: limitedPersistenceBreadcrumbs,
    }
  }

  return {
    ...snapshot,
    // This cap is currently used only by browser validation storage limits.
    // Do not enable a real desktop persistence cap with this global slice: a
    // future operational cap must be per-device fair, matching the live
    // breadcrumb render budget, so one noisy tracker cannot evict another
    // rescuer's stored mission trail.
    breadcrumbs: limitedPersistenceBreadcrumbs,
  }
}

/**
 * Reads the duplicate-suppression keys of a mission's stored fixes. This is up
 * to 5,000 full rows per device read on the desktop main process, so call it
 * only when a fix without a source id needs the check [audit P7].
 */
async function loadPersistedPositionKeys(
  missionStore: TrackingRuntimeMissionStore,
  missionId: string,
): Promise<PersistedPositionKeyCache> {
  const positions = missionStore.listRecentPositions === undefined
    ? await missionStore.listPositions(missionId)
    : await missionStore.listRecentPositions(missionId, MAX_RESTART_BREADCRUMBS_PER_DEVICE)
  return {
    missionId,
    keys: new Set(positions.flatMap((position) => createPersistedPositionKeys(position))),
  }
}

/**
 * Saves a snapshot's devices and accepted fixes to the active mission. Returns
 * the duplicate keys to reuse, or null while they have not been read.
 */
async function persistTrackingSnapshot(
  snapshot: TrackingSnapshot,
  missionStore: TrackingRuntimeMissionStore,
  persistedPositionKeyCache: PersistedPositionKeyCache | null,
  expectedMissionId: string | null,
  notifyDurablePositionChange?: (changedPositionCount: number) => void,
  legacyAutoParticipants = true,
  notifyStoreWriteOutcome?: (missionId: string, outcome: StoreWriteOutcome) => void,
): Promise<PersistedPositionKeyCache | null> {
  const activeMission = await missionStore.getActiveMission()
  if (
    activeMission === null ||
    (expectedMissionId !== null && activeMission.id !== expectedMissionId)
  ) {
    if (expectedMissionId !== null) {
      throw new Error(
        'Tracking mission changed before accepted evidence could be persisted.',
      )
    }
    return null
  }

  const acceptedPositions = [
    ...getBreadcrumbsForMissionPersistence(snapshot),
    ...snapshot.positions,
  ].filter((position) =>
    position.timestamp_source === 'fix' && position.fix_time_unverified !== true)
  // Null means the stored keys were never read, not that none are stored, so a
  // later fix without an id still gets its duplicate check [audit P7].
  let nextPositionKeyCache =
    persistedPositionKeyCache?.missionId === activeMission.id ? persistedPositionKeyCache : null
  if (
    nextPositionKeyCache === null &&
    acceptedPositions.some((position) => createIncomingPositionCacheKeys(position).length > 0)
  ) {
    nextPositionKeyCache = await loadPersistedPositionKeys(missionStore, activeMission.id)
  }

  // Persist all devices in ONE batched write when the store supports it. A per-device loop is
  // one commit — and at synchronous=FULL one fsync — per device, so a 32-device mission blocked
  // the main-process event loop for tens of seconds every poll on a slow field disk (DON-240).
  if (snapshot.devices.length > 0) {
    if (missionStore.upsertDevicesBulk !== undefined) {
      await missionStore.upsertDevicesBulk({
        mission_id: activeMission.id,
        devices: snapshot.devices.map((device) => ({
          device_id: device.device_id,
          name: device.name,
          color: createDeviceColor(device.device_id),
          status: device.status,
          last_seen: device.last_seen,
          ...(device.suspect_contact ? { suspect_contact: true as const } : {}),
          group_id: device.group_id ?? null,
          unique_id: device.unique_id,
        })),
        ...(legacyAutoParticipants ? { participant_provenance: 'legacy_auto' as const } : {}),
      })
    } else {
      for (const device of snapshot.devices) {
        await missionStore.upsertDevice({
          mission_id: activeMission.id,
          device_id: device.device_id,
          name: device.name,
          color: createDeviceColor(device.device_id),
          status: device.status,
          last_seen: device.last_seen,
          ...(device.suspect_contact ? { suspect_contact: true as const } : {}),
          group_id: device.group_id ?? null,
          unique_id: device.unique_id,
          ...(legacyAutoParticipants ? { participant_provenance: 'legacy_auto' as const } : {}),
        })
      }
    }
  }

  const newPositions: {
    readonly source_position_id?: string | null
    readonly device_id: string
    readonly lat: number
    readonly lon: number
    readonly altitude?: number | null
    readonly speed?: number | null
    readonly battery?: number | null
    readonly accuracy?: number | null
    readonly source?: string | null
    readonly timestamp?: string | null
    readonly timestamp_source?: 'fix' | null
    readonly data_origin?: 'live' | 'cache'
  }[] = []
  const newPositionKeys: string[] = []
  const stagedPositionKeys = new Set<string>()

  for (const position of acceptedPositions) {
    const positionKeys = createIncomingPositionCacheKeys(position)
    const cacheLookupKeys = positionKeys
    if (
      cacheLookupKeys.some((positionKey) =>
        nextPositionKeyCache?.keys.has(positionKey) || stagedPositionKeys.has(positionKey)
      )
    ) {
      continue
    }

    for (const positionKey of positionKeys) {
      stagedPositionKeys.add(positionKey)
    }
    newPositions.push({
      source_position_id: position.id,
      device_id: position.device_id,
      lat: position.lat,
      lon: position.lon,
      altitude: position.altitude,
      speed: position.speed,
      battery: position.battery,
      accuracy: position.accuracy,
      source: position.source,
      timestamp: position.timestamp,
      timestamp_source: 'fix',
      data_origin: position.data_origin,
    })
    newPositionKeys.push(...positionKeys)
  }

  if (newPositions.length === 0) {
    return nextPositionKeyCache
  }

  // Each Electron store call is one synchronous SQLite transaction on the main
  // thread. After a restart no keys are loaded, so one snapshot can carry
  // thousands of unseen fixes; write them in bounded pieces so no single
  // transaction holds the main loop. Pieces carry no checkpoint, inserts are
  // idempotent, and keys are cached only after every piece succeeds, so a
  // failed piece is retried in full by the next snapshot [DON-313]. A
  // malformed fix does not fail its piece: the store refuses and records it,
  // commits the rest, and reports it in the acknowledgement [DON-338 STO-3].
  if (missionStore.persistTrackingPositionsBulk !== undefined) {
    for (let start = 0; start < newPositions.length; start += HISTORY_PIECE_ROW_BUDGET) {
      const persisted = await missionStore.persistTrackingPositionsBulk({
        mission_id: activeMission.id,
        positions: newPositions.slice(start, start + HISTORY_PIECE_ROW_BUDGET),
        checkpoints: [],
      })
      notifyStoreWriteOutcome?.(activeMission.id, persisted)
      notifyDurablePositionChange?.(persisted.changedPositionCount)
    }
  } else if (missionStore.addPositionsBulk !== undefined) {
    const persisted = await missionStore.addPositionsBulk({
      mission_id: activeMission.id,
      positions: newPositions,
    })
    notifyDurablePositionChange?.(
      Array.isArray(persisted) ? persisted.length : newPositions.length,
    )
  } else {
    for (const position of newPositions) {
      await missionStore.addPosition({
        mission_id: activeMission.id,
        ...position,
      })
    }
    notifyDurablePositionChange?.(newPositions.length)
  }

  for (const positionKey of newPositionKeys) {
    nextPositionKeyCache?.keys.add(positionKey)
  }

  return nextPositionKeyCache
}

/**
 * Returns the un-decimated breadcrumb payload for mission storage when present.
 */
function getBreadcrumbsForMissionPersistence(
  snapshot: TrackingSnapshot,
): readonly NormalizedTrackingPosition[] {
  return snapshot.rawBreadcrumbsForPersistence ?? snapshot.breadcrumbs
}

/**
 * Returns only safe in-memory suppression keys for an incoming tracking fix.
 */
export function createIncomingPositionCacheKeys(
  position: NormalizedTrackingPosition,
): readonly string[] {
  // Source identities are stable keys, not immutable payloads. Traccar can
  // correct coordinates or timestamps for an existing position id, so every
  // sourced fix must reach the mission store's idempotent correction check.
  // Only legacy coordinate/time identities are safe to suppress in memory.
  return position.id.trim() === ''
    ? [createTrackingPositionCoordinateKey(position)]
    : []
}

function createPersistedPositionKeys(position: {
  readonly id?: string
  readonly source_position_id?: string | null
  readonly device_id: string
  readonly lat?: number
  readonly lon?: number
  readonly timestamp: string
}): readonly string[] {
  const keys: string[] = []
  const persistedId = position.source_position_id?.trim()
  if (persistedId) {
    return keys
  }
  const lat = Number(position.lat)
  const lon = Number(position.lon)
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    keys.push(createTrackingPositionCoordinateKey({
      device_id: position.device_id,
      lat,
      lon,
      timestamp: position.timestamp,
    }))
  }

  if (keys.length === 0) {
    keys.push(`${position.device_id}:time:${position.timestamp}`)
  }

  return keys
}

/**
 * Returns valid persisted active-mission positions for initial breadcrumb rendering.
 */
async function getInitialPersistedBreadcrumbs(
  missionStore: TrackingRuntimeMissionStore,
  missionId: string | null,
  breadcrumbQueryRequestId?: string,
): Promise<{
  readonly missionId: string | null
  readonly positions: readonly NormalizedTrackingPosition[]
  readonly totalObservedByDevice: Readonly<Record<string, number>>
  readonly selectionMetadataByDevice: Readonly<Record<string, {
    readonly geometryErrorBoundMetres: number | null
    readonly targetGeometryErrorSatisfied: boolean
  }>>
  readonly historyCheckpointsByDevice: Readonly<
    Record<string, BreadcrumbHistoryCheckpointSeed>
  >
  readonly droppedPositionCount: number
}> {
  if (missionId === null) {
    return {
      missionId: null,
      positions: [],
      totalObservedByDevice: {},
      selectionMetadataByDevice: {},
      historyCheckpointsByDevice: {},
      droppedPositionCount: 0,
    }
  }

  const [selected, historyCheckpoints] = await Promise.all([
    missionStore.listBreadcrumbPositions === undefined
      ? Promise.resolve(null)
      : breadcrumbQueryRequestId === undefined
        ? missionStore.listBreadcrumbPositions(
            missionId,
            MAX_RESTART_BREADCRUMBS_PER_DEVICE,
          )
        : missionStore.listBreadcrumbPositions(
            missionId,
            MAX_RESTART_BREADCRUMBS_PER_DEVICE,
            breadcrumbQueryRequestId,
          ),
    missionStore.listTrackingHistoryCheckpoints === undefined
      ? Promise.resolve([])
      : missionStore.listTrackingHistoryCheckpoints(missionId),
  ])
  const positions = selected?.positions ?? await (
    missionStore.listRecentPositions === undefined
      ? missionStore.listPositions(missionId)
      : missionStore.listRecentPositions(
          missionId,
          MAX_RESTART_BREADCRUMBS_PER_DEVICE,
        )
  )
  const totalObservedByDevice =
    selected === null
      ? Object.fromEntries(
          [...new Set(positions.map((position) => position.device_id))].map(
            (deviceId) => [
              deviceId,
              positions.filter((position) => position.device_id === deviceId).length,
            ],
          ),
        )
      : Object.fromEntries(
          selected.deviceTotals.map((entry) => [entry.device_id, entry.total]),
        )
  const selectionMetadataByDevice = Object.fromEntries(
    (selected?.deviceSelections ?? []).map((entry) => [
      entry.device_id,
      {
        geometryErrorBoundMetres: entry.geometryErrorBoundMetres,
        targetGeometryErrorSatisfied: entry.targetGeometryErrorSatisfied,
        ...(entry.timeBucketWidthMs === undefined
          ? {}
          : { timeBucketWidthMs: entry.timeBucketWidthMs }),
        ...(entry.spatialBucketWidthDegrees === undefined
          ? {}
          : { spatialBucketWidthDegrees: entry.spatialBucketWidthDegrees }),
      },
    ]),
  )
  const historyCheckpointsByDevice = Object.fromEntries(
    historyCheckpoints.map((checkpoint) => [
      checkpoint.device_id,
      {
        historyFrom: checkpoint.history_from,
        reconciledUntil: checkpoint.reconciled_until,
      },
    ]),
  )
  let droppedPositionCount = selected?.droppedPositionCount ?? 0
  const normalizedPositions = positions.flatMap((position) => {
      const lat = Number(position.lat)
      const lon = Number(position.lon)
      const timestamp = safelyNormalizePersistedTrackingTimestamp(position.timestamp)
      if (
        (lat === 0 && lon === 0) ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        !Number.isFinite(lon) ||
        lon < -180 ||
        lon > 180 ||
        timestamp === null
        || position.timestamp_source !== 'fix'
      ) {
        droppedPositionCount += 1
        return []
      }

      return [{
        // Legacy rows predate preservation of Traccar's source position id.
        // Leave the normalized id empty so the accumulator uses its exact
        // coordinate/time fallback identity instead of mistaking our local
        // SQLite UUID for an upstream identity.
        id: position.source_position_id ?? '',
        ...('received_at' in position && typeof position.received_at === 'string' &&
          Date.parse(timestamp) - Date.parse(position.received_at) > FIX_TIME_AHEAD_TOLERANCE_MS
          ? { fix_time_suspect: true as const, clock_conflict_received_at: position.received_at } : {}),
        device_id: position.device_id,
        lat,
        lon,
        altitude: position.altitude ?? null,
        speed: position.speed ?? null,
        battery: position.battery ?? null,
        accuracy: position.accuracy ?? null,
        source: position.source ?? null,
        timestamp,
        timestamp_source: 'fix',
        fix_time_unverified: false,
        ...('trail_jump_before' in position && (position.trail_jump_before === 'endpoint' || position.trail_jump_before === 'span')
          ? { trail_jump_before: position.trail_jump_before } : {}),
        data_origin: position.data_origin ?? 'live',
        cache_age_seconds: null,
        device_cache_stale: false,
      } satisfies NormalizedTrackingPosition]
    })
  return {
    missionId,
    totalObservedByDevice,
    selectionMetadataByDevice,
    historyCheckpointsByDevice,
    positions: normalizedPositions,
    droppedPositionCount,
  }
}

function formatDroppedPersistedBreadcrumbWarning(count: number): string {
  const noun = count === 1 ? 'fix was' : 'fixes were'
  return `${count} unreadable stored breadcrumb ${noun} ignored; valid history and current fixes remain visible.`
}

/**
 * Applies the same explicit ISO and calendar validation to persisted positions
 * regardless of which desktop mission-store adapter supplied them.
 */
function safelyNormalizePersistedTrackingTimestamp(value: unknown): string | null {
  try {
    return normalizeTrackingIsoTimestamp(value, 'Persisted breadcrumb timestamp')
  } catch {
    return null
  }
}

function safelyParseCachedSnapshot(
  contents: string,
  logger: TrackingRuntimeLogger,
): ReturnType<typeof parseTrackingCachePayload> | null {
  try {
    return parseTrackingCachePayload(contents, {
      onDroppedEntries: (summary) => {
        logger.warn('Dropped malformed tracking cache entries.', summary)
      },
    })
  } catch (error) {
    logger.warn('Tracking cache payload was ignored.', error)
    return null
  }
}
