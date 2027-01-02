import type { LostHistoryGap } from '../../../shared/lost-history.mjs'
import type { LostHistorySignOff } from '../admin-sign-off/admin-access-types'
import { APPROVABLE_METHODS, withAdminApproval } from '../admin-sign-off/admin-approval'
import { createBrowserAdminAccess } from './browser-admin-access'
import { validAircraftHeading, verifyAircraftRecord } from '../../../shared/helicopter-record.mjs'
import { normalizeLegacyRosterAttestation, readLegacyRosterAttestation, type LegacyRosterAttestationInput } from '../../../shared/legacy-roster-attestation.mjs'
import { REPLAY_LIFECYCLE_EVENT_TYPES, createClockReversalLimitation, reconstructReplayLifecycle } from '../../../shared/replay-lifecycle.mjs'
import { normalizeMarkerGridReference, retainMarkerGridReference } from '../../../shared/marker-grid-reference.mjs'
import type {
  AddPositionInput,
  CreateOutingInput,
  CreateMissionInput,
  StartSearchDay,
  Device,
  Drawing,
  FinalizeMissionResult,
  GpxMapProjectionPage,
  GpxTrackImport,
  MissionStore,
  RetiredGpxStore,
  Helicopter,
  Marker,
  ListAuditEventsOptions,
  Mission,
  MissionEvent,
  MissionArchiveCustodyInput,
  MissionArchiveInfo,
  MissionArchiveRecoveryIssuance,
  MissionArchiveVerificationInput,
  MissionCleanupBlocker,
  MissionCleanupEligibility,
  MissionCleanupResult,
  MissionReviewReadQuery,
  MissionReviewReadResult,
  MissionReplayReadInput,
  MissionReplayReadResult,
  MissionReplayObjectChunkResult,
  MissionReplayTrackChunkResult,
  MissionStoreInfo,
  MissionParticipant,
  GroupMembershipEvent,
  ParticipantBackfillCheckpoint,
  ParticipantHistoryExclusion,
  ParticipantHistoryLeftOutRows,
  SelectMissionParticipantsInput,
  AddMissionParticipantInput,
  Position,
  PersistTrackingHistoryBatchInput,
  Outing,
  OutingFixSummary,
  EditOutingBoundariesInput,
  EndOutingInput,
  CoverageClaim,
  CoverageManifest,
  CoverageTileCatalog,
  RenameOutingInput,
  UnlockFinalizedMissionInput,
  RestoreMissionForCorrectionInput,
  RestoreMissionForCorrectionResult,
  UpsertDeviceInput,
  UpsertDrawingInput,
  UpsertGpxTrackImportInput,
  UpsertHelicopterInput,
  UpsertMarkerInput,
  SearchArea,
  SearchAssignment,
  SearchPass,
  SearchOperationPage,
  SearchOperationPageKind,
  StartMissionCleanupInput,
  ResumeMissionCleanupInput,
  MissionReplayFilterPage,
  NewDrawingShown,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { showNewDrawingLayerInBrowser } from './browser-harness-layer-catalog-store'
import type {
  AcknowledgeIngestEvidenceLossInput,
  IngestEvidenceHealth,
  IngestEvidenceLossReason,
} from '../../domain/tracking-ingest-evidence'
import { areaDays, dayAssociation } from '../../../shared/day-items.mjs'
import {
  acknowledgeBrowserEvidenceLoss,
  hasUnacknowledgedBrowserEvidenceLoss,
  readBrowserEvidenceHealth,
  readBrowserEvidenceLossState,
  recordBrowserEvidenceLoss,
  type BrowserEvidenceLossByMission,
} from './browser-evidence-loss-state'
import { createTrailBoundaries, createTrailPath } from '../../../shared/trail-path.mjs'
import { coveragePeriodKey } from '../tracking/coverage-filter-store'
import { createBrowserBreadcrumbRemovals, readBrowserRemovedPositionIds } from './browser-breadcrumb-removals'
import type { BreadcrumbRemovalStoreBoundary } from '../breadcrumb-removals/breadcrumb-removal-controller'
import { outingWindowsOverlap } from '../outings/outing-schedule'
import {
  DEFAULT_AUDIT_EVENT_LIMIT,
  isTelemetryEventType,
} from '../mission-review/audit-events'
import { normalizeTrackingIsoTimestamp } from '../tracking/tracking-timestamp'
import {
  HELICOPTER_LAST_UPDATE_ERROR,
  isNewHelicopterObservation,
  parseHelicopterLastUpdate,
} from '../helicopters/helicopter-observation-time'
import { evaluateParticipantBackfill, indexSelectionMembership } from '../../../shared/participant-backfill-completeness.mjs'
import { recordBrowserHistoryReceipts, type BrowserHistoryReceipt } from './browser-history-receipts'
import { hasGpxPositionGap } from '../gpx/read-gpx-map-projection'
import { getGpxImportColor, writeGpxImportColorMetadata } from '../gpx/gpx-style'

const MAX_SEARCH_OPERATION_ID_LENGTH = 200
const MAX_SEARCH_OPERATION_LINK_COUNT = 200
const MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH = 120
const MAX_SEARCH_OPERATION_NOTES_LENGTH = 2_000
const MAX_MARKER_TREATMENT_LOG_BYTES = 512 * 1_024
const MAX_SEARCH_OPERATION_TIMESTAMP_LENGTH = 64
const MAX_SEARCH_AREA_GEOMETRY_LENGTH = 512 * 1_024
const MAX_SEARCH_ADVISORY_COVERAGE_LENGTH = 512 * 1_024
const MAX_MUTABLE_EVIDENCE_GEOMETRY_LENGTH = 512 * 1_024
const MAX_MUTABLE_EVIDENCE_COORDINATES = 50_000
const MAX_MUTABLE_EVIDENCE_NESTING_DEPTH = 16
const MAX_MUTABLE_EVIDENCE_PATH_LENGTH = 4_096
const MAX_REPLAY_TRACK_LIMIT = 1_000
const MAX_REPLAY_OBJECT_LIMIT = 100
const MAX_REPLAY_FILTER_IDS = 200
const MAX_REPLAY_FILTER_PAGE_LIMIT = 100
const MAX_REPLAY_CURSOR_OFFSET = 10_000_000
const MAX_REPLAY_SELECTED_TIME_LENGTH = 64
const REPLAY_TIMEZONE = 'Europe/Dublin'
const MAX_GPX_PROJECTION_PAGE_LIMIT = 25
const BROWSER_ARCHIVE_ISSUANCE_LIFETIME_MS = 10 * 60_000
const BROWSER_ARCHIVE_OPERATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const BROWSER_ARCHIVE_RECOVERY_CODE =
  /^(?:[0-9A-HJKMNP-TV-Z]{5}-){7}[0-9A-HJKMNP-TV-Z]{5}$/u
const BROWSER_ARCHIVE_RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * Browser validation store for hosted/team-testing mode only.
 *
 * This sessionStorage-backed harness is not operational mission persistence,
 * not a backup system, and not a browser replacement for the Tauri/SQLite
 * mission store. It exists to exercise UI flows and hosted feedback sessions
 * without leaking Tauri APIs into the browser test lane.
 */
type BrowserDrawing = Drawing & {
  readonly retired_at?: string | null
  readonly version_sequence?: number
}

type BrowserDrawingVersion = {
  readonly mission_id: string
  readonly object_type: 'drawing' | 'search_area'
  readonly object_id: string
  readonly version_sequence: number
  readonly operation: 'created' | 'updated' | 'retired'
  readonly recorded_at: string
  readonly state: BrowserDrawing | SearchArea
}

/** A harness event with its save time, which a typed mission start does not share. */
type HarnessMissionEvent = MissionEvent & { readonly recorded_at?: string }

type BrowserHarnessState = {
  readonly trackingHistoryReceipts?: readonly BrowserHistoryReceipt[]
  readonly missions: readonly Mission[]
  readonly devices: readonly Device[]
  readonly positions: readonly Position[]
  readonly outings: readonly Outing[]
  readonly missionTeams: readonly BrowserMissionTeam[]
  readonly missionParticipants: readonly MissionParticipant[]
  readonly groupMembershipEvents: readonly GroupMembershipEvent[]
  readonly participantBackfillCheckpoints: readonly ParticipantBackfillCheckpoint[]
  readonly markers: readonly Marker[]
  readonly drawings: readonly BrowserDrawing[]
  readonly drawingVersions?: readonly BrowserDrawingVersion[]
  readonly helicopters: readonly Helicopter[]
  readonly gpxImports: readonly GpxTrackImport[]
  readonly gpxEvidencePoints: readonly BrowserGpxEvidencePoint[]
  readonly searchAreas: readonly SearchArea[]
  readonly searchAssignments: readonly SearchAssignment[]
  readonly searchPasses: readonly SearchPass[]
  readonly missionEvents: readonly HarnessMissionEvent[]
  readonly missionArchives: readonly MissionArchiveInfo[]
  readonly archiveCredentialDigests: Readonly<Record<string, BrowserArchiveCredentialDigests>>
  readonly openedPaths: readonly string[]
  readonly currentMissionId: string | null
  readonly recoverableMissionId: string | null
  readonly evidenceLossByMission: BrowserEvidenceLossByMission
  readonly archiveSnapshots: readonly BrowserArchiveMissionSnapshot[]
}

type BrowserGpxEvidencePoint = {
  readonly importId: string
  readonly revisionSequence: number
  /** Stored once on a revision's first retained point, including when copied to another outing. */
  readonly positionGap?: boolean
  /** Outing assignment captured with this evidence revision, not read from current import state. */
  readonly outingId?: string | null
  readonly segmentIndex: number
  readonly pointIndex: number
  readonly trackName?: string | null
  readonly lat: number
  readonly lon: number
  readonly elevation: number | null
  readonly timestamp: string | null
  readonly recordedAt: string
}

type BrowserMissionTeam = {
  readonly id: string
  readonly mission_id: string
  readonly traccar_group_id: string
  readonly name: string
  readonly frozen_at: string
}

/** Immutable browser-validation projection captured at one sealed archive revision. */
export type BrowserArchiveMissionSnapshot = {
  readonly archiveId: string
  readonly missionId: string
  readonly mission: Mission
  readonly devices: readonly Device[]
  readonly positions: readonly Position[]
  readonly outings: readonly Outing[]
  readonly missionTeams: readonly BrowserMissionTeam[]
  readonly missionParticipants: readonly MissionParticipant[]
  readonly groupMembershipEvents: readonly GroupMembershipEvent[]
  readonly participantBackfillCheckpoints: readonly ParticipantBackfillCheckpoint[]
  readonly markers: readonly Marker[]
  readonly drawings: readonly Drawing[]
  readonly helicopters: readonly Helicopter[]
  readonly gpxImports: readonly GpxTrackImport[]
  readonly gpxEvidencePoints: readonly BrowserGpxEvidencePoint[]
  readonly searchAreas: readonly SearchArea[]
  readonly searchAssignments: readonly SearchAssignment[]
  readonly searchPasses: readonly SearchPass[]
  readonly missionEvents: readonly HarnessMissionEvent[]
}

type BrowserArchiveRecoveryIssuance = {
  readonly missionId: string
  readonly recoveryCodeDigest: string
  readonly expiresAtMs: number
}

type BrowserArchiveCredentialDigests = {
  readonly passphraseDigest: string
  readonly recoveryCodeDigest: string
}

type BrowserCorrectionMission = Mission & {
  readonly correction_authorized?: boolean
}

const BROWSER_HARNESS_STORAGE_KEY = 'sartracker:browser-harness'
const MAX_PERSISTED_TRACKING_POSITIONS = 2_000
const EMERGENCY_PERSISTED_TRACKING_POSITIONS = 500

export type BrowserHarnessStore = BreadcrumbRemovalStoreBoundary & {
  readonly resolveLegacyParticipantRoster: (input: LegacyRosterAttestationInput) => Promise<MissionParticipant>
  readonly createMission: (input: CreateMissionInput) => Promise<Mission>
  readonly createOuting: (input: CreateOutingInput) => Promise<Outing>
  readonly endOuting: (input: EndOutingInput) => Promise<Outing>
  readonly renameOuting: (input: RenameOutingInput) => Promise<Outing>
  readonly editOutingBoundaries: (input: EditOutingBoundariesInput) => Promise<Outing>
  readonly listOutings: (missionId: string) => Promise<readonly Outing[]>
  readonly readOutingFixSummary: (
    input: { readonly missionId: string },
  ) => Promise<OutingFixSummary>
  readonly cancelOutingFixSummary: (requestId: string) => Promise<boolean>
  readonly selectMissionParticipants: (
    input: SelectMissionParticipantsInput,
  ) => Promise<readonly MissionParticipant[]>
  readonly addMissionParticipant: (
    input: AddMissionParticipantInput,
  ) => Promise<MissionParticipant>
  readonly removeMissionParticipant: (input: {
    readonly mission_id: string
    readonly participant_id: string
    readonly removed_by: string
    readonly reason?: string
  }) => Promise<MissionParticipant>
  readonly listMissionParticipants: (
    missionId: string,
  ) => Promise<readonly MissionParticipant[]>
  readonly recordGroupMembershipEvents: (input: {
    readonly mission_id: string
    readonly events: readonly Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>[]
  }) => Promise<readonly GroupMembershipEvent[]>
  readonly listGroupMembershipEvents: (
    missionId: string,
    teamId?: string,
  ) => Promise<readonly GroupMembershipEvent[]>
  readonly upsertParticipantBackfillCheckpoint: (
    input: Omit<ParticipantBackfillCheckpoint, 'completed' | 'updated_at'> & {
      readonly completed: boolean
      readonly left_out?: ParticipantHistoryLeftOutRows
    },
  ) => Promise<ParticipantBackfillCheckpoint>
  readonly listParticipantBackfillCheckpoints: (
    missionId: string,
  ) => Promise<readonly ParticipantBackfillCheckpoint[]>
  readonly listParticipantHistoryExclusions: (
    missionId: string,
  ) => Promise<readonly ParticipantHistoryExclusion[]>
  readonly listMissions: () => Promise<readonly Mission[]>
  readonly getActiveMission: () => Promise<Mission | null>
  readonly getRecoverableMission: () => Promise<Mission | null>
  readonly info: () => Promise<MissionStoreInfo>
  readonly listMissionEvents: (missionId: string) => Promise<readonly MissionEvent[]>
  readonly listAuditEvents: (
    missionId: string,
    options?: ListAuditEventsOptions,
  ) => Promise<readonly MissionEvent[]>
  readonly readMissionReview: (
    query: MissionReviewReadQuery,
  ) => Promise<MissionReviewReadResult>
  readonly cancelMissionReviewRead: (requestId: string) => Promise<boolean>
  readonly openExternalPath: (path: string) => Promise<void>
  readonly pauseMission: (missionId: string) => Promise<Mission>
  readonly resumeMission: (missionId: string, day?: StartSearchDay) => Promise<Mission>
  readonly holdMissionForRecovery: (missionId: string) => Promise<Mission>
  readonly resumeRecoveredMission: (missionId: string) => Promise<Mission>
  readonly finishMission: (missionId: string, signOff?: LostHistorySignOff) => Promise<Mission>
  readonly issueMissionArchiveRecoveryCode: (
    missionId: string,
  ) => Promise<MissionArchiveRecoveryIssuance>
  readonly listMissionArchives: (missionId: string) => Promise<readonly MissionArchiveInfo[]>
  /** Returns the immutable synthetic rows captured for one sealed archive revision. */
  readonly readMissionArchiveSnapshot?: (
    archiveId: string,
  ) => Promise<BrowserArchiveMissionSnapshot>
  /** Browser-only fixture hook for the sealed-but-unverified operator retry path. */
  readonly prepareArchiveVerificationRetryFixture: (
    archiveId: string,
  ) => Promise<MissionArchiveInfo>
  readonly validateMissionArchiveReviewCredential: (input: {
    readonly archiveId: string
    readonly slotType: 'passphrase' | 'recovery'
    readonly secret: string
  }) => Promise<MissionArchiveInfo>
  readonly verifyMissionArchive: (
    input: MissionArchiveVerificationInput,
  ) => Promise<MissionArchiveInfo>
  readonly getMissionCleanupEligibility: (input: {
    readonly missionId: string
    readonly archiveId: string
  }) => Promise<MissionCleanupEligibility>
  readonly startMissionCleanup: (
    input: StartMissionCleanupInput,
  ) => Promise<MissionCleanupResult>
  readonly resumeMissionCleanup: (
    input: ResumeMissionCleanupInput,
  ) => Promise<MissionCleanupResult>
  readonly cancelMissionArchiveOperation: (operationId: string) => Promise<boolean>
  readonly finalizeMission: (
    missionId: string,
    custody: MissionArchiveCustodyInput,
  ) => Promise<FinalizeMissionResult>
  readonly recordIngestEvidenceLoss: (input: {
    readonly mission_id: string
    readonly reason: IngestEvidenceLossReason
  }) => Promise<IngestEvidenceHealth>
  readonly getIngestEvidenceHealth: (missionId?: string) => Promise<IngestEvidenceHealth>
  readonly acknowledgeIngestEvidenceLoss: (
    input: AcknowledgeIngestEvidenceLossInput,
  ) => Promise<IngestEvidenceHealth>
  readonly unlockFinalizedMission: (input: UnlockFinalizedMissionInput) => Promise<Mission>
  readonly restoreMissionForCorrection: (
    input: RestoreMissionForCorrectionInput,
  ) => Promise<RestoreMissionForCorrectionResult>
  readonly listDevices: (missionId: string) => Promise<readonly Device[]>
  readonly upsertDevice: (input: UpsertDeviceInput) => Promise<Device>
  readonly addPosition: (input: AddPositionInput) => Promise<Position>
  readonly persistTrackingHistoryBatch: (input: PersistTrackingHistoryBatchInput) => Promise<readonly Position[]>
  readonly addPositionsBulk: (input: {
    readonly mission_id: string
    readonly positions: readonly Omit<AddPositionInput, 'mission_id'>[]
  }) => Promise<readonly Position[]>
  readonly listPositions: (
    missionId: string,
    deviceId?: string,
  ) => Promise<readonly Position[]>
  readonly listExactBreadcrumbDotPage: (input: {
    readonly missionId: string
    readonly activeDeviceIds: readonly string[]
    readonly limit: number
    readonly cursor?: string | null
    readonly direction: 'earlier' | 'later' | 'latest'
  }) => Promise<{
    readonly positions: readonly Position[]
    readonly totalPositionCount: number
    readonly pagePositionCount: number
    readonly fromTimestamp: string | null
    readonly toTimestamp: string | null
    readonly hasEarlier: false
    readonly hasLater: false
    readonly earlierCursor: null
    readonly laterCursor: null
  }>
  readonly countPositions: (missionId: string, deviceId?: string) => Promise<number>
  readonly readCoverageManifest: (missionId: string) => Promise<CoverageManifest>
  readonly readCoverageClaim: (input: {
    readonly missionId: string
    readonly selectedKeys: readonly CoverageManifest['chunks'][number]['key'][]
  }) => Promise<CoverageClaim>
  readonly syncCoverageTileCatalog: (input: {
    readonly missionId: string
    readonly chunks: readonly {
      readonly key: CoverageManifest['chunks'][number]['key']
      readonly contentRev: number
    }[]
  }) => Promise<CoverageTileCatalog>
  readonly activateCoverageTileCatalog: (input: {
    readonly activationId: string
  }) => Promise<boolean>
  readonly finalizeCoverageTileCatalog: (input: {
    readonly activationId: string
  }) => Promise<boolean>
  readonly discardCoverageTileCatalog: (input: {
    readonly activationId: string
  }) => Promise<boolean>
  readonly cancelCoverageQuery: (requestId: string) => Promise<boolean>
  readonly listMarkers: (missionId: string) => Promise<readonly Marker[]>
  readonly upsertMarker: (input: UpsertMarkerInput) => Promise<Marker>
  readonly deleteMarker: (markerId: string) => Promise<boolean>
  readonly listDrawings: (missionId: string) => Promise<readonly Drawing[]>
  readonly upsertDrawing: (input: UpsertDrawingInput) => Promise<Drawing>
  readonly createDrawingShown: (input: UpsertDrawingInput) => Promise<NewDrawingShown>
  readonly deleteDrawing: (drawingId: string) => Promise<boolean>
  readonly listHelicopters: (missionId: string) => Promise<readonly Helicopter[]>
  readonly upsertHelicopter: (input: UpsertHelicopterInput) => Promise<Helicopter>
  readonly deleteHelicopter: (helicopterId: string, expected: Helicopter) => Promise<boolean>
  readonly listGpxImports: (missionId: string) => Promise<readonly GpxTrackImport[]>
  readonly listGpxImportPage: (input: {
    readonly missionId: string
    readonly cursor?: string
    readonly limit?: number
  }) => Promise<{
    readonly entries: readonly GpxTrackImport[]
    readonly nextCursor: string | null
  }>
  readonly listGpxMapProjectionPage: (input: {
    readonly selection?: string
    readonly missionId: string
    readonly cursor?: string
  }) => Promise<GpxMapProjectionPage>
  readonly upsertGpxImport: (input: UpsertGpxTrackImportInput) => Promise<GpxTrackImport>
  readonly updateGpxImportPresentation: NonNullable<MissionStore['updateGpxImportPresentation']>
  readonly listRetiredGpxPage: RetiredGpxStore['listRetiredGpxPage']
  readonly restoreGpxImport: RetiredGpxStore['restoreGpxImport']
  readonly deleteGpxImport: MissionStore['deleteGpxImport']
  readonly assignGpxImportToOuting: NonNullable<MissionStore['assignGpxImportToOuting']>
  readonly readMissionReplay: (input: MissionReplayReadInput, requestId?: string) => Promise<MissionReplayReadResult>
  readonly readMissionReplayTrackChunk: (input: MissionReplayReadInput, requestId?: string) => Promise<MissionReplayTrackChunkResult>
  readonly readMissionReplayObjectChunk: (input: MissionReplayReadInput, requestId?: string) => Promise<MissionReplayObjectChunkResult>
  readonly readMissionReplayFilterPage: (input: MissionReplayReadInput & {
    readonly filterKind: 'outing'
    readonly filterSearch?: string
    readonly filterCursor?: string
    readonly filterLimit?: number
  }, requestId?: string) => Promise<MissionReplayFilterPage>
  readonly cancelMissionReplay: (requestId: string) => Promise<boolean>
  readonly listSearchAreas: (missionId: string) => Promise<readonly SearchArea[]>
  readonly listSearchAssignments: (missionId: string) => Promise<readonly SearchAssignment[]>
  readonly listSearchPasses: (missionId: string) => Promise<readonly SearchPass[]>
  readonly listSearchOperationPage: (input: {
    readonly missionId: string
    readonly kind: SearchOperationPageKind
    readonly search?: string
    readonly cursor?: string
    readonly limit?: number
  }) => Promise<SearchOperationPage>
  readonly upsertSearchAssignment: (input: Readonly<Record<string, unknown>>) => Promise<SearchAssignment>
  readonly upsertSearchPass: (input: Readonly<Record<string, unknown>>) => Promise<SearchPass>
}

/** Match the operator's selection before changing the current browser record. */
function assertGpxSelection(track: GpxTrackImport, path: string, revision: number): void {
  if (track.source_path !== path || !Number.isSafeInteger(revision) || revision < 1 || track.revision_sequence !== revision) {
    throw new Error('Nothing was changed. The GPX track changed. Check the latest track on the map and in the list, then choose again.')
  }
}

let browserHarnessStore: BrowserHarnessStore | null = null

export function getBrowserHarnessStore(): BrowserHarnessStore {
  if (browserHarnessStore !== null) {
    return browserHarnessStore
  }

  let state = readHarnessState()
  const archiveRecoveryIssuances = new Map<string, BrowserArchiveRecoveryIssuance>()

  const save = () => {
    state = pruneTrackingPersistence(state, MAX_PERSISTED_TRACKING_POSITIONS)

    try {
      window.sessionStorage.setItem(BROWSER_HARNESS_STORAGE_KEY, JSON.stringify(state))
      return
    } catch (error) {
      if (!isStorageQuotaError(error)) {
        throw error
      }
    }

    state = pruneTrackingPersistence(state, EMERGENCY_PERSISTED_TRACKING_POSITIONS)
    try {
      window.sessionStorage.setItem(BROWSER_HARNESS_STORAGE_KEY, JSON.stringify(state))
    } catch (error) {
      if (!isStorageQuotaError(error)) {
        throw error
      }
      console.warn(
        'Browser harness tracking persistence exceeded session storage quota; live map state remains in memory.',
        error,
      )
    }
  }

  /** Uses the approval two admins gave for exactly this request and records it, or asks for one. */
  function recordApproval(name: string, mission: Mission, reason: string | null, input: unknown): void {
    const approved = requireBrowserApproval(name, mission, reason, input)
    state = { ...state, missionEvents: appendEvent(state.missionEvents, mission.id, 'closed_edit_approved', new Date().toISOString(), { change: name, ...approved }) }
  }

  function assertNotLocked(missionId: string): Mission {
    const mission = requireMission(missionId, state.missions)
    if (mission.status === 'finalized') throw new Error(`Cannot write data to finished mission ${missionId}; two admins must reopen it first.`)
    return mission
  }

  const store: BrowserHarnessStore = {
    ...createBrowserBreadcrumbRemovals({
      read: () => state,
      assertPreviewable: assertNotLocked,
      authorize: (missionId, method, reason, input) => {
        const mission = assertNotLocked(missionId)
        if (mission.status === 'finished') recordApproval(method, mission, reason, input)
      },
      append: (missionId, eventType, details) => {
        const before = state
        state = { ...state, missionEvents: appendEvent(state.missionEvents, missionId, eventType, new Date().toISOString(), details) }
        try { save() } catch (error) { state = before; throw error }
      },
    }),
    info: async () => ({
      schema_version: 9,
      database_path: '/tmp/browser-harness/mission-store.sqlite',
      backup_path: '/tmp/browser-harness/mission-store.backup.sqlite',
    }),
    createMission: async (input) => {
      const missionId = createId('mission')
      const startTime = input.start_time ?? new Date().toISOString()
      const mission = {
        id: missionId,
        name: input.name,
        status: 'active',
        start_time: startTime,
        pause_time: null,
        finish_time: null,
        paused_seconds: 0,
        notes: input.notes ?? null,
        schema_version: 9,
        storage_state: 'live',
      } satisfies Mission

      const created = {
        ...state,
        missions: [...state.missions, mission],
        missionEvents: appendEvent(state.missionEvents, missionId, 'mission_created', startTime, {
          name: input.name,
          notes: input.notes ?? null,
          start_time: startTime,
        }, undefined, input.start_time === undefined ? startTime : new Date().toISOString()),
        currentMissionId: mission.id,
        recoverableMissionId: null,
      }
      const before = state
      state = input.first_day === undefined ? created : startHarnessDay(created, mission, input.first_day, startTime)
      try { save() } catch (error) { state = before; throw error }

      return mission
    },
    createOuting: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status !== 'active' && mission.status !== 'paused') {
        throw new Error('Cannot start an outing for a finished or finalized mission.')
      }
      const timestamp = new Date().toISOString()
      const outing: Outing = {
        id: createId('outing'),
        mission_id: mission.id,
        label: normalizeHarnessOutingLabel(input.label),
        started_at: normalizeHarnessOutingBoundary(input.started_at ?? timestamp),
        ended_at: null,
        created_at: timestamp,
        updated_at: timestamp,
      }
      assertHarnessOutingWindow(mission, outing, state.outings)
      state = {
        ...state,
        outings: [...state.outings, outing],
        missionEvents: appendEvent(state.missionEvents, mission.id, 'outing_started', timestamp, {
          outing_id: outing.id,
          label: outing.label,
          started_at: outing.started_at,
        }),
      }
      save()
      return outing
    },
    endOuting: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status === 'finalized') throw new Error('Finalized missions are read-only.')
      const existing = requireHarnessOuting(input.mission_id, input.outing_id, state.outings)
      if (existing.ended_at !== null) throw new Error(`Outing "${existing.label}" has already ended.`)
      const timestamp = new Date().toISOString()
      const endedAt = normalizeHarnessOutingBoundary(input.ended_at ?? timestamp)
      const outing = { ...existing, ended_at: endedAt, updated_at: timestamp }
      assertHarnessOutingWindow(mission, outing, state.outings)
      assertHarnessRecordedSearchPassesFitOuting(
        outing,
        state.searchAssignments,
        state.searchPasses,
      )
      state = {
        ...state,
        outings: state.outings.map((candidate) => candidate.id === outing.id ? outing : candidate),
        missionEvents: appendEvent(state.missionEvents, mission.id, 'outing_ended', timestamp, {
          outing_id: outing.id,
          ended_at: outing.ended_at,
        }),
      }
      save()
      return outing
    },
    renameOuting: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status === 'finalized') throw new Error('Finalized missions are read-only.')
      const existing = requireHarnessOuting(input.mission_id, input.outing_id, state.outings)
      const timestamp = new Date().toISOString()
      const outing = { ...existing, label: normalizeHarnessOutingLabel(input.label), updated_at: timestamp }
      state = {
        ...state,
        outings: state.outings.map((candidate) => candidate.id === outing.id ? outing : candidate),
        missionEvents: appendEvent(state.missionEvents, mission.id, 'outing_renamed', timestamp, {
          outing_id: outing.id,
          before: { label: existing.label },
          after: { label: outing.label },
        }),
      }
      save()
      return outing
    },
    editOutingBoundaries: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status === 'finalized') throw new Error('Finalized missions are read-only.')
      const existing = requireHarnessOuting(input.mission_id, input.outing_id, state.outings)
      const timestamp = new Date().toISOString()
      const outing = {
        ...existing,
        label: input.label === undefined ? existing.label : normalizeHarnessOutingLabel(input.label),
        started_at: input.started_at === undefined
          ? existing.started_at
          : normalizeHarnessOutingBoundary(input.started_at),
        ended_at: input.ended_at === undefined
          ? existing.ended_at
          : input.ended_at === null
            ? null
            : normalizeHarnessOutingBoundary(input.ended_at),
        updated_at: timestamp,
      }
      if (Date.parse(outing.started_at) > Date.parse(timestamp)) throw new Error('Outing start cannot be in the future.')
      if (outing.ended_at !== null && Date.parse(outing.ended_at) > Date.parse(timestamp)) {
        throw new Error('Outing end cannot be in the future.')
      }
      assertHarnessOutingWindow(mission, outing, state.outings)
      assertHarnessRecordedSearchPassesFitOuting(
        outing,
        state.searchAssignments,
        state.searchPasses,
      )
      let events = state.missionEvents
      if (outing.started_at !== existing.started_at || outing.ended_at !== existing.ended_at) {
        events = appendEvent(events, mission.id, 'outing_boundaries_edited', timestamp, {
          outing_id: outing.id,
          before: { started_at: existing.started_at, ended_at: existing.ended_at },
          after: { started_at: outing.started_at, ended_at: outing.ended_at },
        })
      }
      if (outing.label !== existing.label) {
        events = appendEvent(events, mission.id, 'outing_renamed', timestamp, {
          outing_id: outing.id,
          before: { label: existing.label },
          after: { label: outing.label },
        })
      }
      if (events === state.missionEvents) return existing
      state = {
        ...state,
        outings: state.outings.map((candidate) => candidate.id === outing.id ? outing : candidate),
        missionEvents: events,
      }
      save()
      return outing
    },
    listOutings: async (missionId) => {
      requireMission(missionId, state.missions)
      return state.outings
        .filter((outing) => outing.mission_id === missionId)
        .toSorted((left, right) => left.started_at.localeCompare(right.started_at))
    },
    readOutingFixSummary: async ({ missionId }) => {
      requireMission(missionId, state.missions)
      const missionOutings = state.outings
        .filter((outing) => outing.mission_id === missionId)
        .toSorted((left, right) => left.started_at.localeCompare(right.started_at))
      const missionPositions = state.positions.filter(
        (position) => position.mission_id === missionId,
      )
      const outings = missionOutings.map((outing) => ({
        outing_id: outing.id,
        accepted_fix_count: missionPositions.filter((position) =>
          Date.parse(outing.started_at) <= Date.parse(position.timestamp) &&
          (outing.ended_at === null || Date.parse(position.timestamp) < Date.parse(outing.ended_at)),
        ).length,
      }))
      const assignedCount = outings.reduce(
        (total, outing) => total + outing.accepted_fix_count,
        0,
      )
      return {
        outings,
        unassigned_accepted_fix_count: missionPositions.length - assignedCount,
        total_accepted_fix_count: missionPositions.length,
      }
    },
    cancelOutingFixSummary: async () => false,
    selectMissionParticipants: async (input) => {
      const mission = requireMutableParticipantMission(input.mission_id, state.missions)
      assertHarnessInitialParticipantSelection(input, state.missionParticipants)
      const timestamp = new Date().toISOString()
      const normalizedGroupMemberIds = input.groups.map((group) =>
        normalizeHarnessGroupMemberDeviceIds(group.member_device_ids))
      const teams = input.groups.map((group) => ({
        id: createId('team'),
        mission_id: mission.id,
        traccar_group_id: group.traccar_group_id,
        name: group.name,
        frozen_at: timestamp,
      } satisfies BrowserMissionTeam))
      const groupParticipants = teams.map((team, groupIndex) =>
        createHarnessParticipant({
          missionId: mission.id,
          kind: 'group',
          missionTeamId: team.id,
          traccarGroupId: team.traccar_group_id,
          teamName: team.name,
          startingMemberDeviceIdsJson: serializeHarnessStartingMemberDeviceIds(
            normalizedGroupMemberIds[groupIndex] ?? [],
          ),
          effectiveFrom: mission.start_time,
          addedAt: timestamp,
          addedBy: input.selected_by,
        }))
      const deviceParticipants = input.devices.map((device) =>
        createHarnessParticipant({
          missionId: mission.id,
          kind: 'device',
          deviceId: device.traccar_device_id,
          effectiveFrom: mission.start_time,
          addedAt: timestamp,
          addedBy: input.selected_by,
        }))
      let membershipSequence = nextHarnessMembershipSequence(state.groupMembershipEvents)
      const membershipEvents = teams.flatMap((team, groupIndex) =>
        (normalizedGroupMemberIds[groupIndex] ?? []).map((deviceId) => ({
          id: createId('membership'),
          sequence: membershipSequence++,
          mission_id: mission.id,
          mission_team_id: team.id,
          traccar_device_id: deviceId,
          change: 'member' as const,
          observed_at: timestamp,
        })))
      const groupBackfillCheckpoints = normalizedGroupMemberIds.flatMap((deviceIds) =>
        deviceIds.map((deviceId) => createHarnessBackfillCheckpoint({
          missionId: mission.id,
          deviceId,
          windowFrom: mission.start_time,
          windowTo: timestamp,
        })))
      const deviceBackfillCheckpoints = input.devices.map((device) =>
        createHarnessBackfillCheckpoint({
          missionId: mission.id,
          deviceId: device.traccar_device_id,
          windowFrom: mission.start_time,
          windowTo: timestamp,
        }))
      const participants = [...groupParticipants, ...deviceParticipants]
      state = {
        ...state,
        missionTeams: [...state.missionTeams, ...teams],
        missionParticipants: [...state.missionParticipants, ...participants],
        groupMembershipEvents: [...state.groupMembershipEvents, ...membershipEvents],
        participantBackfillCheckpoints: [
          ...state.participantBackfillCheckpoints,
          ...groupBackfillCheckpoints,
          ...deviceBackfillCheckpoints,
        ],
        missionEvents: appendEvent(
          state.missionEvents,
          mission.id,
          'participants_selected',
          timestamp,
          {
            selected_by: input.selected_by,
            group_count: teams.length,
            device_count: deviceParticipants.length,
            effective_from: mission.start_time,
          },
        ),
      }
      save()
      return participants
    },
    addMissionParticipant: async (input) => {
      const mission = requireMutableParticipantMission(input.mission_id, state.missions)
      const addedAt = new Date().toISOString()
      const effectiveFrom = normalizeParticipantEffectiveFrom(
        input.effective_from ?? addedAt,
        mission,
        addedAt,
      )
      let team: BrowserMissionTeam | null = null
      let startingMemberDeviceIds: readonly string[] = []
      let observedMembershipEvents: readonly GroupMembershipEvent[] = []
      if (input.kind === 'group') {
        if (typeof input.ref === 'string') throw new Error('Participant group details are required.')
        const groupRef = input.ref
        if (!Array.isArray(groupRef.member_device_ids)) {
          throw new Error('Current group member device ids are required.')
        }
        startingMemberDeviceIds = normalizeHarnessGroupMemberDeviceIds(groupRef.member_device_ids)
        team = state.missionTeams.find((candidate) =>
          candidate.mission_id === mission.id &&
          candidate.traccar_group_id === groupRef.traccar_group_id) ?? {
          id: createId('team'),
          mission_id: mission.id,
          traccar_group_id: groupRef.traccar_group_id,
          name: groupRef.name,
          frozen_at: addedAt,
        }
        observedMembershipEvents = createHarnessMembershipObservation({
          missionId: mission.id,
          teamId: team.id,
          observedDeviceIds: startingMemberDeviceIds,
          observedAt: addedAt,
          previousEvents: state.groupMembershipEvents,
        })
      }
      const deviceId = input.kind === 'device'
        ? requireHarnessText(input.ref, 'Traccar device id')
        : null
      const duplicate = state.missionParticipants.some((participant) =>
        participant.mission_id === mission.id &&
        participant.removed_at === null &&
        (input.kind === 'device'
          ? participant.kind === 'device' && participant.traccar_device_id === deviceId
          : participant.kind === 'group' && participant.mission_team_id === team?.id))
      if (duplicate) throw new Error('Participant is already active for this mission.')
      if (
        deviceId !== null &&
        isHarnessDeviceCoveredByActiveGroup(
          mission.id,
          deviceId,
          state.missionParticipants,
          state.groupMembershipEvents,
        )
      ) {
        throw new Error('Participant device is already active through a selected group.')
      }
      if (
        team !== null &&
        harnessGroupCoversActiveDevice(
          mission.id,
          team.id,
          state.missionParticipants,
          [...state.groupMembershipEvents, ...observedMembershipEvents],
        )
      ) {
        throw new Error('Participant group already covers an active individual device.')
      }
      const participant = createHarnessParticipant({
        missionId: mission.id,
        kind: input.kind,
        deviceId,
        missionTeamId: team?.id ?? null,
        traccarGroupId: team?.traccar_group_id ?? null,
        teamName: team?.name ?? null,
        startingMemberDeviceIdsJson: input.kind === 'group'
          ? serializeHarnessStartingMemberDeviceIds(startingMemberDeviceIds)
          : null,
        effectiveFrom,
        addedAt,
        addedBy: input.confirmed_by,
      })
      const prospectiveBackfill = readHarnessParticipantBackfillEvaluations(mission.id, {
        ...state,
        // This selection is still being made. Every retained change precedes
        // it, even if a previous selection has the same wall-clock time.
        missionEvents: [],
        missionParticipants: [participant],
        groupMembershipEvents: [...state.groupMembershipEvents, ...observedMembershipEvents],
      }).get(participant.id)
      if (prospectiveBackfill === undefined || prospectiveBackfill.scope === 'unknown') {
        throw new Error(prospectiveBackfill?.error ?? 'Participant history scope is unavailable.')
      }
      const checkpoints = deviceId === null
        ? prospectiveBackfill.memberDeviceIds.map((deviceId) =>
            createHarnessBackfillCoverageCheckpoints(
              state.participantBackfillCheckpoints,
              {
                missionId: mission.id,
                deviceId,
                windowFrom: effectiveFrom,
                windowTo: addedAt,
              },
            )).flat()
        : createHarnessBackfillCoverageCheckpoints(
            state.participantBackfillCheckpoints,
            {
              missionId: mission.id,
              deviceId,
              windowFrom: effectiveFrom,
              windowTo: addedAt,
            },
          )
      state = {
        ...state,
        missionTeams: team === null || state.missionTeams.some((candidate) => candidate.id === team?.id)
          ? state.missionTeams
          : [...state.missionTeams, team],
        missionParticipants: [...state.missionParticipants, participant],
        groupMembershipEvents: [
          ...state.groupMembershipEvents,
          ...observedMembershipEvents,
        ],
        participantBackfillCheckpoints: [
          ...state.participantBackfillCheckpoints,
          ...checkpoints,
        ],
        missionEvents: appendEvent(
          state.missionEvents,
          mission.id,
          'participant_added',
          addedAt,
          {
            participant_id: participant.id,
            membership_event_ids: observedMembershipEvents.map((event) => event.id),
            effective_from: effectiveFrom,
            confirmed_by: input.confirmed_by,
          },
        ),
      }
      save()
      return participant
    },
    resolveLegacyParticipantRoster: async (input) => {
      const details = normalizeLegacyRosterAttestation(input)
      const mission = requireMission(details.mission_id, state.missions)
      if (mission.status === 'finished' || mission.status === 'finalized') {
        throw new Error('Finished and finalized missions are read-only for participant changes.')
      }
      const participant = state.missionParticipants.find((row) => row.mission_id === mission.id && row.id === details.participant_id)
      const evaluation = readHarnessParticipantBackfillEvaluations(mission.id, state).get(details.participant_id)
      if (!participant || participant.kind !== 'group' || participant.starting_member_device_ids_json != null
        || evaluation?.scope !== 'unknown' || evaluation.error) {
        throw new Error('Only an unresolved legacy group roster can be attested. Already resolved rosters require a separate audited correction.')
      }
      const timestamp = new Date().toISOString()
      const originalStart = Date.parse(participant.effective_from)
      const originalEnd = Date.parse(participant.added_at)
      if (!Number.isFinite(originalStart) || !Number.isFinite(originalEnd)
        || originalStart < Date.parse(mission.start_time) || originalStart > originalEnd || originalEnd > Date.parse(timestamp)) {
        throw new Error('Original participant interval is invalid. Retain this mission for repair.')
      }
      const next = { ...state, missionEvents: appendEvent(state.missionEvents, mission.id,
        'participant_roster_attested', timestamp, details, `participant-roster-attestation:${participant.id}`) }
      const resolved = readHarnessParticipantBackfillEvaluations(mission.id, next).get(participant.id)
      if (resolved?.scope !== 'attested') throw new Error('Roster attestation could not be verified.')
      for (const deviceId of resolved.memberDeviceIds) {
        next.participantBackfillCheckpoints = [...next.participantBackfillCheckpoints,
          ...createHarnessBackfillCoverageCheckpoints(next.participantBackfillCheckpoints, {
            missionId: mission.id, deviceId, windowFrom: participant.effective_from, windowTo: participant.added_at })]
      }
      state = next
      save()
      const projected = (await getBrowserHarnessStore().listMissionParticipants(mission.id))
        .find((row) => row.id === participant.id)
      if (!projected) throw new Error('Recovered participant projection is unavailable.')
      return projected
    },
    removeMissionParticipant: async (input) => {
      requireMutableParticipantMission(input.mission_id, state.missions)
      const existing = state.missionParticipants.find((participant) =>
        participant.mission_id === input.mission_id && participant.id === input.participant_id)
      if (existing === undefined) throw new Error(`Mission participant not found: ${input.participant_id}`)
      if (existing.removed_at !== null) throw new Error('Mission participant has already been removed.')
      const removedAt = new Date().toISOString()
      const participant = { ...existing, removed_at: removedAt, removed_by: input.removed_by }
      state = {
        ...state,
        missionParticipants: state.missionParticipants.map((candidate) =>
          candidate.id === participant.id ? participant : candidate),
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          'participant_removed',
          removedAt,
          { participant_id: participant.id, removed_by: input.removed_by, reason: input.reason ?? null },
        ),
      }
      save()
      return participant
    },
    listMissionParticipants: async (missionId) => {
      requireMission(missionId, state.missions)
      const evaluations = readHarnessParticipantBackfillEvaluations(missionId, state)
      return state.missionParticipants
        .filter((participant) => participant.mission_id === missionId)
        .map((participant) => {
          const checkpoints = participant.traccar_device_id === null
            ? []
            : state.participantBackfillCheckpoints.filter((candidate) =>
                candidate.mission_id === participant.mission_id &&
                candidate.traccar_device_id === participant.traccar_device_id &&
                candidate.window_from >= participant.effective_from &&
                candidate.window_to <= participant.added_at)
          const incompleteCheckpoint = checkpoints
            .filter((candidate) => candidate.completed === 0)
            .toSorted((left, right) => left.reconciled_until.localeCompare(right.reconciled_until))[0]
          const latestCheckpoint = checkpoints
            .toSorted((left, right) => right.window_to.localeCompare(left.window_to))[0]
          const evaluation = evaluations.get(participant.id)
          if (evaluation === undefined) throw new Error('Participant backfill evaluation is unavailable.')
          return {
            ...participant,
            ...(participant.kind === 'device'
              ? {
                  ...(latestCheckpoint === undefined
                    ? {}
                    : {
                        backfill_window_to: latestCheckpoint.window_to,
                        backfill_reconciled_until:
                          incompleteCheckpoint?.reconciled_until ?? latestCheckpoint.reconciled_until,
                      }),
                  backfill_completed: evaluation.complete ? 1 : 0,
                }
              : {
                  backfill_member_count: evaluation.scope === 'unknown'
                    ? null
                    : evaluation.memberDeviceIds.length,
                  backfill_member_device_ids: evaluation.scope === 'unknown' ? null : evaluation.memberDeviceIds,
                  backfill_completed_count: evaluation.scope === 'unknown'
                    ? null
                    : evaluation.completedMemberDeviceIds.length,
                  backfill_scope_inferred: evaluation.scope === 'inferred',
                  backfill_scope_attested: evaluation.scope === 'attested',
                  backfill_scope_unknown: evaluation.scope === 'unknown',
                  backfill_scope_error: evaluation.error ?? null,
                }),
          }
        })
    },
    recordGroupMembershipEvents: async (input) => {
      requireMutableParticipantMission(input.mission_id, state.missions)
      const inserted: GroupMembershipEvent[] = []
      for (const candidate of input.events) {
        const latest = state.groupMembershipEvents
          .filter((event) =>
            event.mission_id === input.mission_id &&
            event.mission_team_id === candidate.mission_team_id &&
            event.traccar_device_id === candidate.traccar_device_id)
          .toSorted((left, right) =>
            right.observed_at.localeCompare(left.observed_at) ||
            right.sequence - left.sequence)[0]
        if (latest?.change === candidate.change) continue
        inserted.push({
          id: createId('membership'),
          sequence: nextHarnessMembershipSequence([
            ...state.groupMembershipEvents,
            ...inserted,
          ]),
          mission_id: input.mission_id,
          ...candidate,
        })
      }
      if (inserted.length > 0) {
        const timestamp = new Date().toISOString()
        state = {
          ...state,
          groupMembershipEvents: [...state.groupMembershipEvents, ...inserted],
          missionEvents: appendEvent(
            state.missionEvents,
            input.mission_id,
            'group_membership_changed',
            timestamp,
            { event_count: inserted.length, event_ids: inserted.map((event) => event.id) },
          ),
        }
        save()
      }
      return inserted
    },
    listGroupMembershipEvents: async (missionId, teamId) => {
      requireMission(missionId, state.missions)
      return state.groupMembershipEvents.filter((event) =>
        event.mission_id === missionId &&
        (teamId === undefined || event.mission_team_id === teamId))
    },
    upsertParticipantBackfillCheckpoint: async (input) => {
      const mission = requireMutableParticipantMission(input.mission_id, state.missions)
      const windowFrom = normalizeTrackingIsoTimestamp(
        input.window_from,
        'Backfill window start',
      )
      const windowTo = normalizeTrackingIsoTimestamp(
        input.window_to,
        'Backfill window end',
      )
      const reconciledUntil = normalizeTrackingIsoTimestamp(
        input.reconciled_until,
        'Backfill reconciled-until',
      )
      validateHarnessBackfillWindow(mission, windowFrom, windowTo, reconciledUntil)
      const existing = state.participantBackfillCheckpoints.find((checkpoint) =>
        checkpoint.mission_id === input.mission_id &&
        checkpoint.traccar_device_id === input.traccar_device_id &&
        checkpoint.window_from === windowFrom)
      if (existing !== undefined && existing.window_to !== windowTo) {
        throw new Error('Participant backfill window edges are immutable.')
      }
      if ((reconciledUntil === windowTo) !== input.completed) {
        throw new Error(
          'Completed participant backfill must have its cursor at the fixed window end.',
        )
      }
      if (existing?.completed === 1 && !input.completed) {
        throw new Error('Participant backfill completion is irreversible.')
      }
      if (
        existing !== undefined &&
        reconciledUntil < existing.reconciled_until
      ) {
        throw new Error('Participant backfill cursor cannot decrease or rewind.')
      }
      const checkpoint: ParticipantBackfillCheckpoint = {
        mission_id: input.mission_id,
        traccar_device_id: input.traccar_device_id,
        window_from: windowFrom,
        window_to: windowTo,
        reconciled_until: reconciledUntil,
        completed: input.completed ? 1 : 0,
        updated_at: new Date().toISOString(),
      }
      state = {
        ...state,
        participantBackfillCheckpoints: [
          ...state.participantBackfillCheckpoints.filter((candidate) =>
            !(candidate.mission_id === checkpoint.mission_id &&
              candidate.traccar_device_id === checkpoint.traccar_device_id &&
              candidate.window_from === checkpoint.window_from)),
          checkpoint,
        ],
        ...(input.left_out === undefined ? {} : {
          missionEvents: appendEvent(
            state.missionEvents, input.mission_id, 'participant_history_rows_left_out', checkpoint.updated_at, {
              traccar_device_id: input.traccar_device_id,
              window_from: existing?.reconciled_until ?? windowFrom,
              window_to: reconciledUntil,
              ...input.left_out,
            }),
        }),
      }
      save()
      return checkpoint
    },
    listParticipantBackfillCheckpoints: async (missionId) => {
      requireMission(missionId, state.missions)
      return state.participantBackfillCheckpoints.filter((checkpoint) =>
        checkpoint.mission_id === missionId)
    },
    listParticipantHistoryExclusions: async (missionId) => {
      requireMission(missionId, state.missions)
      const byDevice = new Map<string, ParticipantHistoryExclusion>()
      for (const event of state.missionEvents) {
        if (event.mission_id !== missionId || event.event_type !== 'participant_history_rows_left_out') continue
        const period = JSON.parse(event.details_json ?? '{}') as ParticipantHistoryLeftOutRows &
          Pick<ParticipantHistoryExclusion, 'traccar_device_id' | 'window_from' | 'window_to'>
        const known = byDevice.get(period.traccar_device_id)
        byDevice.set(period.traccar_device_id, {
          traccar_device_id: period.traccar_device_id,
          device_name: state.devices.find((device) => device.mission_id === missionId
            && device.device_id === period.traccar_device_id)?.name ?? null,
          window_from: known !== undefined && known.window_from < period.window_from
            ? known.window_from : period.window_from,
          window_to: known !== undefined && known.window_to > period.window_to ? known.window_to : period.window_to,
          rejected_count: (known?.rejected_count ?? 0) + period.rejected_count,
          has_period_without_usable_fix:
            known?.has_period_without_usable_fix === 1 || period.usable_count === 0 ? 1 : 0,
        })
      }
      return [...byDevice.values()]
    },
    // Mirrors the Electron store: newest start time first.
    listMissions: async () => [...state.missions]
      .sort((left, right) => Date.parse(right.start_time) - Date.parse(left.start_time)),
    listMissionEvents: async (missionId) =>
      state.missionEvents
        .filter((event) => event.mission_id === missionId)
        .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)),
    listAuditEvents: async (missionId, options) => {
      const includeTelemetry = options?.includeTelemetry === true
      const limit = clampAuditLimit(options?.limit)
      return state.missionEvents
        .filter((event) => event.mission_id === missionId)
        .filter((event) => includeTelemetry || !isTelemetryEventType(event.event_type))
        .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
        .slice(0, limit)
    },
    readMissionReview: async (query) => ({
      auditEvents: state.missionEvents
        .filter((event) => event.mission_id === query.missionId)
        .filter(
          (event) => query.includeTelemetry || !isTelemetryEventType(event.event_type),
        )
        .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
        .slice(0, query.auditLimit),
      breadcrumbCount: state.positions.filter(
        (position) => position.mission_id === query.missionId,
      ).length,
      ...readBrowserLostHistory(query.missionId, state),
    }),
    cancelMissionReviewRead: async () => false,
    openExternalPath: async (path) => {
      if (path.trim() === '') {
        throw new Error('Path is required.')
      }

      state = {
        ...state,
        openedPaths: [...state.openedPaths, path],
      }
      save()
    },
    getActiveMission: async () => {
      const mission = findMission(state.currentMissionId, state.missions)
      return mission?.status === 'active' ? mission : null
    },
    getRecoverableMission: async () => {
      const currentMission = findMission(state.currentMissionId, state.missions)
      if (currentMission?.status === 'active') {
        const pausedMission = {
          ...currentMission,
          status: 'paused' as const,
          pause_time: new Date().toISOString(),
        }
        state = replaceMission(
          {
            ...state,
            missionEvents: appendEvent(
              state.missionEvents,
              pausedMission.id,
              'mission_paused',
              pausedMission.pause_time ?? new Date().toISOString(),
              { status: 'paused', reason: RECOVERY_HOLD_REASON },
            ),
          },
          pausedMission,
          null,
          pausedMission.id,
        )
        save()
        return pausedMission
      }

      if (currentMission?.status === 'paused') {
        state = replaceMission(state, currentMission, null, currentMission.id)
        save()
        return currentMission
      }

      return findMission(state.recoverableMissionId, state.missions)
    },
    pauseMission: async (missionId) => {
      const mission = requireMission(missionId, state.missions)
      const timestamp = new Date().toISOString()
      const eventId = createId('event')
      const pausedMission = {
        ...mission,
        status: 'paused' as const,
        pause_time: timestamp,
        trail_pauses: [...(mission.trail_pauses ?? []), timestamp],
      }
      state = replaceMission(state, pausedMission, missionId, null)
      state = {
        ...state,
        missionEvents: appendEvent(
          state.missionEvents,
          missionId,
          'mission_paused',
          pausedMission.pause_time ?? new Date().toISOString(),
          { status: 'paused' },
          eventId,
        ),
      }
      save()
      return { ...pausedMission, pause_event_id: eventId }
    },
    resumeMission: async (missionId, day) => {
      const mission = requireMission(missionId, state.missions)
      const timestamp = new Date().toISOString()
      if (mission.status !== 'paused') throw new Error('The mission is no longer paused.')
      const before = state
      if (day !== undefined) state = resumeHarnessDay(state, mission, day, timestamp)
      const resumedMission = {
        ...mission,
        trail_pauses: [...(mission.trail_pauses ?? []), timestamp],
        status: 'active' as const,
        pause_time: null,
        paused_seconds: mission.paused_seconds + calculatePausedSeconds(mission.pause_time),
      }
      state = replaceMission(state, resumedMission, missionId, null)
      state = {
        ...state,
        missionEvents: appendEvent(
          state.missionEvents,
          missionId,
          'mission_resumed',
          timestamp,
          { status: 'active' },
        ),
      }
      try { save() } catch (error) { state = before; throw error }
      return resumedMission
    },
    holdMissionForRecovery: async (missionId) => {
      const mission = requireMission(missionId, state.missions)
      if (mission.status !== 'active') {
        throw new Error(`Cannot transition mission with status '${mission.status}'.`)
      }
      const pausedMission = {
        ...mission,
        status: 'paused' as const,
        pause_time: new Date().toISOString(),
      }
      state = replaceMission(state, pausedMission, null, missionId)
      state = {
        ...state,
        missionEvents: appendEvent(
          state.missionEvents,
          missionId,
          'mission_paused',
          pausedMission.pause_time,
          { status: 'paused', reason: RECOVERY_HOLD_REASON },
        ),
      }
      save()
      return pausedMission
    },
    resumeRecoveredMission: async (missionId) => {
      const mission = requireMission(missionId, state.missions)
      if (mission.status !== 'paused') {
        throw new Error(`Cannot resume recovered mission with status '${mission.status}'.`)
      }
      if (!isOnRecoveryHold(mission, state.missionEvents)) {
        state = replaceMission(state, mission, missionId, null)
        save()
        const event = harnessPauseEvent(state, mission)
        return event ? { ...mission, pause_event_id: event.id } : mission
      }
      const resumedMission = {
        ...mission,
        status: 'active' as const,
        pause_time: null,
        paused_seconds: mission.paused_seconds + calculatePausedSeconds(mission.pause_time),
      }
      state = replaceMission(state, resumedMission, missionId, null)
      state = {
        ...state,
        missionEvents: appendEvent(
          state.missionEvents,
          missionId,
          'mission_resumed',
          new Date().toISOString(),
          { status: 'active', reason: 'recovery_resume' },
        ),
      }
      save()
      return resumedMission
    },
    finishMission: async (missionId, signOff) => {
      const mission = requireMission(missionId, state.missions)
      const incompleteBackfillCount = state.participantBackfillCheckpoints.filter(
        (checkpoint) => checkpoint.mission_id === missionId && checkpoint.completed === 0,
      ).length
      const signed = signOff === undefined ? null
        : browserAdminAccess.takeApproval(JSON.stringify(['finishMission', missionId, signOff]))
      if (signOff !== undefined && signed === null) {
        throw new Error('Not finished. What is missing, the tracking server or the sign-off changed. Check again, then sign it off again.')
      }
      if (incompleteBackfillCount > 0 && signed === null) {
        throw new Error(
          `Mission cannot be finished while ${incompleteBackfillCount} participant history backfill checkpoint(s) are incomplete. Keep the mission active and retry history backfill before finishing.`,
        )
      }
      if (signed === null) assertHarnessParticipantBackfillComplete(missionId, state)
      const finishedMission: Mission = {
        ...mission,
        ...(signed === null || signOff === undefined ? {} : { lost_history: {
          recordedAt: new Date().toISOString(), unreadable: false, adminName: signed.approvedBy[0] ?? null, ...signOff,
          gaps: listBrowserLostHistory(missionId, state),
        } }),
        status: 'finished' as const,
        pause_time: null,
        finish_time: new Date().toISOString(),
        paused_seconds:
          mission.paused_seconds +
          (mission.status === 'paused' ? calculatePausedSeconds(mission.pause_time) : 0),
      }
      state = replaceMission(state, finishedMission, null, null)
      state = {
        ...state,
        missionEvents: appendEvent(
          state.missionEvents,
          missionId,
          'mission_finished',
          finishedMission.finish_time ?? new Date().toISOString(),
          { status: 'finished' },
        ),
      }
      save()
      return finishedMission
    },
    recordIngestEvidenceLoss: async (input) => {
      requireMission(input.mission_id, state.missions)
      state = {
        ...state,
        evidenceLossByMission: recordBrowserEvidenceLoss(
          state.evidenceLossByMission,
          input.mission_id,
          input.reason,
        ),
      }
      save()
      return readBrowserEvidenceHealth(state.evidenceLossByMission, input.mission_id)
    },
    getIngestEvidenceHealth: async (missionId) =>
      readBrowserEvidenceHealth(state.evidenceLossByMission, missionId),
    acknowledgeIngestEvidenceLoss: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status !== 'finished') {
        throw new Error('Evidence loss can be acknowledged only after the mission is finished.')
      }
      const evidenceLoss = state.evidenceLossByMission[input.mission_id]
      if (evidenceLoss === undefined) {
        throw new Error('No isolated mission evidence loss is available to acknowledge.')
      }
      // One admin's own signature, as in the desktop app. A roster name is not enough.
      const signed = requireBrowserApproval('acknowledgeIngestEvidenceLoss', mission, input.reason, [input], 1)
      const acknowledgedAt = new Date().toISOString()
      state = {
        ...state,
        evidenceLossByMission: acknowledgeBrowserEvidenceLoss(
          state.evidenceLossByMission,
          input,
          signed.admin_name,
          acknowledgedAt,
        ),
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          'mission_evidence_loss_acknowledged',
          acknowledgedAt,
          {
            ...signed,
            loss_generation: evidenceLoss.generation,
            resulting_status: mission.status,
          },
        ),
      }
      save()
      return readBrowserEvidenceHealth(state.evidenceLossByMission, input.mission_id)
    },
    issueMissionArchiveRecoveryCode: async (missionId) => {
      requireMission(missionId, state.missions)
      sweepExpiredBrowserArchiveIssuances(archiveRecoveryIssuances)
      for (const [operationId, issuance] of archiveRecoveryIssuances) {
        if (issuance.missionId === missionId) archiveRecoveryIssuances.delete(operationId)
      }
      let operationId = createBrowserArchiveOperationId()
      while (archiveRecoveryIssuances.has(operationId)) {
        operationId = createBrowserArchiveOperationId()
      }
      const recoveryCode = createBrowserArchiveRecoveryCode(operationId)
      const expiresAtMs = Date.now() + BROWSER_ARCHIVE_ISSUANCE_LIFETIME_MS
      archiveRecoveryIssuances.set(operationId, {
        missionId,
        recoveryCodeDigest: createBrowserSyntheticSecretDigest(recoveryCode),
        expiresAtMs,
      })
      return {
        operationId,
        recoveryCode,
        expiresAt: new Date(expiresAtMs).toISOString(),
      }
    },
    listMissionArchives: async (missionId) => {
      requireMission(missionId, state.missions)
      return state.missionArchives
        .filter((archive) => archive.mission_id === missionId)
        .toSorted((left, right) => left.created_at.localeCompare(right.created_at))
    },
    readMissionArchiveSnapshot: async (archiveId) => {
      const snapshot = state.archiveSnapshots.find((candidate) => candidate.archiveId === archiveId)
      if (snapshot === undefined) {
        throw new Error('Mission archive revision is not available in browser validation mode.')
      }
      return snapshot
    },
    prepareArchiveVerificationRetryFixture: async (archiveId) => {
      const archive = state.missionArchives.find((candidate) => candidate.id === archiveId)
      if (archive === undefined
        || archive.container_version !== 2
        || archive.status !== 'verified'
        || archive.verified_at === null
        || archive.availability !== 'present'
        || state.archiveCredentialDigests[archive.id] === undefined) {
        throw new Error('Browser archive retry fixture requires one verified encrypted archive.')
      }
      const sealed: MissionArchiveInfo = {
        ...archive,
        status: 'sealed',
        verified_at: null,
        last_non_machine_unwrap_at: null,
      }
      state = {
        ...state,
        missionArchives: state.missionArchives.map((candidate) =>
          candidate.id === archive.id ? sealed : candidate),
        missionEvents: state.missionEvents.filter((event) => {
          if (event.mission_id !== archive.mission_id
            || event.event_type !== 'mission_archive_verified_v2') return true
          try {
            const details = JSON.parse(event.details_json ?? '{}') as {
              readonly archive_id?: unknown
            }
            return details.archive_id !== archive.id
          } catch {
            return true
          }
        }),
      }
      save()
      return sealed
    },
    getMissionCleanupEligibility: async (input) => {
      const mission = requireMission(input.missionId, state.missions)
      const archives = state.missionArchives
        .filter((archive) => archive.mission_id === input.missionId)
        .toSorted((left, right) => right.revision_sequence - left.revision_sequence
          || right.created_at.localeCompare(left.created_at))
      const archive = archives.find((candidate) => candidate.id === input.archiveId)
      if (archive === undefined) {
        throw new Error('Mission cleanup archive is unavailable in browser validation mode.')
      }
      if (mission.storage_state === 'archived') {
        return {
          eligible: false,
          startableWithCredential: false,
          blockers: ['cleanup_already_completed'],
          storageState: 'archived',
        }
      }
      const blockers: MissionCleanupBlocker[] = []
      if (mission.status !== 'finalized') blockers.push('mission_not_finalized')
      if (archives[0]?.id !== archive.id) blockers.push('current_finalization_epoch_mismatch')
      if (archive.container_version !== 2 || archive.status !== 'verified'
        || archive.verified_at === null) blockers.push('current_archive_not_verified')
      if (archive.container_version !== 2 || archive.status !== 'verified'
        || archive.verified_at === null) blockers.push('verification_proof_invalid')
      if (archive.availability !== 'present' || archive.ciphertext_sha256 === null
        || archive.size_bytes === null || archive.size_bytes < 1) {
        blockers.push('archive_custody_mismatch')
      }
      const health = readBrowserEvidenceHealth(state.evidenceLossByMission, input.missionId)
      if (health.state !== 'healthy' || health.pendingCount !== 0 || health.corruptCount !== 0) {
        blockers.push('evidence_health_not_clean')
      }
      blockers.push('fresh_non_machine_unlock_required')
      const uniqueBlockers = [...new Set(blockers)]
      return {
        eligible: false,
        startableWithCredential: uniqueBlockers.length === 1
          && uniqueBlockers[0] === 'fresh_non_machine_unlock_required',
        preview: { missionId: input.missionId, totalRows: countBrowserSyntheticMissionRows(state, input.missionId),
          tables: readBrowserSyntheticMissionRowCounts(state, input.missionId) },
        blockers: uniqueBlockers,
        storageState: 'live',
      }
    },
    startMissionCleanup: async (input) => {
      const operationId = normalizeBrowserArchiveOperationId(input.operationId)
      const mission = requireMission(input.missionId, state.missions)
      if (input.confirmation !== mission.name) {
        throw new Error('Mission cleanup confirmation must match the exact mission name.')
      }
      const eligibility = await browserHarnessStore?.getMissionCleanupEligibility({
        missionId: input.missionId,
        archiveId: input.archiveId,
      })
      if (eligibility?.startableWithCredential !== true) {
        throw browserCleanupError(
          'ARCHIVE_CLEANUP_NOT_ELIGIBLE',
          'Mission cleanup is not eligible in browser validation mode.',
        )
      }
      const archive = state.missionArchives.find((candidate) => candidate.id === input.archiveId)
      const normalizedSecret = input.slotType === 'passphrase'
        ? normalizeBrowserArchivePassphrase(input.secret)
        : normalizeBrowserArchiveRecoveryCode(input.secret)
      const credentials = archive === undefined
        ? undefined
        : state.archiveCredentialDigests[archive.id]
      const expectedDigest = input.slotType === 'passphrase'
        ? credentials?.passphraseDigest
        : credentials?.recoveryCodeDigest
      if (archive === undefined || expectedDigest === undefined
        || expectedDigest !== createBrowserSyntheticSecretDigest(normalizedSecret)) {
        throw browserCleanupError(
          'ARCHIVE_CLEANUP_WRONG_KEY',
          'Mission cleanup credential is invalid in browser validation mode.',
        )
      }
      const completedAt = new Date().toISOString()
      const movedRows = countBrowserSyntheticMissionRows(state, mission.id)
      const archivedMission: Mission = { ...mission, storage_state: 'archived' }
      const updatedArchive: MissionArchiveInfo = {
        ...archive,
        last_non_machine_unwrap_at: completedAt,
      }
      state = replaceMission(state, archivedMission, null, null)
      state = {
        ...state,
        missionArchives: state.missionArchives.map((candidate) =>
          candidate.id === updatedArchive.id ? updatedArchive : candidate),
        missionEvents: appendEvent(appendEvent(
          state.missionEvents,
          mission.id,
          'mission_cleanup_started',
          completedAt,
          { archive_id: archive.id, operation_id: operationId, storage_state: 'live' },
        ), mission.id, 'mission_cleanup_completed', completedAt, {
          archive_id: archive.id,
          operation_id: operationId,
          moved_rows: movedRows,
          storage_state: 'archived',
          browser_validation_only: true,
        }),
      }
      // Browser validation deliberately retains its synthetic fixture rows so
      // post-cleanup archive-review UI remains exercisable. This is not desktop
      // persistence, deletion, cryptography, or filesystem-cleanup proof.
      save()
      return {
        missionId: mission.id,
        archiveId: archive.id,
        state: 'completed',
        storageState: 'archived',
        movedRows,
      }
    },
    resumeMissionCleanup: async (input) => {
      const operationId = normalizeBrowserArchiveOperationId(input.operationId)
      const mission = requireMission(input.missionId, state.missions)
      const archive = state.missionArchives.find((candidate) => candidate.id === input.archiveId)
      if (archive?.mission_id !== mission.id) {
        throw browserCleanupError(
          'ARCHIVE_CLEANUP_NOT_ELIGIBLE',
          'Mission cleanup archive is unavailable in browser validation mode.',
        )
      }
      if (mission.storage_state === 'archived') {
        return {
          missionId: mission.id,
          archiveId: archive.id,
          state: 'completed',
          storageState: 'archived',
          movedRows: 0,
        }
      }
      const completedAt = new Date().toISOString()
      const movedRows = countBrowserSyntheticMissionRows(state, mission.id)
      const archivedMission: Mission = { ...mission, storage_state: 'archived' }
      const updatedArchive: MissionArchiveInfo = {
        ...archive,
        last_non_machine_unwrap_at: completedAt,
      }
      state = replaceMission(state, archivedMission, null, null)
      state = {
        ...state,
        missionArchives: state.missionArchives.map((candidate) =>
          candidate.id === updatedArchive.id ? updatedArchive : candidate),
        missionEvents: appendEvent(state.missionEvents, mission.id, 'mission_cleanup_completed', completedAt, {
          archive_id: archive.id,
          operation_id: operationId,
          moved_rows: movedRows,
          storage_state: 'archived',
          browser_validation_only: true,
          resumed: true,
        }),
      }
      save()
      return {
        missionId: mission.id,
        archiveId: archive.id,
        state: 'completed',
        storageState: 'archived',
        movedRows,
      }
    },
    validateMissionArchiveReviewCredential: async (input) => {
      const archive = state.missionArchives.find((candidate) => candidate.id === input.archiveId)
      const normalizedSecret = input.slotType === 'passphrase'
        ? normalizeBrowserArchivePassphrase(input.secret)
        : normalizeBrowserArchiveRecoveryCode(input.secret)
      const credentials = archive === undefined
        ? undefined
        : state.archiveCredentialDigests[archive.id]
      const expectedDigest = input.slotType === 'passphrase'
        ? credentials?.passphraseDigest
        : credentials?.recoveryCodeDigest
      if (archive === undefined
        || archive.container_version !== 2
        || !['verified', 'superseded'].includes(archive.status)
        || archive.verified_at === null
        || archive.availability !== 'present'
        || !archive.slots.some((slot) => slot.slotType === input.slotType)
        || expectedDigest === undefined
        || expectedDigest !== createBrowserSyntheticSecretDigest(normalizedSecret)) {
        throw new Error('Archive review credential is invalid in browser validation mode.')
      }
      return archive
    },
    verifyMissionArchive: async (input) => {
      const operationId = normalizeBrowserArchiveOperationId(input.operationId)
      const passphrase = normalizeBrowserArchivePassphrase(input.passphrase)
      const recoveryCode = normalizeBrowserArchiveRecoveryCode(input.recoveryCode)
      const archive = state.missionArchives.find((candidate) => candidate.id === input.archiveId)
      if (archive === undefined) {
        throw new Error('Mission archive is not available for browser validation.')
      }
      const credentials = state.archiveCredentialDigests[archive.id]
      if (credentials === undefined
        || credentials.passphraseDigest !== createBrowserSyntheticSecretDigest(passphrase)
        || credentials.recoveryCodeDigest !== createBrowserSyntheticSecretDigest(recoveryCode)) {
        throw Object.assign(new Error('Mission archive credentials are invalid.'), {
          code: 'ARCHIVE_VERIFY_WRONG_KEY',
        })
      }
      const verifiedAt = new Date().toISOString()
      const verifiedArchive: MissionArchiveInfo = {
        ...archive,
        status: 'verified',
        verified_at: verifiedAt,
        availability: 'present',
        availability_reason: null,
        last_non_machine_unwrap_at: verifiedAt,
      }
      state = {
        ...state,
        missionArchives: state.missionArchives.map((candidate) =>
          candidate.id === archive.id ? verifiedArchive : candidate),
        missionEvents: appendEvent(
          state.missionEvents,
          archive.mission_id,
          'mission_archive_verified_v2',
          verifiedAt,
          {
            archive_id: archive.id,
            operation_id: operationId,
            ciphertext_sha256: archive.ciphertext_sha256,
            exhaustive: true,
            resulting_status: requireMission(archive.mission_id, state.missions).status,
          },
        ),
      }
      save()
      return verifiedArchive
    },
    cancelMissionArchiveOperation: async (operationId) => {
      const normalizedOperationId = normalizeBrowserArchiveOperationId(operationId)
      sweepExpiredBrowserArchiveIssuances(archiveRecoveryIssuances)
      return archiveRecoveryIssuances.delete(normalizedOperationId)
    },
    finalizeMission: async (missionId, custody) => {
      const operationId = normalizeBrowserArchiveOperationId(custody.operationId)
      sweepExpiredBrowserArchiveIssuances(archiveRecoveryIssuances)
      const issuance = archiveRecoveryIssuances.get(operationId)
      if (issuance !== undefined) archiveRecoveryIssuances.delete(operationId)
      const passphrase = normalizeBrowserArchivePassphrase(custody.passphrase)
      const recoveryCode = normalizeBrowserArchiveRecoveryCode(custody.recoveryCode)
      if (issuance === undefined
        || issuance.missionId !== missionId
        || issuance.expiresAtMs <= Date.now()
        || issuance.recoveryCodeDigest !== createBrowserSyntheticSecretDigest(recoveryCode)) {
        throw Object.assign(new Error(
          'The per-archive recovery-code confirmation is no longer valid. Generate and confirm a new code.',
        ), { code: 'ARCHIVE_RECOVERY_ISSUANCE_INVALID' })
      }
      const mission = requireMission(missionId, state.missions)
      if (mission.status !== 'finished') {
        throw new Error('Only finished missions can be finalized.')
      }
      if (hasUnacknowledgedBrowserEvidenceLoss(state.evidenceLossByMission, missionId)) {
        const error = new Error(
          'Degraded evidence health blocks finalization; resolve durable ingest evidence before continuing.',
        )
        Object.assign(error, { code: 'ARCHIVE_EVIDENCE_HEALTH_BLOCKED' })
        throw error
      }

      const finalizedMission = {
        ...mission,
        status: 'finalized' as const,
        storage_state: 'live' as const,
      }
      const createdAt = new Date().toISOString()
      const archiveId = `archive-${operationId}`
      const archivePath = `/tmp/browser-harness/archives/${missionId}-${operationId}.sararch`
      const previousArchive = currentBrowserMissionArchive(state, missionId)
      const revisionSequence = (previousArchive?.revision_sequence ?? 0) + 1
      const supplement = previousArchive === undefined
        ? null
        : readBrowserArchiveSupplement(state, missionId, previousArchive)
      const archive = {
        id: archiveId,
        mission_id: missionId,
        protected_finalization_epoch: null,
        archive_kind: 'finalized',
        container_version: 2,
        archive_path: archivePath,
        ciphertext_sha256: createBrowserSyntheticArchiveDigest(
          `${missionId}\u0000${operationId}\u0000${createdAt}`,
        ),
        size_bytes: createBrowserSyntheticArchiveSize(state, missionId),
        created_at: createdAt,
        verified_at: createdAt,
        previous_archive_id: previousArchive?.id ?? null,
        previous_archive_sha256: previousArchive?.ciphertext_sha256 ?? null,
        revision_sequence: revisionSequence,
        revision_count: Math.max(previousArchive?.revision_count ?? 0, revisionSequence),
        supplement_authority: supplement?.authority ?? null,
        supplement_reason: supplement?.reason ?? null,
        supplement_created_at: supplement === null ? null : createdAt,
        status: 'verified',
        availability: 'present',
        availability_reason: null,
        slots: [
          { slotId: 'passphrase-v1', slotType: 'passphrase' },
          { slotId: 'recovery-v1', slotType: 'recovery' },
        ],
        last_non_machine_unwrap_at: createdAt,
      } satisfies MissionArchiveInfo
      state = replaceMission(
        {
          ...state,
          missionEvents: [
            ...appendEvent(state.missionEvents, missionId, 'mission_finalize_requested', new Date().toISOString(), {
              resulting_status: 'finished',
            }),
          ],
        },
        finalizedMission,
        null,
        null,
      )
      state = {
        ...state,
        archiveCredentialDigests: {
          ...state.archiveCredentialDigests,
          [archiveId]: {
            passphraseDigest: createBrowserSyntheticSecretDigest(passphrase),
            recoveryCodeDigest: createBrowserSyntheticSecretDigest(recoveryCode),
          },
        },
        missionArchives: [
          ...state.missionArchives.map((candidate) => candidate.mission_id !== missionId
            ? candidate
            : {
                ...candidate,
                revision_count: revisionSequence,
                status: candidate.id === previousArchive?.id ? 'superseded' as const : candidate.status,
              }),
          archive,
        ],
        missionEvents: appendEvent(appendEvent(appendEvent(
          state.missionEvents,
          missionId,
          'mission_archive_sealed_v2',
          archive.created_at,
          {
            archive_id: archive.id,
            creation_operation_id: operationId,
            archive_path: archive.archive_path,
            ciphertext_sha256: archive.ciphertext_sha256,
            resulting_status: 'finalized',
          },
        ), missionId, 'mission_finalized', archive.created_at, {
          archive_id: archive.id,
          resulting_status: 'finalized',
          archive_path: archive.archive_path,
        }), missionId, 'mission_archive_verified_v2', archive.created_at, {
          archive_id: archive.id,
          ciphertext_sha256: archive.ciphertext_sha256,
          exhaustive: true,
          resulting_status: 'finalized',
        }),
      }
      state = {
        ...state,
        archiveSnapshots: [
          ...state.archiveSnapshots,
          captureBrowserArchiveSnapshot(state, missionId, archiveId),
        ],
      }
      save()
      return { mission: finalizedMission, archive }
    },
    unlockFinalizedMission: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status !== 'finalized') {
        throw new Error('Only finalized missions can be unlocked.')
      }
      if (mission.storage_state === 'archived') {
        throw new Error('Archived missions remain read-only and cannot be unlocked.')
      }

      if (input.reason.trim() === '') {
        throw new Error('Unlock reason is required.')
      }
      const approved = requireBrowserApproval('unlockFinalizedMission', mission, input.reason, input)

      const unlockedMission = {
        ...mission,
        status: 'finished' as const,
        storage_state: 'live' as const,
        correction_authorized: true,
      } satisfies BrowserCorrectionMission
      state = replaceMission(
        {
          ...state,
          missionEvents: appendEvent(
            appendEvent(state.missionEvents, input.mission_id, 'mission_unlock_requested', new Date().toISOString(), {
              ...approved,
              resulting_status: 'finalized',
            }),
            input.mission_id,
            'mission_unlocked',
            new Date().toISOString(),
            {
              ...approved,
              resulting_status: 'finished',
            },
          ),
        },
        unlockedMission,
        null,
        null,
      )
      save()
      return unlockedMission
    },
    restoreMissionForCorrection: async (input) => {
      const mission = requireMission(input.mission_id, state.missions)
      if (mission.status !== 'finalized'
        || !['live', 'archived'].includes(mission.storage_state ?? 'live')) {
        throw new Error('Only archived finalized missions can be restored for correction.')
      }
      const archive = state.missionArchives.find((candidate) => candidate.id === input.archiveId)
      const currentArchive = currentBrowserMissionArchive(state, mission.id)
      if (archive?.mission_id !== mission.id || archive.status !== 'verified'
        || archive.availability !== 'present' || currentArchive?.id !== archive.id) {
        throw new Error('The selected verified archive is not the current correction predecessor.')
      }
      if (input.reason.trim() === '') throw new Error('Correction reason is required.')
      const approved = requireBrowserApproval('restoreMissionForCorrection', mission, input.reason, input)
      const unlockedMission = {
        ...mission,
        status: 'finished' as const,
        storage_state: 'live' as const,
        correction_authorized: true,
      } satisfies BrowserCorrectionMission
      const requestedAt = new Date().toISOString()
      state = replaceMission({
        ...state,
        missionEvents: appendEvent(
          appendEvent(state.missionEvents, input.mission_id, 'mission_unlock_requested', requestedAt, {
            ...approved,
            resulting_status: 'finalized',
            storage_state: 'archived',
            archive_id: input.archiveId,
          }),
          input.mission_id,
          'mission_unlocked',
          new Date().toISOString(),
          {
            ...approved,
            restored_from_archive_id: input.archiveId,
            resulting_status: 'finished',
            storage_state: 'live',
          },
        ),
      }, unlockedMission, null, null)
      save()
      return unlockedMission
    },
    listDevices: async (missionId) =>
      state.devices.filter((device) => device.mission_id === missionId),
    upsertDevice: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const existingDevice =
        state.devices.find(
          (device) =>
            device.mission_id === input.mission_id && device.device_id === input.device_id,
        ) ?? null

      const device = {
        id: existingDevice?.id ?? createId('device'),
        mission_id: input.mission_id,
        device_id: input.device_id,
        name: input.name,
        color: input.color,
        status: input.status,
        last_seen: input.last_seen ?? null,
        group_id: input.group_id ?? null,
        unique_id: input.unique_id ?? null,
      } satisfies Device

      const shouldRecordDeviceEvent =
        existingDevice === null ||
        existingDevice.name !== device.name ||
        existingDevice.color !== device.color ||
        existingDevice.status !== device.status

      state = {
        ...state,
        devices: upsertDevice(state.devices, device),
        missionEvents: shouldRecordDeviceEvent
          ? appendEvent(
              state.missionEvents,
              input.mission_id,
              existingDevice === null ? 'device_created' : 'device_updated',
              new Date().toISOString(),
              {
                device_id: input.device_id,
                name: input.name,
              },
            )
          : state.missionEvents,
      }
      save()
      return device
    },
    addPosition: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const position = createBrowserHarnessPosition(input)

      state = {
        ...state,
        positions: [...state.positions, position],
      }
      save()
      return position
    },
    addPositionsBulk: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      // Preserve the browser harness's existing addPosition semantics. Source
      // identity deduplication is an Electron SQLite responsibility and must
      // not be inferred from browser-validation return values.
      const positions = input.positions.map((position) =>
        createBrowserHarnessPosition({
          mission_id: input.mission_id,
          ...position,
        }),
      )
      state = {
        ...state,
        positions: [...state.positions, ...positions],
      }
      save()
      return positions
    },
    persistTrackingHistoryBatch: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const receipts = recordBrowserHistoryReceipts(state.trackingHistoryReceipts ?? [], input)
      const positions = input.positions.map((position) => createBrowserHarnessPosition({
        ...position, mission_id: input.mission_id,
      }))
      let candidate = pruneTrackingPersistence({
        ...state, positions: [...state.positions, ...positions], trackingHistoryReceipts: receipts,
      }, MAX_PERSISTED_TRACKING_POSITIONS)
      // Admission must fail visibly if storage fails. Commit memory only after
      // sessionStorage succeeds; unlike general harness saves, never swallow it.
      try {
        window.sessionStorage.setItem(BROWSER_HARNESS_STORAGE_KEY, JSON.stringify(candidate))
      } catch (error) {
        if (!isStorageQuotaError(error)) throw error
        candidate = pruneTrackingPersistence(candidate, EMERGENCY_PERSISTED_TRACKING_POSITIONS)
        window.sessionStorage.setItem(BROWSER_HARNESS_STORAGE_KEY, JSON.stringify(candidate))
      }
      state = candidate
      return positions
    },
    // No listTrackingHistoryCheckpoints: capped browser rows cannot substantiate
    // a durable frontier. Runtime restart conservatively fetches history again.
    listPositions: async (missionId, deviceId) =>
      state.positions
        .filter((position) => {
          if (position.mission_id !== missionId) {
            return false
          }

          if (deviceId === undefined) {
            return true
          }

          return position.device_id === deviceId
        })
        .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)),
    listExactBreadcrumbDotPage: async (input) => {
      if (input.direction !== 'latest' || input.cursor != null) {
        throw new Error('Browser validation exact-dot history has no earlier page.')
      }
      const mission = state.missions.find((candidate) => candidate.id === input.missionId)
      if (mission === undefined) {
        throw new Error('Browser validation exact-dot mission is unavailable.')
      }
      const activeDeviceIds = new Set(input.activeDeviceIds)
      const matchingByIdentity = new Map<string, Position>()
      const removed = readBrowserRemovedPositionIds(state.missionEvents, input.missionId)
      for (const position of state.positions) {
        if (
          removed.has(position.id) ||
          position.mission_id !== input.missionId ||
          position.timestamp < mission.start_time ||
          (activeDeviceIds.size > 0 && !activeDeviceIds.has(position.device_id))
        ) {
          continue
        }
        matchingByIdentity.set(
          `${position.device_id}:${position.source_position_id ?? position.id}`,
          position,
        )
      }
      const matching = [...matchingByIdentity.values()].sort(compareBrowserHarnessPositions)
      const positions = matching.slice(-input.limit)
      return {
        positions,
        totalPositionCount: matching.length,
        pagePositionCount: positions.length,
        fromTimestamp: positions[0]?.timestamp ?? null,
        toTimestamp: positions.at(-1)?.timestamp ?? null,
        hasEarlier: false,
        hasLater: false,
        earlierCursor: null,
        laterCursor: null,
      }
    },
    countPositions: async (missionId, deviceId) =>
      state.positions.filter((position) => {
        if (position.mission_id !== missionId) {
          return false
        }
        return deviceId === undefined || position.device_id === deviceId
      }).length,
    readCoverageManifest: async (missionId) => {
      await waitForBrowserCoverageValidationDelay()
      return createBrowserCoverageManifest(state, missionId)
    },
    readCoverageClaim: async (input) => {
      const manifest = createBrowserCoverageManifest(state, input.missionId)
      const evidenceHealth = readBrowserEvidenceHealth(
        state.evidenceLossByMission,
        input.missionId,
      )
      const revisions = new Map(manifest.chunks.map((chunk) => [
        `${chunk.key.device_id}\u0000${coveragePeriodKey(chunk.key)}`,
        chunk,
      ]))
      const selected = input.selectedKeys.flatMap((key) => {
        const chunk = revisions.get(`${key.device_id}\u0000${coveragePeriodKey(key)}`)
        return chunk === undefined ? [] : [{ key: chunk.key, contentRev: chunk.contentRev }]
      })
      const blockers = [
        ...(manifest.backfillIncomplete ? ['backfill_incomplete'] : []),
        ...(evidenceHealth.state === 'healthy' ? [] : ['ingest_health_degraded']),
      ]
      return {
        changeSeq: manifest.changeSeq,
        databaseReady: blockers.length === 0,
        blockers,
        chunkRevisions: selected,
      }
    },
    syncCoverageTileCatalog: async (input) => {
      await waitForBrowserCoverageValidationDelay()
      return createBrowserCoverageTileCatalog(state, input.missionId, input.chunks)
    },
    activateCoverageTileCatalog: async () => true,
    finalizeCoverageTileCatalog: async () => true,
    discardCoverageTileCatalog: async () => true,
    cancelCoverageQuery: async () => false,
    listMarkers: async (missionId) =>
      state.markers
        .filter((marker) => marker.mission_id === missionId)
        .sort((left, right) => left.display_order - right.display_order),
    upsertMarker: async (input) => {
      const normalizedInput = normalizeBrowserMarkerMutation(input)
      ensureMissionMutable(normalizedInput.mission_id, state.missions)
      const existingMarker = normalizedInput.id === undefined || normalizedInput.id === null
        ? null
        : state.markers.find((marker) => marker.id === normalizedInput.id) ?? null
      const now = new Date().toISOString()
      const marker = {
        id: existingMarker?.id ?? normalizedInput.id ?? createId('marker'),
        day_revision: (existingMarker?.day_revision ?? 0) + 1,
        received_day_id: dayAssociation(input, existingMarker, id =>
          state.outings.some(day => day.id === id && day.mission_id === normalizedInput.mission_id)),
        mission_id: normalizedInput.mission_id,
        type: normalizedInput.type,
        name: normalizedInput.name,
        description: normalizedInput.description ?? null,
        lat: normalizedInput.lat,
        lon: normalizedInput.lon,
        irish_grid_e: normalizedInput.irish_grid_e,
        irish_grid_n: normalizedInput.irish_grid_n,
        entered_irish_grid_ref: retainMarkerGridReference(normalizedInput, existingMarker),
        created_at: existingMarker?.created_at ?? now,
        updated_at: now,
        display_order: normalizedInput.display_order,
        subject_category: normalizedInput.subject_category ?? null,
        clue_type: normalizedInput.clue_type ?? null,
        confidence: normalizedInput.confidence ?? null,
        found_by: normalizedInput.found_by ?? null,
        hazard_type: normalizedInput.hazard_type ?? null,
        severity: normalizedInput.severity ?? null,
        condition: normalizedInput.condition ?? null,
        treatment: normalizedInput.treatment ?? null,
        evacuation_priority: normalizedInput.evacuation_priority ?? null,
        label_size: normalizedInput.label_size ?? null,
        updated_by: normalizedInput.updated_by ?? null,
        coordinator_ids: normalizedInput.coordinator_ids ?? null,
        attachment_path: normalizedInput.attachment_path ?? null,
      } satisfies Marker

      state = {
        ...state,
        markers: upsertMarker(state.markers, marker),
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          existingMarker === null ? 'marker_created' : 'marker_updated',
          now,
          {
            marker_id: marker.id,
            marker_type: marker.type,
            ...(marker.received_day_id || existingMarker?.received_day_id ? {
              received_day_id: marker.received_day_id,
              received_day_label: state.outings.find(day => day.id === marker.received_day_id && day.mission_id === marker.mission_id)?.label ?? null,
            } : {}),
            name: marker.name,
            display_order: marker.display_order,
            updated_by: marker.updated_by,
            coordinator_ids: marker.coordinator_ids,
            attachment_path: marker.attachment_path,
          },
        ),
      }
      save()
      return marker
    },
    deleteMarker: async (markerId) => {
      const normalizedMarkerId = normalizeBrowserEvidenceRequiredText(
        markerId, 'Marker identity', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const didDelete = state.markers.some((marker) => marker.id === normalizedMarkerId)
      if (!didDelete) {
        return false
      }
      const marker = state.markers.find((candidate) => candidate.id === normalizedMarkerId)
      if (marker !== undefined) {
        ensureMissionMutable(marker.mission_id, state.missions)
      }

      state = {
        ...state,
        markers: state.markers.filter((marker) => marker.id !== normalizedMarkerId),
        missionEvents:
          marker === undefined
            ? state.missionEvents
            : appendEvent(state.missionEvents, marker.mission_id, 'marker_deleted', new Date().toISOString(), {
                marker_id: marker.id,
                marker_type: marker.type,
                name: marker.name,
              }),
      }
      save()
      return true
    },
    listDrawings: async (missionId) =>
      state.drawings
        .filter((drawing) => drawing.mission_id === missionId && drawing.retired_at == null)
        .sort((left, right) => left.display_order - right.display_order),
    upsertDrawing: async (input) => {
      const normalizedInput = input.type === 'search_area'
        ? normalizeBrowserSearchAreaDrawing(input)
        : normalizeBrowserDrawingMutation(input)
      ensureMissionMutable(normalizedInput.mission_id, state.missions)
      const existingDrawing =
        normalizedInput.id === undefined || normalizedInput.id === null
          ? null
          : state.drawings.find((drawing) => drawing.id === normalizedInput.id) ?? null
      if (existingDrawing && existingDrawing.mission_id !== normalizedInput.mission_id) {
        throw new Error('Cannot move a drawing between missions.')
      }
      if (existingDrawing?.retired_at != null) {
        throw new Error(`Cannot update retired ${existingDrawing.type === 'search_area' ? 'search area' : 'drawing'} ${existingDrawing.id}.`)
      }
      const retainedArea = normalizedInput.type === 'search_area'
        ? state.searchAreas.find((area) => area.id === normalizedInput.id)
        : undefined
      if (retainedArea && retainedArea.mission_id !== normalizedInput.mission_id) {
        throw new Error('Cannot move a search area between missions.')
      }
      if (retainedArea?.retired_at !== null && retainedArea?.retired_at !== undefined) {
        throw new Error(`Cannot update retired search area ${retainedArea.id}.`)
      }
      const now = new Date().toISOString()
      const drawing = {
        id: existingDrawing?.id ?? normalizedInput.id ?? createId('drawing'),
        ...(input.type === 'search_area' ? { day_revision: (existingDrawing?.day_revision ?? 0) + 1 } : {}),
        search_day_ids_json: dayAssociation(input, existingDrawing, id =>
          state.outings.some(day => day.id === id && day.mission_id === normalizedInput.mission_id)),
        mission_id: normalizedInput.mission_id,
        type: normalizedInput.type,
        name: normalizedInput.name,
        description: normalizedInput.description ?? null,
        color: normalizedInput.color ?? null,
        width: normalizedInput.width ?? null,
        distance_m: normalizedInput.distance_m ?? null,
        temporary_measure: normalizedInput.temporary_measure ?? null,
        label: normalizedInput.label ?? null,
        display_order: normalizedInput.display_order,
        geometry_json: normalizedInput.geometry_json,
        metadata_json: normalizedInput.metadata_json ?? null,
        created_at: existingDrawing?.created_at ?? now,
        updated_at: now,
        retired_at: null,
        version_sequence: (existingDrawing?.version_sequence ?? 0) + 1,
      } satisfies BrowserDrawing
      const stableArea = drawing.type === 'search_area'
        ? {
            id: drawing.id,
            mission_id: drawing.mission_id,
            name: drawing.name,
            status: 'active' as const,
            geometry_json: drawing.geometry_json,
            legacy_drawing_id: drawing.id,
            version_sequence: (state.searchAreas.find((area) => area.id === drawing.id)?.version_sequence ?? 0) + 1,
            updated_by: null,
            created_at: existingDrawing?.created_at ?? now,
            updated_at: now,
            retired_at: null,
          } satisfies SearchArea
        : null

      state = {
        ...state,
        drawings: upsertDrawing(state.drawings, drawing),
        drawingVersions: [
          ...(state.drawingVersions ?? []),
          { mission_id: drawing.mission_id, object_type: 'drawing', object_id: drawing.id,
            version_sequence: drawing.version_sequence, operation: existingDrawing === null ? 'created' : 'updated',
            recorded_at: now, state: { ...drawing } },
          ...(stableArea === null ? [] : [{ mission_id: drawing.mission_id, object_type: 'search_area' as const,
            object_id: stableArea.id, version_sequence: stableArea.version_sequence,
            operation: existingDrawing === null ? 'created' as const : 'updated' as const,
            recorded_at: now, state: { ...stableArea } }]),
        ],
        searchAreas: stableArea === null
          ? state.searchAreas
          : upsertByStableId(state.searchAreas, stableArea),
        missionEvents: appendEvent(
          state.missionEvents,
          normalizedInput.mission_id,
          existingDrawing === null ? 'drawing_created' : 'drawing_updated',
          now,
          {
            drawing_id: drawing.id,
            drawing_type: drawing.type,
            ...(drawing.search_day_ids_json || existingDrawing?.search_day_ids_json ? {
              search_day_labels: areaDays(drawing.search_day_ids_json).map(id => state.outings.find(day => day.id === id)?.label),
            } : {}),
            name: drawing.name,
            display_order: drawing.display_order,
          },
        ),
      }
      save()
      return drawing
    },
    // The browser stand-in for the desktop store's single transaction [DON-406]:
    // everything is checked before the first write, and both writes are synchronous.
    createDrawingShown: async (input) => {
      const mission = ensureMissionMutable(input.mission_id, state.missions)
      if (mission.status !== 'active' && mission.status !== 'paused') {
        throw new Error(`Mission ${input.mission_id} is not the mission that is running, so the new drawing was not saved.`)
      }
      if (input.id != null && state.drawings.some((drawing) => drawing.id === input.id)) {
        throw new Error(`Drawing ${input.id} already exists; only a new drawing can be saved this way.`)
      }
      const drawing = await store.upsertDrawing(input)
      const siblings = state.drawings.filter((candidate) => candidate.mission_id === drawing.mission_id
        && candidate.type === drawing.type && candidate.retired_at == null && candidate.id !== drawing.id)
      return { drawing, catalogEntries: showNewDrawingLayerInBrowser(drawing, siblings) }
    },
    deleteDrawing: async (drawingId) => {
      const normalizedDrawingId = normalizeBrowserSearchText(
        drawingId, 'Drawing identity', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const didDelete = state.drawings.some((drawing) => drawing.id === normalizedDrawingId && drawing.retired_at == null)
      if (!didDelete) {
        return false
      }
      const drawing = state.drawings.find((candidate) => candidate.id === normalizedDrawingId)
      if (drawing !== undefined) {
        ensureMissionMutable(drawing.mission_id, state.missions)
      }

      const retiredAt = new Date().toISOString()
      if (drawing === undefined) return false
      const retiredDrawing = { ...drawing, retired_at: retiredAt, updated_at: retiredAt,
        version_sequence: (drawing.version_sequence ?? 1) + 1 }
      const area = state.searchAreas.find((candidate) => candidate.id === drawing.id)
      const retiredArea = drawing.type === 'search_area' && area !== undefined && area.retired_at === null
        ? { ...area, status: 'retired' as const, retired_at: retiredAt, updated_at: retiredAt,
            version_sequence: area.version_sequence + 1 } : null
      const events = retiredArea === null ? state.missionEvents : appendEvent(
        state.missionEvents, drawing.mission_id, 'search_area_retired', retiredAt,
        { object_id: drawing.id, version_sequence: retiredArea.version_sequence },
      )
      state = {
        ...state,
        drawings: state.drawings.map((candidate) => candidate.id === drawing.id ? retiredDrawing : candidate),
        drawingVersions: [...(state.drawingVersions ?? []),
          { mission_id: drawing.mission_id, object_type: 'drawing', object_id: drawing.id,
            version_sequence: retiredDrawing.version_sequence, operation: 'retired', recorded_at: retiredAt, state: retiredDrawing },
          ...(retiredArea === null ? [] : [{ mission_id: drawing.mission_id, object_type: 'search_area' as const,
            object_id: drawing.id, version_sequence: retiredArea.version_sequence,
            operation: 'retired' as const, recorded_at: retiredAt, state: retiredArea }]),
        ],
        searchAreas: retiredArea === null ? state.searchAreas
          : state.searchAreas.map((candidate) => candidate.id === retiredArea.id ? retiredArea : candidate),
        missionEvents: appendEvent(events, drawing.mission_id, 'drawing_deleted', retiredAt, {
                drawing_id: drawing.id,
                drawing_type: drawing.type,
                name: drawing.name,
                version_sequence: retiredDrawing.version_sequence,
                retired: true,
              }),
      }
      save()
      return true
    },
    listHelicopters: async (missionId) =>
      state.helicopters
        .filter((helicopter) => helicopter.mission_id === missionId)
        .sort((left, right) => left.slot_key.localeCompare(right.slot_key)),
    upsertHelicopter: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const existingHelicopter =
        state.helicopters.find(
          (entry) =>
            entry.mission_id === input.mission_id && entry.slot_key === input.slot_key,
        ) ?? null
      const now = new Date().toISOString()
      const observation = {
        lat: input.lat,
        lon: input.lon,
        altitude: input.altitude ?? null,
        speed: input.speed ?? null,
        heading: input.heading ?? null,
      }
      for (const field of ['altitude', 'speed', 'heading'] as const) {
        if (observation[field] !== null && !Number.isFinite(observation[field])) {
          throw new Error(`Helicopter ${field} must be a finite number, or blank if it is not known.`)
        }
      }
      if (observation.heading !== null && !validAircraftHeading(observation.heading)) {
        throw new Error('Helicopter heading must be between 0 and 360 degrees, or blank.')
      }
      verifyAircraftRecord(existingHelicopter, input.expected, input.id)
      const lastUpdate = input.last_update !== undefined && input.last_update !== null
        ? parseHelicopterLastUpdate(input.last_update)
        : input.last_update === undefined && existingHelicopter !== null
          && !isNewHelicopterObservation(existingHelicopter, observation)
          ? existingHelicopter.last_update
          : now
      if (lastUpdate === null) throw new Error(HELICOPTER_LAST_UPDATE_ERROR)
      const helicopter = {
        id: existingHelicopter?.id ?? input.id ?? createId('helicopter'),
        mission_id: input.mission_id,
        slot_key: input.slot_key,
        call_sign: input.call_sign,
        hex_id: input.hex_id ?? null,
        ...observation,
        last_update: lastUpdate,
        created_at: existingHelicopter?.created_at ?? now,
        updated_at: now,
      } satisfies Helicopter

      state = {
        ...state,
        helicopters: upsertHelicopter(state.helicopters, helicopter),
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          existingHelicopter === null ? 'helicopter_created' : 'helicopter_updated',
          now,
          {
            helicopter_id: helicopter.id,
            slot_key: helicopter.slot_key,
            call_sign: helicopter.call_sign,
            hex_id: helicopter.hex_id,
            last_update: helicopter.last_update,
          },
        ),
      }
      save()
      return helicopter
    },
    deleteHelicopter: async (helicopterId, expected) => {
      const helicopter = state.helicopters.find((candidate) => candidate.id === helicopterId)
      if (helicopter === undefined) {
        return false
      }

      ensureMissionMutable(helicopter.mission_id, state.missions)
      verifyAircraftRecord(helicopter, expected, helicopterId)
      state = {
        ...state,
        helicopters: state.helicopters.filter((entry) => entry.id !== helicopterId),
        missionEvents: appendEvent(
          state.missionEvents,
          helicopter.mission_id,
          'helicopter_deleted',
          new Date().toISOString(),
          {
            helicopter_id: helicopter.id,
            slot_key: helicopter.slot_key,
            call_sign: helicopter.call_sign,
          },
        ),
      }
      save()
      return true
    },
    listGpxImports: async (missionId) =>
      state.gpxImports
        .filter((entry) => entry.mission_id === missionId && entry.retired_at == null)
        .sort((left, right) => left.display_name.localeCompare(right.display_name)),
    listGpxImportPage: async (input) => {
      const limit = input.limit ?? MAX_GPX_PROJECTION_PAGE_LIMIT
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_GPX_PROJECTION_PAGE_LIMIT) {
        throw new Error('Browser GPX projection page limit is invalid.')
      }
      const missionId = normalizeBrowserGpxProjectionContext(input.missionId)
      const cursor = decodeBrowserGpxProjectionCursor(input.cursor, missionId)
      const candidates = state.gpxImports
        .filter((entry) => entry.mission_id === missionId && entry.retired_at == null)
        .sort(compareBrowserGpxProjectionOrder)
        .filter((entry) => cursor === null || compareBrowserGpxProjectionOrder(entry, cursor) > 0)
      const page = candidates.slice(0, limit + 1)
      const entries = page.slice(0, limit).map(stripBrowserGpxRetainedBytes)
      const finalEntry = entries.at(-1)
      return {
        entries,
        nextCursor: page.length > limit && finalEntry !== undefined
          ? encodeBrowserGpxProjectionCursor(missionId, finalEntry)
          : null,
      }
    },
    // Browser stand-in for the mission-wide map projection: one page, the same 512-track cap [DON-350].
    listGpxMapProjectionPage: async (input) => {
      const missionId = normalizeBrowserGpxProjectionContext(input.missionId)
      if (input.cursor !== undefined) throw new Error('Browser GPX map projection has a single page.')
      const active = state.gpxImports
        .filter((entry) => entry.mission_id === missionId && entry.retired_at == null)
        .sort(compareBrowserGpxProjectionOrder)
      const filter = input.selection ? JSON.parse(input.selection) as { days: string[]; ids: string[]; only?: boolean } : null
      const eligible = filter ? active.filter(row => filter.ids.includes(row.id) === !!filter.only &&
        (!row.outing_id || !filter.days.includes(row.outing_id))) : active
      return {
        entries: eligible.slice(0, 512).map(stripBrowserGpxRetainedBytes),
        ...(eligible.length === active.length ? {} : { filtered: active.length - eligible.length }),
        undrawn: [],
        totalActive: active.length,
        truncated: eligible.length > 512,
        nextCursor: null,
      }
    },
    upsertGpxImport: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const existingWithId = input.id === undefined
        ? undefined
        : state.gpxImports.find((entry) => entry.id === input.id)
      if (existingWithId !== undefined && existingWithId.mission_id !== input.mission_id) {
        throw new Error(`Cannot move GPX evidence ${existingWithId.id} to a different mission.`)
      }
      const existingImport =
        state.gpxImports.find((entry) =>
          entry.mission_id === input.mission_id
          && input.content_sha256 != null
          && entry.content_sha256 === input.content_sha256,
        ) ?? state.gpxImports.find(
          (entry) =>
            entry.mission_id === input.mission_id
            && (entry.id === input.id || entry.source_path === input.source_path),
        ) ?? null
      if (existingImport !== null && existingImport.content_sha256 === input.content_sha256) {
        if (existingImport.geometry_json !== input.geometry_json
          || existingImport.timing_class !== (input.timing_class ?? existingImport.timing_class)
          || (existingImport.outing_id ?? null) !== (input.outing_id ?? existingImport.outing_id ?? null)) {
          throw new Error('The same retained GPX bytes cannot change evidence fields; use the presentation or outing-assignment operation instead.')
        }
        const requestedEvidencePoints = input.points ?? []
        if (requestedEvidencePoints.length > 0) {
          const retainedPoints = state.gpxEvidencePoints
            .filter((point) => point.importId === existingImport.id
              && point.revisionSequence === existingImport.revision_sequence)
            .map((point) => ({
              segment_index: point.segmentIndex,
              point_index: point.pointIndex,
              track_name: point.trackName ?? null,
              lat: point.lat,
              lon: point.lon,
              elevation: point.elevation,
              timestamp: point.timestamp,
            }))
          const requestedPoints = requestedEvidencePoints.map((point) => ({
            segment_index: point.segment_index,
            point_index: point.point_index,
            track_name: point.track_name ?? null,
            lat: point.lat,
            lon: point.lon,
            elevation: point.elevation ?? null,
            timestamp: point.timestamp ?? null,
          }))
          if (JSON.stringify(retainedPoints) !== JSON.stringify(requestedPoints)) {
            throw new Error('The same retained GPX bytes cannot change evidence fields; parsed points differ from the retained revision.')
          }
        }
        // A receipt flag only. Never persist it in the track or its revision.
        return { ...existingImport, duplicate: true }
      }
      const now = new Date().toISOString()
      const revisionSequence = existingImport === null
        ? 1
        : (existingImport.revision_sequence ?? 1) + 1
      const gpxImport = {
        id: existingImport?.id ?? input.id ?? createId('gpx'),
        mission_id: input.mission_id,
        source_path: input.source_path,
        file_name: input.file_name,
        display_name: input.display_name,
        geometry_json: input.geometry_json,
        // The renderer may be looking at another page. Only the store knows whether the file is new.
        metadata_json: existingImport === null ? input.metadata_json ?? null
          : writeGpxImportColorMetadata(input.metadata_json ?? null, getGpxImportColor(existingImport.metadata_json)),
        content_sha256: input.content_sha256 ?? existingImport?.content_sha256 ?? null,
        source_bytes_base64: input.source_bytes_base64 ?? existingImport?.source_bytes_base64 ?? null,
        timing_class: input.timing_class ?? existingImport?.timing_class ?? 'undated',
        outing_id: input.outing_id ?? existingImport?.outing_id ?? null,
        revision_sequence: revisionSequence,
        retired_at: null,
        retired_by: null,
        imported_at: existingImport?.imported_at ?? now,
        updated_at: now,
      } satisfies GpxTrackImport

      state = {
        ...state,
        gpxImports: upsertGpxImport(state.gpxImports, gpxImport),
        gpxEvidencePoints: [
          ...state.gpxEvidencePoints,
          ...(input.points ?? []).map((point, index) => ({
            importId: gpxImport.id,
            revisionSequence,
            ...(index === 0 ? { positionGap: hasGpxPositionGap(gpxImport) } : {}),
            outingId: gpxImport.outing_id ?? null,
            segmentIndex: point.segment_index,
            pointIndex: point.point_index,
            trackName: point.track_name ?? null,
            lat: point.lat,
            lon: point.lon,
            elevation: point.elevation,
            timestamp: point.timestamp,
            recordedAt: now,
          })),
        ],
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          existingImport === null ? 'gpx_import_created' : 'gpx_import_updated',
          now,
          {
            gpx_import_id: gpxImport.id,
            source_path: gpxImport.source_path,
            file_name: gpxImport.file_name,
            display_name: gpxImport.display_name,
          },
        ),
      }
      save()
      return gpxImport
    },
    updateGpxImportPresentation: async (input) => {
      ensureMissionMutable(input.mission_id, state.missions)
      const existing = state.gpxImports.find((entry) => entry.id === input.id)
      if (existing === undefined || existing.mission_id !== input.mission_id
        || existing.retired_at != null) {
        throw new Error('Active GPX evidence was not found in the requested mission.')
      }
      assertGpxSelection(existing, input.expected_source_path, input.expected_revision_sequence)
      const timestamp = new Date().toISOString()
      const updated = {
        ...existing,
        display_name: input.display_name ?? existing.display_name,
        metadata_json: input.metadata_json === undefined
          ? existing.metadata_json
          : input.metadata_json,
        updated_at: timestamp,
      }
      state = {
        ...state,
        gpxImports: upsertGpxImport(state.gpxImports, updated),
        missionEvents: appendEvent(
          state.missionEvents,
          input.mission_id,
          'gpx_import_presentation_updated',
          timestamp,
          { gpx_import_id: input.id },
        ),
      }
      save()
      return updated
    },
    listRetiredGpxPage: async ({ missionId, cursor, limit = 25 }) => {
      const rows = state.gpxImports.flatMap(({ id, mission_id, display_name, file_name, source_path, retired_at, revision_sequence }) =>
        mission_id !== missionId || retired_at == null || revision_sequence === undefined
          ? [] : [{ id, mission_id, display_name, file_name, source_path, retired_at, revision_sequence }])
        .sort((a, b) => b.retired_at.localeCompare(a.retired_at) || b.id.localeCompare(a.id))
      const start = cursor === undefined ? 0 : rows.findIndex((entry) => entry.id === cursor) + 1
      if (cursor !== undefined && start === 0) throw new Error('Retired tracks changed. Reopen the list.')
      const entries = rows.slice(start, start + limit)
      return { entries, nextCursor: start + limit < rows.length ? entries.at(-1)?.id ?? null : null }
    },
    restoreGpxImport: async (target) => {
      ensureMissionMutable(target.mission_id, state.missions)
      const row = state.gpxImports.find((entry) => entry.id === target.id && entry.mission_id === target.mission_id)
      if (row?.retired_at == null || row.retired_at !== target.retired_at || row.revision_sequence !== target.revision_sequence) {
        throw new Error('GPX evidence changed. Check the track in GPX Tracks before trying again.')
      }
      const timestamp = new Date().toISOString()
      state = {
        ...state,
        gpxImports: state.gpxImports.map((entry) => entry === row
          ? { ...entry, retired_at: null, retired_by: null, updated_at: timestamp } : entry),
        missionEvents: appendEvent(state.missionEvents, row.mission_id, 'gpx_import_restored', timestamp, {
          gpx_import_id: row.id, previous_retired_at: row.retired_at, source_path: row.source_path,
          previous_revision_sequence: row.revision_sequence, revision_sequence: row.revision_sequence, restored: true,
        }),
      }
      save()
    },
    deleteGpxImport: async (importId, path, revision) => {
      const gpxImport = state.gpxImports.find((candidate) => candidate.id === importId)
      if (gpxImport === undefined || gpxImport.retired_at != null) {
        return false
      }

      assertGpxSelection(gpxImport, path, revision)
      ensureMissionMutable(gpxImport.mission_id, state.missions)
      state = {
        ...state,
        gpxImports: state.gpxImports.map((entry) => entry.id === importId
          ? { ...entry, retired_at: new Date().toISOString() }
          : entry),
        missionEvents: appendEvent(
          state.missionEvents,
          gpxImport.mission_id,
          'gpx_import_deleted',
          new Date().toISOString(),
          {
            gpx_import_id: gpxImport.id,
            source_path: gpxImport.source_path,
            file_name: gpxImport.file_name,
            display_name: gpxImport.display_name,
          },
        ),
      }
      save()
      return true
    },
    assignGpxImportToOuting: async (input) => {
      const existing = state.gpxImports.find((entry) => entry.id === input.import_id)
      if (existing === undefined || existing.retired_at != null) throw new Error('Active GPX evidence was not found.')
      ensureMissionMutable(existing.mission_id, state.missions)
      const outing = state.outings.find((entry) => entry.id === input.outing_id)
      if (outing?.mission_id !== existing.mission_id) throw new Error('GPX evidence outing is not in the same mission.')
      assertGpxSelection(existing, input.expected_source_path, input.expected_revision_sequence)
      const nextSequence = (existing.revision_sequence ?? 1) + 1
      const recordedAt = new Date().toISOString()
      const updated: GpxTrackImport = {
        ...existing,
        outing_id: outing.id,
        revision_sequence: nextSequence,
        updated_at: recordedAt,
      }
      const previousPoints = state.gpxEvidencePoints.filter((point) =>
        point.importId === existing.id && point.revisionSequence === (existing.revision_sequence ?? 1))
      state = {
        ...state,
        gpxImports: state.gpxImports.map((entry) => entry.id === updated.id ? updated : entry),
        gpxEvidencePoints: [
          ...state.gpxEvidencePoints,
          ...previousPoints.map((point) => ({
            ...point,
            revisionSequence: nextSequence,
            outingId: outing.id,
            recordedAt,
          })),
        ],
      }
      save()
      return updated
    },
    readMissionReplay: async (input) => buildBrowserReplay(state, input),
    readMissionReplayTrackChunk: async (input) => {
      const replay = await buildBrowserReplay(state, input)
      return {
        missionId: replay.missionId,
        selectedTime: replay.selectedTime,
        tracks: replay.tracks,
        trackCursor: replay.trackCursor,
        previousCursor: replay.previousCursor,
        totalTrackCount: replay.totalTrackCount,
        nextCursor: replay.nextCursor,
        progress: replay.progress,
      }
    },
    readMissionReplayObjectChunk: async (input) => {
      const replay = await buildBrowserReplay(state, input)
      return {
        missionId: replay.missionId,
        selectedTime: replay.selectedTime,
        objects: replay.objects,
        totalObjectCount: replay.totalObjectCount,
        objectCursor: replay.objectCursor,
        nextObjectCursor: replay.nextObjectCursor,
        progress: 1,
        summarizedObjectCount: 0,
      }
    },
    readMissionReplayFilterPage: async (input) =>
      buildBrowserReplayFilterPage(state, input),
    cancelMissionReplay: async () => true,
    listSearchAreas: async (missionId) => {
      const normalizedMissionId = normalizeBrowserSearchText(
        missionId, 'Search area mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return state.searchAreas.filter(
        (area) => area.mission_id === normalizedMissionId && area.retired_at === null,
      )
    },
    listSearchAssignments: async (missionId) => {
      const normalizedMissionId = normalizeBrowserSearchText(
        missionId, 'Search assignment mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return state.searchAssignments.filter(
        (assignment) => assignment.mission_id === normalizedMissionId
          && assignment.retired_at === null,
      )
    },
    listSearchPasses: async (missionId) => {
      const normalizedMissionId = normalizeBrowserSearchText(
        missionId, 'Search pass mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return state.searchPasses.filter((pass) => pass.mission_id === normalizedMissionId)
    },
    listSearchOperationPage: async (input) =>
      buildBrowserSearchOperationPage(state, input),
    upsertSearchAssignment: async (input) => {
      const assignmentId = normalizeBrowserOptionalSearchIdentity(
        input.id, 'Search assignment identity',
      )
      const missionId = normalizeBrowserSearchText(
        input.mission_id,
        'Search assignment mission',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const areaId = normalizeBrowserSearchText(
        input.search_area_id,
        'Search assignment area',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const outingId = normalizeBrowserSearchText(
        input.outing_id,
        'Search assignment outing',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const teamId = normalizeBrowserSearchText(
        input.team_id,
        'Search assignment team',
        MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
      )
      const participantIds = normalizeBrowserIds(
        input.participant_ids,
        'Search assignment participant links',
      )
      const notes = normalizeBrowserOptionalSearchText(
        input.notes,
        'Search assignment notes',
        MAX_SEARCH_OPERATION_NOTES_LENGTH,
      )
      const updatedBy = normalizeBrowserOptionalSearchText(
        input.updated_by,
        'Search assignment coordinator',
        MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
      )
      normalizeBrowserOptionalSearchTimestamp(
        input.effective_at, 'Search assignment effective time',
      )
      ensureMissionMutable(missionId, state.missions)
      const area = state.searchAreas.find((entry) => entry.id === areaId)
      if (area?.mission_id !== missionId || area.retired_at !== null || area.status === 'retired') {
        throw new Error('Search assignment requires an active search area in this mission.')
      }
      const outing = state.outings.find((entry) => entry.id === outingId)
      if (outing?.mission_id !== missionId) {
        throw new Error('Search assignment requires an outing in this mission.')
      }
      const existing = assignmentId === null
        ? null
        : state.searchAssignments.find((entry) => entry.id === assignmentId) ?? null
      if (
        existing !== null
        && (existing.search_area_id !== area.id || existing.outing_id !== outing.id)
        && state.searchPasses.some((pass) => pass.assignment_id === existing.id)
      ) {
        throw new Error(
          `Cannot change search assignment scope ${existing.id} after a recorded search pass; create a new assignment.`,
        )
      }
      const timestamp = new Date().toISOString()
      const assignment: SearchAssignment = {
        id: existing?.id ?? assignmentId ?? createId('search-assignment'),
        mission_id: missionId,
        search_area_id: areaId,
        outing_id: outingId,
        team_id: teamId,
        participant_ids_json: JSON.stringify(participantIds),
        notes,
        version_sequence: (existing?.version_sequence ?? 0) + 1,
        updated_by: updatedBy,
        created_at: existing?.created_at ?? timestamp,
        updated_at: timestamp,
        retired_at: null,
      }
      state = { ...state, searchAssignments: upsertByStableId(state.searchAssignments, assignment) }
      save()
      return assignment
    },
    upsertSearchPass: async (input) => {
      const passId = normalizeBrowserOptionalSearchIdentity(input.id, 'Search pass identity')
      const missionId = normalizeBrowserSearchText(
        input.mission_id,
        'Search pass mission',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const areaId = normalizeBrowserSearchText(
        input.search_area_id,
        'Search pass area',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const assignmentId = normalizeBrowserSearchText(
        input.assignment_id,
        'Search pass assignment',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      const outcome = normalizeBrowserSearchPassOutcome(input.outcome)
      const startedAt = normalizeHarnessSearchPassBoundary(input.started_at, 'start')
      const endedAt = input.ended_at == null
        ? null
        : normalizeHarnessSearchPassBoundary(input.ended_at, 'end')
      const notes = normalizeBrowserOptionalSearchText(
        input.notes,
        'Search pass notes',
        MAX_SEARCH_OPERATION_NOTES_LENGTH,
      )
      const coordinatorName = normalizeBrowserSearchText(
        input.coordinator_name,
        'Search pass coordinator',
        MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
      )
      const advisoryCoverage = input.advisory_coverage_json == null
        ? undefined
        : normalizeBrowserOptionalJsonText(
          input.advisory_coverage_json,
          'Search pass advisory coverage',
          MAX_SEARCH_ADVISORY_COVERAGE_LENGTH,
        )
      const participantIds = normalizeBrowserOptionalIds(
        input.participant_ids, 'Search pass participant links',
      )
      const clueIds = normalizeBrowserOptionalIds(input.clue_ids, 'Search pass clue links')
      const trackEvidenceIds = normalizeBrowserOptionalIds(
        input.track_evidence_ids, 'Search pass track links',
      )
      ensureMissionMutable(missionId, state.missions)
      const mission = requireMission(missionId, state.missions)
      const area = state.searchAreas.find((entry) => entry.id === areaId)
      const assignment = state.searchAssignments.find((entry) => entry.id === assignmentId)
      if (area?.mission_id !== missionId || area.retired_at !== null || area.status === 'retired') {
        throw new Error('Search pass requires an active search area in this mission.')
      }
      if (assignment?.mission_id !== missionId || assignment.search_area_id !== area.id
        || assignment.retired_at !== null) {
        throw new Error('Search pass requires an active matching assignment.')
      }
      const outing = state.outings.find((entry) => entry.id === assignment.outing_id)
      if (outing?.mission_id !== missionId) {
        throw new Error('Search pass assignment outing is not in this mission.')
      }
      const existing = passId === null
        ? null
        : state.searchPasses.find((entry) => entry.id === passId) ?? null
      const timestamp = new Date().toISOString()
      if (endedAt !== null && endedAt < startedAt) {
        throw new Error('Search pass end time cannot precede its start time.')
      }
      assertHarnessSearchPassWindow({ mission, outing, startedAt, endedAt, currentTime: timestamp })
      if (endedAt === null) {
        throw new Error('A coordinator-declared search pass outcome requires an explicit pass end time.')
      }
      const pass: SearchPass = {
        id: existing?.id ?? passId ?? createId('search-pass'),
        mission_id: missionId,
        search_area_id: areaId,
        assignment_id: assignmentId,
        started_at: startedAt,
        ended_at: endedAt,
        outcome,
        notes,
        coordinator_name: coordinatorName,
        advisory_coverage_json: advisoryCoverage === undefined
          ? existing?.advisory_coverage_json ?? null
          : advisoryCoverage,
        version_sequence: (existing?.version_sequence ?? 0) + 1,
        created_at: existing?.created_at ?? timestamp,
        updated_at: timestamp,
        participant_ids: participantIds ?? existing?.participant_ids ?? [],
        clue_ids: clueIds ?? existing?.clue_ids ?? [],
        track_evidence_ids: trackEvidenceIds ?? existing?.track_evidence_ids ?? [],
      }
      state = { ...state, searchPasses: upsertByStableId(state.searchPasses, pass) }
      save()
      return pass
    },
  }

  /** Holds every change to a closed search for two admins, as the desktop app does. */
  const gated: Record<string, unknown> = {}
  for (const name of APPROVABLE_METHODS) {
    // Asks for its own, single signature.
    if (name === 'acknowledgeIngestEvidenceLoss') continue
    // Ask for theirs only once the change is known to be possible.
    if (name === 'confirmBreadcrumbRemoval' || name === 'restoreBreadcrumbRemoval') continue
    const method = store[name as keyof BrowserHarnessStore] as ((...input: unknown[]) => Promise<unknown>) | undefined
    if (method === undefined) continue
    gated[name] = async (...input: unknown[]) => {
      const fields = (typeof input[0] === 'object' && input[0] !== null ? input[0] : {}) as Record<string, unknown>
      const ids = [input[0], fields.id, fields.import_id, fields.importId]
      const item = [
        ...state.markers, ...state.drawings, ...state.helicopters, ...state.gpxImports,
        ...state.searchAreas, ...state.searchAssignments, ...state.searchPasses,
      ].find(({ id }) => ids.includes(id))
      // The saved record says which search it belongs to, whatever the request claims.
      const mission = findMission(String(item?.mission_id ?? fields.mission_id ?? ''), state.missions)
      if (mission?.status === 'finished') {
        recordApproval(name, mission, null, input)
      }
      return method(...input)
    }
  }
  browserAdminAccess.readLostHistory = (missionId) => ({
    missionName: findMission(missionId, state.missions)?.name ?? '', gaps: listBrowserLostHistory(missionId, state),
  })
  browserHarnessStore = withAdminApproval({ ...store, ...gated })
  return browserHarnessStore
}

/** The unfinished downloads of one synthetic search, as the desktop app lists them. */
function listBrowserLostHistory(missionId: string, state: BrowserHarnessState): readonly LostHistoryGap[] {
  return state.participantBackfillCheckpoints
    .filter((checkpoint) => checkpoint.mission_id === missionId && checkpoint.completed === 0)
    .map((checkpoint) => ({
      deviceId: checkpoint.traccar_device_id,
      deviceName: state.devices.find((device) => device.mission_id === missionId && device.device_id === checkpoint.traccar_device_id)?.name ?? null,
      missingFrom: checkpoint.reconciled_until, missingTo: checkpoint.window_to, savedPositions: 0,
    }))
}

/** The permanent warning, in the shape Review reads. */
function readBrowserLostHistory(missionId: string, state: BrowserHarnessState): Pick<MissionReviewReadResult, 'lostHistory'> {
  const lostHistory = findMission(missionId, state.missions)?.lost_history
  return lostHistory === undefined ? {} : { lostHistory }
}

/** Synthetic admins for browser tests. None exist until a test sets them up. */
export const browserAdminAccess = createBrowserAdminAccess()

/** Who approved this exact request, in the shape the desktop app records, or a request to approve it. */
function requireBrowserApproval(name: string, mission: Mission, reason: string | null, input: unknown, needed = 2) {
  const approval = browserAdminAccess.requireApproval(name, [`Search: ${mission.name}`], reason, JSON.stringify([name, input]), needed)
  return {
    admin_name: approval.approvedBy[0]!, reason: approval.reason, approval_rule: needed === 1 ? 'one_admin' : 'two_admins',
    approval_id: approval.approvalId, approvals: approval.approvedBy.map((admin_name) => ({ admin_name })),
  }
}

export function readBrowserHarnessState(): BrowserHarnessState {
  return readHarnessState()
}

export function resetBrowserHarnessStore(clearStorage = true): void {
  browserHarnessStore = null

  if (clearStorage && typeof window !== 'undefined') {
    window.sessionStorage.removeItem(BROWSER_HARNESS_STORAGE_KEY)
  }
}

/** Builds one validated browser-harness position without persisting intermediate state. */
function createBrowserHarnessPosition(input: AddPositionInput): Position {
  return {
    id: createId('position'),
    mission_id: input.mission_id,
    device_id: input.device_id,
    source_position_id: input.source_position_id ?? null,
    name: input.name ?? null,
    lat: input.lat,
    lon: input.lon,
    altitude: input.altitude ?? null,
    speed: input.speed ?? null,
    battery: input.battery ?? null,
    accuracy: input.accuracy ?? null,
    source: input.source ?? null,
    timestamp: input.timestamp ?? new Date().toISOString(),
    data_origin: input.data_origin ?? 'live',
    received_at: new Date().toISOString(),
    timestamp_source: input.timestamp_source ?? null,
  }
}

function compareBrowserHarnessPositions(left: Position, right: Position): number {
  return (
    left.timestamp.localeCompare(right.timestamp) ||
    left.device_id.localeCompare(right.device_id) ||
    (left.source_position_id ?? left.id).localeCompare(
      right.source_position_id ?? right.id,
    ) ||
    left.id.localeCompare(right.id)
  )
}

type BrowserGpxProjectionCursor = Pick<GpxTrackImport, 'display_name' | 'imported_at' | 'id'>

/** Removes retained GPX source bytes from the renderer projection boundary. */
function stripBrowserGpxRetainedBytes(entry: GpxTrackImport): GpxTrackImport {
  const { source_bytes_base64: retainedBytes, ...projection } = entry
  void retainedBytes
  return projection
}

/** Orders browser-validation GPX projections by the same stable fields encoded in its cursor. */
function compareBrowserGpxProjectionOrder(
  left: BrowserGpxProjectionCursor,
  right: BrowserGpxProjectionCursor,
): number {
  return left.display_name.localeCompare(right.display_name)
    || left.imported_at.localeCompare(right.imported_at)
    || left.id.localeCompare(right.id)
}

/** Encodes one opaque browser-validation GPX keyset cursor with its mission context. */
function encodeBrowserGpxProjectionCursor(
  missionId: string,
  entry: BrowserGpxProjectionCursor,
): string {
  return encodeURIComponent(JSON.stringify({
    v: 2,
    kind: 'imports',
    contextId: missionId,
    displayName: entry.display_name,
    importedAt: entry.imported_at,
    id: entry.id,
  }))
}

/** Decodes one bounded browser-validation GPX keyset cursor. */
function decodeBrowserGpxProjectionCursor(
  value: string | undefined,
  expectedMissionId: string,
): BrowserGpxProjectionCursor | null {
  if (value === undefined) return null
  if (value.length < 1 || value.length > 4_000) {
    throw new Error('Browser GPX projection cursor is invalid.')
  }
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as Readonly<Record<string, unknown>>
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || parsed.v !== 2 || parsed.kind !== 'imports'
      || parsed.contextId !== expectedMissionId
      || !isBoundedBrowserGpxCursorText(parsed.displayName, true)
      || !isBoundedBrowserGpxCursorText(parsed.importedAt, false, 100)
      || !isBoundedBrowserGpxCursorText(parsed.id, false)) {
      throw new Error('invalid shape')
    }
    return {
      display_name: parsed.displayName,
      imported_at: parsed.importedAt,
      id: parsed.id,
    }
  } catch {
    throw new Error('Browser GPX projection cursor is invalid.')
  }
}

/** Normalizes the mission identity bound into a browser GPX cursor. */
function normalizeBrowserGpxProjectionContext(value: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 1_000) {
    throw new Error('Browser GPX projection mission identifier is invalid.')
  }
  return value.trim()
}

/** Checks decoded browser cursor text before using it as a keyset boundary. */
function isBoundedBrowserGpxCursorText(
  value: unknown,
  allowEmpty: boolean,
  maximumLength = 1_000,
): value is string {
  return typeof value === 'string'
    && value.length <= maximumLength
    && (allowEmpty || value.length > 0)
}

/** Preflights the browser harness with the packaged Replay envelope contract. */
function normalizeBrowserReplayInput(input: MissionReplayReadInput): {
  readonly missionId: string
  readonly selectedTime: string
  readonly timezone: typeof REPLAY_TIMEZONE
} {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Mission replay input is invalid.')
  }
  if (typeof input.missionId !== 'string'
    || input.missionId.length < 1 || input.missionId.length > 200) {
    throw new Error('Mission replay mission ID is invalid.')
  }
  if (typeof input.selectedTime !== 'string'
    || input.selectedTime.length < 1
    || input.selectedTime.length > MAX_REPLAY_SELECTED_TIME_LENGTH
    || input.selectedTime !== input.selectedTime.trim()) {
    throw new Error('Mission replay selected time is invalid.')
  }
  let selectedTime: string
  try {
    selectedTime = normalizeTrackingIsoTimestamp(input.selectedTime, 'Mission replay selected time')
  } catch {
    throw new Error('Mission replay selected time is invalid.')
  }
  const timezone = input.timezone ?? REPLAY_TIMEZONE
  if (timezone !== REPLAY_TIMEZONE) {
    throw new Error('Mission replay timezone is invalid.')
  }
  return { missionId: input.missionId, selectedTime, timezone }
}

/** Returns one bounded searchable Search Operations page with production-shaped projections. */
export function buildBrowserSearchOperationPage(
  state: BrowserHarnessState,
  input: {
    readonly missionId: string
    readonly kind: SearchOperationPageKind
    readonly search?: string
    readonly cursor?: string
    readonly limit?: number
  },
): SearchOperationPage {
  const missionId = normalizeBrowserSearchText(
    input.missionId, 'Search Operations page mission', MAX_SEARCH_OPERATION_ID_LENGTH,
  )
  if (!['areas', 'assignments', 'outings', 'passes'].includes(input.kind)) {
    throw new Error('Search Operations page kind is invalid.')
  }
  const search = normalizeBrowserOptionalSearchText(
    input.search ?? '', 'Search Operations page search', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  ) ?? ''
  const limit = input.limit ?? 25
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('Search Operations page limit must be between 1 and 50.')
  }
  const generation = browserSearchOperationGeneration(state, missionId)
  const cursor = decodeBrowserSearchOperationCursor(input.cursor, {
    missionId, kind: input.kind, search, generation,
  })
  const loweredSearch = search.toLocaleLowerCase('en-IE')
  const rows = browserSearchOperationRows(state, missionId, input.kind)
    .filter((row) => row.searchText.toLocaleLowerCase('en-IE').includes(loweredSearch))
    .sort((left, right) => left.orderValue.localeCompare(right.orderValue)
      || left.id.localeCompare(right.id))
  const eligible = cursor === null ? rows : rows.filter((row) =>
    row.orderValue > cursor.orderValue
    || (row.orderValue === cursor.orderValue && row.id > cursor.id))
  const visible = eligible.slice(0, limit)
  const last = visible.at(-1)
  return {
    kind: input.kind,
    search,
    generation,
    entries: visible.map((row) => row.projection),
    totalCount: rows.length,
    nextCursor: eligible.length <= limit || last === undefined
      ? null
      : encodeBrowserBase64Url(JSON.stringify({
          v: 3, missionId, kind: input.kind, search, generation,
          orderValue: last.orderValue, id: last.id,
        })),
  }
}

/** Produces bounded browser projections and deterministic search/order keys. */
function browserSearchOperationRows(
  state: BrowserHarnessState,
  missionId: string,
  kind: SearchOperationPageKind,
): readonly {
  readonly id: string
  readonly orderValue: string
  readonly searchText: string
  readonly projection: SearchOperationPage['entries'][number]
}[] {
  if (kind === 'areas') return state.searchAreas
    .filter((area) => area.mission_id === missionId && area.retired_at === null)
    .map((area) => ({
      id: area.id, orderValue: area.name, searchText: `${area.name} ${area.id}`,
      projection: {
        id: area.id, mission_id: area.mission_id, name: area.name, status: area.status,
        version_sequence: area.version_sequence, updated_by: area.updated_by,
        created_at: area.created_at, updated_at: area.updated_at,
        retired_at: area.retired_at, geometry_available: true,
      },
    }))
  if (kind === 'assignments') return state.searchAssignments
    .filter((assignment) => assignment.mission_id === missionId && assignment.retired_at === null)
    .map((assignment) => ({
      id: assignment.id, orderValue: assignment.created_at,
      searchText: `${assignment.id} ${assignment.team_id} ${assignment.search_area_id} ${assignment.outing_id} ${assignment.updated_by ?? ''}`,
      projection: {
        id: assignment.id, mission_id: assignment.mission_id,
        search_area_id: assignment.search_area_id, outing_id: assignment.outing_id,
        team_id: assignment.team_id, version_sequence: assignment.version_sequence,
        updated_by: assignment.updated_by, created_at: assignment.created_at,
        updated_at: assignment.updated_at, retired_at: assignment.retired_at,
      },
    }))
  if (kind === 'outings') return state.outings
    .filter((outing) => outing.mission_id === missionId)
    .map((outing) => ({
      id: outing.id, orderValue: outing.started_at,
      searchText: `${outing.id} ${outing.label}`, projection: outing,
    }))
  return state.searchPasses.filter((pass) => pass.mission_id === missionId).map((pass) => ({
    id: pass.id, orderValue: pass.started_at,
    searchText: `${pass.id} ${pass.search_area_id} ${pass.assignment_id} ${pass.coordinator_name} ${pass.outcome} ${pass.notes ?? ''}`,
    projection: {
      id: pass.id, mission_id: pass.mission_id, search_area_id: pass.search_area_id,
      assignment_id: pass.assignment_id, started_at: pass.started_at,
      ended_at: pass.ended_at, outcome: pass.outcome,
      coordinator_name: pass.coordinator_name, version_sequence: pass.version_sequence,
      created_at: pass.created_at, updated_at: pass.updated_at,
      participant_count: pass.participant_ids?.length ?? 0,
      clue_count: pass.clue_ids?.length ?? 0,
      track_evidence_count: pass.track_evidence_ids?.length ?? 0,
    },
  }))
}

/** Decodes one browser Search Operations keyset cursor with context binding. */
function decodeBrowserSearchOperationCursor(
  value: string | undefined,
  context: {
    readonly missionId: string
    readonly kind: string
    readonly search: string
    readonly generation: number
  },
): { readonly orderValue: string; readonly id: string } | null {
  if (value === undefined || value === '') return null
  if (typeof value !== 'string' || value.length > 2_000) {
    throw new Error('Search Operations page cursor is invalid.')
  }
  try {
    const parsed = JSON.parse(decodeBrowserBase64Url(value)) as Record<string, unknown>
    if (parsed.v !== 3 || parsed.missionId !== context.missionId
      || parsed.kind !== context.kind || parsed.search !== context.search
      || !Number.isSafeInteger(parsed.generation) || Number(parsed.generation) < 0
      || typeof parsed.orderValue !== 'string' || parsed.orderValue.length > 200
      || typeof parsed.id !== 'string' || parsed.id.length < 1 || parsed.id.length > 200) {
      throw new Error('invalid')
    }
    if (parsed.generation !== context.generation) {
      throw new Error('changed')
    }
    return { orderValue: parsed.orderValue, id: parsed.id }
  } catch (error) {
    if (error instanceof Error && error.message === 'changed') {
      throw new Error('Search Operations page changed; return to the first page.')
    }
    throw new Error('Search Operations page cursor is invalid.')
  }
}

/** Derives a monotonic browser-validation generation for retained Search Operations state. */
function browserSearchOperationGeneration(state: BrowserHarnessState, missionId: string): number {
  const eventCount = state.missionEvents.filter((event) =>
    event.mission_id === missionId && event.event_type.startsWith('outing_')).length
  const versionTotal = [...state.searchAreas, ...state.searchAssignments, ...state.searchPasses]
    .filter((entry) => entry.mission_id === missionId)
    .reduce((total, entry) => total + entry.version_sequence, 0)
  return eventCount + versionTotal
}

/** Keep closed retirement gaps out of both browser Replay tracks and outing filters. */
function browserReplayGpxIds(state: BrowserHarnessState, missionId: string, selectedTime: string): Set<string> {
  const ids = new Set(state.gpxImports
    .filter((entry) => entry.mission_id === missionId && (entry.retired_at == null || entry.retired_at > selectedTime))
    .map((entry) => entry.id))
  for (const event of state.missionEvents) {
    if (event.mission_id !== missionId || event.event_type !== 'gpx_import_restored'
      || event.timestamp <= selectedTime || event.details_json === null) continue
    const details = JSON.parse(event.details_json) as { previous_retired_at: string; gpx_import_id: string }
    if (details.previous_retired_at <= selectedTime) ids.delete(details.gpx_import_id)
  }
  return ids
}

/** Reads every eligible browser-harness outing identity known at the selected time. */
function readBrowserEligibleReplayOutingIds(
  state: BrowserHarnessState,
  missionId: string,
  selectedTime: string,
): readonly string[] {
  const missionImportIds = browserReplayGpxIds(state, missionId, selectedTime)
  const latestRevision = new Map<string, number>()
  for (const point of state.gpxEvidencePoints) {
    if (missionImportIds.has(point.importId) && point.recordedAt <= selectedTime) {
      latestRevision.set(
        point.importId,
        Math.max(latestRevision.get(point.importId) ?? 0, point.revisionSequence),
      )
    }
  }
  return [...new Set(state.gpxEvidencePoints
    .filter((point) => missionImportIds.has(point.importId)
      && point.revisionSequence === latestRevision.get(point.importId)
      && point.recordedAt <= selectedTime && point.outingId != null)
    .map((point) => point.outingId as string))].sort()
}

/** Reads one bounded searchable Replay outing-choice page in browser validation. */
export function buildBrowserReplayFilterPage(
  state: BrowserHarnessState,
  input: MissionReplayReadInput & {
    readonly filterKind: 'outing'
    readonly filterSearch?: string
    readonly filterCursor?: string
    readonly filterLimit?: number
  },
): MissionReplayFilterPage {
  const envelope = normalizeBrowserReplayInput(input)
  if (input.filterKind !== 'outing') throw new Error('Mission replay filter kind is invalid.')
  const search = normalizeBrowserOptionalSearchText(
    input.filterSearch ?? '', 'Mission replay filter search', 120,
  ) ?? ''
  const limit = input.filterLimit ?? MAX_REPLAY_FILTER_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPLAY_FILTER_PAGE_LIMIT) {
    throw new Error('Mission replay filter page limit must be between 1 and 100.')
  }
  const allEntries = readBrowserEligibleReplayOutingIds(
    state, envelope.missionId, envelope.selectedTime,
  ).filter((outingId) => outingId.toLocaleLowerCase('en-IE')
    .includes(search.toLocaleLowerCase('en-IE')))
  const cursor = decodeBrowserReplayFilterCursor(input.filterCursor, {
    missionId: envelope.missionId,
    selectedTime: envelope.selectedTime,
    search,
  })
  const eligible = cursor === null
    ? allEntries
    : allEntries.filter((outingId) => outingId > cursor.lastId)
  const entries = eligible.slice(0, limit)
  const lastId = entries.at(-1)
  return {
    filterKind: 'outing', search, entries, totalCount: allEntries.length,
    nextCursor: eligible.length <= limit || lastId === undefined
      ? null
      : encodeBrowserBase64Url(JSON.stringify({
          v: 1, missionId: envelope.missionId, selectedTime: envelope.selectedTime,
          filterKind: 'outing', search, lastId,
        })),
  }
}

/** Decodes one context-bound browser Replay filter cursor. */
function decodeBrowserReplayFilterCursor(
  value: string | undefined,
  context: { readonly missionId: string; readonly selectedTime: string; readonly search: string },
): { readonly lastId: string } | null {
  if (value === undefined || value === '') return null
  if (typeof value !== 'string' || value.length > 2_000) {
    throw new Error('Mission replay filter cursor is invalid.')
  }
  try {
    const parsed = JSON.parse(decodeBrowserBase64Url(value)) as Record<string, unknown>
    if (parsed.v !== 1 || parsed.missionId !== context.missionId
      || parsed.selectedTime !== context.selectedTime || parsed.filterKind !== 'outing'
      || parsed.search !== context.search || typeof parsed.lastId !== 'string'
      || parsed.lastId.length < 1 || parsed.lastId.length > 200) throw new Error('invalid')
    return { lastId: parsed.lastId }
  } catch {
    throw new Error('Mission replay filter cursor is invalid.')
  }
}

/** Uses the production replay port with explicit harness completeness limits. */
export async function buildBrowserReplay(
  state: BrowserHarnessState,
  input: MissionReplayReadInput,
): Promise<MissionReplayReadResult> {
  const envelope = normalizeBrowserReplayInput(input)
  if (Date.parse(envelope.selectedTime) > Date.now()) {
    throw new Error('Mission replay selected time cannot be in the future.')
  }
  const { missionId, selectedTime, timezone } = envelope
  if (!Number.isInteger(input.trackLimit) || input.trackLimit < 1
    || input.trackLimit > MAX_REPLAY_TRACK_LIMIT) {
    throw new Error(`Mission replay track limit must be between 1 and ${MAX_REPLAY_TRACK_LIMIT}.`)
  }
  const objectLimit = input.objectLimit ?? MAX_REPLAY_OBJECT_LIMIT
  if (!Number.isInteger(objectLimit) || objectLimit < 1 || objectLimit > MAX_REPLAY_OBJECT_LIMIT) {
    throw new Error(`Mission replay object limit must be between 1 and ${MAX_REPLAY_OBJECT_LIMIT}.`)
  }
  const deviceFilterIds = normalizeBrowserReplayFilterIds(input.deviceIds, 'device')
  const outingFilterIds = normalizeBrowserReplayFilterIds(input.outingIds, 'outing')
  const cursor = decodeBrowserReplayTrackCursor(input.cursor)
  const offset = cursor?.direction === 'before'
    ? Math.max(0, cursor.offset - input.trackLimit)
    : cursor?.offset ?? 0
  const objectCursor = decodeBrowserReplayObjectCursor(input.objectCursor)
  const objectOffset = objectCursor?.offset ?? 0
  const removedByThen = readBrowserRemovedPositionIds(state.missionEvents, missionId, selectedTime)
  const removedNow = readBrowserRemovedPositionIds(state.missionEvents, missionId)
  const positionTracks = state.positions
    .filter((position) =>
      position.mission_id === missionId
      && position.timestamp_source === 'fix'
      && position.received_at != null
      && position.received_at <= selectedTime
      && position.timestamp <= selectedTime
      && (deviceFilterIds === null || deviceFilterIds.includes(position.device_id)),
    )
    .map((position) => ({
      evidence_id: position.source_position_id ?? position.id,
      source_type: 'traccar_fix' as const,
      track_id: position.device_id,
      effective_at: position.timestamp,
      recorded_at: position.received_at!,
      lat: position.lat,
      lon: position.lon,
      elevation: position.altitude,
      accuracy: position.accuracy,
      time_authority: 'fixTime' as const,
      completeness: 'complete' as const,
      ...(removedByThen.has(position.id) ? { map_removal: 'removed' as const }
        : removedNow.has(position.id) ? { map_removal: 'later' as const } : {}),
      sourceOrder: 0 as const,
      stableOrder: position.id,
    }))
  if (cursor !== null && (cursor.replayGeneration !== (input.replayGeneration ?? 0)
    || cursor.eligiblePositionCount !== positionTracks.length)) {
    throw new Error('Mission replay evidence changed while paging. Re-seek the selected time.')
  }
  const missionImportIds = browserReplayGpxIds(state, missionId, selectedTime)
  const eligibleRevisionByImport = new Map<string, number>()
  for (const point of state.gpxEvidencePoints) {
    if (missionImportIds.has(point.importId) && point.recordedAt <= selectedTime) {
      eligibleRevisionByImport.set(
        point.importId,
        Math.max(eligibleRevisionByImport.get(point.importId) ?? 0, point.revisionSequence),
      )
    }
  }
  const eligibleGpxPoints = state.gpxEvidencePoints.filter((point) =>
    missionImportIds.has(point.importId)
    && point.revisionSequence === eligibleRevisionByImport.get(point.importId)
    && point.recordedAt <= selectedTime,
  )
  const eligibleOutingByImport = new Map<string, string | null>()
  for (const point of eligibleGpxPoints) {
    eligibleOutingByImport.set(point.importId, point.outingId ?? null)
  }
  /** Mirrors the production display-only outing filter inside browser validation. */
  const isSelectedGpxImport = (importId: string) => {
    const outingId = eligibleOutingByImport.get(importId) ?? null
    return outingFilterIds === null || (outingId !== null && outingFilterIds.includes(outingId))
  }
  const gpxTracks = eligibleGpxPoints
    .filter((point) => {
      return point.timestamp !== null && point.timestamp <= selectedTime
        && isSelectedGpxImport(point.importId)
    })
    .map((point) => ({
      evidence_id: `${point.importId}:${point.revisionSequence}:${point.segmentIndex}:${point.pointIndex}`,
      source_type: 'gpx_point' as const,
      track_id: point.importId,
      effective_at: point.timestamp!,
      recorded_at: point.recordedAt,
      lat: point.lat,
      lon: point.lon,
      elevation: point.elevation,
      accuracy: null,
      time_authority: 'gpx_source_time' as const,
      completeness: 'complete' as const,
      sourceOrder: 1 as const,
      stableOrder: `${point.importId}:${String(point.segmentIndex).padStart(8, '0')}:${String(point.pointIndex).padStart(8, '0')}`,
    }))
  const allTracks = [...positionTracks, ...gpxTracks].sort((left, right) =>
    left.effective_at.localeCompare(right.effective_at)
    || left.recorded_at.localeCompare(right.recorded_at)
    || left.sourceOrder - right.sourceOrder
    || left.stableOrder.localeCompare(right.stableOrder)
    || left.evidence_id.localeCompare(right.evidence_id),
  )
  const normalizedReplayContext = {
    missionId,
    selectedTime,
    deviceIds: deviceFilterIds,
    outingIds: outingFilterIds,
    timezone,
    replayGeneration: input.replayGeneration ?? 0,
  }
  if (cursor !== null && cursor.eligibleTrackCount !== allTracks.length) {
    throw new Error('Mission replay evidence changed while paging. Re-seek the selected time.')
  }
  const trackContextHash = await browserReplayCursorContextHash(
    'track', normalizedReplayContext, allTracks.length,
  )
  if (cursor !== null && cursor.contextHash !== trackContextHash) {
    throw new Error('Mission replay cursor context does not match this request.')
  }
  if (objectCursor !== null && (objectCursor.replayGeneration
    !== normalizedReplayContext.replayGeneration || objectCursor.eligibleObjectCount !== 0)) {
    throw new Error('Mission replay evidence changed while paging. Re-seek the selected time.')
  }
  const objectContextHash = objectCursor === null ? null : await browserReplayCursorContextHash(
    'object', normalizedReplayContext, 0,
  )
  if (objectCursor !== null && objectCursor.contextHash !== objectContextHash) {
    throw new Error('Mission replay object cursor context does not match this request.')
  }
  const pageTracks = allTracks.slice(offset, offset + input.trackLimit)
  const tracks = pageTracks.map(projectBrowserReplayTrack)
  const nextOffset = offset + pageTracks.length
  const eligiblePositionCount = positionTracks.length
  const staticGpxPointCount = eligibleGpxPoints.filter((point) =>
    point.timestamp === null && isSelectedGpxImport(point.importId)).length
  const hasPositionGap = eligibleGpxPoints.some(point => point.positionGap && isSelectedGpxImport(point.importId))
    // Older harness snapshots stored this information only on the latest import.
    || state.gpxImports.some(entry => missionImportIds.has(entry.id)
      && eligibleRevisionByImport.get(entry.id) === entry.revision_sequence
      && isSelectedGpxImport(entry.id) && hasGpxPositionGap(entry))
  const staticGpxEvidence = state.gpxImports
    .filter((entry) => missionImportIds.has(entry.id)
      && (outingFilterIds === null
        || isSelectedGpxImport(entry.id)))
    .flatMap((entry) => {
      const revisionSequence = eligibleRevisionByImport.get(entry.id)
      if (revisionSequence === undefined) return []
      const staticPoints = eligibleGpxPoints.filter((point) =>
        point.importId === entry.id
        && point.revisionSequence === revisionSequence
        && point.timestamp === null)
      const firstStaticPoint = staticPoints[0]
      if (firstStaticPoint === undefined) return []
      return [{
        import_id: entry.id,
        revision_sequence: revisionSequence,
        source_path: entry.source_path,
        file_name: entry.file_name,
        display_name: entry.display_name,
        content_sha256: entry.content_sha256 ?? null,
        timing_class: entry.timing_class ?? 'undated' as const,
        outing_id: eligibleOutingByImport.get(entry.id) ?? null,
        completeness: entry.content_sha256 == null ? 'legacy_baseline' as const : 'complete' as const,
        recorded_at: firstStaticPoint.recordedAt,
        static_point_count: staticPoints.length,
        rejection_count: 0,
      }]
    })
  const allAvailableOutingIds = readBrowserEligibleReplayOutingIds(
    state, missionId, selectedTime,
  )
  const missionState = readBrowserReplayLifecycle(state.missionEvents, missionId, selectedTime)
  const availableOutingIds = allAvailableOutingIds.slice(0, MAX_REPLAY_FILTER_PAGE_LIMIT)
  const availableOutingNextCursor = allAvailableOutingIds.length <= availableOutingIds.length
    ? null
    : encodeBrowserBase64Url(JSON.stringify({
        v: 1, missionId, selectedTime, filterKind: 'outing', search: '',
        lastId: availableOutingIds.at(-1),
      }))
  return {
    missionId,
    selectedTime,
    timezone,
    objects: [],
    totalObjectCount: 0,
    objectTypeCounts: {},
    objectCursor: String(objectOffset),
    nextObjectCursor: null,
    missionLifecycle: missionState.lifecycle,
    tracks,
    trackCursor: String(offset),
    previousCursor: offset === 0 || pageTracks.length === 0 ? null : encodeBrowserReplayTrackCursor(
      'before', offset, pageTracks[0]!, normalizedReplayContext,
      eligiblePositionCount, allTracks.length, trackContextHash,
    ),
    totalTrackCount: allTracks.length,
    staticGpxPointCount,
    availableDeviceIds: [...new Set(state.positions
      .filter((position) => position.mission_id === missionId
        && position.timestamp_source === 'fix'
        && position.received_at != null
        && position.timestamp <= selectedTime
        && position.received_at <= selectedTime)
      .map((position) => position.device_id))].sort(),
    availableOutingIds,
    availableOutingTotalCount: allAvailableOutingIds.length,
    availableOutingNextCursor,
    deviceFilterIds: deviceFilterIds ?? [],
    outingFilterIds: outingFilterIds ?? [],
    staticGpxEvidence,
    nextCursor: nextOffset < allTracks.length && pageTracks.length > 0
      ? encodeBrowserReplayTrackCursor(
          'after', nextOffset, pageTracks.at(-1)!, normalizedReplayContext,
          eligiblePositionCount, allTracks.length, trackContextHash,
        )
      : null,
    progress: allTracks.length === 0 ? 1 : nextOffset / allTracks.length,
    limitations: [
      {
        code: 'browser_harness_version_history_unavailable',
        message: 'Browser validation cannot claim historical mutable-object versions from operational SQLite.',
      },
      ...missionState.limitations,
      ...(hasPositionGap ? [{
        code: 'gpx_position_gap',
        message: 'GPX gaps. Points with no fix or invalid coordinates were excluded. Do not assume the ground between positions was searched.',
      }] : []),
      ...(staticGpxPointCount === 0 ? [] : [{
        code: 'undated_gpx_static',
        message: 'Undated GPX points remain static and are excluded from precise replay placement.',
        count: staticGpxPointCount,
      }]),
      ...(availableOutingNextCursor === null ? [] : [{
        code: 'outing_filter_choices_paged',
        message: 'Additional eligible GPX outings are available through bounded filter-choice pages.',
        count: allAvailableOutingIds.length - availableOutingIds.length,
      }]),
    ],
  }
}

/** Reconstructs the lifecycle with the packaged rules. Harness events are kept in save order. */
function readBrowserReplayLifecycle(
  events: readonly HarnessMissionEvent[],
  missionId: string,
  selectedTime: string,
): {
  readonly lifecycle: Exclude<MissionReplayReadResult['missionLifecycle'], undefined>
  readonly limitations: MissionReplayReadResult['limitations']
} {
  const lifecycleEvents = events
    .filter((event) => event.mission_id === missionId && REPLAY_LIFECYCLE_EVENT_TYPES.includes(event.event_type))
    .map((event) => ({ ...event, recorded_at: event.recorded_at ?? event.timestamp,
      recording_completeness: event.recorded_at === undefined ? 'legacy_baseline' : 'complete' }))
  const { event, states, reversals } = reconstructReplayLifecycle(lifecycleEvents, selectedTime)
  return {
    limitations: reversals.length === 0 ? [] : [createClockReversalLimitation(lifecycleEvents, reversals)],
    lifecycle: event === null ? null : {
      id: event.id, event_type: event.event_type, timestamp: event.timestamp, details_json: event.details_json,
      ...(states.length === 1 ? { state: states[0]! } : { state: 'uncertain', possible_states: states }),
    },
  }
}

type BrowserReplayOrderRow = {
  readonly effective_at: string
  readonly recorded_at: string
  readonly sourceOrder: 0 | 1
  readonly stableOrder: string
}

function projectBrowserReplayTrack(
  row: MissionReplayReadResult['tracks'][number] & BrowserReplayOrderRow,
): MissionReplayReadResult['tracks'][number] {
  return {
    evidence_id: row.evidence_id,
    source_type: row.source_type,
    track_id: row.track_id,
    effective_at: row.effective_at,
    recorded_at: row.recorded_at,
    lat: row.lat,
    lon: row.lon,
    elevation: row.elevation,
    accuracy: row.accuracy,
    time_authority: row.time_authority,
    completeness: row.completeness,
    ...(row.map_removal === undefined ? {} : { map_removal: row.map_removal }),
  }
}

type BrowserReplayCursorContext = {
  readonly missionId: string
  readonly selectedTime: string
  readonly deviceIds: readonly string[] | null
  readonly outingIds: readonly string[] | null
  readonly timezone: string
  readonly replayGeneration: number
}

/** Encodes the same opaque v4 replay-cursor envelope used by packaged Electron. */
function encodeBrowserReplayTrackCursor(
  direction: 'after' | 'before',
  offset: number,
  row: BrowserReplayOrderRow,
  context: BrowserReplayCursorContext,
  eligiblePositionCount: number,
  eligibleTrackCount: number,
  contextHash: string,
): string {
  return encodeBrowserBase64Url(JSON.stringify({
    v: 4,
    kind: 'track',
    direction,
    offset,
    replayGeneration: context.replayGeneration,
    eligiblePositionCount,
    eligibleTrackCount,
    contextHash,
    key: [row.effective_at, row.recorded_at, row.sourceOrder, row.stableOrder],
  }))
}

/** Decodes and validates one production-compatible browser replay cursor. */
function decodeBrowserReplayTrackCursor(value: string | null | undefined): {
  readonly direction: 'after' | 'before'
  readonly offset: number
  readonly replayGeneration: number
  readonly eligiblePositionCount: number
  readonly eligibleTrackCount: number
  readonly contextHash: string
  readonly key: readonly [string, string, 0 | 1, string]
} | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 2_000 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('Mission replay cursor is invalid.')
  }
  try {
    const parsed = JSON.parse(decodeBrowserBase64Url(value)) as Record<string, unknown>
    const key = parsed.key
    if (parsed.v !== 4 || parsed.kind !== 'track'
      || (parsed.direction !== 'after' && parsed.direction !== 'before')
      || !Number.isSafeInteger(parsed.offset) || Number(parsed.offset) < 0
      || Number(parsed.offset) > MAX_REPLAY_CURSOR_OFFSET || !Array.isArray(key)
      || key.length !== 4 || typeof key[0] !== 'string' || typeof key[1] !== 'string'
      || (key[2] !== 0 && key[2] !== 1) || typeof key[3] !== 'string'
      || !Number.isSafeInteger(parsed.replayGeneration) || Number(parsed.replayGeneration) < 0
      || !Number.isSafeInteger(parsed.eligiblePositionCount)
      || Number(parsed.eligiblePositionCount) < 0
      || !Number.isSafeInteger(parsed.eligibleTrackCount)
      || Number(parsed.eligibleTrackCount) < 0
      || typeof parsed.contextHash !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.contextHash)) {
      throw new Error('invalid shape')
    }
    return {
      direction: parsed.direction,
      offset: Number(parsed.offset),
      replayGeneration: Number(parsed.replayGeneration),
      eligiblePositionCount: Number(parsed.eligiblePositionCount),
      eligibleTrackCount: Number(parsed.eligibleTrackCount),
      contextHash: parsed.contextHash,
      key: [String(key[0]), String(key[1]), key[2], String(key[3])],
    }
  } catch {
    throw new Error('Mission replay cursor is invalid.')
  }
}

function decodeBrowserReplayObjectCursor(value: string | null | undefined): {
  readonly offset: number
  readonly replayGeneration: number
  readonly eligibleObjectCount: number
  readonly contextHash: string
} | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 2_000 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('Mission replay object cursor is invalid.')
  }
  try {
    const parsed = JSON.parse(decodeBrowserBase64Url(value)) as Record<string, unknown>
    if (parsed.v !== 4 || parsed.kind !== 'object'
      || !Number.isSafeInteger(parsed.offset) || Number(parsed.offset) < 0
      || Number(parsed.offset) > MAX_REPLAY_CURSOR_OFFSET
      || !Number.isSafeInteger(parsed.replayGeneration) || Number(parsed.replayGeneration) < 0
      || !Number.isSafeInteger(parsed.eligibleObjectCount)
      || Number(parsed.eligibleObjectCount) < 0
      || typeof parsed.contextHash !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.contextHash)) {
      throw new Error('invalid shape')
    }
    return {
      offset: Number(parsed.offset),
      replayGeneration: Number(parsed.replayGeneration),
      eligibleObjectCount: Number(parsed.eligibleObjectCount),
      contextHash: parsed.contextHash,
    }
  } catch {
    throw new Error('Mission replay object cursor is invalid.')
  }
}

/** Hashes normalized Replay context into the fixed-size token used by both adapters. */
async function browserReplayCursorContextHash(
  kind: 'track' | 'object',
  context: BrowserReplayCursorContext,
  eligibleSnapshotCount: number,
): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({
    kind,
    missionId: context.missionId,
    selectedTime: context.selectedTime,
    deviceIds: context.deviceIds,
    outingIds: context.outingIds,
    timezone: context.timezone,
    replayGeneration: context.replayGeneration,
    eligibleSnapshotCount,
  }))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', payload)
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function normalizeBrowserReplayFilterIds(
  value: readonly string[] | undefined,
  label: string,
): readonly string[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value) || value.length > MAX_REPLAY_FILTER_IDS) {
    throw new Error(`Mission replay ${label} filter is invalid.`)
  }
  const normalized = value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw new Error(`Mission replay ${label} filter is invalid.`)
    }
    return item.trim()
  })
  return [...new Set(normalized)].sort((left, right) => left.localeCompare(right))
}

function encodeBrowserBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function decodeBrowserBase64Url(value: string): string {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(normalized)
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)))
}

/** Mirrors the packaged marker mutation envelope before browser state work. */
function normalizeBrowserMarkerMutation(input: UpsertMarkerInput): UpsertMarkerInput {
  const markerType = normalizeBrowserEvidenceRequiredText(
    input.type, 'Marker type', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
  if (!['ipp_lkp', 'clue', 'hazard', 'casualty'].includes(markerType)) {
    throw new Error('Marker type is invalid.')
  }
  const lat = normalizeBrowserRequiredFiniteNumber(input.lat, 'Marker latitude')
  const lon = normalizeBrowserRequiredFiniteNumber(input.lon, 'Marker longitude')
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error('Marker coordinates are invalid.')
  }
  return {
    id: normalizeBrowserOptionalEvidenceIdentity(input.id, 'Marker identity'),
    mission_id: normalizeBrowserEvidenceRequiredText(
      input.mission_id, 'Marker mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: markerType as UpsertMarkerInput['type'],
    name: normalizeBrowserEvidenceRequiredText(
      input.name, 'Marker name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBrowserEvidenceOptionalText(
      input.description, 'Marker description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    lat,
    lon,
    irish_grid_e: normalizeBrowserRequiredSafeInteger(input.irish_grid_e, 'Marker ITM easting'),
    irish_grid_n: normalizeBrowserRequiredSafeInteger(input.irish_grid_n, 'Marker ITM northing'),
    entered_irish_grid_ref: normalizeMarkerGridReference(input.entered_irish_grid_ref),
    display_order: normalizeBrowserRequiredSafeInteger(
      input.display_order, 'Marker display order',
    ),
    subject_category: normalizeBrowserMarkerShortText(input.subject_category, 'subject category'),
    clue_type: normalizeBrowserMarkerShortText(input.clue_type, 'clue type'),
    confidence: normalizeBrowserOptionalFiniteNumber(input.confidence, 'Marker confidence'),
    found_by: normalizeBrowserMarkerShortText(input.found_by, 'found by'),
    hazard_type: normalizeBrowserMarkerShortText(input.hazard_type, 'hazard type'),
    severity: normalizeBrowserMarkerShortText(input.severity, 'severity'),
    condition: normalizeBrowserMarkerShortText(input.condition, 'condition'),
    treatment: normalizeBrowserEvidenceOptionalText(
      input.treatment, 'Marker treatment', MAX_MARKER_TREATMENT_LOG_BYTES,
    ),
    evacuation_priority: normalizeBrowserMarkerShortText(
      input.evacuation_priority, 'evacuation priority',
    ),
    label_size: normalizeBrowserOptionalSafeInteger(input.label_size, 'Marker label size'),
    updated_by: normalizeBrowserMarkerShortText(input.updated_by, 'coordinator'),
    coordinator_ids: normalizeBrowserEvidenceOptionalText(
      input.coordinator_ids, 'Marker coordinator ids', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    attachment_path: normalizeBrowserEvidenceOptionalText(
      input.attachment_path, 'Marker attachment path', MAX_MUTABLE_EVIDENCE_PATH_LENGTH,
    ),
  }
}

/** Mirrors one optional packaged marker short-text field. */
function normalizeBrowserMarkerShortText(value: unknown, label: string): string | null {
  return normalizeBrowserEvidenceOptionalText(
    value, `Marker ${label}`, MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
}

/** Mirrors the packaged non-search drawing mutation envelope before browser state work. */
function normalizeBrowserDrawingMutation(input: UpsertDrawingInput): UpsertDrawingInput {
  const drawingType = normalizeBrowserEvidenceRequiredText(
    input.type, 'Drawing type', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
  if (!['line', 'range_ring', 'bearing_line', 'search_sector', 'text_label'].includes(drawingType)) {
    throw new Error('Drawing type is invalid.')
  }
  return {
    id: normalizeBrowserOptionalEvidenceIdentity(input.id, 'Drawing identity'),
    mission_id: normalizeBrowserEvidenceRequiredText(
      input.mission_id, 'Drawing mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: drawingType as UpsertDrawingInput['type'],
    name: normalizeBrowserEvidenceRequiredText(
      input.name, 'Drawing name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBrowserEvidenceOptionalText(
      input.description, 'Drawing description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    color: normalizeBrowserEvidenceOptionalText(
      input.color, 'Drawing colour', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    width: normalizeBrowserOptionalFiniteNumber(input.width, 'Drawing width'),
    distance_m: normalizeBrowserOptionalFiniteNumber(input.distance_m, 'Drawing distance'),
    temporary_measure: normalizeBrowserOptionalBoolean(
      input.temporary_measure, 'Drawing temporary measure',
    ),
    label: normalizeBrowserEvidenceOptionalText(
      input.label, 'Drawing label', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    display_order: normalizeBrowserRequiredSafeInteger(
      input.display_order, 'Drawing display order',
    ),
    geometry_json: normalizeBrowserMutableEvidenceGeometry(input.geometry_json),
    metadata_json: normalizeBrowserOptionalEvidenceJsonText(
      input.metadata_json, 'Drawing metadata', MAX_MUTABLE_EVIDENCE_GEOMETRY_LENGTH,
    ),
  }
}

/** Parses and bounds a non-search drawing coordinate tree without recursive stack growth. */
function normalizeBrowserMutableEvidenceGeometry(value: unknown): string {
  const normalized = normalizeBrowserEvidenceRequiredText(
    value, 'Drawing geometry', MAX_MUTABLE_EVIDENCE_GEOMETRY_LENGTH,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    throw new Error('Drawing geometry is invalid.')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
    || !('type' in parsed) || typeof parsed.type !== 'string'
    || !('coordinates' in parsed) || !Array.isArray(parsed.coordinates)) {
    throw new Error('Drawing geometry is invalid.')
  }
  const pending: { readonly value: unknown; readonly depth: number }[] = [
    { value: parsed.coordinates, depth: 0 },
  ]
  let coordinateCount = 0
  while (pending.length > 0) {
    const candidate = pending.pop()!
    if (candidate.depth > MAX_MUTABLE_EVIDENCE_NESTING_DEPTH
      || !Array.isArray(candidate.value)) {
      throw new Error('Drawing geometry is invalid.')
    }
    if (candidate.value.length === 0) continue
    if (candidate.value.length >= 2
      && candidate.value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
      const [longitude, latitude] = candidate.value as readonly number[]
      if (latitude! < -90 || latitude! > 90 || longitude! < -180 || longitude! > 180) {
        throw new Error('Drawing geometry is invalid.')
      }
      coordinateCount += 1
      if (coordinateCount > MAX_MUTABLE_EVIDENCE_COORDINATES) {
        throw new Error('Drawing geometry is invalid.')
      }
      continue
    }
    for (const child of candidate.value) {
      if (!Array.isArray(child)) throw new Error('Drawing geometry is invalid.')
      pending.push({ value: child, depth: candidate.depth + 1 })
    }
  }
  return normalized
}

/** Normalizes the complete UI-owned search-area envelope before harness state work. */
function normalizeBrowserSearchAreaDrawing(input: UpsertDrawingInput): UpsertDrawingInput {
  return {
    id: normalizeBrowserOptionalSearchIdentity(input.id, 'Search area identity'),
    mission_id: normalizeBrowserSearchText(
      input.mission_id, 'Search area mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: 'search_area',
    name: normalizeBrowserSearchText(
      input.name, 'Search area name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBrowserOptionalSearchText(
      input.description, 'Search area description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    color: normalizeBrowserOptionalSearchText(
      input.color, 'Search area colour', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    width: normalizeBrowserOptionalFiniteNumber(input.width, 'Search area width'),
    distance_m: normalizeBrowserOptionalFiniteNumber(
      input.distance_m, 'Search area distance',
    ),
    temporary_measure: normalizeBrowserOptionalBoolean(
      input.temporary_measure, 'Search area temporary-measure flag',
    ),
    label: normalizeBrowserOptionalSearchText(
      input.label, 'Search area label', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    display_order: normalizeBrowserSearchDisplayOrder(input.display_order),
    geometry_json: normalizeBrowserSearchAreaGeometry(input.geometry_json),
    metadata_json: normalizeBrowserOptionalJsonText(
      input.metadata_json,
      'Search area metadata',
      MAX_SEARCH_AREA_GEOMETRY_LENGTH,
    ),
  }
}

/** Retains a unique bounded list of explicit harness evidence identities. */
function normalizeBrowserIds(value: unknown, label: string): readonly string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`${label} must be a list.`)
  if (value.length > MAX_SEARCH_OPERATION_LINK_COUNT) {
    throw new Error(`${label} may contain at most ${MAX_SEARCH_OPERATION_LINK_COUNT} identities.`)
  }
  return [...new Set(value.map((entry) => normalizeBrowserSearchText(
    entry,
    label,
    MAX_SEARCH_OPERATION_ID_LENGTH,
  )))].sort()
}

function normalizeBrowserOptionalIds(
  value: unknown,
  label: string,
): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined
  return normalizeBrowserIds(value, label)
}

/** Normalizes one required bounded Search Operations string. */
function normalizeBrowserSearchText(value: unknown, label: string, maximumLength: number): string {
  if (value === undefined || value === null) throw new Error(`${label} is required.`)
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  if (value.length > maximumLength) {
    throw new Error(`${label} must be ${maximumLength} characters or fewer.`)
  }
  const normalized = value.trim()
  if (normalized === '') throw new Error(`${label} is required.`)
  if (normalized.length > maximumLength) {
    throw new Error(`${label} must be ${maximumLength} characters or fewer.`)
  }
  return normalized
}

/** Normalizes one optional bounded Search Operations string. */
function normalizeBrowserOptionalSearchText(
  value: unknown,
  label: string,
  maximumLength: number,
): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  if (value.length > maximumLength) {
    throw new Error(`${label} must be ${maximumLength} characters or fewer.`)
  }
  const normalized = value.trim()
  if (normalized === '') return null
  if (normalized.length > maximumLength) {
    throw new Error(`${label} must be ${maximumLength} characters or fewer.`)
  }
  return normalized
}

function normalizeBrowserOptionalSearchIdentity(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null
  return normalizeBrowserSearchText(value, label, MAX_SEARCH_OPERATION_ID_LENGTH)
}

/** Requires one browser evidence string inside the packaged UTF-8 byte envelope. */
function normalizeBrowserEvidenceRequiredText(
  value: unknown,
  label: string,
  maximumBytes: number,
): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  const normalized = value.trim()
  if (normalized === '') throw new Error(`${label} is required.`)
  if (new TextEncoder().encode(normalized).byteLength > maximumBytes) {
    throw new Error(`${label} must be ${maximumBytes} UTF-8 bytes or fewer.`)
  }
  return normalized
}

/** Normalizes one optional browser evidence string inside the packaged UTF-8 byte envelope. */
function normalizeBrowserEvidenceOptionalText(
  value: unknown,
  label: string,
  maximumBytes: number,
): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  const normalized = value.trim()
  if (normalized === '') return null
  if (new TextEncoder().encode(normalized).byteLength > maximumBytes) {
    throw new Error(`${label} must be ${maximumBytes} UTF-8 bytes or fewer.`)
  }
  return normalized
}

function normalizeBrowserOptionalEvidenceIdentity(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null
  return normalizeBrowserEvidenceRequiredText(value, label, MAX_SEARCH_OPERATION_ID_LENGTH)
}

function normalizeBrowserOptionalEvidenceJsonText(
  value: unknown,
  label: string,
  maximumBytes: number,
): string | null {
  const normalized = normalizeBrowserEvidenceOptionalText(value, label, maximumBytes)
  if (normalized === null) return null
  try {
    JSON.parse(normalized)
  } catch {
    throw new Error(`${label} must be valid JSON text.`)
  }
  return normalized
}

function normalizeBrowserOptionalJsonText(
  value: unknown,
  label: string,
  maximumLength: number,
): string | null {
  const normalized = normalizeBrowserOptionalSearchText(value, label, maximumLength)
  if (normalized === null) return null
  try {
    JSON.parse(normalized)
  } catch {
    throw new Error(`${label} must be valid JSON text.`)
  }
  return normalized
}

function normalizeBrowserSearchAreaGeometry(value: unknown): string {
  const normalized = normalizeBrowserSearchText(
    value, 'Search area geometry', MAX_SEARCH_AREA_GEOMETRY_LENGTH,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    throw new Error('Search area geometry must be valid Polygon JSON text.')
  }
  if (
    typeof parsed !== 'object'
    || parsed === null
    || Array.isArray(parsed)
    || !('type' in parsed)
    || parsed.type !== 'Polygon'
    || !('coordinates' in parsed)
    || !Array.isArray(parsed.coordinates)
  ) {
    throw new Error('Search area geometry must be valid Polygon JSON text.')
  }
  return normalized
}

function normalizeBrowserOptionalFiniteNumber(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`)
  }
  return value
}

function normalizeBrowserRequiredFiniteNumber(value: unknown, label: string): number {
  const normalized = normalizeBrowserOptionalFiniteNumber(value, label)
  if (normalized === null) throw new Error(`${label} is required.`)
  return normalized
}

function normalizeBrowserRequiredSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a finite integer.`)
  }
  return value
}

function normalizeBrowserOptionalSafeInteger(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null
  return normalizeBrowserRequiredSafeInteger(value, label)
}

function normalizeBrowserOptionalBoolean(value: unknown, label: string): boolean | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new Error(`${label} must be true or false.`)
  return value
}

function normalizeBrowserSearchDisplayOrder(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('Search area display order must be a finite integer.')
  }
  return value
}

function normalizeBrowserSearchPassOutcome(value: unknown): SearchPass['outcome'] {
  if (value !== 'full' && value !== 'partial' && value !== 'aborted') {
    throw new Error('Search pass coordinator outcome is invalid.')
  }
  return value
}

function normalizeBrowserOptionalSearchTimestamp(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  const normalized = normalizeBrowserSearchText(
    value, label, MAX_SEARCH_OPERATION_TIMESTAMP_LENGTH,
  )
  return normalizeTrackingIsoTimestamp(normalized, label)
}

function readHarnessState(): BrowserHarnessState {
  if (typeof window === 'undefined') {
    return {
      missions: [],
      devices: [],
      positions: [],
      outings: [],
      missionTeams: [],
      missionParticipants: [],
      groupMembershipEvents: [],
      participantBackfillCheckpoints: [],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      gpxEvidencePoints: [],
      searchAreas: [],
      searchAssignments: [],
      searchPasses: [],
      missionEvents: [],
      missionArchives: [],
      archiveCredentialDigests: {},
      archiveSnapshots: [],
      openedPaths: [],
      currentMissionId: null,
      recoverableMissionId: null,
      evidenceLossByMission: {},
    }
  }

  const stored = window.sessionStorage.getItem(BROWSER_HARNESS_STORAGE_KEY)
  if (stored === null) {
    return {
      missions: [],
      devices: [],
      positions: [],
      outings: [],
      missionTeams: [],
      missionParticipants: [],
      groupMembershipEvents: [],
      participantBackfillCheckpoints: [],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      gpxEvidencePoints: [],
      searchAreas: [],
      searchAssignments: [],
      searchPasses: [],
      missionEvents: [],
      missionArchives: [],
      archiveCredentialDigests: {},
      archiveSnapshots: [],
      openedPaths: [],
      currentMissionId: null,
      recoverableMissionId: null,
      evidenceLossByMission: {},
    }
  }

  try {
    const parsed = JSON.parse(stored) as Partial<BrowserHarnessState>
    return {
      trackingHistoryReceipts: Array.isArray(parsed.trackingHistoryReceipts) ? parsed.trackingHistoryReceipts : [],
      missions: Array.isArray(parsed.missions)
        ? parsed.missions.map((mission) => ({
            ...mission,
            storage_state: mission.storage_state === 'archived' ? 'archived' : 'live',
          }))
        : [],
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
      positions: Array.isArray(parsed.positions) ? parsed.positions : [],
      outings: Array.isArray(parsed.outings) ? parsed.outings : [],
      missionTeams: Array.isArray(parsed.missionTeams) ? parsed.missionTeams : [],
      missionParticipants: Array.isArray(parsed.missionParticipants)
        ? parsed.missionParticipants
        : [],
      groupMembershipEvents: Array.isArray(parsed.groupMembershipEvents)
        ? parsed.groupMembershipEvents.map((event, index) => ({
            ...event,
            sequence: Number.isSafeInteger(event.sequence) && event.sequence > 0
              ? event.sequence
              : index + 1,
          }))
        : [],
      participantBackfillCheckpoints: Array.isArray(parsed.participantBackfillCheckpoints)
        ? parsed.participantBackfillCheckpoints
        : [],
      markers: Array.isArray(parsed.markers) ? parsed.markers : [],
      drawings: Array.isArray(parsed.drawings) ? parsed.drawings : [],
      drawingVersions: Array.isArray(parsed.drawingVersions) ? parsed.drawingVersions : [],
      helicopters: Array.isArray(parsed.helicopters) ? parsed.helicopters : [],
      gpxImports: Array.isArray(parsed.gpxImports) ? parsed.gpxImports : [],
      gpxEvidencePoints: Array.isArray(parsed.gpxEvidencePoints) ? parsed.gpxEvidencePoints : [],
      searchAreas: Array.isArray(parsed.searchAreas) ? parsed.searchAreas : [],
      searchAssignments: Array.isArray(parsed.searchAssignments) ? parsed.searchAssignments : [],
      searchPasses: Array.isArray(parsed.searchPasses) ? parsed.searchPasses : [],
      missionEvents: Array.isArray(parsed.missionEvents) ? parsed.missionEvents : [],
      missionArchives: Array.isArray(parsed.missionArchives) ? parsed.missionArchives : [],
      archiveCredentialDigests: readBrowserArchiveCredentialDigests(
        parsed.archiveCredentialDigests,
      ),
      archiveSnapshots: Array.isArray(parsed.archiveSnapshots) ? parsed.archiveSnapshots : [],
      openedPaths: Array.isArray(parsed.openedPaths) ? parsed.openedPaths : [],
      currentMissionId:
        typeof parsed.currentMissionId === 'string' ? parsed.currentMissionId : null,
      recoverableMissionId:
        typeof parsed.recoverableMissionId === 'string' ? parsed.recoverableMissionId : null,
      evidenceLossByMission: readBrowserEvidenceLossState(parsed.evidenceLossByMission),
    }
  } catch {
    return {
      missions: [],
      devices: [],
      positions: [],
      outings: [],
      missionTeams: [],
      missionParticipants: [],
      groupMembershipEvents: [],
      participantBackfillCheckpoints: [],
      markers: [],
      drawings: [],
      helicopters: [],
      gpxImports: [],
      gpxEvidencePoints: [],
      searchAreas: [],
      searchAssignments: [],
      searchPasses: [],
      missionEvents: [],
      missionArchives: [],
      archiveCredentialDigests: {},
      archiveSnapshots: [],
      openedPaths: [],
      currentMissionId: null,
      recoverableMissionId: null,
      evidenceLossByMission: {},
    }
  }
}

/** Retains only complete non-secret archive credential verifiers from browser session state. */
function readBrowserArchiveCredentialDigests(
  value: unknown,
): Readonly<Record<string, BrowserArchiveCredentialDigests>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const digests: Record<string, BrowserArchiveCredentialDigests> = {}
  for (const [archiveId, candidate] of Object.entries(value)) {
    if (archiveId.length < 1 || archiveId.length > 200 || hasBrowserControlCharacter(archiveId)
      || candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const verifier = candidate as Partial<BrowserArchiveCredentialDigests>
    if (!/^[a-f0-9]{64}$/u.test(verifier.passphraseDigest ?? '')
      || !/^[a-f0-9]{64}$/u.test(verifier.recoveryCodeDigest ?? '')) continue
    digests[archiveId] = {
      passphraseDigest: verifier.passphraseDigest as string,
      recoveryCodeDigest: verifier.recoveryCodeDigest as string,
    }
  }
  return digests
}

/** Detects ASCII control characters without embedding them in a regular expression. */
function hasBrowserControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0)
    return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)
  })
}

/** Returns the highest retained archive revision for one browser mission. */
function currentBrowserMissionArchive(
  state: BrowserHarnessState,
  missionId: string,
): MissionArchiveInfo | undefined {
  return state.missionArchives
    .filter((archive) => archive.mission_id === missionId)
    .toSorted((left, right) => right.revision_sequence - left.revision_sequence
      || right.created_at.localeCompare(left.created_at))[0]
}

/** Reconstructs the active correction authority bound to one exact predecessor revision. */
function readBrowserArchiveSupplement(
  state: BrowserHarnessState,
  missionId: string,
  predecessor: MissionArchiveInfo,
): Readonly<{ authority: string; reason: string }> {
  const events = state.missionEvents.filter((event) => event.mission_id === missionId)
  let finalizedIndex = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.event_type === 'mission_finalized') {
      finalizedIndex = index
      break
    }
  }
  let unlocked: MissionEvent | undefined
  for (let index = events.length - 1; index > finalizedIndex; index -= 1) {
    if (events[index]?.event_type === 'mission_unlocked') {
      unlocked = events[index]
      break
    }
  }
  let finalizedDetails: Record<string, unknown> = {}
  let unlockDetails: Record<string, unknown> = {}
  try {
    finalizedDetails = JSON.parse(events[finalizedIndex]?.details_json ?? '{}') as Record<string, unknown>
    unlockDetails = JSON.parse(unlocked?.details_json ?? '{}') as Record<string, unknown>
  } catch {
    throw new Error('Mission correction authorization audit is invalid.')
  }
  const authority = typeof unlockDetails.admin_name === 'string'
    ? unlockDetails.admin_name.trim()
    : ''
  const reason = typeof unlockDetails.reason === 'string' ? unlockDetails.reason.trim() : ''
  if (finalizedIndex < 0 || finalizedDetails.archive_id !== predecessor.id
    || unlocked === undefined
    || (typeof unlockDetails.restored_from_archive_id === 'string'
      && unlockDetails.restored_from_archive_id !== predecessor.id)
    || authority === '' || new TextEncoder().encode(authority).byteLength > 200
    || reason === '' || new TextEncoder().encode(reason).byteLength > 4_000) {
    throw new Error('Mission correction predecessor or authorization is invalid.')
  }
  return { authority, reason }
}

const MAX_AUDIT_EVENT_LIMIT = 5_000

/** Captures every browser-harness row belonging to one finalized archive revision. */
function captureBrowserArchiveSnapshot(
  state: BrowserHarnessState,
  missionId: string,
  archiveId: string,
): BrowserArchiveMissionSnapshot {
  const importIds = new Set(
    state.gpxImports.filter((entry) => entry.mission_id === missionId).map((entry) => entry.id),
  )
  return Object.freeze({
    archiveId,
    missionId,
    mission: requireMission(missionId, state.missions),
    devices: Object.freeze(state.devices.filter((entry) => entry.mission_id === missionId)),
    positions: Object.freeze(state.positions.filter((entry) => entry.mission_id === missionId)),
    outings: Object.freeze(state.outings.filter((entry) => entry.mission_id === missionId)),
    missionTeams: Object.freeze(state.missionTeams.filter((entry) => entry.mission_id === missionId)),
    missionParticipants: Object.freeze(state.missionParticipants.filter((entry) => entry.mission_id === missionId)),
    groupMembershipEvents: Object.freeze(state.groupMembershipEvents.filter((entry) => entry.mission_id === missionId)),
    participantBackfillCheckpoints: Object.freeze(state.participantBackfillCheckpoints.filter((entry) => entry.mission_id === missionId)),
    markers: Object.freeze(state.markers.filter((entry) => entry.mission_id === missionId)),
    drawings: Object.freeze(state.drawings.filter((entry) => entry.mission_id === missionId)),
    helicopters: Object.freeze(state.helicopters.filter((entry) => entry.mission_id === missionId)),
    gpxImports: Object.freeze(state.gpxImports.filter((entry) => entry.mission_id === missionId)),
    gpxEvidencePoints: Object.freeze(state.gpxEvidencePoints.filter((entry) => importIds.has(entry.importId))),
    searchAreas: Object.freeze(state.searchAreas.filter((entry) => entry.mission_id === missionId)),
    searchAssignments: Object.freeze(state.searchAssignments.filter((entry) => entry.mission_id === missionId)),
    searchPasses: Object.freeze(state.searchPasses.filter((entry) => entry.mission_id === missionId)),
    missionEvents: Object.freeze(state.missionEvents.filter((entry) => entry.mission_id === missionId)),
  })
}

/** Counts synthetic mission-scoped fixture rows without claiming desktop cleanup proof. */
function countBrowserSyntheticMissionRows(
  state: BrowserHarnessState,
  missionId: string,
): number {
  return readBrowserSyntheticMissionRowCounts(state, missionId)
    .reduce((total, entry) => total + entry.rowCount, 0)
}

/** Mirrors the synthetic cleanup's mission-scoped collections for its confirmation preview. */
function readBrowserSyntheticMissionRowCounts(state: BrowserHarnessState, missionId: string) {
  const collections: Readonly<Record<string, readonly { readonly mission_id: string }[]>> = {
    devices: state.devices, positions: state.positions, outings: state.outings,
    mission_teams: state.missionTeams, mission_participants: state.missionParticipants,
    mission_group_membership_events: state.groupMembershipEvents,
    participant_backfill_checkpoints: state.participantBackfillCheckpoints,
    markers: state.markers, drawings: state.drawings, helicopters: state.helicopters,
    gpx_track_imports: state.gpxImports, search_areas: state.searchAreas,
    search_assignments: state.searchAssignments, search_passes: state.searchPasses,
  }
  return Object.entries(collections).map(([tableName, rows]) => ({ tableName,
    rowCount: rows.filter((row) => row.mission_id === missionId).length }))
}

/**
 * Clamps a requested audit-event limit to the bounded range, defaulting when unset.
 */
function clampAuditLimit(requestedLimit: number | undefined): number {
  if (typeof requestedLimit !== 'number' || !Number.isFinite(requestedLimit)) {
    return DEFAULT_AUDIT_EVENT_LIMIT
  }
  const rounded = Math.floor(requestedLimit)
  if (rounded < 1) {
    return 1
  }
  return Math.min(rounded, MAX_AUDIT_EVENT_LIMIT)
}

function pruneTrackingPersistence(
  state: BrowserHarnessState,
  maxPositions: number,
): BrowserHarnessState {
  if (state.positions.length <= maxPositions) {
    return state
  }

  const keptPositions = [...state.positions]
    .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp))
    .slice(-maxPositions)
  const keptPositionIds = new Set(keptPositions.map((position) => position.id))
  return {
    ...state,
    positions: keptPositions,
    // Keep transaction order for selection and membership audits. Timestamp
    // ordering belongs to display reads, not the retained evidence.
    missionEvents: state.missionEvents.filter((event) => {
      if (event.event_type !== 'position_recorded') return true
      const positionId = readPositionIdFromEvent(event)
      return positionId !== null && keptPositionIds.has(positionId)
    }),
  }
}

function readPositionIdFromEvent(event: MissionEvent): string | null {
  if (event.details_json === null) {
    return null
  }

  try {
    const details = JSON.parse(event.details_json) as { position_id?: unknown }
    return typeof details.position_id === 'string' ? details.position_id : null
  } catch {
    return null
  }
}

function isStorageQuotaError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
  )
}


function replaceMission(
  state: BrowserHarnessState,
  nextMission: Mission,
  currentMissionId: string | null,
  recoverableMissionId: string | null,
): BrowserHarnessState {
  return {
    ...state,
    missions: state.missions.map((mission) => (mission.id === nextMission.id ? nextMission : mission)),
    currentMissionId,
    recoverableMissionId,
  }
}

function findMission(missionId: string | null, missions: readonly Mission[]): Mission | null {
  if (missionId === null) {
    return null
  }

  return missions.find((mission) => mission.id === missionId) ?? null
}

function requireMission(missionId: string, missions: readonly Mission[]): Mission {
  const mission = findMission(missionId, missions)
  if (mission === null) {
    throw new Error(`Mission not found: ${missionId}`)
  }

  return mission
}

function ensureMissionMutable(missionId: string, missions: readonly Mission[]): Mission {
  const mission = requireMission(missionId, missions)
  const correctionAuthorized = (mission as BrowserCorrectionMission).correction_authorized === true
  if ((mission.status === 'finished' && !correctionAuthorized) || mission.status === 'finalized') {
    throw new Error(
      `Cannot write data to finished mission ${missionId}; resume the mission or unlock it first.`,
    )
  }

  return mission
}

/** Locks participant truth before finished-state archival can begin. */
function requireMutableParticipantMission(
  missionId: string,
  missions: readonly Mission[],
): Mission {
  const mission = requireMission(missionId, missions)
  const correctionAuthorized = (mission as BrowserCorrectionMission).correction_authorized === true
  if ((mission.status === 'finished' && !correctionAuthorized) || mission.status === 'finalized') {
    throw new Error('Finished and finalized missions are read-only for participant changes.')
  }
  return mission
}

/** Enforces the native participant backfill window and cursor boundaries. */
function validateHarnessBackfillWindow(
  mission: Mission,
  windowFrom: string,
  windowTo: string,
  reconciledUntil: string,
): void {
  if (windowFrom < mission.start_time || windowTo < windowFrom) {
    throw new Error('Participant backfill window is outside the mission boundary.')
  }
  if (reconciledUntil < windowFrom || reconciledUntil > windowTo) {
    throw new Error('Participant backfill cursor must stay inside its fixed window.')
  }
}

/** Rejects browser-harness mission completion when participant history is unknown or incomplete. */
function assertHarnessParticipantBackfillComplete(
  missionId: string,
  state: BrowserHarnessState,
): void {
  const evaluations = readHarnessParticipantBackfillEvaluations(missionId, state)
  for (const participant of state.missionParticipants.filter((candidate) =>
    candidate.mission_id === missionId)) {
    const evaluation = evaluations.get(participant.id)
    if (evaluation === undefined) throw new Error('Participant backfill evaluation is unavailable.')
    if (evaluation.complete) continue
    if (evaluation.error !== undefined) throw new Error(evaluation.error)
    if (evaluation.scope === 'unknown') {
      throw new Error(
        'Mission cannot be finished because a legacy group history scope is unknown. Review retained group membership before finishing.',
      )
    }
    throw new Error(
      'Mission cannot be finished while participant history backfill coverage is incomplete. Keep the mission active and retry history backfill before finishing.',
    )
  }
}

/** Maps browser-harness rows once for both participant projection and Finish. */
function readHarnessParticipantBackfillEvaluations(
  missionId: string,
  state: BrowserHarnessState,
): ReadonlyMap<string, ReturnType<typeof evaluateParticipantBackfill>> {
  const checkpoints = state.participantBackfillCheckpoints.map((checkpoint) => ({
    missionId: checkpoint.mission_id,
    deviceId: checkpoint.traccar_device_id,
    windowFrom: checkpoint.window_from,
    windowTo: checkpoint.window_to,
    reconciledUntil: checkpoint.reconciled_until,
    completed: checkpoint.completed,
  }))
  const membershipEvents = state.groupMembershipEvents.map((event) => ({
    id: event.id,
    missionId: event.mission_id,
    teamId: event.mission_team_id,
    deviceId: event.traccar_device_id,
    change: event.change,
    observedAt: event.observed_at,
    sequence: event.sequence,
  }))
  const participants = state.missionParticipants.filter((participant) => participant.mission_id === missionId)
  const membershipAtSelection = indexSelectionMembership(missionId, state.missionEvents, participants, membershipEvents)
  return new Map(participants
    .map((participant) => [
      participant.id,
      evaluateParticipantBackfill({
        participant: {
          missionId: participant.mission_id,
          kind: participant.kind,
          deviceId: participant.traccar_device_id,
          teamId: participant.mission_team_id,
          effectiveFrom: participant.effective_from,
          addedAt: participant.added_at,
          startingMemberDeviceIdsJson: participant.starting_member_device_ids_json,
          ...readLegacyRosterAttestation(state.missionEvents, missionId, participant.id),
        },
        checkpoints,
        membershipEvents: membershipAtSelection(participant),
      }),
    ]))
}

/** Normalizes a live browser group roster for its immutable selection snapshot. */
function normalizeHarnessGroupMemberDeviceIds(
  deviceIds: readonly string[],
): readonly string[] {
  if (!Array.isArray(deviceIds)) throw new Error('Group member device ids are required.')
  return [...new Set(deviceIds.map((deviceId) =>
    requireHarnessText(deviceId, 'Traccar device id')))].sort()
}

/** Serializes a normalized browser group selection snapshot. */
function serializeHarnessStartingMemberDeviceIds(deviceIds: readonly string[]): string {
  return JSON.stringify([...new Set(deviceIds)].sort())
}

/** Creates one append-only participant window for the browser validation mirror. */
function createHarnessParticipant(input: {
  readonly missionId: string
  readonly kind: 'device' | 'group'
  readonly deviceId?: string | null
  readonly missionTeamId?: string | null
  readonly traccarGroupId?: string | null
  readonly teamName?: string | null
  readonly startingMemberDeviceIdsJson?: string | null
  readonly effectiveFrom: string
  readonly addedAt: string
  readonly addedBy: string
}): MissionParticipant {
  return {
    id: createId('participant'),
    mission_id: input.missionId,
    kind: input.kind,
    traccar_device_id: input.deviceId ?? null,
    mission_team_id: input.missionTeamId ?? null,
    traccar_group_id: input.traccarGroupId ?? null,
    team_name: input.teamName ?? null,
    provenance: 'explicit',
    effective_from: input.effectiveFrom,
    added_at: input.addedAt,
    added_by: input.addedBy,
    removed_at: null,
    removed_by: null,
    starting_member_device_ids_json: input.startingMemberDeviceIdsJson ?? null,
  }
}

/** Creates one fixed-window participant-history checkpoint for the browser mirror. */
function createHarnessBackfillCheckpoint(input: {
  readonly missionId: string
  readonly deviceId: string
  readonly windowFrom: string
  readonly windowTo: string
}): ParticipantBackfillCheckpoint {
  return {
    mission_id: input.missionId,
    traccar_device_id: input.deviceId,
    window_from: input.windowFrom,
    window_to: input.windowTo,
    reconciled_until: input.windowFrom,
    completed: input.windowFrom === input.windowTo ? 1 : 0,
    updated_at: input.windowTo,
  }
}

/** Adds only the uncovered suffix while preserving existing fixed checkpoint edges. */
function createHarnessBackfillCoverageCheckpoints(
  existing: readonly ParticipantBackfillCheckpoint[],
  input: {
    readonly missionId: string
    readonly deviceId: string
    readonly windowFrom: string
    readonly windowTo: string
  },
): readonly ParticipantBackfillCheckpoint[] {
  let windowFrom = input.windowFrom
  while (windowFrom < input.windowTo) {
    const checkpoint = existing.find((candidate) =>
      candidate.mission_id === input.missionId &&
      candidate.traccar_device_id === input.deviceId &&
      candidate.window_from === windowFrom)
    if (checkpoint === undefined) {
      return [createHarnessBackfillCheckpoint({ ...input, windowFrom })]
    }
    if (checkpoint.window_to <= windowFrom) {
      throw new Error('Participant backfill window must advance beyond its start.')
    }
    if (checkpoint.window_to >= input.windowTo) return []
    windowFrom = checkpoint.window_to
  }
  const exact = existing.some((candidate) =>
    candidate.mission_id === input.missionId &&
    candidate.traccar_device_id === input.deviceId &&
    candidate.window_from === input.windowFrom)
  return exact ? [] : [createHarnessBackfillCheckpoint(input)]
}

/** Mirrors the production store's active-selection uniqueness checks. */
function assertHarnessInitialParticipantSelection(
  input: SelectMissionParticipantsInput,
  participants: readonly MissionParticipant[],
): void {
  const directDeviceIds = input.devices.map((device) =>
    requireHarnessText(device.traccar_device_id, 'Traccar device id'))
  const selectedGroupIds = input.groups.map((group) =>
    requireHarnessText(group.traccar_group_id, 'Traccar group id'))
  const duplicateDeviceId = firstRepeatedHarnessId(directDeviceIds)
  if (duplicateDeviceId !== null) {
    throw new Error(`Participant device ${duplicateDeviceId} is selected more than once.`)
  }
  const duplicateGroupId = firstRepeatedHarnessId(selectedGroupIds)
  if (duplicateGroupId !== null) {
    throw new Error(`Participant group ${duplicateGroupId} is selected more than once.`)
  }

  const groupMemberDeviceIds = new Set(input.groups.flatMap((group) => {
    if (!Array.isArray(group.member_device_ids)) {
      throw new Error('Group member device ids are required.')
    }
    return group.member_device_ids.map((deviceId) =>
      requireHarnessText(deviceId, 'Traccar device id'))
  }))
  const overlappingDeviceIds = directDeviceIds
    .filter((deviceId) => groupMemberDeviceIds.has(deviceId))
    .sort()
  if (overlappingDeviceIds.length > 0) {
    throw new Error(
      `Participant devices already covered by a selected group must be selected only once: ${overlappingDeviceIds.join(', ')}.`,
    )
  }

  const activeParticipants = participants.filter((participant) =>
    participant.mission_id === input.mission_id && participant.removed_at === null)
  if (directDeviceIds.some((deviceId) => activeParticipants.some((participant) =>
    participant.kind === 'device' && participant.traccar_device_id === deviceId))) {
    throw new Error('Participant is already active for this mission.')
  }
  if (selectedGroupIds.some((groupId) => activeParticipants.some((participant) =>
    participant.kind === 'group' && participant.traccar_group_id === groupId))) {
    throw new Error('Participant is already active for this mission.')
  }
}

/** Returns one repeated browser-harness selection identifier. */
function firstRepeatedHarnessId(values: readonly string[]): string | null {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) return value
    seen.add(value)
  }
  return null
}

/** Resolves current group coverage for one direct-device add. */
function isHarnessDeviceCoveredByActiveGroup(
  missionId: string,
  deviceId: string,
  participants: readonly MissionParticipant[],
  membershipEvents: readonly GroupMembershipEvent[],
): boolean {
  const activeTeamIds = new Set(participants
    .filter((participant) =>
      participant.mission_id === missionId &&
      participant.kind === 'group' &&
      participant.removed_at === null &&
      participant.mission_team_id !== null)
    .flatMap((participant) =>
      participant.mission_team_id === null ? [] : [participant.mission_team_id]))
  return [...activeTeamIds].some((teamId) =>
    latestHarnessMembershipChange(missionId, teamId, deviceId, membershipEvents) === 'member')
}

/** Resolves whether one group add would overlap an active direct device. */
function harnessGroupCoversActiveDevice(
  missionId: string,
  teamId: string,
  participants: readonly MissionParticipant[],
  membershipEvents: readonly GroupMembershipEvent[],
): boolean {
  return participants.some((participant) =>
    participant.mission_id === missionId &&
    participant.kind === 'device' &&
    participant.removed_at === null &&
    participant.traccar_device_id !== null &&
    latestHarnessMembershipChange(
      missionId,
      teamId,
      participant.traccar_device_id,
      membershipEvents,
    ) === 'member')
}

/** Returns the latest append-only membership state for one team/device pair. */
function latestHarnessMembershipChange(
  missionId: string,
  teamId: string,
  deviceId: string,
  membershipEvents: readonly GroupMembershipEvent[],
): GroupMembershipEvent['change'] | null {
  const latest = membershipEvents
    .filter((event) =>
      event.mission_id === missionId &&
      event.mission_team_id === teamId &&
      event.traccar_device_id === deviceId)
    .toSorted((left, right) =>
      right.observed_at.localeCompare(left.observed_at) || right.sequence - left.sequence)[0]
  return latest?.change ?? null
}

/** Creates append-only membership changes for one complete group observation. */
function createHarnessMembershipObservation(input: {
  readonly missionId: string
  readonly teamId: string
  readonly observedDeviceIds: readonly string[]
  readonly observedAt: string
  readonly previousEvents: readonly GroupMembershipEvent[]
}): readonly GroupMembershipEvent[] {
  const knownDeviceIds = new Set(input.previousEvents
    .filter((event) =>
      event.mission_id === input.missionId && event.mission_team_id === input.teamId)
    .map((event) => event.traccar_device_id))
  const observedDeviceIds = new Set(input.observedDeviceIds.map((deviceId) =>
    requireHarnessText(deviceId, 'Traccar device id')))
  const changes: GroupMembershipEvent[] = []

  for (const deviceId of knownDeviceIds) {
    if (
      !observedDeviceIds.has(deviceId) &&
      latestHarnessMembershipChange(
        input.missionId,
        input.teamId,
        deviceId,
        input.previousEvents,
      ) === 'member'
    ) {
      changes.push(createHarnessMembershipEvent(
        input,
        deviceId,
        'left',
        nextHarnessMembershipSequence([...input.previousEvents, ...changes]),
      ))
    }
  }
  for (const deviceId of observedDeviceIds) {
    if (latestHarnessMembershipChange(
      input.missionId,
      input.teamId,
      deviceId,
      input.previousEvents,
    ) !== 'member') {
      changes.push(createHarnessMembershipEvent(
        input,
        deviceId,
        'member',
        nextHarnessMembershipSequence([...input.previousEvents, ...changes]),
      ))
    }
  }
  return changes
}

/** Creates one browser-harness membership observation row. */
function createHarnessMembershipEvent(
  input: {
    readonly missionId: string
    readonly teamId: string
    readonly observedAt: string
  },
  deviceId: string,
  change: GroupMembershipEvent['change'],
  sequence: number,
): GroupMembershipEvent {
  return {
    id: createId('membership'),
    sequence,
    mission_id: input.missionId,
    mission_team_id: input.teamId,
    traccar_device_id: deviceId,
    change,
    observed_at: input.observedAt,
  }
}

/** Returns the next durable browser-mirror append order. */
function nextHarnessMembershipSequence(
  membershipEvents: readonly GroupMembershipEvent[],
): number {
  return membershipEvents.reduce(
    (maximum, event) => Math.max(maximum, event.sequence),
    0,
  ) + 1
}

/** Validates one participant effective-from boundary against mission and wall clocks. */
function normalizeParticipantEffectiveFrom(
  value: string,
  mission: Mission,
  now: string,
): string {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) {
    throw new Error('Participant effective-from must be a valid date and time.')
  }
  const normalized = new Date(milliseconds).toISOString()
  if (normalized < mission.start_time) {
    throw new Error('Participant effective-from cannot be before the mission start.')
  }
  if (normalized > now) throw new Error('Participant effective-from cannot be in the future.')
  return normalized
}

/** Requires trimmed text in browser-harness participant inputs. */
function requireHarnessText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} is required.`)
  return value.trim()
}

/** Returns one outing scoped to its mission. */
function requireHarnessOuting(
  missionId: string,
  outingId: string,
  outings: readonly Outing[],
): Outing {
  const outing = outings.find(
    (candidate) => candidate.mission_id === missionId && candidate.id === outingId,
  )
  if (outing === undefined) throw new Error(`Outing not found: ${outingId}`)
  return outing
}

/** Validates one browser-harness outing against the production invariants. */
function assertHarnessOutingWindow(
  mission: Mission,
  outing: Outing,
  outings: readonly Outing[],
): void {
  const start = Date.parse(outing.started_at)
  const end = outing.ended_at === null ? null : Date.parse(outing.ended_at)
  if (start < Date.parse(mission.start_time)) {
    throw new Error('Outing start cannot be before the mission start.')
  }
  if (end !== null && end <= start) throw new Error('Outing end must be after its start.')
  const conflict = outings.find(
    (candidate) => candidate.id !== outing.id && outingWindowsOverlap(outing, candidate),
  )
  if (conflict !== undefined) {
    throw new Error(`Outing window overlaps "${conflict.label}".`)
  }
}

/** Prevents browser validation from moving recorded passes outside their outing. */
function assertHarnessRecordedSearchPassesFitOuting(
  outing: Outing,
  assignments: readonly SearchAssignment[],
  passes: readonly SearchPass[],
): void {
  const assignmentIds = new Set(assignments
    .filter((assignment) => assignment.outing_id === outing.id)
    .map((assignment) => assignment.id))
  const outingStartMs = Date.parse(outing.started_at)
  const outingEndMs = outing.ended_at === null ? null : Date.parse(outing.ended_at)
  for (const pass of passes.filter((candidate) => assignmentIds.has(candidate.assignment_id))) {
    const passStartMs = Date.parse(pass.started_at)
    const passEndMs = pass.ended_at === null ? null : Date.parse(pass.ended_at)
    if (outingEndMs !== null && passEndMs === null) {
      throw new Error(
        `Cannot end outing while active search pass ${pass.id} remains; record its pass end first.`,
      )
    }
    if (
      passStartMs < outingStartMs
      || (outingEndMs !== null && passStartMs >= outingEndMs)
      || (outingEndMs !== null && passEndMs !== null && passEndMs > outingEndMs)
    ) {
      throw new Error(
        `Outing boundary change would place recorded search pass ${pass.id} outside its outing.`,
      )
    }
  }
}

/** Mirrors the production assignment-outing pass interval policy. */
function assertHarnessSearchPassWindow(input: {
  readonly mission: Mission
  readonly outing: Outing
  readonly startedAt: string
  readonly endedAt: string | null
  readonly currentTime: string
}): void {
  const startedAtMs = Date.parse(input.startedAt)
  const endedAtMs = input.endedAt === null ? null : Date.parse(input.endedAt)
  const outingStartMs = Date.parse(input.outing.started_at)
  const outingEndMs = input.outing.ended_at === null ? null : Date.parse(input.outing.ended_at)
  const currentTimeMs = Date.parse(input.currentTime)
  if (startedAtMs < Date.parse(input.mission.start_time)) {
    throw new Error('Search pass start cannot be before the mission start.')
  }
  if (startedAtMs < outingStartMs) {
    throw new Error('Search pass start cannot be before its assignment outing start.')
  }
  if (startedAtMs > currentTimeMs) throw new Error('Search pass start cannot be in the future.')
  if (endedAtMs !== null && endedAtMs > currentTimeMs) {
    throw new Error('Search pass end cannot be in the future.')
  }
  if (outingEndMs !== null) {
    if (startedAtMs >= outingEndMs) {
      throw new Error('Search pass start must be before its assignment outing end.')
    }
    if (endedAtMs === null) {
      throw new Error('A pass in an ended outing must have an explicit pass end.')
    }
    if (endedAtMs > outingEndMs) {
      throw new Error('Search pass end cannot be after its assignment outing end.')
    }
  }
}

/** Normalizes one browser validation pass boundary to canonical UTC. */
function normalizeHarnessSearchPassBoundary(value: unknown, label: 'start' | 'end'): string {
  const fieldLabel = `Search pass ${label}`
  const normalized = normalizeBrowserSearchText(
    value,
    fieldLabel,
    MAX_SEARCH_OPERATION_TIMESTAMP_LENGTH,
  )
  return normalizeTrackingIsoTimestamp(normalized, fieldLabel)
}

/** Normalizes a browser-harness date-time boundary. */
function normalizeHarnessOutingBoundary(value: string): string {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) {
    throw new Error('Outing boundary must be a valid ISO8601 date-time.')
  }
  return new Date(milliseconds).toISOString()
}

/** Normalizes one bounded operator-facing outing label. */
function normalizeHarnessOutingLabel(value: string): string {
  const label = value.trim()
  if (label === '') throw new Error('Outing label is required.')
  if (label.length > 120) throw new Error('Outing label must be 120 characters or fewer.')
  return label
}

/** Builds the deterministic mocked desktop manifest used only by Chromium validation. */
function createBrowserCoverageManifest(
  state: BrowserHarnessState,
  missionId: string,
): CoverageManifest {
  requireMission(missionId, state.missions)
  // These changes can split a line without changing the saved fix count.
  const boundaryRevision = state.missionEvents.filter(event => event.mission_id === missionId &&
    ['mission_paused', 'mission_resumed', 'outing_started', 'outing_ended', 'outing_boundaries_edited',
      'participant_added', 'participant_removed', 'participant_roster_attested', 'group_membership_changed',
      'breadcrumbs_removed', 'breadcrumbs_restored']
      .includes(event.event_type)).length +
    state.participantBackfillCheckpoints.filter(row => row.mission_id === missionId).length
  const outings = state.outings
    .filter((outing) => outing.mission_id === missionId)
    .toSorted((left, right) => left.started_at.localeCompare(right.started_at))
  const deviceIds = new Set(
    state.devices.filter((device) => device.mission_id === missionId)
      .map((device) => device.device_id),
  )
  for (const participant of state.missionParticipants) {
    if (
      participant.mission_id === missionId &&
      participant.removed_at === null &&
      participant.kind === 'device' &&
      participant.traccar_device_id !== null
    ) deviceIds.add(participant.traccar_device_id)
  }
  const periods = [
    ...outings.map((outing) => ({
      period_kind: 'outing' as const,
      period_id: outing.id,
    })),
    { period_kind: 'unassigned' as const, period_id: '' },
  ]
  const chunks = [...deviceIds].sort().flatMap((deviceId) => periods.map((period) => {
    const positions = readBrowserCoveragePositions(state, missionId, deviceId, period, outings)
    const revision = positions.length + 1 + boundaryRevision
    return {
      key: { device_id: deviceId, ...period },
      contentRev: revision,
      builtRev: revision,
      fixCount: positions.length,
      exactCount: positions.length,
      fixDigest: positions.map((position) =>
        position.source_position_id ?? position.id).join('\n'),
      minTs: positions[0]?.timestamp ?? null,
      maxTs: positions.at(-1)?.timestamp ?? null,
    }
  }))
  const pendingBackfills = state.participantBackfillCheckpoints.filter(
    (checkpoint) => checkpoint.mission_id === missionId && checkpoint.completed === 0,
  ).length
  return {
    changeSeq: state.positions.filter((position) => position.mission_id === missionId).length +
      outings.length + pendingBackfills + boundaryRevision,
    enumerated: true,
    pendingInvalidation: false,
    backfillIncomplete: pendingBackfills > 0,
    outings: outings.map((outing) => ({
      id: outing.id,
      label: outing.label,
      started_at: outing.started_at,
      ended_at: outing.ended_at,
    })),
    chunks,
  }
}

/** Allows Chromium coverage tests to hold a real controller load in progress. */
async function waitForBrowserCoverageValidationDelay(): Promise<void> {
  const raw = window.sessionStorage.getItem('sartracker:browser-harness:coverage-delay-ms')
  if (raw === null) return
  const milliseconds = Number(raw)
  if (!Number.isFinite(milliseconds) || milliseconds <= 0 || milliseconds > 5_000) return
  await new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds))
}

/** Materializes a small GeoJSON stand-in for mocked browser validation only. */
function createBrowserCoverageTileCatalog(
  state: BrowserHarnessState,
  missionId: string,
  requestedChunks: readonly {
    readonly key: CoverageManifest['chunks'][number]['key']
    readonly contentRev: number
  }[],
): CoverageTileCatalog {
  const manifest = createBrowserCoverageManifest(state, missionId)
  const outings = state.outings.filter((outing) => outing.mission_id === missionId)
  const requested = new Map(requestedChunks.map((chunk) => [
    `${chunk.key.device_id}\u0000${coveragePeriodKey(chunk.key)}`,
    chunk,
  ]))
  const delivered = manifest.chunks.flatMap((chunk) => {
    const request = requested.get(`${chunk.key.device_id}\u0000${coveragePeriodKey(chunk.key)}`)
    return request?.contentRev === chunk.contentRev
      ? [{ key: chunk.key, contentRev: chunk.contentRev }]
      : []
  })
  const removed = readBrowserRemovedPositionIds(state.missionEvents, missionId)
  const removedAt = (deviceId: string) => state.positions.filter(row => row.device_id === deviceId && removed.has(row.id))
    .map(row => Date.parse(row.timestamp)).sort((a, b) => a - b)
  const boundaries = createTrailBoundaries(
    findMission(missionId, state.missions)?.trail_pauses ?? [], outings,
    state.missionParticipants.filter(row => row.mission_id === missionId),
    state.groupMembershipEvents.filter(row => row.mission_id === missionId),
    state.participantBackfillCheckpoints.filter(row => row.mission_id === missionId),
  )
  const features = manifest.chunks.flatMap((chunk) => {
    if (!requested.has(`${chunk.key.device_id}\u0000${coveragePeriodKey(chunk.key)}`)) return []
    const positions = readBrowserCoveragePositions(
      state,
      missionId,
      chunk.key.device_id,
      chunk.key,
      outings,
    )
    return createTrailPath(positions, boundaries(chunk.key.device_id), undefined, removedAt(chunk.key.device_id)).map(({ coordinates, gap }, index) => ({
      type: 'Feature' as const,
      id: `cov:${missionId}:${chunk.key.device_id}:${coveragePeriodKey(chunk.key)}:${index}`,
      geometry: coordinates.length === 1
        ? { type: 'Point' as const, coordinates: coordinates[0]! }
        : { type: 'LineString' as const, coordinates },
      properties: {
        ...(gap ? { trail_gap: 1 } : {}),
        device_id: chunk.key.device_id,
        period_kind: chunk.key.period_kind,
        period_id: chunk.key.period_id,
        content_rev: chunk.contentRev,
      },
    }))
  })
  const periodRevisions = new Map<string, number[]>()
  for (const chunk of manifest.chunks) {
    if (!requested.has(`${chunk.key.device_id}\u0000${coveragePeriodKey(chunk.key)}`)) continue
    const periodKey = coveragePeriodKey(chunk.key)
    const revisions = periodRevisions.get(periodKey) ?? []
    revisions.push(chunk.contentRev)
    periodRevisions.set(periodKey, revisions)
  }
  return {
    missionId,
    periods: [...periodRevisions.entries()].map(([periodKey, revisions]) => ({
      periodKey,
      revisionDigest: `browser-${revisions.join('-')}`,
    })),
    delivered,
    browserHarnessGeoJson: { type: 'FeatureCollection', features },
  }
}

function readBrowserCoveragePositions(
  state: BrowserHarnessState,
  missionId: string,
  deviceId: string,
  period: { readonly period_kind: 'outing' | 'unassigned'; readonly period_id: string },
  outings: readonly Outing[],
): readonly Position[] {
  const removed = readBrowserRemovedPositionIds(state.missionEvents, missionId)
  return state.positions
    .filter((position) => position.mission_id === missionId && position.device_id === deviceId && !removed.has(position.id))
    .filter((position) => {
      const containing = outings.find((outing) =>
        outing.started_at <= position.timestamp &&
        (outing.ended_at === null || position.timestamp < outing.ended_at))
      return period.period_kind === 'unassigned'
        ? containing === undefined
        : containing?.id === period.period_id
    })
    .toSorted(compareBrowserHarnessPositions)
}

function calculatePausedSeconds(pauseTime: string | null): number {
  if (pauseTime === null) {
    return 0
  }

  return Math.max(0, Math.floor((Date.now() - Date.parse(pauseTime)) / 1000))
}

let browserArchiveOperationSequence = 0

/** Creates one UUID-shaped operation identity for the browser-only custody flow. */
function createBrowserArchiveOperationId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  browserArchiveOperationSequence += 1
  const seed = createBrowserSyntheticArchiveDigest(
    `${Date.now()}\u0000${browserArchiveOperationSequence}`,
  ).slice(0, 32)
  return `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}`
    + `-8${seed.slice(17, 20)}-${seed.slice(20, 32)}`
}

/** Renders one browser-only eight-by-five Crockford recovery-code stand-in. */
function createBrowserArchiveRecoveryCode(operationId: string): string {
  const seed = createBrowserSyntheticArchiveDigest(`recovery\u0000${operationId}`)
  const characters = Array.from({ length: 40 }, (_unused, index) => {
    const first = Number.parseInt(seed[(index * 2) % seed.length] ?? '0', 16)
    const second = Number.parseInt(seed[(index * 2 + 1) % seed.length] ?? '0', 16)
    return BROWSER_ARCHIVE_RECOVERY_ALPHABET[(first * 16 + second) % 32]
  })
  return Array.from({ length: 8 }, (_unused, index) =>
    characters.slice(index * 5, index * 5 + 5).join('')).join('-')
}

/** Rejects an operation identity that does not match the desktop UUID envelope. */
function normalizeBrowserArchiveOperationId(value: string): string {
  if (typeof value !== 'string' || !BROWSER_ARCHIVE_OPERATION_ID.test(value)) {
    throw new Error('Mission archive operation identity is invalid.')
  }
  return value
}

/** Mirrors one closed desktop cleanup failure without reflecting credentials. */
function browserCleanupError(
  code: 'ARCHIVE_CLEANUP_NOT_ELIGIBLE' | 'ARCHIVE_CLEANUP_WRONG_KEY',
  message: string,
): Error & { readonly code: typeof code } {
  return Object.assign(new Error(message), { code })
}

/** Applies the desktop passphrase floor in browser validation mode. */
function normalizeBrowserArchivePassphrase(value: string): string {
  if (typeof value !== 'string') {
    throw new Error('Archive passphrase is invalid.')
  }
  const encodedBytes = new TextEncoder().encode(value).byteLength
  const classes = [/[a-z]/u, /[A-Z]/u, /[0-9]/u, /[^A-Za-z0-9]/u]
    .filter((pattern) => pattern.test(value)).length
  const containsControlCharacter = Array.from(value)
    .some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)
  if (value.length < 14 || encodedBytes > 1_024 || containsControlCharacter || classes < 3) {
    throw new Error(
      'Archive passphrase must contain at least 14 characters, combine three character classes, and fit the supported bound.',
    )
  }
  return value
}

/** Requires the canonical per-archive recovery-code rendering. */
function normalizeBrowserArchiveRecoveryCode(value: string): string {
  if (typeof value !== 'string' || !BROWSER_ARCHIVE_RECOVERY_CODE.test(value)) {
    throw new Error('Archive recovery code must be one exact eight-by-five Crockford code.')
  }
  return value
}

/** Drops expired browser-only recovery confirmations without persisting secrets. */
function sweepExpiredBrowserArchiveIssuances(
  issuances: Map<string, BrowserArchiveRecoveryIssuance>,
): void {
  const observedAt = Date.now()
  for (const [operationId, issuance] of issuances) {
    if (issuance.expiresAtMs <= observedAt) issuances.delete(operationId)
  }
}

/** Produces a stable non-cryptographic browser fixture digest with SHA-256 field shape. */
function createBrowserSyntheticArchiveDigest(value: string): string {
  return Array.from({ length: 8 }, (_unused, blockIndex) => {
    let hash = (0x811c9dc5 ^ blockIndex) >>> 0
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index) + blockIndex * 257
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(16).padStart(8, '0')
  }).join('')
}

/** Digests one browser-only secret so session state never retains plaintext custody data. */
function createBrowserSyntheticSecretDigest(value: string): string {
  return createBrowserSyntheticArchiveDigest(`browser-secret\u0000${value}`)
}

/** Estimates a deterministic positive ciphertext size for one mission-scoped browser fixture. */
function createBrowserSyntheticArchiveSize(
  state: BrowserHarnessState,
  missionId: string,
): number {
  const missionScopedRows = [
    state.missions,
    state.devices,
    state.positions,
    state.outings,
    state.missionTeams,
    state.missionParticipants,
    state.groupMembershipEvents,
    state.participantBackfillCheckpoints,
    state.markers,
    state.drawings,
    state.helicopters,
    state.gpxImports,
    state.searchAreas,
    state.searchAssignments,
    state.searchPasses,
    state.missionEvents,
  ].reduce((count, entries) => count + entries.filter((entry) =>
    'mission_id' in entry && entry.mission_id === missionId).length, 0)
  return 4_096 + missionScopedRows * 512
}

function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `${prefix}-${crypto.randomUUID()}`
  }

  return `${prefix}-${Date.now()}`
}

function upsertMarker(markers: readonly Marker[], marker: Marker): readonly Marker[] {
  const existingIndex = markers.findIndex((candidate) => candidate.id === marker.id)
  if (existingIndex === -1) {
    return [...markers, marker]
  }

  return markers.map((candidate) => (candidate.id === marker.id ? marker : candidate))
}

function upsertDevice(devices: readonly Device[], device: Device): readonly Device[] {
  const existingIndex = devices.findIndex(
    (candidate) =>
      candidate.mission_id === device.mission_id && candidate.device_id === device.device_id,
  )
  if (existingIndex === -1) {
    return [...devices, device]
  }

  return devices.map((candidate, index) => (index === existingIndex ? device : candidate))
}

function upsertDrawing(drawings: readonly Drawing[], drawing: Drawing): readonly Drawing[] {
  const existingIndex = drawings.findIndex((candidate) => candidate.id === drawing.id)
  if (existingIndex === -1) {
    return [...drawings, drawing]
  }

  return drawings.map((candidate) => (candidate.id === drawing.id ? drawing : candidate))
}

function upsertHelicopter(
  helicopters: readonly Helicopter[],
  helicopter: Helicopter,
): readonly Helicopter[] {
  const filtered = helicopters.filter(
    (candidate) =>
      candidate.id !== helicopter.id &&
      !(candidate.mission_id === helicopter.mission_id && candidate.slot_key === helicopter.slot_key),
  )
  return [...filtered, helicopter]
}

function upsertGpxImport(
  gpxImports: readonly GpxTrackImport[],
  gpxImport: GpxTrackImport,
): readonly GpxTrackImport[] {
  const existingIndex = gpxImports.findIndex((candidate) => candidate.id === gpxImport.id)
  if (existingIndex === -1) {
    return [...gpxImports, gpxImport]
  }

  return gpxImports.map((candidate) =>
    candidate.id === gpxImport.id ? gpxImport : candidate,
  )
}

function upsertByStableId<T extends { readonly id: string }>(
  entries: readonly T[],
  next: T,
): readonly T[] {
  return entries.some((entry) => entry.id === next.id)
    ? entries.map((entry) => entry.id === next.id ? next : entry)
    : [...entries, next]
}

/** Audit reason on the startup pause of a mission found running (mirrors the Electron store). */
const RECOVERY_HOLD_REASON = 'recovery_hold'

/** Reports whether the pause in force is a startup recovery hold (DON-283). */
/** Preserve pause identity even if the laptop clock repeats an instant. */
function harnessPauseEvent(state: BrowserHarnessState, mission: Mission) {
  return state.missionEvents.findLast(e => e.mission_id === mission.id && e.event_type === 'mission_paused'
    && e.timestamp === mission.pause_time)
}

/** Stage a new outing and its receipt before the single browser-session save. */
function startHarnessDay(state: BrowserHarnessState, mission: Mission, label: string, start: string): BrowserHarnessState {
  const timestamp = new Date().toISOString()
  const outing: Outing = { id: createId('outing'), mission_id: mission.id, label: normalizeHarnessOutingLabel(label),
    started_at: start, ended_at: null, created_at: timestamp, updated_at: timestamp }
  assertHarnessOutingWindow(mission, outing, state.outings.filter(o => o.mission_id === mission.id))
  return { ...state, outings: [...state.outings, outing],
    missionEvents: appendEvent(state.missionEvents, mission.id, 'outing_started', timestamp,
      { outing_id: outing.id, label: outing.label, started_at: outing.started_at }) }
}

/** Validate both boundaries and any search passes without exposing an intermediate mission. */
function resumeHarnessDay(state: BrowserHarnessState, mission: Mission, day: StartSearchDay, stamp: string): BrowserHarnessState {
  const active = state.outings.find(o => o.mission_id === mission.id && o.ended_at === null)
  if (!mission.pause_time || !day.pauseEventId || harnessPauseEvent(state, mission)?.id !== day.pauseEventId
    || isOnRecoveryHold(mission, state.missionEvents) || (active
      ? (Object.keys(active) as (keyof Outing)[]).some(k => active[k] !== day.previous?.[k])
      : day.previous !== null)) throw new Error('The pause or outing changed. Check Mission and try again.')
  if (stamp < mission.pause_time) throw new Error('Check the clock before starting a new day.')
  if (!active) return startHarnessDay(state, mission, day.label, stamp)
  const ended = { ...active, ended_at: mission.pause_time, updated_at: stamp }
  assertHarnessOutingWindow(mission, ended, state.outings.filter(o => o.mission_id === mission.id))
  assertHarnessRecordedSearchPassesFitOuting(ended, state.searchAssignments, state.searchPasses)
  return startHarnessDay({ ...state, outings: state.outings.map(o => o === active ? ended : o),
    missionEvents: appendEvent(state.missionEvents, mission.id, 'outing_ended', stamp,
      { outing_id: active.id, ended_at: ended.ended_at }) }, mission, day.label, stamp)
}

function isOnRecoveryHold(mission: Mission, events: readonly MissionEvent[]): boolean {
  const pauseEvent = [...events].reverse().find((event) =>
    event.mission_id === mission.id
    && event.event_type === 'mission_paused'
    && event.timestamp === mission.pause_time)
  if (pauseEvent === undefined || pauseEvent.details_json === null) {
    return false
  }
  try {
    return (JSON.parse(pauseEvent.details_json) as { reason?: unknown }).reason === RECOVERY_HOLD_REASON
  } catch {
    return false
  }
}

function appendEvent(
  events: readonly HarnessMissionEvent[],
  missionId: string,
  eventType: string,
  timestamp: string,
  details: Record<string, unknown>,
  eventId?: string,
  recordedAt: string = timestamp,
): readonly HarnessMissionEvent[] {
  return [
    ...events,
    {
      id: eventId ?? createId('event'),
      mission_id: missionId,
      event_type: eventType,
      timestamp,
      details_json: JSON.stringify(details),
      recorded_at: recordedAt,
    },
  ]
}
