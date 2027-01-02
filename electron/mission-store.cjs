const fs = require('node:fs/promises')
const fsSync = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { readBoundedGpxSource } = require('./gpx-source-reader.cjs')
const { createSavedGpxMapReader } = require('./gpx-saved-map.cjs')
const { canTrustGpxStatFingerprint } = require('./gpx-watched-fingerprint.cjs')
const { MAX_CORRECTION_REASON_BYTES } = require('./correction-reason-limit.cjs')
const {
  approvalEvidence, assertClosedEditApproved, recordClosedEditApproval, requireEvidenceLossApproval,
  requireLostHistoryApproval, requireUnlockApproval,
} = require('./closed-edit-authority.cjs')
const {
  LOST_HISTORY_EVENT, buildLostHistoryRecord, lostHistoryEventId, lostHistoryRecordFits,
  readMissingHistory, readSavedLostHistory, stampMissingHistory,
} = require('./lost-history.cjs')
const { normalizeMarkerGridReference, retainMarkerGridReference } = require('../shared/marker-grid-reference.mjs')
const { areaDays, dayAssociation } = require('../shared/day-items.mjs')
const { verifyAircraftRecord, validAircraftHeading } = require('../shared/helicopter-record.mjs')

const Database = require('better-sqlite3')
const { DATABASE_FILE_NAME, liveStorageFailure } = require('./live-mission-storage.cjs')
const { createBulkDeviceObservationWriter } = require('./bulk-device-observations.cjs')
const { missionCounterContext } = require('./mission-counter-context.cjs')

// Associates each open SQLite handle with its in-process archive-correction
// writer fence. Mutation helpers below receive only the database handle, so a
// weak association keeps the fence at the store boundary without leaking
// closed stores.
const archiveCorrectionWriterGuards = new WeakMap()
/** Stores still rechecking an earlier version's correction block, shown as recovery in progress. */
const correctionCommitRechecks = new WeakSet()

const { createBreadcrumbQuerySessionRegistry } = require('./breadcrumb-query-session-registry.cjs')
const { startBreadcrumbQuerySession } = require('./breadcrumb-query-session.cjs')
const {
  runBreadcrumbDotQueryInWorker,
} = require('./breadcrumb-dot-query-runner.cjs')
const {
  runMissionReviewReadQueryInWorker,
} = require('./mission-review-read-query-runner.cjs')
const { runMissionReplayInWorker } = require('./mission-replay-runner.cjs')
const { createMissionReplayMapReader } = require('./mission-replay-map-reader.cjs')
const { normalizeReplayWorkerQuery } = require('./mission-replay-query.cjs')
const { runSearchOperationPageInWorker } = require('./search-operations-page-runner.cjs')
const {
  runSqliteBackupInWorker,
  runSqliteIntegrityCheckInWorker,
} = require('./sqlite-backup-runner.cjs')
const { cleanupBackupTemporaryFiles } = require('./backup-temporary-cleanup.cjs')
const { runGpxEvidenceImportInWorker } = require('./gpx-evidence-import-runner.cjs')
const {
  startLegacyEvidenceBackfillWorker,
} = require('./legacy-evidence-backfill-runner.cjs')
const {
  DEFAULT_PAGE_BYTE_LIMIT,
  compactGpxDisplayGeometry,
  listGpxImportProjectionPage,
  listRetiredGpxPage,
  RETIRED_GPX_IMPORT_PREDICATE,
  listGpxImportRevisionProjectionPage,
  projectGpxRevisionMetadata,
  listGpxMapProjectionPage,
  packGpxRendererPage,
} = require('./gpx-renderer-boundary.cjs')
const { validateSqliteSnapshotSanity } = require('./sqlite-snapshot-sanity.cjs')
const { isStrictTrackingTimestamp } = require('./tracking-timestamp.cjs')
const {
  compareStringsByCodeUnit,
} = require('./deterministic-string-order.cjs')
const {
  canonicalizeAcceptedPosition,
  classifyPositionIngest,
} = require('./position-ingest-policy.cjs')
const {
  listIngestAnomalies,
  recordConflictAnomaly,
  recordRejectedAnomaly,
  countStoreWriteAnomalies,
  recordStoreRejectedPosition,
  summarizeIngestAnomalies,
} = require('./ingest-anomaly-ledger.cjs')
const {
  createIngestAnomalyOutbox,
} = require('./ingest-anomaly-outbox.cjs')
const { writeFileDurably } = require('./durable-file.cjs')
const {
  backfillLegacyArchiveRegistry,
  createArchiveRegistry,
  readLegacyArchiveRegistryBackfillPending,
} = require('./archive-registry.cjs')
const {
  ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY,
  hasOtherArchiveCustodyClaim,
  readExactArchiveRequestDetails,
  createArchiveCustodyJournal,
} = require('./archive-custody-journal.cjs')
const { createCancelledArchiveLeftoverCleanup } = require('./archive-cancelled-leftovers.cjs')
const {
  hasCorrectionAttachmentCustody,
} = require('./archive-correction-custody.cjs')
const {
  startArchiveCorrectionAttachmentRecovery,
} = require('./archive-correction-custody-recovery-runner.cjs')
const { startArchiveCorrectionRecheck } = require('./archive-correction-recheck-runner.cjs')
const {
  mayRecheckCorrectionCommit,
  recordCorrectionCommitUnverified,
  releaseReverifiedCorrectionCommit,
} = require('./archive-correction-reverification.cjs')
const {
  startArchiveCustodyOperation,
} = require('./archive-custody-operation-runner.cjs')
const { startArchiveVerifyWorker } = require('./archive-verify-runner.cjs')
const { startArchivePlaintextSweep } = require('./archive-plaintext-sweep-runner.cjs')
const { startArchiveCorrectionWorker } = require('./archive-correction-runner.cjs')
const {
  startArchiveLegacyPredecessorHash,
} = require('./archive-legacy-predecessor-runner.cjs')
const { startMissionArchiveCreateWorker } = require('./mission-archive-runner.cjs')
const { startArchiveCleanupWorker } = require('./archive-cleanup-runner.cjs')
const {
  startArchiveCleanupCredentialCheck,
} = require('./archive-cleanup-credential-runner.cjs')
const { createArchiveCleanupCoordinator } = require('./archive-cleanup.cjs')
const { startCleanupPreview } = require('./archive-cleanup-preview.cjs')
const {
  assertArchiveCleanupMembershipGeneration,
  installArchiveCleanupMembershipTriggers,
  readArchiveCleanupMembershipGeneration,
} = require('./archive-cleanup-membership.cjs')
const {
  ensureSearchOperationsGenerationSchema,
  installSearchOperationsGenerationTriggers,
} = require('./search-operations-generation.cjs')
const {
  deriveArchiveLifecycleEventId,
  readCurrentMissionFinalizationBoundary,
  prepareCurrentMissionFinalizationRead,
  withPreparedMissionFinalizationRead,
} = require('./mission-finalization-boundary.cjs')
const {
  assertMissionLiveReviewAvailable: assertMissionLiveReviewSnapshotAvailable,
  CORRECTION_UNVERIFIED_GUIDANCE,
  PHOTO_RECORDS_CONFLICT_GUIDANCE,
  isCorrectionCommitUnverified,
  readMissionLiveReviewStorageState,
} = require('./mission-live-review-access.cjs')
const {
  normalizeCustodyFileIdentity,
  withPinnedCustodyFileIdentity,
} = require('./archive-custody-file.cjs')

const { createZipArchive, readZipArchive } = require('./zip-archive.cjs')
const { createOutingStore } = require('./outing-store.cjs')
const { readTrailPauses, readSuspectFixes, invalidateTrailGeometry } = require('./trail-boundaries.cjs')
const {
  assertLegacyMissionObjectBackfillSettled,
  backfillLegacyMissionObjectVersions,
  createMissionEvidenceVersionStore,
  initializeLegacyMissionObjectVersionBackfill,
  readLegacyMissionObjectBackfillPending,
} = require('./mission-evidence-version-store.cjs')
const {
  assertLegacyEventProvenanceReady,
  backfillLegacyEventProvenance,
  initializeLegacyEventProvenanceBackfill,
  readLegacyEventProvenanceBackfillPending,
} = require('./mission-event-provenance-backfill.cjs')
const {
  assertMissionParticipantBackfillComplete,
  createParticipantStore,
  insertBackfillCheckpoint,
} = require('./participant-store.cjs')
const { createResponsiveMissionWriter } = require('./responsive-mission-writer.cjs')
const { readCustodyV2, readRecordedAttachmentCustody } = require('./archive-attachments.cjs')
const { PHOTO_RECORDS_CONFLICT } = require('./archive-correction-unlock-event.cjs')
const { runOutingFixSummaryInWorker } = require('./outing-fix-summary-runner.cjs')
const { REMOVED_PART, createRemovalEventId } = require('./breadcrumb-removals.cjs')
const { createBreadcrumbRemovalStore } = require('./breadcrumb-removal-store.cjs')
const { runCoverageQueryInWorker } = require('./coverage-query-runner.cjs')
const {
  assertCoverageClaimMatchesDatabase,
  assertCoverageManifestOutings,
  assertCoverageResultInventory,
  readCurrentCoverageInventory,
} = require('./coverage-query-result-attestation.cjs')
const {
  normalizeCoverageWorkerResult,
} = require('./coverage-query-result-envelope.cjs')
const { normalizeCoverageTileAddress } = require('./coverage-tile-address.cjs')
const { createCoverageTileRunner } = require('./coverage-tile-runner.cjs')
const { projectCoverageRendererFailure } = require('./coverage-renderer-failure.cjs')
const {
  assertCoverageBuildCoverage,
  assertCoverageBuildSummaries,
} = require('./coverage-build-attestation.cjs')
const {
  createCoverageChunkIdentity,
  normalizeCoverageCatalogInput,
  normalizeCoverageCatalogWorkerResult,
  normalizeCoverageMissionId,
  normalizeCoverageSelectedKeys,
} = require('./coverage-worker-envelope.cjs')
const {
  appendCoverageInvalidation,
  applyCoverageChunkBuild,
  applyCoverageChunkBuilds,
  applyCoverageEnumeration,
  applyCoverageInvalidationDrain,
  applyCoverageManifestInventory,
  bumpCoverageChangeSequence,
  invalidateCoverageForMissedProvenancePromotions,
  normalizeCoverageInvalidationDrain,
  recordAcceptedCoveragePositions,
} = require('./coverage-ledger.cjs')
const { withdrawOpenMissionHistoryClaims } = require('./coverage-history-completeness.cjs')
const { installLiveOnlyIndexes } = require('./live-only-indexes.cjs')

// 14 added GPX restoration and its replay visibility history [DON-309].
// 15 records the optional typed Irish Grid reference on the marker [DON-393].
// 16 allows indexes on the audit event behind each GPX revision and object
// version. New stores have them; cleanup adds them to older stores [audit P5].
// 17 adds nullable, coordinator-selected outing references without any backfill.
const CURRENT_SCHEMA_VERSION = 17
// The archive table inventory stays on format 13. The copied schema_version
// row identifies the database schema inside the archive.
const ARCHIVE_FORMAT_SCHEMA_VERSION = 13
const MISSION_EVIDENCE_VERSION_SCHEMA = 12
const COVERAGE_PROMOTION_FENCE_KEY_PREFIX = 'coverage_promotion_fence:'
const LEGACY_GPX_BACKFILL_DELAY_MS = 4
const LEGACY_ARCHIVE_REGISTRY_BACKFILL_DELAY_MS = 4
const MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN = 100
const MAX_GPX_RECEIPT_RECOVERY_BYTES_PER_TURN = 1024 * 1024
const MAX_INLINE_GPX_SOURCE_BASE64_LENGTH = 256 * 1024
const MAX_ADMITTED_GPX_IMPORT_BATCHES = 4
// Two map loads can overlap; each holds one worker, connection and read snapshot.
const MAX_MISSION_REPLAY_MAP_WORKERS = 2
const BACKUP_FILE_NAME = 'mission-store.backup.sqlite'
const ARCHIVE_DIRECTORY_NAME = 'archives'
const ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY =
  'archive_correction_attachment_recovery_failure'
const ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED =
  'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED'
const ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED = 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'
const INGEST_ANOMALY_OUTBOX_DIRECTORY_NAME = 'ingest-anomaly-outbox'
const COVERAGE_TILE_CACHE_DIRECTORY_NAME = 'coverage-renderer-cache'
const ARCHIVE_VERSION = 1
const EVIDENCE_LOSS_ACKNOWLEDGEMENT_PROJECTION_PREFIX =
  'mission_evidence_loss_acknowledgement:'
const ACKNOWLEDGEABLE_INGEST_EVIDENCE_LOSS_REASONS = new Set([
  'mission_persistence_failed',
  'renderer_pending_evidence_lost',
  'renderer_pending_capacity_exhausted',
])
const MAX_SEARCH_OPERATION_ID_LENGTH = 200
const MAX_SEARCH_OPERATION_LINK_COUNT = 200
const MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH = 120
const MAX_SEARCH_OPERATION_NOTES_LENGTH = 2_000
// Room for the longest accepted name and reason (2,160 characters) at six bytes
// each, the most JSON can need, so a saved acknowledgement is never ignored.
const MAX_EVIDENCE_LOSS_ACKNOWLEDGEMENT_BYTES = 16 * 1024
const CLOSED_EDIT_SUBJECTS = new Set([
  'markers', 'drawings', 'helicopters', 'search_areas', 'search_assignments', 'search_passes', 'outings', 'gpx_track_imports',
])
const MAX_MARKER_TREATMENT_LOG_BYTES = 512 * 1_024
const MAX_SEARCH_OPERATION_TIMESTAMP_LENGTH = 64
const MAX_SEARCH_AREA_GEOMETRY_LENGTH = 512 * 1_024
const MAX_SEARCH_ADVISORY_COVERAGE_LENGTH = 512 * 1_024
const MAX_MUTABLE_EVIDENCE_GEOMETRY_BYTES = 512 * 1_024
const MAX_MUTABLE_EVIDENCE_METADATA_BYTES = 512 * 1_024
const MAX_MUTABLE_EVIDENCE_COORDINATES = 50_000
const MAX_MUTABLE_EVIDENCE_NESTING_DEPTH = 16
const MAX_MUTABLE_EVIDENCE_PATH_LENGTH = 4_096
const MAX_GPX_RENDERER_ID_LENGTH = 1_000
const MAX_RENDERER_EVIDENCE_MISSION_ID_LENGTH = 1_000
const MAX_GPX_RENDERER_OUTING_ID_LENGTH = 200
const MAX_GPX_RENDERER_ACTOR_LENGTH = 120
const MAX_GPX_ISSUE_FILE_NAME_LENGTH = 500
const MAX_GPX_ISSUE_HASH_LENGTH = 128
const MAX_GPX_ISSUE_REASON_LENGTH = 1_000
const MAX_GPX_ISSUE_TIMESTAMP_LENGTH = 64
const GPX_ISSUE_TRUNCATION_SUFFIX = '… [truncated for renderer]'
const MAX_MISSION_NAME_BYTES = 1_024
const ARCHIVE_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

/** Waits for the shared dot/line worker slot without trapping a cancelled queued session. */
function waitForBreadcrumbWorkerSlot(previous, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const error = new Error('Breadcrumb query was cancelled before worker admission.')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) abort()
      else resolve()
    }, (error) => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
  })
}

/** Validates the opaque renderer correlation key used only for worker cancellation. */
function normalizeBreadcrumbQueryRequestId(value, required) {
  if (value === undefined && required === false) {
    return null
  }
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 120 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  ) {
    throw new Error('Breadcrumb query request ID is invalid.')
  }
  return value
}

/** Validates the opaque renderer correlation key used for Review worker cancellation. */
function normalizeMissionReviewRequestId(value, required) {
  if (value === undefined && required === false) return null
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 140 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  ) {
    throw new Error('Mission Review request ID is invalid.')
  }
  return value
}

/** Validates an opaque renderer correlation key used for outing-summary cancellation. */
function normalizeOutingFixSummaryRequestId(value, required) {
  if (value === undefined && required === false) return null
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 140 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  ) {
    throw new Error('Outing fix-summary request ID is invalid.')
  }
  return value
}

/** Validates the opaque renderer key used only for coverage-worker cancellation. */
function normalizeCoverageQueryRequestId(value, required) {
  if (value === undefined && required === false) return null
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 140 ||
    !/^[A-Za-z0-9._:-]+$/u.test(value)
  ) {
    throw new Error('Coverage query request ID is invalid.')
  }
  return value
}

/** Validates the opaque worker stage token returned to one renderer activation. */
function normalizeCoverageTileActivationId(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 100 ||
    !/^coverage-stage-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[1-9][0-9]*$/u.test(value)
  ) {
    throw new Error('Coverage tile catalog activation ID is invalid.')
  }
  return value
}

/** Authorizes a bounded claim request against the current canonical inventory. */
function normalizeCoverageClaimInput(database, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Coverage claim request is invalid.')
  }
  const missionId = normalizeCoverageMissionId(value.missionId)
  getMission(database, missionId)
  const allowed = readCurrentCoverageInventory(database, missionId)
  const selectedKeys = normalizeCoverageSelectedKeys(value.selectedKeys, allowed.size)
  for (const key of selectedKeys) {
    if (!allowed.has(createCoverageChunkIdentity(key))) {
      throw new Error('Coverage claim key is not in the current mission inventory.')
    }
  }
  return { missionId, selectedKeys }
}

/** Authorizes a bounded catalog request and its exact current ledger revisions. */
function normalizeAuthorizedCoverageCatalogInput(database, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Coverage tile catalog request is invalid.')
  }
  const missionId = normalizeCoverageMissionId(value.missionId)
  getMission(database, missionId)
  const allowed = readCurrentCoverageInventory(database, missionId)
  const normalized = normalizeCoverageCatalogInput(value, allowed.size)
  const readRevision = database.prepare(`SELECT content_rev FROM coverage_chunks
    WHERE mission_id = ? AND device_id = ? AND period_kind = ? AND period_id = ?`)
  for (const descriptor of normalized.chunks) {
    if (!allowed.has(createCoverageChunkIdentity(descriptor.key))) {
      throw new Error('Coverage catalog key is not in the current mission inventory.')
    }
    const row = readRevision.get(
      missionId,
      descriptor.key.device_id,
      descriptor.key.period_kind,
      descriptor.key.period_id,
    )
    // A chunk that moved on since the renderer read it may still be served at the
    // revision the tile worker already holds; the worker refuses to build any
    // other revision, and the result names it as moved [DON-338 COV-2]. A
    // missing chunk or a revision the ledger never reached is not a live race.
    if (row === undefined || row.content_rev < descriptor.contentRev) {
      throw createCoverageRevisionMovedError('Coverage catalog chunk does not match its current revision.')
    }
  }
  return normalized
}

/** Brands an expected revision race separately from authority or attestation failures. */
function createCoverageRevisionMovedError(message) {
  const error = new Error(`coverage-revision-moved: ${message}`)
  error.code = 'coverage-revision-moved'
  return error
}

/** Copies exact query-worker summaries into a main-owned, revision-bound oracle. */
function createCoverageManifestBuildEvidence(manifest) {
  return new Map(manifest.chunks.map((chunk) => [
    createCoverageChunkIdentity(chunk.key),
    {
      key: { ...chunk.key },
      contentRev: chunk.contentRev,
      fix_count: chunk.exactCount,
      fix_digest: chunk.exactDigest,
      min_ts: chunk.exactMinTs,
      max_ts: chunk.exactMaxTs,
    },
  ]))
}

/** Requires every catalog descriptor to match a prior exact off-main manifest summary. */
function readCoverageManifestBuildEvidence(evidenceByMission, input) {
  if (input.chunks.length === 0) return []
  const missionEvidence = evidenceByMission.get(input.missionId)
  if (missionEvidence === undefined) {
    throw new Error('Coverage tile catalog has no exact manifest attestation.')
  }
  return input.chunks.map((descriptor) => {
    const summary = missionEvidence.get(createCoverageChunkIdentity(descriptor.key))
    if (summary === undefined || summary.contentRev !== descriptor.contentRev) {
      throw new Error('Coverage tile catalog diverged from its exact manifest attestation.')
    }
    return summary
  })
}

/** Returns a valid stage token only when a malformed worker result can be discarded safely. */
function readDiscardableCoverageStageId(value) {
  try {
    return normalizeCoverageTileActivationId(value?.stageId)
  } catch {
    return null
  }
}

/** Validates and copies the complete renderer-owned tile read payload. */
function normalizeCoverageTileReadInput(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Coverage tile request is invalid.')
  }
  if (
    typeof value.missionId !== 'string' ||
    value.missionId.length < 1 ||
    value.missionId.length > 100
  ) {
    throw new Error('Coverage tile mission ID is invalid.')
  }
  if (
    typeof value.periodKey !== 'string' ||
    value.periodKey.length < 1 ||
    value.periodKey.length > 200
  ) {
    throw new Error('Coverage tile period key is invalid.')
  }
  if (
    typeof value.revisionDigest !== 'string' ||
    value.revisionDigest.length < 1 ||
    value.revisionDigest.length > 100
  ) {
    throw new Error('Coverage tile revision is invalid.')
  }
  const address = normalizeCoverageTileAddress(value)
  return {
    missionId: value.missionId,
    periodKey: value.periodKey,
    revisionDigest: value.revisionDigest,
    ...address,
  }
}

/** Validates and copies renderer-owned fields for one exact coverage chunk page. */
function normalizeCoverageChunkReadInput(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Coverage chunk request is invalid.')
  }
  if (
    typeof value.missionId !== 'string' ||
    value.missionId.length < 1 ||
    value.missionId.length > 100
  ) {
    throw new Error('Coverage chunk mission ID is invalid.')
  }
  const key = value.key
  if (
    key === null ||
    typeof key !== 'object' ||
    Array.isArray(key) ||
    typeof key.device_id !== 'string' ||
    key.device_id.length < 1 ||
    key.device_id.length > 100 ||
    !['outing', 'unassigned'].includes(key.period_kind) ||
    typeof key.period_id !== 'string' ||
    key.period_id.length > 100 ||
    (key.period_kind === 'outing' && key.period_id.length < 1) ||
    (key.period_kind === 'unassigned' && key.period_id !== '')
  ) {
    throw new Error('Coverage chunk key is invalid.')
  }
  if (!Number.isSafeInteger(value.expectedContentRev) || value.expectedContentRev < 1) {
    throw new Error('Coverage chunk revision is invalid.')
  }
  const cursor = value.cursor
  if (
    cursor !== undefined && cursor !== null &&
    (
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      !isStrictTrackingTimestamp(cursor.timestamp) ||
      typeof cursor.id !== 'string' ||
      cursor.id.length < 1 ||
      cursor.id.length > 100
    )
  ) {
    throw new Error('Coverage chunk cursor is invalid.')
  }
  if (
    value.limit !== undefined &&
    (!Number.isSafeInteger(value.limit) || value.limit < 1 || value.limit > 10_000)
  ) {
    throw new Error('Coverage chunk page limit is invalid.')
  }
  return {
    missionId: value.missionId,
    key: {
      device_id: key.device_id,
      period_kind: key.period_kind,
      period_id: key.period_id,
    },
    expectedContentRev: value.expectedContentRev,
    ...(cursor === undefined || cursor === null
      ? {}
      : { cursor: { timestamp: cursor.timestamp, id: cursor.id } }),
    ...(value.limit === undefined ? {} : { limit: value.limit }),
  }
}

/**
 * Creates the Electron SQLite mission store.
 */
function createElectronMissionStore(options) {
  const databasePath = path.join(options.userDataPath, DATABASE_FILE_NAME)
  const verifyGpxMapPage = createSavedGpxMapReader(databasePath)
  const backupPath = path.join(options.userDataPath, BACKUP_FILE_NAME)
  const archiveDirectory = path.join(options.userDataPath, ARCHIVE_DIRECTORY_NAME)
  const ingestAnomalyOutboxDirectory = path.join(
    options.userDataPath,
    INGEST_ANOMALY_OUTBOX_DIRECTORY_NAME,
  )
  const finalizeMissionFaultInjection = options.finalizeMissionFaultInjection ?? {}
  const archiveFaultInjection = options.archiveFaultInjection ?? {}
  const archiveLifecycleFaultInjection = options.archiveLifecycleFaultInjection ?? {}
  const archiveCorrectionFaultInjection = options.archiveCorrectionFaultInjection ?? {}
  const createArchiveCorrectionUtilityProcess = options.createArchiveCorrectionUtilityProcess
  const readArchiveFile = options.readArchiveFile ?? fs.readFile
  const storageDiagnostics = options.storageDiagnostics ?? null
  const coverageLedgerFaultInjection = options.coverageLedgerFaultInjection ?? {}
  const gpxRetirementFaultInjection = options.gpxRetirementFaultInjection ?? {}
  const gpxReceiptRecoveryFaultInjection = options.gpxReceiptRecoveryFaultInjection ?? {}
  const archiveCorrectionAttachmentRecoveryRunner = options.startArchiveCorrectionAttachmentRecovery
    ?? startArchiveCorrectionAttachmentRecovery
  const breadcrumbSessions = createBreadcrumbQuerySessionRegistry({ databasePath,
    startSession: (input) => {
      const previous = breadcrumbQueryTail
      const start = waitForBreadcrumbWorkerSlot(previous, input.signal).then(() =>
        (options.startBreadcrumbQuerySession ?? startBreadcrumbQuerySession)(input))
      // Ready means the worker has closed its SQLite snapshot. The registry
      // retains transfer/termination custody while exact-dot queries may proceed.
      breadcrumbQueryTail = Promise.all([previous,
        start.catch(() => undefined),
      ]).then(() => undefined)
      return start
    } })
  const breadcrumbDotQueryRunner =
    options.runBreadcrumbDotQueryInWorker ?? runBreadcrumbDotQueryInWorker
  const missionReviewReadQueryRunner =
    options.runMissionReviewReadQueryInWorker ?? runMissionReviewReadQueryInWorker
  const missionReplayRunner = options.runMissionReplayInWorker ?? runMissionReplayInWorker
  const searchOperationPageRunner = options.runSearchOperationPageInWorker
    ?? runSearchOperationPageInWorker
  const gpxEvidenceImportRunner = options.runGpxEvidenceImportInWorker ?? runGpxEvidenceImportInWorker
  const gpxShutdownJoinTimeoutMs = Number.isFinite(options.gpxShutdownJoinTimeoutMs)
    ? Math.max(1, Math.min(30_000, Number(options.gpxShutdownJoinTimeoutMs)))
    : 5_000
  const outingFixSummaryRunner =
    options.runOutingFixSummaryInWorker ?? runOutingFixSummaryInWorker
  const coverageQueryRunner =
    options.runCoverageQueryInWorker ?? runCoverageQueryInWorker
  const coverageTileRunner = options.coverageTileRunner ?? createCoverageTileRunner({
    databasePath,
    cacheDirectory: path.join(options.userDataPath, COVERAGE_TILE_CACHE_DIRECTORY_NAME),
    onFailure: (error) => options.onCoverageRendererFailed?.(projectCoverageRendererFailure(error)),
  })
  const onCoverageChanged = options.onCoverageChanged ?? (() => undefined)
  const coveragePerformanceByMission = new Map()
  const activeBreadcrumbQueryControllers = new Set()
  const breadcrumbDotQueryControllersByRequestId = new Map()
  const missionReviewQueryControllersByRequestId = new Map()
  const missionReplayQueryControllersByRequestId = new Map()
  const outingFixSummaryControllersByRequestId = new Map()
  const coverageQueryControllersByRequestId = new Map()
  const activeCoverageRequests = new Set()
  const activeCoverageWorkerExits = new Set()
  let coverageWorkerFault = null
  // Set when a stopped GPX batch could not be settled; later imports are refused
  // visibly until a restart recovers it, so recovery never races a running batch.
  let gpxImportQueueFault = null
  const coverageWorkerFaultWaiters = new Set()
  let coverageShutdownRequested = false
  const coverageTileControllersByRequestId = new Map()
  const activeGpxEvidenceImports = new Set()
  const activeSearchOperationPageReads = new Set()
  const attachmentLifecycleTails = new Map()
  const coverageManifestBuildEvidenceByMission = new Map()
  const activeArchiveLifecycles = new Set()
  const activeArchiveLifecyclesByOperationId = new Map()
  const activeArchiveWorkerOperations = new Set()
  let archiveCorrectionAdmission = null
  const activeLiveReviewReadsByMission = new Map()
  const cleanupReviewBarrierByMission = new Map()
  let breadcrumbQueryTail = Promise.resolve()
  let missionReviewWorkerTail = Promise.resolve()
  let missionReplayWorkerTail = Promise.resolve()
  let missionReplayMapWorkerTail = Promise.resolve()
  // Readers admitted to a map worker slot, and each map load's reader by session ID.
  const activeMissionReplayMapReaders = new Set()
  const missionReplayMapReadersBySession = new Map()
  let outingFixSummaryWorkerTail = Promise.resolve()
  let coverageChunkWorkerTail = Promise.resolve()
  const queuedGpxEvidenceImports = []
  // Watched-folder scans run one at a time to completion, so a scan's
  // "already reported" check always sees the issues earlier scans recorded.
  let watchedGpxScanTail = Promise.resolve()
  // Last observed file identity and digest per watched path, so an unchanged
  // file is skipped without being read again. In memory only: after a restart
  // the first scan re-hashes, and still writes nothing [DON-350] [M-38].
  const watchedGpxFingerprints = new Map()
  // Set when a renderer pending marker could not be written this session.
  let rendererEvidenceMarkerWriteFailed = false
  let gpxImportWorkerActive = false
  // The target may have changed since the pre-lock check at launch.
  const storageFailure = liveStorageFailure(options.userDataPath)
  if (storageFailure) throw storageFailure
  const db = new Database(databasePath)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = FULL')
  db.pragma('foreign_keys = ON')
  const migrationState = migrate(db, archiveDirectory)
  const gpxMoves = require('./gpx-file-move.cjs').createGpxMoves(db, {
    ready: (missionId, id, deferring = false) => {
      assertGpxImportAdmissionOpen()
      const mission = getActiveMission(db)
      if (mission?.id !== missionId || mission.storage_state !== 'live' || isOnRecoveryHold(db, mission)) {
        throw new Error('Open the active mission before moving a GPX file.')
      }
      if (!deferring && (activeGpxEvidenceImports.size || queuedGpxEvidenceImports.length || gpxImportWorkerActive)) {
        throw new Error('Wait for the GPX import to finish and try again.')
      }
      ensureWritableMission(db, missionId)
      assertNoUnsettledLegacyGpxTarget(db, id, missionId, null)
    },
    record: (missionId, event, details) => insertEvent(db, missionId, event, now(), details),
    afterLink: options.gpxMoveAfterLink,
  })
  const responsiveWriter = createResponsiveMissionWriter(db, {
    onSlowTransaction: (input) => {
      void safeStorageDiagnostic(() => storageDiagnostics?.recordSlowWrite?.(input))
    },
  })
  let storeClosed = false
  let shutdownSettled = Promise.resolve()
  let archiveCorrectionAttachmentRecoveryFailure = null
  let archiveCorrectionAttachmentRecoveryShutdownRequested = false
  let archiveCorrectionAttachmentRecoveryPromise = Promise.resolve()

  /** Publish the archive barrier synchronously, leaving attachment proof off the callout path. */
  function startCorrectionRecovery(expectedCorrection) {
    try {
      db.prepare(`INSERT INTO metadata (key, value) VALUES (?, 'pending')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
        ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY,
      )
      const operation = archiveCorrectionAttachmentRecoveryRunner({
        databasePath,
        expectedCorrection,
        createUtilityProcess: createArchiveCorrectionUtilityProcess,
      })
      activeArchiveWorkerOperations.add(operation)
      archiveCorrectionAttachmentRecoveryPromise = (async () => {
        try {
          await operation
          await Promise.resolve(operation.workerExited ?? operation)
          if (hasCorrectionAttachmentCustody(db)) {
            throw new Error('Archive correction recovery exited before clearing custody.')
          }
          archiveCorrectionAttachmentRecoveryFailure = null
          if (!storeClosed) {
            db.prepare('DELETE FROM metadata WHERE key = ?').run(
              ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY,
            )
          }
        } catch (error) {
          if (archiveCorrectionAttachmentRecoveryShutdownRequested
            && error?.code === 'ARCHIVE_CANCELLED') {
            return
          }
          markArchiveCorrectionAttachmentRecoveryRequired()
        } finally {
          await Promise.resolve(operation.workerExited ?? operation).catch(() => undefined)
          activeArchiveWorkerOperations.delete(operation)
        }
      })()
    } catch {
      markArchiveCorrectionAttachmentRecoveryRequired()
    }
  }

  /**
   * Rechecks a block left by an earlier version without delaying callouts. The stored
   * block stays until the proof commits; any doubt, failure or shutdown keeps it.
   */
  function startCorrectionCommitRecheck() {
    try {
      if (!mayRecheckCorrectionCommit(db)) return
      const operation = startArchiveCorrectionRecheck({ databasePath })
      activeArchiveWorkerOperations.add(operation)
      correctionCommitRechecks.add(db)
      archiveCorrectionAttachmentRecoveryPromise = (async () => {
        try {
          const { proof, code } = await operation
          if (archiveCorrectionAttachmentRecoveryShutdownRequested) return
          if (proof !== null && releaseReverifiedCorrectionCommit(db, proof,
            (missionId, eventType, details) => appendEvent(db, missionId, eventType, details))) {
            archiveCorrectionAttachmentRecoveryFailure = null
          } else {
            console.error(`Archive correction recheck did not prove the saved correction (${code ?? 'records or photos differ'}); archive work stays blocked.`)
          }
        } catch (error) {
          if (archiveCorrectionAttachmentRecoveryShutdownRequested) return
          console.error('Archive correction recheck failed; archive work stays blocked.', error)
        } finally {
          await operation.workerExited
          correctionCommitRechecks.delete(db)
          activeArchiveWorkerOperations.delete(operation)
        }
      })()
    } catch (error) {
      console.error('Archive correction recheck could not start; archive work stays blocked.', error)
    }
  }
  const existingCorrectionRecoveryFailure = db.prepare(
    'SELECT value FROM metadata WHERE key = ?',
  ).get(ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY)
  if (existingCorrectionRecoveryFailure?.value === ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED) {
    archiveCorrectionAttachmentRecoveryFailure = ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
    startCorrectionCommitRecheck()
  } else if (hasCorrectionAttachmentCustody(db)) {
    startCorrectionRecovery()
  } else {
    // A cleared SQLite custody record is the durable completion point. A
    // leftover marker means the utility committed reconciliation before main
    // could clear its renderer-facing blocker during the previous shutdown.
    if (existingCorrectionRecoveryFailure !== undefined) {
      db.prepare('DELETE FROM metadata WHERE key = ?').run(
        ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY,
      )
    }
  }
  const archiveRegistry = createArchiveRegistry({
    db,
    runReconciliationWrite: (execute, signal) => responsiveWriter.run(execute, { signal }),
    archiveDirectory,
    appendAuditEvent: (missionId, eventType, details) =>
      appendEvent(db, missionId, eventType, details),
    ...(options.startArchiveCustodyReconciliation === undefined
      ? {}
      : { startCustodyReconciliation: options.startArchiveCustodyReconciliation }),
  })
  const archiveCreateRunner = options.startMissionArchiveCreateWorker
    ?? startMissionArchiveCreateWorker
  const archiveVerifyRunner = options.startArchiveVerifyWorker ?? startArchiveVerifyWorker
  const archivePlaintextSweepRunner = options.startArchivePlaintextSweep
    ?? startArchivePlaintextSweep
  const archiveCorrectionRunner = options.startArchiveCorrectionWorker
    ?? startArchiveCorrectionWorker
  const archiveLegacyPredecessorHashRunner = options.startArchiveLegacyPredecessorHash
    ?? startArchiveLegacyPredecessorHash
  const archiveCustodyOperationRunner = options.startArchiveCustodyOperation
    ?? startArchiveCustodyOperation
  const archiveCustodyJournal = createArchiveCustodyJournal({
    db,
    archiveDirectory,
    runCustodyOperation: (ticket, signal) => archiveCustodyOperationRunner({ ticket, signal }),
  })
  const archiveLeftoverCleanup = createCancelledArchiveLeftoverCleanup({
    db,
    archiveCustodyJournal,
    runWrite: (execute) => responsiveWriter.run(execute),
    insertEvent: (eventId, missionId, eventType, details) =>
      insertEventWithId(db, eventId, missionId, eventType, now(), details),
  })
  const archiveCleanupCredentialRunner = options.startArchiveCleanupCredentialCheck
    ?? startArchiveCleanupCredentialCheck
  const archiveCleanupWorkerRunner = options.startArchiveCleanupWorker
    ?? startArchiveCleanupWorker
  const archiveCleanupCoordinator = createArchiveCleanupCoordinator({
    db,
    schemaVersion: ARCHIVE_FORMAT_SCHEMA_VERSION,
    now,
    yieldToMain: options.yieldArchiveCleanupToMain
      ?? (() => new Promise((resolve) => setImmediate(resolve))),
    appendEvent: (missionId, eventType, timestamp, details) =>
      insertEvent(db, missionId, eventType, timestamp, details),
    ...(options.archiveCleanupBatchLimits === undefined
      ? {}
      : { batchLimits: options.archiveCleanupBatchLimits }),
  })

  /** Refuses new live Review reads while cleanup is waiting to own that mission. */
  const assertStoreLiveMissionReviewAvailable = (missionId) => {
    assertMissionLiveReviewSnapshotAvailable(db, missionId)
    if (!cleanupReviewBarrierByMission.has(missionId)) return
    const error = new Error(
      'Mission live-store cleanup is starting; ordinary Review is unavailable.',
    )
    error.code = 'MISSION_REVIEW_CLEANUP_IN_PROGRESS'
    throw error
  }

  /** Runs one synchronous Review facet in the same snapshot as its storage-source gate. */
  const readLiveMissionReviewFacet = (missionId, read) => {
    // A photo comparison made inside a transaction is not kept, so make it once here for every facet.
    readMissionLiveReviewStorageState(db, missionId)
    return db.transaction(() => {
      assertStoreLiveMissionReviewAvailable(missionId)
      return read()
    })()
  }

  /** Tracks one worker-backed Review read so cleanup cannot start between check and use. */
  const trackLiveMissionReviewRead = (missionId, start) => {
    assertStoreLiveMissionReviewAvailable(missionId)
    let operation
    try {
      operation = Promise.resolve(start())
    } catch (error) {
      throw error
    }
    const workerExited = Promise.resolve(operation.workerExited ?? operation)
    const checked = operation.then((result) => {
      assertStoreLiveMissionReviewAvailable(missionId)
      return result
    })
    const reads = activeLiveReviewReadsByMission.get(missionId) ?? new Set()
    activeLiveReviewReadsByMission.set(missionId, reads)
    // One worker can serve many pages, so waiting for its exit must not retain their results.
    const settled = checked.then(() => undefined, () => undefined)
    let tracked
    tracked = Promise.allSettled([settled, workerExited]).then(() => undefined).finally(() => {
      reads.delete(tracked)
      if (reads.size === 0 && activeLiveReviewReadsByMission.get(missionId) === reads) {
        activeLiveReviewReadsByMission.delete(missionId)
      }
    })
    reads.add(tracked)
    return checked
  }

  /** Blocks new Review reads and joins every previously admitted worker before deletion. */
  const acquireCleanupReviewBarrier = async (missionId, operationId) => {
    const currentOwner = cleanupReviewBarrierByMission.get(missionId)
    if (currentOwner !== undefined && currentOwner !== operationId) {
      const error = new Error('Another mission cleanup operation already owns Review exclusion.')
      error.code = 'ARCHIVE_OPERATION_ACTIVE'
      throw error
    }
    cleanupReviewBarrierByMission.set(missionId, operationId)
    retireMissionReplayMapSessions(missionId)
    const activeReads = activeLiveReviewReadsByMission.get(missionId)
    if (activeReads !== undefined) await Promise.allSettled([...activeReads])
  }

  /** Releases only the exact cleanup operation's live Review exclusion. */
  const releaseCleanupReviewBarrier = (missionId, operationId) => {
    if (cleanupReviewBarrierByMission.get(missionId) === operationId) {
      cleanupReviewBarrierByMission.delete(missionId)
    }
  }
  let gpxReceiptRecoveryTimer = null
  let gpxReceiptRecoveryFailure = null
  let legacyArchiveRegistryBackfillTimer = null
  let legacyArchiveRegistryBackfillActive = null
  let legacyArchiveRegistryBackfillFailure = null
  let archiveRegistryReconciliationTimer = null
  let archiveRegistryReconciliationFailure = null
  let archiveRegistryReconciliationCycleStartedAt = null
  let archiveRegistryReconciliationActive = null
  let archiveRegistryReconciliationController = null
  let archiveRegistryReconciliationComplete = false
  // Shutdown is one-way: cancellation of the startup reconciliation pass must
  // not schedule a replacement pass before SQLite closes.
  let archiveRegistryReconciliationShutdownRequested = false
  let archiveCustodyRecoveryTimer = null
  let archiveCustodyRecoveryActive = null
  let archiveCustodyRecoveryController = null
  const persistedArchiveCustodyFailure = db.prepare(`SELECT value FROM metadata
    WHERE key = 'archive_custody_recovery_failure'`).get()?.value
  let archiveCustodyRecoveryFailure = archiveCustodyJournal.hasBlockingConflict()
    || persistedArchiveCustodyFailure !== undefined
    ? 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
    : null
  let archiveCustodyRecoveryDidSettle = false
  let resolveArchiveCustodyRecovery
  const archiveCustodyRecoverySettled = new Promise((resolve) => {
    resolveArchiveCustodyRecovery = resolve
  })
  const settleArchiveCustodyRecovery = () => {
    if (archiveCustodyRecoveryDidSettle) return
    archiveCustodyRecoveryDidSettle = true
    resolveArchiveCustodyRecovery()
  }
  let archivePlaintextSweepOperation = null
  let archivePlaintextSweepFailure = null
  let archivePlaintextSweepFinished = false
  let archivePlaintextSweepSettled = Promise.resolve()

  /** Latches one bounded archive-only sweep failure and best-effort persists its gate. */
  const persistArchivePlaintextSweepFailure = (code) => {
    archivePlaintextSweepFailure = code
    if (storeClosed) return
    try {
      db.prepare(`INSERT INTO metadata (key, value) VALUES (
        'archive_plaintext_sweep_failure', ?
      ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(code)
    } catch {
      // A failed SQLite gate write must not prevent the fixed-root sweep. The
      // in-memory latch still blocks this process; startup will retry any
      // remaining .verification root on the next process instance.
    }
  }

  /** Runs and physically joins one fixed-root plaintext sweep while retaining a durable gate. */
  const runArchivePlaintextSweep = () => {
    archivePlaintextSweepFinished = false
    try {
      archivePlaintextSweepOperation = archivePlaintextSweepRunner({ archiveDirectory })
    } catch (error) {
      archivePlaintextSweepFinished = true
      persistArchivePlaintextSweepFailure(stableArchiveFailureCode(
        error,
        'ARCHIVE_PLAINTEXT_SWEEP_FAILED',
      ))
      archivePlaintextSweepSettled = Promise.resolve()
      return archivePlaintextSweepSettled
    }
    archivePlaintextSweepSettled = (async () => {
      try {
        await archivePlaintextSweepOperation
        await Promise.resolve(
          archivePlaintextSweepOperation.workerExited ?? archivePlaintextSweepOperation,
        )
        archivePlaintextSweepFailure = null
        if (!storeClosed) {
          db.prepare(`DELETE FROM metadata
            WHERE key = 'archive_plaintext_sweep_failure'`).run()
        }
      } catch (error) {
        try {
          await Promise.resolve(
            archivePlaintextSweepOperation.workerExited ?? archivePlaintextSweepOperation,
          )
        } catch {}
        persistArchivePlaintextSweepFailure(stableArchiveFailureCode(
          error,
          'ARCHIVE_PLAINTEXT_SWEEP_FAILED',
        ))
      } finally {
        archivePlaintextSweepFinished = true
      }
    })()
    return archivePlaintextSweepSettled
  }

  /** Starts cleanup only when the fixed verification root exists or is unsafe to inspect. */
  const startArchivePlaintextStartupSweep = () => {
    const verificationRoot = path.join(archiveDirectory, '.verification')
    try {
      fsSync.lstatSync(verificationRoot)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        archivePlaintextSweepFinished = true
        db.prepare(`DELETE FROM metadata
          WHERE key = 'archive_plaintext_sweep_failure'`).run()
        return Promise.resolve()
      }
      archivePlaintextSweepFinished = true
      persistArchivePlaintextSweepFailure('ARCHIVE_PLAINTEXT_SWEEP_SCOPE_INVALID')
      return Promise.resolve()
    }
    return runArchivePlaintextSweep()
  }
  archivePlaintextSweepSettled = startArchivePlaintextStartupSweep()

  /** Gates only archive work on the startup plaintext cleanup result. */
  const assertArchivePlaintextSweepReady = async () => {
    await archivePlaintextSweepSettled
    if (archivePlaintextSweepFailure !== null) {
      const error = new Error(
        'Archive plaintext cleanup requires review before archive work can start.',
      )
      error.code = archivePlaintextSweepFailure
      throw error
    }
  }

  /** Sweeps every verifier failure because forced worker exit bypasses verifier finally cleanup. */
  const recoverArchiveVerificationPlaintext = async () => {
    persistArchivePlaintextSweepFailure('ARCHIVE_VERIFY_PLAINTEXT_CLEANUP_FAILED')
    await runArchivePlaintextSweep()
  }
  const legacyEvidenceBackfillPending = migrationState.legacyGpxBackfillRemaining > 0
    || migrationState.legacyMissionObjectBackfillRemaining > 0
    || migrationState.legacyEventProvenanceBackfillRemaining > 0
  let legacyEvidenceBackfillWorker = null
  let legacyEvidenceBackfillWorkerStopped = !legacyEvidenceBackfillPending
  if (!legacyEvidenceBackfillPending) {
    db.prepare(`DELETE FROM metadata
      WHERE key IN ('legacy_evidence_backfill_failure', 'legacy_evidence_backfill_checkpoint_warning')`).run()
  } else {
    try {
      legacyEvidenceBackfillWorker = (
        options.startLegacyEvidenceBackfillWorker ?? startLegacyEvidenceBackfillWorker
      )({
        databasePath,
        eventPending: migrationState.legacyEventProvenanceBackfillRemaining > 0,
        objectPending: migrationState.legacyMissionObjectBackfillRemaining > 0,
        gpxPending: migrationState.legacyGpxBackfillRemaining > 0,
      })
      void legacyEvidenceBackfillWorker.completion.then(
        (result) => {
          legacyEvidenceBackfillWorkerStopped = true
          if (result?.stopped !== true && !storeClosed) {
            db.prepare(`DELETE FROM metadata
              WHERE key = 'legacy_evidence_backfill_failure'`).run()
            if (result?.checkpoint?.completed === true) {
              db.prepare(`DELETE FROM metadata
                WHERE key = 'legacy_evidence_backfill_checkpoint_warning'`).run()
            } else if (typeof result?.checkpoint?.warning === 'string'
              && result.checkpoint.warning.trim() !== '') {
              const warning = safeEvidenceFailureReason(result.checkpoint.warning)
              db.prepare(`INSERT INTO metadata (key, value) VALUES (
                'legacy_evidence_backfill_checkpoint_warning', ?
              ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(warning)
              console.warn(`Legacy evidence WAL checkpoint deferred: ${warning}`)
            }
          }
        },
        (error) => {
          legacyEvidenceBackfillWorkerStopped = true
          if (!storeClosed) {
            const failure = safeEvidenceFailureReason(error?.message ?? error)
            try {
              db.prepare(`INSERT INTO metadata (key, value) VALUES (
                'legacy_evidence_backfill_failure', ?
              ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(failure)
            } catch (metadataError) {
              console.error(`Legacy evidence migration failure could not be persisted: ${safeEvidenceFailureReason(metadataError?.message ?? metadataError)}`)
            }
            console.error(`Legacy evidence migration stopped safely: ${failure}`)
          }
        },
      )
    } catch (error) {
      legacyEvidenceBackfillWorkerStopped = true
      const failure = safeEvidenceFailureReason(error?.message ?? error)
      db.prepare(`INSERT INTO metadata (key, value) VALUES (
        'legacy_evidence_backfill_failure', ?
      ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(failure)
      console.error(`Legacy evidence migration could not start safely: ${failure}`)
    }
  }
  const scheduleGpxReceiptRecovery = () => {
    if (storeClosed || migrationState.gpxReceiptRecoveryRemaining === 0
      || gpxReceiptRecoveryTimer !== null || gpxReceiptRecoveryFailure !== null) return
    gpxReceiptRecoveryTimer = setTimeout(() => {
      gpxReceiptRecoveryTimer = null
      if (storeClosed) return
      try {
        const result = recoverUnsettledGpxImportReceipts(
          db,
          now(),
          MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN,
          gpxReceiptRecoveryFaultInjection,
        )
        migrationState.gpxReceiptRecoveryRemaining = result.remaining
        if (result.remaining === 0) {
          db.prepare(`DELETE FROM metadata
            WHERE key = 'gpx_receipt_recovery_failure'`).run()
        }
        scheduleGpxReceiptRecovery()
      } catch (error) {
        gpxReceiptRecoveryFailure = safeEvidenceFailureReason(error?.message ?? error)
        db.prepare(`INSERT INTO metadata (key, value) VALUES (
          'gpx_receipt_recovery_failure', ?
        ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(gpxReceiptRecoveryFailure)
        console.error(`Interrupted GPX receipt recovery stopped safely: ${gpxReceiptRecoveryFailure}`)
      }
    }, LEGACY_GPX_BACKFILL_DELAY_MS)
  }

  /** Continues legacy archive registration in bounded event pages off the open call stack. */
  const scheduleLegacyArchiveRegistryBackfill = () => {
    if (
      storeClosed
      || archiveRegistryReconciliationShutdownRequested
      || migrationState.legacyArchiveRegistryBackfillRemaining === 0
      || legacyArchiveRegistryBackfillTimer !== null
      || legacyArchiveRegistryBackfillActive !== null
      || legacyArchiveRegistryBackfillFailure !== null
    ) return
    legacyArchiveRegistryBackfillTimer = setTimeout(() => {
      legacyArchiveRegistryBackfillTimer = null
      if (storeClosed || archiveRegistryReconciliationShutdownRequested) return
      legacyArchiveRegistryBackfillActive = responsiveWriter.run(() => {
        const result = backfillLegacyArchiveRegistry(db, { archiveDirectory })
        if (result.remaining === 0) {
          db.prepare(`DELETE FROM metadata
            WHERE key = 'legacy_archive_registry_backfill_failure'`).run()
        }
        return result
      }).then((result) => {
        migrationState.legacyArchiveRegistryBackfillRemaining = result.remaining
        if (result.remaining === 0) scheduleArchiveRegistryReconciliation()
      }).catch(async (error) => {
        if (archiveRegistryReconciliationShutdownRequested && error?.name === 'AbortError') return
        legacyArchiveRegistryBackfillFailure = safeEvidenceFailureReason(
          error?.message ?? error,
        )
        try {
          await responsiveWriter.run(() => db.prepare(`INSERT INTO metadata (key, value) VALUES (
            'legacy_archive_registry_backfill_failure', ?
          ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
            .run(legacyArchiveRegistryBackfillFailure))
        } catch (persistenceError) {
          if (!archiveRegistryReconciliationShutdownRequested) {
            console.error('Legacy archive registry failure could not be persisted:', persistenceError)
          }
        }
        console.error(
          `Legacy archive registry backfill stopped safely: ${legacyArchiveRegistryBackfillFailure}`,
        )
      }).finally(() => {
        legacyArchiveRegistryBackfillActive = null
        scheduleLegacyArchiveRegistryBackfill()
      })
    }, LEGACY_ARCHIVE_REGISTRY_BACKFILL_DELAY_MS)
  }

  /** Reconciles registered custody in bounded asynchronous pages after backfill settles. */
  const scheduleArchiveRegistryReconciliation = () => {
    if (
      storeClosed
      || archiveRegistryReconciliationShutdownRequested
      || migrationState.legacyArchiveRegistryBackfillRemaining !== 0
      || archiveRegistryReconciliationTimer !== null
      || archiveRegistryReconciliationActive !== null
      || archiveRegistryReconciliationFailure !== null
      || archiveRegistryReconciliationComplete
    ) return
    archiveRegistryReconciliationTimer = setTimeout(() => {
      archiveRegistryReconciliationTimer = null
      if (storeClosed || archiveRegistryReconciliationShutdownRequested) return
      archiveRegistryReconciliationController = new AbortController()
      archiveRegistryReconciliationCycleStartedAt ??= new Date().toISOString()
      archiveRegistryReconciliationActive = archiveRegistry.reconcileArchiveAvailability({
        cycleStartedAt: archiveRegistryReconciliationCycleStartedAt,
        signal: archiveRegistryReconciliationController.signal,
      }).then(async (result) => {
        if (result.remaining === 0) {
          await responsiveWriter.run(() => db.prepare(`DELETE FROM metadata
            WHERE key = 'archive_registry_reconciliation_failure'`).run(), {
            signal: archiveRegistryReconciliationController.signal,
          })
          archiveRegistryReconciliationComplete = true
        }
        return result
      }).catch(async (error) => {
        // prepareClose() deliberately aborts this best-effort startup sweep.
        // Cancellation is a clean shutdown outcome, not a durable registry
        // failure that should strand the next process behind a false marker.
        if (error?.name === 'AbortError' || error?.code === 'ARCHIVE_CANCELLED') {
          return
        }
        archiveRegistryReconciliationFailure = safeEvidenceFailureReason(
          error?.message ?? error,
        )
        if (!storeClosed) {
          try {
            await responsiveWriter.run(() => db.prepare(`INSERT INTO metadata (key, value) VALUES (
              'archive_registry_reconciliation_failure', ?
            ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
              .run(archiveRegistryReconciliationFailure))
          } catch (persistenceError) {
            if (!archiveRegistryReconciliationShutdownRequested) {
              console.error('Archive registry reconciliation failure could not be persisted:', persistenceError)
            }
          }
          console.error(
            `Archive registry reconciliation stopped safely: ${archiveRegistryReconciliationFailure}`,
          )
        }
      }).finally(() => {
        archiveRegistryReconciliationActive = null
        archiveRegistryReconciliationController = null
        if (!archiveRegistryReconciliationShutdownRequested) {
          scheduleArchiveRegistryReconciliation()
        }
      })
    }, LEGACY_ARCHIVE_REGISTRY_BACKFILL_DELAY_MS)
  }

  /** Recovers one exact pre-registration custody operation without delaying store open. */
  const scheduleArchiveCustodyRecovery = () => {
    if (storeClosed || archiveCustodyRecoveryDidSettle
      || archiveCustodyRecoveryTimer !== null || archiveCustodyRecoveryActive !== null) return
    try {
      const activeJournal = archiveCustodyJournal.readActive()
      const hasFinalizationFence = db.prepare(`SELECT 1
        FROM mission_finalization_fences LIMIT 1`).get() !== undefined
      if (activeJournal === null
        && !archiveCustodyJournal.hasBlockingConflict()
        && !activeJournalRequestIntegrityIsInvalid(db)
        && (!hasFinalizationFence || !hasUnsettledJournalArchiveFence(db))) {
        archiveCustodyRecoveryFailure = null
        db.prepare(`DELETE FROM metadata
          WHERE key = 'archive_custody_recovery_failure'`).run()
        settleArchiveCustodyRecovery()
        return
      }
    } catch {
      // Corrupt or unreadable custody state remains on the deferred recovery
      // path so store opening stays non-blocking and archive work fails closed.
    }
    archiveCustodyRecoveryTimer = setTimeout(() => {
      archiveCustodyRecoveryTimer = null
      if (storeClosed) {
        settleArchiveCustodyRecovery()
        return
      }
      if ((archiveCustodyJournal.hasBlockingConflict() && !archiveCustodyJournal.hasEarlierVersionLock())
        || activeJournalRequestIntegrityIsInvalid(db)) {
        archiveCustodyRecoveryFailure = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
        db.prepare(`INSERT INTO metadata (key, value) VALUES (
          'archive_custody_recovery_failure', ?
        ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(archiveCustodyRecoveryFailure)
        settleArchiveCustodyRecovery()
        return
      }
      archiveCustodyRecoveryController = new AbortController()
      const { signal } = archiveCustodyRecoveryController
      archiveCustodyRecoveryActive = archiveCustodyJournal.releaseEarlierVersionLock({ signal }, (terminal) => {
        recordArchiveLockReleaseWithinTransaction(db, terminal)
      }).then(() => recoverInterruptedArchiveCustody({
        db,
        archiveDirectory,
        archiveRegistry,
        archiveCustodyJournal,
        archiveLegacyPredecessorHashRunner,
        signal,
      })).then(() => {
        if (archiveCustodyJournal.hasBlockingConflict()
          || hasUnsettledJournalArchiveFence(db)) {
          archiveCustodyRecoveryFailure = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
          db.prepare(`INSERT INTO metadata (key, value) VALUES (
            'archive_custody_recovery_failure', ?
          ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
            .run(archiveCustodyRecoveryFailure)
          return
        }
        archiveCustodyRecoveryFailure = null
        db.prepare(`DELETE FROM metadata
          WHERE key = 'archive_custody_recovery_failure'`).run()
      }).catch((error) => {
        archiveCustodyRecoveryFailure = stableArchiveFailureCode(
          error,
          'ARCHIVE_CUSTODY_RECOVERY_REQUIRED',
        )
        if (!storeClosed) {
          db.prepare(`INSERT INTO metadata (key, value) VALUES (
            'archive_custody_recovery_failure', ?
          ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
            .run(archiveCustodyRecoveryFailure)
          console.error(
            `Archive custody recovery stopped safely (${archiveCustodyRecoveryFailure}).`,
          )
        }
      }).finally(() => {
        archiveCustodyRecoveryActive = null
        archiveCustodyRecoveryController = null
        settleArchiveCustodyRecovery()
      })
    }, LEGACY_ARCHIVE_REGISTRY_BACKFILL_DELAY_MS)
  }
  scheduleGpxReceiptRecovery()
  scheduleLegacyArchiveRegistryBackfill()
  scheduleArchiveRegistryReconciliation()
  scheduleArchiveCustodyRecovery()
  // Leftover copies never hold up archive work: this pass starts only after recovery has settled.
  let archiveLeftoverCleanupStopped = false
  void archiveCustodyRecoverySettled.then(() => new Promise((resolve) => {
    setTimeout(resolve, LEGACY_ARCHIVE_REGISTRY_BACKFILL_DELAY_MS)
  })).then(async () => {
    if (storeClosed || archiveLeftoverCleanupStopped || archiveCustodyRecoveryFailure !== null) return
    await archiveLeftoverCleanup.start()
  }).finally(() => options.onArchiveLeftoverCleanupSettled?.())
  const evidenceVersionStore = createMissionEvidenceVersionStore({
    db,
    faultInjection: options.evidenceVersionFaultInjection ?? {},
    assertReady: () => assertLegacyMissionObjectBackfillSettled(db),
  })
  const outingStore = createOutingStore({
    db,
    assertClosedEditApproved: (missionId) => assertFinishedMissionEditApproved(db, missionId),
    recordClosedEditApproval: (missionId) => recordClosedEditApproval(db, missionId),
    faultInjection: options.outingFaultInjection ?? {},
    recordEvidenceVersion: (input) => {
      evidenceVersionStore.recordVersion(input)
      bumpMissionReplayGeneration(db, input.missionId)
    },
    recordCoverageInvalidation: (input) => appendCoverageInvalidation(db, {
      id: randomUUID(),
      ...input,
      failAfterWrite: coverageLedgerFaultInjection.afterWrite === true,
    }),
  })
  const breadcrumbRemovalStore = createBreadcrumbRemovalStore({
    db,
    databasePath,
    write: runCoverageMutation,
    workerPath: options.breadcrumbRemovalWorkerPath,
    assertWritable: (missionId, shown) => {
      ensureWritableMission(db, missionId, shown)
      assertBreadcrumbsNotOnHold(db, missionId)
    },
    assertPreviewable: (missionId) => {
      assertMissionChangeCanBePrepared(db, missionId)
      assertBreadcrumbsNotOnHold(db, missionId)
    },
    insertEvent: (missionId, eventType, timestamp, details) =>
      insertEventWithId(db, createRemovalEventId(missionId), missionId, eventType, timestamp, details),
    readTimestamp: (missionId) => localMissionObservationTimestamp(db, missionId),
    recordCoverageChange: (missionId, timestamp) => bumpCoverageChangeSequence(db, missionId, timestamp),
    trackRead: trackLiveMissionReviewRead,
  })
  const participantStore = createParticipantStore({
    db,
    faultInjection: options.participantFaultInjection ?? {},
    recordCoverageChange: (missionId, updatedAt, boundaryFrom, devices) => {
      if (boundaryFrom !== undefined) invalidateTrailGeometry(db, missionId, updatedAt, boundaryFrom, devices)
      const changeSeq = bumpCoverageChangeSequence(db, missionId, updatedAt)
      bumpMissionReplayGeneration(db, missionId)
      if (coverageLedgerFaultInjection.afterWrite === true) {
        throw new Error('Injected coverage ledger failure.')
      }
      return changeSeq
    },
  })
  const ingestEvidenceFaultInjection = options.ingestEvidenceFaultInjection ?? {}
  const ingestAnomalyOutbox = createIngestAnomalyOutbox({
    directoryPath: ingestAnomalyOutboxDirectory,
    faultInjection: ingestEvidenceFaultInjection,
    assertMissionMutationAllowed: (missionId) =>
      assertMissionArchiveCorrectionWritable(db, missionId),
    onReplayFailure: (code) => console.error(
      `Saved rejected-position evidence could not be processed (${code}); it stays on disk and will be tried again.`,
    ),
    // Live evidence can project while another mission's cleanup worker owns the
    // writer lock, so it must wait for that lock without blocking this thread.
    projectEnvelope: async (envelope) => {
      if (ingestEvidenceFaultInjection.failProjection === true) {
        throw new Error('Injected ingest anomaly projection failure.')
      }
      await responsiveWriter.run(() => {
        assertMissionArchiveCorrectionWritable(db, envelope.missionId)
        recordRejectedAnomaly(db, envelope)
      })
      // Outbox custody can precede projection by many replay passes. Verify
      // this exact cut after commit, including idempotent redelivery.
      if (envelope.reasonClass === 'suspect_zero_pair' && db.prepare(`SELECT 1 FROM ingest_anomalies
        WHERE mission_id = ? AND kind = 'rejected' AND anomaly_key = ? AND device_id = ?
          AND reason_class = 'suspect_zero_pair' AND canonical_payload_json = ?`)
        .get(envelope.missionId, envelope.anomalyKey, envelope.deviceId, JSON.stringify(envelope.canonicalEvidence))) {
        onCoverageChanged(envelope.missionId, readCoverageChangeSequence(envelope.missionId), envelope.deliveryId)
      }
    },
  })
  // The outbox reports a failed start through onReplayFailure and tries again.
  void ingestAnomalyOutbox.initialize().catch(() => undefined)
  const backupCoordinator = createBackupCoordinator(
    db,
    databasePath,
    backupPath,
    options.backupFaultInjection ?? {},
    storageDiagnostics,
  )
  /** Owns physical worker exit so shutdown never closes SQLite under archive work. */
  const awaitArchiveWorker = async (operation) => {
    activeArchiveWorkerOperations.add(operation)
    try {
      return await operation
    } finally {
      await operation.workerExited
      activeArchiveWorkerOperations.delete(operation)
    }
  }

  /** Rejects synchronous live writes while a correction worker owns the SQLite writer lane. */
  const assertArchiveCorrectionWriterIdle = (missionId = undefined) => {
    if (archiveCorrectionAdmission !== null) {
      if (typeof missionId === 'string') {
        const mission = db.prepare('SELECT status FROM missions WHERE id = ?').get(missionId)
        if (mission?.status === 'active' || mission?.status === 'paused') return
      }
      const error = new Error(
        'Archive correction restore owns the SQLite writer lane; retry this live update after it completes.',
      )
      error.code = 'ARCHIVE_REHYDRATE_LIVE_ACTIVITY'
      throw error
    }
  }
  archiveCorrectionWriterGuards.set(db, assertArchiveCorrectionWriterIdle)

  /** Admits one correction only when no operational mission can contend with its writer turn. */
  const acquireArchiveCorrectionAdmission = async (operationId, signal) => {
    await assertArchiveCorrectionAttachmentRecoveryReady()
    if (signal?.aborted === true) throw createArchiveCancellationError()
    // Corrections share the archive-family writer lane. Drain all work already
    // queued on both archive tails before publishing the correction barrier;
    // the loop handles a new archive operation being enqueued while we wait.
    while (true) {
      const familyPredecessor = archiveFamilyTail
      const unlockPredecessor = archiveUnlockReconciliationTail
      await waitForArchiveFamilyTurn(familyPredecessor, signal)
      await waitForArchiveFamilyTurn(unlockPredecessor, signal)
      // The preceding correction can install a new recovery barrier as it exits.
      await assertArchiveCorrectionAttachmentRecoveryReady()
      if (signal?.aborted === true) throw createArchiveCancellationError()
      if (archiveFamilyTail === familyPredecessor
        && archiveUnlockReconciliationTail === unlockPredecessor) break
    }
    assertArchiveCorrectionWriterIdle()
    if (getActiveMission(db) !== null) {
      const error = new Error(
        'Archive correction restore is deferred while an active or paused mission is operational.',
      )
      error.code = 'ARCHIVE_REHYDRATE_LIVE_ACTIVITY'
      throw error
    }
    let resolveTurn = () => undefined
    const turnCompletion = new Promise((resolve) => {
      resolveTurn = resolve
    })
    const admission = {
      operationId,
      released: false,
      cancellationRequested: false,
      cancel: null,
      workerExited: Promise.resolve(),
      turnCompletion,
      resolveTurn,
    }
    archiveCorrectionAdmission = admission
    archiveFamilyTail = appendArchiveFamilyCompletion(archiveFamilyTail, turnCompletion)
    return admission
  }

  /** Blocks archive-producing work until correction attachment custody is proven safe. */
  const assertArchiveCorrectionAttachmentRecoveryReady = async () => {
    await archiveCorrectionAttachmentRecoveryPromise
    if (archiveCorrectionAttachmentRecoveryFailure === null) return
    const error = new Error(
      archiveCorrectionAttachmentRecoveryFailure === ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
        ? CORRECTION_UNVERIFIED_GUIDANCE
        : 'Archive work is blocked. Restart SAR Tracker when safe. If still blocked, export a support bundle and contact support.',
    )
    error.code = archiveCorrectionAttachmentRecoveryFailure
    throw error
  }

  /** Reports whether correction attachment custody remains durably admitted. */
  function hasCorrectionAttachmentRecoveryResidue() {
    try {
      return hasCorrectionAttachmentCustody(db)
    } catch {
      return true
    }
  }

  /** Retains an unresolved correction journal as a durable archive-lane blocker. */
  function markArchiveCorrectionAttachmentRecoveryRequired() {
    archiveCorrectionAttachmentRecoveryFailure = ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED
    if (storeClosed) return
    db.prepare(`INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      ARCHIVE_CORRECTION_RECOVERY_METADATA_KEY,
      archiveCorrectionAttachmentRecoveryFailure,
    )
  }

  /** Retains an exact-operation commit ambiguity and its subject across restart. */
  function markArchiveCorrectionCommitUnverified(correction) {
    archiveCorrectionAttachmentRecoveryFailure = ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
    if (storeClosed) return
    recordCorrectionCommitUnverified(db, correction)
  }

  /** Releases the exact correction admission after its worker has physically exited. */
  const releaseArchiveCorrectionAdmission = (admission) => {
    if (admission.released) return
    admission.released = true
    admission.resolveTurn()
    if (archiveCorrectionAdmission === admission) archiveCorrectionAdmission = null
  }

  /** Cancels and joins archive correction before a new operational mission can start. */
  const preemptArchiveCorrectionForOperationalStart = async () => {
    const admission = archiveCorrectionAdmission
    if (admission === null) return
    try { admission.cancel?.() } catch {}
    await Promise.resolve(admission.workerExited).catch(() => undefined)
    await Promise.resolve(admission.turnCompletion).catch(() => undefined)
    if (archiveCorrectionAdmission === admission) archiveCorrectionAdmission = null
  }
  let archiveFamilyTail = Promise.resolve()
  // Unlock reconciliation has its own FIFO so an operator authorization can
  // preempt stale legacy archive validation while still serializing custody workers.
  let archiveUnlockReconciliationTail = Promise.resolve()
  const activeUnlockReconciliationsByMission = new Map()

  /** Advances one bounded legacy-registry generation so a new v1 archive can be reviewed. */
  const ensureLegacyArchiveRegistryForMission = (missionId) => {
    const latest = db.prepare(`SELECT MAX(rowid) AS rowid FROM mission_events
      WHERE mission_id = ? AND event_type IN ('mission_archive_succeeded', 'mission_archived')`)
      .get(missionId)
    const latestRowid = Number(latest?.rowid ?? 0)
    if (!Number.isSafeInteger(latestRowid) || latestRowid < 0) {
      throw new Error('Legacy archive registry boundary is invalid; correction is blocked safely.')
    }
    const targetRow = db.prepare(`SELECT value FROM metadata
      WHERE key = 'legacy_archive_registry_backfill_target'`).get()
    const targetValue = targetRow?.value
    if (targetValue !== undefined && !/^(?:0|[1-9][0-9]*)$/u.test(targetValue)) {
      throw new Error('Legacy archive registry target is invalid; correction is blocked safely.')
    }
    const target = Number(targetValue ?? 0)
    if (!Number.isSafeInteger(target) || target < 0) {
      throw new Error('Legacy archive registry target is invalid; correction is blocked safely.')
    }
    if (latestRowid > target) {
      db.prepare(`INSERT INTO metadata (key, value) VALUES (
        'legacy_archive_registry_backfill_target', ?
      ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(latestRowid))
      migrationState.legacyArchiveRegistryBackfillRemaining = 1
    }
    if (migrationState.legacyArchiveRegistryBackfillRemaining === 0) return
    const result = backfillLegacyArchiveRegistry(db, { archiveDirectory })
    migrationState.legacyArchiveRegistryBackfillRemaining = result.remaining
  }

  /** Reconciles the exact current predecessor before an authorized correction unlock. */
  const reconcileFinalizedMissionArchive = (missionId) => {
    const existing = activeUnlockReconciliationsByMission.get(missionId)
    if (existing !== undefined) return existing.completion
    const controller = new AbortController()
    const lifecycle = { controller, completion: null }
    const predecessor = archiveUnlockReconciliationTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await waitForArchiveCorrectionAdmissionCompletion()
      await archiveCustodyRecoverySettled
      if (archiveCustodyRecoveryFailure !== null) {
        const error = new Error(
          'Archive custody recovery requires review before a correction unlock can start.',
        )
        error.code = archiveCustodyRecoveryFailure
        throw error
      }
      let registeredArchives = archiveRegistry.listMissionArchives(missionId)
      const registeredFinalization = registeredArchives.find((archive) =>
        archive.status !== 'superseded'
          && ['finalized', 'finalized_recovery'].includes(archive.archive_kind))
      if (Number(registeredFinalization?.container_version) !== 2) {
        ensureLegacyArchiveRegistryForMission(missionId)
        registeredArchives = archiveRegistry.listMissionArchives(missionId)
      }
      const finalizedBoundary = readCurrentMissionFinalizationBoundary(db, { missionId })
      const current = finalizedBoundary === null
        ? undefined
        : registeredArchives.find((archive) => archive.id === finalizedBoundary.archiveId)
      if (current === undefined) {
        const error = new Error(
          'Mission archive predecessor is unavailable from the archive registry; correction is blocked safely.',
        )
        error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_INVALID'
        throw error
      }
      await archiveRegistry.reconcileArchiveAvailability({
        archiveId: current.id,
        signal: controller.signal,
      })
    })
    const completion = run.finally(() => {
      activeArchiveLifecycles.delete(lifecycle)
      if (activeUnlockReconciliationsByMission.get(missionId) === lifecycle) {
        activeUnlockReconciliationsByMission.delete(missionId)
      }
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    activeUnlockReconciliationsByMission.set(missionId, lifecycle)
    archiveUnlockReconciliationTail = appendArchiveFamilyCompletion(predecessor, completion)
    return completion
  }

  /** Waits for the one archive-family slot while allowing queued cancellation to settle now. */
  const waitForArchiveFamilyTurn = (predecessor, signal) => {
    if (signal?.aborted === true) return Promise.reject(createArchiveCancellationError())
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal?.removeEventListener('abort', onAbort)
        reject(createArchiveCancellationError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void predecessor.then(() => {
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted === true) {
          reject(createArchiveCancellationError())
          return
        }
        resolve()
      }, () => {
        signal?.removeEventListener('abort', onAbort)
        reject(new Error('The prior archive operation did not settle safely.'))
      })
    })
  }

  /** Retains FIFO ownership even when a queued operation cancels before its turn. */
  const appendArchiveFamilyCompletion = (predecessor, completion) =>
    predecessor.catch(() => undefined).then(() => completion.catch(() => undefined))

  /** Waits for an active correction custody turn to release its archive barrier. */
  const waitForArchiveCorrectionAdmissionCompletion = async () => {
    while (true) {
      const admission = archiveCorrectionAdmission
      if (admission === null) return
      await admission.turnCompletion
      if (archiveCorrectionAdmission === admission) return
    }
  }

  const enqueueFinalize = (missionId, custody, operationContext) => {
    const context = normalizeArchiveOperationContext(operationContext)
    if (context !== null && activeArchiveLifecyclesByOperationId.has(context.operationId)) {
      const error = new Error('Mission archive operation identity is already active.')
      error.code = 'ARCHIVE_OPERATION_ACTIVE'
      return Promise.reject(error)
    }
    const controller = new AbortController()
    const predecessor = archiveFamilyTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await assertArchivePlaintextSweepReady()
      await assertArchiveCorrectionAttachmentRecoveryReady()
      await archiveCustodyRecoverySettled
      if (controller.signal.aborted) {
        const error = new Error('Mission archive finalization was cancelled before it started.')
        error.name = 'AbortError'
        throw error
      }
      if (archiveCustodyRecoveryFailure !== null) {
        const error = new Error(
          'Archive custody recovery requires review before another archive can start.',
        )
        error.code = archiveCustodyRecoveryFailure
        throw error
      }
      return ingestAnomalyOutbox.runWithHealthyEvidenceFence(
        missionId,
        'finalization',
        async () => {
          // Evidence admission can await filesystem work after the earlier check.
          if (controller.signal.aborted) throw createArchiveCancellationError()
          const result = custody === undefined
            ? await finalizeMission(
              db,
              missionId,
              backupCoordinator,
              archiveDirectory,
              finalizeMissionFaultInjection,
              archiveFaultInjection,
              readArchiveFile,
            )
            : await finalizeMissionWithEncryptedArchive({
              db,
              databasePath,
              missionId,
              archiveDirectory,
              archiveRegistry,
              archiveCustodyJournal,
              archiveCreateRunner,
              archiveVerifyRunner,
              archiveLegacyPredecessorHashRunner,
              awaitArchiveWorker,
              recoverArchiveVerificationPlaintext,
              operationId: context?.operationId,
              signal: controller.signal,
              custody,
              onProgress: context === null
                ? undefined
                : (kind, progress) => context.onProgress({ kind, ...progress }),
              faultInjection: archiveLifecycleFaultInjection,
            })
          if (custody === undefined) ensureLegacyArchiveRegistryForMission(missionId)
          return result
        },
        {
          readAcknowledgedLossToken: () =>
            readAcknowledgedEvidenceLossToken(db, missionId),
        },
      )
    })
    const lifecycle = { controller, completion: null }
    const completion = run.finally(() => {
      activeArchiveLifecycles.delete(lifecycle)
      if (context !== null
        && activeArchiveLifecyclesByOperationId.get(context.operationId) === lifecycle) {
        activeArchiveLifecyclesByOperationId.delete(context.operationId)
      }
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    if (context !== null) {
      activeArchiveLifecyclesByOperationId.set(context.operationId, lifecycle)
    }
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, completion)
    return completion
  }

  /** Runs an independent exhaustive retry against one exact registered archive. */
  const enqueueArchiveVerification = (verificationInput, operationContext) => {
    const context = normalizeArchiveOperationContext(operationContext)
    if (context !== null && activeArchiveLifecyclesByOperationId.has(context.operationId)) {
      const error = new Error('Mission archive operation identity is already active.')
      error.code = 'ARCHIVE_OPERATION_ACTIVE'
      return Promise.reject(error)
    }
    const normalizedInput = normalizeArchiveVerificationRetryInput(verificationInput)
    const controller = new AbortController()
    const progress = createArchiveLifecycleProgressEmitter(context === null
      ? undefined
      : (kind, update) => context.onProgress({ kind, ...update }))
    const lifecycle = { controller, completion: null }
    const predecessor = archiveFamilyTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await assertArchivePlaintextSweepReady()
      await assertArchiveCorrectionAttachmentRecoveryReady()
      await archiveCustodyRecoverySettled
      if (controller.signal.aborted) {
        const error = new Error('Mission archive verification was cancelled before it started.')
        error.name = 'AbortError'
        error.code = 'ARCHIVE_CANCELLED'
        throw error
      }
      if (archiveCustodyRecoveryFailure !== null) {
        const error = new Error(
          'Archive custody recovery requires review before verification can start.',
        )
        error.code = archiveCustodyRecoveryFailure
        throw error
      }
      const archiveBeforeVerify = archiveRegistry.getArchive(normalizedInput.archiveId)
      assertArchiveVerificationEpochCurrent(db, archiveBeforeVerify)
      const ticket = archiveRegistry.issueVerificationTicket(normalizedInput.archiveId)
      try {
        const proof = await awaitArchiveWorker(archiveVerifyRunner({
          request: {
            ...ticket,
            operationId: context?.operationId ?? randomUUID(),
            archiveDirectory,
            databasePath,
            passphrase: normalizedInput.passphrase,
            recoveryCode: normalizedInput.recoveryCode,
          },
          signal: controller.signal,
          ...(context === null
            ? {}
            : { onProgress: (update) => progress.forward('verify', update) }),
        }))
        const verified = commitArchiveVerificationIfEpochCurrent({
          db,
          archiveRegistry,
          archiveId: normalizedInput.archiveId,
          verificationProof: proof,
        })
        progress.emit('verify', 'verified', 'phases', 1, 1, 'verification-committed')
        return projectArchiveCustodyRow(verified, archiveDirectory, db)
      } catch (error) {
        await recoverArchiveVerificationPlaintext(error)
        const current = archiveRegistry.getArchive(normalizedInput.archiveId)
        appendEvent(db, current.mission_id, 'mission_archive_verification_failed_v2', {
          archive_id: current.id,
          resulting_status: getMission(db, current.mission_id).status,
          error_code: stableArchiveFailureCode(error, 'ARCHIVE_VERIFY_FAILED'),
        })
        throw error
      }
    })
    const completion = run.finally(() => {
      activeArchiveLifecycles.delete(lifecycle)
      if (context !== null
        && activeArchiveLifecyclesByOperationId.get(context.operationId) === lifecycle) {
        activeArchiveLifecyclesByOperationId.delete(context.operationId)
      }
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    if (context !== null) {
      activeArchiveLifecyclesByOperationId.set(context.operationId, lifecycle)
    }
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, completion)
    return completion
  }

  /** Builds one internal cleanup claim from a freshly validated registry review ticket. */
  const buildArchiveCleanupEvidence = async ({
    ticket,
    reviewActivity,
    custodyReconciled,
    nonMachineUnwrap,
  }) => Object.freeze({
    archiveId: ticket.archiveId,
    missionId: ticket.missionId,
    ciphertextSha256: ticket.ciphertextSha256,
    sizeBytes: ticket.sizeBytes,
    verificationProofValidated: true,
    custodyReconciled,
    archiveCustodyIdle: archiveCustodyRecoveryFailure === null
      && !archiveCustodyJournal.hasBlockingConflict()
      && archiveCustodyJournal.readActive() === null,
    evidenceHealth: await getIngestEvidenceHealth(
      db,
      ingestAnomalyOutbox,
      ticket.missionId,
    ),
    reviewActivity,
    nonMachineUnwrap,
  })

  /** Returns a closed fail-safe eligibility result when exact custody cannot be proven. */
  const buildUnavailableArchiveCleanupEligibility = async ({
    archiveId,
    missionId,
    reviewActivity,
  }) => archiveCleanupCoordinator.getEligibility({
    archiveId,
    missionId,
    ciphertextSha256: '0'.repeat(64),
    sizeBytes: 1,
    verificationProofValidated: false,
    custodyReconciled: false,
    archiveCustodyIdle: archiveCustodyRecoveryFailure === null
      && !archiveCustodyJournal.hasBlockingConflict()
      && archiveCustodyJournal.readActive() === null,
    evidenceHealth: await getIngestEvidenceHealth(db, ingestAnomalyOutbox, missionId),
    reviewActivity,
    nonMachineUnwrap: null,
  })

  /** Reconciles one exact archive in the shared archive lane before reporting cleanup checks. */
  const enqueueMissionCleanupEligibility = (input, eligibilityContext) => {
    const normalizedInput = normalizeMissionCleanupResumeInput(input)
    const normalizedContext = normalizeArchiveCleanupEligibilityContext(eligibilityContext)
    const controller = new AbortController()
    const lifecycle = { controller, completion: null }
    const predecessor = archiveFamilyTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await assertArchivePlaintextSweepReady()
      await assertArchiveCorrectionAttachmentRecoveryReady()
      await archiveCustodyRecoverySettled
      const archive = archiveRegistry.getArchive(normalizedInput.archiveId)
      if (archive.mission_id !== normalizedInput.missionId) {
        throw new Error('Mission cleanup archive does not belong to the selected mission.')
      }
      if (archiveCustodyRecoveryFailure !== null) {
        return buildUnavailableArchiveCleanupEligibility({
          ...normalizedInput,
          reviewActivity: normalizedContext.reviewActivity,
        })
      }
      try {
        await archiveRegistry.reconcileArchiveAvailability({
          archiveId: normalizedInput.archiveId,
          signal: controller.signal,
        })
        const ticket = archiveRegistry.issueReviewTicket(normalizedInput.archiveId)
        const evidence = await buildArchiveCleanupEvidence({
          ticket,
          reviewActivity: normalizedContext.reviewActivity,
          custodyReconciled: true,
          nonMachineUnwrap: null,
        })
        const eligibility = archiveCleanupCoordinator.getEligibility(evidence)
        if (eligibility.storageState !== 'live'
          || eligibility.blockers.some((blocker) => blocker !== 'fresh_non_machine_unlock_required')) return eligibility
        const preview = await startCleanupPreview({ databasePath,
          missionId: normalizedInput.missionId, signal: controller.signal })
        return Object.freeze({ ...archiveCleanupCoordinator.getEligibility(evidence), preview })
      } catch (error) {
        if (controller.signal.aborted) throw createArchiveCancellationError()
        return buildUnavailableArchiveCleanupEligibility({
          ...normalizedInput,
          reviewActivity: normalizedContext.reviewActivity,
        })
      }
    })
    const completion = run.finally(() => {
      activeArchiveLifecycles.delete(lifecycle)
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, completion)
    return completion
  }

  /** Runs one cleanup start/resume in the archive family and owns cancellation to exit. */
  const enqueueMissionCleanup = ({ mode, input, operationContext }) => {
    const normalizedInput = mode === 'start'
      ? normalizeMissionCleanupStartInput(input)
      : normalizeMissionCleanupResumeInput(input)
    let cleanupSecret = mode === 'start' ? input.secret : null
    let cleanupReviewBarrierAcquired = false
    const context = normalizeArchiveCleanupOperationContext(operationContext)
    if (activeArchiveLifecyclesByOperationId.has(context.operationId)) {
      const error = new Error('Mission archive operation identity is already active.')
      error.code = 'ARCHIVE_OPERATION_ACTIVE'
      return Promise.reject(error)
    }
    const controller = new AbortController()
    const lifecycle = { controller, completion: null }
    const predecessor = archiveFamilyTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await assertArchivePlaintextSweepReady()
      await assertArchiveCorrectionAttachmentRecoveryReady()
      await archiveCustodyRecoverySettled
      if (archiveCustodyRecoveryFailure !== null) {
        const error = new Error(
          'Archive custody recovery requires review before mission cleanup can start.',
        )
        error.code = archiveCustodyRecoveryFailure
        throw error
      }
      if (controller.signal.aborted) throw createArchiveCancellationError()
      if (mode === 'resume') {
        await archiveRegistry.reconcileArchiveAvailability({
          archiveId: normalizedInput.archiveId,
          signal: controller.signal,
        })
      }
      const ticket = archiveRegistry.issueReviewTicket(normalizedInput.archiveId)
      if (ticket.containerVersion !== 2 || ticket.missionId !== normalizedInput.missionId) {
        const error = new Error('Mission cleanup archive identity is unavailable.')
        error.code = 'ARCHIVE_CLEANUP_IDENTITY_MISMATCH'
        throw error
      }
      let nonMachineUnwrap = null
      let cleanupFileIdentity = ticket.custodyFileIdentity
      if (mode === 'start') {
        const credentialRequest = createArchiveCleanupCredentialRequest({
          ticket,
          archiveDirectory,
          operationId: context.operationId,
          slotType: normalizedInput.slotType,
        })
        let credentialOperation
        try {
          credentialOperation = archiveCleanupCredentialRunner({
            request: credentialRequest,
            secret: cleanupSecret,
            signal: controller.signal,
          })
        } finally {
          cleanupSecret = null
        }
        const credentialResult = await awaitArchiveWorker(credentialOperation)
        const currentTicket = archiveRegistry.issueReviewTicket(normalizedInput.archiveId)
        assertArchiveCleanupTicketUnchanged(ticket, currentTicket)
        assertArchiveCleanupFileIdentityUnchanged(
          ticket.custodyFileIdentity,
          credentialResult.fileIdentity,
        )
        cleanupFileIdentity = credentialResult.fileIdentity
        nonMachineUnwrap = Object.freeze({
          archiveId: credentialResult.archiveId,
          missionId: credentialResult.missionId,
          slotType: credentialResult.slotType,
          authenticatedAt: now(),
          ciphertextSha256: credentialResult.ciphertextSha256,
          sizeBytes: credentialResult.sizeBytes,
        })
      }
      const evidence = await buildArchiveCleanupEvidence({
        ticket,
        reviewActivity: context.reviewActivity,
        custodyReconciled: true,
        nonMachineUnwrap,
      })
      await acquireCleanupReviewBarrier(normalizedInput.missionId, context.operationId)
      cleanupReviewBarrierAcquired = true
      const execute = async () => {
        const operation = archiveCleanupWorkerRunner({
          databasePath,
          foregroundWriterBuffer: responsiveWriter.pendingBuffer,
          archiveDirectory,
          archiveRelativePath: ticket.archiveRelativePath,
          expectedFileIdentity: cleanupFileIdentity,
          evidence,
          mode,
          operationId: context.operationId,
          signal: controller.signal,
          onProgress: (progress) => deliverArchiveProgressBestEffort(
            context.onProgress,
            { kind: 'cleanup', ...progress },
          ),
          ...(options.archiveCleanupBatchLimits === undefined
            ? {} : { batchLimits: options.archiveCleanupBatchLimits }),
          ...(options.archiveCleanupFaultInjection === undefined
            ? {} : { faultInjection: options.archiveCleanupFaultInjection }),
        })
        return await awaitArchiveWorker(operation)
      }
      return ingestAnomalyOutbox.runWithHealthyEvidenceFence(
        normalizedInput.missionId,
        'mission cleanup',
        execute,
      )
    })
    const completion = run.finally(() => {
      cleanupSecret = null
      if (cleanupReviewBarrierAcquired) {
        releaseCleanupReviewBarrier(normalizedInput.missionId, context.operationId)
      }
      activeArchiveLifecycles.delete(lifecycle)
      if (activeArchiveLifecyclesByOperationId.get(context.operationId) === lifecycle) {
        activeArchiveLifecyclesByOperationId.delete(context.operationId)
      }
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    activeArchiveLifecyclesByOperationId.set(context.operationId, lifecycle)
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, completion)
    return completion
  }

  const enqueueArchive = (missionId) => {
    const predecessor = archiveFamilyTail
    const run = predecessor.then(async () => {
      await assertArchivePlaintextSweepReady()
      await assertArchiveCorrectionAttachmentRecoveryReady()
      await archiveCustodyRecoverySettled
      if (archiveCustodyRecoveryFailure !== null) {
        const error = new Error(
          'Archive custody recovery requires review before another archive can start.',
        )
        error.code = archiveCustodyRecoveryFailure
        throw error
      }
      return ingestAnomalyOutbox.runWithHealthyEvidenceFence(
        missionId,
        'archive',
        () => createMissionArchive(
          db,
          missionId,
          backupCoordinator,
          archiveDirectory,
          true,
          archiveFaultInjection,
        ),
        {
          readAcknowledgedLossToken: () =>
            readAcknowledgedEvidenceLossToken(db, missionId),
        },
      )
    })
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, run)
    return run
  }

  /**
   * Reconciles only sealed v2 rows whose newly published bytes have not yet
   * received an availability observation, then returns the fresh projection.
   * Reconciliation stays worker-backed and FIFO with archive lifecycle work;
   * an inspection failure leaves the row explicitly unavailable for a later
   * Refresh instead of hiding the retained mission timeline.
   */
  const listMissionArchivesWithRetryAvailability = async (missionId) => {
    const initial = archiveRegistry.listMissionArchives(missionId)
    const pendingArchiveIds = initial
      .filter((archive) => archive.container_version === 2
        && archive.status === 'sealed'
        && archive.verified_at === null
        && archive.availability === 'unknown')
      .map((archive) => archive.id)
    if (pendingArchiveIds.length === 0) {
      return initial.map((row) => projectArchiveCustodyRow(row, archiveDirectory, db))
    }

    const controller = new AbortController()
    const lifecycle = { controller, completion: null }
    const predecessor = archiveFamilyTail
    const run = waitForArchiveFamilyTurn(predecessor, controller.signal).then(async () => {
      await archiveCustodyRecoverySettled
      if (archiveCustodyRecoveryFailure !== null) return
      for (const archiveId of pendingArchiveIds) {
        try {
          await archiveRegistry.reconcileArchiveAvailability({
            archiveId,
            signal: controller.signal,
          })
        } catch (error) {
          if (controller.signal.aborted || error?.code === 'ARCHIVE_CANCELLED') throw error
          // Keep this archive visibly unavailable; a later Refresh retries the
          // exact worker-backed observation without suppressing other rows.
        }
      }
    })
    const completion = run.finally(() => {
      activeArchiveLifecycles.delete(lifecycle)
    })
    lifecycle.completion = completion
    activeArchiveLifecycles.add(lifecycle)
    archiveFamilyTail = appendArchiveFamilyCompletion(predecessor, completion)
    await completion
    return archiveRegistry.listMissionArchives(missionId)
      .map((row) => projectArchiveCustodyRow(row, archiveDirectory, db))
  }

  return {
    gpxMoves,
    prepareClose: async () => {
      coverageShutdownRequested = true
      // Its running reads are joined with the other live Review reads below.
      breadcrumbRemovalStore.close()
      const backupsSettled = backupCoordinator.prepareClose()
      const breadcrumbSessionsSettled = breadcrumbSessions.shutdown()
      for (const controller of activeBreadcrumbQueryControllers) controller.abort()
      const responsiveWritesSettled = responsiveWriter.close()
      archiveCorrectionAttachmentRecoveryShutdownRequested = true
      archiveRegistryReconciliationShutdownRequested = true
      if (legacyArchiveRegistryBackfillTimer !== null) {
        clearTimeout(legacyArchiveRegistryBackfillTimer)
        legacyArchiveRegistryBackfillTimer = null
      }
      if (archiveRegistryReconciliationTimer !== null) {
        clearTimeout(archiveRegistryReconciliationTimer)
        archiveRegistryReconciliationTimer = null
      }
      const active = [...activeGpxEvidenceImports]
      for (const entry of active) entry.controller.abort()
      for (const activeQuery of missionReviewQueryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      for (const activeQuery of missionReplayQueryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      retireMissionReplayMapSessions()
      const shutdownTasks = active.map((entry) => entry.quiesced)
      shutdownTasks.push(backupsSettled)
      // Queued watched-folder scans refuse once shutdown is requested; join the
      // running one, including its preflight reads, before the database closes.
      shutdownTasks.push(watchedGpxScanTail)
      shutdownTasks.push(gpxMoves.settled())
      shutdownTasks.push(responsiveWritesSettled)
      // Log the last partial tracking summary once no further write can add to it [DON-336].
      shutdownTasks.push(responsiveWritesSettled.then(
        () => safeStorageDiagnostic(() => storageDiagnostics?.flushTrackingSummary?.()),
        () => undefined,
      ))
      shutdownTasks.push(breadcrumbSessionsSettled)
      shutdownTasks.push(breadcrumbQueryTail)
      if (legacyArchiveRegistryBackfillActive !== null) {
        shutdownTasks.push(legacyArchiveRegistryBackfillActive)
      }
      for (const activeQuery of activeCoverageRequests) {
        activeQuery.controller.abort()
        shutdownTasks.push(activeQuery.completion)
      }
      shutdownTasks.push(...activeCoverageWorkerExits)
      shutdownTasks.push(ingestAnomalyOutbox.dispose())
      shutdownTasks.push(archiveCorrectionAttachmentRecoveryPromise.catch(() => undefined))
      shutdownTasks.push(...activeSearchOperationPageReads)
      for (const reads of activeLiveReviewReadsByMission.values()) {
        shutdownTasks.push(...reads)
      }
      shutdownTasks.push(...attachmentLifecycleTails.values())
      if (!archivePlaintextSweepFinished && archivePlaintextSweepOperation !== null) {
        archivePlaintextSweepOperation.cancel?.()
        shutdownTasks.push(archivePlaintextSweepSettled)
        shutdownTasks.push(archivePlaintextSweepOperation.workerExited)
      }
      for (const lifecycle of activeArchiveLifecycles) {
        lifecycle.controller.abort()
        shutdownTasks.push(lifecycle.completion)
      }
      for (const operation of activeArchiveWorkerOperations) {
        operation.cancel?.()
        shutdownTasks.push(operation.workerExited)
      }
      if (archiveCustodyRecoveryTimer !== null) {
        clearTimeout(archiveCustodyRecoveryTimer)
        archiveCustodyRecoveryTimer = null
        settleArchiveCustodyRecovery()
      }
      if (archiveCustodyRecoveryActive !== null) {
        archiveCustodyRecoveryController?.abort()
        shutdownTasks.push(archiveCustodyRecoveryActive)
      }
      archiveLeftoverCleanupStopped = true
      if (archiveLeftoverCleanup.isActive()) shutdownTasks.push(archiveLeftoverCleanup.stop())
      if (archiveRegistryReconciliationActive !== null) {
        archiveRegistryReconciliationController?.abort()
        shutdownTasks.push(archiveRegistryReconciliationActive)
      }
      if (!legacyEvidenceBackfillWorkerStopped && legacyEvidenceBackfillWorker !== null) {
        shutdownTasks.push(legacyEvidenceBackfillWorker.terminate().then(() => {
          legacyEvidenceBackfillWorkerStopped = true
        }))
      }
      if (shutdownTasks.length === 0) return
      // A refused quit keeps waiting on this so the app can still exit once the work ends [DON-331].
      shutdownSettled = Promise.allSettled(shutdownTasks).then(() => undefined)
      let timeout
      let shutdownDeadlineExceeded = false
      try {
        const results = await Promise.race([
          Promise.allSettled(shutdownTasks),
          new Promise((_, reject) => {
            timeout = setTimeout(() => {
              shutdownDeadlineExceeded = true
              reject(createShutdownRefusedError(backupCoordinator.pendingCount > 0))
            }, gpxShutdownJoinTimeoutMs)
          }),
        ])
        const unexpected = results.find((result) => result.status === 'rejected'
          && result.reason?.name !== 'AbortError'
          && result.reason?.code !== 'ARCHIVE_CANCELLED'
          && result.reason?.code !== 'ARCHIVE_CLEANUP_CANCELLED')
        if (unexpected !== undefined) throw unexpected.reason
      } catch (error) {
        if (shutdownDeadlineExceeded && backupCoordinator.pendingCount > 0) backupCoordinator.reportShutdownTimeout()
        throw error
      } finally {
        clearTimeout(timeout)
      }
    },
    /** Resolves once every task of the latest shutdown request has ended, however it ended. */
    whenShutdownSettled: () => shutdownSettled,
    close: () => {
      if (backupCoordinator.pendingCount > 0) {
        throw new Error('Cannot close the mission store while backups are pending; call prepareClose first.')
      }
      if (breadcrumbSessions.activeCount > 0 || activeBreadcrumbQueryControllers.size > 0) {
        throw new Error('Cannot close the mission store while breadcrumb transfers are active; call prepareClose first.')
      }
      if (legacyArchiveRegistryBackfillActive !== null) {
        throw new Error('Cannot close the mission store while archive registry backfill is active; call prepareClose first.')
      }
      if (activeCoverageRequests.size > 0 || activeCoverageWorkerExits.size > 0) {
        throw new Error('Cannot close the mission store while coverage requests are active; call prepareClose first.')
      }
      if (responsiveWriter.pendingCount > 0) {
        throw new Error('Cannot close the mission store while database writes are pending; call prepareClose first.')
      }
      if (activeGpxEvidenceImports.size > 0) {
        throw new Error('Cannot close the mission store while GPX evidence imports are active; call prepareClose first.')
      }
      if (activeSearchOperationPageReads.size > 0) {
        throw new Error('Cannot close the mission store while Search Operations page reads are active; call prepareClose first.')
      }
      if (activeLiveReviewReadsByMission.size > 0) {
        throw new Error('Cannot close the mission store while live Mission Review workers are active; call prepareClose first.')
      }
      if (attachmentLifecycleTails.size > 0) {
        throw new Error('Cannot close the mission store while marker attachment custody is active; call prepareClose first.')
      }
      if (!archivePlaintextSweepFinished) {
        throw new Error('Cannot close the mission store while archive plaintext cleanup is active; call prepareClose first.')
      }
      if (!legacyEvidenceBackfillWorkerStopped) {
        throw new Error('Cannot close the mission store while legacy evidence reconstruction is active; call prepareClose first.')
      }
      if (activeArchiveLifecycles.size > 0 || activeArchiveWorkerOperations.size > 0) {
        throw new Error('Cannot close the mission store while archive custody work is active; call prepareClose first.')
      }
      if (archiveCustodyRecoveryActive !== null || archiveLeftoverCleanup.isActive()) {
        throw new Error('Cannot close the mission store while archive custody recovery is active; call prepareClose first.')
      }
      storeClosed = true
      backupCoordinator.close()
      void responsiveWriter.close()
      archiveRegistryReconciliationController?.abort()
      if (gpxReceiptRecoveryTimer !== null) {
        clearTimeout(gpxReceiptRecoveryTimer)
        gpxReceiptRecoveryTimer = null
      }
      if (legacyArchiveRegistryBackfillTimer !== null) {
        clearTimeout(legacyArchiveRegistryBackfillTimer)
        legacyArchiveRegistryBackfillTimer = null
      }
      if (archiveRegistryReconciliationTimer !== null) {
        clearTimeout(archiveRegistryReconciliationTimer)
        archiveRegistryReconciliationTimer = null
      }
      if (archiveCustodyRecoveryTimer !== null) {
        clearTimeout(archiveCustodyRecoveryTimer)
        archiveCustodyRecoveryTimer = null
        settleArchiveCustodyRecovery()
      }
      void ingestAnomalyOutbox.dispose()
      for (const controller of activeBreadcrumbQueryControllers) {
        controller.abort()
      }
      activeBreadcrumbQueryControllers.clear()
      breadcrumbDotQueryControllersByRequestId.clear()
      for (const activeQuery of missionReviewQueryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      missionReviewQueryControllersByRequestId.clear()
      for (const activeQuery of missionReplayQueryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      missionReplayQueryControllersByRequestId.clear()
      for (const activeQuery of outingFixSummaryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      outingFixSummaryControllersByRequestId.clear()
      for (const activeQuery of coverageQueryControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      coverageQueryControllersByRequestId.clear()
      for (const activeQuery of coverageTileControllersByRequestId.values()) {
        activeQuery.controller.abort()
      }
      coverageTileControllersByRequestId.clear()
      void coverageTileRunner.close().catch(() => undefined)
      breadcrumbRemovalStore.close()
      db.close()
    },
    info: async () => ({
      schema_version: schemaVersion(db),
      synchronous_mode: db.pragma('synchronous', { simple: true }),
      database_path: databasePath,
      backup_path: backupPath,
    }),
    syncBackup: async (trigger) => backupCoordinator.syncBackup(trigger),
    createMissionArchive: async (missionId) => enqueueArchive(missionId),
    listMissionArchives: listMissionArchivesWithRetryAvailability,
    issueMissionArchiveReviewTicket: (archiveId) => archiveRegistry.issueReviewTicket(archiveId),
    getMissionCleanupEligibility: (input, context) =>
      enqueueMissionCleanupEligibility(input, context),
    startMissionCleanup: (input, operationContext) => enqueueMissionCleanup({
      mode: 'start',
      input,
      operationContext,
    }),
    listInterruptedMissionCleanups: async () => db.prepare(`SELECT mission_id, archive_id
      FROM mission_cleanup_journal WHERE state = 'in_progress'
      ORDER BY updated_at ASC, mission_id ASC`).all().map((row) => Object.freeze({
      missionId: row.mission_id,
      archiveId: row.archive_id,
    })),
    resumeMissionCleanup: (input, operationContext) => enqueueMissionCleanup({
      mode: 'resume',
      input,
      operationContext,
    }),
    recordMissionArchiveReviewOpened: (input) => archiveRegistry.recordReviewOpened(input),
    recordMissionArchiveReviewClosed: (input) => archiveRegistry.recordReviewClosed(input),
    recordMissionArchiveReviewMutationDenied: (input) =>
      archiveRegistry.recordReviewMutationDenied(input),
    verifyMissionArchive: async (input, operationContext) =>
      enqueueArchiveVerification(input, operationContext),
    cancelMissionArchiveOperation: async (operationId) => {
      const normalizedOperationId = normalizeArchiveOperationId(operationId)
      const lifecycle = activeArchiveLifecyclesByOperationId.get(normalizedOperationId)
      if (lifecycle !== undefined) {
        lifecycle.controller.abort()
        return true
      }
      if (archiveCorrectionAdmission?.operationId !== normalizedOperationId) return false
      archiveCorrectionAdmission.cancel?.()
      return true
    },
    createMission: async (input) => {
      await preemptArchiveCorrectionForOperationalStart()
      // A callout comes first: any copy not yet cleared waits for the next start.
      void archiveLeftoverCleanup.stop()
      const mission = createMission(db, input, outingStore)
      await safeStorageDiagnostic(() =>
        storageDiagnostics?.startMission(missionCounterContext(mission)),
      )
      return mission
    },
    createOuting: async (input) => runCoverageMutation(
      input.mission_id,
      () => outingStore.createOuting(input),
    ),
    endOuting: async (input) => runCoverageMutation(
      input.mission_id,
      () => outingStore.endOuting(input),
    ),
    renameOuting: async (input) => {
      assertArchiveCorrectionWriterIdle(input?.mission_id)
      assertMissionArchiveCorrectionWritable(db, input?.mission_id)
      return outingStore.renameOuting(input)
    },
    editOutingBoundaries: async (input) => runCoverageMutation(
      input.mission_id,
      // The two audited operations share one commit when the operator saves both fields.
      () => input.label === undefined
        ? outingStore.editOutingBoundaries(input)
        : db.transaction(() => {
          outingStore.editOutingBoundaries(input)
          return outingStore.renameOuting(input)
        })(),
    ),
    listOutings: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => outingStore.listOutings(missionId),
    ),
    selectMissionParticipants: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.selectMissionParticipants(input),
    ),
    resolveLegacyParticipantRoster: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.resolveLegacyParticipantRoster(input),
    ),
    addMissionParticipant: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.addMissionParticipant(input),
    ),
    removeMissionParticipant: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.removeMissionParticipant(input),
    ),
    listMissionParticipants: async (missionId) =>
      participantStore.listMissionParticipants(missionId),
    recordGroupMembershipEvents: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.recordGroupMembershipEvents(input),
    ),
    listGroupMembershipEvents: async (missionId, teamId) =>
      participantStore.listGroupMembershipEvents(missionId, teamId),
    upsertParticipantBackfillCheckpoint: async (input) => runCoverageMutation(
      input.mission_id,
      () => participantStore.upsertParticipantBackfillCheckpoint(input),
    ),
    listParticipantBackfillCheckpoints: async (missionId) =>
      participantStore.listParticipantBackfillCheckpoints(missionId),
    listParticipantHistoryExclusions: async (missionId) =>
      participantStore.listParticipantHistoryExclusions(missionId),
    readBreadcrumbRemovals: breadcrumbRemovalStore.readBreadcrumbRemovals,
    previewBreadcrumbRemoval: breadcrumbRemovalStore.previewBreadcrumbRemoval,
    cancelBreadcrumbRemovalPreview: breadcrumbRemovalStore.cancelBreadcrumbRemovalPreview,
    confirmBreadcrumbRemoval: breadcrumbRemovalStore.confirmBreadcrumbRemoval,
    restoreBreadcrumbRemoval: breadcrumbRemovalStore.restoreBreadcrumbRemoval,
    readOutingFixSummary: async (input, requestId) => {
      const normalizedRequestId = normalizeOutingFixSummaryRequestId(requestId, false)
      if (
        normalizedRequestId !== null &&
        outingFixSummaryControllersByRequestId.has(normalizedRequestId)
      ) {
        throw new Error('Outing fix-summary request ID is already active.')
      }
      const controller = new AbortController()
      const query = enqueueOutingFixSummary({ query: input, signal: controller.signal })
      const activeQuery = { controller, completion: query }
      if (normalizedRequestId !== null) {
        outingFixSummaryControllersByRequestId.set(normalizedRequestId, activeQuery)
      }
      try {
        const result = await query
        return {
          outings: result.outings,
          unassigned_accepted_fix_count: result.unassigned_accepted_fix_count,
          total_accepted_fix_count: result.total_accepted_fix_count,
        }
      } finally {
        if (
          normalizedRequestId !== null &&
          outingFixSummaryControllersByRequestId.get(normalizedRequestId) === activeQuery
        ) {
          outingFixSummaryControllersByRequestId.delete(normalizedRequestId)
        }
      }
    },
    cancelOutingFixSummary: async (requestId) => {
      const normalizedRequestId = normalizeOutingFixSummaryRequestId(requestId, true)
      const activeQuery = outingFixSummaryControllersByRequestId.get(normalizedRequestId)
      if (activeQuery === undefined) return false
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    readCoverageManifest: async (missionId, requestId) => executeCoverageRevisionRequest(
      missionId, requestId,
      async (signal) => {
        assertCoveragePublicationAvailable(missionId)
        const coverageMission = db.prepare(`SELECT change_seq, enumerated
          FROM coverage_missions WHERE mission_id = ?`).get(missionId)
        if (coverageMission?.enumerated !== 1) {
          const enumerationStartedAt = performance.now()
          const enumeration = await runCoverageWorker(
            { kind: 'enumerate', missionId },
            signal,
            false,
          )
          recordCoveragePerformance(missionId, {
            lastEnumerationDurationMs: performance.now() - enumerationStartedAt,
          })
          await runCoveragePublication(missionId, signal, () => {
            if (!coverageSnapshotInventoryMatches(missionId, enumeration, 'enumeration')) return { applied: false }
            return applyCoverageEnumeration(db, {
              missionId,
              expectedChangeSeq: enumeration.changeSeq,
              chunks: enumeration.chunks,
              updatedAt: now(),
            })
          })
        }
        await drainCoverageInvalidations(missionId, signal)
        const manifest = await runCoverageWorker(
          { kind: 'manifest', missionId }, signal, false,
        )
        const inserted = await runCoveragePublication(missionId, signal, () => {
          if (!coverageSnapshotInventoryMatches(missionId, manifest, 'manifest')) return 0
          return applyCoverageManifestInventory(db, {
            missionId,
            expectedChangeSeq: manifest.changeSeq,
            chunks: manifest.chunks,
            updatedAt: now(),
          })
        })
        const currentManifest = inserted === 0
          ? manifest
          : await runCoverageWorker({ kind: 'manifest', missionId }, signal, false)
        if (!coverageSnapshotInventoryMatches(missionId, currentManifest, 'manifest')) {
          throw createCoverageRevisionMovedError('Coverage inventory changed while loading history. Retry to read the new inventory.')
        }
        coverageManifestBuildEvidenceByMission.set(
          missionId,
          createCoverageManifestBuildEvidence(currentManifest),
        )
        return attachCoveragePerformance(missionId, currentManifest)
      },
    ),
    readCoverageChunk: async (input, requestId) => {
      const normalizedInput = normalizeCoverageChunkReadInput(input)
      return executeCoverageRequest(
        requestId,
        async (signal) => {
          const page = await runCoverageWorker(
            { ...normalizedInput, kind: 'chunk-page' }, signal, true,
          )
          if (page.nextCursor !== null) return page
          const summary = await runCoverageWorker({
            kind: 'chunk-summary',
            missionId: normalizedInput.missionId,
            key: normalizedInput.key,
            expectedContentRev: normalizedInput.expectedContentRev,
          }, signal, true)
          const applied = await runCoveragePublication(normalizedInput.missionId, signal, () => {
            return applyCoverageChunkBuild(db, {
              missionId: normalizedInput.missionId,
              deviceId: normalizedInput.key.device_id,
              periodKind: normalizedInput.key.period_kind,
              periodId: normalizedInput.key.period_id,
              expectedContentRev: normalizedInput.expectedContentRev,
              fixCount: summary.fix_count,
              fixDigest: summary.fix_digest,
              minTs: summary.min_ts,
              maxTs: summary.max_ts,
              updatedAt: now(),
            })
          })
          if (!applied) {
            const error = new Error('chunk-stale: coverage chunk revision changed')
            error.code = 'chunk-stale'
            throw error
          }
          return page
        },
      )
    },
    readCoverageClaim: async (input, requestId) => executeCoverageRequest(
      requestId,
      async (signal) => {
        const normalizedInput = normalizeCoverageClaimInput(db, input)
        const claim = await runCoverageWorker(
          {
            kind: 'claim',
            ...normalizedInput,
          },
          signal,
          false,
        )
        const health = await getIngestEvidenceHealth(
          db,
          ingestAnomalyOutbox,
          normalizedInput.missionId,
        )
        // Keep the direct bounded attestation as the final yielding boundary so
        // an accepted write cannot land between proof and the returned claim.
        const attestedClaim = assertCoverageClaimMatchesDatabase(
          db,
          normalizedInput,
          claim,
        )
        const blockers = [...attestedClaim.blockers]
        if (Number(health.pendingCount ?? 0) > 0) blockers.push('ingest_outbox_pending')
        if (health.state !== 'healthy') blockers.push('ingest_health_degraded')
        return {
          changeSeq: attestedClaim.changeSeq,
          databaseReady: blockers.length === 0,
          blockers: [...new Set(blockers)],
          chunkRevisions: attestedClaim.chunkRevisions,
        }
      },
    ),
    cancelCoverageQuery: async (requestId) => {
      const normalizedRequestId = normalizeCoverageQueryRequestId(requestId, true)
      const activeQuery = coverageQueryControllersByRequestId.get(normalizedRequestId)
      if (activeQuery === undefined) return false
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    syncCoverageTileCatalog: async (input, requestId) => executeCoverageRevisionRequest(
      input?.missionId, requestId,
      async (signal) => {
        const normalizedInput = normalizeAuthorizedCoverageCatalogInput(db, input)
        const exactBuildSummaries = readCoverageManifestBuildEvidence(
          coverageManifestBuildEvidenceByMission,
          normalizedInput,
        )
        const buildStartedAt = performance.now()
        const rawResult = await coverageTileRunner.syncCatalog(normalizedInput, { signal })
        let result
        try {
          result = normalizeCoverageCatalogWorkerResult(normalizedInput, rawResult)
        } catch (error) {
          const stageId = readDiscardableCoverageStageId(rawResult)
          if (stageId !== null) {
            await coverageTileRunner.discardCatalog({ stageId }).catch(() => undefined)
          }
          throw error
        }
        if (signal.aborted) {
          await coverageTileRunner.discardCatalog({ stageId: result.stageId })
          throw createCoverageRequestAbortError()
        }
        try {
          assertCoverageBuildCoverage(
            new Set(normalizedInput.chunks.map((chunk) =>
              createCoverageChunkIdentity(chunk.key))),
            result.builds,
          )
          assertCoverageBuildSummaries(result.builds, exactBuildSummaries)
        } catch (error) {
          await coverageTileRunner.discardCatalog({ stageId: result.stageId })
            .catch(() => undefined)
          if (error?.code === 'coverage-build-attestation') {
            await coverageTileRunner.invalidateWorker?.(error)
          }
          throw error
        }
        if (signal.aborted) {
          await coverageTileRunner.discardCatalog({ stageId: result.stageId })
          throw createCoverageRequestAbortError()
        }
        if (result.builds.length > 0) {
          recordCoveragePerformance(normalizedInput.missionId, {
            lastBuildDurationMs: performance.now() - buildStartedAt,
          })
        }
        let appliedBuilds
        try {
          appliedBuilds = await runCoveragePublication(normalizedInput.missionId, signal, () => {
            return applyCoverageChunkBuilds(db, {
              missionId: normalizedInput.missionId,
              builds: result.builds,
              updatedAt: now(),
            })
          })
        } catch (error) {
          await coverageTileRunner.discardCatalog({ stageId: result.stageId })
          throw error
        }
        // Every build matches the exact manifest summary for its requested
        // revision (asserted above) and the worker reads no other revision, so a
        // build the ledger now rejects is honest geometry for an older revision.
        // Serve it, name it as moved, and leave its built revision untouched,
        // rather than holding back every other period [DON-338 COV-2].
        const movedChunkKeys = new Set(appliedBuilds.rejectedChunkKeys)
        return {
          activationId: result.stageId,
          missionId: normalizedInput.missionId,
          periods: result.periods,
          delivered: result.delivered,
          moved: result.delivered
            .filter((entry) => movedChunkKeys.has(createCoverageChunkIdentity(entry.key)))
            .map((entry) => ({ key: { ...entry.key }, contentRev: entry.contentRev })),
        }
      },
    ),
    activateCoverageTileCatalog: async (input) => coverageTileRunner.commitCatalog({
      stageId: normalizeCoverageTileActivationId(input?.activationId),
    }),
    finalizeCoverageTileCatalog: async (input) => coverageTileRunner.finalizeCatalog({
      stageId: normalizeCoverageTileActivationId(input?.activationId),
    }),
    discardCoverageTileCatalog: async (input) => coverageTileRunner.discardCatalog({
      stageId: normalizeCoverageTileActivationId(input?.activationId),
    }),
    readCoverageTile: async (input, requestId) => {
      const normalizedInput = normalizeCoverageTileReadInput(input)
      return executeCoverageTileRead(
        requestId,
        (signal) => coverageTileRunner.readTile(normalizedInput, { signal }),
      )
    },
    cancelCoverageTileRead: async (requestId) => {
      const normalizedRequestId = normalizeCoverageQueryRequestId(requestId, true)
      const activeQuery = coverageTileControllersByRequestId.get(normalizedRequestId)
      if (activeQuery === undefined) return false
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    upsertDevice: async (input) => {
      return responsiveWriter.run(() => {
        assertArchiveCorrectionWriterIdle(input.mission_id)
        return upsertDevice(db, input)
      })
    },
    upsertDevicesBulk: async (input) => {
      assertArchiveCorrectionWriterIdle(input.mission_id)
      const startedAtMs = performance.now()
      const result = await responsiveWriter.run(() => {
        assertArchiveCorrectionWriterIdle(input.mission_id)
        return upsertDevicesBulk(db, input)
      })
      await safeStorageDiagnostic(() =>
        storageDiagnostics?.recordTrackingBatch({
          durationMs: performance.now() - startedAtMs,
          deviceCount: result.devices.length,
          changedDeviceEventCount: result.changedDeviceEventCount,
          observedAt: new Date().toISOString(),
        }),
      )
      return result.devices
    },
    getDevice: async (missionId, deviceId) => getDevice(db, missionId, deviceId),
    listDevices: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => all(db, 'SELECT * FROM devices WHERE mission_id = ? ORDER BY name ASC', missionId),
    ),
    addPosition: async (input) => {
      const result = await runCoverageMutation(
        input.mission_id,
        () => addPosition(db, input, coverageLedgerFaultInjection),
      )
      // A rejected observation may deliberately commit anomaly evidence.
      // Surface that rejection only after the owning transaction commits it.
      if (result instanceof RetainedPositionRejection) throw result.error
      return result
    },
    addPositionsBulk: async (input) => {
      const startedAtMs = performance.now()
      const result = await runCoverageMutation(
        input.mission_id,
        () => addPositionsBulk(db, input, true, coverageLedgerFaultInjection),
      )
      await safeStorageDiagnostic(() =>
        storageDiagnostics?.recordInsertedPositions({
          durationMs: performance.now() - startedAtMs,
          insertedPositionCount: result.insertedPositionCount,
          positionTelemetryEventCount: 0,
          skippedAmbiguousLegacyAdoptionCount:
            result.skippedAmbiguousLegacyAdoptionCount,
        }),
      )
      return result.positions
    },
    persistTrackingPositionsBulk: async (input) => {
      const startedAtMs = performance.now()
      const hasCheckpoints = (Array.isArray(input.checkpoints) && input.checkpoints.length > 0)
        || (Array.isArray(input.requests) && input.requests.length > 0)
      const result = await runCoverageMutation(
        input.mission_id,
        // The acknowledgement reports refused rows explicitly, so this is the
        // one write path that commits the good rows around a refused one.
        () => hasCheckpoints
          ? persistTrackingHistoryBatch(db, input, false, coverageLedgerFaultInjection, 'quarantine')
          : addPositionsBulk(db, input, false, coverageLedgerFaultInjection, true, 'quarantine'),
      )
      await safeStorageDiagnostic(() =>
        storageDiagnostics?.recordInsertedPositions({
          durationMs: performance.now() - startedAtMs,
          insertedPositionCount: result.insertedPositionCount,
          positionTelemetryEventCount: 0,
          skippedAmbiguousLegacyAdoptionCount:
            result.skippedAmbiguousLegacyAdoptionCount,
        }),
      )
      return {
        changedPositionCount: result.changedPositionCount,
        insertedPositionCount: result.insertedPositionCount,
        skippedAmbiguousLegacyAdoptionCount:
          result.skippedAmbiguousLegacyAdoptionCount,
        rejectedPositionCount: result.rejectedPositionCount,
        sourceIdentityConflictCount: result.sourceIdentityConflictCount,
        missionRejectedPositionTotal: result.missionRejectedPositionTotal,
        missionSourceIdentityConflictTotal: result.missionSourceIdentityConflictTotal,
        // Which rows of this batch were refused as source-id conflicts, so
        // the live trail never draws them [DON-338].
        refusedSourceIdentityConflicts: result.refusedSourceIdentityConflicts,
      }
    },
    persistTrackingHistoryBatch: async (input) => {
      const startedAtMs = performance.now()
      const result = await runCoverageMutation(
        input.mission_id,
        () => persistTrackingHistoryBatch(db, input, true, coverageLedgerFaultInjection),
      )
      await safeStorageDiagnostic(() =>
        storageDiagnostics?.recordInsertedPositions({
          durationMs: performance.now() - startedAtMs,
          insertedPositionCount: result.insertedPositionCount,
          positionTelemetryEventCount: 0,
          skippedAmbiguousLegacyAdoptionCount:
            result.skippedAmbiguousLegacyAdoptionCount,
        }),
      )
      return result.positions
    },
    listPositions: async (missionId, deviceId) =>
      deviceId === undefined
        ? all(db, 'SELECT * FROM positions WHERE mission_id = ? ORDER BY timestamp ASC', missionId)
        : all(db, 'SELECT * FROM positions WHERE mission_id = ? AND device_id = ? ORDER BY timestamp ASC', missionId, deviceId),
    listRecentPositions: async (missionId, perDeviceLimit) =>
      listRecentPositions(db, missionId, perDeviceLimit),
    startBreadcrumbQuery: (missionId, perDeviceLimit, requestId) => {
      if (storeClosed) return Promise.reject(new Error('Mission store is closed.'))
      return breadcrumbSessions.start(missionId, perDeviceLimit, requestId)
    },
    readBreadcrumbQueryFrame: (requestId, sequence) => breadcrumbSessions.read(requestId, sequence),
    finishBreadcrumbQuery: (requestId) => breadcrumbSessions.finish(requestId),
    breadcrumbQueryCompletion: (requestId) => breadcrumbSessions.completion(requestId),
    cancelBreadcrumbQuery: async (requestId) => breadcrumbSessions.cancel(requestId),
    listExactBreadcrumbDotPage: async (input, requestId) => {
      if (storeClosed || coverageShutdownRequested) throw new Error('Mission store is closing or closed.')
      const normalizedRequestId = normalizeBreadcrumbQueryRequestId(requestId, false)
      if (
        normalizedRequestId !== null &&
        breadcrumbDotQueryControllersByRequestId.has(normalizedRequestId)
      ) {
        throw new Error('Exact breadcrumb-dot query request ID is already active.')
      }
      const controller = new AbortController()
      const query = breadcrumbQueryTail.then(() =>
        breadcrumbDotQueryRunner({
          databasePath,
          query: input,
          signal: controller.signal,
        }),
      )
      breadcrumbQueryTail = query.then(
        () => undefined,
        () => undefined,
      )
      const activeQuery = { controller, completion: query }
      activeBreadcrumbQueryControllers.add(controller)
      if (normalizedRequestId !== null) {
        breadcrumbDotQueryControllersByRequestId.set(normalizedRequestId, activeQuery)
      }
      try {
        const result = await query
        return {
          positions: result.positions,
          totalPositionCount: result.totalPositionCount,
          ...(result.history === undefined ? {} : { history: result.history }),
          pagePositionCount: result.pagePositionCount,
          fromTimestamp: result.fromTimestamp,
          toTimestamp: result.toTimestamp,
          hasEarlier: result.hasEarlier,
          hasLater: result.hasLater,
          earlierCursor: result.earlierCursor,
          laterCursor: result.laterCursor,
        }
      } finally {
        activeBreadcrumbQueryControllers.delete(controller)
        if (
          normalizedRequestId !== null &&
          breadcrumbDotQueryControllersByRequestId.get(normalizedRequestId) === activeQuery
        ) {
          breadcrumbDotQueryControllersByRequestId.delete(normalizedRequestId)
        }
      }
    },
    cancelExactBreadcrumbDotQuery: async (requestId) => {
      const normalizedRequestId = normalizeBreadcrumbQueryRequestId(requestId, true)
      const activeQuery = breadcrumbDotQueryControllersByRequestId.get(normalizedRequestId)
      if (activeQuery === undefined) {
        return false
      }
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    readMissionReview: async (input, requestId) => {
      const normalizedRequestId = normalizeMissionReviewRequestId(requestId, false)
      if (
        normalizedRequestId !== null &&
        missionReviewQueryControllersByRequestId.has(normalizedRequestId)
      ) {
        throw new Error('Mission Review request ID is already active.')
      }
      const controller = new AbortController()
      const query = trackLiveMissionReviewRead(input?.missionId, () =>
        enqueueMissionReviewRead({
          query: input,
          signal: controller.signal,
        }))
      const activeQuery = { controller, completion: query }
      if (normalizedRequestId !== null) {
        missionReviewQueryControllersByRequestId.set(normalizedRequestId, activeQuery)
      }
      try {
        const result = await query
        return {
          auditEvents: result.auditEvents,
          breadcrumbCount: result.breadcrumbCount,
          correctionAuthorized: result.correctionAuthorized,
          ...(result.finishKnownAt === undefined ? {} : { finishKnownAt: result.finishKnownAt }),
          ...(result.lostHistory === undefined ? {} : { lostHistory: result.lostHistory }),
        }
      } finally {
        if (
          normalizedRequestId !== null &&
          missionReviewQueryControllersByRequestId.get(normalizedRequestId) === activeQuery
        ) {
          missionReviewQueryControllersByRequestId.delete(normalizedRequestId)
        }
      }
    },
    cancelMissionReviewRead: async (requestId) => {
      const normalizedRequestId = normalizeMissionReviewRequestId(requestId, true)
      const activeQuery = missionReviewQueryControllersByRequestId.get(normalizedRequestId)
      if (activeQuery === undefined) return false
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    readMissionReplay: async (input, requestId) => {
      return trackLiveMissionReviewRead(input?.missionId, () => {
        assertLegacyMissionObjectBackfillSettled(db)
        assertLegacyEventProvenanceReady(db, input?.missionId)
        assertMissionReplayGpxStateSettled(db, input)
        return executeMissionReplayRead(input, requestId, 'state')
      })
    },
    readMissionReplayTrackChunk: async (input, requestId) => {
      return trackLiveMissionReviewRead(input?.missionId, () => {
        assertLegacyMissionObjectBackfillSettled(db)
        assertLegacyEventProvenanceReady(db, input?.missionId)
        assertMissionReplayGpxStateSettled(db, input)
        return executeMissionReplayRead(input, requestId, 'chunk')
      })
    },
    readMissionReplayObjectChunk: async (input, requestId) => {
      return trackLiveMissionReviewRead(input?.missionId, () => {
        assertLegacyMissionObjectBackfillSettled(db)
        assertLegacyEventProvenanceReady(db, input?.missionId)
        assertMissionReplayGpxStateSettled(db, input)
        return executeMissionReplayRead(input, requestId, 'objects')
      })
    },
    readMissionReplayFilterPage: async (input, requestId) => {
      return trackLiveMissionReviewRead(input?.missionId, () => {
        assertLegacyEventProvenanceReady(db, input?.missionId)
        assertMissionReplayGpxStateSettled(db, input)
        return executeMissionReplayRead(input, requestId, 'filters')
      })
    },
    finishMissionReplayMapLoad: async (input, requestId) => {
      return trackLiveMissionReviewRead(input?.missionId, () => {
        assertLegacyMissionObjectBackfillSettled(db)
        assertLegacyEventProvenanceReady(db, input?.missionId)
        assertMissionReplayGpxStateSettled(db, input)
        return executeMissionReplayRead(input, requestId, 'finish')
      })
    },
    cancelMissionReplay: async (requestId) => {
      const normalizedRequestId = normalizeMissionReviewRequestId(requestId, true)
      const activeQuery = missionReplayQueryControllersByRequestId.get(normalizedRequestId)
      // A map session is named after its seek, so cancelling the seek also ends its map load.
      const released = retireMissionReplayMapSession(normalizedRequestId)
      if (activeQuery === undefined) return released
      activeQuery.controller.abort()
      await activeQuery.completion.catch(() => undefined)
      return true
    },
    listTrackingHistoryCheckpoints: async (missionId) =>
      listTrackingHistoryCheckpoints(db, missionId),
    countPositions: async (missionId, deviceId) => countPositions(db, missionId, deviceId),
    latestPositions: async (missionId) => latestPositions(db, missionId),
    listMissionEvents: async (missionId) =>
      // Tie-break on the implicit monotonic rowid so events written within the same
      // millisecond (e.g. the finalize sequence) keep their true insertion order
      // rather than ordering by a random UUID.
      all(db, 'SELECT * FROM mission_events WHERE mission_id = ? ORDER BY timestamp ASC, rowid ASC', missionId),
    listAuditEvents: async (missionId, options) => listAuditEvents(db, missionId, options),
    listIngestAnomalies: async (missionId, options) =>
      listIngestAnomalies(db, missionId, options),
    recordIngestRejections: async (input) => recordIngestRejections(
      db,
      ingestAnomalyOutbox,
      input,
    ),
    recordIngestEvidenceLoss: async (input) => recordIngestEvidenceLoss(
      db,
      ingestAnomalyOutbox,
      input,
    ),
    stageRendererEvidenceUncertainty: async (input) =>
      updateRendererEvidenceUncertainty(db, ingestAnomalyOutbox, input, 'stage'),
    resolveRendererEvidenceUncertainty: async (input) =>
      updateRendererEvidenceUncertainty(db, ingestAnomalyOutbox, input, 'resolve'),
    stageRendererEvidenceIncident: async (input) =>
      stageRendererEvidenceIncident(db, ingestAnomalyOutbox, input),
    resolveRendererEvidenceIncidents: async (input) =>
      resolveRendererEvidenceIncidents(ingestAnomalyOutbox, input),
    acknowledgeIngestEvidenceLoss: async (input) => acknowledgeIngestEvidenceLoss(
      db,
      ingestAnomalyOutbox,
      input,
      responsiveWriter,
    ),
    getIngestEvidenceHealth: async (missionId) => getIngestEvidenceHealth(
      db,
      ingestAnomalyOutbox,
      missionId,
    ),
    upsertMarker: async (input) => upsertVersionedById(
      db,
      evidenceVersionStore,
      'markers',
      'marker',
      normalizeMarkerMutation(input),
      markerDefaults,
    ),
    getMarker: async (markerId) => getById(db, 'markers', markerId, 'Marker'),
    /**
     * Reads one marker that live Review can still show with its attachment's
     * recorded digest, or null once the marker is deleted.
     */
    getLiveReviewMarker: async ({ missionId, markerId }) => readLiveMissionReviewFacet(
      missionId,
      () => {
        const marker = db.prepare('SELECT * FROM markers WHERE id = ? AND mission_id = ? AND retired_at IS NULL')
          .get(markerId, missionId)
        if (marker === undefined) return null
        return { marker, custody: readRecordedAttachmentCustody(db, missionId, marker.attachment_path) }
      },
    ),
    listMarkers: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => listDayEvidence(db, 'markers', missionId),
    ),
    deleteMarker: async (markerId) => retireVersionedById(
      db,
      evidenceVersionStore,
      'markers',
      'marker',
      normalizeBoundedRequiredText(
        markerId,
        'Marker identity',
        MAX_SEARCH_OPERATION_ID_LENGTH,
      ),
    ),
    upsertDrawing: async (input) => upsertDrawingEvidence(db, evidenceVersionStore, input),
    createDrawingShown: async (input) => createDrawingShown(db, evidenceVersionStore, input),
    getDrawing: async (drawingId) => getById(db, 'drawings', drawingId, 'Drawing'),
    listDrawings: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => listDayEvidence(db, 'drawings', missionId),
    ),
    deleteDrawing: async (drawingId) => retireDrawingEvidence(db, evidenceVersionStore, drawingId),
    upsertHelicopter: async (input) => upsertHelicopter(db, input),
    listHelicopters: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => all(db, 'SELECT * FROM helicopters WHERE mission_id = ? ORDER BY slot_key ASC', missionId),
    ),
    deleteHelicopter: async (helicopterId, expected) => db.transaction(() => {
      const current = db.prepare('SELECT * FROM helicopters WHERE id = ?').get(helicopterId)
      if (!current) return false
      verifyAircraftRecord(current, expected, helicopterId)
      return deleteById(db, 'helicopters', helicopterId)
    }).immediate(),
    upsertGpxImport: async (input) => {
      if (typeof input?.mission_id === 'string') gpxMoves.assertAvailable(input.mission_id, [input.source_path], input.id)
      return projectGpxImportForRenderer(upsertGpxEvidence(db, input))
    },
    listGpxImports: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => all(db, `SELECT * FROM gpx_track_imports
        WHERE mission_id = ? AND retired_at IS NULL AND import_state = 'complete'
          AND EXISTS (
            SELECT 1 FROM gpx_import_revisions AS revisions
            WHERE revisions.import_id = gpx_track_imports.id
          )
        ORDER BY display_name ASC, imported_at ASC`, missionId),
    ),
    listRetiredGpxPage: async (input) => readLiveMissionReviewFacet(
      normalizeGpxRendererId(input?.missionId, 'GPX mission'),
      () => listRetiredGpxPage(db, input),
    ),
    restoreGpxImport: async (input) => restoreRetainedGpx(db, {
      id: normalizeGpxRendererId(input?.id, 'GPX import'),
      mission_id: normalizeGpxRendererId(input?.mission_id, 'GPX mission'),
      retired_at: normalizeGpxRendererId(input?.retired_at, 'GPX retirement', 64),
      revision_sequence: input?.revision_sequence,
    }),
    deleteGpxImport: async (importId, expectedSourcePath, expectedRevision) => {
      gpxMoves.assertEditable(importId)
      return retireGpxEvidence(
        db,
        normalizeGpxRendererId(importId, 'GPX import'),
        gpxRetirementFaultInjection,
        expectedSourcePath,
        expectedRevision,
      )
    },
    listGpxImportRevisions: async (importId) => all(
      db,
      `SELECT * FROM gpx_import_revisions
        WHERE import_id = ? ORDER BY revision_sequence ASC`,
      importId,
    ).map(projectGpxRevisionMetadata),
    // Main-process only. Read identities and alias paths, never geometry or source bytes.
    readGpxSourceRows: (missionId, observing) => readLiveMissionReviewFacet(missionId, () => {
      if (observing) ensureWritableMission(db, missionId)
      const rows = []
      let bytes = 0
      // Iterate aliases once, looking up each owner by primary key. Joining
      // the other way scans every mission alias again for each import.
      for (const row of db.prepare(`SELECT id, source_path, display_name, outing_id,
          revision_sequence, retired_at, content_sha256, NULL AS alias
        FROM gpx_track_imports WHERE mission_id = ? AND import_state = 'complete'
        UNION ALL
        SELECT t.id, t.source_path, t.display_name, t.outing_id,
          t.revision_sequence, t.retired_at, t.content_sha256, a.source_path AS alias
        FROM gpx_import_aliases a CROSS JOIN gpx_track_imports t ON t.id = a.import_id
        WHERE a.mission_id = ? AND t.mission_id = a.mission_id AND t.import_state = 'complete'
          AND a.source_path <> t.source_path
        LIMIT 10001`).iterate(missionId, missionId)) {
        bytes += Buffer.byteLength(row.source_path) + Buffer.byteLength(row.alias ?? '') + Buffer.byteLength(row.display_name)
        if (bytes > 8 * 1024 * 1024 || rows.length >= 10000) {
          throw new Error('GPX source list too large to verify. Check the original files.')
        }
        rows.push(row)
      }
      return rows
    }),
    listGpxImportPage: async (input) => readLiveMissionReviewFacet(
      input?.missionId,
      () => listGpxImportProjectionPage(db, input),
    ),
    listGpxMapProjectionPage: async (input) => {
      const page = readLiveMissionReviewFacet(input?.missionId, () => listGpxMapProjectionPage(db, input))
      return trackLiveMissionReviewRead(input.missionId, () => verifyGpxMapPage(page))
    },
    listGpxImportRevisionPage: async (input) =>
      listGpxImportRevisionProjectionPage(db, input),
    listGpxImportIssues: async (input) => listGpxImportIssues(db, input),
    updateGpxImportPresentation: async (input) => {
      gpxMoves.assertEditable(input?.id)
      return updateGpxImportPresentation(db, input)
    },
    listGpxAreaLinks: async (missionId) => readLiveMissionReviewFacet(missionId,
      () => require('./gpx-area-links.cjs').readLinks(db, missionId)),
    saveGpxAreaLink: async (input) => db.transaction(() => {
      if (getActiveMission(db)?.id !== input?.missionId) throw new Error('Reopen the active mission before linking a GPX folder.')
      ensureWritableMission(db, input.missionId)
      return require('./gpx-area-links.cjs').saveLink(db, input, appendEvent)
    })(),
    assignGpxImportToOuting: async (input) => {
      gpxMoves.assertEditable(input?.import_id)
      return projectGpxImportForRenderer(assignGpxEvidenceToOuting(db, input))
    },
    importGpxEvidencePaths: async (input) => {
      if (input?.skipRetiredSources !== true) return importGpxEvidencePathsNow(input)
      const scan = watchedGpxScanTail.then(() => importGpxEvidencePathsNow(input))
      watchedGpxScanTail = scan.then(() => undefined, () => undefined)
      return scan
    },
    upsertSearchArea: async (input) => upsertSearchArea(db, evidenceVersionStore, input),
    listSearchAreas: async (missionId) => {
      const normalizedMissionId = normalizeBoundedRequiredText(
        missionId, 'Search area mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return readLiveMissionReviewFacet(
        normalizedMissionId,
        () => all(
          db,
          `SELECT * FROM search_areas WHERE mission_id = ? AND retired_at IS NULL
            ORDER BY name ASC, id ASC`,
          normalizedMissionId,
        ),
      )
    },
    retireSearchArea: async (areaId, actor) => retireSearchArea(
      db,
      evidenceVersionStore,
      areaId,
      actor,
    ),
    upsertSearchAssignment: async (input) => upsertSearchAssignment(
      db,
      evidenceVersionStore,
      input,
    ),
    listSearchAssignments: async (missionId) => {
      const normalizedMissionId = normalizeBoundedRequiredText(
        missionId, 'Search assignment mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return readLiveMissionReviewFacet(
        normalizedMissionId,
        () => all(
          db,
          `SELECT * FROM search_assignments WHERE mission_id = ? AND retired_at IS NULL
            ORDER BY created_at ASC, id ASC`,
          normalizedMissionId,
        ),
      )
    },
    upsertSearchPass: async (input) => upsertSearchPass(db, evidenceVersionStore, input),
    listSearchPasses: async (missionId) => {
      const normalizedMissionId = normalizeBoundedRequiredText(
        missionId, 'Search pass mission', MAX_SEARCH_OPERATION_ID_LENGTH,
      )
      return readLiveMissionReviewFacet(
        normalizedMissionId,
        () => listSearchPassRecords(db, normalizedMissionId),
      )
    },
    listSearchOperationPage: async (input) => trackLiveMissionReviewRead(
      input?.missionId,
      () => {
        const operation = searchOperationPageRunner({ databasePath, query: input })
        const workerExited = Promise.resolve(operation.workerExited ?? operation)
        activeSearchOperationPageReads.add(workerExited)
        void workerExited.finally(() => activeSearchOperationPageReads.delete(workerExited))
        const result = Promise.resolve(operation)
        Object.defineProperty(result, 'workerExited', { value: workerExited })
        return result
      },
    ),
    listMissionObjectVersions: async (input) => {
      assertLegacyMissionObjectBackfillSettled(db)
      return evidenceVersionStore.listVersions(input)
    },
    listLayerCatalogMetadata: async (missionId) => readLiveMissionReviewFacet(
      missionId,
      () => listLayerCatalogMetadata(db, missionId),
    ),
    upsertLayerCatalogMetadata: async (input) => upsertLayerCatalogMetadata(db, input),
    clearLayerCatalogMetadata: async (missionId) => clearLayerCatalogMetadata(db, missionId),
    patchLayerCatalogMetadata: async (input) => patchLayerCatalogMetadata(db, input),
    getMission: async (missionId) => getMission(db, missionId),
    // Main-process only: the saved record that a proposed change is compared with.
    readClosedEditSubject: async (table, id) => table === 'mission_participants' ? readParticipantName(db, id)
      : table === 'breadcrumb_removal' ? breadcrumbRemovalStore.describeRemoval(id)
      : table === 'breadcrumb_restore' ? breadcrumbRemovalStore.describeRestore(id)
      : CLOSED_EDIT_SUBJECTS.has(table) ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) ?? null : null,
    getCommittedArchiveCorrection: async (input) => readCommittedArchiveCorrection(input),
    listMissions: async () => all(db, 'SELECT * FROM missions ORDER BY start_time DESC')
      .map((mission) => withLostHistoryWarning(db, projectMissionStorageState(db, mission))),
    listMissionIdsAwaitingEvidenceClosure: async () => all(
      db,
      `SELECT id FROM missions
        WHERE status IN ('active', 'paused', 'finished')
        ORDER BY start_time DESC, rowid DESC`,
    ).map((mission) => mission.id),
    // Only missions whose renderer held unsaved rejected-position evidence
    // (a durable pending marker) can have lost it. When that cannot be known
    // (damaged marker, protocol not yet running, a failed marker write) every
    // open mission might have [DON-318].
    listRendererEvidenceScopesAwaitingClosure: async () => {
      const pending = await ingestAnomalyOutbox.readRendererEvidencePending()
      const uncertain = pending.uncertain || rendererEvidenceMarkerWriteFailed
      const markerKeys = new Map(pending.markers.map((marker) => [marker.missionId, marker.markerKey]))
      return all(
        db,
        `SELECT id, status FROM missions
          WHERE status IN ('active', 'paused', 'finished')
          ORDER BY start_time DESC, rowid DESC`,
      ).filter((mission) => uncertain || markerKeys.has(mission.id))
        .map((mission) => ({
          mission_id: mission.id,
          scope_reason: rendererEvidenceScopeReason(mission.status),
          ...(uncertain || !markerKeys.has(mission.id)
            ? {}
            : { pending_marker_key: markerKeys.get(mission.id) }),
        }))
    },
    // Called whenever a renderer is lost without a clean drain [DON-462]. Queued
    // behind saves already admitted, which could otherwise restore the claim. A
    // failed quit has closed the writer but must still record this, so the
    // withdrawal then follows the drained queue directly.
    withdrawOpenMissionHistoryClaims: async () => {
      const timestamp = now()
      const withdraw = () =>
        withdrawOpenMissionHistoryClaims(db, timestamp).map(({ missionId, deviceCount }) => {
          appendEvent(db, missionId, 'tracking_history_recheck_required', {
            reason: 'renderer_lost', device_count: deviceCount,
          }, timestamp)
          return { missionId, changeSeq: bumpCoverageChangeSequence(db, missionId, timestamp) }
        })
      const changes = await responsiveWriter.run(withdraw).catch(async (error) => {
        if (error?.name !== 'AbortError') throw error
        await responsiveWriter.close()
        return db.transaction(withdraw).immediate()
      })
      for (const { missionId, changeSeq } of changes) onCoverageChanged(missionId, changeSeq)
    },
    setRendererEvidencePending: async (input) => {
      const missionId = normalizeBoundedRequiredText(
        input?.mission_id,
        'Renderer evidence mission',
        MAX_RENDERER_EVIDENCE_MISSION_ID_LENGTH,
      )
      if (typeof input?.pending !== 'boolean') {
        throw new Error('Renderer evidence pending state must be true or false.')
      }
      if (input.pending) getMission(db, missionId)
      try {
        await ingestAnomalyOutbox.setRendererEvidencePending(missionId, input.pending)
      } catch (error) {
        if (input.pending) {
          // Absence of a marker no longer proves anything, now or after a restart.
          rendererEvidenceMarkerWriteFailed = true
          await ingestAnomalyOutbox.invalidateRendererEvidenceProtocol().catch(() => undefined)
        }
        throw error
      }
    },
    clearRendererEvidencePending: async (input) => {
      if (input === undefined) {
        // Called only after a confirmed clean drain: the renderer held nothing,
        // so an earlier failed marker write no longer leaves anything unknown.
        await ingestAnomalyOutbox.clearRendererEvidencePending(null)
        rendererEvidenceMarkerWriteFailed = false
        return
      }
      const missionIds = input?.mission_ids
      if (!Array.isArray(missionIds) || missionIds.length > 256
        || missionIds.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
        throw new Error('Renderer evidence pending clear request is invalid.')
      }
      await ingestAnomalyOutbox.clearRendererEvidencePending(missionIds)
    },
    establishRendererEvidenceProtocol: async () => {
      if (rendererEvidenceMarkerWriteFailed) return
      await ingestAnomalyOutbox.establishRendererEvidenceProtocol()
    },
    // Called per tracking chunk. Only recovery and transitions need the pause log.
    getActiveMission: async () => getActiveMission(db),
    getRecoverableMission: async () => withTrailPauses(db, getActiveMission(db)),
    runMarkerAttachmentIngest: async (missionId, writeAttachment, cleanupAttachment) =>
      enqueueAttachmentLifecycleOperation(missionId, async () => {
        ensureWritableMission(db, missionId)
        const written = await writeAttachment()
        const attachmentPath = typeof written === 'string' ? written : written?.attachmentPath
        try {
          if (typeof attachmentPath !== 'string' || attachmentPath === '') {
            throw new Error('Attachment write returned no stored path.')
          }
          const custody = typeof written === 'string'
            ? {}
            : normalizeMarkerAttachmentCustody(written.custody, missionId, attachmentPath)
          db.transaction(() => {
            ensureWritableMission(db, missionId)
            insertEvent(db, missionId, 'marker_attachment_ingested', now(), {
              attachment_path: attachmentPath,
              ...custody,
            })
          }).immediate()
          return attachmentPath
        } catch (error) {
          if (typeof cleanupAttachment === 'function' && typeof attachmentPath === 'string') {
            try {
              await cleanupAttachment(attachmentPath)
            } catch (cleanupError) {
              const failure = new Error(
                'Attachment custody cleanup failed after the write was rejected.',
              )
              failure.code = 'ATTACHMENT_CLEANUP_FAILED'
              failure.cause = cleanupError
              throw failure
            }
          }
          throw error
        }
      }),
    pauseMission: async (missionId) => transitionMission(db, missionId, 'active', 'paused', undefined, onCoverageChanged),
    resumeMission: async (missionId, day) => day === undefined
      ? transitionMission(db, missionId, 'paused', 'active', undefined, onCoverageChanged)
      : runCoverageMutation(missionId, () => db.transaction(() => {
          const mission = readStoredMission(db, missionId)
          const stamp = now()
          startSearchDay(db, outingStore, mission, day, stamp)
          // Only the outer coverage writer may announce a committed change.
          return transitionMission(db, missionId, 'paused', 'active', undefined, () => {}, stamp)
        })()),
    holdMissionForRecovery: async (missionId) =>
      transitionMission(db, missionId, 'active', 'paused', RECOVERY_HOLD_REASON),
    resumeRecoveredMission: async (missionId) => resumeRecoveredMission(db, missionId),
    finishMission: async (missionId, lostHistory) =>
      enqueueAttachmentLifecycleOperation(missionId, () => {
        if (gpxMoves.unfinished(missionId)) {
          throw new Error(GPX_MOVE_BLOCKS_FINISH)
        }
        if (lostHistory === undefined) return finishMission(db, missionId)
        return readLostHistoryHealthBlocker(ingestAnomalyOutbox, missionId).then((blocker) => {
          if (blocker !== null) throw new Error(blocker)
          return finishMission(db, missionId, true)
        })
      }),
    // Main-process only. What an exceptional Finish would leave out, and anything else in its way.
    readMissingHistory: async (missionId) => {
      const mission = getMission(db, missionId)
      if (mission.status !== 'active' && mission.status !== 'paused') throw new Error('This search is not running.')
      const missing = readMissingHistory(db, missionId)
      const settled = () => assertFinishNotBlocked(db, missionId, missing)
      return {
        missionName: mission.name, missing, stamp: stampMissingHistory(missing),
        trackers: db.prepare('SELECT device_id, name FROM devices WHERE mission_id = ? ORDER BY device_id').all(missionId),
        blocker: gpxMoves.unfinished(missionId) ? GPX_MOVE_BLOCKS_FINISH
          : readErrorMessage(settled) ?? await readLostHistoryHealthBlocker(ingestAnomalyOutbox, missionId),
      }
    },
    finalizeMission: async (missionId, custody, operationContext) =>
      enqueueFinalize(missionId, custody, operationContext),
    // Main-process only.
    assertUnlockApproved: async (missionId, archiveId) => {
      assertMissionCanBeReopened(db, missionId)
      assertArchiveIsCurrentFinalization(db, missionId, archiveId)
      await reconcileFinalizedMissionArchive(missionId)
      assertCurrentFinalizedArchiveReviewable(db, missionId)
      requireUnlockApproval(missionId, readLatestMissionFinalizedEpoch(db, missionId))
    },
    unlockFinalizedMission: (input) => unlockFinalizedMission(
      db,
      input,
      reconcileFinalizedMissionArchive,
      async (rehydrationInput) => {
        const admission = await acquireArchiveCorrectionAdmission(
          rehydrationInput.operationId,
          rehydrationInput.signal,
        )
        try {
          try {
            const operation = archiveCorrectionRunner({
              databasePath,
              snapshotPath: rehydrationInput.snapshotPath,
              expectedSha256: rehydrationInput.expectedSha256,
              expectedIdentity: rehydrationInput.expectedIdentity,
              missionId: rehydrationInput.missionId,
              archiveId: rehydrationInput.archiveId,
              operationId: rehydrationInput.operationId,
              finalizedEpoch: rehydrationInput.finalizedEpoch,
              adminName: rehydrationInput.adminName,
              approval: rehydrationInput.approval,
              reason: rehydrationInput.reason,
              attachmentDirectory: rehydrationInput.attachmentDirectory,
              attachmentMappings: rehydrationInput.attachmentMappings,
              signal: rehydrationInput.signal,
              faultInjection: archiveCorrectionFaultInjection,
              createUtilityProcess: createArchiveCorrectionUtilityProcess,
            })
            admission.cancel = () => {
              admission.cancellationRequested = true
              operation.cancel?.()
            }
            admission.workerExited = Promise.resolve(operation?.workerExited ?? operation)
            const terminal = await awaitArchiveWorker(operation)
            if (!isCommittedArchiveCorrection(
              db,
              rehydrationInput.missionId,
              rehydrationInput.archiveId,
              rehydrationInput.operationId,
            )) {
              const currentMission = getMission(db, rehydrationInput.missionId)
              if (currentMission.status === 'finished'
                || hasCorrectionAttachmentRecoveryResidue()) {
                markArchiveCorrectionCommitUnverified(rehydrationInput)
              }
              const failure = new Error(
                'Archive correction utility success did not match the exact durable commit.',
              )
              failure.code = ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
              throw failure
            }
            return terminal
          } catch (error) {
            const residue = hasCorrectionAttachmentRecoveryResidue()
            if (residue && archiveCorrectionAttachmentRecoveryFailure !== ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED) {
              markArchiveCorrectionAttachmentRecoveryRequired()
            }
            const committedCorrection = isCommittedArchiveCorrection(
              db,
              rehydrationInput.missionId,
              rehydrationInput.archiveId,
              rehydrationInput.operationId,
            )
            const status = getMission(db, rehydrationInput.missionId).status
            if (!committedCorrection && status === 'finished') {
              markArchiveCorrectionCommitUnverified(rehydrationInput)
              if (error?.code === ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED) throw error
              const failure = new Error(
                'Archive correction durable state does not identify the exact operation.',
              )
              failure.code = ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
              failure.cause = error
              throw failure
            }
            if (committedCorrection) {
              if (error?.code === 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED') throw error
              const failure = new Error(
                'Archive correction failed after commit before custody cleanup was proven.',
              )
              failure.code = 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'
              failure.cause = error
              throw failure
            }
            if (residue && status === 'finalized' && !archiveCorrectionAttachmentRecoveryShutdownRequested
              && archiveCorrectionAttachmentRecoveryFailure !== ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED
              && (error?.code === 'ARCHIVE_CANCELLED'
                || (error?.code === 'ARCHIVE_REHYDRATE_CLEANUP_REQUIRED'
                  && (admission.cancellationRequested || rehydrationInput.signal?.aborted)))) {
              const { missionId, archiveId, operationId, finalizedEpoch } = rehydrationInput
              startCorrectionRecovery({ missionId, archiveId, operationId, finalizedEpoch })
            }
            throw error
          }
        } finally {
          releaseArchiveCorrectionAdmission(admission)
        }
      },
    ),
  }

  /** Returns a projected mission only for an exact durable correction commit. */
  function readCommittedArchiveCorrection(input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'archiveId,missionId,operationId') {
      throw new Error('Archive correction commit identity is invalid.')
    }
    const missionId = normalizeBoundedRequiredText(
      input.missionId,
      'Archive correction commit mission identity',
      200,
    )
    const archiveId = normalizeBoundedRequiredText(
      input.archiveId,
      'Archive correction commit archive identity',
      200,
    )
    const operationId = normalizeBoundedRequiredText(
      input.operationId,
      'Archive correction commit operation identity',
      200,
    )
    return isCommittedArchiveCorrection(db, missionId, archiveId, operationId)
      ? getMission(db, missionId)
      : null
  }

  /** Reconciles a worker death that occurred after the durable correction transaction committed. */
  function isCommittedArchiveCorrection(database, missionId, archiveId, operationId) {
    const mission = database.prepare('SELECT status FROM missions WHERE id = ?')
      .get(missionId)
    const storageState = mission?.status === 'finished'
      ? readMissionLiveReviewStorageState(database, missionId)
      : null
    if (mission?.status !== 'finished'
      || !['live', 'recovery_required'].includes(storageState)) return false
    let unlockEventId
    try {
      unlockEventId = deriveArchiveLifecycleEventId(archiveId, 'mission-unlocked')
    } catch {
      return false
    }
    const event = database.prepare(`SELECT mission_id, event_type, details_json
      FROM mission_events WHERE id = ?`).get(unlockEventId)
    const details = readEventDetails(event?.details_json)
    return event?.mission_id === missionId && event.event_type === 'mission_unlocked'
      && details.restored_from_archive_id === archiveId
      && details.archive_correction_operation_id === operationId
      && details.resulting_status === 'finished'
      && details.storage_state === 'live'
  }

  /** Orders asynchronous attachment custody and Finish for one mission. */
  function enqueueAttachmentLifecycleOperation(missionId, execute) {
    const previous = attachmentLifecycleTails.get(missionId) ?? Promise.resolve()
    const operation = previous.then(execute)
    const settledTail = operation.catch(() => undefined)
    attachmentLifecycleTails.set(missionId, settledTail)
    void settledTail.finally(() => {
      if (attachmentLifecycleTails.get(missionId) === settledTail) {
        attachmentLifecycleTails.delete(missionId)
      }
    })
    return operation
  }

  /**
   * Caps Mission Review at one physical worker and waits for obsolete worker
   * exit separately from the renderer-facing cancellation promise.
   */
  function enqueueMissionReviewRead(input) {
    const previousWorker = missionReviewWorkerTail
    let releaseWorkerSlot = () => undefined
    let resolveWorkerExit = () => undefined
    const workerSlot = new Promise((resolve) => {
      releaseWorkerSlot = resolve
    })
    const workerExited = new Promise((resolve) => {
      resolveWorkerExit = resolve
    })
    missionReviewWorkerTail = previousWorker.then(() => workerSlot)
    const result = previousWorker.then(() => {
      let operation
      try {
        operation = missionReviewReadQueryRunner({
          databasePath,
          query: input.query,
          signal: input.signal,
        })
      } catch (error) {
        releaseWorkerSlot()
        resolveWorkerExit()
        throw error
      }
      const physicalExit = operation.workerExited ?? operation
      void Promise.resolve(physicalExit).then(() => {
        releaseWorkerSlot()
        resolveWorkerExit()
      }, () => {
        releaseWorkerSlot()
        resolveWorkerExit()
      })
      return operation
    })
    Object.defineProperty(result, 'workerExited', { value: workerExited })
    return result
  }

  function executeMissionReplayRead(input, requestId, kind) {
    const normalizedRequestId = normalizeMissionReviewRequestId(requestId, false)
    if (
      normalizedRequestId !== null
      && missionReplayQueryControllersByRequestId.has(normalizedRequestId)
    ) {
      throw new Error('Mission replay request ID is already active.')
    }
    const controller = new AbortController()
    const usesMapSession = kind === 'finish'
      || (input.mapSession !== undefined && (kind === 'state' || kind === 'chunk' || kind === 'objects'))
    const query = usesMapSession
      ? readMissionReplayMapPage({ query: input, signal: controller.signal, kind })
      : enqueueMissionReplayRead({ query: input, signal: controller.signal, kind })
    const activeQuery = { controller, completion: query }
    if (normalizedRequestId !== null) {
      missionReplayQueryControllersByRequestId.set(normalizedRequestId, activeQuery)
    }
    const result = Promise.resolve(query).finally(() => {
      if (missionReplayQueryControllersByRequestId.get(normalizedRequestId) === activeQuery) {
        missionReplayQueryControllersByRequestId.delete(normalizedRequestId)
      }
    })
    Object.defineProperty(result, 'workerExited', {
      value: query.workerExited ?? query,
    })
    return result
  }

  /** Lets current map pages finish, then releases the map workers of one mission, or of all. */
  function retireMissionReplayMapSessions(missionId = null) {
    for (const [session, reader] of missionReplayMapReadersBySession) {
      if (missionId === null || reader.missionId === missionId) retireMissionReplayMapSession(session)
    }
  }

  /** Releases one map load without disturbing another. */
  function retireMissionReplayMapSession(session) {
    const reader = missionReplayMapReadersBySession.get(session)
    missionReplayMapReadersBySession.delete(session)
    reader?.retire()
    return reader !== undefined
  }

  /**
   * Creates a map reader that starts once a map worker slot is free. A load beyond
   * the limit waits; it never takes the pinned evidence of a load in progress.
   */
  function createQueuedMissionReplayMapReader(missionId) {
    const ready = missionReplayMapWorkerTail.then(async () => {
      while (activeMissionReplayMapReaders.size >= MAX_MISSION_REPLAY_MAP_WORKERS) {
        await Promise.race([...activeMissionReplayMapReaders].map((active) => active.workerExited))
      }
      activeMissionReplayMapReaders.add(reader)
      void reader.workerExited.then(() => activeMissionReplayMapReaders.delete(reader))
    })
    const reader = createMissionReplayMapReader({ databasePath, missionId, ready })
    missionReplayMapWorkerTail = ready
    return reader
  }

  /**
   * Reads a map seek or page through the worker that belongs to its map load, in
   * slots beside the one-shot Replay slot, so neither another map load nor paging
   * the Replay panels can drop the evidence a load has pinned. A second read made
   * while its own load is busy gets a reader for that page only, so cancelling one
   * cannot stop the other.
   */
  function readMissionReplayMapPage(input) {
    const query = normalizeReplayWorkerQuery(input.query, input.kind)
    const session = query.mapSession
    const owner = missionReplayMapReadersBySession.get(session)
    if (owner !== undefined && owner.missionId !== query.missionId) {
      // Its snapshot could pass off another mission's old evidence as current.
      return Promise.reject(new Error('This Replay map load belongs to another mission. Re-seek the selected time.'))
    }
    // A seek must pin current evidence, never continue an older snapshot.
    if (input.kind === 'state') retireMissionReplayMapSession(session)
    const current = missionReplayMapReadersBySession.get(session)
    if (current !== undefined && current.failure !== null) {
      // Never hide a crash by quietly starting another worker for the same load.
      missionReplayMapReadersBySession.delete(session)
      return Promise.reject(current.failure)
    }
    const overlapping = current !== undefined && !current.retired && current.busy
    let reader = current
    if (current === undefined || current.retired || overlapping) {
      reader = createQueuedMissionReplayMapReader(query.missionId)
      if (!overlapping) {
        missionReplayMapReadersBySession.set(session, reader)
        void reader.workerExited.then(() => {
          // A failed reader stays until its load's next page reports the failure or the load is released.
          if (reader.failure === null && missionReplayMapReadersBySession.get(session) === reader) {
            missionReplayMapReadersBySession.delete(session)
          }
        })
      }
    }
    const result = reader.read({ query, kind: input.kind, signal: input.signal })
    if (overlapping) reader.retire()
    Object.defineProperty(result, 'workerExited', { value: reader.workerExited })
    return result
  }

  function enqueueMissionReplayRead(input) {
    const previousWorker = missionReplayWorkerTail
    let releaseWorkerSlot = () => undefined
    let resolveWorkerExit = () => undefined
    const workerSlot = new Promise((resolve) => { releaseWorkerSlot = resolve })
    const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
    missionReplayWorkerTail = previousWorker.then(() => workerSlot)
    const result = previousWorker.then(() => {
      let operation
      try {
        operation = missionReplayRunner({
          databasePath,
          query: input.query,
          signal: input.signal,
          kind: input.kind,
        })
      } catch (error) {
        releaseWorkerSlot()
        resolveWorkerExit()
        throw error
      }
      const physicalExit = operation.workerExited ?? operation
      void Promise.resolve(physicalExit).then(() => {
        releaseWorkerSlot()
        resolveWorkerExit()
      }, () => {
        releaseWorkerSlot()
        resolveWorkerExit()
      })
      return operation
    })
    Object.defineProperty(result, 'workerExited', { value: workerExited })
    return result
  }

  /**
   * Caps outing summaries at one physical worker. Renderer cancellation may
   * settle before worker termination, so the slot follows workerExited.
   */
  function enqueueOutingFixSummary(input) {
    const previousWorker = outingFixSummaryWorkerTail
    let releaseWorkerSlot = () => undefined
    const workerSlot = new Promise((resolve) => {
      releaseWorkerSlot = resolve
    })
    outingFixSummaryWorkerTail = previousWorker.then(() => workerSlot)
    return previousWorker.then(() => {
      let operation
      try {
        operation = outingFixSummaryRunner({
          databasePath,
          query: input.query,
          signal: input.signal,
        })
      } catch (error) {
        releaseWorkerSlot()
        throw error
      }
      const workerExited = operation.workerExited ?? operation
      void Promise.resolve(workerExited).then(releaseWorkerSlot, releaseWorkerSlot)
      return operation
    })
  }

  /** Returns only branded, expected revision races without rejecting the IPC call. */
  function executeCoverageRevisionRequest(missionId, requestId, execute) {
    return executeCoverageRequest(requestId, async (signal) => {
      try {
        return await execute(signal)
      } catch (error) {
        if (signal.aborted) throw createCoverageRequestAbortError()
        if (error?.code !== 'coverage-revision-moved' && error?.code !== 'chunk-stale') throw error
        return {
          kind: 'stale',
          reason: 'coverage_revision_moved',
          changeSeq: readCoverageChangeSequence(missionId),
        }
      }
    })
  }

  /** Runs one renderer-owned coverage operation with cancellation and ID reuse fencing. */
  function executeCoverageRequest(requestId, execute) {
    if (coverageShutdownRequested || storeClosed) throw createCoverageRequestAbortError()
    const normalizedRequestId = normalizeCoverageQueryRequestId(requestId, false)
    if (
      normalizedRequestId !== null &&
      coverageQueryControllersByRequestId.has(normalizedRequestId)
    ) {
      throw new Error('Coverage query request ID is already active.')
    }
    const controller = new AbortController()
    const activeQuery = {
      controller,
      completion: Promise.resolve().then(() => execute(controller.signal)),
    }
    activeCoverageRequests.add(activeQuery)
    if (normalizedRequestId !== null) {
      coverageQueryControllersByRequestId.set(normalizedRequestId, activeQuery)
    }
    return activeQuery.completion.finally(() => {
      activeCoverageRequests.delete(activeQuery)
      if (
        normalizedRequestId !== null &&
        coverageQueryControllersByRequestId.get(normalizedRequestId) === activeQuery
      ) {
        coverageQueryControllersByRequestId.delete(normalizedRequestId)
      }
    })
  }

  /** Runs one independently cancellable renderer tile read on the shared worker. */
  function executeCoverageTileRead(requestId, execute) {
    const normalizedRequestId = normalizeCoverageQueryRequestId(requestId, false)
    if (
      normalizedRequestId !== null &&
      coverageTileControllersByRequestId.has(normalizedRequestId)
    ) {
      throw new Error('Coverage tile request ID is already active.')
    }
    const controller = new AbortController()
    const activeQuery = {
      controller,
      completion: Promise.resolve().then(() => execute(controller.signal)),
    }
    if (normalizedRequestId !== null) {
      coverageTileControllersByRequestId.set(normalizedRequestId, activeQuery)
    }
    return activeQuery.completion.finally(() => {
      if (
        normalizedRequestId !== null &&
        coverageTileControllersByRequestId.get(normalizedRequestId) === activeQuery
      ) {
        coverageTileControllersByRequestId.delete(normalizedRequestId)
      }
    })
  }

  /** Publishes only a sequence that moved in the just-committed mutation. */
  async function runCoverageMutation(missionId, execute) {
    const { result, before, after } = await responsiveWriter.run(() => {
      assertArchiveCorrectionWriterIdle(missionId)
      assertMissionArchiveCorrectionWritable(db, missionId)
      const before = readCoverageChangeSequence(missionId)
      const result = execute()
      const after = readCoverageChangeSequence(missionId)
      return { result, before, after }
    })
    if (after > before) onCoverageChanged(missionId, after)
    return result
  }

  /** Preserves the immutable finalized archive membership, including derived coverage rows. */
  function assertCoveragePublicationAvailable(missionId) {
    assertArchiveCorrectionWriterIdle(missionId)
    assertStoreLiveMissionReviewAvailable(missionId)
    if (getMission(db, missionId).status === 'finalized') {
      const error = new Error('Coverage rebuilding is unavailable for finalized missions. Use Mission Review to inspect retained evidence, or unlock a correction before rebuilding coverage.')
      error.code = 'MISSION_COVERAGE_FINALIZED'
      throw error
    }
    assertMissionFinalizationNotInProgress(db, missionId)
  }

  /** Rechecks finalization and live storage ownership inside the publication transaction. */
  function runCoveragePublication(missionId, signal, publish) {
    return responsiveWriter.run(() => {
      assertCoveragePublicationAvailable(missionId)
      return publish()
    }, { signal })
  }

  /** Reads one coordinate-free scalar without creating coverage state. */
  function readCoverageChangeSequence(missionId) {
    return Number(db.prepare(`SELECT change_seq FROM coverage_missions
      WHERE mission_id = ?`).get(missionId)?.change_seq ?? 0)
  }

  /** Attests current metadata, allowing an older coherent snapshot without publishing obsolete inventory. */
  function coverageSnapshotInventoryMatches(missionId, result, kind) {
    try {
      assertCoverageResultInventory(db, missionId, result.chunks,
        kind === 'enumeration' ? (chunk) => chunk : (chunk) => chunk.key, kind)
      if (kind === 'manifest') assertCoverageManifestOutings(db, missionId, result.outings)
      return true
    } catch (error) {
      const structuralMismatch = /^Coverage (?:enumeration|manifest) result inventory (?:diverged from canonical metadata|omitted canonical chunks)\.$/u.test(error?.message ?? '')
        || error?.message === 'Coverage manifest outing metadata diverged from canonical metadata.'
      if (structuralMismatch && result.changeSeq < readCoverageChangeSequence(missionId)) return false
      throw error
    }
  }

  /** Drains each durable outing invalidation through worker analysis and bounded applies. */
  async function drainCoverageInvalidations(missionId, signal) {
    const pending = db.prepare(`SELECT id FROM coverage_invalidations
      WHERE mission_id = ? AND drained_at IS NULL ORDER BY created_at ASC, id ASC`)
      .all(missionId)
    for (const row of pending) {
      const analysis = await runCoverageWorker(
        { kind: 'invalidation-analysis', invalidationId: row.id },
        signal,
        false,
      )
      await runCoveragePublication(missionId, signal, () => {
        // Another manifest read may already have drained this exact durable row.
        const current = db.prepare('SELECT drained_at FROM coverage_invalidations WHERE id = ?').get(row.id)
        if (current?.drained_at !== null && current !== undefined) return
        return applyCoverageInvalidationDrain(db, {
          invalidationId: row.id,
          affectedKeys: normalizeCoverageInvalidationDrain(db, row.id, analysis),
          drainedAt: now(),
        })
      })
    }
  }

  function recordCoveragePerformance(missionId, update) {
    coveragePerformanceByMission.set(missionId, {
      lastEnumerationDurationMs:
        coveragePerformanceByMission.get(missionId)?.lastEnumerationDurationMs ?? null,
      lastBuildDurationMs:
        coveragePerformanceByMission.get(missionId)?.lastBuildDurationMs ?? null,
      ...update,
    })
  }

  function attachCoveragePerformance(missionId, manifest) {
    const performanceMetrics = coveragePerformanceByMission.get(missionId) ?? {
      lastEnumerationDurationMs: null,
      lastBuildDurationMs: null,
    }
    return {
      ...manifest,
      diagnostics: {
        ...manifest.diagnostics,
        ...performanceMetrics,
      },
    }
  }

  /** Serializes GPX evidence publications so identical concurrent sources share one identity. */
  /** Admits one bounded path import; watched scans first drop known retired answers. */
  async function importGpxEvidencePathsNow(input) {
    const candidate = normalizeGpxRendererRecord(input, 'GPX path import')
    const missionId = normalizeGpxRendererId(candidate.missionId, 'GPX import mission')
    if (
      !Array.isArray(candidate.paths) || candidate.paths.length < 1 || candidate.paths.length > 100 ||
      candidate.paths.some((entry) => typeof entry !== 'string'
        || entry.length < 1 || entry.length > 4_096 || entry.trim() === '')
    ) {
      throw new Error('GPX import paths are invalid.')
    }
    if (candidate.skipRetiredSources !== undefined
      && typeof candidate.skipRetiredSources !== 'boolean') {
      throw new Error('GPX import retired-source option is invalid.')
    }
    assertGpxImportAdmissionOpen()
    if (gpxImportQueueFault !== null) throw gpxImportQueueFault
    ensureWritableMission(db, missionId)
    // Receipts, the worker and the retired lookup all use one normalized identity.
    while (gpxMoves.busy()) await gpxMoves.settled()
    assertGpxImportAdmissionOpen()
    const requested = candidate.paths.map((entry) => normalizeGpxSourcePathIdentity(entry.trim()))
    const generation = gpxMoves.generation()
    const reserved = gpxMoves.reservedPaths(missionId)
    const requestedPaths = requested.filter(file => !reserved.has(file))
    const deferredPaths = requested.filter(file => reserved.has(file))
    const skipped = candidate.skipRetiredSources ? [] : deferredPaths.map(sourcePath => ({
      sourcePath, reason: 'GPX move incomplete. Check the pending move in Manage area folders.',
    }))
    const deferred = deferredPaths.length ? { deferredPaths } : {}
    const selection = candidate.skipRetiredSources === true
      ? await selectWatchedGpxPathsToImport(db, missionId, requestedPaths, watchedGpxFingerprints, candidate.areaScan === true)
      : { selected: requestedPaths, unchanged: [], retiredCount: 0, retiredIssueCount: 0 }
    const paths = selection.selected
    // A resumed move may have started while an unrelated file was being
    // checked. Let it settle before dispatch. A preview needs no reselection.
    while (gpxMoves.busy()) await gpxMoves.settled()
    assertGpxImportAdmissionOpen()
    if (generation !== gpxMoves.generation()) return importGpxEvidencePathsNow(input)
    // Unchanged files are reported apart from imports, so a rescan never looks
    // like new evidence to the renderer [DON-350] [M-37].
    const { unchanged, retiredCount, retiredIssueCount } = selection
    if (paths.length === 0) {
      return { imports: [], failures: skipped, ...deferred, unchanged, retiredCount, retiredIssueCount, dispatchDurationMs: 0 }
    }
    assertGpxImportAdmissionOpen()
    if (gpxImportQueueFault !== null) throw gpxImportQueueFault
    ensureWritableMission(db, missionId)
    if (migrationState.gpxReceiptRecoveryRemaining > 0
      || gpxReceiptRecoveryFailure !== null) {
      throw new Error(
        'Interrupted GPX evidence receipts are still being recovered in bounded background slices. Current positions remain available; retry the import after recovery completes.',
      )
    }
    const admittedBatchCount = queuedGpxEvidenceImports.length + (gpxImportWorkerActive ? 1 : 0)
    if (admittedBatchCount >= MAX_ADMITTED_GPX_IMPORT_BATCHES) {
      throw new Error(
        'The GPX evidence import queue is full. Wait for an admitted import to settle before adding more files.',
      )
    }
    const batchId = randomUUID()
    startGpxImportBatch(db, {
      batchId,
      missionId,
      totalFiles: paths.length,
      paths,
    })
    const controller = new AbortController()
    const result = enqueueGpxEvidenceImport({
      databasePath,
      foregroundWriterBuffer: responsiveWriter.pendingBuffer,
      missionId,
      paths,
      ...(candidate.skipRetiredSources === true ? { skipRetiredSources: true } : {}),
      ...(candidate.areaScan === true ? { areaScan: true } : {}),
      batchId,
      receiptsStarted: true,
      faultInjection: options.gpxEvidenceImportFaultInjection,
      signal: controller.signal,
    })
    const entry = {
      controller,
      completion: Promise.resolve(result).catch(() => undefined),
      workerExited: result?.workerExited ?? Promise.resolve(),
    }
    entry.quiesced = Promise.allSettled([entry.completion, entry.workerExited])
    activeGpxEvidenceImports.add(entry)
    entry.quiesced.finally(() => activeGpxEvidenceImports.delete(entry))
    const reported = Promise.resolve(result).then((value) => ({ ...value, ...deferred,
      ...(skipped.length ? { failures: [...value.failures, ...skipped] } : {}), unchanged, retiredCount, retiredIssueCount }))
    Object.defineProperty(reported, 'workerExited', { value: entry.workerExited })
    return reported
  }

  /** Refuses new GPX import work once the store has started closing. */
  function assertGpxImportAdmissionOpen() {
    if (storeClosed || coverageShutdownRequested) throw new Error('Mission store is closing or closed.')
  }

  function enqueueGpxEvidenceImport(input) {
    let resolveResult = () => undefined
    let rejectResult = () => undefined
    let resolveWorkerExit = () => undefined
    const result = new Promise((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    const workerExited = new Promise((resolve) => { resolveWorkerExit = resolve })
    queuedGpxEvidenceImports.push({
      input,
      rejectResult,
      resolveResult,
      resolveWorkerExit,
    })
    Object.defineProperty(result, 'workerExited', { value: workerExited })
    startNextGpxEvidenceImport()
    return result
  }

  /** Starts the next queued GPX import only after the prior worker has exited. */
  function startNextGpxEvidenceImport() {
    if (gpxImportWorkerActive) return
    const queued = queuedGpxEvidenceImports.shift()
    if (queued === undefined) return
    if (queued.input.signal?.aborted === true) {
      const error = new Error('GPX evidence import worker was cancelled before it started.')
      error.name = 'AbortError'
      queued.rejectResult(error)
      queued.resolveWorkerExit()
      startNextGpxEvidenceImport()
      return
    }
    if (gpxImportQueueFault !== null) {
      queued.rejectResult(gpxImportQueueFault)
      queued.resolveWorkerExit()
      startNextGpxEvidenceImport()
      return
    }
    gpxImportWorkerActive = true
    let operation
    try {
      operation = gpxEvidenceImportRunner(queued.input)
    } catch (error) {
      queued.rejectResult(error)
      queued.resolveWorkerExit()
      gpxImportWorkerActive = false
      startNextGpxEvidenceImport()
      return
    }
    let failure = null
    const outcome = Promise.resolve(operation).then(queued.resolveResult, (error) => { failure = error })
    const exited = Promise.resolve(operation?.workerExited ?? operation).catch(() => undefined)
    // The next worker starts only after a stopped batch is settled, so its
    // rows are never mistaken for the next batch's [DON-350] [M-36].
    void Promise.allSettled([outcome, exited])
      .then(async () => {
        const settlement = await settleStoppedGpxImportBatch(queued.input)
        if (failure === null) return
        if (gpxImportQueueFault !== null && settlement === null) {
          const cause = failure instanceof Error ? failure.message : String(failure)
          queued.rejectResult(new Error(`${cause.replace(/\.?$/u, '.')} ${gpxImportQueueFault.message}`))
          return
        }
        queued.rejectResult(describeStoppedGpxImport(failure, settlement))
      })
      .finally(() => {
        queued.resolveWorkerExit()
        gpxImportWorkerActive = false
        startNextGpxEvidenceImport()
      })
  }

  /**
   * Settles a batch whose worker exited without finishing it (stalled, crashed
   * or failed), using the startup recovery rules, so Finish, archive and
   * retries work without a restart. Returns the batch counts, or null when the
   * batch finished normally or recovery is left to the next startup.
   */
  async function settleStoppedGpxImportBatch(input) {
    if (storeClosed || coverageShutdownRequested) return null
    let lastError = null
    // Once settlement starts, retries finish it whatever the batch status reads, since
    // receipt recovery may already have closed the batch before cleanup failed.
    let started = false
    const fault = options.gpxStoppedBatchSettlementFault
    let onceFault = fault?.onceBeforeStagingCleanup instanceof Error ? fault.onceBeforeStagingCleanup : null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250))
      if (storeClosed || coverageShutdownRequested) return null
      try {
        if (fault instanceof Error) throw fault
        if (!started) {
          const batch = db.prepare('SELECT status FROM gpx_import_batches WHERE id = ?').get(input.batchId)
          if (batch?.status !== 'running') return null
          started = true
        }
        return reconcileStoppedGpxImportBatch(db, input.batchId, input.missionId, now(), () => {
          if (onceFault === null) return
          const injected = onceFault
          onceFault = null
          throw injected
        })
      } catch (error) {
        lastError = error
      }
    }
    // Never start unrestricted recovery here: it would treat the next running
    // batch's receipts as abandoned. Hold the queue and let startup recovery
    // settle this batch, with words the operator can act on [DON-350] [M-36].
    const reason = safeEvidenceFailureReason(lastError?.message ?? lastError)
    console.error(`Stopped GPX import batch could not be settled in session: ${reason}`)
    gpxImportQueueFault = new Error(
      `A GPX import stopped part way and could not be tidied up (${reason}). `
      + 'No further GPX imports will run until SAR Tracker is restarted; the restart finishes the recovery '
      + 'and lists any unimported files for review.',
    )
    return null
  }

  /** Serializes chunk payload reads while allowing small manifest/claim reads alongside. */
  function runCoverageWorker(query, signal, serializeChunk) {
    if (coverageWorkerFault !== null) throw coverageWorkerFault
    if (!serializeChunk) {
      return normalizeCoverageOperation(
        query,
        coverageQueryRunner({ databasePath, query, signal }),
      )
    }
    const previousWorker = coverageChunkWorkerTail
    let releaseWorkerSlot = () => undefined
    const workerSlot = new Promise((resolve) => { releaseWorkerSlot = resolve })
    coverageChunkWorkerTail = previousWorker.then(() => workerSlot)
    return waitForCoverageWorkerSlot(previousWorker, signal).catch((error) => {
      releaseWorkerSlot()
      throw error
    }).then(() => {
      let operation
      try {
        operation = normalizeCoverageOperation(
          query,
          coverageQueryRunner({ databasePath, query, signal }),
        )
      } catch (error) {
        releaseWorkerSlot()
        throw error
      }
      const workerExited = operation.workerExited ?? operation
      void Promise.resolve(workerExited).then(releaseWorkerSlot, releaseWorkerSlot)
      return operation
    })
  }

  /** Lets queued reads fail or cancel without releasing the physical worker's slot. */
  function waitForCoverageWorkerSlot(previousWorker, signal) {
    if (coverageWorkerFault !== null) return Promise.reject(coverageWorkerFault)
    return new Promise((resolve, reject) => {
      const settle = (error) => {
        coverageWorkerFaultWaiters.delete(failed)
        signal?.removeEventListener('abort', aborted)
        if (error !== undefined) reject(error)
        else resolve()
      }
      const failed = () => settle(coverageWorkerFault)
      const aborted = () => settle(createCoverageRequestAbortError())
      coverageWorkerFaultWaiters.add(failed)
      signal?.addEventListener('abort', aborted, { once: true })
      if (signal?.aborted) aborted()
      void previousWorker.then(() => settle(), settle)
    })
  }

  /** Normalizes injected and production worker operations without losing exit ownership. */
  function normalizeCoverageOperation(query, operation) {
    const physicalExit = Promise.resolve(operation.workerExited ?? operation).catch(() => undefined)
    activeCoverageWorkerExits.add(physicalExit)
    void physicalExit.then(() => activeCoverageWorkerExits.delete(physicalExit))
    const normalized = Promise.resolve(operation).then((result) =>
      // Only transport caps belong here; live metadata can grow or shrink after
      // the worker snapshot. Transaction-local bounds are enforced by the worker.
      normalizeCoverageWorkerResult(query, result))
      .catch(async (error) => {
        // Cancellation settles the runner before terminate() has closed SQLite.
        // Keep request and shutdown ownership until the physical worker exit.
        let timeout
        try {
          await Promise.race([
            physicalExit,
            new Promise((_, reject) => {
              timeout = setTimeout(() => {
                coverageWorkerFault = new Error('Coverage worker did not exit after cancellation or failure. Restart the application; the mission store remains open until the worker exits.', { cause: error })
                for (const failed of [...coverageWorkerFaultWaiters]) failed()
                reject(coverageWorkerFault)
              }, gpxShutdownJoinTimeoutMs)
            }),
          ])
        } finally { clearTimeout(timeout) }
        throw error
      })
    Object.defineProperty(normalized, 'workerExited', {
      value: operation.workerExited ?? operation,
    })
    return normalized
  }
}

function migrate(db, archiveDirectory) {
  const migrationTime = now()
  const applyMigrations = db.transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const existingSchemaVersion = readStoredSchemaVersion(db)
  if (existingSchemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Cannot open mission store created by newer mission store schema ${existingSchemaVersion}; this build supports schema ${CURRENT_SCHEMA_VERSION}.`,
    )
  }
  const anomalySummaryRequiresBackfill = !tableExists(
    db,
    'ingest_anomaly_mission_health',
  )
  const participantsRequireGrandfathering = !tableExists(db, 'mission_participants')
  const positionsRequireProvenanceBackfill = !columnExists(
    db,
    'positions',
    'timestamp_provenance_recorded_at',
  )
  const eventProvenanceRequiresBackfill = existingSchemaVersion < MISSION_EVIDENCE_VERSION_SCHEMA
    || !columnExists(db, 'mission_events', 'recorded_at')
    || !columnExists(db, 'mission_events', 'recording_completeness')
    || !columnExists(db, 'mission_group_membership_events', 'sequence')
    || !columnExists(db, 'mission_group_membership_events', 'recorded_at')
    || !columnExists(db, 'mission_group_membership_events', 'recording_completeness')
  const gpxSourceRevisionRequiresBackfill = !columnExists(
    db,
    'gpx_import_revisions',
    'source_revision_sequence',
  )

  db.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('idle', 'active', 'paused', 'finished', 'finalized')),
      start_time TEXT NOT NULL,
      pause_time TEXT,
      finish_time TEXT,
      paused_seconds INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      schema_version INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
    CREATE TABLE IF NOT EXISTS outings (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      label TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      CHECK (ended_at IS NULL OR ended_at > started_at)
    );
    CREATE INDEX IF NOT EXISTS idx_outings_mission_started
      ON outings(mission_id, started_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outings_mission_active
      ON outings(mission_id) WHERE ended_at IS NULL;
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      last_seen TEXT,
      status TEXT NOT NULL CHECK(status IN ('online', 'offline', 'unknown')),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      UNIQUE (mission_id, device_id)
    );
    CREATE TABLE IF NOT EXISTS mission_teams (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      traccar_group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      frozen_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      UNIQUE (mission_id, traccar_group_id)
    );
    CREATE TABLE IF NOT EXISTS mission_participants (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('device', 'group')),
      traccar_device_id TEXT,
      mission_team_id TEXT,
      provenance TEXT NOT NULL CHECK (provenance IN ('explicit', 'grandfathered', 'legacy_auto')),
      effective_from TEXT NOT NULL,
      added_at TEXT NOT NULL,
      added_by TEXT,
      removed_at TEXT,
      removed_by TEXT,
      starting_member_device_ids_json TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_team_id) REFERENCES mission_teams(id),
      CHECK ((kind = 'device') = (traccar_device_id IS NOT NULL)),
      CHECK ((kind = 'group') = (mission_team_id IS NOT NULL)),
      CHECK (removed_at IS NULL OR removed_at >= added_at)
    );
    CREATE INDEX IF NOT EXISTS idx_mission_participants_mission
      ON mission_participants(mission_id);
    CREATE TABLE IF NOT EXISTS mission_replay_generations (
      mission_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL CHECK(generation >= 0),
      search_operations_generation INTEGER NOT NULL DEFAULT 0
        CHECK(search_operations_generation >= 0),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS mission_finalization_fences (
      mission_id TEXT PRIMARY KEY,
      requested_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_participants_active_device
      ON mission_participants(mission_id, traccar_device_id)
      WHERE kind = 'device' AND removed_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_participants_active_group
      ON mission_participants(mission_id, mission_team_id)
      WHERE kind = 'group' AND removed_at IS NULL;
    CREATE TABLE IF NOT EXISTS mission_group_membership_events (
      id TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      mission_id TEXT NOT NULL,
      mission_team_id TEXT NOT NULL,
      traccar_device_id TEXT NOT NULL,
      change TEXT NOT NULL CHECK (change IN ('member', 'left')),
      observed_at TEXT NOT NULL,
      recorded_at TEXT,
      recording_completeness TEXT CHECK(recording_completeness IN ('complete', 'legacy_baseline')),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_team_id) REFERENCES mission_teams(id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_membership_mission_team
      ON mission_group_membership_events(mission_id, mission_team_id, observed_at, sequence);
    CREATE TABLE IF NOT EXISTS participant_backfill_checkpoints (
      mission_id TEXT NOT NULL,
      traccar_device_id TEXT NOT NULL,
      window_from TEXT NOT NULL,
      window_to TEXT NOT NULL,
      reconciled_until TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, traccar_device_id, window_from),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      source_position_id TEXT,
      name TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      altitude REAL,
      speed REAL,
      battery REAL,
      accuracy REAL,
      source TEXT,
      timestamp TEXT NOT NULL,
      data_origin TEXT NOT NULL DEFAULT 'live' CHECK(data_origin IN ('live', 'cache')),
      received_at TEXT,
      content_hash TEXT,
      source_kind TEXT,
      timestamp_source TEXT CHECK(timestamp_source IS NULL OR timestamp_source = 'fix'),
      timestamp_provenance_recorded_at TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_id, device_id) REFERENCES devices(mission_id, device_id)
    );
    CREATE INDEX IF NOT EXISTS idx_positions_mission_device_timestamp ON positions(mission_id, device_id, timestamp);
    CREATE TABLE IF NOT EXISTS coverage_chunks (
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      period_kind TEXT NOT NULL CHECK (period_kind IN ('outing', 'unassigned')),
      period_id TEXT NOT NULL DEFAULT '',
      content_rev INTEGER NOT NULL DEFAULT 1,
      built_rev INTEGER,
      fix_count INTEGER,
      fix_digest TEXT,
      min_ts TEXT,
      max_ts TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, device_id, period_kind, period_id),
      CHECK ((period_kind = 'outing') = (period_id <> '')),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_coverage_chunks_mission
      ON coverage_chunks(mission_id);
    CREATE TABLE IF NOT EXISTS coverage_missions (
      mission_id TEXT PRIMARY KEY,
      change_seq INTEGER NOT NULL DEFAULT 0,
      enumerated INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS coverage_invalidations (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN (
        'outing_created',
        'outing_ended',
        'outing_boundaries_edited',
        'enumeration_required'
      )),
      subject_outing_id TEXT NOT NULL,
      old_started_at TEXT,
      old_ended_at TEXT,
      new_started_at TEXT,
      new_ended_at TEXT,
      range_from TEXT NOT NULL,
      range_to TEXT,
      created_at TEXT NOT NULL,
      drained_at TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_coverage_invalidations_pending
      ON coverage_invalidations(mission_id, drained_at);
    CREATE TABLE IF NOT EXISTS tracking_history_checkpoints (
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      history_from TEXT NOT NULL,
      reconciled_until TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, device_id),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_id, device_id) REFERENCES devices(mission_id, device_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS position_revisions (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      position_id TEXT NOT NULL,
      source_position_id TEXT NOT NULL,
      corrected_at TEXT NOT NULL,
      changed_fields_json TEXT NOT NULL,
      previous_json TEXT NOT NULL,
      corrected_json TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (position_id) REFERENCES positions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_position_revisions_position_corrected
      ON position_revisions(position_id, corrected_at);
    CREATE TABLE IF NOT EXISTS ingest_anomalies (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('rejected', 'conflict')),
      anomaly_key TEXT NOT NULL,
      device_id TEXT,
      source_position_id TEXT,
      reason_class TEXT NOT NULL,
      received_at TEXT NOT NULL,
      canonical_payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      UNIQUE (mission_id, kind, anomaly_key)
    );
    CREATE INDEX IF NOT EXISTS idx_ingest_anomalies_mission_created
      ON ingest_anomalies(mission_id, created_at);
    CREATE TABLE IF NOT EXISTS ingest_anomaly_deliveries (
      delivery_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      projected_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, delivery_id),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ingest_anomaly_mission_health (
      mission_id TEXT PRIMARY KEY,
      conflict_count INTEGER NOT NULL DEFAULT 0,
      rejected_count INTEGER NOT NULL DEFAULT 0,
      affected_device_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ingest_anomaly_devices (
      mission_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      conflict_count INTEGER NOT NULL DEFAULT 0,
      rejected_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (mission_id, device_id),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS markers (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('ipp_lkp', 'clue', 'hazard', 'casualty')),
      name TEXT NOT NULL,
      description TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      irish_grid_e INTEGER NOT NULL,
      irish_grid_n INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      display_order INTEGER NOT NULL DEFAULT 0,
      subject_category TEXT,
      clue_type TEXT,
      confidence REAL,
      found_by TEXT,
      hazard_type TEXT,
      severity TEXT,
      condition TEXT,
      treatment TEXT,
      evacuation_priority TEXT,
      label_size INTEGER,
      updated_by TEXT,
      coordinator_ids TEXT,
      attachment_path TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS drawings (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('line', 'search_area', 'range_ring', 'bearing_line', 'search_sector', 'text_label')),
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      width REAL,
      distance_m REAL,
      temporary_measure INTEGER,
      label TEXT,
      display_order INTEGER NOT NULL DEFAULT 0,
      geometry_json TEXT NOT NULL,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS helicopters (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      slot_key TEXT NOT NULL CHECK(slot_key IN ('slot_1', 'slot_2', 'slot_3', 'slot_4')),
      call_sign TEXT NOT NULL,
      hex_id TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      altitude REAL,
      speed REAL,
      heading REAL,
      last_update TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      UNIQUE (mission_id, slot_key)
    );
    CREATE TABLE IF NOT EXISTS gpx_track_imports (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      geometry_json TEXT NOT NULL,
      metadata_json TEXT,
      content_sha256 TEXT,
      source_bytes_base64 TEXT,
      timing_class TEXT NOT NULL DEFAULT 'undated' CHECK(timing_class IN ('fully_dated', 'partially_dated', 'undated')),
      outing_id TEXT,
      import_state TEXT NOT NULL DEFAULT 'complete' CHECK(import_state IN ('staging', 'complete')),
      revision_sequence INTEGER NOT NULL DEFAULT 1,
      retired_at TEXT,
      retired_by TEXT,
      imported_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (outing_id) REFERENCES outings(id),
      UNIQUE (mission_id, source_path)
    );
    CREATE TABLE IF NOT EXISTS gpx_import_aliases (
      mission_id TEXT NOT NULL,
      import_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, source_path),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (import_id) REFERENCES gpx_track_imports(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS gpx_import_revisions (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      import_id TEXT NOT NULL,
      revision_sequence INTEGER NOT NULL,
      source_revision_sequence INTEGER NOT NULL CHECK(source_revision_sequence >= 1),
      content_sha256 TEXT,
      source_bytes_base64 TEXT,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      display_name TEXT NOT NULL,
      geometry_json TEXT NOT NULL,
      metadata_json TEXT,
      timing_class TEXT NOT NULL CHECK(timing_class IN ('fully_dated', 'partially_dated', 'undated')),
      outing_id TEXT,
      import_state TEXT NOT NULL DEFAULT 'complete' CHECK(import_state IN ('staging', 'complete')),
      completeness TEXT NOT NULL CHECK(completeness IN ('complete', 'legacy_baseline')),
      recorded_at TEXT NOT NULL,
      audit_event_id TEXT,
      UNIQUE (import_id, revision_sequence),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (import_id) REFERENCES gpx_track_imports(id) ON DELETE CASCADE,
      FOREIGN KEY (outing_id) REFERENCES outings(id),
      FOREIGN KEY (audit_event_id) REFERENCES mission_events(id)
    );
    CREATE INDEX IF NOT EXISTS idx_gpx_revisions_replay
      ON gpx_import_revisions(mission_id, recorded_at, import_id, revision_sequence);
    CREATE TABLE IF NOT EXISTS legacy_gpx_backfill_quarantine (
      source_rowid INTEGER PRIMARY KEY,
      import_id_preview TEXT NOT NULL,
      reason TEXT NOT NULL,
      geometry_bytes INTEGER NOT NULL,
      source_bytes_base64_bytes INTEGER NOT NULL,
      metadata_bytes INTEGER NOT NULL,
      detected_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_gpx_backfill_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      scanned_through_rowid INTEGER NOT NULL CHECK(scanned_through_rowid >= 0),
      scan_target_rowid INTEGER NOT NULL CHECK(scan_target_rowid >= scanned_through_rowid),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_gpx_rowid_scan_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      low_scanned_through_rowid INTEGER NOT NULL CHECK(low_scanned_through_rowid <= 1),
      low_target_rowid INTEGER NOT NULL CHECK(low_target_rowid <= low_scanned_through_rowid),
      high_scanned_through_rowid INTEGER NOT NULL CHECK(high_scanned_through_rowid >= 9007199254740991),
      high_target_rowid INTEGER NOT NULL CHECK(high_target_rowid >= high_scanned_through_rowid),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gpx_evidence_points (
      import_id TEXT NOT NULL,
      revision_sequence INTEGER NOT NULL,
      segment_index INTEGER NOT NULL,
      point_index INTEGER NOT NULL,
      track_name TEXT,
      lat REAL NOT NULL CHECK(lat >= -90 AND lat <= 90),
      lon REAL NOT NULL CHECK(lon >= -180 AND lon <= 180),
      elevation REAL,
      source_time TEXT,
      PRIMARY KEY (import_id, revision_sequence, segment_index, point_index),
      FOREIGN KEY (import_id, revision_sequence)
        REFERENCES gpx_import_revisions(import_id, revision_sequence) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_gpx_points_replay
      ON gpx_evidence_points(import_id, revision_sequence, source_time, segment_index, point_index);
    CREATE TABLE IF NOT EXISTS gpx_evidence_rejections (
      id TEXT PRIMARY KEY,
      import_id TEXT NOT NULL,
      revision_sequence INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('point', 'segment')),
      segment_index INTEGER NOT NULL,
      point_index INTEGER,
      reason TEXT NOT NULL,
      source_value TEXT,
      FOREIGN KEY (import_id, revision_sequence)
        REFERENCES gpx_import_revisions(import_id, revision_sequence) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS gpx_import_batches (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'completed_with_failures', 'interrupted')),
      total_files INTEGER NOT NULL,
      completed_files INTEGER NOT NULL DEFAULT 0,
      failed_files INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS gpx_import_failures (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content_sha256 TEXT,
      source_bytes_base64 TEXT,
      reason TEXT NOT NULL,
      rejection_count INTEGER NOT NULL DEFAULT 0 CHECK(rejection_count >= 0),
      rejections_json TEXT NOT NULL DEFAULT '[]',
      recorded_at TEXT NOT NULL,
      FOREIGN KEY (batch_id) REFERENCES gpx_import_batches(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_gpx_import_failures_mission
      ON gpx_import_failures(mission_id, recorded_at, batch_id);
    -- An extra index changes the schema shape that archive creation checks
    -- (archive-scratch EXPECTED_INDEX_NAMES), here and in older builds.
    -- Removes the one a pre-release DON-322 build created [DON-322].
    DROP INDEX IF EXISTS idx_gpx_import_failures_source;
    CREATE TABLE IF NOT EXISTS gpx_import_source_receipts (
      batch_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'retained', 'settled', 'failed')),
      content_sha256 TEXT,
      source_bytes_base64 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, source_path),
      FOREIGN KEY (batch_id) REFERENCES gpx_import_batches(id) ON DELETE CASCADE,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_gpx_import_receipts_unsettled
      ON gpx_import_source_receipts(mission_id, status, updated_at, batch_id);
    CREATE TABLE IF NOT EXISTS search_areas (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'retired')),
      geometry_json TEXT NOT NULL,
      legacy_drawing_id TEXT,
      version_sequence INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      retired_at TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      UNIQUE (mission_id, legacy_drawing_id)
    );
    CREATE INDEX IF NOT EXISTS idx_search_areas_mission
      ON search_areas(mission_id, retired_at, name, id);
    CREATE TABLE IF NOT EXISTS search_assignments (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      search_area_id TEXT NOT NULL,
      outing_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      participant_ids_json TEXT NOT NULL,
      notes TEXT,
      version_sequence INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      retired_at TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (search_area_id) REFERENCES search_areas(id),
      FOREIGN KEY (outing_id) REFERENCES outings(id)
    );
    CREATE INDEX IF NOT EXISTS idx_search_assignments_mission
      ON search_assignments(mission_id, outing_id, search_area_id, created_at, id);
    CREATE TABLE IF NOT EXISTS search_passes (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      search_area_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      outcome TEXT NOT NULL CHECK(outcome IN ('full', 'partial', 'aborted')),
      notes TEXT,
      coordinator_name TEXT NOT NULL,
      advisory_coverage_json TEXT,
      version_sequence INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (search_area_id) REFERENCES search_areas(id),
      FOREIGN KEY (assignment_id) REFERENCES search_assignments(id)
    );
    CREATE INDEX IF NOT EXISTS idx_search_passes_mission
      ON search_passes(mission_id, started_at, search_area_id, id);
    CREATE TABLE IF NOT EXISTS search_pass_evidence_links (
      pass_id TEXT NOT NULL,
      version_sequence INTEGER NOT NULL,
      link_kind TEXT NOT NULL CHECK(link_kind IN ('participant', 'clue', 'track')),
      target_id TEXT NOT NULL,
      PRIMARY KEY (pass_id, version_sequence, link_kind, target_id),
      FOREIGN KEY (pass_id) REFERENCES search_passes(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS mission_events (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      details_json TEXT,
      recorded_at TEXT,
      recording_completeness TEXT CHECK(recording_completeness IN ('complete', 'legacy_baseline')),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS mission_archives (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      request_event_rowid INTEGER NOT NULL CHECK(request_event_rowid > 0),
      request_event_id TEXT NOT NULL,
      creation_operation_id TEXT,
      protected_finalization_epoch INTEGER CHECK(
        protected_finalization_epoch IS NULL OR protected_finalization_epoch > 0
      ),
      archive_kind TEXT NOT NULL CHECK(archive_kind IN (
        'finalized', 'direct', 'finalized_recovery'
      )),
      container_version INTEGER NOT NULL CHECK(container_version IN (1, 2)),
      relative_path TEXT NOT NULL UNIQUE,
      ciphertext_sha256 TEXT CHECK(
        ciphertext_sha256 IS NULL
        OR (length(ciphertext_sha256) = 64 AND ciphertext_sha256 = lower(ciphertext_sha256))
      ),
      size_bytes INTEGER CHECK(size_bytes IS NULL OR size_bytes >= 0),
      created_at TEXT NOT NULL,
      sealed_event_id TEXT,
      frame_count INTEGER CHECK(frame_count IS NULL OR frame_count >= 2),
      header_sha256 TEXT CHECK(
        header_sha256 IS NULL
        OR (length(header_sha256) = 64 AND header_sha256 = lower(header_sha256))
      ),
      manifest_sha256 TEXT CHECK(
        manifest_sha256 IS NULL
        OR (length(manifest_sha256) = 64 AND manifest_sha256 = lower(manifest_sha256))
      ),
      entry_count INTEGER CHECK(entry_count IS NULL OR entry_count >= 4),
      table_count INTEGER CHECK(table_count IS NULL OR table_count > 0),
      verified_at TEXT,
      verification_proof_json TEXT,
      previous_archive_id TEXT,
      status TEXT NOT NULL CHECK(status IN (
        'sealed', 'verified', 'superseded'
      )),
      availability TEXT NOT NULL DEFAULT 'unknown' CHECK(availability IN (
        'unknown', 'present', 'missing', 'not_regular', 'mismatched', 'unreadable'
      )),
      availability_reason TEXT,
      last_reconciled_at TEXT,
      last_observed_file_identity TEXT,
      slots_json TEXT NOT NULL,
      last_non_machine_unwrap_at TEXT,
      legacy_event_rowid INTEGER UNIQUE,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE RESTRICT,
      FOREIGN KEY (request_event_id) REFERENCES mission_events(id),
      FOREIGN KEY (sealed_event_id) REFERENCES mission_events(id),
      FOREIGN KEY (previous_archive_id) REFERENCES mission_archives(id),
      CHECK(container_version = 1 OR (
        ciphertext_sha256 IS NOT NULL AND size_bytes IS NOT NULL
        AND creation_operation_id IS NOT NULL
        AND frame_count IS NOT NULL AND header_sha256 IS NOT NULL
        AND manifest_sha256 IS NOT NULL AND entry_count IS NOT NULL
        AND table_count IS NOT NULL
      )),
      CHECK(status != 'verified' OR (verified_at IS NOT NULL AND verification_proof_json IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_mission_archives_custody
      ON mission_archives(mission_id, request_event_rowid DESC, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS mission_archive_supplements (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      archive_id TEXT NOT NULL UNIQUE,
      previous_archive_id TEXT NOT NULL,
      supplement_sequence INTEGER NOT NULL CHECK(supplement_sequence > 0),
      authority TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      audit_event_id TEXT NOT NULL UNIQUE,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE RESTRICT,
      FOREIGN KEY (archive_id) REFERENCES mission_archives(id) ON DELETE RESTRICT,
      FOREIGN KEY (previous_archive_id) REFERENCES mission_archives(id) ON DELETE RESTRICT,
      FOREIGN KEY (audit_event_id) REFERENCES mission_events(id),
      UNIQUE (mission_id, supplement_sequence),
      CHECK(archive_id != previous_archive_id)
    );
    CREATE TABLE IF NOT EXISTS mission_cleanup_journal (
      mission_id TEXT PRIMARY KEY,
      archive_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('eligible', 'in_progress', 'completed')),
      progress_json TEXT NOT NULL,
      started_at TEXT,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      last_error TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE RESTRICT,
      FOREIGN KEY (archive_id) REFERENCES mission_archives(id) ON DELETE RESTRICT,
      CHECK((state = 'completed') = (completed_at IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS mission_object_versions (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      object_type TEXT NOT NULL CHECK(object_type IN (
        'marker', 'drawing', 'outing', 'search_area', 'search_assignment', 'search_pass'
      )),
      object_id TEXT NOT NULL,
      version_sequence INTEGER NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN (
        'created', 'updated', 'retired', 'legacy_baseline'
      )),
      effective_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      completeness TEXT NOT NULL CHECK(completeness IN ('complete', 'legacy_baseline')),
      state_json TEXT NOT NULL,
      actor TEXT,
      correlation_id TEXT,
      audit_event_id TEXT,
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
      FOREIGN KEY (audit_event_id) REFERENCES mission_events(id),
      UNIQUE (mission_id, object_type, object_id, version_sequence)
    );
    CREATE INDEX IF NOT EXISTS idx_mission_object_versions_replay
      ON mission_object_versions(mission_id, recorded_at, effective_at, object_type, object_id, version_sequence);
    CREATE TABLE IF NOT EXISTS legacy_mission_object_backfill_state (
      object_type TEXT PRIMARY KEY CHECK(object_type IN (
        'marker', 'drawing', 'outing', 'search_area', 'search_assignment', 'search_pass'
      )),
      scanned_through_id TEXT,
      scan_target_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_event_provenance_backfill_state (
      table_name TEXT PRIMARY KEY CHECK(table_name IN (
        'mission_events', 'mission_group_membership_events'
      )),
      scanned_through_id TEXT,
      scan_target_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS legacy_event_provenance_quarantine (
      table_name TEXT NOT NULL CHECK(table_name IN (
        'mission_events', 'mission_group_membership_events'
      )),
      source_rowid INTEGER NOT NULL,
      event_id_preview TEXT NOT NULL,
      reason TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL CHECK(payload_bytes >= 0),
      detected_at TEXT NOT NULL,
      PRIMARY KEY (table_name, source_rowid)
    );
    CREATE TABLE IF NOT EXISTS legacy_event_provenance_quarantine_missions (
      mission_id TEXT NOT NULL,
      table_name TEXT NOT NULL CHECK(table_name IN (
        'mission_events', 'mission_group_membership_events'
      )),
      source_rowid INTEGER NOT NULL,
      PRIMARY KEY (mission_id, table_name, source_rowid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS layer_catalog_entries (
      mission_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      parent_node_id TEXT,
      node_kind TEXT NOT NULL CHECK(node_kind IN ('group', 'layer', 'feature_item')),
      alias TEXT,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      is_visible INTEGER NOT NULL DEFAULT 1,
      display_order INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, node_id),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
  `)
    // Search Operations pagination has its own derived fence so audit-only
    // events such as backup telemetry do not expire an unchanged page.
    ensureSearchOperationsGenerationSchema(db)
    // Additive operational migration: request targets are excluded from archive rows.
    // Existing targets stay unknown until a real request or acknowledged chunk supplies one.
    ensureColumnExists(db, 'tracking_history_checkpoints', 'requested_until', 'TEXT')
    ensureColumnExists(db, 'tracking_history_checkpoints', 'requested_from', 'TEXT')
    ensureColumnExists(db, 'markers', 'updated_by', 'TEXT')
    ensureColumnExists(db, 'markers', 'coordinator_ids', 'TEXT')
    ensureColumnExists(db, 'markers', 'attachment_path', 'TEXT')
    ensureColumnExists(db, 'markers', 'label_size', 'INTEGER')
    ensureColumnExists(db, 'markers', 'retired_at', 'TEXT')
    ensureColumnExists(db, 'markers', 'retired_by', 'TEXT')
    ensureColumnExists(db, 'markers', 'entered_irish_grid_ref', 'TEXT')
    ensureColumnExists(db, 'drawings', 'retired_at', 'TEXT')
    ensureColumnExists(db, 'drawings', 'retired_by', 'TEXT')
    ensureColumnExists(db, 'markers', 'received_day_id', 'TEXT')
    ensureColumnExists(db, 'drawings', 'search_day_ids_json', 'TEXT')
    ensureColumnExists(db, 'gpx_track_imports', 'content_sha256', 'TEXT')
    ensureColumnExists(db, 'gpx_track_imports', 'source_bytes_base64', 'TEXT')
    ensureColumnExists(db, 'gpx_track_imports', 'timing_class', "TEXT NOT NULL DEFAULT 'undated'")
    ensureColumnExists(db, 'gpx_track_imports', 'outing_id', 'TEXT')
    ensureColumnExists(db, 'gpx_track_imports', 'import_state', "TEXT NOT NULL DEFAULT 'complete'")
    ensureColumnExists(db, 'gpx_track_imports', 'revision_sequence', 'INTEGER NOT NULL DEFAULT 1')
    ensureColumnExists(db, 'gpx_track_imports', 'retired_at', 'TEXT')
    ensureColumnExists(db, 'gpx_track_imports', 'retired_by', 'TEXT')
    ensureColumnExists(db, 'gpx_import_revisions', 'outing_id', 'TEXT')
    ensureColumnExists(db, 'gpx_import_revisions', 'import_state', "TEXT NOT NULL DEFAULT 'complete'")
    ensureColumnExists(db, 'mission_participants', 'starting_member_device_ids_json', 'TEXT')
    ensureColumnExists(
      db,
      'gpx_import_revisions',
      'source_revision_sequence',
      'INTEGER NOT NULL DEFAULT 1 CHECK(source_revision_sequence >= 1)',
    )
    if (gpxSourceRevisionRequiresBackfill) {
      db.exec(`UPDATE gpx_import_revisions
        SET source_revision_sequence = revision_sequence;`)
    }
    if (existingSchemaVersion === 0) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_mission_events_replay
        ON mission_events(mission_id, timestamp, event_type, id);`)
    }
    ensureColumnExists(db, 'gpx_import_failures', 'rejection_count', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumnExists(db, 'gpx_import_failures', 'rejections_json', "TEXT NOT NULL DEFAULT '[]'")
    db.exec(`CREATE INDEX IF NOT EXISTS idx_gpx_import_content
      ON gpx_track_imports(mission_id, content_sha256, retired_at);`)
    ensureColumnExists(db, 'positions', 'source_position_id', 'TEXT')
    ensureColumnExists(db, 'positions', 'received_at', 'TEXT')
    ensureColumnExists(db, 'positions', 'content_hash', 'TEXT')
    ensureColumnExists(db, 'positions', 'source_kind', 'TEXT')
    ensureColumnExists(
      db,
      'positions',
      "timestamp_source",
      "TEXT CHECK(timestamp_source IS NULL OR timestamp_source = 'fix')",
    )
    ensureColumnExists(db, 'positions', 'timestamp_provenance_recorded_at', 'TEXT')
    ensureColumnExists(db, 'devices', 'group_id', 'TEXT')
    ensureColumnExists(db, 'devices', 'unique_id', 'TEXT')
    // Candidate-v9 stores may contain the rejected global positions index.
    // Dropping it is metadata-only and restores the bounded startup contract.
    db.exec('DROP INDEX IF EXISTS idx_positions_mission_timestamp;')
    ensureColumnExists(db, 'mission_group_membership_events', 'sequence', 'INTEGER')
    ensureColumnExists(db, 'mission_group_membership_events', 'recorded_at', 'TEXT')
    ensureColumnExists(db, 'mission_group_membership_events', 'recording_completeness', 'TEXT')
    ensureColumnExists(db, 'mission_events', 'recorded_at', 'TEXT')
    ensureColumnExists(db, 'mission_events', 'recording_completeness', 'TEXT')
    initializeLegacyEventProvenanceBackfill(
      db,
      migrationTime,
      eventProvenanceRequiresBackfill,
    )
    ensureColumnExists(db, 'ingest_anomalies', 'first_seen_at', 'TEXT')
    ensureColumnExists(db, 'ingest_anomalies', 'last_seen_at', 'TEXT')
    ensureColumnExists(db, 'ingest_anomalies', 'occurrence_count', 'INTEGER NOT NULL DEFAULT 1')
    db.exec(`
      UPDATE ingest_anomalies
      SET first_seen_at = COALESCE(first_seen_at, received_at, created_at),
          last_seen_at = COALESCE(last_seen_at, received_at, created_at)
      WHERE first_seen_at IS NULL OR last_seen_at IS NULL;
    `)
    ensureMissionScopedAnomalyDeliveries(db)
    if (anomalySummaryRequiresBackfill) {
      backfillIngestAnomalyHealth(db)
    }
    if (participantsRequireGrandfathering) {
      backfillGrandfatheredParticipants(db)
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_mission_source_position_id
      ON positions(mission_id, source_position_id)
      WHERE source_position_id IS NOT NULL;
    `)

    backfillLegacySearchAreas(db, migrationTime)
    recoverInterruptedDirectArchiveFences(db, migrationTime)
    initializeLegacyMissionObjectVersionBackfill(
      db,
      migrationTime,
      existingSchemaVersion < MISSION_EVIDENCE_VERSION_SCHEMA,
    )
    recoverStagingGpxImports(db, migrationTime)
    scheduleGrandfatheredParticipantBackfill(db, migrationTime)
    if (positionsRequireProvenanceBackfill && existingSchemaVersion !== 0
      && tableExists(db, 'mission_replay_position_day_counts')) {
      db.exec(`
        DROP TRIGGER IF EXISTS positions_replay_day_count_insert;
        DROP TRIGGER IF EXISTS positions_replay_day_count_update;
        DROP TRIGGER IF EXISTS positions_replay_day_count_delete;
        DROP TABLE mission_replay_position_day_counts;
      `)
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS mission_replay_position_day_counts (
        mission_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        known_day TEXT NOT NULL,
        position_count INTEGER NOT NULL CHECK(position_count >= 0),
        PRIMARY KEY (mission_id, device_id, known_day),
        FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
      );
    `)
    if (existingSchemaVersion === 0) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_positions_replay_known_fix
          ON positions(mission_id, received_at, timestamp_provenance_recorded_at, timestamp, id)
          WHERE timestamp_source = 'fix';
        CREATE INDEX IF NOT EXISTS idx_positions_replay_unknown_time
          ON positions(mission_id)
          WHERE timestamp_source IS NULL;
        CREATE INDEX IF NOT EXISTS idx_positions_replay_known_at
          ON positions(
            mission_id,
            MAX(timestamp, received_at, COALESCE(timestamp_provenance_recorded_at, received_at))
          )
          WHERE timestamp_source = 'fix' AND received_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_positions_replay_device_known_at
          ON positions(
            mission_id,
            device_id,
            MAX(timestamp, received_at, COALESCE(timestamp_provenance_recorded_at, received_at))
          )
          WHERE timestamp_source = 'fix' AND received_at IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS positions_replay_day_count_insert
        AFTER INSERT ON positions
        WHEN NEW.timestamp_source = 'fix' AND NEW.received_at IS NOT NULL
        BEGIN
          INSERT INTO mission_replay_position_day_counts (
            mission_id, device_id, known_day, position_count
          ) VALUES (
            NEW.mission_id,
            NEW.device_id,
            substr(MAX(NEW.timestamp, NEW.received_at,
              COALESCE(NEW.timestamp_provenance_recorded_at, NEW.received_at)), 1, 10),
            1
          ) ON CONFLICT(mission_id, device_id, known_day)
          DO UPDATE SET position_count = position_count + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS positions_replay_day_count_update
        AFTER UPDATE OF mission_id, device_id, timestamp, received_at,
          timestamp_source, timestamp_provenance_recorded_at ON positions
        BEGIN
          UPDATE mission_replay_position_day_counts
          SET position_count = position_count - 1
          WHERE OLD.timestamp_source = 'fix' AND OLD.received_at IS NOT NULL
            AND mission_id = OLD.mission_id AND device_id = OLD.device_id
            AND known_day = substr(MAX(OLD.timestamp, OLD.received_at,
              COALESCE(OLD.timestamp_provenance_recorded_at, OLD.received_at)), 1, 10);
          INSERT INTO mission_replay_position_day_counts (
            mission_id, device_id, known_day, position_count
          ) SELECT
            NEW.mission_id,
            NEW.device_id,
            substr(MAX(NEW.timestamp, NEW.received_at,
              COALESCE(NEW.timestamp_provenance_recorded_at, NEW.received_at)), 1, 10),
            1
          WHERE NEW.timestamp_source = 'fix' AND NEW.received_at IS NOT NULL
          ON CONFLICT(mission_id, device_id, known_day)
          DO UPDATE SET position_count = position_count + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS positions_replay_day_count_delete
        AFTER DELETE ON positions
        WHEN OLD.timestamp_source = 'fix' AND OLD.received_at IS NOT NULL
        BEGIN
          UPDATE mission_replay_position_day_counts
          SET position_count = position_count - 1
          WHERE mission_id = OLD.mission_id AND device_id = OLD.device_id
            AND known_day = substr(MAX(OLD.timestamp, OLD.received_at,
              COALESCE(OLD.timestamp_provenance_recorded_at, OLD.received_at)), 1, 10);
        END;
      `)
    }
    db.prepare(`UPDATE gpx_import_batches
      SET status = CASE WHEN failed_files > 0 THEN 'completed_with_failures' ELSE 'completed' END,
        updated_at = ?, finished_at = ?
      WHERE status = 'running'
        AND completed_files + failed_files = total_files
        AND NOT EXISTS (
          SELECT 1 FROM gpx_import_source_receipts AS receipts
          WHERE receipts.batch_id = gpx_import_batches.id
            AND receipts.status IN ('pending', 'retained')
        )`).run(migrationTime, migrationTime)
    db.prepare(`UPDATE gpx_import_batches
      SET status = 'interrupted', updated_at = ?, finished_at = ?
      WHERE status = 'running'`).run(migrationTime, migrationTime)

    db.prepare(`INSERT OR IGNORE INTO legacy_gpx_backfill_state (
      singleton, scanned_through_rowid, scan_target_rowid, updated_at
    ) VALUES (1, 0, COALESCE((SELECT rowid FROM gpx_track_imports
      WHERE rowid BETWEEN 1 AND 9007199254740991
      ORDER BY rowid DESC LIMIT 1), 0), '1970-01-01T00:00:00.000Z')`).run()
    db.prepare(`UPDATE legacy_gpx_backfill_state
      SET scan_target_rowid = COALESCE((SELECT rowid FROM gpx_track_imports
          WHERE rowid BETWEEN 1 AND 9007199254740991
          ORDER BY rowid DESC LIMIT 1), 0),
        scanned_through_rowid = MIN(scanned_through_rowid,
          COALESCE((SELECT rowid FROM gpx_track_imports
            WHERE rowid BETWEEN 1 AND 9007199254740991
            ORDER BY rowid DESC LIMIT 1), 0)),
        updated_at = ?
      WHERE singleton = 1 AND (
        scan_target_rowid != COALESCE((SELECT rowid FROM gpx_track_imports
          WHERE rowid BETWEEN 1 AND 9007199254740991
          ORDER BY rowid DESC LIMIT 1), 0)
        OR scanned_through_rowid > COALESCE((SELECT rowid FROM gpx_track_imports
          WHERE rowid BETWEEN 1 AND 9007199254740991
          ORDER BY rowid DESC LIMIT 1), 0)
      )`).run(migrationTime)
    db.prepare(`INSERT OR IGNORE INTO legacy_gpx_rowid_scan_state (
      singleton, low_scanned_through_rowid, low_target_rowid,
      high_scanned_through_rowid, high_target_rowid, updated_at
    ) VALUES (1, 1,
      COALESCE((SELECT rowid FROM gpx_track_imports WHERE rowid < 1
        ORDER BY rowid ASC LIMIT 1), 1),
      9007199254740991,
      COALESCE((SELECT rowid FROM gpx_track_imports WHERE rowid > 9007199254740991
        ORDER BY rowid DESC LIMIT 1), 9007199254740991),
      '1970-01-01T00:00:00.000Z')`).run()
    db.prepare(`UPDATE legacy_gpx_rowid_scan_state SET
      low_target_rowid = MIN(low_target_rowid, COALESCE((SELECT rowid
        FROM gpx_track_imports WHERE rowid < 1 ORDER BY rowid ASC LIMIT 1), 1)),
      high_target_rowid = MAX(high_target_rowid, COALESCE((SELECT rowid
        FROM gpx_track_imports WHERE rowid > 9007199254740991
        ORDER BY rowid DESC LIMIT 1), 9007199254740991)),
      updated_at = ? WHERE singleton = 1 AND (
        low_target_rowid > COALESCE((SELECT rowid FROM gpx_track_imports
          WHERE rowid < 1 ORDER BY rowid ASC LIMIT 1), 1)
        OR high_target_rowid < COALESCE((SELECT rowid FROM gpx_track_imports
          WHERE rowid > 9007199254740991 ORDER BY rowid DESC LIMIT 1),
          9007199254740991)
      )`).run(migrationTime)

    installLiveOnlyIndexes(db, existingSchemaVersion === 0)
    repairZeroPairCoverage(db, migrationTime)
    repairCoverageAfterUnfencedReplayGenerations(db, migrationTime)

    // Install after synchronous schema migration. Later bounded/background
    // evidence writes are runtime membership changes and must advance it.
    installArchiveCleanupMembershipTriggers(db, CURRENT_SCHEMA_VERSION)
    installSearchOperationsGenerationTriggers(db)
    db.prepare("INSERT INTO metadata (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(CURRENT_SCHEMA_VERSION))
  })
  applyMigrations()
  const legacyGpxBackfill = backfillLegacyGpxRevisions(db, migrationTime, 3, false)
  return {
    legacyGpxBackfillRemaining: legacyGpxBackfill.remaining,
    legacyMissionObjectBackfillRemaining: readLegacyMissionObjectBackfillPending(db),
    legacyEventProvenanceBackfillRemaining: readLegacyEventProvenanceBackfillPending(db),
    gpxReceiptRecoveryRemaining: readUnsettledGpxImportReceiptPending(db),
    legacyArchiveRegistryBackfillRemaining: readLegacyArchiveRegistryBackfillPending(db),
  }
}

/**
 * Repairs coverage for missions whose replay generation moved without this
 * build observing it (DON-282). Every build able to open a v13 store advances
 * the replay generation in the same transaction as a fixTime-provenance
 * promotion, and this build records the generation it has accounted for as a
 * per-mission fence. A missing or different fence therefore means a promotion
 * may have skipped coverage (for example after running beta.13.4 again), so
 * only that mission is rescanned. Runs inside the migration transaction.
 */
function repairCoverageAfterUnfencedReplayGenerations(db, migrationTime) {
  const unfenced = db.prepare(`SELECT generation.mission_id, generation.generation
    FROM mission_replay_generations AS generation
    LEFT JOIN metadata AS fence
      ON fence.key = ? || generation.mission_id
    WHERE fence.value IS NULL OR fence.value <> CAST(generation.generation AS TEXT)
    ORDER BY generation.mission_id`)
    .all(COVERAGE_PROMOTION_FENCE_KEY_PREFIX)
  for (const row of unfenced) {
    invalidateCoverageForMissedProvenancePromotions(db, row.mission_id, migrationTime)
    writeCoveragePromotionFence(db, row.mission_id)
  }
}

/** Old writers can still add zeros. Expire derived geometry once per changed
 * inventory, leaving original evidence and sealed archive membership intact. */
function repairZeroPairCoverage(db, updatedAt, selectedMissionId = null) {
  const inventory = db.prepare(`SELECT mission_id, COUNT(*) AS n FROM positions
    WHERE lat = 0 AND lon = 0 AND mission_id IN (SELECT id FROM missions WHERE status <> 'finalized')
    ${selectedMissionId ? 'AND mission_id = ?' : ''}
    GROUP BY mission_id`).all(...(selectedMissionId ? [selectedMissionId] : []))
  for (const { mission_id: missionId, n } of inventory) {
    const key = 'coverage_zero_pairs:' + missionId
    if (db.prepare('SELECT value FROM metadata WHERE key = ?').get(key)?.value === String(n)) continue
    const devices = db.prepare(`SELECT DISTINCT device_id FROM positions
      WHERE mission_id = ? AND lat = 0 AND lon = 0`).all(missionId).map(row => row.device_id)
    if (invalidateTrailGeometry(db, missionId, updatedAt, '', devices)) {
      bumpCoverageChangeSequence(db, missionId, updatedAt)
    }
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(key, String(n))
  }
}

/** Records that coverage has observed every promotion up to the current replay generation. */
function writeCoveragePromotionFence(db, missionId) {
  db.prepare(`INSERT INTO metadata (key, value)
    SELECT ? || mission_id, CAST(generation AS TEXT)
    FROM mission_replay_generations WHERE mission_id = ?
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(COVERAGE_PROMOTION_FENCE_KEY_PREFIX, missionId)
}

/** Returns true when an archive-review restore worker has been cancelled. */
function archiveReviewMigrationCancelled(cancellationFlag) {
  return cancellationFlag instanceof Int32Array
    && cancellationFlag.length === 1
    && Atomics.load(cancellationFlag, 0) !== 0
}

/** Stops a scratch-only archive migration without weakening its cleanup boundary. */
function assertArchiveReviewMigrationActive(cancellationFlag) {
  if (!archiveReviewMigrationCancelled(cancellationFlag)) return
  const error = new Error('Archive review migration was cancelled.')
  error.name = 'AbortError'
  error.code = 'ARCHIVE_CANCELLED'
  throw error
}

/**
 * Migrates only a restored archive scratch database to the current read schema.
 * Unlike createElectronMissionStore this starts no timers, custody recovery, or
 * live-store workers. All captured evidence backfills are exhausted synchronously
 * in the caller's restore worker before the read-only session can become visible.
 */
function migrateMissionStoreForArchiveReview(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || typeof input.databasePath !== 'string'
    || !path.isAbsolute(input.databasePath)
    || path.resolve(input.databasePath) !== input.databasePath
    || typeof input.archiveDirectory !== 'string'
    || !path.isAbsolute(input.archiveDirectory)
    || path.resolve(input.archiveDirectory) !== input.archiveDirectory
    || (input.cancellationFlag !== undefined
      && (!(input.cancellationFlag instanceof Int32Array)
        || input.cancellationFlag.length !== 1))
    || (input.onProgress !== undefined && typeof input.onProgress !== 'function')) {
    throw new Error('Archive review scratch migration request is invalid.')
  }
  assertArchiveReviewMigrationActive(input.cancellationFlag)
  const db = new Database(input.databasePath, { fileMustExist: true })
  let completedPages = 0
  const migrationTime = now()
  const reportProgress = (detail) => {
    completedPages += 1
    input.onProgress?.(Object.freeze({ completedPages, detail }))
  }
  try {
    db.pragma('trusted_schema = OFF')
    const storedVersion = readStoredSchemaVersion(db)
    if (!Number.isSafeInteger(storedVersion)
      || storedVersion < 1
      || storedVersion > CURRENT_SCHEMA_VERSION) {
      throw new Error('Archive review scratch database schema is unsupported.')
    }
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = FULL')
    db.pragma('foreign_keys = ON')
    const migrationState = migrate(db, input.archiveDirectory)
    reportProgress('database-schema-migrated')

    while (migrationState.legacyEventProvenanceBackfillRemaining > 0) {
      assertArchiveReviewMigrationActive(input.cancellationFlag)
      migrationState.legacyEventProvenanceBackfillRemaining =
        backfillLegacyEventProvenance(db, migrationTime).remaining
      reportProgress('database-events-prepared')
    }
    while (migrationState.legacyMissionObjectBackfillRemaining > 0) {
      assertArchiveReviewMigrationActive(input.cancellationFlag)
      migrationState.legacyMissionObjectBackfillRemaining =
        backfillLegacyMissionObjectVersions(db, migrationTime).remaining
      reportProgress('database-objects-prepared')
    }
    while (migrationState.legacyGpxBackfillRemaining > 0) {
      assertArchiveReviewMigrationActive(input.cancellationFlag)
      migrationState.legacyGpxBackfillRemaining =
        backfillLegacyGpxRevisions(db, migrationTime).remaining
      reportProgress('database-gpx-prepared')
    }
    assertArchiveReviewMigrationActive(input.cancellationFlag)
    const integrityRows = db.pragma('integrity_check')
    if (!Array.isArray(integrityRows)
      || integrityRows.length !== 1
      || integrityRows[0]?.integrity_check !== 'ok'
      || readStoredSchemaVersion(db) !== CURRENT_SCHEMA_VERSION) {
      throw new Error('Archive review scratch database migration did not verify.')
    }
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.pragma('journal_mode = DELETE')
    reportProgress('database-migration-verified')
    return Object.freeze({
      schemaVersion: ARCHIVE_FORMAT_SCHEMA_VERSION,
      completedPages,
    })
  } finally {
    db.close()
  }
}

/** Returns whether one named schema table already exists. */
function tableExists(db, tableName) {
  return db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(tableName) !== undefined
}

/** Returns whether one named table column is already present. */
function columnExists(db, tableName, columnName) {
  return db.prepare(`PRAGMA table_info(${tableName})`).all()
    .some((column) => column.name === columnName)
}

/**
 * The worker retains a receipt before staging. Only its exact copy can take
 * custody of the staged bytes. Older workers recorded no batch ID, but only
 * one worker ran at a time and queued receipts were still pending. Require
 * one exact running match there. Never infer ownership from past failures.
 */
function findMatchingGpxStageReceipt(db, revision) {
  const legacy = revision.batch_type === null
  if (!legacy && revision.batch_type !== 'text') return null
  const matches = db.prepare(`SELECT receipt.batch_id, receipt.source_path, receipt.status
    FROM gpx_import_revisions AS stage
    JOIN gpx_import_source_receipts AS receipt
      ON receipt.mission_id = stage.mission_id AND receipt.source_path = stage.source_path
      AND receipt.content_sha256 = stage.content_sha256
      AND receipt.source_bytes_base64 = stage.source_bytes_base64
    JOIN gpx_import_batches AS batch
      ON batch.id = receipt.batch_id AND batch.mission_id = stage.mission_id
    WHERE stage.rowid = ?
      ${legacy
        ? "AND receipt.status = 'retained' AND batch.status = 'running'"
        : `AND receipt.batch_id = json_extract(stage.metadata_json, '$.stagingBatchId')
          AND receipt.status IN ('retained', 'failed')`}
    LIMIT 2`).all(revision.stage_rowid)
  return matches.length === 1 ? matches[0] : null
}

/**
 * Receipts are private. Before discarding a stage or closing a receipt, ensure
 * the operator's failure record holds the same evidence. Keep conflicting
 * records intact and count this path only once in the original batch.
 */
function retainRecoveredGpxFailure(db, receipt, reason, timestamp) {
  db.prepare(`INSERT INTO gpx_import_failures (
      id, batch_id, mission_id, source_path, file_name, content_sha256,
      source_bytes_base64, reason, recorded_at
    ) SELECT ?, source.batch_id, source.mission_id, source.source_path, source.file_name,
        source.content_sha256, source.source_bytes_base64, ?, ?
      FROM gpx_import_source_receipts AS source
      WHERE source.batch_id = ? AND source.source_path = ?
        AND NOT EXISTS (
          SELECT 1 FROM gpx_import_failures AS failure
          WHERE failure.mission_id = source.mission_id AND failure.batch_id = source.batch_id
            AND failure.source_path = source.source_path
            AND (source.status = 'pending' OR (
              failure.content_sha256 IS source.content_sha256
              AND failure.source_bytes_base64 IS source.source_bytes_base64
            ))
        )`).run(randomUUID(), reason, timestamp, receipt.batch_id, receipt.source_path)
}

const GPX_STAGING_ROWS = `SELECT rowid AS stage_rowid, mission_id, import_id,
      CASE WHEN metadata_json IS NULL THEN NULL
        WHEN NOT json_valid(metadata_json) THEN 'invalid'
        WHEN json_type(metadata_json, '$.stagingRevisionId') IS NULL THEN NULL
        WHEN json_extract(metadata_json, '$.stagingRevisionId') = id
          THEN COALESCE(json_type(metadata_json, '$.stagingBatchId'), 'invalid')
        ELSE 'invalid' END AS batch_type
    FROM gpx_import_revisions WHERE import_state = 'staging'`

/** Remove only the accounted-for partial revision, keeping any published predecessor. */
function removeGpxStage(db, revision) {
  db.prepare(`DELETE FROM gpx_import_revisions
    WHERE rowid = ? AND import_state = 'staging'`).run(revision.stage_rowid)
  db.prepare(`DELETE FROM gpx_track_imports WHERE id = ? AND import_state = 'staging'
    AND NOT EXISTS (SELECT 1 FROM gpx_import_revisions WHERE import_id = ?)`)
    .run(revision.import_id, revision.import_id)
}

/** Preserve unmatched stages inside SQLite without loading whole GPX files into memory. */
function recoverStagingGpxImports(db, migrationTime, missionId = null) {
  const readStages = db.prepare(`${GPX_STAGING_ROWS}
      ${missionId === null ? '' : 'AND mission_id = ?'}
    ORDER BY rowid LIMIT ?`).safeIntegers(true)
  for (;;) {
    const staged = readStages.all(...(missionId === null ? [] : [missionId]), MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN)
    for (const revision of staged) {
      const receipt = findMatchingGpxStageReceipt(db, revision)
      // Retained receipts still have their bounded recovery turn ahead. A
      // failed receipt will never get another turn, so check its copy now.
      if (receipt?.status === 'failed') {
        retainRecoveredGpxFailure(db, receipt,
          'GPX import was interrupted before its staged evidence could be published.', migrationTime)
      } else if (receipt === null) {
        const batchId = randomUUID()
        db.prepare(`INSERT INTO gpx_import_batches (
          id, mission_id, status, total_files, completed_files, failed_files,
          started_at, updated_at, finished_at
        ) VALUES (?, ?, 'interrupted', 1, 0, 1, ?, ?, ?)`)
          .run(batchId, revision.mission_id, migrationTime, migrationTime, migrationTime)
        db.prepare(`INSERT INTO gpx_import_failures (
          id, batch_id, mission_id, source_path, file_name, content_sha256,
          source_bytes_base64, reason, recorded_at
        ) SELECT ?, ?, mission_id, source_path, file_name, content_sha256,
          source_bytes_base64, ?, ? FROM gpx_import_revisions WHERE rowid = ?`)
          .run(randomUUID(), batchId,
            'GPX import was interrupted before its staged evidence could be published.',
            migrationTime, revision.stage_rowid)
      }
      removeGpxStage(db, revision)
    }
    if (staged.length < MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN) return
  }
}

/** Converts one bounded receipt page into explicit failure or exact-settlement evidence. */
function recoverUnsettledGpxImportReceipts(
  db,
  migrationTime,
  maximumRows = MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN,
  faultInjection = {},
  batchId = null,
) {
  const rowLimit = Math.max(1, Math.min(MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN, maximumRows))
  const transaction = db.transaction(() => {
    const candidates = db.prepare(`SELECT batch_id, mission_id, source_path, file_name,
      status, content_sha256, created_at, updated_at,
      COALESCE(length(CAST(source_bytes_base64 AS BLOB)), 0) AS retained_base64_bytes
    FROM gpx_import_source_receipts
    WHERE status IN ('pending', 'retained')
      ${batchId === null ? '' : 'AND batch_id = ?'}
    ORDER BY mission_id, batch_id, source_path
    LIMIT ?`).all(...(batchId === null ? [] : [batchId]), rowLimit)
    const receipts = []
    let remainingBytes = MAX_GPX_RECEIPT_RECOVERY_BYTES_PER_TURN
    for (const candidate of candidates) {
      const candidateBytes = Number(candidate.retained_base64_bytes)
      if (receipts.length > 0 && candidateBytes > remainingBytes) break
      receipts.push(candidate)
      remainingBytes = Math.max(0, remainingBytes - Math.min(candidateBytes, remainingBytes))
      if (remainingBytes === 0) break
    }
    const batchIds = new Set()
    const interruptedBatchIds = new Set()
    for (const receipt of receipts) {
      batchIds.add(receipt.batch_id)
      const publicationCandidate = receipt.status === 'retained'
        ? db.prepare(`SELECT revisions.content_sha256, revisions.source_bytes_base64
          FROM gpx_import_revisions AS revisions
          JOIN gpx_track_imports AS imports
            ON imports.id = revisions.import_id
            AND imports.revision_sequence = revisions.revision_sequence
          LEFT JOIN gpx_import_aliases AS aliases
            ON aliases.mission_id = revisions.mission_id
            AND aliases.import_id = revisions.import_id
            AND aliases.source_path = ?
          WHERE revisions.mission_id = ? AND revisions.content_sha256 = ?
            AND revisions.import_state = 'complete'
            AND revisions.completeness = 'complete'
            AND revisions.source_bytes_base64 IS NOT NULL
            AND imports.import_state = 'complete' AND imports.retired_at IS NULL
            -- A revision keeps the path it was first read from, even after that
            -- file moved to a track of its own; the current alias decides.
            AND (aliases.source_path IS NOT NULL OR (revisions.source_path = ?
              AND NOT EXISTS (SELECT 1 FROM gpx_import_aliases AS moved
                WHERE moved.mission_id = revisions.mission_id AND moved.source_path = ?)))
          LIMIT 1`)
          .get(
            receipt.source_path,
            receipt.mission_id,
            receipt.content_sha256,
            receipt.source_path,
            receipt.source_path,
          )
        : undefined
      if (isExactGpxPublicationCandidate(publicationCandidate, receipt.content_sha256)) {
        settleGpxImportSourceReceiptWithinTransaction(db, {
          batchId: receipt.batch_id,
          missionId: receipt.mission_id,
          sourcePath: receipt.source_path,
        }, migrationTime)
        if (faultInjection.afterReceiptSettlement === true) {
          throw new Error('Injected failure after GPX receipt settlement.')
        }
        continue
      }
      interruptedBatchIds.add(receipt.batch_id)
      const reason = receipt.status === 'retained'
        ? 'GPX import was interrupted after source bytes were retained but before evidence was published.'
        : 'GPX import was interrupted before source bytes were retained.'
      retainRecoveredGpxFailure(db, receipt, reason, migrationTime)
      db.prepare(`UPDATE gpx_import_source_receipts
        SET status = 'failed', updated_at = ? WHERE batch_id = ? AND source_path = ?`)
        .run(migrationTime, receipt.batch_id, receipt.source_path)
    }
    for (const touchedBatchId of batchIds) {
      updateRecoveredGpxBatchCounts(db, touchedBatchId, interruptedBatchIds.has(touchedBatchId), migrationTime)
    }
    return { remaining: readUnsettledGpxImportReceiptPending(db) }
  })
  return transaction.immediate()
}

/** Recomputes a recovered batch's counts and closes it as interrupted or completed. */
function updateRecoveredGpxBatchCounts(db, batchId, interrupted, migrationTime) {
  const counts = db.prepare(`SELECT
    (SELECT COUNT(*) FROM gpx_import_source_receipts
      WHERE batch_id = ? AND status = 'settled') AS completed_files,
    (SELECT COUNT(*) FROM (
      SELECT source_path FROM gpx_import_failures WHERE batch_id = ?
      UNION
      -- A watched rescan settles a repeated failure without a new row [DON-322].
      SELECT source_path FROM gpx_import_source_receipts
        WHERE batch_id = ? AND status = 'failed')) AS failed_files,
    (SELECT total_files FROM gpx_import_batches WHERE id = ?) AS total_files`)
    .get(batchId, batchId, batchId, batchId)
  const completed = Number(counts?.completed_files ?? 0)
  const failed = Number(counts?.failed_files ?? 0)
  const total = Number(counts?.total_files ?? 0)
  const fullyAccounted = completed + failed === total
  const status = interrupted || !fullyAccounted || failed > 0
    ? 'interrupted'
    : 'completed'
  db.prepare(`UPDATE gpx_import_batches
    SET status = ?, completed_files = ?, failed_files = ?,
        updated_at = ?, finished_at = ?
    WHERE id = ?`).run(status, completed, failed, migrationTime, migrationTime, batchId)
  return { completed, failed, total }
}

/**
 * Settles one batch whose worker stopped before finishing it, in session: its
 * unsettled receipts become failures (keeping any retained bytes) or exact
 * settlements, any staged revision of the mission is removed after its bytes
 * are kept as a failure, and the batch is closed with truthful counts. Uses
 * the same rules as startup recovery [DON-350] [M-36].
 */
function reconcileStoppedGpxImportBatch(db, batchId, missionId, timestamp, beforeStagingCleanup = () => undefined) {
  for (let turn = 0; turn < 1_000; turn += 1) {
    const unsettled = db.prepare(`SELECT 1 FROM gpx_import_source_receipts
      WHERE batch_id = ? AND status IN ('pending', 'retained') LIMIT 1`).get(batchId)
    if (unsettled === undefined) break
    recoverUnsettledGpxImportReceipts(db, timestamp, MAX_GPX_RECEIPT_RECOVERY_ROWS_PER_TURN, {}, batchId)
  }
  beforeStagingCleanup()
  const close = db.transaction(() => {
    recoverStagingGpxImports(db, timestamp, missionId)
    // Its worker stopped, so the batch is interrupted even if every file was accounted for.
    const settled = updateRecoveredGpxBatchCounts(db, batchId, true, timestamp)
    // Receipts, staged revisions and the batch changed state here, so the audit trail says so.
    insertEvent(db, missionId, 'gpx_import_batch_interrupted', timestamp, {
      batch_id: batchId,
      completed_files: settled.completed,
      failed_files: settled.failed,
      total_files: settled.total,
      settled_in_session: true,
    })
    return settled
  })
  const counts = close.immediate()
  const leftover = db.prepare(`SELECT
      (SELECT COUNT(*) FROM gpx_import_source_receipts WHERE batch_id = ? AND status IN ('pending', 'retained'))
      + (SELECT COUNT(*) FROM gpx_import_revisions WHERE mission_id = ? AND import_state = 'staging') AS count`)
    .get(batchId, missionId)
  if (Number(leftover?.count ?? 0) > 0) {
    throw new Error('GPX import settlement left unfinished receipts or staged revisions.')
  }
  return counts
}

/** Turns a stopped worker's error into one that says how much of the batch was imported. */
function describeStoppedGpxImport(error, settlement) {
  if (settlement === null) return error
  const cause = error instanceof Error ? error.message : String(error)
  const issues = settlement.total - settlement.completed
  const described = new Error(
    `${cause.replace(/\.?$/u, '.')} ${settlement.completed} of ${settlement.total} GPX file${settlement.total === 1 ? ' was' : 's were'} imported before it stopped; ${issues} ${issues === 1 ? 'is' : 'are'} listed as import issues for review.`,
  )
  if (error instanceof Error) described.name = error.name
  return described
}

/** Returns one when startup still owns interrupted GPX receipts. */
function readUnsettledGpxImportReceiptPending(db) {
  return db.prepare(`SELECT 1 FROM gpx_import_source_receipts
    WHERE status IN ('pending', 'retained') LIMIT 1`).get() === undefined ? 0 : 1
}

/** Verifies that restart reconciliation points to exact retained bytes, not metadata alone. */
function isExactGpxPublicationCandidate(candidate, expectedHash) {
  if (
    candidate === undefined ||
    typeof candidate.content_sha256 !== 'string' ||
    typeof candidate.source_bytes_base64 !== 'string'
  ) {
    return false
  }
  try {
    return normalizeGpxContentHash(
      candidate.content_sha256,
      candidate.source_bytes_base64,
    ) === expectedHash
  } catch {
    return false
  }
}

/** Backfills candidate-v8 anomaly summaries once; field v7 stores have no rows. */
function backfillIngestAnomalyHealth(db) {
  db.exec(`
    INSERT INTO ingest_anomaly_devices (
      mission_id, device_id, conflict_count, rejected_count
    )
    SELECT mission_id, device_id,
      SUM(CASE WHEN kind = 'conflict' THEN 1 ELSE 0 END),
      SUM(CASE WHEN kind = 'rejected' THEN 1 ELSE 0 END)
    FROM ingest_anomalies
    WHERE device_id IS NOT NULL
    GROUP BY mission_id, device_id;

    INSERT INTO ingest_anomaly_mission_health (
      mission_id, conflict_count, rejected_count, affected_device_count
    )
    SELECT anomaly.mission_id,
      SUM(CASE WHEN anomaly.kind = 'conflict' THEN 1 ELSE 0 END),
      SUM(CASE WHEN anomaly.kind = 'rejected' THEN 1 ELSE 0 END),
      COUNT(DISTINCT anomaly.device_id)
    FROM ingest_anomalies AS anomaly
    GROUP BY anomaly.mission_id;
  `)
}

/**
 * Grandfathers every pre-v9 mission device, including finalized missions,
 * without rewriting any source evidence or inventing outing boundaries.
 */
function backfillGrandfatheredParticipants(db) {
  const migratedAt = new Date().toISOString()
  const rows = db.prepare(`SELECT device.mission_id, device.device_id, mission.start_time
    FROM devices AS device
    INNER JOIN missions AS mission ON mission.id = device.mission_id
    ORDER BY device.mission_id ASC, device.device_id ASC`).all()
  const insert = db.prepare(`INSERT INTO mission_participants (
      id, mission_id, kind, traccar_device_id, mission_team_id, provenance,
      effective_from, added_at, added_by, removed_at, removed_by
    ) VALUES (?, ?, 'device', ?, NULL, 'grandfathered', ?, ?, NULL, NULL, NULL)`)
  for (const row of rows) {
    insert.run(randomUUID(), row.mission_id, row.device_id, row.start_time, migratedAt)
  }
}

/**
 * Gives every grandfathered device on a still-open mission an unfetched history
 * window [effective_from, added_at], so the runtime backfill re-reads that
 * period from Traccar and Finish can succeed once it has [M-26]. Runs on every
 * open, which also repairs stores an earlier build migrated without it. The
 * window is recorded as not yet reconciled: nothing claims coverage that was
 * never fetched. Finished and finalized missions are left as they are.
 */
function scheduleGrandfatheredParticipantBackfill(db, timestamp) {
  const participants = db.prepare(`SELECT participant.mission_id, participant.traccar_device_id,
      participant.effective_from, participant.added_at
    FROM mission_participants AS participant
    INNER JOIN missions AS mission ON mission.id = participant.mission_id
    WHERE participant.provenance = 'grandfathered'
      AND participant.kind = 'device'
      AND participant.traccar_device_id IS NOT NULL
      AND participant.effective_from < participant.added_at
      AND mission.status IN ('active', 'paused')
    ORDER BY participant.mission_id ASC, participant.traccar_device_id ASC`).all()
  if (participants.length === 0) return
  const countCheckpoints = db.prepare(`SELECT COUNT(*) AS count
    FROM participant_backfill_checkpoints
    WHERE mission_id = ? AND traccar_device_id = ?`)
  for (const participant of participants) {
    const before = countCheckpoints
      .get(participant.mission_id, participant.traccar_device_id).count
    insertBackfillCheckpoint(db, {
      missionId: participant.mission_id,
      deviceId: participant.traccar_device_id,
      windowFrom: participant.effective_from,
      windowTo: participant.added_at,
      reconciledUntil: participant.effective_from,
      completed: false,
      updatedAt: timestamp,
    })
    const after = countCheckpoints
      .get(participant.mission_id, participant.traccar_device_id).count
    if (after === before) continue
    insertEvent(db, participant.mission_id, 'participant_backfill_scheduled', timestamp, {
      traccar_device_id: participant.traccar_device_id,
      window_from: participant.effective_from,
      window_to: participant.added_at,
      reason: 'grandfathered_on_upgrade',
    })
  }
}

/** Rebuilds the small delivery-dedup table with mission-scoped identity. */
function ensureMissionScopedAnomalyDeliveries(db) {
  const primaryKeyColumns = db.prepare(
    'PRAGMA table_info(ingest_anomaly_deliveries)',
  ).all()
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name)
  if (
    primaryKeyColumns.length === 2 &&
    primaryKeyColumns[0] === 'mission_id' &&
    primaryKeyColumns[1] === 'delivery_id'
  ) {
    return
  }
  db.exec(`
    CREATE TABLE ingest_anomaly_deliveries_v8_scoped (
      delivery_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      projected_at TEXT NOT NULL,
      PRIMARY KEY (mission_id, delivery_id),
      FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
    );
    INSERT INTO ingest_anomaly_deliveries_v8_scoped (
      delivery_id, mission_id, projected_at
    ) SELECT delivery_id, mission_id, projected_at
      FROM ingest_anomaly_deliveries;
    DROP TABLE ingest_anomaly_deliveries;
    ALTER TABLE ingest_anomaly_deliveries_v8_scoped
      RENAME TO ingest_anomaly_deliveries;
  `)
}

function schemaVersion(db) {
  return readStoredSchemaVersion(db) || CURRENT_SCHEMA_VERSION
}

function readStoredSchemaVersion(db) {
  const row = db.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()
  const value = Number(row?.value ?? 0)
  return Number.isFinite(value) ? value : 0
}

function ensureColumnExists(db, tableName, columnName, columnSql) {
  const existingColumns = db.prepare(`PRAGMA table_info(${tableName})`).all()
  if (existingColumns.some((column) => column.name === columnName)) {
    return
  }

  db.prepare(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnSql}`).run()
}

/** Promotes legacy search-area drawings to stable identities without inventing assignments or passes. */
function backfillLegacySearchAreas(db, migrationTime) {
  db.prepare(`INSERT INTO search_areas (
    id, mission_id, name, status, geometry_json, legacy_drawing_id,
    version_sequence, updated_by, created_at, updated_at, retired_at
  )
  SELECT drawings.id, drawings.mission_id, drawings.name,
    CASE WHEN drawings.retired_at IS NULL THEN 'active' ELSE 'retired' END,
    drawings.geometry_json, drawings.id, 1, NULL,
    drawings.created_at, ?, drawings.retired_at
  FROM drawings
  WHERE drawings.type = 'search_area'
    AND NOT EXISTS (
      SELECT 1 FROM search_areas WHERE search_areas.legacy_drawing_id = drawings.id
    )`).run(migrationTime)
}

/**
 * Delivers bounded renderer-originated rejection envelopes without throwing
 * their persistence failure through the current-position publication path.
 */
async function recordIngestRejections(db, outbox, input) {
  const rejections = Array.isArray(input?.rejections) ? input.rejections : []
  if (typeof input?.mission_id !== 'string' || input.mission_id.trim() === '') {
    throw new Error('Rejected-position evidence requires an active mission identity.')
  }
  assertMissionArchiveCorrectionWritable(db, input.mission_id)
  if (rejections.length > 256) {
    throw new Error('Rejected-position evidence batch exceeds the bounded delivery hypothesis.')
  }
  // Offer the whole batch at once: each fix is staged on disk in order, and none
  // waits in memory while an earlier one waits for the database.
  const deliveries = await Promise.allSettled(rejections.map((rejection) =>
    outbox.deliver({ ...rejection, missionId: input.mission_id })))
  const acknowledgedDeliveryIds = []
  for (const [index, delivery] of deliveries.entries()) {
    if (delivery.status === 'fulfilled') {
      acknowledgedDeliveryIds.push(rejections[index].deliveryId)
    } else if (delivery.reason?.code === 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED') {
      throw delivery.reason
    }
    // The outbox retains a staged record when possible. Failure class is
    // returned below; anomaly content is deliberately never logged here.
  }
  const health = await getIngestEvidenceHealth(db, outbox, input.mission_id)
  return { acknowledgedDeliveryIds, health }
}

/** Combines durable ledger counts with outbox health, excluding evidence content. */
async function getIngestEvidenceHealth(db, outbox, missionId) {
  const health = {
    ...(await mapIngestEvidenceHealth(outbox, missionId)),
    ...summarizeIngestAnomalies(db, missionId),
  }
  if (missionId === undefined || missionId === null
    || !ACKNOWLEDGEABLE_INGEST_EVIDENCE_LOSS_REASONS.has(health.reason)) return health
  let candidate
  try {
    candidate = await outbox.readEvidenceLossAcknowledgementCandidate(missionId)
  } catch {
    return health
  }
  const acknowledgement = readEvidenceLossAcknowledgement(db, missionId)
  if (acknowledgement === null || candidate.token !== acknowledgement.lossToken) return health
  return {
    ...health,
    acknowledgedLoss: {
      adminName: acknowledgement.adminName,
      reason: acknowledgement.reason,
      acknowledgedAt: acknowledgement.acknowledgedAt,
    },
  }
}

/** Persists a bounded marker when renderer memory can no longer retain unique evidence. */
async function recordIngestEvidenceLoss(db, outbox, input) {
  const missionId = typeof input?.mission_id === 'string' ? input.mission_id.trim() : ''
  if (missionId === '') {
    throw new Error('Ingest evidence loss requires a mission identity.')
  }
  if (![
    'mission_persistence_failed',
    'renderer_pending_capacity_exhausted',
    'renderer_pending_evidence_lost',
  ].includes(input?.reason)) {
    throw new Error('Ingest evidence-loss reason is invalid.')
  }
  const mission = readStoredMission(db, missionId)
  assertMissionArchiveCorrectionWritable(db, missionId)
  if (
    input?.scope_reason !== undefined &&
    input.scope_reason !== rendererEvidenceScopeReason(mission.status)
  ) {
    throw new Error('Renderer evidence-loss mission scope reason does not match mission state.')
  }
  await outbox.markEvidenceLoss(missionId, input.reason, input?.pending_marker_key)
  return getIngestEvidenceHealth(db, outbox, missionId)
}

/** Stages or resolves one exact soft-deadline renderer evidence incident. */
async function updateRendererEvidenceUncertainty(db, outbox, input, operation) {
  const missionId = typeof input?.mission_id === 'string' ? input.mission_id.trim() : ''
  const incidentId = typeof input?.incident_id === 'string' ? input.incident_id.trim() : ''
  if (missionId === '' || incidentId === '') {
    throw new Error('Renderer evidence uncertainty requires mission and incident identities.')
  }
  const mission = readStoredMission(db, missionId)
  assertMissionArchiveCorrectionWritable(db, missionId)
  const expectedScopeReason = rendererEvidenceScopeReason(mission.status)
  if (expectedScopeReason === null) {
    throw new Error('Finalized missions cannot receive renderer evidence uncertainty.')
  }
  if (operation === 'stage') {
    if (input.scope_reason !== expectedScopeReason) {
      throw new Error('Renderer evidence uncertainty scope reason does not match mission state.')
    }
    await outbox.stageRendererEvidenceUncertainty(
      missionId,
      incidentId,
      input.scope_reason,
      (queuedScopes) => assertRendererEvidenceScopesStillOpen(db, queuedScopes),
    )
  } else {
    await outbox.resolveRendererEvidenceUncertainty(
      missionId,
      incidentId,
      input.outcome,
    )
  }
  return getIngestEvidenceHealth(db, outbox, missionId)
}

/** Validates every mission scope before the outbox commits one durable incident. */
async function stageRendererEvidenceIncident(db, outbox, input) {
  const incidentId = typeof input?.incident_id === 'string' ? input.incident_id.trim() : ''
  if (incidentId === '' || !Array.isArray(input?.scopes) || input.scopes.length === 0) {
    throw new Error('Renderer evidence incident requires an identity and mission scopes.')
  }
  const scopes = input.scopes.map((scope) => {
    const missionId = typeof scope?.mission_id === 'string' ? scope.mission_id.trim() : ''
    if (missionId === '') {
      throw new Error('Renderer evidence incident mission scope is invalid.')
    }
    const mission = readStoredMission(db, missionId)
    assertMissionArchiveCorrectionWritable(db, missionId)
    const expectedScopeReason = rendererEvidenceScopeReason(mission.status)
    if (expectedScopeReason === null || scope.scope_reason !== expectedScopeReason) {
      throw new Error('Renderer evidence incident scope reason does not match mission state.')
    }
    return { missionId, scopeReason: expectedScopeReason }
  })
  await outbox.stageRendererEvidenceIncident(
    scopes,
    incidentId,
    (queuedScopes) => assertRendererEvidenceScopesStillOpen(db, queuedScopes),
  )
  return { staged_scope_count: scopes.length }
}

/** Rechecks mutable mission ownership while the outbox finalization fence is held. */
function assertRendererEvidenceScopesStillOpen(db, scopes) {
  for (const scope of scopes) {
    const mission = getMission(db, scope.missionId)
    if (rendererEvidenceScopeReason(mission.status) !== scope.scopeReason) {
      throw new Error('Renderer evidence scope reason does not match mission state.')
    }
  }
}

/** Resolves one or all durable renderer incidents without re-reading mutable mission state. */
async function resolveRendererEvidenceIncidents(outbox, input) {
  if (!['drained', 'lost'].includes(input?.outcome)) {
    throw new Error('Renderer evidence incident outcome is invalid.')
  }
  let incidentId = null
  if (input?.incident_id !== undefined) {
    if (typeof input.incident_id !== 'string' || input.incident_id.trim() === '') {
      throw new Error('Renderer evidence incident identity is invalid.')
    }
    incidentId = input.incident_id.trim()
  }
  const resolvedScopes = await outbox.resolveRendererEvidenceIncidents(
    incidentId,
    input.outcome,
  )
  return {
    resolved_scopes: resolvedScopes.map((scope) => ({
      mission_id: scope.missionId,
      scope_reason: scope.scopeReason,
    })),
  }
}

/** Names the bounded reason one non-finalized mission can own renderer evidence. */
function rendererEvidenceScopeReason(status) {
  if (status === 'active') return 'active_mission'
  if (status === 'paused') return 'paused_recoverable_mission'
  if (status === 'finished') return 'finished_unfinalized_mission'
  return null
}

/** Records one admin's signed, permanent acceptance of one exact known evidence gap. A name alone is refused [DON-220]. */
async function acknowledgeIngestEvidenceLoss(db, outbox, input, writer) {
  const missionId = typeof input?.mission_id === 'string' ? input.mission_id.trim() : ''
  const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
  if (missionId === '' || reason === '') {
    throw new Error('Evidence-loss acknowledgement requires mission and reason.')
  }
  if (reason.length > 2_000) {
    throw new Error('Evidence-loss acknowledgement exceeds the bounded audit limit.')
  }
  const mission = getMission(db, missionId)
  if (mission.status !== 'finished') {
    throw new Error('Evidence loss can be acknowledged only after the mission is finished.')
  }
  assertFinishedMissionBookkeepingAllowed(db, missionId)
  const candidate = await outbox.readEvidenceLossAcknowledgementCandidate(missionId)
  const approval = requireEvidenceLossApproval(missionId, candidate.token)
  const adminName = approval.approvers[0].admin_name
  const timestamp = now()
  // Another mission's cleanup can own the writer lock here, so wait for it
  // without blocking this thread.
  await writer.run(() => {
    assertFinishedMissionBookkeepingAllowed(db, missionId)
    const eventId = insertEvent(db, missionId, 'mission_evidence_loss_acknowledged', timestamp, {
      ...approvalEvidence(approval, 'one_admin'),
      reason,
      loss_token: candidate.token,
      loss_reasons: candidate.reasons,
      resulting_status: mission.status,
    })
    writeEvidenceLossAcknowledgementProjection(db, {
      missionId,
      eventId,
      adminName,
      reason,
      lossToken: candidate.token,
      acknowledgedAt: timestamp,
    })
  })
  return getIngestEvidenceHealth(db, outbox, missionId)
}

/** Returns the latest exact loss-token acknowledgement retained in mission audit. */
function readEvidenceLossAcknowledgement(db, missionId) {
  const projected = db.prepare('SELECT value FROM metadata WHERE key = ?')
    .get(evidenceLossAcknowledgementProjectionKey(missionId))
  if (projected !== undefined) {
    return readProjectedEvidenceLossAcknowledgement(db, missionId, projected.value)
  }
  const event = db.prepare(
    `SELECT timestamp, details_json FROM mission_events
      WHERE mission_id = ? AND event_type = 'mission_evidence_loss_acknowledged'
      ORDER BY timestamp DESC, rowid DESC LIMIT 1`,
  ).get(missionId)
  if (event === undefined) return null
  const details = readEventDetails(event.details_json)
  if (
    typeof details.admin_name !== 'string' ||
    typeof details.reason !== 'string' ||
    typeof details.loss_token !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(details.loss_token)
  ) return null
  return {
    adminName: details.admin_name,
    reason: details.reason,
    lossToken: details.loss_token,
    acknowledgedAt: event.timestamp,
  }
}

/** Names one bounded primary-key projection for a mission acknowledgement. */
function evidenceLossAcknowledgementProjectionKey(missionId) {
  return `${EVIDENCE_LOSS_ACKNOWLEDGEMENT_PROJECTION_PREFIX}${createHash('sha256')
    .update(missionId, 'utf8')
    .digest('hex')}`
}

/** Writes the exact latest acknowledgement beside its immutable event transaction. */
function writeEvidenceLossAcknowledgementProjection(db, acknowledgement) {
  db.prepare(`INSERT INTO metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    evidenceLossAcknowledgementProjectionKey(acknowledgement.missionId),
    JSON.stringify({ version: 1, ...acknowledgement }),
  )
}

/** Validates one bounded acknowledgement projection against its indexed audit event. */
function readProjectedEvidenceLossAcknowledgement(db, missionId, value) {
  if (typeof value !== 'string'
    || Buffer.byteLength(value, 'utf8') > MAX_EVIDENCE_LOSS_ACKNOWLEDGEMENT_BYTES) return null
  let projection
  try { projection = JSON.parse(value) } catch { return null }
  if (projection === null || typeof projection !== 'object' || Array.isArray(projection)
    || Object.keys(projection).sort().join(',')
      !== 'acknowledgedAt,adminName,eventId,lossToken,missionId,reason,version'
    || projection.version !== 1
    || projection.missionId !== missionId
    || typeof projection.eventId !== 'string' || projection.eventId.length < 1
    || typeof projection.adminName !== 'string'
    || typeof projection.reason !== 'string'
    || typeof projection.acknowledgedAt !== 'string'
    || typeof projection.lossToken !== 'string'
    || !/^[a-f0-9]{64}$/u.test(projection.lossToken)) return null
  const event = db.prepare(`SELECT mission_id, event_type, timestamp, details_json
    FROM mission_events WHERE id = ?`).get(projection.eventId)
  const details = readEventDetails(event?.details_json)
  if (event?.mission_id !== missionId
    || event?.event_type !== 'mission_evidence_loss_acknowledged'
    || event?.timestamp !== projection.acknowledgedAt
    || details.admin_name !== projection.adminName
    || details.reason !== projection.reason
    || details.loss_token !== projection.lossToken) return null
  return {
    adminName: projection.adminName,
    reason: projection.reason,
    lossToken: projection.lossToken,
    acknowledgedAt: projection.acknowledgedAt,
  }
}

/** Returns only the current audit token used by the serialized outbox fence. */
function readAcknowledgedEvidenceLossToken(db, missionId) {
  return readEvidenceLossAcknowledgement(db, missionId)?.lossToken ?? null
}

/** Maps outbox state into the operator/completeness health contract. */
async function mapIngestEvidenceHealth(outbox, missionId) {
  const outboxHealth = await outbox.health(missionId)
  const criticalReasons = new Set([
    'outbox_storage_unavailable',
    'outbox_capacity_exhausted',
    'outbox_corrupt_record',
    'outbox_health_marker_corrupt',
    'outbox_invalid_envelope',
    'mission_persistence_failed',
    'renderer_pending_evidence_lost',
    'renderer_pending_capacity_exhausted',
    'late_evidence_after_finalization',
  ])
  const state = criticalReasons.has(outboxHealth.lastFailure)
    ? 'critical'
    : outboxHealth.pendingCount > 0 || outboxHealth.lastFailure !== null
      ? 'degraded'
      : 'healthy'
  return {
    state,
    reason: outboxHealth.lastFailure,
    pendingCount: outboxHealth.pendingCount,
    corruptCount: outboxHealth.corruptCount,
  }
}

function createBackupCoordinator(
  db,
  databasePath,
  backupPath,
  faultInjection,
  storageDiagnostics,
) {
  // Store construction has already opened/migrated the primary. Gate all new
  // copy execution on the startup sweep so it cannot unlink a live copy.
  let backupTail = cleanupBackupTemporaryFiles(path.dirname(databasePath)).then(async (result) => {
    if (result.removedFileCount > 0 || result.preservedSetCount > 0 ||
      result.failedFileCount > 0 || result.skippedRoot) {
      await safeStorageDiagnostic(() => storageDiagnostics?.recordBackupTemporaryCleanup?.(result))
    }
  }).catch(async () => {
    await safeStorageDiagnostic(() => storageDiagnostics?.recordBackupTemporaryCleanup?.({
      removedFileCount: 0, removedBytes: 0, preservedSetCount: 0,
      failedFileCount: 0, skippedRoot: false, sweepFailed: true,
    }))
    console.warn('Backup temporary-file cleanup could not finish; remaining files were preserved.')
  })
  let queueDepth = 0
  let pendingCount = 0
  let closing = false

  const enqueue = (task) => {
    const run = backupTail.then(task, task).finally(() => { pendingCount -= 1 })
    backupTail = run.catch(() => {})
    return run
  }

  return {
    get pendingCount() { return pendingCount },
    prepareClose: () => {
      closing = true
      return backupTail
    },
    close: () => { closing = true },
    reportShutdownTimeout: () => {
      void safeStorageDiagnostic(() => storageDiagnostics?.recordBackupShutdownTimeout?.({ pendingBackupCount: pendingCount }))
    },
    syncBackup: async (trigger = 'unknown') => {
      if (closing) throw createBackupShutdownCancellationError()
      const operation = createStorageDiagnosticOperation(storageDiagnostics)
      queueDepth += 1
      pendingCount += 1
      const requested = safeStorageDiagnostic(() =>
        operation === null
          ? undefined
          : storageDiagnostics.requested(operation, { queueDepth, trigger }),
      )
      return enqueue(async () => {
        await requested
        queueDepth = Math.max(0, queueDepth - 1)
        return syncBackup(
          db,
          databasePath,
          backupPath,
          faultInjection,
          storageDiagnostics,
          operation,
        )
      })
    },
  }
}

/**
 * Shutdown did not finish within its deadline. The store stays open and the
 * exit is not marked clean; `backupInProgress` tells the operator notice
 * whether a mirror copy is what is still running [DON-331] [DON-333].
 */
function createShutdownRefusedError(backupInProgress) {
  const error = new Error(
    'A mission evidence worker did not exit within the safe shutdown deadline. The mission store remains open and the exit is not marked clean.',
  )
  error.name = 'ShutdownRefusedError'
  error.code = 'SHUTDOWN_DEADLINE_EXCEEDED'
  error.backupInProgress = backupInProgress
  return error
}

/** A refused admission is expected shutdown cancellation, never a failed copy. */
function createBackupShutdownCancellationError() {
  const error = new Error('Mission store is shutting down; a new backup cannot start.')
  error.name = 'AbortError'
  error.code = 'BACKUP_SHUTDOWN_CANCELLED'
  return error
}

/** Keeps genuine admitted-copy failures visible even when shutdown also starts. */
function isBackupShutdownCancellation(error) {
  return error?.name === 'AbortError' && error?.code === 'BACKUP_SHUTDOWN_CANCELLED'
}

async function syncBackup(
  db,
  databasePath,
  backupPath,
  faultInjection = {},
  storageDiagnostics = null,
  operation = null,
) {
  await fs.mkdir(path.dirname(backupPath), { recursive: true })
  const temporaryPath = `${backupPath}.tmp-${randomUUID()}`
  let stage = 'started'
  try {
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.started(operation),
    )
    stage = 'space_preflight'
    await assertBackupFreeSpace(databasePath, backupPath, faultInjection)
    stage = 'started'
    await runSqliteBackupInWorker({
      sourcePath: databasePath,
      targetPath: temporaryPath,
    })
    stage = 'copied'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    if (faultInjection.afterTemporaryBackup === true) {
      throw new Error('Injected backup interruption after temporary backup.')
    }
    if (faultInjection.corruptTemporarySnapshotBeforeSanityCheck === true) {
      await corruptSqliteHeader(temporaryPath)
    }
    stage = 'sanity_check_started'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    await validateSqliteSnapshotSanity(temporaryPath, 'Rolling mission backup')
    stage = 'sanity_checked'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    if (faultInjection.corruptTemporaryBtreePageBeforeIntegrityCheck === true) {
      await corruptSqliteMiddlePage(temporaryPath)
    }
    // The header check above cannot see a damaged page, and the online backup
    // copies pages byte for byte. Only a copy that passes integrity_check
    // (pages and every index against its rows) may replace the single mirror,
    // or a corrupt primary would overwrite the last good copy [M-44].
    stage = 'integrity_check_started'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    await runSqliteIntegrityCheckInWorker({ targetPath: temporaryPath })
    stage = 'integrity_checked'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    await fs.rename(temporaryPath, backupPath)
    stage = 'renamed'
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.phase(operation, stage),
    )
    const activeMission = getActiveMission(db)
    if (activeMission !== null) {
      appendEvent(db, activeMission.id, 'mission_backup_synced', { backup_path: backupPath })
    }
    await safeStorageDiagnostic(() =>
      operation === null ? undefined : storageDiagnostics.completed(operation),
    )
  } catch (error) {
    // Free the temporary copy's disk space before anything else [M-42]. A
    // cleanup failure is logged on its own and never replaces the refusal or
    // skips its diagnostics, log and audit event [M-44].
    try {
      if (faultInjection.failTemporaryCleanup === true) {
        throw new Error('Injected temporary backup cleanup failure.')
      }
      await removeSqliteFileSet(temporaryPath)
    } catch (cleanupError) {
      console.error(
        `Mission backup temporary backup copy could not be removed (${temporaryPath}); it may use disk space until the next backup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      )
    }
    await safeStorageDiagnostic(() =>
      operation === null
        ? undefined
        : storageDiagnostics.failed(operation, {
            stage,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }),
    )
    if (error?.code === 'BACKUP_INTEGRITY_FAILED') {
      recordBackupIntegrityFailure(db, error)
    } else if (error?.code === 'BACKUP_INSUFFICIENT_SPACE') {
      console.warn(error.message)
    }
    throw error
  }

  return backupPath
}

/** Free space kept for the live store beyond the copy itself: max(256 MB, 10 % of the store). */
const BACKUP_MIN_FREE_SPACE_RESERVE_BYTES = 256 * 1024 * 1024
const BACKUP_FREE_SPACE_RESERVE_FRACTION = 0.1

/**
 * Refuses to start a rolling backup copy that would leave the live store less
 * than its reserve of free disk. The copy needs room for the whole database
 * and WAL next to the old mirror; filling the disk would make live tracking
 * commits fail with SQLITE_FULL [M-42]. The old mirror is kept.
 *
 * A filesystem that cannot report free space does not stop the backup; the
 * missing check is logged.
 */
async function assertBackupFreeSpace(databasePath, backupPath, faultInjection) {
  const databaseBytes = await fileSizeOrZero(databasePath)
  const walBytes = await fileSizeOrZero(`${databasePath}-wal`)
  const requiredBytes = computeBackupRequiredFreeBytes({ databaseBytes, walBytes })
  let availableBytes
  if (typeof faultInjection.availableBackupBytes === 'number') {
    availableBytes = faultInjection.availableBackupBytes
  } else {
    try {
      const statfs = typeof faultInjection.statfs === 'function'
        ? faultInjection.statfs
        : (directoryPath) => fs.statfs(directoryPath, { bigint: true })
      const stats = await statfs(path.dirname(backupPath))
      availableBytes = Number(stats.bavail * stats.bsize)
    } catch (error) {
      console.warn(
        `Mission backup could not check free disk space and will continue: ${error instanceof Error ? error.message : String(error)}`,
      )
      return
    }
  }
  if (availableBytes >= requiredBytes) return
  const error = new Error(
    `Disk nearly full: mission backup paused to protect live tracking. It needs about ${formatMegabytes(requiredBytes)} free and ${formatMegabytes(availableBytes)} is available. Free space on this laptop; the last backup is kept.`,
  )
  error.name = 'BackupInsufficientSpaceError'
  error.code = 'BACKUP_INSUFFICIENT_SPACE'
  throw error
}

/**
 * Free bytes a rolling backup needs: the database and WAL it copies, plus a
 * reserve for the live store of the larger of 256 MB or 10 % of the database.
 */
function computeBackupRequiredFreeBytes({ databaseBytes, walBytes }) {
  const reserveBytes = Math.max(
    BACKUP_MIN_FREE_SPACE_RESERVE_BYTES,
    Math.ceil(databaseBytes * BACKUP_FREE_SPACE_RESERVE_FRACTION),
  )
  return databaseBytes + walBytes + reserveBytes
}

/** Returns a file's size, or 0 when it does not exist. */
async function fileSizeOrZero(filePath) {
  try {
    return (await fs.stat(filePath)).size
  } catch (error) {
    if (error?.code === 'ENOENT') return 0
    throw error
  }
}

/** Formats a byte count as whole megabytes for an operator message. */
function formatMegabytes(bytes) {
  return `${Math.max(0, Math.ceil(bytes / (1024 * 1024)))} MB`
}

/**
 * Records a refused backup copy loudly: an error log and, when the store can
 * still write, an audit event on the active mission. Neither may hide the
 * refusal itself [M-44].
 */
function recordBackupIntegrityFailure(db, error) {
  console.error(error.message)
  try {
    const activeMission = getActiveMission(db)
    if (activeMission !== null) {
      appendEvent(db, activeMission.id, 'mission_backup_integrity_failed', {
        reason: 'integrity_check_failed',
        message: error.message,
      })
    }
  } catch (auditError) {
    console.error(
      `Mission backup integrity failure could not be recorded in the audit log: ${auditError instanceof Error ? auditError.message : String(auditError)}`,
    )
  }
}

/**
 * Damages one page in the middle of the temporary snapshot and leaves the
 * header intact, so only a page-level check can catch it (test seam) [M-44].
 */
async function corruptSqliteMiddlePage(databasePath) {
  const fileHandle = await fs.open(databasePath, 'r+')
  try {
    const header = Buffer.alloc(100)
    await fileHandle.read(header, 0, 100, 0)
    const encodedPageSize = header.readUInt16BE(16)
    const pageSize = encodedPageSize === 1 ? 65_536 : encodedPageSize
    const pageCount = header.readUInt32BE(28)
    const middlePage = Math.max(2, Math.floor(pageCount / 2))
    // Include the page header: an empty page has only unused space after it,
    // and damage there is not corruption that integrity_check can report.
    await fileHandle.write(Buffer.alloc(72, 0xff), 0, 72, (middlePage - 1) * pageSize)
  } finally {
    await fileHandle.close()
  }
}

/** Corrupts only the temporary snapshot header for a fail-closed regression seam. */
async function corruptSqliteHeader(databasePath) {
  const fileHandle = await fs.open(databasePath, 'r+')
  try {
    await fileHandle.write(Buffer.from('Not SQLite data!'), 0, 16, 0)
  } finally {
    await fileHandle.close()
  }
}

async function safeStorageDiagnostic(callback) {
  try {
    await callback?.()
  } catch {
    // Diagnostics are fail-open: a local log/checkpoint failure must never block mission storage.
  }
}

function createStorageDiagnosticOperation(storageDiagnostics) {
  try {
    return storageDiagnostics?.createOperation('backup') ?? null
  } catch {
    return null
  }
}

async function removeSqliteFileSet(databasePath) {
  await Promise.all([
    fs.rm(databasePath, { force: true }),
    fs.rm(`${databasePath}-wal`, { force: true }),
    fs.rm(`${databasePath}-shm`, { force: true }),
  ])
}

function validateSqliteDatabaseFile(databasePath, label) {
  let snapshotDb
  try {
    snapshotDb = new Database(databasePath, { readonly: true, fileMustExist: true })
    const integrityResult = snapshotDb.pragma('integrity_check', { simple: true })
    if (integrityResult !== 'ok') {
      throw new Error(`${label} SQLite snapshot failed integrity_check: ${integrityResult}`)
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('SQLite snapshot failed integrity_check')) {
      throw error
    }
    throw new Error(`${label} SQLite snapshot cannot be opened for integrity validation: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    snapshotDb?.close()
  }
}

function createMission(db, input, outingStore) {
  if (typeof input?.name !== 'string'
    || input.name.trim() === ''
    || Buffer.byteLength(input.name, 'utf8') > MAX_MISSION_NAME_BYTES
    || /[\u0000-\u001f\u007f]/u.test(input.name)) {
    throw new Error(
      `Mission name is required and must fit within ${MAX_MISSION_NAME_BYTES} UTF-8 bytes.`,
    )
  }
  if (getActiveMission(db) !== null) {
    throw new Error('Cannot create a new mission while another mission is active.')
  }
  const id = randomUUID()
  const startTime = input.start_time ?? now()
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO missions (id, name, status, start_time, pause_time, finish_time, paused_seconds, notes, schema_version)
      VALUES (?, ?, 'active', ?, NULL, NULL, 0, ?, ?)`)
      .run(id, input.name, startTime, input.notes ?? null, CURRENT_SCHEMA_VERSION)
    insertEvent(db, id, 'mission_created', startTime, {
      name: input.name,
      notes: input.notes ?? null,
      start_time: startTime,
    })
    if (input.first_day !== undefined) {
      outingStore.createOuting({ mission_id: id, label: input.first_day, started_at: startTime })
    }
  })
  transaction()
  return getMission(db, id)
}

function getMission(db, missionId) {
  return projectMissionStorageState(db, readStoredMission(db, missionId))
}

/**
 * Reads one mission without its storage state, for checks made on every write. The storage
 * state of a restored mission compares all its marker records, which a write must not wait for.
 */
function readStoredMission(db, missionId) {
  const mission = db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId)
  if (mission === undefined) {
    throw new Error(`Mission not found: ${missionId}`)
  }
  return mission
}

/** Only the live map needs the pause history. Leave stored and archived rows untouched. */
function withTrailPauses(db, mission) {
  if (!mission) return mission
  const pauses = readTrailPauses(db, mission.id)
  const suspectFixes = readSuspectFixes(db, mission.id)
  const pause = operatorPauseId(db, mission)
  return { ...mission, ...(pause ? { pause_event_id: pause } : {}), ...(pauses.length ? { trail_pauses: pauses } : {}),
    ...(suspectFixes.length ? { suspect_fixes: suspectFixes } : {}) }
}

function getActiveMission(db) {
  const mission = db.prepare("SELECT * FROM missions WHERE status IN ('active', 'paused') ORDER BY start_time DESC LIMIT 1").get()
  return mission === undefined ? null : projectMissionStorageState(db, mission)
}

/** Projects the current cleanup epoch without adding a mutable mission column. */
function projectMissionStorageState(db, mission) {
  const storageState = readMissionLiveReviewStorageState(db, mission.id)
  return {
    ...mission,
    storage_state: storageState,
    ...(storageState === 'recovery_required' && isCorrectionCommitUnverified(db)
      && !correctionCommitRechecks.has(db)
      ? { archive_recovery_code: ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED } : {}),
  }
}

/** Audit reason on the pause that startup places on a mission that was running at a crash. */
const RECOVERY_HOLD_REASON = 'recovery_hold'
/** Audit reason on the resume that lifts a recovery hold. */
const RECOVERY_RESUME_REASON = 'recovery_resume'

/**
 * Resolves the operator's recovery Resume (DON-283). A mission that was running
 * before the crash is on a recovery hold and returns to active. A mission the
 * operator paused before the crash stays paused with no transition recorded.
 */
function resumeRecoveredMission(db, missionId) {
  const mission = getMission(db, missionId)
  if (mission.status !== 'paused') {
    throw new Error(`Cannot resume recovered mission with status '${mission.status}'.`)
  }
  return isOnRecoveryHold(db, mission)
    ? transitionMission(db, missionId, 'paused', 'active', RECOVERY_RESUME_REASON)
    : withTrailPauses(db, mission)
}

/**
 * Reports whether the pause currently in force is a startup recovery hold. The
 * pause event shares the mission's pause_time exactly, so the lookup uses the
 * (mission_id, timestamp, event_type) index. Pauses recorded without a reason,
 * including those written by earlier builds, count as operator pauses.
 */
function isOnRecoveryHold(db, mission) {
  if (mission.pause_time === null) {
    return false
  }
  const pauseEvent = db.prepare(`SELECT details_json
    FROM mission_events
    WHERE mission_id = ? AND timestamp = ? AND event_type = 'mission_paused'
    ORDER BY rowid DESC
    LIMIT 1`)
    .get(mission.id, mission.pause_time)
  if (pauseEvent === undefined || pauseEvent.details_json === null) {
    return false
  }
  try {
    return JSON.parse(pauseEvent.details_json).reason === RECOVERY_HOLD_REASON
  } catch {
    return false
  }
}

/** Identify a single operator pause even when the laptop clock repeats a time. */
function operatorPauseId(db, mission) {
  if (mission.status !== 'paused' || !mission.pause_time) return null
  const event = db.prepare(`SELECT id, details_json FROM mission_events WHERE mission_id = ?
    AND timestamp = ? AND event_type = 'mission_paused' ORDER BY rowid DESC LIMIT 1`).get(mission.id, mission.pause_time)
  if (!event) return null
  try { return JSON.parse(event.details_json)?.reason === undefined ? event.id : null }
  catch { return null }
}

/** Recheck the exact pause and open outing before touching any day or mission state. */
function startSearchDay(db, outings, mission, day, stamp) {
  if (!day || typeof day.pauseEventId !== 'string' || operatorPauseId(db, mission) !== day.pauseEventId) {
    throw new Error('The pause changed. Check Mission before starting another day.')
  }
  if (!(Date.parse(stamp) >= Date.parse(mission.pause_time))) {
    throw new Error('The clock is earlier than the pause. Check the time or continue the same day.')
  }
  const active = db.prepare('SELECT * FROM outings WHERE mission_id = ? AND ended_at IS NULL').get(mission.id)
  if (active ? !['id', 'mission_id', 'started_at', 'created_at', 'updated_at', 'label', 'ended_at']
    .every(key => active[key] === day.previous?.[key]) : day.previous !== null) {
    throw new Error('The open outing changed. Check Mission → Outings and try again.')
  }
  if (active) outings.endOuting({ mission_id: mission.id, outing_id: active.id, ended_at: mission.pause_time })
  outings.createOuting({ mission_id: mission.id, label: day.label, started_at: stamp })
}

function transitionMission(db, missionId, requiredStatus, nextStatus, reason, onCoverageChanged, timestamp = now()) {
  assertArchiveCorrectionWriterIdleForDatabase(db, missionId)
  const mission = getMission(db, missionId)
  if (mission.status !== requiredStatus) {
    throw new Error(`Cannot transition mission with status '${mission.status}'.`)
  }
  const pauseTime = nextStatus === 'paused' ? timestamp : null
  const eventType = nextStatus === 'paused' ? 'mission_paused' : 'mission_resumed'
  const additionalPausedSeconds =
    requiredStatus === 'paused' ? calculatePausedSeconds(mission.pause_time, timestamp) : 0
  let changeSeq
  const transaction = db.transaction(() => {
    db.prepare(`UPDATE missions
      SET status = ?,
          pause_time = ?,
          finish_time = NULL,
          paused_seconds = paused_seconds + ?
      WHERE id = ?`)
      .run(nextStatus, pauseTime, additionalPausedSeconds, missionId)
    insertEvent(
      db,
      missionId,
      eventType,
      timestamp,
      reason === undefined ? { status: nextStatus } : { status: nextStatus, reason },
    )
    if (reason === undefined && invalidateTrailGeometry(db, missionId, timestamp, timestamp)) {
      changeSeq = bumpCoverageChangeSequence(db, missionId, timestamp)
    }
    return withTrailPauses(db, getMission(db, missionId))
  })
  const updated = transaction()
  if (changeSeq !== undefined) onCoverageChanged(missionId, changeSeq)
  return updated
}

const GPX_MOVE_BLOCKS_FINISH =
  'GPX move incomplete. Open Manage area folders and resume or record it for manual recovery before finishing.'

/** Everything except missing tracker history that must be settled before Finish. */
function assertFinishNotBlocked(db, missionId, accepted) {
  assertMissionParticipantBackfillComplete(db, missionId, accepted)
  assertLegacyMissionObjectBackfillSettled(db)
  assertLegacyEventProvenanceReady(db, missionId)
  assertNoUnsettledGpxImportState(db, missionId)
}

function readErrorMessage(check) {
  try {
    check()
    return null
  } catch (error) {
    return error instanceof Error ? error.message : 'Something else is stopping Finish.'
  }
}

/**
 * Evidence still waiting to be saved, or damaged, is not lost history. A loss
 * that has its own sign-off before archiving does not stop Finish here either.
 */
async function readLostHistoryHealthBlocker(outbox, missionId) {
  const { state, reason, pendingCount, corruptCount } = await mapIngestEvidenceHealth(outbox, missionId)
  if (pendingCount > 0 || reason === 'renderer_evidence_pending') return 'Some evidence is still being saved. Wait for it, then check again.'
  if (state === 'healthy') return null
  if (corruptCount === 0 && ACKNOWLEDGEABLE_INGEST_EVIDENCE_LOSS_REASONS.has(reason)) {
    // Only the worst reason is reported, so ask whether that loss is the only thing wrong.
    return outbox.readEvidenceLossAcknowledgementCandidate(missionId).then(() => null, () =>
      'Besides an earlier loss, other evidence is still being saved, is damaged or its storage has failed. Wait, then check again. If this stays, fix that first; it is not lost tracker history.')
  }
  return 'Saved evidence is damaged or its storage has failed. Fix that first; it is not lost tracker history.'
}

/**
 * Finishes a search. With `withLostHistory`, one admin's signature stands in
 * for exactly the history still missing, and nothing else. The downloads stay
 * unfinished, so nothing can later call that history complete [DON-220].
 */
function finishMission(db, missionId, withLostHistory = false) {
  assertArchiveCorrectionWriterIdleForDatabase(db, missionId)
  const mission = getMission(db, missionId)
  if (mission.status === 'finished' || mission.status === 'finalized') {
    throw new Error('Mission is already finished.')
  }
  const timestamp = now()
  const additionalPausedSeconds =
    mission.status === 'paused' ? calculatePausedSeconds(mission.pause_time, timestamp) : 0
  const transaction = db.transaction(() => {
    const incompleteBackfillCount = db.prepare(`SELECT COUNT(*) AS count
      FROM participant_backfill_checkpoints
      WHERE mission_id = ? AND completed = 0`)
      .get(missionId).count
    if (incompleteBackfillCount > 0 && !withLostHistory) {
      throw new Error(
        `Mission cannot be finished while ${incompleteBackfillCount} participant history backfill checkpoint(s) are incomplete. Keep the mission active and retry history backfill before finishing.`,
      )
    }
    const missing = withLostHistory ? readMissingHistory(db, missionId) : []
    if (withLostHistory) {
      if (missing.length === 0) throw new Error('Nothing is missing any more. Finish in the normal way.')
      const approval = requireLostHistoryApproval(missionId, stampMissingHistory(missing))
      const record = buildLostHistoryRecord({ approval, missing })
      if (!lostHistoryRecordFits(record)) throw new Error('Too many missing periods to record. Contact SAR Tracker support.')
      insertEventWithId(db, lostHistoryEventId(missionId), missionId, LOST_HISTORY_EVENT, timestamp, record)
    }
    assertFinishNotBlocked(db, missionId, missing)
    db.prepare(`UPDATE missions
      SET status = ?,
          pause_time = NULL,
          finish_time = ?,
          paused_seconds = paused_seconds + ?
      WHERE id = ?`)
      .run('finished', timestamp, additionalPausedSeconds, missionId)
    insertEvent(db, missionId, 'mission_finished', timestamp, { status: 'finished' })
  })
  transaction()
  return withLostHistoryWarning(db, getMission(db, missionId))
}

/** Adds the permanent warning to a search that was finished without some of its history. */
function withLostHistoryWarning(db, mission) {
  const lostHistory = mission.finish_time === null ? null : readSavedLostHistory(db, mission.id)
  return lostHistory === null ? mission : { ...mission, lost_history: lostHistory }
}

function calculatePausedSeconds(pauseTime, resumeOrFinishTime) {
  const pauseStartMs = Date.parse(pauseTime ?? '')
  const pauseEndMs = Date.parse(resumeOrFinishTime)
  if (Number.isNaN(pauseStartMs) || Number.isNaN(pauseEndMs)) {
    throw new Error('Mission pause time is invalid; paused duration cannot be calculated.')
  }
  return Math.max(0, Math.floor((pauseEndMs - pauseStartMs) / 1000))
}

/**
 * Builds a real, immutable, standalone archive for a finished or finalized mission and
 * returns its location. Mirrors the Rust reference (`persistence.rs`): a fresh SQLite
 * snapshot plus a manifest, the mission record, and every marker attachment, written to
 * a temporary file and atomically renamed into the per-mission `archives/` directory so
 * a partially-written archive can never be observed. Unlike the shared rolling backup,
 * each archive is uniquely named and is never overwritten by a later mission.
 *
 * @param {boolean} [recordArchiveEvent] when true, append a `mission_archived` event
 *   (matching Rust); finalize passes false because it records its own event sequence.
 */
async function createMissionArchive(
  db,
  missionId,
  backupCoordinator,
  archiveDirectory,
  recordArchiveEvent = true,
  archiveFaultInjection = {},
  archiveEventContext = {},
) {
  if (!recordArchiveEvent) {
    return buildMissionArchive(
      db,
      missionId,
      backupCoordinator,
      archiveDirectory,
      false,
      archiveFaultInjection,
      null,
    )
  }
  const requestedAt = now()
  db.transaction(() => {
    const mission = getMission(db, missionId)
    if (mission.status !== 'finished' && mission.status !== 'finalized') {
      throw new Error('Only finished or finalized missions can be archived.')
    }
    if (archiveEventContext.archive_kind === 'finalized_recovery') {
      if (!Number.isSafeInteger(archiveEventContext.finalization_epoch)) {
        throw new Error('Finalized archive recovery epoch is invalid; retry finalization.')
      }
      assertMissionUnlockEpoch(db, missionId, archiveEventContext.finalization_epoch, {
        requireArchiveReviewable: false,
      })
    }
    assertMissionFinalizationNotInProgress(db, missionId)
    assertLegacyMissionObjectBackfillSettled(db)
    assertLegacyEventProvenanceReady(db, missionId)
    assertNoUnsettledGpxImportState(db, missionId)
    db.prepare(`INSERT INTO mission_finalization_fences (mission_id, requested_at)
      VALUES (?, ?)`).run(missionId, requestedAt)
    insertEvent(db, missionId, 'mission_archive_requested', requestedAt, {
      resulting_status: mission.status,
      archive_kind: archiveEventContext.archive_kind ?? 'direct',
      ...(archiveEventContext.finalization_epoch === undefined
        ? {}
        : { finalization_epoch: archiveEventContext.finalization_epoch }),
      ...(archiveEventContext.replaces_archive_path === undefined
        ? {}
        : { replaces_archive_path: archiveEventContext.replaces_archive_path }),
    })
  })()
  try {
    return await buildMissionArchive(
      db,
      missionId,
      backupCoordinator,
      archiveDirectory,
      true,
      archiveFaultInjection,
      requestedAt,
      archiveEventContext,
    )
  } catch (error) {
    db.transaction(() => {
      const deleted = db.prepare(`DELETE FROM mission_finalization_fences
        WHERE mission_id = ? AND requested_at = ?`).run(missionId, requestedAt)
      if (deleted.changes > 0 && !isBackupShutdownCancellation(error)) {
        appendEvent(db, missionId, 'mission_archive_failed', {
          resulting_status: getMission(db, missionId).status,
          archive_kind: archiveEventContext.archive_kind ?? 'direct',
          ...(archiveEventContext.finalization_epoch === undefined
            ? {}
            : { finalization_epoch: archiveEventContext.finalization_epoch }),
          ...(archiveEventContext.replaces_archive_path === undefined
            ? {}
            : { replaces_archive_path: archiveEventContext.replaces_archive_path }),
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
    throw error
  }
}

/** Builds and commits one immutable mission archive under its caller-owned evidence fence. */
async function buildMissionArchive(
  db,
  missionId,
  backupCoordinator,
  archiveDirectory,
  recordArchiveEvent,
  archiveFaultInjection,
  directArchiveFenceToken,
  archiveEventContext = {},
) {
  const mission = getMission(db, missionId)
  if (mission.status !== 'finished' && mission.status !== 'finalized') {
    throw new Error('Only finished or finalized missions can be archived.')
  }
  if (recordArchiveEvent) {
    const fence = db.prepare(`SELECT requested_at FROM mission_finalization_fences
      WHERE mission_id = ?`).get(missionId)
    if (fence?.requested_at !== directArchiveFenceToken) {
      throw new Error('Mission archive evidence fence is missing; retry archive creation.')
    }
  }
  assertLegacyMissionObjectBackfillSettled(db)
  assertLegacyEventProvenanceReady(db, missionId)
  assertNoUnsettledGpxImportState(db, missionId)

  const createdAt = directArchiveFenceToken ?? now()
  const backupPath = await backupCoordinator.syncBackup()
  const snapshotBytes = await fs.readFile(backupPath)
  if (snapshotBytes.length === 0) {
    throw new Error('Mission archive cannot be created from an empty database snapshot.')
  }
  let archiveSnapshotBytes = snapshotBytes
  if (archiveFaultInjection.corruptSnapshotBeforeZip === true) {
    archiveSnapshotBytes = Buffer.from('corrupt sqlite snapshot', 'utf8')
  }

  const manifestBytes = Buffer.from(
    JSON.stringify(
      {
        archive_version: ARCHIVE_VERSION,
        created_at: createdAt,
        mission_id: missionId,
        schema_version: CURRENT_SCHEMA_VERSION,
        snapshot_format: 'sqlite',
      },
      null,
      2,
    ),
    'utf8',
  )
  const missionBytes = Buffer.from(JSON.stringify(mission, null, 2), 'utf8')

  const entries = [
    { name: 'manifest.json', data: manifestBytes },
    { name: 'mission.json', data: missionBytes },
    { name: 'mission-store.sqlite', data: archiveSnapshotBytes },
  ]

  const archiveAttachmentPaths = listMarkerAttachmentPaths(db, missionId)
  const archiveNames = collisionSafeAttachmentArchiveNames(archiveAttachmentPaths)
  for (const attachmentPath of archiveAttachmentPaths) {
    let attachmentBytes
    try {
      attachmentBytes = await fs.readFile(attachmentPath)
    } catch {
      throw new Error(
        `Mission archive cannot be created because marker attachment is missing: ${attachmentPath}`,
      )
    }
    entries.push({ name: `attachments/${archiveNames.get(attachmentPath)}`, data: attachmentBytes })
  }

  await fs.mkdir(archiveDirectory, { recursive: true })
  await validateSqliteSnapshotBuffer(
    archiveSnapshotBytes,
    'Mission archive embedded SQLite snapshot',
    archiveDirectory,
  )
  const archiveBuffer = createZipArchive(entries)

  const archiveName = `${missionId}-${createdAt.replace(/:/g, '-')}.zip`
  const finalPath = path.join(archiveDirectory, archiveName)

  try {
    validateArchiveFile(archiveBuffer, missionId)
  } catch (error) {
    throw error
  }
  await writeFileDurably(finalPath, archiveBuffer)

  if (recordArchiveEvent) {
    try {
      db.transaction(() => {
        const currentMission = getMission(db, missionId)
        if (currentMission.status !== mission.status) {
          throw new Error('Mission state changed while the archive was being created; retry archive creation.')
        }
        const fence = db.prepare(`SELECT requested_at FROM mission_finalization_fences
          WHERE mission_id = ?`).get(missionId)
        if (fence?.requested_at !== directArchiveFenceToken) {
          throw new Error('Mission archive evidence fence changed; retry archive creation.')
        }
        appendEvent(db, missionId, 'mission_archived', {
          archive_path: finalPath,
          archive_kind: archiveEventContext.archive_kind ?? 'direct',
          ...(archiveEventContext.finalization_epoch === undefined
            ? {}
            : { finalization_epoch: archiveEventContext.finalization_epoch }),
          ...(archiveEventContext.replaces_archive_path === undefined
            ? {}
            : { replaces_archive_path: archiveEventContext.replaces_archive_path }),
        }, createdAt)
        db.prepare(`DELETE FROM mission_finalization_fences
          WHERE mission_id = ? AND requested_at = ?`).run(missionId, directArchiveFenceToken)
      })()
    } catch (error) {
      await fs.rm(finalPath, { force: true })
      throw error
    }
  }

  return { mission_id: missionId, archive_path: finalPath, created_at: createdAt }
}

/** Validates a SQLite snapshot and optional read-only mission-evidence assertions. */
async function validateSqliteSnapshotBuffer(
  snapshotBytes,
  label,
  workingDirectory,
  validateSnapshot = null,
) {
  const temporaryPath = path.join(workingDirectory, `.sqlite-integrity-${randomUUID()}.sqlite`)
  try {
    await fs.writeFile(temporaryPath, snapshotBytes)
    validateSqliteDatabaseFile(temporaryPath, label)
    if (validateSnapshot !== null) {
      const snapshotDb = new Database(temporaryPath, { readonly: true, fileMustExist: true })
      try {
        validateSnapshot(snapshotDb)
      } finally {
        snapshotDb.close()
      }
    }
  } finally {
    await removeSqliteFileSet(temporaryPath)
  }
}

function listMarkerAttachmentPaths(db, missionId) {
  const referencedPaths = all(
    db,
    `SELECT attachment_path FROM markers
      WHERE mission_id = ? AND attachment_path IS NOT NULL AND TRIM(attachment_path) != ''
      ORDER BY display_order ASC, created_at ASC`,
    missionId,
  ).map((row) => row.attachment_path)

  const versionRows = all(
    db,
    `SELECT state_json FROM mission_object_versions
      WHERE mission_id = ? AND object_type = 'marker'
      ORDER BY object_id ASC, version_sequence ASC`,
    missionId,
  )
  for (const row of versionRows) {
    let state
    try {
      state = JSON.parse(row.state_json)
    } catch {
      throw new Error('Mission archive cannot enumerate a corrupt marker version attachment.')
    }
    if (typeof state?.attachment_path === 'string' && state.attachment_path.trim() !== '') {
      referencedPaths.push(state.attachment_path)
    }
  }

  const ingestEvents = all(
    db,
    `SELECT details_json FROM mission_events
      WHERE mission_id = ? AND event_type = 'marker_attachment_ingested'
      ORDER BY timestamp ASC, rowid ASC`,
    missionId,
  )
  for (const event of ingestEvents) {
    let details
    try {
      details = JSON.parse(event.details_json)
    } catch {
      throw new Error('Mission archive cannot enumerate a corrupt attachment custody event.')
    }
    if (typeof details?.attachment_path === 'string' && details.attachment_path.trim() !== '') {
      referencedPaths.push(details.attachment_path)
    }
  }

  return [...new Set(referencedPaths.map((attachmentPath) => path.resolve(attachmentPath)))]
}

/** Keeps legacy archive names when unique and disambiguates basename collisions. */
function collisionSafeAttachmentArchiveNames(attachmentPaths) {
  const basenameCounts = new Map()
  for (const attachmentPath of attachmentPaths) {
    const basename = path.basename(attachmentPath)
    basenameCounts.set(basename, (basenameCounts.get(basename) ?? 0) + 1)
  }
  return new Map(attachmentPaths.map((attachmentPath) => {
    const basename = path.basename(attachmentPath)
    if (basenameCounts.get(basename) === 1) return [attachmentPath, basename]
    const pathIdentity = createHash('sha256').update(attachmentPath).digest('hex').slice(0, 12)
    return [attachmentPath, `${pathIdentity}-${basename}`]
  }))
}

/**
 * Verifies a freshly-built archive can be re-read, its CRCs match, the required entries
 * are present, the snapshot is non-empty, and the manifest/mission identify the mission —
 * the same guarantees the Rust reader checks. Surfaces corruption loudly before the
 * archive is committed via atomic rename.
 */
function validateArchiveFile(archiveBuffer, missionId) {
  const entries = readZipArchive(archiveBuffer)
  const manifestEntry = entries.get('manifest.json')
  if (manifestEntry === undefined) {
    throw new Error('Mission archive is missing manifest.json.')
  }
  const manifest = JSON.parse(manifestEntry.toString('utf8'))
  if (manifest.mission_id !== missionId) {
    throw new Error('Mission archive manifest does not match the requested mission.')
  }
  const missionEntry = entries.get('mission.json')
  if (missionEntry === undefined) {
    throw new Error('Mission archive is missing mission.json.')
  }
  const archivedMission = JSON.parse(missionEntry.toString('utf8'))
  if (archivedMission.id !== missionId) {
    throw new Error('Mission archive payload does not match the requested mission.')
  }
  const snapshotEntry = entries.get('mission-store.sqlite')
  if (snapshotEntry === undefined || snapshotEntry.length === 0) {
    throw new Error('Mission archive contains an empty mission-store.sqlite snapshot.')
  }
  return entries
}

/**
 * Reads the one still-open post-finalization correction authorization. A normal
 * first Finish has no such authorization and therefore remains read-only.
 */
function readActiveMissionCorrectionAuthorization(db, missionId, requirePreparedLegacyRead = false) {
  const finalized = readCurrentMissionFinalizationBoundary(db, { missionId, requirePreparedLegacyRead })
  if (finalized === null) return null
  let unlockEventId
  try {
    unlockEventId = deriveArchiveLifecycleEventId(finalized.archiveId, 'mission-unlocked')
  } catch {
    return null
  }
  const unlocked = db.prepare(`SELECT rowid AS event_rowid, id, mission_id,
      event_type, timestamp, details_json
    FROM mission_events WHERE id = ?`).get(unlockEventId)
  const unlockEventRowid = Number(unlocked?.event_rowid)
  if (unlocked?.id !== unlockEventId || unlocked.mission_id !== missionId
    || unlocked.event_type !== 'mission_unlocked'
    || !Number.isSafeInteger(unlockEventRowid)
    || unlockEventRowid <= finalized.eventRowid
    || typeof unlocked.timestamp !== 'string'
    || Number.isNaN(Date.parse(unlocked.timestamp))
    || new Date(unlocked.timestamp).toISOString() !== unlocked.timestamp) return null
  const unlockDetails = readEventDetails(unlocked.details_json)
  const authority = typeof unlockDetails.admin_name === 'string'
    ? unlockDetails.admin_name.trim()
    : ''
  const reason = typeof unlockDetails.reason === 'string' ? unlockDetails.reason.trim() : ''
  if (authority === '' || Buffer.byteLength(authority, 'utf8') > 200
    || reason === '' || Buffer.byteLength(reason, 'utf8') > MAX_CORRECTION_REASON_BYTES) {
    throw new Error('Mission correction authorization audit is invalid.')
  }
  return Object.freeze({
    authority,
    reason,
    finalizedEventRowid: finalized.eventRowid,
    previousArchiveId: finalized.archiveId,
    unlockEventId: unlocked.id,
    unlockEventRowid,
    unlockedAt: unlocked.timestamp,
  })
}

/** Reads one trusted observed file identity retained by custody reconciliation. */
function readObservedArchiveFileIdentity(value) {
  let parsed
  try {
    parsed = JSON.parse(value)
    return normalizeCustodyFileIdentity(parsed)
  } catch {
    const error = new Error('Mission correction predecessor custody identity is unavailable.')
    error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_INVALID'
    throw error
  }
}

/** Binds one re-finalization candidate to the exact archive protected by the active unlock. */
function readActiveArchiveSupplementCandidate(db, archiveRegistry, missionId, requirePreparedLegacyRead = false) {
  const authorization = readActiveMissionCorrectionAuthorization(db, missionId, requirePreparedLegacyRead)
  if (authorization === null) return null
  const missionArchives = archiveRegistry.listMissionArchives(missionId)
  const previous = authorization.previousArchiveId === null
    ? missionArchives.find((archive) => archive.status !== 'superseded')
    : missionArchives.find((archive) => archive.id === authorization.previousArchiveId)
  const containerVersion = Number(previous?.container_version)
  if (previous === undefined
    || previous.mission_id !== missionId
    || previous.status === 'superseded'
    || !['sealed', 'verified'].includes(previous.status)
    || ![1, 2].includes(containerVersion)
    || previous.availability !== 'present'
    || (containerVersion === 1 && previous.ciphertext_sha256 !== null)
    || (containerVersion === 2 && previous.ciphertext_sha256 === null)) {
    const error = new Error(
      'Mission correction predecessor archive is unavailable or no longer current.',
    )
    error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_INVALID'
    throw error
  }
  return Object.freeze({
    ...authorization,
    previousArchiveId: previous.id,
    previousArchiveContainerVersion: containerVersion,
    previousArchiveRelativePath: previous.relative_path,
    previousArchiveSha256: containerVersion === 2 ? previous.ciphertext_sha256 : null,
    previousArchiveFileIdentity: readObservedArchiveFileIdentity(
      previous.last_observed_file_identity,
    ),
  })
}

/** Returns whether two supplement candidates describe the same authority and predecessor. */
function sameArchiveSupplementCandidate(left, right) {
  if (left === null || right === null) return left === right
  const fields = [
    'authority',
    'reason',
    'finalizedEventRowid',
    'previousArchiveId',
    'previousArchiveContainerVersion',
    'previousArchiveRelativePath',
    'unlockEventId',
    'unlockEventRowid',
    'unlockedAt',
  ]
  if (fields.some((field) => left[field] !== right[field])) return false
  const identityKeys = [
    'changedTimeNanoseconds',
    'device',
    'inode',
    'linkCount',
    'modifiedTimeNanoseconds',
    'sizeBytes',
  ]
  return (left.previousArchiveContainerVersion !== 2
    || left.previousArchiveSha256 === right.previousArchiveSha256)
    && identityKeys.every((key) =>
      left.previousArchiveFileIdentity?.[key] === right.previousArchiveFileIdentity?.[key])
}

/** Rechecks the exact correction authority and predecessor after asynchronous work. */
function assertArchiveSupplementCandidateCurrent(db, archiveRegistry, missionId, expected, requirePreparedLegacyRead = false) {
  const current = readActiveArchiveSupplementCandidate(db, archiveRegistry, missionId, requirePreparedLegacyRead)
  if (!sameArchiveSupplementCandidate(current, expected)) {
    const error = new Error(
      'Mission correction predecessor or authorization changed during archive work.',
    )
    error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_CHANGED'
    throw error
  }
  return current
}

/** Runs and physically joins one optional worker operation. */
async function awaitOwnedArchiveOperation(operation) {
  try {
    return await operation
  } finally {
    await Promise.resolve(operation?.workerExited ?? operation).catch(() => undefined)
  }
}

/** Resolves a legacy predecessor to the SHA-256 of its exact pinned retained bytes. */
async function resolveArchiveSupplementContext(input) {
  let candidate = readActiveArchiveSupplementCandidate(
    input.db,
    input.archiveRegistry,
    input.missionId,
    input.requirePreparedLegacyRead === true,
  )
  if (candidate === null) return candidate
  if (candidate.previousArchiveContainerVersion === 2) {
    await input.archiveRegistry.reconcileArchiveAvailability({
      archiveId: candidate.previousArchiveId,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    candidate = readActiveArchiveSupplementCandidate(
      input.db,
      input.archiveRegistry,
      input.missionId,
      input.requirePreparedLegacyRead === true,
    )
    if (candidate === null || candidate.previousArchiveContainerVersion !== 2) {
      const error = new Error(
        'Mission correction predecessor changed during its exact custody reconciliation.',
      )
      error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_CHANGED'
      throw error
    }
    return candidate
  }
  const operation = input.archiveLegacyPredecessorHashRunner({
    ticket: {
      operationId: randomUUID(),
      archiveId: candidate.previousArchiveId,
      missionId: input.missionId,
      archiveDirectory: input.archiveDirectory,
      archiveRelativePath: candidate.previousArchiveRelativePath,
      expectedFileIdentity: candidate.previousArchiveFileIdentity,
    },
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const proof = input.awaitArchiveWorker === undefined
    ? await awaitOwnedArchiveOperation(operation)
    : await input.awaitArchiveWorker(operation)
  if (input.requirePreparedLegacyRead === true) {
    await prepareCurrentMissionFinalizationRead(input.db, {
      missionId: input.missionId,
      signal: input.signal,
    })
  }
  assertArchiveSupplementCandidateCurrent(
    input.db,
    input.archiveRegistry,
    input.missionId,
    candidate,
    input.requirePreparedLegacyRead === true,
  )
  return Object.freeze({
    ...candidate,
    previousArchiveSha256: proof.sha256,
    previousArchiveFileIdentity: proof.fileIdentity,
  })
}

/** Pins predecessor custody across one short durable main-store transition. */
function withPinnedArchiveSupplementPredecessor(supplement, archiveDirectory, callback) {
  if (supplement === null) {
    return callback(() => undefined)
  }
  return withPinnedCustodyFileIdentity({
    archiveDirectory,
    archiveRelativePath: supplement.previousArchiveRelativePath,
    expectedFileIdentity: supplement.previousArchiveFileIdentity,
  }, callback)
}

/** Refuses archive work on a restored mission whose photo or marker records contradict its history. */
function assertPhotoRecordsAgree(mission) {
  if (mission.storage_state !== 'photo_records_conflict') return
  const error = new Error(PHOTO_RECORDS_CONFLICT_GUIDANCE)
  error.code = PHOTO_RECORDS_CONFLICT
  throw error
}

/** Blocks finalization until the finished mission is wholly represented by live rows. */
function assertMissionFinalizationStorageLive(mission) {
  if (mission.storage_state === 'live') return
  assertPhotoRecordsAgree(mission)
  const error = new Error(
    'Archive & Lock is unavailable while live-store cleanup or archive recovery is unresolved. Open Review Archive Cleanup, resolve the blocked state, and retry.',
  )
  error.code = 'ARCHIVE_FINALIZATION_STORAGE_NOT_LIVE'
  throw error
}

async function finalizeMission(
  db,
  missionId,
  backupCoordinator,
  archiveDirectory,
  finalizeMissionFaultInjection = {},
  archiveFaultInjection = {},
  readArchiveFile = fs.readFile,
) {
  const mission = getMission(db, missionId)
  if (mission.status === 'finalized') {
    assertLegacyMissionObjectBackfillSettled(db)
    assertLegacyEventProvenanceReady(db, missionId)
    assertNoUnsettledGpxImportState(db, missionId)
    const finalizedEpoch = readLatestMissionFinalizedEpoch(db, missionId)
    let rejectedArchivePath = null
    let existingArchive = await readRecoverableFinalizeArchive(
      db,
      missionId,
      readArchiveFile,
      (archivePath) => {
        rejectedArchivePath ??= archivePath
      },
      true,
      finalizedEpoch,
    )
    if (existingArchive === null) {
      existingArchive = await createMissionArchive(
        db,
        missionId,
        backupCoordinator,
        archiveDirectory,
        true,
        archiveFaultInjection,
        {
          archive_kind: 'finalized_recovery',
          finalization_epoch: finalizedEpoch,
          ...(rejectedArchivePath === null
            ? {}
            : { replaces_archive_path: rejectedArchivePath }),
        },
      )
    }
    return db.transaction(() => {
      assertMissionUnlockEpoch(db, missionId, finalizedEpoch, {
        requireArchiveReviewable: false,
      })
      return { mission: getMission(db, missionId), archive: existingArchive }
    }).immediate()
  }
  if (mission.status !== 'finished') {
    throw new Error('Only finished missions can be finalized.')
  }
  assertMissionFinalizationStorageLive(mission)
  const resumedProtectedFinalization = db.transaction(() => {
    const currentMission = getMission(db, missionId)
    if (currentMission.status !== 'finished') {
      throw new Error('Only finished missions can be finalized.')
    }
    assertMissionFinalizationStorageLive(currentMission)
    assertLegacyMissionObjectBackfillSettled(db)
    assertLegacyEventProvenanceReady(db, missionId)
    assertNoUnsettledGpxImportState(db, missionId)
    const existingFence = db.prepare(`SELECT requested_at FROM mission_finalization_fences
      WHERE mission_id = ?`).get(missionId)
    if (existingFence !== undefined) return true
    const requestedAt = now()
    db.prepare(`INSERT INTO mission_finalization_fences (mission_id, requested_at)
      VALUES (?, ?)`).run(missionId, requestedAt)
    insertEvent(db, missionId, 'mission_finalize_requested', requestedAt, {
      resulting_status: 'finished',
    })
    return false
  })()

  let archive = resumedProtectedFinalization
    ? await readRecoverableFinalizeArchive(db, missionId, readArchiveFile)
    : null
  if (archive === null) {
    try {
      archive = await createMissionArchive(
        db,
        missionId,
        backupCoordinator,
        archiveDirectory,
        false,
        archiveFaultInjection,
      )
    } catch (error) {
      // This fence is a durable retry boundary; no backup/archive was admitted.
      if (isBackupShutdownCancellation(error)) throw error
      db.transaction(() => {
        appendEvent(db, missionId, 'mission_archive_failed', {
          resulting_status: 'finished',
          error: error instanceof Error ? error.message : String(error),
        })
        db.prepare('DELETE FROM mission_finalization_fences WHERE mission_id = ?')
          .run(missionId)
      })()
      throw error
    }

    appendEvent(db, missionId, 'mission_archive_succeeded', {
      resulting_status: 'finished',
      archive_path: archive.archive_path,
    })
  }

  if (finalizeMissionFaultInjection.afterArchiveSucceededEvent === true) {
    throw new Error('Injected finalize interruption after archive success.')
  }

  const transaction = db.transaction(() => {
    assertLegacyMissionObjectBackfillSettled(db)
    assertLegacyEventProvenanceReady(db, missionId)
    assertNoUnsettledGpxImportState(db, missionId)
    const currentMission = getMission(db, missionId)
    if (currentMission.status !== 'finished') {
      throw new Error('Mission finalization state changed before the archive could be sealed.')
    }
    assertMissionFinalizationStorageLive(currentMission)
    if (db.prepare(`SELECT 1 FROM mission_finalization_fences
      WHERE mission_id = ?`).get(missionId) === undefined) {
      throw new Error('Mission finalization evidence fence is missing; retry finalization.')
    }
    db.prepare('UPDATE missions SET status = ? WHERE id = ?').run('finalized', missionId)
    insertEvent(db, missionId, 'mission_finalized', now(), {
      resulting_status: 'finalized',
      archive_path: archive.archive_path,
    })
    db.prepare('DELETE FROM mission_finalization_fences WHERE mission_id = ?').run(missionId)
  })
  transaction()
  return { mission: getMission(db, missionId), archive }
}

/**
 * Finalizes one finished mission through the journalled SARARCH2 lifecycle.
 * The live store holds SQLite locks only for short identity/state transitions; snapshot,
 * encryption, publish, restore, and exhaustive verification remain worker-owned.
 */
async function finalizeMissionWithEncryptedArchive(input) {
  const {
    db,
    databasePath,
    missionId,
    archiveDirectory,
    archiveRegistry,
    archiveCustodyJournal,
    archiveCreateRunner,
    archiveVerifyRunner,
    archiveLegacyPredecessorHashRunner,
    awaitArchiveWorker,
    recoverArchiveVerificationPlaintext,
    signal,
    custody,
    faultInjection = {},
  } = input
  const initialMission = getMission(db, missionId)
  if (initialMission.status !== 'finished') {
    throw new Error('Only finished missions can be finalized.')
  }
  assertMissionFinalizationStorageLive(initialMission)
  const archiveId = randomUUID()
  const operationId = input.operationId ?? randomUUID()
  const requestedAt = now()
  const finalizationEventId = deriveArchiveLifecycleEventId(archiveId, 'mission-finalized')
  const supplementEventId = deriveArchiveLifecycleEventId(archiveId, 'supplement')
  const finalRelativePath = `${archiveId}.sararch`
  const temporaryRelativePath = `.staging/${operationId}/${archiveId}.sararch.tmp`
  const progress = createArchiveLifecycleProgressEmitter(input.onProgress)
  const requestIdentity = await withPreparedMissionFinalizationRead(db, { missionId, signal }, async () => {
    const resolvedSupplement = await resolveArchiveSupplementContext({
      db,
      archiveRegistry,
      missionId,
      archiveDirectory,
      archiveLegacyPredecessorHashRunner,
      awaitArchiveWorker,
      signal,
      requirePreparedLegacyRead: true,
    })

    return db.transaction(() => {
      const mission = getMission(db, missionId)
      if (mission.status !== 'finished') {
        throw new Error('Only finished missions can be finalized.')
      }
      assertMissionFinalizationStorageLive(mission)
      assertLegacyMissionObjectBackfillSettled(db)
      assertLegacyEventProvenanceReady(db, missionId)
      assertNoUnsettledGpxImportState(db, missionId, true)
      assertMissionFinalizationNotInProgress(db, missionId)
      const supplement = assertArchiveSupplementCandidateCurrent(
        db,
        archiveRegistry,
        missionId,
        resolvedSupplement,
        true,
      )
      const requestSupplement = supplement === null
        ? null
        : Object.freeze({
            ...resolvedSupplement,
            ...supplement,
            previousArchiveSha256: resolvedSupplement.previousArchiveSha256,
            previousArchiveFileIdentity: resolvedSupplement.previousArchiveFileIdentity,
          })
      const supplementSequence = requestSupplement === null
        ? null
        : Number(db.prepare(`SELECT COALESCE(MAX(supplement_sequence), 0) + 1 AS next_sequence
          FROM mission_archive_supplements WHERE mission_id = ?`).get(missionId).next_sequence)
      const cleanupMembershipGeneration = readArchiveCleanupMembershipGeneration(db, missionId)
      db.prepare(`INSERT INTO mission_finalization_fences (mission_id, requested_at)
        VALUES (?, ?)`).run(missionId, requestedAt)
      const requestEventId = insertEvent(
        db,
        missionId,
        'mission_finalize_requested',
        requestedAt,
        {
          resulting_status: 'finished',
          archive_id: archiveId,
          operation_id: operationId,
          archive_kind: 'finalized',
          archive_relative_path: finalRelativePath,
          cleanup_membership_generation: cleanupMembershipGeneration,
          protected_finalization_epoch: null,
          previous_archive_id: requestSupplement?.previousArchiveId ?? null,
          previous_archive_sha256: requestSupplement?.previousArchiveSha256 ?? null,
        },
      )
      const requestEventRowid = Number(db.prepare(`SELECT rowid FROM mission_events
        WHERE id = ?`).get(requestEventId)?.rowid)
      if (!Number.isSafeInteger(requestEventRowid) || requestEventRowid < 1) {
        throw new Error('Mission archive request event could not be pinned safely.')
      }
      archiveCustodyJournal.planBuildingWithinTransaction({
        archiveId,
        archiveKind: 'finalized',
        createdAt: requestedAt,
        fenceRequestedAt: requestedAt,
        finalRelativePath,
        missionId,
        operationId,
        previousArchiveId: requestSupplement?.previousArchiveId ?? null,
        previousArchiveSha256: requestSupplement?.previousArchiveSha256 ?? null,
        protectedFinalizationEpoch: null,
        requestEventId,
        requestEventRowid,
        temporaryRelativePath,
      })
      return Object.freeze({
        requestEventId,
        requestEventRowid,
        cleanupMembershipGeneration,
        supplement: requestSupplement,
        supplementSequence,
      })
    }).immediate()
  })

  if (faultInjection.afterRequestBeforeWorker === true) {
    const interruption = new Error('Simulated archive interruption after durable request.')
    interruption.code = 'ARCHIVE_SIMULATED_INTERRUPTION'
    interruption.preserveArchiveCustodyForRestart = true
    throw interruption
  }

  let registered = false
  try {
    const createRequest = Object.freeze({
      operationId,
      archiveId,
      databasePath,
      archiveDirectory,
      missionId,
      requestEventRowid: requestIdentity.requestEventRowid,
      fenceRequestedAt: requestedAt,
      requestEventId: requestIdentity.requestEventId,
      archiveKind: 'finalized',
      createdAt: requestedAt,
      schemaVersion: ARCHIVE_FORMAT_SCHEMA_VERSION,
      inventoryVersion: 1,
      previousArchiveId: requestIdentity.supplement?.previousArchiveId ?? null,
      previousArchiveSha256: requestIdentity.supplement?.previousArchiveSha256 ?? null,
      protectedFinalizationEpoch: null,
      passphrase: custody?.passphrase,
      recoveryCode: custody?.recoveryCode,
      finalizationProjection: Object.freeze({
        eventId: finalizationEventId,
        timestamp: requestedAt,
        recordedAt: requestedAt,
        archivePath: path.join(archiveDirectory, finalRelativePath),
        archiveRelativePath: finalRelativePath,
        cleanupMembershipGeneration: requestIdentity.cleanupMembershipGeneration,
        supplement: requestIdentity.supplement === null
          ? null
          : Object.freeze({
              eventId: supplementEventId,
              sequence: requestIdentity.supplementSequence,
              authority: requestIdentity.supplement.authority,
              reason: requestIdentity.supplement.reason,
              unlockEventId: requestIdentity.supplement.unlockEventId,
              unlockEventRowid: requestIdentity.supplement.unlockEventRowid,
              unlockedAt: requestIdentity.supplement.unlockedAt,
            }),
      }),
    })
    const creation = await awaitArchiveWorker(archiveCreateRunner({
      request: createRequest,
      signal,
      ...(input.onProgress === undefined
        ? {}
        : { onProgress: (update) => progress.forward('create', update) }),
    }))
    const receipt = Object.freeze({
      ciphertextSha256: creation.ciphertextSha256,
      containerVersion: creation.containerVersion,
      entryCount: creation.manifestSummary.entryCount,
      frameCount: creation.frameCount,
      headerSha256: creation.headerSha256,
      inventorySha256: creation.manifestSummary.inventorySha256,
      inventoryVersion: creation.inventoryVersion,
      kdfDurationMs: creation.kdfDurationMs,
      manifestSha256: creation.manifestSummary.manifestSha256,
      plaintextCleanupConfirmed: creation.plaintextSweepConfirmed,
      schemaVersion: creation.schemaVersion,
      sizeBytes: creation.sizeBytes,
      slots: creation.slots,
      tableCount: creation.manifestSummary.tableCount,
      temporaryFileIdentity: creation.temporaryFileIdentity,
    })
    progress.emit('create', 'publish', 'files', 0, 1, 'publishing-encrypted-archive')
    db.transaction(() => {
      assertEncryptedArchiveRequestStillCurrent(db, {
        missionId,
        requestedAt,
        requestEventId: requestIdentity.requestEventId,
        requestEventRowid: requestIdentity.requestEventRowid,
        archiveId,
        operationId,
        archiveKind: 'finalized',
        expectedMissionStatuses: ['finished'],
        protectedFinalizationEpoch: null,
        previousArchiveId: requestIdentity.supplement?.previousArchiveId ?? null,
        previousArchiveSha256: requestIdentity.supplement?.previousArchiveSha256 ?? null,
      })
      archiveCustodyJournal.recordPublishPrepared({
        expectedRevision: 1,
        observedAt: now(),
        operationId,
        receipt,
      })
    }).immediate()
    const publishResult = await archiveCustodyJournal.publishPrepared({
      expectedRevision: 2,
      operationId,
      signal,
    })
    progress.emit('create', 'publish', 'files', 1, 1, 'encrypted-archive-published')
    if (faultInjection.afterPublishBeforeSeal === true) {
      const interruption = new Error('Simulated archive interruption after durable publish.')
      interruption.code = 'ARCHIVE_SIMULATED_INTERRUPTION'
      interruption.preserveArchiveCustodyForRestart = true
      throw interruption
    }
    progress.emit('create', 'seal', 'files', 0, 1, 'sealing-archive-custody')
    await sealPublishedArchiveFromJournal({
      db,
      archiveDirectory,
      archiveRegistry,
      archiveCustodyJournal,
      operationId,
      expectedRevision: 2,
      publishResult,
      resolvedSupplement: requestIdentity.supplement,
      signal,
    })
    registered = true
    progress.emit('create', 'seal', 'files', 1, 1, 'archive-custody-sealed')

    const verificationTicket = archiveRegistry.issueVerificationTicket(archiveId)
    const verificationProof = await awaitArchiveWorker(archiveVerifyRunner({
      request: {
        ...verificationTicket,
        operationId,
        archiveDirectory,
        databasePath,
        passphrase: custody.passphrase,
        recoveryCode: custody.recoveryCode,
      },
      signal,
      ...(input.onProgress === undefined
        ? {}
        : { onProgress: (update) => progress.forward('verify', update) }),
    }))
    const verifiedArchive = commitArchiveVerificationIfEpochCurrent({
      db,
      archiveRegistry,
      archiveId,
      verificationProof,
    })
    progress.emit('verify', 'verified', 'phases', 1, 1, 'verification-committed')
    return {
      mission: getMission(db, missionId),
      archive: projectArchiveCustodyRow(verifiedArchive, archiveDirectory, db),
    }
  } catch (error) {
    if (error?.preserveArchiveCustodyForRestart === true) throw error
    if (registered) {
      await recoverArchiveVerificationPlaintext(error)
      const observedFailureCode = stableArchiveFailureCode(error, 'ARCHIVE_VERIFY_FAILED')
      const failureCode = observedFailureCode === 'ARCHIVE_CANCELLED'
        ? 'ARCHIVE_VERIFY_CANCELLED'
        : observedFailureCode.startsWith('ARCHIVE_VERIFY_')
          ? observedFailureCode
          : 'ARCHIVE_VERIFY_FAILED'
      let auditFailure = null
      try {
        if (faultInjection.failVerificationFailureAudit === true) {
          const injected = new Error('Injected post-seal verification-failure audit write failure.')
          injected.code = 'SQLITE_FULL'
          throw injected
        }
        appendEvent(db, missionId, 'mission_archive_verification_failed_v2', {
          archive_id: archiveId,
          resulting_status: getMission(db, missionId).status,
          error_code: failureCode,
        })
      } catch (auditError) {
        auditFailure = auditError
      }
      if (auditFailure !== null) {
        const auditTerminal = new Error(
          'Mission archive verification failed after seal and its failure audit could not be written.',
        )
        auditTerminal.code = 'ARCHIVE_VERIFY_AUDIT_FAILED'
        auditTerminal.cause = new AggregateError(
          [error, auditFailure],
          'Verification and its post-seal failure audit both failed.',
        )
        throw auditTerminal
      }
      if (error?.code === failureCode) throw error
      const failure = new Error(
        failureCode === 'ARCHIVE_VERIFY_CANCELLED'
          ? 'Mission archive verification was cancelled after archive custody was sealed.'
          : 'Mission archive verification failed after archive custody was sealed.',
      )
      failure.code = failureCode
      failure.cause = error
      throw failure
    }
    let settlement
    try {
      settlement = await archiveCustodyJournal.reconcileActive({}, (terminal) => {
        if (terminal.operationId !== operationId || terminal.archiveId !== archiveId
          || terminal.missionId !== missionId || terminal.fenceRequestedAt !== requestedAt
          || terminal.requestEventId !== requestIdentity.requestEventId
          || terminal.requestEventRowid !== requestIdentity.requestEventRowid) {
          throw new Error('Mission archive request changed before failure settlement.')
        }
        recordArchiveFailureWithinTransaction(db, terminal, stableArchiveFailureCode(
          error, 'ARCHIVE_CREATE_FAILED',
        ))
      })
      if (settlement === null || settlement.state === 'registered') {
        throw new Error('Missing or registered archive cannot settle as a failed request.')
      }
    } catch (settlementError) {
      const failure = new Error(
        'Mission archive creation stopped and custody recovery requires review before retrying.',
      )
      failure.code = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
      failure.firstFailureCode = stableArchiveFailureCode(error, 'ARCHIVE_CREATE_FAILED')
      failure.cause = new AggregateError([error, settlementError], 'Archive creation and its recovery both failed.')
      throw failure
    }
    if (settlement?.state === 'conflict') {
      const failure = new Error(
        'Mission archive custody conflict requires explicit review before retrying.',
      )
      failure.code = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
      failure.firstFailureCode = stableArchiveFailureCode(error, 'ARCHIVE_CREATE_FAILED')
      failure.cause = error
      throw failure
    }
    throw error
  }
}

/** Re-sequences the full archive lifecycle and prevents worker completion from overstating custody. */
function createArchiveLifecycleProgressEmitter(onProgress) {
  const sequences = { create: 0, verify: 0 }
  const dispatch = (kind, update) => {
    if (onProgress === undefined) return
    sequences[kind] += 1
    deliverArchiveProgressBestEffort(
      onProgress,
      kind,
      Object.freeze({
        ...update,
        sequence: sequences[kind],
      }),
    )
  }
  return Object.freeze({
    forward(kind, update) {
      dispatch(kind, {
        ...update,
        phase: update.phase === 'complete'
          ? (kind === 'create' ? 'staged' : 'proof')
          : update.phase,
      })
    },
    emit(kind, phase, unit, completed, total, detail) {
      dispatch(kind, { phase, unit, completed, total, detail })
    },
  })
}

/** Keeps a best-effort UI progress observer outside every durable archive outcome. */
function deliverArchiveProgressBestEffort(observer, ...args) {
  try {
    const pending = observer(...args)
    if (pending !== null && typeof pending === 'object'
      && typeof pending.catch === 'function') {
      void pending.catch(() => undefined)
    }
  } catch {}
}

/** Resumes or safely settles the one durable pre-registration custody operation after restart. */
async function recoverInterruptedArchiveCustody(input) {
  const active = input.archiveCustodyJournal.readActive()
  if (active === null) return recoverSettledArchiveFence(input.db, input.archiveCustodyJournal)
  if (input.signal?.aborted === true) {
    const error = new Error('Archive custody recovery was cancelled.')
    error.name = 'AbortError'
    error.code = 'ARCHIVE_CANCELLED'
    throw error
  }

  const registered = input.db.prepare(`SELECT id FROM mission_archives WHERE id = ?`)
    .get(active.archiveId)
  if (registered !== undefined) {
    const settlement = await input.archiveCustodyJournal.reconcileActive({
      signal: input.signal,
    })
    if (settlement?.state !== 'registered') {
      const error = new Error('Registered archive custody disagrees with its active journal.')
      error.code = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
      throw error
    }
    return input.archiveRegistry.getArchive(active.archiveId)
  }

  let recoveryError = null
  if (active.state === 'publish_prepared') {
    try {
      const resolvedSupplement = active.archiveKind === 'finalized'
        ? await withPreparedMissionFinalizationRead(input.db, {
            missionId: active.missionId,
            signal: input.signal,
          }, () => resolveArchiveSupplementContext({
            db: input.db,
            archiveRegistry: input.archiveRegistry,
            missionId: active.missionId,
            archiveDirectory: input.archiveDirectory,
            archiveLegacyPredecessorHashRunner: input.archiveLegacyPredecessorHashRunner,
            signal: input.signal,
            requirePreparedLegacyRead: true,
          }))
        : null
      if ((resolvedSupplement?.previousArchiveId ?? null) !== active.previousArchiveId
        || (resolvedSupplement?.previousArchiveSha256 ?? null)
          !== active.previousArchiveSha256) {
        const error = new Error(
          'Interrupted mission archive predecessor changed before custody recovery.',
        )
        error.code = 'ARCHIVE_SUPPLEMENT_PREDECESSOR_CHANGED'
        throw error
      }
      const publishResult = await input.archiveCustodyJournal.publishPrepared({
        expectedRevision: active.revision,
        operationId: active.operationId,
        signal: input.signal,
      })
      return await sealPublishedArchiveFromJournal({
        db: input.db,
        archiveDirectory: input.archiveDirectory,
        archiveRegistry: input.archiveRegistry,
        archiveCustodyJournal: input.archiveCustodyJournal,
        operationId: active.operationId,
        expectedRevision: active.revision,
        publishResult,
        resolvedSupplement,
        signal: input.signal,
      })
    } catch (error) {
      if (input.signal?.aborted === true || error?.code === 'ARCHIVE_CANCELLED') throw error
      recoveryError = error
    }
  }

  const settlement = await input.archiveCustodyJournal.reconcileActive({
    signal: input.signal,
  }, (terminal) => {
    if (terminal.operationId !== active.operationId) {
      throw new Error('Interrupted archive operation changed during recovery.')
    }
    recordArchiveFailureWithinTransaction(input.db, terminal, stableArchiveFailureCode(
      recoveryError, 'ARCHIVE_CREATE_INTERRUPTED',
    ))
  })
  if (settlement === null) return null
  if (settlement.state === 'registered') {
    return input.archiveRegistry.getArchive(active.archiveId)
  }
  if (settlement.state === 'conflict') {
    const error = new Error('Archive custody conflict requires explicit review.')
    error.code = 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
    throw error
  }
  return settlement
}

/** Records why one earlier version's lock could go, and settles the request it was holding. */
function recordArchiveLockReleaseWithinTransaction(db, terminal) {
  // The old lock never recorded why its archive stopped, so no cancellation is claimed.
  recordArchiveFailureWithinTransaction(db, terminal, 'ARCHIVE_CREATE_INTERRUPTED')
  appendEvent(db, terminal.missionId, 'mission_archive_lock_released', {
    archive_id: terminal.archiveId,
    operation_id: terminal.operationId,
    released_error_code: terminal.lastErrorCode,
    custody_outcome: terminal.state,
  })
}

/** Older stores could commit a terminal failure while leaving its exact fence behind. */
function recoverSettledArchiveFence(db, journal) {
  return db.transaction(() => {
    if (journal.readActive() !== null || journal.hasBlockingConflict()) return null
    const fences = db.prepare('SELECT mission_id, requested_at FROM mission_finalization_fences LIMIT 2').all()
    if (fences.length !== 1) return null
    const [fence] = fences
    const requests = readFencedArchiveRequests(db, fence.mission_id, fence.requested_at)
    if (requests.length !== 1) return null
    const details = readEventDetails(requests[0].details_json)
    if (!isJournalArchiveRequest(details)) return null
    const terminal = journal.readTerminal(details.operation_id)
    if (terminal === null || terminal.operationId !== details.operation_id
      || terminal.missionId !== fence.mission_id || terminal.fenceRequestedAt !== fence.requested_at
      || terminal.requestEventId !== requests[0].id) return null
    recordArchiveFailureWithinTransaction(db, terminal, 'ARCHIVE_CREATE_INTERRUPTED')
    return terminal
  }).immediate()
}

/** Match both request kinds before treating a timestamp as a unique fence owner. */
function readFencedArchiveRequests(db, missionId, requestedAt) {
  return db.prepare(`SELECT id, event_type, details_json FROM mission_events
    WHERE mission_id = ? AND timestamp = ?
      AND event_type IN ('mission_archive_requested', 'mission_finalize_requested') LIMIT 2`)
    .all(missionId, requestedAt)
}

/** Successful legacy writes can precede registry backfill. Ignore read-only and denied operations. */
function hasLaterArchiveTransition(db, missionId, requestEventRowid) {
  // Select later lifecycle events by rowid to avoid scanning the full mission history.
  return db.prepare(`SELECT 1 FROM mission_events WHERE +mission_id = ? AND rowid > ?
    AND event_type IN ('mission_archive_requested', 'mission_finalize_requested',
      'mission_archive_failed', 'mission_archive_succeeded', 'mission_archived',
      'mission_archive_sealed_v2', 'mission_archive_supplement_recorded',
      'mission_archive_verified_v2', 'mission_archive_verification_failed_v2',
      'mission_finalized', 'mission_unlocked') LIMIT 1`).get(missionId, requestEventRowid) !== undefined
}

/** A safe failure releases only its own request. It never authorizes sealing or cleanup. */
function recordArchiveFailureWithinTransaction(db, terminal, errorCode) {
  if (!db.inTransaction || !['staging_removed', 'quarantined', 'staging_retained', 'missing'].includes(terminal.state)
    || readFencedArchiveRequests(db, terminal.missionId, terminal.fenceRequestedAt).length !== 1
    || hasOtherArchiveCustodyClaim(db, terminal.requestEventId, terminal.missionId, terminal.fenceRequestedAt, terminal)
    || db.prepare(`SELECT 1 FROM mission_archives
      WHERE id = ? OR creation_operation_id = ? OR relative_path = ? OR request_event_id = ?`)
      .get(terminal.archiveId, terminal.operationId, terminal.finalRelativePath, terminal.requestEventId)
    || hasLaterArchiveTransition(db, terminal.missionId, terminal.requestEventRowid)) {
    throw new Error('Archive failure does not have an unambiguous unregistered request.')
  }
  const expectedMissionStatuses = terminal.archiveKind === 'finalized'
    ? ['finished']
    : terminal.archiveKind === 'finalized_recovery'
      ? ['finalized']
      : ['finished', 'finalized']
  const details = assertEncryptedArchiveRequestIdentity(db, {
    missionId: terminal.missionId,
    requestedAt: terminal.fenceRequestedAt,
    requestEventId: terminal.requestEventId,
    requestEventRowid: terminal.requestEventRowid,
    archiveId: terminal.archiveId,
    operationId: terminal.operationId,
    archiveKind: terminal.archiveKind,
    expectedMissionStatuses,
    protectedFinalizationEpoch: terminal.protectedFinalizationEpoch,
    previousArchiveId: terminal.previousArchiveId,
    previousArchiveSha256: terminal.previousArchiveSha256,
  })
  const mission = getMission(db, terminal.missionId)
  if (details.resulting_status !== mission.status
    || (terminal.protectedFinalizationEpoch !== null
      && (mission.status !== 'finalized'
        || readLatestMissionFinalizedEpoch(db, terminal.missionId) !== terminal.protectedFinalizationEpoch))) {
    throw new Error('Archive request no longer matches the protected mission state.')
  }
  appendEvent(db, terminal.missionId, 'mission_archive_failed', {
    archive_id: terminal.archiveId,
    operation_id: terminal.operationId,
    archive_kind: terminal.archiveKind,
    protected_finalization_epoch: terminal.protectedFinalizationEpoch,
    resulting_status: mission.status,
    custody_outcome: terminal.state,
    error_code: errorCode,
  })
  const removed = db.prepare(`DELETE FROM mission_finalization_fences
    WHERE mission_id = ? AND requested_at = ?`)
    .run(terminal.missionId, terminal.fenceRequestedAt)
  if (removed.changes !== 1) {
    throw new Error('Interrupted archive fence changed before safe settlement.')
  }
}

/** Commits one published archive, lifecycle transition, exact fence removal, and journal settlement. */
async function sealPublishedArchiveFromJournal(input) {
  const active = input.archiveCustodyJournal.readActive()
  if (active === null) throw new Error('Mission archive custody journal disappeared before sealing.')
  return withPreparedMissionFinalizationRead(input.db, {
    missionId: active.missionId,
    signal: input.signal,
  }, () => sealPublishedArchiveFromPreparedJournal(input))
}

/** Seals custody synchronously only while its prepared history remains current. */
function sealPublishedArchiveFromPreparedJournal(input) {
  const active = input.archiveCustodyJournal.readActive()
  if (active?.operationId !== input.operationId
    || active.revision !== input.expectedRevision
    || active.state !== 'publish_prepared'
    || active.receipt === null) {
    throw new Error('Mission archive custody journal changed before sealing.')
  }
  assertPublishedIdentityMatchesReceipt(input.publishResult?.targetIdentity, active.receipt)
  const mission = getMission(input.db, active.missionId)
  const expectedMissionStatuses = active.archiveKind === 'finalized'
    ? ['finished']
    : active.archiveKind === 'finalized_recovery'
      ? ['finalized']
      : ['finished', 'finalized']
  if (!expectedMissionStatuses.includes(mission.status)) {
    throw new Error('Mission state changed while the encrypted archive was being sealed.')
  }
  if (active.archiveKind === 'finalized') {
    assertMissionFinalizationStorageLive(mission)
  }
  assertLegacyMissionObjectBackfillSettled(input.db)
  assertLegacyEventProvenanceReady(input.db, active.missionId)
  assertNoUnsettledGpxImportState(input.db, active.missionId, true)
  if (active.protectedFinalizationEpoch !== null) {
    if (mission.status !== 'finalized'
      || readLatestMissionFinalizedEpoch(input.db, active.missionId)
        !== active.protectedFinalizationEpoch) {
      throw new Error('Mission finalization epoch changed before archive sealing.')
    }
  }
  const resolvedSupplement = active.archiveKind === 'finalized'
    ? input.resolvedSupplement ?? null
    : null
  const currentSupplement = active.archiveKind === 'finalized'
    ? assertArchiveSupplementCandidateCurrent(
        input.db,
        input.archiveRegistry,
        active.missionId,
        resolvedSupplement,
        true,
      )
    : null
  if ((resolvedSupplement?.previousArchiveId ?? null) !== active.previousArchiveId
    || (resolvedSupplement?.previousArchiveSha256 ?? null)
      !== active.previousArchiveSha256
    || (currentSupplement?.previousArchiveId ?? null) !== active.previousArchiveId) {
    throw new Error('Mission archive correction authorization changed before archive sealing.')
  }
  if (active.previousArchiveId !== null) {
    const previous = input.archiveRegistry.getArchive(active.previousArchiveId)
    const previousContainerVersion = Number(previous.container_version)
    if (previous.mission_id !== active.missionId
      || ![1, 2].includes(previousContainerVersion)
      || (previousContainerVersion === 1 && previous.ciphertext_sha256 !== null)
      || (previousContainerVersion === 2
        && previous.ciphertext_sha256 !== active.previousArchiveSha256)
      || resolvedSupplement?.previousArchiveContainerVersion !== previousContainerVersion) {
      throw new Error('Mission archive predecessor changed before archive sealing.')
    }
  } else if (active.previousArchiveSha256 !== null) {
    throw new Error('Mission archive predecessor identity is incomplete.')
  }

  const registeredAt = now()
  return withPinnedArchiveSupplementPredecessor(
    resolvedSupplement,
    input.archiveDirectory,
    (assertPredecessorUnchanged) => input.db.transaction(() => {
    assertPredecessorUnchanged()
    assertArchiveSupplementCandidateCurrent(
      input.db,
      input.archiveRegistry,
      active.missionId,
      resolvedSupplement,
      true,
    )
    const cleanupMembershipGeneration = assertEncryptedArchiveRequestStillCurrent(input.db, {
      missionId: active.missionId,
      requestedAt: active.fenceRequestedAt,
      requestEventId: active.requestEventId,
      requestEventRowid: active.requestEventRowid,
      archiveId: active.archiveId,
      operationId: active.operationId,
      archiveKind: active.archiveKind,
      expectedMissionStatuses,
      protectedFinalizationEpoch: active.protectedFinalizationEpoch,
      previousArchiveId: active.previousArchiveId,
      previousArchiveSha256: active.previousArchiveSha256,
    })
    const current = input.archiveCustodyJournal.readActive()
    if (current?.operationId !== active.operationId
      || current.revision !== input.expectedRevision
      || current.state !== 'publish_prepared') {
      throw new Error('Mission archive custody journal changed inside the seal transaction.')
    }
    assertPredecessorUnchanged()
    const receipt = current.receipt
    const resultingStatus = current.archiveKind === 'finalized'
      ? 'finalized'
      : getMission(input.db, current.missionId).status
    const sealedEventId = insertEvent(
      input.db,
      current.missionId,
      'mission_archive_sealed_v2',
      current.createdAt,
      {
        archive_id: current.archiveId,
        request_event_rowid: current.requestEventRowid,
        request_event_id: current.requestEventId,
        creation_operation_id: current.operationId,
        protected_finalization_epoch: current.protectedFinalizationEpoch,
        relative_path: current.finalRelativePath,
        ciphertext_sha256: receipt.ciphertextSha256,
        size_bytes: receipt.sizeBytes,
        frame_count: receipt.frameCount,
        header_sha256: receipt.headerSha256,
        manifest_sha256: receipt.manifestSha256,
        entry_count: receipt.entryCount,
        table_count: receipt.tableCount,
        inventory_sha256: receipt.inventorySha256,
        publish_file_identity: input.publishResult.targetIdentity,
        resulting_status: resultingStatus,
      },
    )
    const archive = input.archiveRegistry.registerSealedArchive({
      id: current.archiveId,
      missionId: current.missionId,
      requestEventRowid: current.requestEventRowid,
      requestEventId: current.requestEventId,
      creationOperationId: current.operationId,
      protectedFinalizationEpoch: current.protectedFinalizationEpoch,
      archiveKind: current.archiveKind,
      containerVersion: receipt.containerVersion,
      relativePath: current.finalRelativePath,
      ciphertextSha256: receipt.ciphertextSha256,
      sizeBytes: receipt.sizeBytes,
      createdAt: current.createdAt,
      sealedEventId,
      frameCount: receipt.frameCount,
      headerSha256: receipt.headerSha256,
      manifestSha256: receipt.manifestSha256,
      entryCount: receipt.entryCount,
      tableCount: receipt.tableCount,
      previousArchiveId: current.previousArchiveId,
      slots: receipt.slots,
    })
    if (current.archiveKind === 'finalized') {
      if (resolvedSupplement !== null) {
        const supplementSequence = Number(input.db.prepare(`SELECT
            COALESCE(MAX(supplement_sequence), 0) + 1 AS next_sequence
          FROM mission_archive_supplements WHERE mission_id = ?`)
          .get(current.missionId).next_sequence)
        const supplementEventId = deriveArchiveLifecycleEventId(current.archiveId, 'supplement')
        insertEventWithId(
          input.db,
          supplementEventId,
          current.missionId,
          'mission_archive_supplement_recorded',
          current.fenceRequestedAt,
          {
            archive_id: current.archiveId,
            previous_archive_id: resolvedSupplement.previousArchiveId,
            supplement_sequence: supplementSequence,
            authority: resolvedSupplement.authority,
            reason: resolvedSupplement.reason,
            resulting_status: 'finalized',
            unlock_event_id: resolvedSupplement.unlockEventId,
            unlock_event_rowid: resolvedSupplement.unlockEventRowid,
            unlocked_at: resolvedSupplement.unlockedAt,
          },
          current.fenceRequestedAt,
        )
        input.archiveRegistry.recordSupplement({
          id: randomUUID(),
          missionId: current.missionId,
          archiveId: current.archiveId,
          previousArchiveId: resolvedSupplement.previousArchiveId,
          supplementSequence,
          authority: resolvedSupplement.authority,
          reason: resolvedSupplement.reason,
          createdAt: current.fenceRequestedAt,
          auditEventId: supplementEventId,
        })
      }
      input.db.prepare('UPDATE missions SET status = ? WHERE id = ?')
        .run('finalized', current.missionId)
      insertEventWithId(input.db, deriveArchiveLifecycleEventId(current.archiveId, 'mission-finalized'), current.missionId, 'mission_finalized', current.fenceRequestedAt, {
        resulting_status: 'finalized',
        archive_id: current.archiveId,
        archive_path: path.join(input.archiveDirectory, current.finalRelativePath),
        archive_relative_path: current.finalRelativePath,
        cleanup_membership_generation: cleanupMembershipGeneration,
        container_version: 2,
      }, current.fenceRequestedAt)
    }
    const removed = input.db.prepare(`DELETE FROM mission_finalization_fences
      WHERE mission_id = ? AND requested_at = ?`)
      .run(current.missionId, current.fenceRequestedAt)
    if (removed.changes !== 1) {
      throw new Error('Mission finalization evidence fence changed before sealing.')
    }
    input.archiveCustodyJournal.completeRegisteredWithinTransaction({
      expectedRevision: input.expectedRevision,
      operationId: current.operationId,
      registeredAt,
    })
    return archive
    }).immediate(),
  )
}

/** Requires the published target to be the exact staged inode covered by the creation receipt. */
function assertPublishedIdentityMatchesReceipt(targetIdentity, receipt) {
  const source = receipt.temporaryFileIdentity
  let changedTimeDidNotRegress = false
  try {
    changedTimeDidNotRegress = BigInt(targetIdentity?.changedTimeNanoseconds ?? '-1')
      >= BigInt(source.changedTimeNanoseconds)
  } catch {}
  if (targetIdentity === null || typeof targetIdentity !== 'object'
    || targetIdentity.device !== source.device
    || targetIdentity.inode !== source.inode
    || targetIdentity.modifiedTimeNanoseconds !== source.modifiedTimeNanoseconds
    || targetIdentity.sizeBytes !== source.sizeBytes
    || targetIdentity.linkCount !== 1
    || !changedTimeDidNotRegress) {
    throw new Error('Published mission archive identity differs from its staged creation receipt.')
  }
}

/** Revalidates all immutable request and PR5 fence identities before a custody transition. */
function assertEncryptedArchiveRequestStillCurrent(db, input) {
  const details = assertEncryptedArchiveRequestIdentity(db, input)
  return assertArchiveCleanupMembershipGeneration(db, {
    missionId: input.missionId,
    expectedGeneration: details.cleanup_membership_generation,
  })
}

/** Late telemetry can invalidate sealing without changing ownership of a failed request. */
function assertEncryptedArchiveRequestIdentity(db, input) {
  const mission = getMission(db, input.missionId)
  if (!input.expectedMissionStatuses.includes(mission.status)) {
    throw new Error('Mission state changed while the encrypted archive was being created.')
  }
  if (input.archiveKind === 'finalized') {
    assertMissionFinalizationStorageLive(mission)
  }
  const fence = db.prepare(`SELECT requested_at FROM mission_finalization_fences
    WHERE mission_id = ?`).get(input.missionId)
  const details = readExactArchiveRequestDetails(db, input)
  if (fence?.requested_at !== input.requestedAt || details === null) {
    throw new Error('Mission archive request or evidence fence changed before custody transition.')
  }
  return details
}

/** Projects one registry row for the application API without exposing custody internals. */
function projectArchiveRegistryRow(row, archiveDirectory) {
  return Object.freeze({
    ...row,
    archive_path: path.join(archiveDirectory, row.relative_path),
  })
}

/** Projects one bounded operator-facing custody row without stored proof blobs. */
function projectArchiveCustodyRow(row, archiveDirectory, db) {
  const revision = row.revision_sequence === undefined
    ? db.prepare(`SELECT
        CASE WHEN predecessor.container_version = 1
          THEN json_extract(request.details_json, '$.previous_archive_sha256')
          ELSE predecessor.ciphertext_sha256 END AS previous_archive_sha256,
        json_extract(request.details_json, '$.previous_archive_id')
          AS request_previous_archive_id,
        CASE WHEN supplement.supplement_sequence IS NULL
          THEN 1 ELSE supplement.supplement_sequence + 1 END AS revision_sequence,
        COALESCE(totals.supplement_count, 0) + 1 AS revision_count,
        supplement.authority AS supplement_authority,
        supplement.reason AS supplement_reason,
        supplement.created_at AS supplement_created_at
      FROM mission_archives AS archives
      LEFT JOIN mission_archives AS predecessor
        ON predecessor.id = archives.previous_archive_id
      LEFT JOIN mission_events AS request
        ON request.rowid = archives.request_event_rowid
      LEFT JOIN mission_archive_supplements AS supplement
        ON supplement.archive_id = archives.id
      LEFT JOIN (
        SELECT mission_id, COUNT(*) AS supplement_count
        FROM mission_archive_supplements GROUP BY mission_id
      ) AS totals ON totals.mission_id = archives.mission_id
      WHERE archives.id = ?`).get(row.id)
    : row
  const revisionSequence = Number(revision?.revision_sequence)
  const revisionCount = Number(revision?.revision_count)
  if (!Number.isSafeInteger(revisionSequence) || revisionSequence < 1
    || !Number.isSafeInteger(revisionCount) || revisionCount < revisionSequence
    || (row.previous_archive_id === null
      ? revision?.request_previous_archive_id !== null
      : revision?.request_previous_archive_id !== row.previous_archive_id)
    || (revision?.previous_archive_sha256 !== null
      && (typeof revision?.previous_archive_sha256 !== 'string'
        || !/^[0-9a-f]{64}$/u.test(revision.previous_archive_sha256)))
    || (revisionSequence === 1 && (
      revision?.supplement_authority !== null
      || revision?.supplement_reason !== null
      || revision?.supplement_created_at !== null
    ))
    || (revisionSequence > 1 && (
      typeof revision?.supplement_authority !== 'string'
      || revision.supplement_authority.trim() === ''
      || typeof revision?.supplement_reason !== 'string'
      || revision.supplement_reason.trim() === ''
      || typeof revision?.supplement_created_at !== 'string'
      || Number.isNaN(Date.parse(revision.supplement_created_at))
    ))) {
    throw new Error('Mission archive revision chain is corrupt.')
  }
  let slots
  try {
    slots = JSON.parse(row.slots_json)
  } catch {
    throw new Error('Mission archive slot inventory is corrupt.')
  }
  if (!Array.isArray(slots) || slots.length > 3) {
    throw new Error('Mission archive slot inventory is corrupt.')
  }
  return Object.freeze({
    id: row.id,
    mission_id: row.mission_id,
    request_event_rowid: Number(row.request_event_rowid),
    protected_finalization_epoch: row.protected_finalization_epoch === null
      ? null
      : Number(row.protected_finalization_epoch),
    archive_kind: row.archive_kind,
    container_version: Number(row.container_version),
    relative_path: row.relative_path,
    archive_path: path.join(archiveDirectory, row.relative_path),
    ciphertext_sha256: row.ciphertext_sha256,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    created_at: row.created_at,
    verified_at: row.verified_at,
    previous_archive_id: row.previous_archive_id,
    previous_archive_sha256: revision.previous_archive_sha256,
    revision_sequence: revisionSequence,
    revision_count: revisionCount,
    supplement_authority: revision.supplement_authority,
    supplement_reason: revision.supplement_reason,
    supplement_created_at: revision.supplement_created_at,
    status: row.status,
    availability: row.availability,
    availability_reason: row.availability_reason,
    slots: Object.freeze(slots.map((slot) => Object.freeze({
      slotId: slot.slotId,
      slotType: slot.slotType,
    }))),
    last_non_machine_unwrap_at: row.last_non_machine_unwrap_at,
  })
}

/** Validates an optional trusted archive operation context. */
function normalizeArchiveOperationContext(input) {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'onProgress,operationId'
    || typeof input.onProgress !== 'function') {
    throw new Error('Mission archive operation context is invalid.')
  }
  return Object.freeze({
    operationId: normalizeArchiveOperationId(input.operationId),
    onProgress: input.onProgress,
  })
}

/** Validates the non-secret mission/archive pair shared by cleanup query and resume. */
function normalizeMissionCleanupResumeInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'archiveId,missionId'
    || typeof input.archiveId !== 'string' || input.archiveId.length < 1
    || Buffer.byteLength(input.archiveId, 'utf8') > 200
    || typeof input.missionId !== 'string' || input.missionId.length < 1
    || Buffer.byteLength(input.missionId, 'utf8') > 200
    || /[\u0000-\u001f\u007f]/u.test(input.archiveId)
    || /[\u0000-\u001f\u007f]/u.test(input.missionId)) {
    throw new Error('Mission cleanup identity is invalid.')
  }
  return Object.freeze({ archiveId: input.archiveId, missionId: input.missionId })
}

/** Validates one bounded non-machine cleanup credential without retaining a copy. */
function normalizeMissionCleanupStartInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'archiveId,missionId,secret,slotType') {
    throw new Error('Mission cleanup request is invalid.')
  }
  const identity = normalizeMissionCleanupResumeInput({
    archiveId: input.archiveId,
    missionId: input.missionId,
  })
  if (!['passphrase', 'recovery'].includes(input.slotType)
    || typeof input.secret !== 'string'
    || Buffer.byteLength(input.secret, 'utf8') < 1
    || Buffer.byteLength(input.secret, 'utf8') > 1_024
    || /[\u0000-\u001f\u007f]/u.test(input.secret)) {
    throw new Error('Mission cleanup credential is invalid.')
  }
  return Object.freeze({ ...identity, slotType: input.slotType })
}

/** Validates the main-owned review-state snapshot used by an eligibility read. */
function normalizeArchiveCleanupEligibilityContext(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).join(',') !== 'reviewActivity'
    || typeof input.reviewActivity !== 'boolean') {
    throw new Error('Mission cleanup eligibility context is invalid.')
  }
  return Object.freeze({ reviewActivity: input.reviewActivity })
}

/** Validates the main-owned cleanup operation identity, progress sink and review lease state. */
function normalizeArchiveCleanupOperationContext(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'onProgress,operationId,reviewActivity'
    || typeof input.onProgress !== 'function'
    || typeof input.reviewActivity !== 'boolean'
    || typeof input.operationId !== 'string'
    || !ARCHIVE_UUID_V4.test(input.operationId)) {
    throw new Error('Mission cleanup operation context is invalid.')
  }
  return Object.freeze({
    operationId: input.operationId,
    onProgress: input.onProgress,
    reviewActivity: input.reviewActivity,
  })
}

/** Projects a registry-issued review ticket into the closed credential worker request. */
function createArchiveCleanupCredentialRequest({
  ticket,
  archiveDirectory,
  operationId,
  slotType,
}) {
  return Object.freeze({
    archiveId: ticket.archiveId,
    archiveKind: ticket.archiveKind,
    archiveRelativePath: ticket.archiveRelativePath,
    missionId: ticket.missionId,
    requestEventRowid: ticket.requestEventRowid,
    requestEventId: ticket.requestEventId,
    creationOperationId: ticket.creationOperationId,
    protectedFinalizationEpoch: ticket.protectedFinalizationEpoch,
    createdAt: ticket.createdAt,
    previousArchiveSha256: ticket.previousArchiveSha256,
    containerVersion: ticket.containerVersion,
    schemaVersion: ticket.schemaVersion,
    inventoryVersion: ticket.inventoryVersion,
    ciphertextSha256: ticket.ciphertextSha256,
    sizeBytes: ticket.sizeBytes,
    frameCount: ticket.frameCount,
    headerSha256: ticket.headerSha256,
    manifestSha256: ticket.manifestSha256,
    entryCount: ticket.entryCount,
    tableCount: ticket.tableCount,
    archiveDirectory,
    operationId,
    slotType,
  })
}

/** Prevents a registry or proof substitution while the fresh credential worker runs. */
function assertArchiveCleanupTicketUnchanged(expected, current) {
  const keys = [
    'archiveId', 'archiveKind', 'archiveRelativePath', 'missionId',
    'requestEventRowid', 'requestEventId', 'creationOperationId',
    'protectedFinalizationEpoch', 'createdAt', 'previousArchiveSha256',
    'containerVersion', 'schemaVersion', 'inventoryVersion', 'ciphertextSha256',
    'sizeBytes', 'frameCount', 'headerSha256', 'manifestSha256', 'entryCount',
    'tableCount', 'verifiedAt', 'availability', 'status',
  ]
  if (keys.some((key) => expected[key] !== current[key])) {
    const error = new Error('Mission cleanup archive identity changed during credential proof.')
    error.code = 'ARCHIVE_CLEANUP_IDENTITY_CHANGED'
    throw error
  }
  assertArchiveCleanupFileIdentityUnchanged(
    expected.custodyFileIdentity,
    current.custodyFileIdentity,
  )
}

/** Requires two independently normalized custody identities to name one unchanged file. */
function assertArchiveCleanupFileIdentityUnchanged(expectedInput, currentInput) {
  const expected = normalizeCustodyFileIdentity(expectedInput)
  const current = normalizeCustodyFileIdentity(currentInput)
  if (Object.keys(expected).some((key) => expected[key] !== current[key])) {
    const error = new Error('Mission cleanup archive file identity changed.')
    error.code = 'ARCHIVE_CLEANUP_IDENTITY_CHANGED'
    throw error
  }
}

/** Requires one bounded archive operation identity for cancellation ownership. */
function normalizeArchiveOperationId(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 100
    || Buffer.byteLength(value, 'utf8') > 100
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) {
    throw new Error('Mission archive operation identity is invalid.')
  }
  return value
}

/** Creates the stable cancellation used before any archive-family worker is entered. */
function createArchiveCancellationError() {
  const error = new Error('Mission archive operation was cancelled before it started.')
  error.name = 'AbortError'
  error.code = 'ARCHIVE_CANCELLED'
  return error
}

/** Validates the exact two-secret retry request before it can enter a worker queue. */
function normalizeArchiveVerificationRetryInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'archiveId,passphrase,recoveryCode'
    || typeof input.archiveId !== 'string' || input.archiveId.length < 1
    || Buffer.byteLength(input.archiveId, 'utf8') > 200
    || typeof input.passphrase !== 'string' || input.passphrase.length < 14
    || Buffer.byteLength(input.passphrase, 'utf8') > 1_024
    || typeof input.recoveryCode !== 'string'
    || !/^(?:[0-9A-HJKMNP-TV-Z]{5}-){7}[0-9A-HJKMNP-TV-Z]{5}$/u
      .test(input.recoveryCode)) {
    throw new Error('Mission archive verification request is invalid.')
  }
  return Object.freeze({
    archiveId: input.archiveId,
    passphrase: input.passphrase,
    recoveryCode: input.recoveryCode,
  })
}

/** Prevents delayed verification from blessing a superseded finalization epoch. */
function assertArchiveVerificationEpochCurrent(db, archive) {
  const mission = getMission(db, archive.mission_id)
  if (archive.archive_kind === 'direct'
    && archive.protected_finalization_epoch === null) return
  const boundary = readCurrentMissionFinalizationBoundary(db, {
    missionId: archive.mission_id,
    ...(['finalized', 'finalized_recovery'].includes(archive.archive_kind)
      ? { archiveId: archive.id }
      : {}),
  })
  if (mission.status !== 'finalized' || boundary === null
    || (archive.protected_finalization_epoch !== null
      && boundary.eventRowid !== Number(archive.protected_finalization_epoch))) {
    const error = new Error(
      'Mission finalization epoch changed before archive verification could commit.',
    )
    error.code = 'ARCHIVE_VERIFY_EPOCH_CHANGED'
    throw error
  }
}

/** Atomically rechecks the protected mission epoch and commits one verification proof. */
function commitArchiveVerificationIfEpochCurrent(input) {
  const commit = input.db.transaction(() => {
    const archive = input.archiveRegistry.getArchive(input.archiveId)
    assertArchiveVerificationEpochCurrent(input.db, archive)
    return input.archiveRegistry.markVerified({
      archiveId: input.archiveId,
      verificationProof: input.verificationProof,
      verifiedAt: now(),
    })
  })
  return commit.immediate()
}

/** Maps an internal failure to a stable bounded audit code without reflecting secrets. */
function stableArchiveFailureCode(error, fallback) {
  return typeof error?.code === 'string' && /^ARCHIVE_[A-Z0-9_]{1,100}$/u.test(error.code)
    ? error.code
    : fallback
}

async function readRecoverableFinalizeArchive(
  db,
  missionId,
  readArchiveFile = fs.readFile,
  onRejectedArchive = () => undefined,
  includeDirectArchives = false,
  expectedFinalizedEpoch = null,
) {
  const latestUnlock = db.prepare(
    `SELECT rowid AS event_rowid, timestamp FROM mission_events
      WHERE mission_id = ? AND event_type = ?
      ORDER BY timestamp DESC, rowid DESC
      LIMIT 1`,
  ).get(missionId, 'mission_unlocked')

  const rows = includeDirectArchives
    ? db.prepare(
      `SELECT rowid AS event_rowid, event_type, timestamp, details_json FROM mission_events
        WHERE mission_id = ? AND event_type IN (?, ?)
        ORDER BY timestamp DESC, rowid DESC`,
    ).all(missionId, 'mission_archive_succeeded', 'mission_archived')
    : db.prepare(
      `SELECT rowid AS event_rowid, event_type, timestamp, details_json FROM mission_events
        WHERE mission_id = ? AND event_type = ?
        ORDER BY timestamp DESC, rowid DESC`,
    ).all(missionId, 'mission_archive_succeeded')

  for (const row of rows) {
    if (latestUnlock !== undefined && !isEventAfter(row, latestUnlock)) {
      continue
    }
    const details = readEventDetails(row.details_json)
    if (row.event_type === 'mission_archived' && (
      details.archive_kind !== 'finalized_recovery'
      || details.finalization_epoch !== expectedFinalizedEpoch
    )) {
      continue
    }
    const archivePath = typeof details.archive_path === 'string' ? details.archive_path : ''
    if (archivePath === '') {
      continue
    }

    try {
      const archiveBytes = await readArchiveFile(archivePath)
      const entries = validateArchiveFile(archiveBytes, missionId)
      await validateSqliteSnapshotBuffer(
        entries.get('mission-store.sqlite'),
        'Recovered mission archive embedded SQLite snapshot',
        path.dirname(archivePath),
        (snapshotDb) => {
          assertLegacyMissionObjectBackfillSettled(snapshotDb)
          assertLegacyEventProvenanceReady(snapshotDb, missionId)
          assertNoUnsettledGpxImportState(snapshotDb, missionId)
        },
      )
    } catch {
      onRejectedArchive(archivePath)
      continue
    }

    return {
      mission_id: missionId,
      archive_path: archivePath,
      created_at: typeof row.timestamp === 'string' ? row.timestamp : now(),
    }
  }
  return null
}

function isEventAfter(candidate, reference) {
  const candidateTimestamp = typeof candidate.timestamp === 'string' ? candidate.timestamp : ''
  const referenceTimestamp = typeof reference.timestamp === 'string' ? reference.timestamp : ''
  if (candidateTimestamp > referenceTimestamp) {
    return true
  }
  if (candidateTimestamp < referenceTimestamp) {
    return false
  }
  return Number(candidate.event_rowid) > Number(reference.event_rowid)
}

function readEventDetails(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    return {}
  }

  try {
    const parsed = JSON.parse(input)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Reopens a locked search once two admins have approved this lock and reason [DON-220]. */
async function unlockFinalizedMission(
  db,
  input,
  reconcileFinalizedArchive = async () => undefined,
  rehydrateArchivedMission = null,
) {
  const missionId = normalizeBoundedRequiredText(
    input?.mission_id,
    'Mission correction mission identity',
    200,
  )
  const reason = normalizeCorrectionAuthorityInput(
    input?.reason,
    'Mission correction reason',
    MAX_CORRECTION_REASON_BYTES,
  )
  const operationId = typeof input?.operation_id === 'string'
    && /^[A-Za-z0-9_-]{1,200}$/u.test(input.operation_id)
    ? input.operation_id
    : undefined
  const signal = input?.signal
  if (signal !== undefined && typeof signal.addEventListener !== 'function') {
    throw new Error('Mission correction cancellation signal is invalid.')
  }
  const mission = assertMissionCanBeReopened(db, missionId)
  if (mission.storage_state === 'archived') {
    if (rehydrateArchivedMission === null
      || typeof input?.snapshot_path !== 'string'
      || typeof input?.archive_id !== 'string') {
      throw new Error(
        'This mission is archived. Open its verified archive and choose Restore for correction before requesting an unlock.',
      )
    }
    const correctionOperationId = operationId ?? randomUUID()
    if (signal?.aborted === true) throw createArchiveCancellationError()
    assertArchiveIsCurrentFinalization(db, missionId, input.archive_id)
    await reconcileFinalizedArchive(missionId)
    assertCurrentFinalizedArchiveReviewable(db, missionId)
    const finalizedEpoch = readLatestMissionFinalizedEpoch(db, missionId)
    const approval = requireUnlockApproval(missionId, finalizedEpoch)
    await rehydrateArchivedMission({
      missionId,
      archiveId: input.archive_id,
      operationId: correctionOperationId,
      snapshotPath: input.snapshot_path,
      expectedSha256: input.snapshot_database_sha256,
      expectedIdentity: input.snapshot_database_identity,
      attachmentDirectory: input.attachment_directory
        ?? path.join(path.dirname(input.snapshot_path), 'attachments'),
      attachmentMappings: input.attachment_mappings ?? [],
      finalizedEpoch,
      adminName: approval.approvers[0].admin_name,
      approval: { approvalId: approval.approvalId, approvers: approval.approvers },
      reason,
      ...(signal === undefined ? {} : { signal }),
    })
    return getMission(db, missionId)
  }
  assertMissionFinalizationNotInProgress(db, missionId)
  await reconcileFinalizedArchive(missionId)
  assertCurrentFinalizedArchiveReviewable(db, missionId)
  const finalizedEpoch = readLatestMissionFinalizedEpoch(db, missionId)
  const approval = requireUnlockApproval(missionId, finalizedEpoch)
  await reconcileFinalizedArchive(missionId)
  const timestamp = now()
  const transaction = db.transaction(() => {
    const currentBoundary = assertMissionUnlockEpoch(db, missionId, finalizedEpoch)
    db.prepare('UPDATE missions SET status = ? WHERE id = ?').run('finished', missionId)
    repairZeroPairCoverage(db, timestamp, missionId)
    insertEventWithId(
      db,
      deriveArchiveLifecycleEventId(currentBoundary.archiveId, 'mission-unlocked'),
      missionId,
      'mission_unlocked',
      timestamp,
      {
        ...approvalEvidence({ ...approval, reason }),
        resulting_status: 'finished',
      },
    )
  })
  transaction()
  return getMission(db, missionId)
}

/** Returns a locked search that could be reopened now, or says why it cannot. */
function assertMissionCanBeReopened(db, missionId) {
  const mission = getMission(db, missionId)
  if (mission.status !== 'finalized') {
    throw new Error('Only finalized missions can be unlocked.')
  }
  if (mission.storage_state === 'cleanup_in_progress') {
    throw new Error(
      'Mission live-store archival is in progress. Wait for its durable cleanup to finish or recover before unlocking.',
    )
  }
  assertPhotoRecordsAgree(mission)
  if (mission.storage_state === 'recovery_required') {
    const error = correctionRecoveryBlocker(db)
    error.code = mission.archive_recovery_code ?? ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED
    throw error
  }
  return mission
}

/** Refuses to restore from an archive that a later lock has replaced. */
function assertArchiveIsCurrentFinalization(db, missionId, archiveId) {
  if (readCurrentMissionFinalizationBoundary(db, { missionId, archiveId }) !== null) return
  const error = new Error('Archived mission correction archive is not the current finalization.')
  error.code = 'ARCHIVE_REHYDRATE_EPOCH_CHANGED'
  throw error
}

/** What one mission participant is called, for the admins approving a change. */
function readParticipantName(db, participantId) {
  return db.prepare(`SELECT participant.id, participant.mission_id,
      COALESCE(team.name, device.name, participant.traccar_device_id) AS name
    FROM mission_participants participant
    LEFT JOIN mission_teams team ON team.id = participant.mission_team_id
    LEFT JOIN devices device ON device.mission_id = participant.mission_id AND device.device_id = participant.traccar_device_id
    WHERE participant.id = ?`).get(participantId) ?? null
}

/** Reads the immutable audit identity of the currently finalized mission epoch. */
function readLatestMissionFinalizedEpoch(db, missionId) {
  return readCurrentMissionFinalizationBoundary(db, { missionId })?.eventRowid ?? null
}

/** Prevents an authorization decision from being applied to a newer finalization epoch. */
function assertMissionUnlockEpoch(
  db,
  missionId,
  expectedEpoch,
  { requireArchiveReviewable = true } = {},
) {
  assertMissionFinalizationNotInProgress(db, missionId)
  const mission = getMission(db, missionId)
  const boundary = readCurrentMissionFinalizationBoundary(db, { missionId })
  if (
    mission.status !== 'finalized' ||
    mission.storage_state !== 'live' ||
    boundary?.eventRowid !== expectedEpoch
  ) {
    throw new Error('Mission finalization changed, or its live-storage state changed, while admin authorization was checked. Review and retry the unlock.')
  }
  if (requireArchiveReviewable) assertCurrentFinalizedArchiveReviewable(db, missionId)
  return boundary
}

/** Requires a v2 predecessor to be fully verified before it can enter a correction chain. */
function assertCurrentFinalizedArchiveReviewable(db, missionId) {
  const finalized = readCurrentMissionFinalizationBoundary(db, { missionId })
  const archiveId = finalized?.archiveId
  const archive = typeof archiveId === 'string' && archiveId.length > 0
    ? db.prepare(`SELECT container_version, status, verified_at,
        verification_proof_json, availability
      FROM mission_archives WHERE id = ? AND mission_id = ?`).get(archiveId, missionId)
    : db.prepare(`SELECT container_version, status, verified_at,
        verification_proof_json, availability
      FROM mission_archives
      WHERE mission_id = ? AND status != 'superseded'
      ORDER BY request_event_rowid DESC, rowid DESC LIMIT 1`).get(missionId)
  if (archive === undefined) {
    throw new Error(
      'Mission archive predecessor is unavailable from the archive registry; a correction unlock cannot create a reviewable supplemental chain.',
    )
  }
  if (Number(archive.container_version) === 1) {
    if (!['sealed', 'superseded'].includes(archive.status)
      || archive.availability !== 'present') {
      throw new Error(
        'Mission archive predecessor custody availability must be present before a correction unlock can create a reviewable supplemental chain.',
      )
    }
    return
  }
  if (Number(archive.container_version) !== 2) {
    throw new Error(
      'Mission archive predecessor format is unsupported; correction is blocked safely.',
    )
  }
  if (archive.status !== 'verified'
    || typeof archive.verified_at !== 'string'
    || archive.verified_at.length < 1
    || typeof archive.verification_proof_json !== 'string'
    || archive.verification_proof_json.length < 1
    || archive.availability !== 'present') {
    throw new Error(
      'Mission archive verification and custody availability must complete before a correction unlock can create a reviewable supplemental chain.',
    )
  }
}

/** A rejected first poll has no current timestamp. Keep the durable contact
 * unless a legacy zero could have supplied it, then use a proven fix only. */
function rosterContact(db, missionId, device, existing) {
  if (!device.suspect_contact || device.last_seen != null) return device.last_seen ?? null
  const zero = db.prepare(`SELECT 1 FROM positions WHERE mission_id = ? AND device_id = ?
    AND lat = 0 AND lon = 0 LIMIT 1`).get(missionId, device.device_id)
  if (!zero && existing?.last_seen != null) return existing.last_seen
  return db.prepare(`SELECT timestamp FROM positions WHERE mission_id = ? AND device_id = ?
    AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
    ORDER BY timestamp DESC LIMIT 1`).get(missionId, device.device_id)?.timestamp ?? null
}

function upsertDevice(db, input) {
  ensureWritableMission(db, input.mission_id)
  const id = randomUUID()
  const timestamp = localMissionObservationTimestamp(db, input.mission_id)
  // Electron intentionally diverges from the legacy Rust reference: last_seen remains
  // current on every poll, while device_updated describes only an operator-visible change.
  const existing = db
    .prepare('SELECT id, name, color, status, last_seen FROM devices WHERE mission_id = ? AND device_id = ?')
    .get(input.mission_id, input.device_id)
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO devices (
        id, mission_id, device_id, name, color, last_seen, status, group_id, unique_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mission_id, device_id) DO UPDATE SET
        name = excluded.name, color = excluded.color, last_seen = excluded.last_seen,
        status = excluded.status, group_id = excluded.group_id, unique_id = excluded.unique_id`)
      .run(
        id, input.mission_id, input.device_id, input.name, input.color,
        rosterContact(db, input.mission_id, input, existing), input.status, input.group_id ?? null,
        input.unique_id ?? null,
      )
    if (existing === undefined && input.participant_provenance === 'legacy_auto') {
      insertLegacyAutoParticipant(db, input.mission_id, input.device_id, timestamp)
    }
    if (existing === undefined || hasDeviceAuditChange(existing, input)) {
      insertEvent(
        db,
        input.mission_id,
        existing === undefined ? 'device_created' : 'device_updated',
        timestamp,
        {
          device_id: input.device_id,
          name: input.name,
          status: input.status,
          color: input.color,
        },
      )
    }
  })
  transaction()
  return getDevice(db, input.mission_id, input.device_id)
}

/** Records the flag-off first-contact participant window in the device transaction. */
function insertLegacyAutoParticipant(db, missionId, deviceId, observedAt) {
  const active = db.prepare(`SELECT 1 FROM mission_participants
    WHERE mission_id = ? AND kind = 'device' AND traccar_device_id = ?
      AND removed_at IS NULL`).get(missionId, deviceId)
  if (active !== undefined) return
  const participantId = randomUUID()
  db.prepare(`INSERT INTO mission_participants (
      id, mission_id, kind, traccar_device_id, mission_team_id, provenance,
      effective_from, added_at, added_by, removed_at, removed_by
    ) VALUES (?, ?, 'device', ?, NULL, 'legacy_auto', ?, ?, NULL, NULL, NULL)`)
    .run(participantId, missionId, deviceId, observedAt, observedAt)
  insertEvent(db, missionId, 'participant_added', observedAt, {
    participant_id: participantId,
    kind: 'device',
    traccar_device_id: deviceId,
    provenance: 'legacy_auto',
    effective_from: observedAt,
    effective_from_defaulted: true,
  })
}

/**
 * Upserts many devices in a SINGLE transaction (one commit → one fsync at synchronous=FULL).
 * The tracking poller previously upserted each device in its own transaction, so a 32-device
 * mission produced 32 fsync'd writes on the main process every poll — tens of seconds of
 * event-loop blocking on a slow field disk (DON-240). Emits device_created on first contact and
 * device_updated only for a name/status/color change, matching upsertDevice.
 */
function upsertDevicesBulk(db, input) {
  ensureWritableMission(db, input.mission_id)
  const devices = Array.isArray(input.devices) ? input.devices : []
  if (devices.length === 0) {
    return { devices: [], changedDeviceEventCount: 0 }
  }

  const existsStmt = db.prepare(
    'SELECT id, name, color, status, last_seen FROM devices WHERE mission_id = ? AND device_id = ?',
  )
  const upsertStmt = db.prepare(`INSERT INTO devices (
      id, mission_id, device_id, name, color, last_seen, status, group_id, unique_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mission_id, device_id) DO UPDATE SET
      name = excluded.name, color = excluded.color, last_seen = excluded.last_seen,
      status = excluded.status, group_id = excluded.group_id, unique_id = excluded.unique_id`)

  let changedDeviceEventCount = 0
  const observationTimestamp = localMissionObservationTimestamp(db, input.mission_id)
  const transaction = db.transaction(() => {
    for (const device of devices) {
      const existing = existsStmt.get(input.mission_id, device.device_id)
      const id = randomUUID()
      const timestamp = observationTimestamp
      upsertStmt.run(
        id,
        input.mission_id,
        device.device_id,
        device.name,
        device.color,
        rosterContact(db, input.mission_id, device, existing),
        device.status,
        device.group_id ?? null,
        device.unique_id ?? null,
      )
      if (existing === undefined && input.participant_provenance === 'legacy_auto') {
        insertLegacyAutoParticipant(db, input.mission_id, device.device_id, timestamp)
      }
      if (existing === undefined || hasDeviceAuditChange(existing, device)) {
        const eventType = existing === undefined ? 'device_created' : 'device_updated'
        insertEvent(db, input.mission_id, eventType, timestamp, {
          device_id: device.device_id,
          name: device.name,
          status: device.status,
          color: device.color,
        })
        if (eventType === 'device_updated') changedDeviceEventCount += 1
      }
    }
  })
  transaction()

  return {
    devices: devices.map((device) => getDevice(db, input.mission_id, device.device_id)),
    changedDeviceEventCount,
  }
}

/** Returns local observation time without allowing audit events before mission start. */
function localMissionObservationTimestamp(db, missionId) {
  const missionStart = getMission(db, missionId).start_time
  const observedAt = now()
  return observedAt < missionStart ? missionStart : observedAt
}

/** Returns whether persisted device fields other than the polling heartbeat changed. */
function hasDeviceAuditChange(existing, input) {
  return (
    existing.name !== input.name ||
    existing.color !== input.color ||
    existing.status !== input.status
  )
}

function getDevice(db, missionId, deviceId) {
  const device = db.prepare('SELECT * FROM devices WHERE mission_id = ? AND device_id = ?').get(missionId, deviceId)
  if (device === undefined) {
    throw new Error(`Device not found: ${deviceId}`)
  }
  return device
}

/** Carries a deliberate observation rejection past the commit of its retained anomaly evidence. */
class RetainedPositionRejection {
  /** Retains the original public error without treating its audited outcome as a rollback. */
  constructor(error) {
    this.error = error
    Object.freeze(this)
  }
}

function addPosition(db, input, coverageFaultInjection = {}) {
  ensureWritableMission(db, input.mission_id)
  validateLatLon(input.lat, input.lon, 'Position')
  getDevice(db, input.mission_id, input.device_id)
  if (input.lat === 0 && input.lon === 0) {
    db.transaction(() => recordStoreRejectedPosition(db, {
      missionId: input.mission_id, reasonClass: 'suspect_zero_pair', receivedAt: now(), position: input,
    }))()
    return new RetainedPositionRejection(new Error('Suspect tracking position 0,0 rejected.'))
  }
  const timestamp = normalizePositionTimestamp(input.timestamp)
  const dataOrigin = input.data_origin ?? 'live'
  const sourcePositionId = normalizeSourcePositionId(input.source_position_id)
  const timestampSource = normalizePositionTimestampSource(input.timestamp_source)
  const receivedAt = now()
  const normalizedInput = {
    ...input,
    source_position_id: sourcePositionId,
    timestamp,
  }
  const canonical = canonicalizeAcceptedPosition(normalizedInput)
  if (sourcePositionId !== null) {
    const existing = findPositionBySourceIdentity(
      db,
      input.mission_id,
      sourcePositionId,
    )
    if (existing !== undefined) {
      const decision = classifyPositionIngest({
        existing,
        incoming: normalizedInput,
      })
      db.transaction(() => {
        if (decision.decision === 'conflict') {
          recordConflictAnomaly(db, {
            missionId: input.mission_id,
            sourcePositionId,
            incoming: normalizedInput,
            receivedAt,
          })
        }
        if (existing.device_id === input.device_id) {
          if (decision.decision === 'duplicate' && timestampSource === 'fix'
            && existing.timestamp_source === null) {
            db.prepare(`UPDATE positions SET timestamp_source = 'fix',
              timestamp_provenance_recorded_at = ? WHERE id = ?`)
              .run(receivedAt, existing.id)
            bumpMissionReplayGeneration(db, input.mission_id)
            // Promotion admits the retained fix to coverage, so its chunk revision must move.
            recordAcceptedCoveragePositions(db, {
              missionId: input.mission_id,
              positions: [{ device_id: existing.device_id, timestamp: existing.timestamp }],
              updatedAt: receivedAt,
              failAfterWrite: coverageFaultInjection.afterWrite === true,
            })
          }
          refreshDeviceContact(db, input.mission_id, input.device_id, timestamp)
        }
      })()
      if (existing.device_id !== input.device_id) {
        return new RetainedPositionRejection(new Error(
          `Source position ${sourcePositionId} is owned by device ${existing.device_id}; ` +
          `the conflicting observation from ${input.device_id} was retained without changing position truth.`,
        ))
      }
      return getById(db, 'positions', existing.id, 'Position')
    }
    const adopt = db.transaction(() => {
      const result = adoptSourceIdentityForLegacyPosition(
        db,
        input.mission_id,
        sourcePositionId,
        input,
        timestamp,
        dataOrigin,
      )
      if (result !== undefined && result !== AMBIGUOUS_LEGACY_ADOPTION) {
        recordAcceptedCoveragePositions(db, {
          missionId: input.mission_id,
          positions: [result],
          updatedAt: receivedAt,
          failAfterWrite: coverageFaultInjection.afterWrite === true,
        })
      }
      return result
    })
    const adopted = adopt()
    if (adopted === AMBIGUOUS_LEGACY_ADOPTION) {
      throw createAmbiguousLegacyAdoptionError(sourcePositionId)
    }
    if (adopted !== undefined) {
      return adopted
    }
  }

  const id = randomUUID()
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO positions (id, mission_id, device_id, source_position_id, name, lat, lon, altitude, speed, battery, accuracy, source, timestamp, data_origin, received_at, content_hash, source_kind, timestamp_source, timestamp_provenance_recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.mission_id, input.device_id, sourcePositionId, input.name ?? null, input.lat, input.lon, input.altitude ?? null, input.speed ?? null, input.battery ?? null, input.accuracy ?? null, input.source ?? null, timestamp, dataOrigin, receivedAt, canonical.contentHash, sourcePositionId === null ? null : 'traccar', timestampSource, timestampSource === 'fix' ? receivedAt : null)
    db.prepare(
      `UPDATE devices
       SET last_seen = CASE
         WHEN last_seen IS NULL OR julianday(?) > julianday(last_seen) THEN ?
         ELSE last_seen
       END,
       status = 'online'
       WHERE mission_id = ? AND device_id = ?`,
    ).run(timestamp, timestamp, input.mission_id, input.device_id)
    recordAcceptedCoveragePositions(db, {
      missionId: input.mission_id,
      positions: [{ device_id: input.device_id, timestamp }],
      updatedAt: receivedAt,
      failAfterWrite: coverageFaultInjection.afterWrite === true,
    })
  })
  transaction()
  return getById(db, 'positions', id, 'Position')
}

/**
 * Writes one batch of positions in one transaction.
 *
 * Row refusals depend on `rowRejectionMode` [DON-338 STO-3]:
 * - 'throw' (array APIs, whose result lists stored rows only and so cannot
 *   report a partial acceptance): the first malformed row rolls back the
 *   whole batch with an error naming the row.
 * - 'quarantine' (the tracking acknowledgement API): a malformed row is
 *   refused, recorded as a 'rejected' ingest anomaly in the same transaction
 *   and counted in `rejectedPositionCount`; the good rows commit with it.
 * In 'quarantine' mode a row whose device has no mission record is refused
 * the same way (`store_unknown_device`) [M-34]. Any storage failure still rolls back the
 * whole batch, and in 'throw' mode a missing device does too.
 * A reused source position id keeps the stored row, records a conflict
 * anomaly and is counted in `sourceIdentityConflictCount` [STO-1].
 * `refusedSourceIdentityConflicts` names each such refused row by its index
 * in this batch, its device id and its source position id exactly as sent,
 * so the tracking runtime keeps those observations off the live trail. It
 * carries no content of the refused row and never describes the kept row
 * [DON-338]. At most one entry per row, so it is bounded by the batch size.
 */
function addPositionsBulk(
  db,
  input,
  includePositions = true,
  coverageFaultInjection = {},
  requireFixTimeProvenance = false,
  rowRejectionMode = 'throw',
) {
  if (rowRejectionMode !== 'throw' && rowRejectionMode !== 'quarantine') {
    throw new Error('Position row rejection mode is invalid.')
  }
  ensureWritableMission(db, input.mission_id)
  const positions = Array.isArray(input.positions) ? input.positions : []
  if (positions.length === 0) {
    return {
      positions: [],
      changedPositionCount: 0,
      insertedPositionCount: 0,
      skippedAmbiguousLegacyAdoptionCount: 0,
      rejectedPositionCount: 0,
      sourceIdentityConflictCount: 0,
      refusedSourceIdentityConflicts: [],
      ...(rowRejectionMode === 'quarantine' ? countStoreWriteAnomalies(db, input.mission_id) : {}),
    }
  }

  const deviceExists = db.prepare('SELECT id FROM devices WHERE mission_id = ? AND device_id = ?')
  const existingPositionByCoordinate = db.prepare(
    'SELECT id FROM positions WHERE mission_id = ? AND device_id = ? AND timestamp = ? AND lat = ? AND lon = ? LIMIT 1',
  )
  const existingPositionBySourceIdentity = db.prepare(
    'SELECT * FROM positions WHERE mission_id = ? AND source_position_id = ? LIMIT 1',
  )
  const insertPosition = db.prepare(`INSERT INTO positions (id, mission_id, device_id, source_position_id, name, lat, lon, altitude, speed, battery, accuracy, source, timestamp, data_origin, received_at, content_hash, source_kind, timestamp_source, timestamp_provenance_recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const retainFixTimeProvenance = db.prepare(
    `UPDATE positions SET timestamp_source = 'fix',
      timestamp_provenance_recorded_at = ?
      WHERE id = ? AND timestamp_source IS NULL`,
  )
  const updateDevice = db.prepare(
    `UPDATE devices
     SET last_seen = CASE
       WHEN last_seen IS NULL OR julianday(?) > julianday(last_seen) THEN ?
       ELSE last_seen
     END,
     status = 'online'
     WHERE mission_id = ? AND device_id = ?`,
  )
  const seenInBatch = new Set()
  const changedIds = includePositions ? [] : null
  let changedPositionCount = 0
  let insertedPositionCount = 0
  let skippedAmbiguousLegacyAdoptionCount = 0
  let rejectedPositionCount = 0
  let sourceIdentityConflictCount = 0
  const refusedSourceIdentityConflicts = []
  const unknownDeviceIds = new Set()
  let replayEligibilityChanged = false
  const acceptedCoveragePositions = []
  let legacyCandidates
  let missionTotals = null

  const transaction = db.transaction(() => {
    const deviceObservations = createBulkDeviceObservationWriter((deviceId, timestamp) => {
      updateDevice.run(timestamp, timestamp, input.mission_id, deviceId)
    })
    const receivedAt = now()
    for (const [positionIndex, position] of positions.entries()) {
      if (deviceExists.get(input.mission_id, position?.device_id) === undefined) {
        if (rowRejectionMode === 'throw') {
          throw new Error(`Device not found: ${position?.device_id}`)
        }
        // One fix for a device with no mission record must not roll back
        // everyone else's fixes; it is refused, recorded and counted [M-34].
        recordStoreRejectedPosition(db, {
          missionId: input.mission_id,
          reasonClass: 'store_unknown_device',
          receivedAt,
          position,
        })
        unknownDeviceIds.add(String(position?.device_id))
        rejectedPositionCount += 1
        continue
      }
      const validated = validateBulkPositionRow(position, requireFixTimeProvenance)
      if (!validated.valid) {
        if (rowRejectionMode === 'throw') {
          throw new Error(
            `Position ${positionIndex + 1} of ${positions.length} was refused: ${validated.message}`,
          )
        }
        recordStoreRejectedPosition(db, {
          missionId: input.mission_id,
          reasonClass: validated.reasonClass,
          receivedAt,
          position,
        })
        rejectedPositionCount += 1
        continue
      }

      const { timestamp, sourcePositionId, timestampSource } = validated
      const dataOrigin = position.data_origin ?? 'live'
      const normalizedPosition = {
        ...position,
        source_position_id: sourcePositionId,
        timestamp,
      }
      const canonical = canonicalizeAcceptedPosition(normalizedPosition)
      if (sourcePositionId !== null) {
        const existing = existingPositionBySourceIdentity.get(
          input.mission_id,
          sourcePositionId,
        )
        if (existing !== undefined) {
          const decision = classifyPositionIngest({
            existing,
            incoming: normalizedPosition,
          })
          if (decision.decision === 'conflict') {
            // Which row wins is unchanged pending the team's answer (Q4);
            // the discarded observation is recorded and counted out loud.
            recordConflictAnomaly(db, {
              missionId: input.mission_id,
              sourcePositionId,
              incoming: normalizedPosition,
              receivedAt,
            })
            sourceIdentityConflictCount += 1
            refusedSourceIdentityConflicts.push({
              index: positionIndex,
              device_id: position.device_id,
              source_position_id: position.source_position_id,
            })
          }
          if (existing.device_id === position.device_id) {
            if (decision.decision === 'duplicate' && timestampSource === 'fix') {
              const promotion = retainFixTimeProvenance.run(receivedAt, existing.id)
              if (promotion.changes > 0) {
                replayEligibilityChanged = true
                // Promotion admits the retained fix to coverage, so its chunk revision must move.
                acceptedCoveragePositions.push({
                  device_id: existing.device_id,
                  timestamp: existing.timestamp,
                })
              }
            }
            deviceObservations.record(position.device_id, timestamp)
          }
          continue
        }
        const adopted = adoptSourceIdentityForLegacyPosition(
          db,
          input.mission_id,
          sourcePositionId,
          position,
          timestamp,
          dataOrigin,
          legacyCandidates ??= prepareLegacyPositionCandidates(db),
        )
        if (adopted === AMBIGUOUS_LEGACY_ADOPTION) {
          skippedAmbiguousLegacyAdoptionCount += 1
          continue
        }
        if (adopted !== undefined) {
          changedPositionCount += 1
          changedIds?.push(adopted.id)
          acceptedCoveragePositions.push(adopted)
          continue
        }
      } else {
        const positionKey = createPositionIdentityKey(position, timestamp)
        if (seenInBatch.has(positionKey)) {
          continue
        }
        seenInBatch.add(positionKey)

        if (
          existingPositionByCoordinate.get(
            input.mission_id,
            position.device_id,
            timestamp,
            position.lat,
            position.lon,
          ) !== undefined
        ) {
          continue
        }
      }

      const id = randomUUID()
      insertPosition.run(
        id,
        input.mission_id,
        position.device_id,
        sourcePositionId,
        position.name ?? null,
        position.lat,
        position.lon,
        position.altitude ?? null,
        position.speed ?? null,
        position.battery ?? null,
        position.accuracy ?? null,
        position.source ?? null,
        timestamp,
        dataOrigin,
        receivedAt,
        canonical.contentHash,
        sourcePositionId === null ? null : 'traccar',
        timestampSource,
        timestampSource === 'fix' ? receivedAt : null,
      )
      deviceObservations.record(position.device_id, timestamp)
      changedPositionCount += 1
      changedIds?.push(id)
      insertedPositionCount += 1
      acceptedCoveragePositions.push({ device_id: position.device_id, timestamp })
    }
    deviceObservations.flush()
    recordAcceptedCoveragePositions(db, {
      missionId: input.mission_id,
      positions: acceptedCoveragePositions,
      updatedAt: receivedAt,
      failAfterWrite: coverageFaultInjection.afterWrite === true,
    })
    if (replayEligibilityChanged) bumpMissionReplayGeneration(db, input.mission_id)
    // Sourced fixes are re-sent on every poll, so per-call counts repeat; the
    // acknowledgement also carries the mission's distinct totals, read in the
    // same transaction, for the operator warning.
    if (rowRejectionMode === 'quarantine') {
      missionTotals = countStoreWriteAnomalies(db, input.mission_id)
    }
  })

  transaction()
  if (unknownDeviceIds.size > 0) {
    console.warn(
      `Mission storage refused fixes for device(s) with no mission record: ${[...unknownDeviceIds].sort().join(', ')}. The other fixes in the batch were stored.`,
    )
  }
  return {
    positions: changedIds?.map((id) => getById(db, 'positions', id, 'Position')) ?? [],
    changedPositionCount,
    insertedPositionCount,
    skippedAmbiguousLegacyAdoptionCount,
    rejectedPositionCount,
    sourceIdentityConflictCount,
    refusedSourceIdentityConflicts,
    ...(missionTotals ?? {}),
  }
}

/**
 * Validates one bulk position row before any write, returning its canonical
 * values or a fixed reason class and operator-readable message.
 */
function validateBulkPositionRow(position, requireFixTimeProvenance) {
  const refuse = (reasonClass, error) => ({
    valid: false,
    reasonClass,
    message: error instanceof Error ? error.message : String(error),
  })
  try {
    validateLatLon(position.lat, position.lon, 'Position')
  } catch (error) {
    return refuse('store_invalid_coordinates', error)
  }
  if (position.lat === 0 && position.lon === 0) {
    return refuse('suspect_zero_pair', 'Suspect tracking position 0,0 rejected.')
  }
  let timestamp
  try {
    timestamp = normalizePositionTimestamp(position.timestamp)
  } catch (error) {
    return refuse(
      position.timestamp == null ? 'store_missing_fix_time' : 'store_invalid_fix_time',
      error,
    )
  }
  let sourcePositionId
  try {
    sourcePositionId = normalizeSourcePositionId(position.source_position_id)
  } catch (error) {
    return refuse('store_invalid_source_identity', error)
  }
  let timestampSource
  try {
    timestampSource = normalizePositionTimestampSource(position.timestamp_source)
  } catch (error) {
    return refuse('store_invalid_fix_time_provenance', error)
  }
  if (requireFixTimeProvenance && timestampSource !== 'fix') {
    return refuse(
      'store_missing_fix_time_provenance',
      'Tracking evidence persistence requires authoritative Traccar fixTime provenance.',
    )
  }
  return { valid: true, timestamp, sourcePositionId, timestampSource }
}

function persistTrackingHistoryBatch(
  db,
  input,
  includePositions = true,
  coverageFaultInjection = {},
  rowRejectionMode = 'throw',
) {
  ensureWritableMission(db, input.mission_id)
  if (input.requests !== undefined && (!Array.isArray(input.requests) || input.requests.length > 1000)) throw new Error('History request targets must be a bounded list.')
  const checkpoints = Array.isArray(input.checkpoints) ? input.checkpoints : []
  let positionResult = {
    positions: [],
    changedPositionCount: 0,
    insertedPositionCount: 0,
    skippedAmbiguousLegacyAdoptionCount: 0,
    rejectedPositionCount: 0,
    sourceIdentityConflictCount: 0,
    refusedSourceIdentityConflicts: [],
  }
  const deviceExists = db.prepare(
    'SELECT id FROM devices WHERE mission_id = ? AND device_id = ?',
  )
  const readCheckpoint = db.prepare(
    `SELECT history_from, reconciled_until
     FROM tracking_history_checkpoints
     WHERE mission_id = ? AND device_id = ?`,
  )
  const upsertCheckpoint = db.prepare(
    `INSERT INTO tracking_history_checkpoints (
       mission_id, device_id, history_from, reconciled_until, updated_at
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(mission_id, device_id) DO UPDATE SET
       history_from = excluded.history_from,
       reconciled_until = excluded.reconciled_until,
       updated_at = excluded.updated_at`,
  )

  const transaction = db.transaction(() => {
    const historyPositions = Array.isArray(input.positions) ? input.positions : []
    // A history piece names only the rows it refused as source-id conflicts,
    // and the runtime draws every other row it sent. A fix for a device with
    // no mission record therefore fails the piece by name instead of being
    // quarantined unseen; the live path quarantines it [M-34].
    for (const position of historyPositions) {
      if (deviceExists.get(input.mission_id, position?.device_id) === undefined) {
        throw new Error(`Device not found: ${position?.device_id}`)
      }
    }
    const added = addPositionsBulk(db, {
      mission_id: input.mission_id,
      positions: historyPositions,
    }, includePositions, coverageFaultInjection, true, rowRejectionMode)
    positionResult = {
      ...added,
      skippedAmbiguousLegacyAdoptionCount:
        added.skippedAmbiguousLegacyAdoptionCount ?? 0,
    }

    let historyChanged = false
    for (const request of input.requests ?? []) {
      const deviceId = typeof request?.device_id === 'string' ? request.device_id.trim() : ''
      if (!deviceId || deviceExists.get(input.mission_id, deviceId) === undefined) throw new Error('History request device is unavailable.')
      const historyFrom = normalizeCheckpointTimestamp(request.history_from, 'request history start')
      const requestedUntil = normalizeCheckpointTimestamp(request.requested_until, 'requested-until target')
      if (requestedUntil < historyFrom) throw new Error('History request target precedes its history start.')
      const changed = db.prepare(`INSERT INTO tracking_history_checkpoints
        (mission_id, device_id, history_from, reconciled_until, requested_from, requested_until, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mission_id, device_id) DO UPDATE SET
          requested_from = MIN(COALESCE(requested_from, excluded.requested_from), excluded.requested_from),
          requested_until = MAX(COALESCE(requested_until, excluded.requested_until), excluded.requested_until),
          updated_at = excluded.updated_at
        WHERE requested_until IS NULL OR requested_from IS NULL
          OR requested_until < excluded.requested_until OR requested_from > excluded.requested_from`)
        .run(input.mission_id, deviceId, historyFrom, historyFrom, historyFrom, requestedUntil, now())
      historyChanged ||= changed.changes > 0
    }

    for (const checkpoint of checkpoints) {
      if (
        typeof checkpoint?.device_id !== 'string' ||
        checkpoint.device_id.trim() === ''
      ) {
        throw new Error('Tracking history checkpoint device id is required.')
      }
      const deviceId = checkpoint.device_id.trim()
      if (deviceExists.get(input.mission_id, deviceId) === undefined) {
        throw new Error(`Device not found: ${deviceId}`)
      }
      const historyFrom = normalizeCheckpointTimestamp(
        checkpoint.history_from,
        'history start',
      )
      const reconciledUntil = normalizeCheckpointTimestamp(
        checkpoint.reconciled_until,
        'reconciled-until cursor',
      )
      if (Date.parse(reconciledUntil) < Date.parse(historyFrom)) {
        throw new Error(
          'Tracking history checkpoint reconciled-until cursor is before history start.',
        )
      }
      const existing = readCheckpoint.get(input.mission_id, deviceId)
      let establishesEarlierPrefix = false
      // Only an acknowledged contiguous interval can move the evidence frontier.
      if (checkpoint.reconciled_from !== undefined) {
        const intervalFrom = normalizeCheckpointTimestamp(checkpoint.reconciled_from, 'reconciled interval start')
        if (intervalFrom > reconciledUntil) throw new Error('Tracking history reconciled interval ends before it starts.')
        if (intervalFrom > (existing?.reconciled_until ?? historyFrom)) continue
        if (existing !== undefined && historyFrom < existing.history_from && intervalFrom > historyFrom) continue
        establishesEarlierPrefix = existing !== undefined && historyFrom < existing.history_from
      }
      if (existing !== undefined && historyFrom > existing.history_from) {
        throw new Error(
          'Tracking history checkpoint start does not match the stored mission-device checkpoint.',
        )
      }
      if (
        existing !== undefined &&
        !establishesEarlierPrefix &&
        historyFrom < existing.history_from &&
        reconciledUntil < existing.history_from
      ) {
        continue
      }
      if (
        existing !== undefined &&
        existing.history_from === historyFrom &&
        Date.parse(existing.reconciled_until) >= Date.parse(reconciledUntil)
      ) {
        continue
      }
      const storedReconciledUntil =
        existing !== undefined && !establishesEarlierPrefix && existing.reconciled_until > reconciledUntil
          ? existing.reconciled_until
          : reconciledUntil
      upsertCheckpoint.run(
        input.mission_id,
        deviceId,
        historyFrom,
        storedReconciledUntil,
        now(),
      )
      historyChanged = true
      db.prepare(`UPDATE tracking_history_checkpoints SET requested_until = MAX(COALESCE(requested_until, ?), ?),
        requested_from = MIN(COALESCE(requested_from, ?), ?) WHERE mission_id = ? AND device_id = ?`)
        .run(reconciledUntil, reconciledUntil, historyFrom, historyFrom, input.mission_id, deviceId)
    }
    if (historyChanged) bumpCoverageChangeSequence(db, input.mission_id, now())
  })

  transaction()
  return positionResult
}

function listTrackingHistoryCheckpoints(db, missionId) {
  return all(
    db,
    `SELECT mission_id, device_id, history_from, reconciled_until
     FROM tracking_history_checkpoints
     WHERE mission_id = ?
     ORDER BY device_id ASC`,
    missionId,
  )
}

function normalizeCheckpointTimestamp(value, label) {
  if (!isStrictTrackingTimestamp(value)) {
    throw new Error(`Tracking history checkpoint ${label} must be a valid ISO8601 date-time.`)
  }
  return new Date(Date.parse(value)).toISOString()
}

function normalizeSourcePositionId(value) {
  if (value == null) {
    return null
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('Position source identity must be a non-empty string.')
  }
  return value.trim()
}

/**
 * Returns the canonical observed time of one position. A missing time is
 * refused: storing the receive time would invent a fix time [DON-338 STO-2].
 */
function normalizePositionTimestamp(value) {
  if (value == null) {
    throw new Error(
      'Position timestamp is required; a fix with no observed time is never stored with an invented time.',
    )
  }
  if (!isStrictTrackingTimestamp(value)) {
    throw new Error('Position timestamp must be a valid ISO8601 date-time.')
  }
  return new Date(Date.parse(value.trim())).toISOString()
}

/** Retains only the provenance that can authorize exact breadcrumb evidence. */
function normalizePositionTimestampSource(value) {
  if (value == null) return null
  if (value !== 'fix') {
    throw new Error('Position timestamp provenance must be authoritative Traccar fixTime.')
  }
  return 'fix'
}

/** Refreshes contact liveness without changing immutable position truth. */
function refreshDeviceContact(db, missionId, deviceId, timestamp) {
  db.prepare(`
    UPDATE devices
    SET last_seen = CASE
      WHEN last_seen IS NULL OR julianday(?) > julianday(last_seen) THEN ?
      ELSE last_seen
    END,
    status = 'online'
    WHERE mission_id = ? AND device_id = ?
  `).run(timestamp, timestamp, missionId, deviceId)
}

const AMBIGUOUS_LEGACY_ADOPTION = Symbol('ambiguous-legacy-adoption')

function findPositionBySourceIdentity(db, missionId, sourcePositionId) {
  return db
    .prepare(
      'SELECT * FROM positions WHERE mission_id = ? AND source_position_id = ? LIMIT 1',
    )
    .get(missionId, sourcePositionId)
}

/** Compiles the exact candidate lookup; each execution observes preceding writes in its transaction. */
function prepareLegacyPositionCandidates(db) {
  return db.prepare(`SELECT * FROM positions
       WHERE mission_id = ? AND device_id = ? AND source_position_id IS NULL
         AND timestamp = ? AND lat = ? AND lon = ?
         AND name IS ? AND altitude IS ? AND speed IS ? AND battery IS ?
         AND accuracy IS ? AND source IS ? AND data_origin = ?
       ORDER BY rowid ASC
       LIMIT 2`)
}

/** Adopts only one exact legacy candidate, optionally reusing the batch's compiled lookup. */
function adoptSourceIdentityForLegacyPosition(
  db,
  missionId,
  sourcePositionId,
  input,
  timestamp,
  dataOrigin,
  candidateQuery = prepareLegacyPositionCandidates(db),
) {
  const candidates = candidateQuery.all(
    missionId,
    input.device_id,
    timestamp,
    input.lat,
    input.lon,
    input.name ?? null,
    input.altitude ?? null,
    input.speed ?? null,
    input.battery ?? null,
    input.accuracy ?? null,
    input.source ?? null,
    dataOrigin,
  )
  if (candidates.length === 0) {
    return undefined
  }
  if (candidates.length > 1) {
    return AMBIGUOUS_LEGACY_ADOPTION
  }

  const candidate = candidates[0]
  db.prepare(
    'UPDATE positions SET source_position_id = ? WHERE id = ? AND source_position_id IS NULL',
  ).run(sourcePositionId, candidate.id)
  return {
    ...candidate,
    source_position_id: sourcePositionId,
  }
}

function createAmbiguousLegacyAdoptionError(sourcePositionId) {
  return new Error(
    `Position source identity conflict for ${sourcePositionId}: more than one exact legacy fix could be upgraded.`,
  )
}

function createPositionIdentityKey(position, timestamp) {
  return `${position.device_id}:fix:${timestamp}:${Number(position.lat).toFixed(7)}:${Number(position.lon).toFixed(7)}`
}

function countPositions(db, missionId, deviceId) {
  const row =
    deviceId === undefined
      ? db.prepare('SELECT COUNT(*) AS count FROM positions WHERE mission_id = ?').get(missionId)
      : db.prepare('SELECT COUNT(*) AS count FROM positions WHERE mission_id = ? AND device_id = ?').get(missionId, deviceId)
  return Number(row?.count ?? 0)
}

/**
 * Returns a fixed-size recent render/cursor window per device. Each lookup uses
 * the mission/device/timestamp index, so restart work is bounded independently
 * of total mission duration and never scans the complete positions table.
 */
function listRecentPositions(db, missionId, perDeviceLimit) {
  if (!Number.isInteger(perDeviceLimit) || perDeviceLimit < 1 || perDeviceLimit > 5_000) {
    throw new Error('Recent position limit must be a positive integer no greater than 5000.')
  }

  const deviceIds = db
    .prepare('SELECT device_id FROM devices WHERE mission_id = ? ORDER BY device_id ASC')
    .all(missionId)
    .map((row) => row.device_id)
  const selectRecent = db.prepare(`
    SELECT * FROM positions
    WHERE mission_id = ? AND device_id = ? AND (lat <> 0 OR lon <> 0)
    ORDER BY timestamp DESC, rowid DESC
    LIMIT ?
  `)
  const positions = []
  for (const deviceId of deviceIds) {
    positions.push(...selectRecent.all(missionId, deviceId, perDeviceLimit).reverse())
  }
  return positions.sort((left, right) =>
    compareStringsByCodeUnit(left.timestamp, right.timestamp) ||
    compareStringsByCodeUnit(left.device_id, right.device_id) ||
    compareStringsByCodeUnit(left.id, right.id),
  )
}

function latestPositions(db, missionId) {
  return all(db, `SELECT position.*
    FROM devices AS device
    JOIN positions AS position ON position.id = (
      SELECT candidate.id
      FROM positions AS candidate
      WHERE candidate.mission_id = device.mission_id
        AND candidate.device_id = device.device_id
        AND (candidate.lat <> 0 OR candidate.lon <> 0)
      ORDER BY candidate.timestamp DESC, candidate.id DESC
      LIMIT 1
    )
    WHERE device.mission_id = ?
    ORDER BY device.device_id ASC`, missionId)
}

// High-volume tracking heartbeats excluded from the review audit log by default.
// Mirrors src/features/mission-review/audit-events.ts (kept in sync by tests).
const TELEMETRY_EVENT_TYPES = ['device_updated', 'position_recorded', 'mission_backup_synced']
const DEFAULT_AUDIT_EVENT_LIMIT = 500
const MAX_AUDIT_EVENT_LIMIT = 5000

/**
 * Returns operator-meaningful mission events for the review audit log, ordered most
 * recent first and capped, so a long mission never transfers an unbounded event set
 * across IPC. Telemetry heartbeats are excluded unless `includeTelemetry` is set.
 * The ID lists behind a breadcrumb removal are never listed; its summary event is.
 */
function listAuditEvents(db, missionId, options) {
  const includeTelemetry = options?.includeTelemetry === true
  const requestedLimit = options?.limit
  const limit = clampAuditLimit(requestedLimit)

  if (includeTelemetry) {
    return all(
      db,
      `SELECT * FROM mission_events WHERE mission_id = ? AND event_type <> '${REMOVED_PART}'
       ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
      missionId,
      limit,
    )
  }

  const placeholders = TELEMETRY_EVENT_TYPES.map(() => '?').join(', ')
  return all(
    db,
    `SELECT * FROM mission_events
     WHERE mission_id = ? AND event_type NOT IN (${placeholders}, '${REMOVED_PART}')
     ORDER BY timestamp DESC, rowid DESC
     LIMIT ?`,
    missionId,
    ...TELEMETRY_EVENT_TYPES,
    limit,
  )
}

function clampAuditLimit(requestedLimit) {
  if (typeof requestedLimit !== 'number' || !Number.isFinite(requestedLimit)) {
    return DEFAULT_AUDIT_EVENT_LIMIT
  }
  const rounded = Math.floor(requestedLimit)
  if (rounded < 1) {
    return 1
  }
  return Math.min(rounded, MAX_AUDIT_EVENT_LIMIT)
}

/**
 * Saves one aviation slot. `last_update` is when the aircraft was observed, so it
 * is kept apart from the save time used for the row and its audit event.
 */
function upsertHelicopter(db, input) {
  return db.transaction(() => writeHelicopter(db, input)).immediate()
}

/** The write lock covers the occupancy check, observation, audit and returned row. */
function writeHelicopter(db, input) {
  assertClosedHelicopterTimeGiven(db, input)
  ensureWritableMission(db, input.mission_id)
  validateLatLon(input.lat, input.lon, 'Helicopter')
  for (const field of ['altitude', 'speed', 'heading']) {
    if (input[field] != null && !Number.isFinite(input[field])) {
      throw new Error(`Helicopter ${field} must be a finite number, or blank if it is not known.`)
    }
  }
  if (input.heading != null && !validAircraftHeading(input.heading)) {
    throw new Error('Helicopter heading must be between 0 and 360 degrees, or blank.')
  }
  const existing = db.prepare('SELECT * FROM helicopters WHERE mission_id = ? AND slot_key = ?').get(input.mission_id, input.slot_key)
  verifyAircraftRecord(existing, input.expected, input.id)
  const id = existing?.id ?? randomUUID()
  const savedAt = now()
  const lastUpdate = resolveHelicopterLastUpdate(input, existing, savedAt)
  const audit = AUDIT_EVENT_TABLES.helicopters
  db.prepare(`INSERT INTO helicopters (id, mission_id, slot_key, call_sign, hex_id, lat, lon, altitude, speed, heading, last_update, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mission_id, slot_key) DO UPDATE SET
      call_sign = excluded.call_sign, hex_id = excluded.hex_id, lat = excluded.lat, lon = excluded.lon,
      altitude = excluded.altitude, speed = excluded.speed, heading = excluded.heading,
      last_update = excluded.last_update, updated_at = excluded.updated_at`)
    .run(id, input.mission_id, input.slot_key, input.call_sign, input.hex_id ?? null, input.lat, input.lon, input.altitude ?? null, input.speed ?? null, input.heading ?? null, lastUpdate, savedAt, savedAt)
  insertEvent(
    db,
    input.mission_id,
    existing === undefined ? audit.created : audit.updated,
    savedAt,
    audit.upsertDetails({ id, slot_key: input.slot_key, call_sign: input.call_sign, hex_id: input.hex_id ?? null, last_update: lastUpdate }),
  )
  return getById(db, 'helicopters', id, 'Helicopter')
}

/** On a closed search the time must be one the admins were shown, never the time the approval took. */
function assertClosedHelicopterTimeGiven(db, input) {
  if (typeof input.last_update === 'string' || readStoredMission(db, input.mission_id).status !== 'finished') return
  const existing = db.prepare('SELECT * FROM helicopters WHERE mission_id = ? AND slot_key = ?').get(input.mission_id, input.slot_key)
  const fromClock = {}
  if (resolveHelicopterLastUpdate(input, existing, fromClock) === fromClock) {
    throw new Error(`Cannot write data to finished mission ${input.mission_id} without a time. Enter Last Update for this helicopter: the search is closed, so the clock cannot supply it.`)
  }
}

/**
 * Chooses the observation time for a helicopter save. An entered time must be an
 * exact instant. Null (cleared) means now. When it was not supplied, a changed
 * observation is stamped now; otherwise the stored value stays exactly as it was,
 * even if an older version stored unreadable text.
 */
function resolveHelicopterLastUpdate(input, existing, savedAt) {
  const entered = input.last_update
  if (entered === null) return savedAt
  if (entered !== undefined) {
    if (!isStrictTrackingTimestamp(entered)) {
      throw new Error('Last Update must be a full date and time with a time zone, for example 2026-04-11T14:30:00Z. Clear it to use the time you save.')
    }
    return new Date(Date.parse(entered.trim())).toISOString()
  }
  if (existing === undefined) return savedAt
  const observationChanged = ['lat', 'lon', 'altitude', 'speed', 'heading']
    .some((field) => (input[field] ?? null) !== existing[field])
  return observationChanged ? savedAt : existing.last_update
}

/**
 * Audit-event metadata for the generic upsert/delete helpers, keeping Electron's
 * emitted event types and detail payloads in lock-step with the Rust reference
 * (`src-tauri/src/persistence.rs`) and the browser harness. Each entry names the
 * create/update/delete event types and builds the operator-facing detail object
 * recorded against the mission timeline.
 */
const AUDIT_EVENT_TABLES = {
  markers: {
    created: 'marker_created',
    updated: 'marker_updated',
    deleted: 'marker_deleted',
    upsertDetails: (row) => ({
      marker_id: row.id,
      marker_type: row.type,
      name: row.name,
      display_order: row.display_order,
      updated_by: row.updated_by ?? null,
      coordinator_ids: row.coordinator_ids ?? null,
      attachment_path: row.attachment_path ?? null,
    }),
    deleteDetails: (row) => ({
      marker_id: row.id,
      marker_type: row.type,
      name: row.name,
    }),
  },
  drawings: {
    created: 'drawing_created',
    updated: 'drawing_updated',
    deleted: 'drawing_deleted',
    upsertDetails: (row) => ({
      drawing_id: row.id,
      drawing_type: row.type,
      name: row.name,
      display_order: row.display_order,
    }),
    deleteDetails: (row) => ({
      drawing_id: row.id,
      drawing_type: row.type,
      name: row.name,
    }),
  },
  helicopters: {
    created: 'helicopter_created',
    updated: 'helicopter_updated',
    deleted: 'helicopter_deleted',
    upsertDetails: (row) => ({
      helicopter_id: row.id,
      slot_key: row.slot_key,
      call_sign: row.call_sign,
      hex_id: row.hex_id ?? null,
      last_update: row.last_update,
    }),
    deleteDetails: (row) => ({
      helicopter_id: row.id,
      slot_key: row.slot_key,
      call_sign: row.call_sign,
    }),
  },
  gpx_track_imports: {
    created: 'gpx_import_created',
    updated: 'gpx_import_updated',
    deleted: 'gpx_import_deleted',
    upsertDetails: (row) => ({
      gpx_import_id: row.id,
      source_path: row.source_path,
      file_name: row.file_name,
      display_name: row.display_name,
    }),
    deleteDetails: (row) => ({
      gpx_import_id: row.id,
      source_path: row.source_path,
      file_name: row.file_name,
      display_name: row.display_name,
    }),
  },
}

const IMMUTABLE_UPSERT_COLUMNS = {
  markers: new Set(['id', 'mission_id', 'created_at']),
  drawings: new Set(['id', 'mission_id', 'created_at']),
  gpx_track_imports: new Set(['id', 'mission_id', 'imported_at']),
}

function upsertById(db, table, input, defaults) {
  const row = defaults(input)
  const existing = db.prepare(`SELECT id, mission_id FROM ${table} WHERE id = ?`).get(row.id)
  const missionId = existing?.mission_id ?? input.mission_id
  if (existing !== undefined && existing.mission_id !== input.mission_id) {
    throw new Error(`Cannot move ${table} row ${row.id} to a different mission.`)
  }
  ensureWritableMission(db, missionId)
  const columns = Object.keys(row)
  const placeholders = columns.map(() => '?').join(', ')
  const immutableColumns = IMMUTABLE_UPSERT_COLUMNS[table] ?? new Set(['id'])
  const assignments = columns
    .filter((column) => !immutableColumns.has(column))
    .map((column) => `${column} = excluded.${column}`)
    .join(', ')
  const audit = AUDIT_EVENT_TABLES[table]
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${assignments}`).run(...columns.map((column) => row[column]))
    insertEvent(
      db,
      missionId,
      existing === undefined ? audit.created : audit.updated,
      row.updated_at ?? now(),
      audit.upsertDetails(row),
    )
  })
  transaction()
  return getById(db, table, row.id, table)
}

/** Indexed edit token only. Do not copy it into evidence snapshots or infer it from wall time. */
function evidenceSelect(table) {
  if (table !== 'markers' && table !== 'drawings') return `SELECT * FROM ${table}`
  // Every marker can become a clue in one edit. Drawing types are fixed in the editor.
  const kind = table === 'markers' ? 'marker' : 'drawing'
  const revision = `(
    SELECT COALESCE(MAX(v.version_sequence), 0) FROM mission_object_versions v
    WHERE v.mission_id = ${table}.mission_id AND v.object_type = '${kind}' AND v.object_id = ${table}.id
  )`
  const projection = table === 'markers' ? revision : `CASE WHEN type = 'search_area' THEN ${revision} END`
  return `SELECT *, ${projection} AS day_revision FROM ${table}`
}

function stripUnusedDayRevision(row) {
  if (row?.day_revision === null) delete row.day_revision
  return row
}

function listDayEvidence(db, table, missionId) {
  return all(db, `${evidenceSelect(table)} WHERE mission_id = ? AND retired_at IS NULL
    ORDER BY display_order ASC, name ASC`, missionId).map(stripUnusedDayRevision)
}

/** Persists one current projection and its complete immutable version/audit identity atomically. */
function upsertVersionedById(
  db,
  evidenceVersionStore,
  table,
  objectType,
  input,
  defaults,
) {
  const row = defaults(input)
  const existing = db.prepare(`${evidenceSelect(table)} WHERE id = ?`).get(row.id)
  const missionId = existing?.mission_id ?? input.mission_id
  if (existing !== undefined && existing.mission_id !== input.mission_id) {
    throw new Error(`Cannot move ${table} row ${row.id} to a different mission.`)
  }
  if (existing?.retired_at !== null && existing?.retired_at !== undefined) {
    throw new Error(`Cannot update retired ${objectType} evidence ${row.id}.`)
  }
  ensureWritableMission(db, missionId)
  if (table === 'markers') {
    row.entered_irish_grid_ref = retainMarkerGridReference(row, existing)
  }
  if (table === 'markers' || table === 'drawings') {
    row[table === 'markers' ? 'received_day_id' : 'search_day_ids_json'] = dayAssociation(input, existing,
      id => db.prepare('SELECT 1 FROM outings WHERE mission_id = ? AND id = ?').get(missionId, id))
  }
  const columns = Object.keys(row)
  const placeholders = columns.map(() => '?').join(', ')
  const immutableColumns = IMMUTABLE_UPSERT_COLUMNS[table] ?? new Set(['id'])
  const assignments = columns
    .filter((column) => !immutableColumns.has(column))
    .map((column) => `${column} = excluded.${column}`)
    .join(', ')
  const audit = AUDIT_EVENT_TABLES[table]
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${assignments}`).run(...columns.map((column) => row[column]))
    const projected = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(row.id)
    const timestamp = projected.updated_at ?? now()
    const details = audit.upsertDetails(projected)
    // Keep the label the operator saw, even when the outing is later renamed.
    if (table === 'markers' && (projected.received_day_id || existing?.received_day_id)) {
      details.received_day_id = projected.received_day_id
      details.received_day_label = projected.received_day_id === null ? null :
        db.prepare('SELECT label FROM outings WHERE mission_id = ? AND id = ?').pluck().get(missionId, projected.received_day_id)
    }
    if (table === 'drawings' && (projected.search_day_ids_json || existing?.search_day_ids_json)) {
      const label = db.prepare('SELECT label FROM outings WHERE mission_id = ? AND id = ?').pluck()
      details.search_day_labels = areaDays(projected.search_day_ids_json).map(id => label.get(missionId, id))
    }
    const auditEventId = insertEvent(
      db,
      missionId,
      existing === undefined ? audit.created : audit.updated,
      timestamp,
      details,
    )
    evidenceVersionStore.recordVersion({
      missionId,
      objectType,
      objectId: row.id,
      operation: existing === undefined ? 'created' : 'updated',
      effectiveAt: timestamp,
      recordedAt: timestamp,
      state: projected,
      actor: projected.updated_by ?? null,
      auditEventId,
    })
  })
  transaction()
  return getById(db, table, row.id, table)
}

/** Replaces destructive deletion with an append-only retirement revision. */
function retireVersionedById(db, evidenceVersionStore, table, objectType, id) {
  const existing = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
  if (existing === undefined || existing.retired_at !== null) return false
  ensureWritableMission(db, existing.mission_id)
  const audit = AUDIT_EVENT_TABLES[table]
  const timestamp = now()
  const actor = existing.updated_by ?? null
  const transaction = db.transaction(() => {
    db.prepare(`UPDATE ${table} SET retired_at = ?, retired_by = ? WHERE id = ?`)
      .run(timestamp, actor, id)
    const projected = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
    const auditEventId = insertEvent(
      db,
      existing.mission_id,
      audit.deleted,
      timestamp,
      { ...audit.deleteDetails(existing), retired: true },
    )
    evidenceVersionStore.recordVersion({
      missionId: existing.mission_id,
      objectType,
      objectId: id,
      operation: 'retired',
      effectiveAt: timestamp,
      recordedAt: timestamp,
      state: projected,
      actor,
      auditEventId,
    })
  })
  transaction()
  return true
}

/** Normalizes one renderer-owned marker before any lookup or JSON version serialization. */
function normalizeMarkerMutation(input) {
  const candidate = normalizeMutableEvidenceRecord(input, 'Marker')
  const markerType = normalizeBoundedEvidenceRequiredText(
    candidate.type, 'Marker type', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
  if (!['ipp_lkp', 'clue', 'hazard', 'casualty'].includes(markerType)) {
    throw new Error('Marker type is invalid.')
  }
  return {
    id: normalizeBoundedEvidenceOptionalText(
      candidate.id, 'Marker identity', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    mission_id: normalizeBoundedEvidenceRequiredText(
      candidate.mission_id, 'Marker mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: markerType,
    received_day_id: candidate.received_day_id,
    expected_day: candidate.expected_day,
    expected_day_revision: candidate.expected_day_revision,
    name: normalizeBoundedEvidenceRequiredText(
      candidate.name, 'Marker name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBoundedEvidenceOptionalText(
      candidate.description, 'Marker description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    lat: normalizeRequiredFiniteEvidenceNumber(candidate.lat, 'Marker latitude'),
    lon: normalizeRequiredFiniteEvidenceNumber(candidate.lon, 'Marker longitude'),
    irish_grid_e: normalizeRequiredSafeInteger(candidate.irish_grid_e, 'Marker ITM easting'),
    irish_grid_n: normalizeRequiredSafeInteger(candidate.irish_grid_n, 'Marker ITM northing'),
    entered_irish_grid_ref: normalizeMarkerGridReference(candidate.entered_irish_grid_ref),
    display_order: normalizeRequiredSafeInteger(candidate.display_order, 'Marker display order'),
    subject_category: normalizeMarkerShortText(candidate.subject_category, 'subject category'),
    clue_type: normalizeMarkerShortText(candidate.clue_type, 'clue type'),
    confidence: normalizeOptionalFiniteEvidenceNumber(candidate.confidence, 'Marker confidence'),
    found_by: normalizeMarkerShortText(candidate.found_by, 'found by'),
    hazard_type: normalizeMarkerShortText(candidate.hazard_type, 'hazard type'),
    severity: normalizeMarkerShortText(candidate.severity, 'severity'),
    condition: normalizeMarkerShortText(candidate.condition, 'condition'),
    treatment: normalizeMarkerTreatment(candidate.treatment),
    evacuation_priority: normalizeMarkerShortText(
      candidate.evacuation_priority, 'evacuation priority',
    ),
    label_size: normalizeOptionalSafeInteger(candidate.label_size, 'Marker label size'),
    updated_by: normalizeMarkerShortText(candidate.updated_by, 'coordinator'),
    coordinator_ids: normalizeBoundedEvidenceOptionalText(
      candidate.coordinator_ids, 'Marker coordinator ids', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    attachment_path: normalizeBoundedEvidenceOptionalText(
      candidate.attachment_path, 'Marker attachment path', MAX_MUTABLE_EVIDENCE_PATH_LENGTH,
    ),
  }
}

/** Normalizes one optional marker short-text field. */
function normalizeMarkerShortText(value, label) {
  return normalizeBoundedEvidenceOptionalText(
    value, `Marker ${label}`, MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
}

/** Normalizes one cumulative casualty treatment log inside its evidence envelope. */
function normalizeMarkerTreatment(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error('Marker treatment log must be text.')
  const normalized = value.trim()
  if (normalized === '') return null
  if (Buffer.byteLength(normalized, 'utf8') > MAX_MARKER_TREATMENT_LOG_BYTES) {
    throw new Error(
      `Marker treatment log must be ${MAX_MARKER_TREATMENT_LOG_BYTES} UTF-8 bytes or fewer. `
      + 'Earlier saved entries remain preserved; shorten only the newest unsaved update.',
    )
  }
  return normalized
}

function markerDefaults(input) {
  validateLatLon(input.lat, input.lon, 'Marker')
  const timestamp = now()
  return {
    id: input.id ?? randomUUID(),
    mission_id: input.mission_id,
    type: input.type,
    name: input.name,
    description: input.description ?? null,
    lat: input.lat,
    lon: input.lon,
    irish_grid_e: input.irish_grid_e,
    irish_grid_n: input.irish_grid_n,
    entered_irish_grid_ref: input.entered_irish_grid_ref,
    created_at: timestamp,
    updated_at: timestamp,
    display_order: input.display_order,
    subject_category: input.subject_category ?? null,
    clue_type: input.clue_type ?? null,
    confidence: input.confidence ?? null,
    found_by: input.found_by ?? null,
    hazard_type: input.hazard_type ?? null,
    severity: input.severity ?? null,
    condition: input.condition ?? null,
    treatment: input.treatment ?? null,
    evacuation_priority: input.evacuation_priority ?? null,
    label_size: input.label_size ?? null,
    updated_by: input.updated_by ?? null,
    coordinator_ids: input.coordinator_ids ?? null,
    attachment_path: input.attachment_path ?? null,
  }
}

function drawingDefaults(input) {
  const timestamp = now()
  return {
    id: input.id ?? randomUUID(),
    mission_id: input.mission_id,
    type: input.type,
    name: input.name,
    description: input.description ?? null,
    color: input.color ?? null,
    width: input.width ?? null,
    distance_m: input.distance_m ?? null,
    temporary_measure: input.temporary_measure === undefined || input.temporary_measure === null ? null : Number(Boolean(input.temporary_measure)),
    label: input.label ?? null,
    display_order: input.display_order,
    geometry_json: input.geometry_json,
    metadata_json: input.metadata_json ?? null,
    created_at: timestamp,
    updated_at: timestamp,
  }
}

/** Normalizes any non-search drawing before persistence and immutable versioning. */
function normalizeDrawingMutation(input, retainedBearing) {
  const candidate = normalizeMutableEvidenceRecord(input, 'Drawing')
  const drawingType = normalizeBoundedEvidenceRequiredText(
    candidate.type, 'Drawing type', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
  if (!['line', 'range_ring', 'bearing_line', 'search_sector', 'text_label'].includes(drawingType)) {
    throw new Error('Drawing type is invalid.')
  }
  return {
    id: normalizeBoundedEvidenceOptionalText(
      candidate.id, 'Drawing identity', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    mission_id: normalizeBoundedEvidenceRequiredText(
      candidate.mission_id, 'Drawing mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: drawingType,
    search_day_ids_json: candidate.search_day_ids_json,
    name: normalizeBoundedEvidenceRequiredText(
      candidate.name, 'Drawing name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBoundedEvidenceOptionalText(
      candidate.description, 'Drawing description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    color: normalizeBoundedEvidenceOptionalText(
      candidate.color, 'Drawing colour', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    width: normalizeOptionalFiniteEvidenceNumber(candidate.width, 'Drawing width'),
    distance_m: normalizeOptionalFiniteEvidenceNumber(candidate.distance_m, 'Drawing distance'),
    temporary_measure: normalizeOptionalEvidenceBoolean(
      candidate.temporary_measure, 'Drawing temporary measure',
    ),
    label: retainedBearing ? retainedBearing.label : normalizeBoundedEvidenceOptionalText(
      candidate.label, 'Drawing label', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    display_order: normalizeRequiredSafeInteger(
      candidate.display_order, 'Drawing display order',
    ),
    geometry_json: retainedBearing ? retainedBearing.geometry_json : normalizeMutableEvidenceGeometryJson(
      candidate.geometry_json, 'Drawing geometry',
    ),
    metadata_json: retainedBearing ? retainedBearing.metadata_json : normalizeBoundedEvidenceOptionalJson(
      candidate.metadata_json, 'Drawing metadata', MAX_MUTABLE_EVIDENCE_METADATA_BYTES,
    ),
  }
}

/** Reuses retained bearing evidence only when the submitted fields match the existing row exactly. */
function readUnchangedBearingEvidence(db, input) {
  if ((input?.type !== 'line' && input?.type !== 'bearing_line') || typeof input.id !== 'string') return undefined
  const saved = db.prepare(`SELECT type, mission_id, label, geometry_json, metadata_json
    FROM drawings WHERE id = ?`).get(input.id)
  if (saved?.type === input.type && saved.mission_id === input.mission_id
    && saved.label === input.label && saved.geometry_json === input.geometry_json && saved.metadata_json === input.metadata_json) return saved
  return undefined
}

/** Normalizes the complete UI-owned search-area drawing envelope before persistence. */
function normalizeSearchAreaDrawingMutation(input) {
  const candidate = normalizeSearchOperationRecord(input, 'Search area drawing')
  return {
    id: normalizeOptionalSearchOperationIdentity(candidate.id, 'Search area identity'),
    mission_id: normalizeBoundedRequiredText(
      candidate.mission_id, 'Search area mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    type: 'search_area',
    search_day_ids_json: candidate.search_day_ids_json,
    expected_day: candidate.expected_day,
    expected_day_revision: candidate.expected_day_revision,
    name: normalizeBoundedRequiredText(
      candidate.name, 'Search area name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    description: normalizeBoundedOptionalTextValue(
      candidate.description, 'Search area description', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    color: normalizeBoundedOptionalTextValue(
      candidate.color, 'Search area colour', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    width: normalizeOptionalFiniteSearchNumber(candidate.width, 'Search area width'),
    distance_m: normalizeOptionalFiniteSearchNumber(
      candidate.distance_m, 'Search area distance',
    ),
    temporary_measure: normalizeOptionalSearchBoolean(
      candidate.temporary_measure, 'Search area temporary-measure flag',
    ),
    label: normalizeBoundedOptionalTextValue(
      candidate.label, 'Search area label', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    display_order: normalizeSearchDisplayOrder(candidate.display_order),
    geometry_json: normalizeSearchAreaGeometryJson(candidate.geometry_json),
    metadata_json: normalizeBoundedOptionalJsonText(
      candidate.metadata_json,
      'Search area metadata',
      MAX_SEARCH_AREA_GEOMETRY_LENGTH,
    ),
  }
}

/** Normalizes a stable search-area mutation before any database lookup. */
function normalizeSearchAreaMutation(input) {
  const candidate = normalizeSearchOperationRecord(input, 'Search area')
  const status = candidate.status === undefined
    ? undefined
    : normalizeSearchAreaStatus(candidate.status)
  return {
    id: normalizeOptionalSearchOperationIdentity(candidate.id, 'Search area identity'),
    mission_id: normalizeBoundedRequiredText(
      candidate.mission_id, 'Search area mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    name: normalizeBoundedRequiredText(
      candidate.name, 'Search area name', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    status,
    geometry_json: normalizeSearchAreaGeometryJson(candidate.geometry_json),
    legacy_drawing_id: normalizeOptionalSearchOperationIdentity(
      candidate.legacy_drawing_id, 'Search area legacy drawing identity',
    ),
    updated_by: normalizeBoundedOptionalTextValue(
      candidate.updated_by, 'Search area coordinator', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    effective_at: normalizeOptionalStrictSearchTimestamp(
      candidate.effective_at, 'Search area effective time',
    ),
  }
}

/** Normalizes an assignment mutation before any database lookup or list processing. */
function normalizeSearchAssignmentMutation(input) {
  const candidate = normalizeSearchOperationRecord(input, 'Search assignment')
  return {
    id: normalizeOptionalSearchOperationIdentity(candidate.id, 'Search assignment identity'),
    mission_id: normalizeBoundedRequiredText(
      candidate.mission_id, 'Search assignment mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    search_area_id: normalizeBoundedRequiredText(
      candidate.search_area_id, 'Search assignment area', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    outing_id: normalizeBoundedRequiredText(
      candidate.outing_id, 'Search assignment outing', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    team_id: normalizeBoundedRequiredText(
      candidate.team_id, 'Search assignment team', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    participant_ids: normalizeIdList(
      candidate.participant_ids, 'Search assignment participant links',
    ),
    notes: normalizeBoundedOptionalTextValue(
      candidate.notes, 'Search assignment notes', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    updated_by: normalizeBoundedOptionalTextValue(
      candidate.updated_by,
      'Search assignment coordinator',
      MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    effective_at: normalizeOptionalStrictSearchTimestamp(
      candidate.effective_at, 'Search assignment effective time',
    ),
  }
}

/** Normalizes a coordinator-declared pass before any database lookup or list processing. */
function normalizeSearchPassMutation(input) {
  const candidate = normalizeSearchOperationRecord(input, 'Search pass')
  const endedAt = candidate.ended_at === null || candidate.ended_at === undefined
    ? null
    : normalizeStrictSearchTimestamp(candidate.ended_at, 'Search pass end time')
  return {
    id: normalizeOptionalSearchOperationIdentity(candidate.id, 'Search pass identity'),
    mission_id: normalizeBoundedRequiredText(
      candidate.mission_id, 'Search pass mission', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    search_area_id: normalizeBoundedRequiredText(
      candidate.search_area_id, 'Search pass area', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    assignment_id: normalizeBoundedRequiredText(
      candidate.assignment_id, 'Search pass assignment', MAX_SEARCH_OPERATION_ID_LENGTH,
    ),
    started_at: normalizeStrictSearchTimestamp(candidate.started_at, 'Search pass start time'),
    ended_at: endedAt,
    outcome: normalizeSearchPassOutcome(candidate.outcome),
    notes: normalizeBoundedOptionalTextValue(
      candidate.notes, 'Search pass notes', MAX_SEARCH_OPERATION_NOTES_LENGTH,
    ),
    coordinator_name: normalizeBoundedRequiredText(
      candidate.coordinator_name,
      'Search pass coordinator',
      MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
    ),
    advisory_coverage_json:
      candidate.advisory_coverage_json === null
      || candidate.advisory_coverage_json === undefined
        ? undefined
        : normalizeBoundedOptionalJsonText(
          candidate.advisory_coverage_json,
          'Search pass advisory coverage',
          MAX_SEARCH_ADVISORY_COVERAGE_LENGTH,
        ),
    participant_ids: normalizeOptionalSearchIdList(
      candidate.participant_ids, 'Search pass participant links',
    ),
    clue_ids: normalizeOptionalSearchIdList(candidate.clue_ids, 'Search pass clue links'),
    track_evidence_ids: normalizeOptionalSearchIdList(
      candidate.track_evidence_ids, 'Search pass track links',
    ),
  }
}

function upsertDrawingEvidence(db, versionStore, input) {
  const transaction = db.transaction(() => {
    const normalizedInput = input?.type === 'search_area'
      ? normalizeSearchAreaDrawingMutation(input)
      : normalizeDrawingMutation(input, readUnchangedBearingEvidence(db, input))
    const drawing = upsertVersionedById(
      db, versionStore, 'drawings', 'drawing', normalizedInput, drawingDefaults,
    )
    if (drawing.type === 'search_area') {
      upsertSearchArea(db, versionStore, {
        id: drawing.id,
        mission_id: drawing.mission_id,
        name: drawing.name,
        status: 'active',
        geometry_json: drawing.geometry_json,
        legacy_drawing_id: drawing.id,
        effective_at: drawing.updated_at,
      })
    }
    return drawing
  })
  return transaction()
}

/**
 * Saves a new drawing and shows its layer in one SQLite transaction [DON-406].
 *
 * The drawing, the layer rows that make it visible and every audit event are
 * committed together or not at all, so a new drawing is never saved into a
 * hidden layer and a failure leaves nothing behind. Every row is keyed by the
 * drawing's own mission, and that mission must be the one running (active or
 * paused): a save made in one mission cannot change another, and a save that
 * arrives after its mission was finished is refused, even if that mission was
 * later unlocked for correction. Refuses a drawing that already exists; edits use the plain upsert and
 * never change what is shown. A map whose saved drawings did not load cannot
 * know the last place in the order, so a place at or before a current drawing
 * is moved to the end [DON-493]. Returns the drawing and the layer rows changed.
 */
function createDrawingShown(db, versionStore, input) {
  const transaction = db.transaction(() => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (id !== '' && db.prepare('SELECT 1 FROM drawings WHERE id = ?').get(id) !== undefined) {
      throw new Error(`Drawing ${id} already exists; only a new drawing can be saved this way.`)
    }
    // New drawings come only from the map of the running mission. A mission
    // unlocked for correction takes corrections to its record, not new drawings.
    const missionId = typeof input?.mission_id === 'string' ? input.mission_id.trim() : ''
    if (missionId !== '' && getActiveMission(db)?.id !== missionId) {
      throw new Error(`Mission ${missionId} is not the mission that is running, so the new drawing was not saved.`)
    }
    const last = db.prepare('SELECT MAX(display_order) AS place FROM drawings WHERE mission_id = ? AND retired_at IS NULL').get(missionId).place
    const placed = last !== null && Number.isSafeInteger(input?.display_order) && input.display_order <= last
      ? { ...input, display_order: last + 1 } : input
    const drawing = upsertDrawingEvidence(db, versionStore, placed)
    return { drawing, catalogEntries: showNewDrawingLayer(db, drawing) }
  })
  return transaction.immediate()
}

function retireDrawingEvidence(db, versionStore, drawingId) {
  const normalizedDrawingId = normalizeBoundedRequiredText(
    drawingId,
    'Drawing identity',
    MAX_SEARCH_OPERATION_ID_LENGTH,
  )
  const transaction = db.transaction(() => {
    const drawing = db.prepare('SELECT * FROM drawings WHERE id = ?').get(normalizedDrawingId)
    if (drawing === undefined || drawing.retired_at !== null) return false
    if (drawing.type === 'search_area') retireSearchArea(db, versionStore, normalizedDrawingId, null)
    return retireVersionedById(
      db, versionStore, 'drawings', 'drawing', normalizedDrawingId,
    )
  })
  return transaction()
}

/** Creates or revises one stable search area and its immutable complete state. */
function upsertSearchArea(db, versionStore, input) {
  const normalizedInput = normalizeSearchAreaMutation(input)
  const missionId = normalizedInput.mission_id
  ensureWritableMission(db, missionId)
  const id = normalizedInput.id ?? randomUUID()
  const existing = db.prepare('SELECT * FROM search_areas WHERE id = ?').get(id)
  assertSameMission(existing, missionId, 'search area', id)
  if (existing?.retired_at !== null && existing?.retired_at !== undefined) {
    throw new Error(`Cannot update retired search area ${id}.`)
  }
  const timestamp = now()
  const status = normalizedInput.status ?? existing?.status ?? 'active'
  const row = {
    id,
    mission_id: missionId,
    name: normalizedInput.name,
    status,
    geometry_json: normalizedInput.geometry_json,
    legacy_drawing_id: existing?.legacy_drawing_id ?? normalizedInput.legacy_drawing_id ?? null,
    version_sequence: Number(existing?.version_sequence ?? 0) + 1,
    updated_by: normalizedInput.updated_by,
    created_at: existing?.created_at ?? timestamp,
    updated_at: timestamp,
    retired_at: status === 'retired' ? timestamp : null,
  }
  writeSearchOperationVersion(db, versionStore, {
    table: 'search_areas', objectType: 'search_area', row, existing,
    effectiveAt: normalizedInput.effective_at ?? timestamp,
    actor: row.updated_by,
    operation: status === 'retired' ? 'retired' : undefined,
  })
  return db.prepare('SELECT * FROM search_areas WHERE id = ?').get(id)
}

/** Retires a stable search area while retaining all assignments, passes, and earlier geometry. */
function retireSearchArea(db, versionStore, areaId, actor) {
  const normalizedAreaId = normalizeBoundedRequiredText(
    areaId, 'Search area identity', MAX_SEARCH_OPERATION_ID_LENGTH,
  )
  const normalizedActor = normalizeBoundedOptionalTextValue(
    actor, 'Search area coordinator', MAX_SEARCH_OPERATION_SHORT_TEXT_LENGTH,
  )
  const transaction = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM search_areas WHERE id = ?').get(normalizedAreaId)
    if (existing === undefined || existing.retired_at !== null) return false
    ensureWritableMission(db, existing.mission_id)
    const timestamp = now()
    const row = {
      ...existing,
      status: 'retired',
      version_sequence: Number(existing.version_sequence) + 1,
      updated_by: normalizedActor ?? existing.updated_by,
      updated_at: timestamp,
      retired_at: timestamp,
    }
    writeSearchOperationVersion(db, versionStore, {
      table: 'search_areas',
      objectType: 'search_area',
      row,
      existing,
      effectiveAt: timestamp,
      actor: row.updated_by,
      operation: 'retired',
    })
    return true
  })
  return transaction.immediate()
}

/** Creates or revises one outing-scoped area assignment; repeated assignments stay distinct. */
function upsertSearchAssignment(db, versionStore, input) {
  const normalizedInput = normalizeSearchAssignmentMutation(input)
  const missionId = normalizedInput.mission_id
  ensureWritableMission(db, missionId)
  const areaId = normalizedInput.search_area_id
  const outingId = normalizedInput.outing_id
  const area = db.prepare('SELECT * FROM search_areas WHERE id = ?').get(areaId)
  const outing = db.prepare('SELECT * FROM outings WHERE id = ?').get(outingId)
  if (area?.mission_id !== missionId) throw new Error('Search assignment area is not in this mission.')
  if (area.retired_at !== null || area.status === 'retired') {
    throw new Error(`Cannot assign a retired search area ${area.id}.`)
  }
  if (outing?.mission_id !== missionId) throw new Error('Search assignment outing is not in this mission.')
  const id = normalizedInput.id ?? randomUUID()
  const existing = db.prepare('SELECT * FROM search_assignments WHERE id = ?').get(id)
  assertSameMission(existing, missionId, 'search assignment', id)
  if (existing?.retired_at !== null && existing?.retired_at !== undefined) {
    throw new Error(`Cannot update retired search assignment ${id}.`)
  }
  if (
    existing !== undefined
    && (existing.search_area_id !== area.id || existing.outing_id !== outing.id)
    && db.prepare('SELECT 1 FROM search_passes WHERE assignment_id = ? LIMIT 1').get(id) !== undefined
  ) {
    throw new Error(
      `Cannot change search assignment scope ${id} after a recorded search pass; create a new assignment.`,
    )
  }
  const participantIds = normalizedInput.participant_ids
  const timestamp = now()
  const row = {
    id,
    mission_id: missionId,
    search_area_id: area.id,
    outing_id: outing.id,
    team_id: normalizedInput.team_id,
    participant_ids_json: JSON.stringify(participantIds),
    notes: normalizedInput.notes,
    version_sequence: Number(existing?.version_sequence ?? 0) + 1,
    updated_by: normalizedInput.updated_by,
    created_at: existing?.created_at ?? timestamp,
    updated_at: timestamp,
    retired_at: null,
  }
  writeSearchOperationVersion(db, versionStore, {
    table: 'search_assignments', objectType: 'search_assignment', row, existing,
    effectiveAt: normalizedInput.effective_at ?? timestamp,
    actor: row.updated_by,
    beforeProjection: () => assertParticipantIdsBelongToMission(db, missionId, participantIds),
  })
  return db.prepare('SELECT * FROM search_assignments WHERE id = ?').get(id)
}

/** Records only a coordinator-declared pass outcome; advisory coverage cannot set this field. */
function upsertSearchPass(db, versionStore, input) {
  const normalizedInput = normalizeSearchPassMutation(input)
  const missionId = normalizedInput.mission_id
  ensureWritableMission(db, missionId)
  const mission = readStoredMission(db, missionId)
  const areaId = normalizedInput.search_area_id
  const assignmentId = normalizedInput.assignment_id
  const area = db.prepare('SELECT * FROM search_areas WHERE id = ?').get(areaId)
  const assignment = db.prepare('SELECT * FROM search_assignments WHERE id = ?').get(assignmentId)
  if (area?.mission_id !== missionId) throw new Error('Search pass area is not in this mission.')
  if (area.retired_at !== null || area.status === 'retired') {
    throw new Error(`Cannot record a pass against retired search area ${area.id}.`)
  }
  if (assignment?.mission_id !== missionId || assignment.search_area_id !== area.id) {
    throw new Error('Search pass assignment does not match this mission and area.')
  }
  if (assignment.retired_at !== null) {
    throw new Error(`Cannot record a pass against retired search assignment ${assignment.id}.`)
  }
  const outing = db.prepare('SELECT * FROM outings WHERE id = ?').get(assignment.outing_id)
  if (outing?.mission_id !== missionId) {
    throw new Error('Search pass assignment outing is not in this mission.')
  }
  const id = normalizedInput.id ?? randomUUID()
  const existing = db.prepare('SELECT * FROM search_passes WHERE id = ?').get(id)
  assertSameMission(existing, missionId, 'search pass', id)
  const timestamp = now()
  const startedAt = normalizedInput.started_at
  const endedAt = normalizedInput.ended_at
  if (endedAt !== null && endedAt < startedAt) {
    throw new Error('Search pass end time cannot precede its start time.')
  }
  assertSearchPassWindowWithinOuting({
    mission,
    outing,
    startedAt,
    endedAt,
    currentTime: timestamp,
  })
  if (endedAt === null) {
    throw new Error('A coordinator-declared search pass outcome requires an explicit pass end time.')
  }
  const previousLinks = existing === undefined ? null : readSearchPassLinks(
    db,
    id,
    Number(existing.version_sequence),
  )
  const links = {
    participant_ids: normalizeIdList(
      normalizedInput.participant_ids ?? previousLinks?.participant_ids,
      'Search pass participant links',
    ),
    clue_ids: normalizeIdList(
      normalizedInput.clue_ids ?? previousLinks?.clue_ids,
      'Search pass clue links',
    ),
    track_evidence_ids: normalizeIdList(
      normalizedInput.track_evidence_ids ?? previousLinks?.track_evidence_ids,
      'Search pass track links',
    ),
  }
  const row = {
    id,
    mission_id: missionId,
    search_area_id: area.id,
    assignment_id: assignment.id,
    started_at: startedAt,
    ended_at: endedAt,
    outcome: normalizedInput.outcome,
    notes: normalizedInput.notes,
    coordinator_name: normalizedInput.coordinator_name,
    advisory_coverage_json: normalizedInput.advisory_coverage_json === undefined
      ? existing?.advisory_coverage_json ?? null
      : normalizedInput.advisory_coverage_json,
    version_sequence: Number(existing?.version_sequence ?? 0) + 1,
    created_at: existing?.created_at ?? timestamp,
    updated_at: timestamp,
  }
  writeSearchOperationVersion(db, versionStore, {
    table: 'search_passes', objectType: 'search_pass', row, existing,
    effectiveAt: startedAt,
    actor: row.coordinator_name,
    state: { ...row, ...links, outcome_authority: 'coordinator_declared' },
    beforeProjection: () => assertSearchPassLinksBelongToMission(db, missionId, links),
    afterProjection: () => writeSearchPassLinks(db, id, row.version_sequence, links),
  })
  return { ...db.prepare('SELECT * FROM search_passes WHERE id = ?').get(id), ...links }
}

/** Fails closed when a declared pass is outside its coordinator-owned outing. */
function assertSearchPassWindowWithinOuting(input) {
  const startedAtMs = Date.parse(input.startedAt)
  const endedAtMs = input.endedAt === null ? null : Date.parse(input.endedAt)
  const missionStartMs = Date.parse(input.mission.start_time)
  const outingStartMs = Date.parse(input.outing.started_at)
  const outingEndMs = input.outing.ended_at === null ? null : Date.parse(input.outing.ended_at)
  const currentTimeMs = Date.parse(input.currentTime)
  if (startedAtMs < missionStartMs) {
    throw new Error('Search pass start cannot be before the mission start.')
  }
  if (startedAtMs < outingStartMs) {
    throw new Error('Search pass start cannot be before its assignment outing start.')
  }
  if (startedAtMs > currentTimeMs) {
    throw new Error('Search pass start cannot be in the future.')
  }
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

function writeSearchOperationVersion(db, versionStore, input) {
  const columns = Object.keys(input.row)
  const immutableColumns = new Set(['id', 'mission_id', 'created_at'])
  const assignments = columns
    .filter((column) => !immutableColumns.has(column))
    .map((column) => `${column} = excluded.${column}`)
    .join(', ')
  const operation = input.operation ?? (input.existing === undefined ? 'created' : 'updated')
  const recordedAt = input.row.updated_at
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.row.mission_id)
    input.beforeProjection?.()
    db.prepare(`INSERT INTO ${input.table} (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${assignments}`)
      .run(...columns.map((column) => input.row[column]))
    input.afterProjection?.()
    const auditEventId = insertEvent(
      db,
      input.row.mission_id,
      `${input.objectType}_${operation}`,
      recordedAt,
      { object_id: input.row.id, version_sequence: input.row.version_sequence },
    )
    versionStore.recordVersion({
      missionId: input.row.mission_id,
      objectType: input.objectType,
      objectId: input.row.id,
      operation,
      effectiveAt: input.effectiveAt,
      recordedAt,
      state: input.state ?? input.row,
      actor: input.actor,
      auditEventId,
    })
  })
  transaction.immediate()
}

/** Fails the pass transaction unless every evidence link resolves inside its mission. */
function assertSearchPassLinksBelongToMission(db, missionId, links) {
  assertParticipantIdsBelongToMission(db, missionId, links.participant_ids)
  const readClue = db.prepare(`SELECT 1 FROM markers
    WHERE id = ? AND mission_id = ? AND type = 'clue'`)
  for (const clueId of links.clue_ids) {
    if (readClue.get(clueId, missionId) === undefined) {
      throw new Error(`Search pass clue ${clueId} is not in this mission.`)
    }
  }
  const readTrackEvidence = db.prepare(`SELECT 1 FROM positions
      WHERE id = ? AND mission_id = ?
    UNION ALL
    SELECT 1 FROM gpx_track_imports WHERE id = ? AND mission_id = ? LIMIT 1`)
  for (const trackEvidenceId of links.track_evidence_ids) {
    if (readTrackEvidence.get(
      trackEvidenceId, missionId, trackEvidenceId, missionId,
    ) === undefined) {
      throw new Error(`Search pass track evidence ${trackEvidenceId} is not in this mission.`)
    }
  }
}

/** Rejects invented or cross-mission participant identities atomically. */
function assertParticipantIdsBelongToMission(db, missionId, participantIds) {
  const readParticipant = db.prepare(`SELECT 1 FROM mission_participants
    WHERE id = ? AND mission_id = ?`)
  for (const participantId of participantIds) {
    if (readParticipant.get(participantId, missionId) === undefined) {
      throw new Error(`Search participant ${participantId} is not in this mission.`)
    }
  }
}

/** Returns search passes with their exact current-revision evidence links. */
function listSearchPassRecords(db, missionId) {
  return db.prepare(`SELECT * FROM search_passes WHERE mission_id = ?
    ORDER BY started_at ASC, id ASC`).all(missionId).map((pass) => ({
    ...pass,
    ...readSearchPassLinks(db, pass.id, Number(pass.version_sequence)),
  }))
}

function writeSearchPassLinks(db, passId, versionSequence, links) {
  const rows = [
    ...links.participant_ids.map((targetId) => ['participant', targetId]),
    ...links.clue_ids.map((targetId) => ['clue', targetId]),
    ...links.track_evidence_ids.map((targetId) => ['track', targetId]),
  ]
  for (const [kind, targetId] of rows) {
    db.prepare(`INSERT INTO search_pass_evidence_links (
      pass_id, version_sequence, link_kind, target_id
    ) VALUES (?, ?, ?, ?)`).run(passId, versionSequence, kind, targetId)
  }
}

function readSearchPassLinks(db, passId, versionSequence) {
  const result = { participant_ids: [], clue_ids: [], track_evidence_ids: [] }
  const keyByKind = { participant: 'participant_ids', clue: 'clue_ids', track: 'track_evidence_ids' }
  for (const row of db.prepare(`SELECT link_kind, target_id FROM search_pass_evidence_links
    WHERE pass_id = ? AND version_sequence = ? ORDER BY link_kind, target_id`)
    .all(passId, versionSequence)) {
    result[keyByKind[row.link_kind]].push(row.target_id)
  }
  return result
}

const MAX_LEGACY_GPX_METADATA_CANDIDATES_PER_TURN = 10_000
const MAX_LEGACY_GPX_UNSETTLED_METADATA_CANDIDATES_PER_TURN = 100
const MAX_LEGACY_GPX_UNSAFE_ROWID_CANDIDATES_PER_TURN = 100

/** Quarantines a bounded signed-int64 rowid page entirely inside SQLite's exact integer domain. */
function scanUnsafeLegacyGpxRowids(db, migrationTime, maximumCandidates) {
  const state = db.prepare(`SELECT
      low_scanned_through_rowid > low_target_rowid AS low_pending,
      high_scanned_through_rowid < high_target_rowid AS high_pending
    FROM legacy_gpx_rowid_scan_state WHERE singleton = 1`).get()
  const direction = Number(state.low_pending) === 1
    ? 'low'
    : Number(state.high_pending) === 1 ? 'high' : null
  if (direction === null) return { remaining: 0 }
  const isLow = direction === 'low'
  const pagePredicate = isLow
    ? `source.rowid < scan.low_scanned_through_rowid
       AND source.rowid >= scan.low_target_rowid`
    : `source.rowid > scan.high_scanned_through_rowid
       AND source.rowid <= scan.high_target_rowid`
  const pageOrder = isLow ? 'DESC' : 'ASC'
  const pageBoundary = isLow ? 'MIN(source_rowid)' : 'MAX(source_rowid)'
  const cursorColumn = isLow ? 'low_scanned_through_rowid' : 'high_scanned_through_rowid'
  const targetColumn = isLow ? 'low_target_rowid' : 'high_target_rowid'
  const transaction = db.transaction(() => {
    db.prepare(`WITH page(source_rowid) AS (
        SELECT source.rowid FROM gpx_track_imports AS source
        JOIN legacy_gpx_rowid_scan_state AS scan ON scan.singleton = 1
        WHERE ${pagePredicate}
        ORDER BY source.rowid ${pageOrder} LIMIT ?
      )
      INSERT OR IGNORE INTO legacy_gpx_backfill_quarantine (
        source_rowid, import_id_preview, reason, geometry_bytes,
        source_bytes_base64_bytes, metadata_bytes, detected_at
      ) SELECT source.rowid, substr(source.id, 1, 100),
        'legacy_rowid_outside_safe_envelope',
        length(CAST(source.geometry_json AS BLOB)),
        length(CAST(COALESCE(source.source_bytes_base64, '') AS BLOB)),
        length(CAST(COALESCE(source.metadata_json, '') AS BLOB)), ?
      FROM gpx_track_imports AS source
      JOIN page ON page.source_rowid = source.rowid
      WHERE NOT EXISTS (
        SELECT 1 FROM gpx_import_revisions AS revision WHERE revision.import_id = source.id
      )`).run(maximumCandidates, migrationTime)
    db.prepare(`WITH page(source_rowid) AS (
        SELECT source.rowid FROM gpx_track_imports AS source
        JOIN legacy_gpx_rowid_scan_state AS scan ON scan.singleton = 1
        WHERE ${pagePredicate}
        ORDER BY source.rowid ${pageOrder} LIMIT ?
      )
      UPDATE legacy_gpx_rowid_scan_state
      SET ${cursorColumn} = COALESCE((SELECT ${pageBoundary} FROM page), ${targetColumn}),
        updated_at = ? WHERE singleton = 1`).run(maximumCandidates, migrationTime)
  })
  transaction.immediate()
  const remaining = db.prepare(`SELECT CASE WHEN
      low_scanned_through_rowid > low_target_rowid
      OR high_scanned_through_rowid < high_target_rowid THEN 1 ELSE 0 END AS count
    FROM legacy_gpx_rowid_scan_state WHERE singleton = 1`).get()
  return { remaining: Number(remaining.count) }
}

/** Baselines a hard-bounded pre-v12 GPX slice without inventing source time or byte provenance. */
function backfillLegacyGpxRevisions(
  db,
  migrationTime,
  maximumImports,
  migrateBoundedRows = true,
  maximumCandidates = migrateBoundedRows
    ? MAX_LEGACY_GPX_METADATA_CANDIDATES_PER_TURN
    : maximumImports,
) {
  const unsafeScan = scanUnsafeLegacyGpxRowids(
    db,
    migrationTime,
    Math.min(maximumCandidates, MAX_LEGACY_GPX_UNSAFE_ROWID_CANDIDATES_PER_TURN),
  )
  if (unsafeScan.remaining > 0) return { processed: 0, remaining: 1 }
  const state = db.prepare(`SELECT scanned_through_rowid, scan_target_rowid
    FROM legacy_gpx_backfill_state WHERE singleton = 1`).get()
  const readPageEnd = db.prepare(`SELECT MAX(source_rowid) AS page_end FROM (
      SELECT source.rowid AS source_rowid FROM gpx_track_imports AS source
      WHERE source.rowid > ? AND source.rowid <= ?
      ORDER BY source.rowid ASC LIMIT ?
    )`)
  const readLegacyPage = db.prepare(`SELECT
      source.rowid AS source_rowid,
      substr(source.id, 1, 100) AS import_id_preview,
      length(CAST(source.id AS BLOB)) AS id_bytes,
      length(CAST(source.mission_id AS BLOB)) AS mission_id_bytes,
      length(CAST(source.source_path AS BLOB)) AS source_path_bytes,
      length(CAST(source.file_name AS BLOB)) AS file_name_bytes,
      length(CAST(source.display_name AS BLOB)) AS display_name_bytes,
      length(CAST(source.geometry_json AS BLOB)) AS geometry_bytes,
      length(CAST(COALESCE(source.metadata_json, '') AS BLOB)) AS metadata_bytes,
      length(CAST(COALESCE(source.source_bytes_base64, '') AS BLOB))
        AS source_bytes_base64_bytes
    FROM gpx_track_imports AS source
    WHERE source.rowid > ? AND source.rowid <= ?
      AND NOT EXISTS (
        SELECT 1 FROM gpx_import_revisions AS revision WHERE revision.import_id = source.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM legacy_gpx_backfill_quarantine AS quarantine
        WHERE quarantine.source_rowid = source.rowid
      )
    ORDER BY source.rowid ASC LIMIT ?`)
  const readBoundedLegacy = db.prepare(`SELECT
      source.id, source.mission_id, source.content_sha256, source.source_bytes_base64,
      source.source_path, source.file_name, source.display_name, source.geometry_json,
      source.metadata_json
    FROM gpx_track_imports AS source WHERE source.rowid = ?`)
  const quarantineLegacy = db.prepare(`INSERT OR IGNORE INTO legacy_gpx_backfill_quarantine (
      source_rowid, import_id_preview, reason, geometry_bytes,
      source_bytes_base64_bytes, metadata_bytes, detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const advanceCursor = db.prepare(`UPDATE legacy_gpx_backfill_state
    SET scanned_through_rowid = ?, updated_at = ? WHERE singleton = 1`)
  const insertRevision = db.prepare(`INSERT INTO gpx_import_revisions (
    id, mission_id, import_id, revision_sequence, source_revision_sequence, content_sha256,
    source_bytes_base64, source_path, file_name, display_name, geometry_json,
      metadata_json, timing_class, completeness, recorded_at, audit_event_id
  ) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, 'undated', 'legacy_baseline', ?, NULL)`)
  const updateProjectionGeometry = db.prepare(`UPDATE gpx_track_imports
    SET geometry_json = ? WHERE id = ?`)
  const insertPoint = db.prepare(`INSERT INTO gpx_evidence_points (
    import_id, revision_sequence, segment_index, point_index, track_name,
    lat, lon, elevation, source_time
  ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, NULL)`)
  const insertRejection = db.prepare(`INSERT INTO gpx_evidence_rejections (
    id, import_id, revision_sequence, kind, segment_index, point_index, reason, source_value
  ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)`)
  const pageEnd = Number(readPageEnd.get(
    state.scanned_through_rowid,
    state.scan_target_rowid,
    maximumCandidates,
  )?.page_end ?? state.scan_target_rowid)
  const legacyCandidates = readLegacyPage.all(
    state.scanned_through_rowid,
    pageEnd,
    Math.min(maximumCandidates, MAX_LEGACY_GPX_UNSETTLED_METADATA_CANDIDATES_PER_TURN),
  )
  let processed = 0
  let cursor = Number(state.scanned_through_rowid)
  let persistedCursor = cursor
  let cursorBlocked = false
  for (const candidate of legacyCandidates) {
    if (processed >= maximumImports) break
    const quarantineReason = legacyGpxBackfillQuarantineReason(candidate)
    if (quarantineReason !== null) {
      const quarantineOne = db.transaction(() => {
        quarantineLegacy.run(
          candidate.source_rowid,
          candidate.import_id_preview,
          quarantineReason,
          candidate.geometry_bytes,
          candidate.source_bytes_base64_bytes,
          candidate.metadata_bytes,
          migrationTime,
        )
        if (!cursorBlocked) advanceCursor.run(candidate.source_rowid, migrationTime)
      })
      quarantineOne.immediate()
      if (!cursorBlocked) {
        cursor = Number(candidate.source_rowid)
        persistedCursor = cursor
      }
      processed += 1
      if (processed >= maximumImports) break
      continue
    }
    if (!migrateBoundedRows) {
      cursorBlocked = true
      continue
    }
    if (processed >= maximumImports) break
    const entry = readBoundedLegacy.get(candidate.source_rowid)
    if (entry === undefined) {
      cursor = Number(candidate.source_rowid)
      continue
    }
    const migrateOne = db.transaction(() => {
      const migration = readLegacyGpxMigrationProjection(entry.geometry_json)
      insertRevision.run(
        randomUUID(), entry.mission_id, entry.id, entry.content_sha256 ?? null,
        entry.source_bytes_base64 ?? null, entry.source_path, entry.file_name,
        entry.display_name, entry.geometry_json, entry.metadata_json ?? null,
        migrationTime,
      )
      updateProjectionGeometry.run(migration.geometryJson, entry.id)
      for (const rejection of migration.rejections) {
        insertRejection.run(
          randomUUID(), entry.id, rejection.kind, rejection.segmentIndex,
          rejection.pointIndex, rejection.reason, rejection.sourceValue,
        )
      }
      for (const point of migration.points) {
        insertPoint.run(
          entry.id,
          point.segmentIndex,
          point.pointIndex,
          entry.display_name,
          point.lat,
          point.lon,
          point.elevation,
        )
      }
      advanceCursor.run(candidate.source_rowid, migrationTime)
    })
    migrateOne.immediate()
    cursor = Number(candidate.source_rowid)
    persistedCursor = cursor
    processed += 1
    if (processed >= maximumImports) break
  }
  if (legacyCandidates.length === 0 && cursor < pageEnd) cursor = pageEnd
  if (cursor > persistedCursor) advanceCursor.run(cursor, migrationTime)
  const remaining = cursor < Number(state.scan_target_rowid) ? 1 : 0
  return { processed, remaining }
}

const MAX_INLINE_LEGACY_GPX_GEOMETRY_BYTES = 128 * 1024
const MAX_INLINE_LEGACY_GPX_SOURCE_BYTES = 128 * 1024
const MAX_INLINE_LEGACY_GPX_METADATA_BYTES = 100 * 1024

/** Classifies one legacy row using only SQLite-side byte lengths before selecting its text. */
function legacyGpxBackfillQuarantineReason(candidate) {
  if (Number(candidate.geometry_bytes) > MAX_INLINE_LEGACY_GPX_GEOMETRY_BYTES) {
    return 'legacy_geometry_over_byte_envelope'
  }
  if (Number(candidate.source_bytes_base64_bytes) > MAX_INLINE_LEGACY_GPX_SOURCE_BYTES) {
    return 'legacy_source_bytes_over_byte_envelope'
  }
  if (Number(candidate.metadata_bytes) > MAX_INLINE_LEGACY_GPX_METADATA_BYTES) {
    return 'legacy_metadata_over_byte_envelope'
  }
  if (Number(candidate.id_bytes) > 1_000 || Number(candidate.mission_id_bytes) > 1_000
    || Number(candidate.file_name_bytes) > 1_000 || Number(candidate.display_name_bytes) > 1_000
    || Number(candidate.source_path_bytes) > 10_000) {
    return 'legacy_identity_over_byte_envelope'
  }
  return null
}

/** Produces a bounded legacy projection without scanning arbitrarily large coordinate arrays. */
function readLegacyGpxMigrationProjection(geometryJson) {
  if (Buffer.byteLength(geometryJson, 'utf8') > MAX_INLINE_LEGACY_GPX_GEOMETRY_BYTES) {
    return {
      geometryJson: '{"type":"MultiLineString","coordinates":[]}',
      points: [],
      rejections: [{
        kind: 'segment', segmentIndex: -1, pointIndex: null,
        reason: 'Legacy geometry exceeds the bounded startup migration budget; the original artifact is retained in the immutable baseline revision but is not reconstructed as exact point evidence.',
        sourceValue: null,
      }],
    }
  }
  try {
    const parsed = JSON.parse(geometryJson)
    const segments = parsed?.type === 'LineString'
      ? [parsed.coordinates]
      : parsed?.type === 'MultiLineString' ? parsed.coordinates : null
    if (!Array.isArray(segments)) throw new Error('unsupported geometry')
    const points = []
    const rejections = []
    const displaySegments = []
    for (const [segmentIndex, segment] of segments.entries()) {
      if (!Array.isArray(segment)) {
        rejections.push({
          kind: 'segment', segmentIndex, pointIndex: null,
          reason: 'invalid_segment', sourceValue: boundedLegacyGpxSourceValue(segment),
        })
        continue
      }
      const displayPoints = []
      for (const [pointIndex, coordinate] of segment.entries()) {
        if (!Array.isArray(coordinate)) {
          rejections.push({
            kind: 'point', segmentIndex, pointIndex,
            reason: 'invalid_coordinates', sourceValue: boundedLegacyGpxSourceValue(coordinate),
          })
          continue
        }
        const lon = Number(coordinate[0])
        const lat = Number(coordinate[1])
        if (!Number.isFinite(lat) || lat < -90 || lat > 90
          || !Number.isFinite(lon) || lon < -180 || lon > 180) {
          rejections.push({
            kind: 'point', segmentIndex, pointIndex,
            reason: 'invalid_coordinates', sourceValue: boundedLegacyGpxSourceValue(coordinate),
          })
          continue
        }
        const elevationSource = coordinate[2]
        const elevation = elevationSource === undefined || elevationSource === null
          ? null
          : Number(elevationSource)
        if (elevation !== null && !Number.isFinite(elevation)) {
          rejections.push({
            kind: 'point', segmentIndex, pointIndex,
            reason: 'invalid_elevation', sourceValue: boundedLegacyGpxSourceValue(elevationSource),
          })
        }
        points.push({
          segmentIndex, pointIndex, lat, lon,
          elevation: elevation !== null && Number.isFinite(elevation) ? elevation : null,
        })
        displayPoints.push([lon, lat])
      }
      if (displayPoints.length >= 2) {
        displaySegments.push(displayPoints)
      } else {
        rejections.push({
          kind: 'segment', segmentIndex, pointIndex: null,
          reason: 'insufficient_segment_points', sourceValue: String(displayPoints.length),
        })
      }
    }
    return {
      geometryJson: JSON.stringify({ type: 'MultiLineString', coordinates: displaySegments }),
      points,
      rejections,
    }
  } catch {
    return {
      geometryJson: '{"type":"MultiLineString","coordinates":[]}',
      points: [],
      rejections: [{
        kind: 'segment', segmentIndex: -1, pointIndex: null,
        reason: 'Legacy geometry could not be rendered safely; the original artifact is retained in the immutable baseline revision.',
        sourceValue: null,
      }],
    }
  }
}

/** Bounds legacy source fragments retained beside explicit migration rejections. */
function boundedLegacyGpxSourceValue(value) {
  try {
    return JSON.stringify(value).slice(0, 500)
  } catch {
    return String(value).slice(0, 500)
  }
}

function normalizeIdList(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('Search operation evidence links must be a list.')
  if (value.length > MAX_SEARCH_OPERATION_LINK_COUNT) {
    throw new Error(`${label} may contain at most ${MAX_SEARCH_OPERATION_LINK_COUNT} identities.`)
  }
  return [...new Set(value.map((entry) => normalizeBoundedRequiredText(
    entry,
    label,
    MAX_SEARCH_OPERATION_ID_LENGTH,
  )))].sort()
}

function normalizeBoundedRequiredText(value, label, maximumLength) {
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

/** Validates a correction authority field using the IPC's byte and control policy. */
function normalizeCorrectionAuthorityInput(value, label, maximumBytes) {
  if (typeof value !== 'string'
    || value.trim() === ''
    || Buffer.byteLength(value, 'utf8') > maximumBytes
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} is invalid.`)
  }
  return value.trim()
}

function normalizeBoundedOptionalTextValue(value, label, maximumLength) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  if (value.length > maximumLength) {
    throw new Error(`${label} must be ${maximumLength} characters or fewer.`)
  }
  const normalized = value.trim()
  if (normalized === '') return null
  return normalized
}

function normalizeSearchOperationRecord(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} input must be an object.`)
  }
  return value
}

function normalizeOptionalSearchOperationIdentity(value, label) {
  if (value === undefined || value === null) return null
  return normalizeBoundedRequiredText(value, label, MAX_SEARCH_OPERATION_ID_LENGTH)
}

function normalizeOptionalSearchIdList(value, label) {
  if (value === undefined || value === null) return undefined
  return normalizeIdList(value, label)
}

function normalizeSearchAreaStatus(value) {
  if (value !== 'active' && value !== 'retired') {
    throw new Error('Search area status is invalid.')
  }
  return value
}

function normalizeSearchPassOutcome(value) {
  if (value !== 'full' && value !== 'partial' && value !== 'aborted') {
    throw new Error('Search pass coordinator outcome is invalid.')
  }
  return value
}

function normalizeSearchDisplayOrder(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('Search area display order must be a finite integer.')
  }
  return value
}

function normalizeOptionalFiniteSearchNumber(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`)
  }
  return value
}

function normalizeOptionalSearchBoolean(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new Error(`${label} must be true or false.`)
  return value
}

function normalizeBoundedOptionalJsonText(value, label, maximumLength) {
  const normalized = normalizeBoundedOptionalTextValue(value, label, maximumLength)
  if (normalized === null) return null
  try {
    JSON.parse(normalized)
  } catch {
    throw new Error(`${label} must be valid JSON text.`)
  }
  return normalized
}

/** Requires a plain evidence mutation envelope before field reads. */
function normalizeMutableEvidenceRecord(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} evidence input is invalid.`)
  }
  return value
}

/** Normalizes one required evidence string using its UTF-8 persistence envelope. */
function normalizeBoundedEvidenceRequiredText(value, label, maximumBytes) {
  if (typeof value !== 'string') throw new Error(`${label} is invalid.`)
  const normalized = value.trim()
  if (normalized === '' || Buffer.byteLength(normalized, 'utf8') > maximumBytes) {
    throw new Error(`${label} is invalid.`)
  }
  return normalized
}

/** Normalizes one optional evidence string using its UTF-8 persistence envelope. */
function normalizeBoundedEvidenceOptionalText(value, label, maximumBytes) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`${label} is invalid.`)
  const normalized = value.trim()
  if (normalized === '') return null
  if (Buffer.byteLength(normalized, 'utf8') > maximumBytes) {
    throw new Error(`${label} is invalid.`)
  }
  return normalized
}

/** Normalizes one optional bounded JSON string without retaining parsed renderer objects. */
function normalizeBoundedEvidenceOptionalJson(value, label, maximumBytes) {
  const normalized = normalizeBoundedEvidenceOptionalText(value, label, maximumBytes)
  if (normalized === null) return null
  try {
    JSON.parse(normalized)
  } catch {
    throw new Error(`${label} is invalid.`)
  }
  return normalized
}

/** Requires one finite renderer number without coercion. */
function normalizeRequiredFiniteEvidenceNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} is invalid.`)
  }
  return value
}

/** Normalizes one optional finite renderer number without coercion. */
function normalizeOptionalFiniteEvidenceNumber(value, label) {
  if (value === undefined || value === null) return null
  return normalizeRequiredFiniteEvidenceNumber(value, label)
}

/** Requires one safe integer used by the persisted evidence projection. */
function normalizeRequiredSafeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${label} is invalid.`)
  }
  return value
}

/** Normalizes one optional safe integer without renderer coercion. */
function normalizeOptionalSafeInteger(value, label) {
  if (value === undefined || value === null) return null
  return normalizeRequiredSafeInteger(value, label)
}

/** Normalizes one optional boolean used by a drawing projection. */
function normalizeOptionalEvidenceBoolean(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new Error(`${label} is invalid.`)
  return value
}

/** Parses and validates a bounded GeoJSON coordinate tree without recursive stack growth. */
function normalizeMutableEvidenceGeometryJson(value, label, expectedType = null) {
  const normalized = normalizeBoundedEvidenceRequiredText(
    value, label, MAX_MUTABLE_EVIDENCE_GEOMETRY_BYTES,
  )
  let parsed
  try {
    parsed = JSON.parse(normalized)
  } catch {
    throw new Error(`${label} is invalid.`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
    || typeof parsed.type !== 'string' || !Array.isArray(parsed.coordinates)
    || (expectedType !== null && parsed.type !== expectedType)) {
    throw new Error(`${label} is invalid.`)
  }
  const pending = [{ value: parsed.coordinates, depth: 0 }]
  let coordinateCount = 0
  while (pending.length > 0) {
    const candidate = pending.pop()
    if (candidate.depth > MAX_MUTABLE_EVIDENCE_NESTING_DEPTH
      || !Array.isArray(candidate.value)) {
      throw new Error(`${label} is invalid.`)
    }
    if (candidate.value.length === 0) continue
    if (candidate.value.length >= 2
      && candidate.value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
      const [longitude, latitude] = candidate.value
      validateLatLon(latitude, longitude, label)
      coordinateCount += 1
      if (coordinateCount > MAX_MUTABLE_EVIDENCE_COORDINATES) {
        throw new Error(`${label} is invalid.`)
      }
      continue
    }
    for (const child of candidate.value) {
      if (!Array.isArray(child)) throw new Error(`${label} is invalid.`)
      pending.push({ value: child, depth: candidate.depth + 1 })
    }
  }
  return normalized
}

function normalizeSearchAreaGeometryJson(value) {
  if (typeof value === 'string' && value.length > MAX_SEARCH_AREA_GEOMETRY_LENGTH) {
    throw new Error(
      `Search area geometry must be no more than ${MAX_SEARCH_AREA_GEOMETRY_LENGTH} characters.`,
    )
  }
  try {
    return normalizeMutableEvidenceGeometryJson(
      value, 'Search area geometry', 'Polygon',
    )
  } catch {
    throw new Error(
      'Search area geometry must be valid Polygon JSON text within the bounded evidence envelope.',
    )
  }
}

function normalizeOptionalStrictSearchTimestamp(value, label) {
  if (value === undefined || value === null) return undefined
  return normalizeStrictSearchTimestamp(value, label)
}

function normalizeRequiredText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} is required.`)
  return value.trim()
}

/** Requires a plain renderer-supplied GPX request envelope. */
function normalizeGpxRendererRecord(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} input must be an object.`)
  }
  return value
}

/** Preflights a GPX renderer identity before any database lookup. */
function normalizeGpxRendererId(value, label, maximumLength = MAX_GPX_RENDERER_ID_LENGTH) {
  return normalizeBoundedRequiredText(value, label, maximumLength)
}

function normalizeOptionalTextValue(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function assertSameMission(existing, missionId, label, id) {
  if (existing !== undefined && existing.mission_id !== missionId) {
    throw new Error(`Cannot move ${label} ${id} to a different mission.`)
  }
}

/** Starts one durable GPX batch marker before any file can be accepted. */
function startGpxImportBatch(db, input) {
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.missionId)
    db.prepare(`INSERT INTO gpx_import_batches (
      id, mission_id, status, total_files, completed_files, failed_files,
      started_at, updated_at, finished_at
    ) VALUES (?, ?, 'running', ?, 0, 0, ?, ?, NULL)`)
      .run(input.batchId, input.missionId, input.totalFiles, timestamp, timestamp)
    for (const sourcePath of input.paths ?? []) {
      db.prepare(`INSERT INTO gpx_import_source_receipts (
        batch_id, mission_id, source_path, file_name, status,
        content_sha256, source_bytes_base64, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`)
        .run(
          input.batchId,
          input.missionId,
          sourcePath,
          path.basename(sourcePath),
          timestamp,
          timestamp,
        )
    }
  })
  transaction.immediate()
}

/** Durably records the selected source identity before the first filesystem read. */
function recordGpxImportSourceReceipt(db, input) {
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.missionId)
    db.prepare(`INSERT INTO gpx_import_source_receipts (
      batch_id, mission_id, source_path, file_name, status,
      content_sha256, source_bytes_base64, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`)
      .run(
        input.batchId,
        input.missionId,
        input.sourcePath,
        input.fileName,
        timestamp,
        timestamp,
      )
  })
  transaction.immediate()
}

/** Retains exact bytes and their verified digest immediately after a successful source read. */
function retainGpxImportSourceBytes(db, input) {
  const normalizedHash = normalizeGpxContentHash(input.contentSha256, input.sourceBytesBase64)
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.missionId)
    const result = db.prepare(`UPDATE gpx_import_source_receipts
      SET status = 'retained', content_sha256 = ?, source_bytes_base64 = ?, updated_at = ?
      WHERE batch_id = ? AND mission_id = ? AND source_path = ? AND status = 'pending'`)
      .run(
        normalizedHash,
        input.sourceBytesBase64,
        timestamp,
        input.batchId,
        input.missionId,
        input.sourcePath,
      )
    if (result.changes !== 1) {
      throw new Error('GPX source receipt was not pending when retained bytes were recorded.')
    }
  })
  transaction.immediate()
}

/** Marks one published GPX source receipt settled in the same batch accounting transaction. */
function settleGpxImportSourceReceipt(db, input) {
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.missionId)
    settleGpxImportSourceReceiptWithinTransaction(db, input, timestamp)
  })
  transaction.immediate()
}

/** Settles one retained source receipt inside its caller's publication transaction. */
function settleGpxImportSourceReceiptWithinTransaction(db, input, timestamp) {
  const result = db.prepare(`UPDATE gpx_import_source_receipts
    SET status = 'settled', source_bytes_base64 = NULL, updated_at = ?
    WHERE batch_id = ? AND mission_id = ? AND source_path = ? AND status = 'retained'`)
    .run(timestamp, input.batchId, input.missionId, input.sourcePath)
  if (result.changes !== 1) {
    throw new Error('GPX source receipt was not retained when the import was published.')
  }
  db.prepare(`UPDATE gpx_import_batches
    SET completed_files = completed_files + 1, updated_at = ? WHERE id = ?`)
    .run(timestamp, input.batchId)
}

/** Records one retained malformed/read-failed GPX source and advances its batch. */
function recordGpxImportFailure(db, input) {
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, input.missionId)
    recordGpxImportFailureWithinTransaction(db, input, timestamp)
  })
  transaction.immediate()
}

/**
 * The worker caught an error and may leave an incomplete revision behind.
 * Look up only this path or its alias. Never apply startup's legacy matching
 * rules to a live writer. Require both the identified receipt and a visible
 * failure holding the exact staged file before allowing a retry [DON-440].
 */
function removeReportedGpxStage(db, input, failureId, failureBatchId) {
  const stages = db.prepare(`${GPX_STAGING_ROWS}
    AND source_path = @sourcePath AND import_id IN (
      SELECT id FROM gpx_track_imports WHERE mission_id = @missionId AND source_path = @sourcePath
      UNION ALL
      SELECT import_id FROM gpx_import_aliases WHERE mission_id = @missionId AND source_path = @sourcePath
      UNION ALL
      SELECT id FROM gpx_track_imports WHERE mission_id = @missionId AND import_state = 'staging'
        AND source_path = '${STAGED_GPX_PATH_PREFIX}' || id
    ) LIMIT 2`).safeIntegers(true).all({ missionId: input.missionId, sourcePath: input.sourcePath })
  if (stages.length !== 1) return
  const stage = stages[0]
  if (stage.mission_id !== input.missionId || stage.batch_type !== 'text') return
  const receipt = findMatchingGpxStageReceipt(db, stage)
  if (receipt?.status !== 'retained' || receipt.batch_id !== input.batchId) return
  const saved = db.prepare(`SELECT 1 FROM gpx_import_failures AS failure
    JOIN gpx_import_revisions AS stage ON stage.rowid = ?
    WHERE failure.id = ? AND failure.batch_id = ? AND failure.mission_id = stage.mission_id
      AND failure.source_path = stage.source_path AND failure.reason = ?
      AND failure.content_sha256 = stage.content_sha256
      AND failure.source_bytes_base64 = stage.source_bytes_base64`)
    .get(stage.stage_rowid, failureId, failureBatchId, safeEvidenceFailureReason(input.reason))
  if (saved !== undefined) removeGpxStage(db, stage)
}

/** Records one GPX failure exactly once inside an existing writer transaction. */
function recordGpxImportFailureWithinTransaction(db, input, timestamp) {
  const existingFailure = db.prepare(`SELECT 1 FROM gpx_import_failures
    WHERE batch_id = ? AND source_path = ? LIMIT 1`).get(input.batchId, input.sourcePath)
  if (existingFailure !== undefined) return false
  // A watched-folder rescan meets the same bad file every pass. When these
  // exact bytes already failed at this path for this exact reason, the issue
  // is already on record: settle this batch's receipt without a duplicate
  // row. Changed bytes, a different reason or a later success all differ, so
  // nothing new is hidden and a fixed parser simply imports the file [DON-322].
  const repeated = input.dedupeRepeatedFailure === true && db.prepare(`SELECT receipt.status, prior.id, prior.batch_id
    FROM gpx_import_source_receipts AS receipt
    JOIN gpx_import_failures AS prior
      ON prior.mission_id = receipt.mission_id AND prior.source_path = receipt.source_path
    WHERE receipt.batch_id = ? AND receipt.mission_id = ? AND receipt.source_path = ?
      AND prior.content_sha256 IS ? AND prior.reason = ? AND prior.source_bytes_base64 IS ?
      AND (receipt.status = 'pending' OR (receipt.status = 'retained'
        AND receipt.content_sha256 = prior.content_sha256
        AND receipt.source_bytes_base64 = prior.source_bytes_base64))
    LIMIT 1`).get(input.batchId, input.missionId, input.sourcePath, input.contentSha256 ?? null,
    safeEvidenceFailureReason(input.reason), input.sourceBytesBase64 ?? null)
  if (repeated) {
    // This transaction still knows the reason and holds both copies. Once
    // the receipt is cleared, startup cannot safely infer a repeated failure.
    if (repeated.status === 'retained') {
      removeReportedGpxStage(db, input, repeated.id, repeated.batch_id)
    }
    db.prepare(`UPDATE gpx_import_batches
      SET failed_files = failed_files + 1, updated_at = ? WHERE id = ?`)
      .run(timestamp, input.batchId)
    db.prepare(`UPDATE gpx_import_source_receipts
      SET status = 'failed', source_bytes_base64 = NULL, updated_at = ?
      WHERE batch_id = ? AND mission_id = ? AND source_path = ?
        AND status IN ('pending', 'retained')`)
      .run(timestamp, input.batchId, input.missionId, input.sourcePath)
    return false
  }
  const receipt = db.prepare(`SELECT status FROM gpx_import_source_receipts
    WHERE batch_id = ? AND mission_id = ? AND source_path = ?`).get(
    input.batchId,
    input.missionId,
    input.sourcePath,
  )
  if (receipt?.status === 'settled') {
    throw new Error('Published GPX source evidence cannot be changed into an import failure.')
  }
  const rejections = normalizeGpxFailureRejections(input.rejections)
  const failureId = randomUUID()
  db.prepare(`INSERT INTO gpx_import_failures (
    id, batch_id, mission_id, source_path, file_name, content_sha256,
    source_bytes_base64, reason, rejection_count, rejections_json, recorded_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      failureId, input.batchId, input.missionId, input.sourcePath,
      input.fileName, input.contentSha256, input.sourceBytesBase64,
      safeEvidenceFailureReason(input.reason), rejections.length,
      JSON.stringify(rejections), timestamp,
    )
  // Check the original receipt before the update below can fill missing fields.
  if (receipt?.status === 'retained') removeReportedGpxStage(db, input, failureId, input.batchId)
  db.prepare(`UPDATE gpx_import_batches
    SET failed_files = failed_files + 1, updated_at = ? WHERE id = ?`)
    .run(timestamp, input.batchId)
  db.prepare(`UPDATE gpx_import_source_receipts
    SET status = 'failed',
        content_sha256 = COALESCE(content_sha256, ?),
        source_bytes_base64 = COALESCE(source_bytes_base64, ?),
        updated_at = ?
    WHERE batch_id = ? AND mission_id = ? AND source_path = ?
      AND status IN ('pending', 'retained')`)
    .run(
      input.contentSha256,
      input.sourceBytesBase64,
      timestamp,
      input.batchId,
      input.missionId,
      input.sourcePath,
    )
  return true
}

/** Retains structured parser rejection provenance on a failed GPX source. */
function normalizeGpxFailureRejections(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('GPX failure rejections are invalid.')
  return value.map((entry) => {
    if (entry === null || typeof entry !== 'object'
      || !['point', 'segment'].includes(entry.kind)
      || !Number.isSafeInteger(entry.segment_index) || entry.segment_index < 0
      || (entry.point_index !== null
        && (!Number.isSafeInteger(entry.point_index) || entry.point_index < 0))
      || typeof entry.reason !== 'string' || entry.reason.trim() === ''
      || (entry.source_value !== null && typeof entry.source_value !== 'string')) {
      throw new Error('GPX failure rejection entry is invalid.')
    }
    return {
      kind: entry.kind,
      segment_index: entry.segment_index,
      point_index: entry.point_index,
      reason: entry.reason,
      source_value: entry.source_value,
    }
  })
}

/** Closes one durable GPX batch with an explicit complete or partial status. */
function finishGpxImportBatch(db, batchId, missionId) {
  const timestamp = now()
  const transaction = db.transaction(() => {
    ensureWritableMission(db, missionId)
    const unsettled = db.prepare(`SELECT COUNT(*) AS count
      FROM gpx_import_source_receipts
      WHERE batch_id = ? AND status IN ('pending', 'retained')`).get(batchId).count
    if (unsettled > 0) {
      throw new Error(`GPX import batch ${batchId} cannot finish while ${unsettled} source receipt(s) are unsettled.`)
    }
    db.prepare(`UPDATE gpx_import_batches
      SET status = CASE WHEN failed_files > 0 THEN 'completed_with_failures' ELSE 'completed' END,
          updated_at = ?, finished_at = ? WHERE id = ?`)
      .run(timestamp, timestamp, batchId)
  })
  transaction.immediate()
}

/** Bounds failure text stored and returned to the operator. */
function safeEvidenceFailureReason(value) {
  return String(value ?? 'Unknown GPX evidence failure').replace(/[\r\n]+/gu, ' ').trim().slice(0, 1_000)
}

/** Fails mission lifecycle transitions closed while any durable GPX write state is unsettled. */
function assertNoUnsettledGpxImportState(db, missionId, forArchive = false) {
  const state = db.prepare(`SELECT
    (SELECT COUNT(*) FROM gpx_import_batches
      WHERE mission_id = ? AND status = 'running') AS running_batches,
    (SELECT COUNT(*) FROM gpx_import_source_receipts
      WHERE mission_id = ? AND status IN ('pending', 'retained')) AS unsettled_receipts,
    (SELECT COUNT(*) FROM gpx_import_revisions
      WHERE mission_id = ? AND import_state = 'staging') AS staging_revisions,
    (SELECT COUNT(*) FROM gpx_track_imports
      WHERE mission_id = ? AND import_state = 'staging') AS staging_imports,
    (SELECT CASE WHEN
        safe.scanned_through_rowid < safe.scan_target_rowid
        OR unsafe.low_scanned_through_rowid > unsafe.low_target_rowid
        OR unsafe.high_scanned_through_rowid < unsafe.high_target_rowid
      THEN 1 ELSE 0 END
      FROM legacy_gpx_backfill_state AS safe
      JOIN legacy_gpx_rowid_scan_state AS unsafe ON unsafe.singleton = safe.singleton
      WHERE safe.singleton = 1) AS pending_legacy_backfills,
    (SELECT COUNT(*) FROM gpx_track_imports AS imports
      JOIN legacy_gpx_backfill_quarantine AS quarantine
        ON quarantine.source_rowid = imports.rowid
      WHERE imports.mission_id = ?) AS quarantined_legacy_backfills`)
    .get(missionId, missionId, missionId, missionId, missionId)
  const count = Number(state.running_batches) + Number(state.unsettled_receipts)
    + Number(state.staging_revisions) + Number(state.staging_imports)
    + Number(state.pending_legacy_backfills) + Number(state.quarantined_legacy_backfills)
  if (count > 0) {
    const quarantineNotice = Number(state.quarantined_legacy_backfills) === 0
      ? ''
      : ` ${state.quarantined_legacy_backfills} legacy GPX artifact(s) are quarantined outside the safe reconstruction envelope (size, identity, or storage key); the retained originals require a bounded repair path before custody can be declared complete.`
    const error = new Error(
      `Mission cannot change lifecycle state while GPX evidence import state is unsettled (${count} durable item(s), including any legacy GPX backfill still pending).${quarantineNotice} Wait for the import to settle or restart SAR Tracker to recover it explicitly.`,
    )
    if (forArchive) {
      error.code = Number(state.quarantined_legacy_backfills) > 0
        ? 'ARCHIVE_GPX_PROOF_FAILED'
        : 'ARCHIVE_GPX_CUSTODY_UNSETTLED'
    }
    throw error
  }
}

/** Preflights Replay against startup-owned GPX receipts without blocking unrelated missions. */
function assertMissionReplayGpxStateSettled(db, input) {
  const candidate = normalizeGpxRendererRecord(input, 'Mission Replay')
  const missionId = normalizeGpxRendererId(candidate.missionId, 'Mission Replay mission')
  const pendingReceipt = db.prepare(`SELECT 1 FROM gpx_import_source_receipts
    WHERE mission_id = ? AND status IN ('pending', 'retained') LIMIT 1`).get(missionId)
  if (pendingReceipt !== undefined) {
    throw new Error(
      'Replay cannot reconstruct GPX evidence while interrupted durable source receipts are unsettled. Current positions remain available; retry after bounded background recovery completes.',
    )
  }
}

/** Returns one byte-bounded issue page without absolute paths or retained source bytes. */
function listGpxImportIssues(db, input) {
  const candidate = normalizeGpxRendererRecord(input, 'GPX issue query')
  const missionId = normalizeGpxRendererId(candidate.missionId, 'GPX issue mission')
  getMission(db, missionId)
  const limit = candidate.limit ?? 50
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('GPX import issue page limit must be between 1 and 100.')
  }
  const cursor = decodeGpxImportIssueCursor(candidate.cursor)
  const rows = db.prepare(`WITH issues AS (
      SELECT 'failure' AS issue_kind, failures.rowid AS issue_order_rowid,
        substr(failures.batch_id, 1, 1000) AS batch_id,
        length(CAST(failures.batch_id AS BLOB)) > 1000 AS batch_id_truncated,
        substr(batches.status, 1, 100) AS batch_status,
        length(CAST(batches.status AS BLOB)) > 100 AS batch_status_truncated,
        substr(failures.source_path, 1, 4096) AS source_path,
        length(CAST(failures.source_path AS BLOB)) > 4096 AS source_path_truncated,
        substr(failures.file_name, 1, 500) AS file_name,
        length(CAST(failures.file_name AS BLOB)) > 500 AS file_name_truncated,
        substr(failures.content_sha256, 1, 128) AS content_sha256,
        length(CAST(COALESCE(failures.content_sha256, '') AS BLOB)) > 128
          AS content_sha256_truncated,
        CASE WHEN failures.source_bytes_base64 IS NULL THEN 0 ELSE 1 END AS source_retained,
        failures.rejection_count AS rejection_count,
        substr(failures.reason, 1, 1000) AS reason,
        length(CAST(failures.reason AS BLOB)) > 1000 AS reason_truncated,
        substr(failures.recorded_at, 1, 64) AS recorded_at,
        length(CAST(failures.recorded_at AS BLOB)) > 64 AS recorded_at_truncated
      FROM gpx_import_failures AS failures
      JOIN gpx_import_batches AS batches ON batches.id = failures.batch_id
      WHERE failures.mission_id = ?
      UNION ALL
      SELECT 'batch' AS issue_kind, batches.rowid AS issue_order_rowid,
        substr(batches.id, 1, 1000) AS batch_id,
        length(CAST(batches.id AS BLOB)) > 1000 AS batch_id_truncated,
        substr(batches.status, 1, 100) AS batch_status,
        length(CAST(batches.status AS BLOB)) > 100 AS batch_status_truncated,
        NULL AS source_path, 0 AS source_path_truncated,
        'Selected GPX batch' AS file_name, 0 AS file_name_truncated,
        NULL AS content_sha256, 0 AS content_sha256_truncated, 0 AS source_retained,
        0 AS rejection_count,
        'GPX import batch was interrupted before batch completion was durably confirmed; review retained imports and per-file evidence.' AS reason,
        0 AS reason_truncated,
        substr(batches.updated_at, 1, 64) AS recorded_at,
        length(CAST(batches.updated_at AS BLOB)) > 64 AS recorded_at_truncated
      FROM gpx_import_batches AS batches
      WHERE batches.mission_id = ? AND batches.status = 'interrupted'
        AND NOT EXISTS (SELECT 1 FROM gpx_import_failures WHERE batch_id = batches.id)
      UNION ALL
      SELECT 'quarantine' AS issue_kind, quarantine.source_rowid AS issue_order_rowid,
        NULL AS batch_id, 0 AS batch_id_truncated,
        'interrupted' AS batch_status, 0 AS batch_status_truncated,
        NULL AS source_path, 0 AS source_path_truncated,
        substr(quarantine.import_id_preview, 1, 500) AS file_name,
        length(CAST(COALESCE(quarantine.import_id_preview, '') AS BLOB)) > 500
          AS file_name_truncated,
        NULL AS content_sha256, 0 AS content_sha256_truncated, 1 AS source_retained,
        0 AS rejection_count,
        'Legacy GPX evidence is quarantined outside the safe reconstruction envelope (size, identity, or storage key). The original remains retained; map projection, mission completion, and archive custody stay blocked until bounded repair.' AS reason,
        0 AS reason_truncated,
        substr(quarantine.detected_at, 1, 64) AS recorded_at,
        length(CAST(quarantine.detected_at AS BLOB)) > 64 AS recorded_at_truncated
      FROM legacy_gpx_backfill_quarantine AS quarantine
      JOIN gpx_track_imports AS imports ON imports.rowid = quarantine.source_rowid
      WHERE imports.mission_id = ?
    )
    SELECT issue_kind, CAST(issue_order_rowid AS TEXT) AS issue_rowid,
      batch_id, batch_id_truncated, batch_status, batch_status_truncated,
      source_path, source_path_truncated, file_name, file_name_truncated,
      content_sha256, content_sha256_truncated, source_retained,
      rejection_count,
      reason, reason_truncated, recorded_at, recorded_at_truncated
    FROM issues
    WHERE (? IS NULL OR recorded_at < ?
      OR (recorded_at = ? AND issue_kind < ?)
      OR (recorded_at = ? AND issue_kind = ?
        AND issue_order_rowid < CAST(? AS INTEGER)))
    ORDER BY recorded_at DESC, issue_kind DESC, issue_order_rowid DESC
    LIMIT ?`).all(
      missionId,
      missionId,
      missionId,
      cursor?.recordedAt ?? null,
      cursor?.recordedAt ?? null,
      cursor?.recordedAt ?? null,
      cursor?.issueKind ?? null,
      cursor?.recordedAt ?? null,
      cursor?.issueKind ?? null,
      cursor?.issueRowid ?? null,
      limit + 1,
    )
  const projected = rows.map(projectGpxImportIssueForRenderer)
  const packed = packGpxRendererPage(projected, {
    limit,
    byteLimit: DEFAULT_PAGE_BYTE_LIMIT - 2_048,
  })
  const entries = packed.entries
  const lastRow = rows[entries.length - 1]
  return {
    entries,
    nextCursor: packed.hasMore && lastRow !== undefined
      ? Buffer.from(JSON.stringify({
          recordedAt: lastRow.recorded_at,
          issueKind: lastRow.issue_kind,
          issueRowid: lastRow.issue_rowid,
        }), 'utf8')
        .toString('base64url')
      : null,
  }
}

/** Projects one persisted issue through bounded, explicit renderer scalars. */
function projectGpxImportIssueForRenderer(row) {
  const warnings = [
    ...(row.batch_id_truncated ? ['batch_id_truncated'] : []),
    ...(row.batch_status_truncated ? ['batch_status_truncated'] : []),
    ...(row.source_path_truncated ? ['source_path_truncated'] : []),
    ...(row.file_name_truncated ? ['file_name_truncated'] : []),
    ...(row.content_sha256_truncated ? ['content_sha256_truncated'] : []),
    ...(row.reason_truncated ? ['reason_truncated'] : []),
    ...(row.recorded_at_truncated ? ['recorded_at_truncated'] : []),
  ]
  const reason = row.source_path_truncated
    ? 'Persisted GPX issue reason is retained but its oversized source path prevents safe renderer display.'
    : redactGpxImportIssueReason(row.reason, row.source_path, row.file_name)
  return {
    id: `${row.issue_kind}:${row.issue_rowid}`,
    batch_id: boundGpxIssueProjectionText(row.batch_id, MAX_GPX_RENDERER_ID_LENGTH, row.batch_id_truncated),
    batch_status: boundGpxIssueProjectionText(row.batch_status, 100, row.batch_status_truncated),
    file_name: boundGpxIssueProjectionText(row.file_name, MAX_GPX_ISSUE_FILE_NAME_LENGTH, row.file_name_truncated),
    content_sha256: boundGpxIssueProjectionText(row.content_sha256, MAX_GPX_ISSUE_HASH_LENGTH, row.content_sha256_truncated),
    source_retained: Boolean(row.source_retained),
    rejection_count: Number(row.rejection_count),
    reason: boundGpxIssueProjectionText(reason, MAX_GPX_ISSUE_REASON_LENGTH, row.reason_truncated),
    recorded_at: boundGpxIssueProjectionText(row.recorded_at, MAX_GPX_ISSUE_TIMESTAMP_LENGTH, row.recorded_at_truncated),
    ...(warnings.length === 0 ? {} : { projection_warnings: warnings }),
  }
}

/** Marks renderer truncation explicitly while enforcing one scalar limit. */
function boundGpxIssueProjectionText(value, maximumLength, truncated) {
  if (value === null || value === undefined) return null
  const text = String(value)
  if (!truncated && text.length <= maximumLength) return text
  return `${text.slice(0, Math.max(0, maximumLength - GPX_ISSUE_TRUNCATION_SUFFIX.length))}${GPX_ISSUE_TRUNCATION_SUFFIX}`
}

function redactGpxImportIssueReason(reason, sourcePath, fileName) {
  const bounded = safeEvidenceFailureReason(reason)
  if (typeof sourcePath !== 'string' || sourcePath.length === 0) return bounded
  const withoutFilePath = bounded.split(sourcePath).join(fileName ?? 'selected GPX file')
  const directoryPath = path.dirname(sourcePath)
  return directoryPath === '.' || directoryPath === path.parse(directoryPath).root
    ? withoutFilePath
    : withoutFilePath.split(directoryPath).join('selected GPX directory')
}

function decodeGpxImportIssueCursor(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length < 1 || value.length > 500) {
    throw new Error('GPX import issue cursor is invalid.')
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (
      typeof decoded?.recordedAt !== 'string' ||
      decoded.recordedAt.length < 1 ||
      decoded.recordedAt.length > MAX_GPX_ISSUE_TIMESTAMP_LENGTH ||
      typeof decoded?.issueKind !== 'string' ||
      !/^(failure|batch|quarantine)$/u.test(decoded.issueKind) ||
      typeof decoded?.issueRowid !== 'string' ||
      !/^-?(?:0|[1-9][0-9]{0,18})$/u.test(decoded.issueRowid)
    ) {
      throw new Error('invalid')
    }
    return decoded
  } catch {
    throw new Error('GPX import issue cursor is invalid.')
  }
}

/**
 * Finds the retained track this file revises. Byte-identical files share one
 * track. Once a file's bytes differ from the track it shares, it is no longer
 * the same evidence: `existing` is then undefined and `separation` names the
 * shared track, which stays with the other files that share it. Without this the
 * two files replace each other's track on every watched scan [audit B5]. An
 * explicit import ID still revises exactly that track.
 */
function resolveGpxImportTarget(db, input, normalizedHash) {
  const missionId = input.mission_id
  const existingById = input.id === undefined || input.id === null
    ? undefined
    : db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(input.id)
  const existingByPath = db.prepare(
    'SELECT * FROM gpx_track_imports WHERE mission_id = ? AND source_path = ?',
  ).get(missionId, input.source_path)
  const existingByAlias = db.prepare(`SELECT imports.* FROM gpx_import_aliases AS aliases
    JOIN gpx_track_imports AS imports ON imports.id = aliases.import_id
    WHERE aliases.mission_id = ? AND aliases.source_path = ?`)
    .get(missionId, input.source_path)
  assertGpxIdentityPathAgreement(existingById, existingByPath, existingByAlias)
  const existing = existingById ?? existingByPath ?? existingByAlias
  if (existing !== undefined && existing.mission_id !== missionId) {
    throw new Error(`Cannot move GPX evidence ${existing.id} to a different mission.`)
  }
  if (existing?.import_state === 'staging') {
    throw new Error(`GPX evidence ${existing.id} has an interrupted staged import that must be recovered before retrying.`)
  }
  const sharedPath = existing !== undefined && existingById === undefined
    && normalizedHash !== null && existing.content_sha256 !== null
    && normalizedHash !== existing.content_sha256
    ? findOtherGpxSourcePath(db, existing, input.source_path)
    : undefined
  if (sharedPath === undefined) return { existing, separation: null }
  // Only a deliberate import may use a retired track's changed file [DON-309].
  if (existing.retired_at !== null && input.restore_retired !== true) {
    throw new Error(RETIRED_GPX_REIMPORT_MESSAGE)
  }
  return { existing: undefined, separation: { shared: existing, sharedPath } }
}

/** Names another file that shares this track: its own path, or else the longest-known alias. */
function findOtherGpxSourcePath(db, shared, sourcePath) {
  if (shared.source_path !== sourcePath) {
    return { source_path: shared.source_path, file_name: shared.file_name }
  }
  return db.prepare(`SELECT source_path, file_name FROM gpx_import_aliases
    WHERE mission_id = ? AND import_id = ? AND source_path <> ?
    ORDER BY first_seen_at, source_path LIMIT 1`).get(shared.mission_id, shared.id, sourcePath)
}

/**
 * Re-reads the shared track inside the publishing transaction. Undefined means it
 * changed, was retired, or no longer shares its bytes with another file, so the
 * separation decided earlier is stale.
 */
function readSeparableGpxTrack(db, separation, changedPath) {
  const { shared } = separation
  const current = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(shared.id)
  if (current === undefined || current.import_state !== 'complete'
    || current.source_path !== shared.source_path || current.retired_at !== shared.retired_at
    || current.content_sha256 !== shared.content_sha256) return undefined
  const sharedPath = findOtherGpxSourcePath(db, current, changedPath)
  return sharedPath === undefined ? undefined : { current, sharedPath }
}

/**
 * Leaves the shared track with another file that shares it, in the transaction
 * that publishes the changed file's own track. The track keeps its evidence,
 * history and any name or colour the operator chose; only a name taken from the
 * changed file follows the remaining file. Its outing stays unless the bytes it
 * was given to were replaced while files shared the track.
 */
function releaseSharedGpxPath(db, separation, changedPath, changedHash, timestamp) {
  const separable = readSeparableGpxTrack(db, separation, changedPath)
  if (separable === undefined) {
    throw new Error('GPX evidence changed while a changed copy was being separated from it; retry the import.')
  }
  const { current, sharedPath } = separable
  const reassigned = current.source_path === changedPath
  const displayName = reassigned && current.display_name === defaultGpxDisplayName(current.file_name)
    ? defaultGpxDisplayName(sharedPath.file_name)
    : current.display_name
  // The audit names the track as the operator will find it after the separation.
  clearGpxOutingFromReplacedBytes(db, { ...current, display_name: displayName }, timestamp)
  if (!reassigned) return
  db.prepare(`UPDATE gpx_track_imports
    SET source_path = ?, file_name = ?, display_name = ?, updated_at = ? WHERE id = ?`)
    .run(sharedPath.source_path, sharedPath.file_name, displayName, timestamp, current.id)
  insertEvent(db, current.mission_id, 'gpx_import_source_reassigned', timestamp, {
    gpx_import_id: current.id,
    previous_source_path: changedPath,
    source_path: sharedPath.source_path,
    file_name: sharedPath.file_name,
    previous_display_name: current.display_name,
    display_name: displayName,
    content_sha256: current.content_sha256,
    changed_content_sha256: changedHash,
  })
}

/** Finds the last time an operator chose this track's outing; an outing set at import has none. */
function readLastGpxOutingAssignment(db, track) {
  const row = db.prepare(`SELECT rowid AS event_rowid,
      json_extract(details_json, '$.revision_sequence') AS revision_sequence
    FROM mission_events
    WHERE mission_id = ? AND event_type = 'gpx_import_outing_assigned'
      AND json_extract(details_json, '$.gpx_import_id') = ?
    ORDER BY rowid DESC LIMIT 1`).get(track.mission_id, track.id)
  return { eventRowid: Number(row?.event_rowid ?? 0), revisionSequence: Number(row?.revision_sequence ?? 1) }
}

/**
 * True when older versions let a file replace the bytes this track's outing was
 * given to while another file still shared the track. Either file may have done
 * it, so the outing may belong to a different team than the bytes shown. A file
 * that changed while the track was its own keeps its outing.
 */
function hasGpxOutingFromReplacedBytes(db, track) {
  const assignment = readLastGpxOutingAssignment(db, track)
  const assigned = db.prepare(`SELECT content_sha256 FROM gpx_import_revisions
    WHERE import_id = ? AND revision_sequence = ?`).get(track.id, assignment.revisionSequence)
  if (assigned === undefined) return true
  if (assigned.content_sha256 === track.content_sha256) return false
  return wasGpxTrackReplacedWhileShared(db, track, assignment.eventRowid)
}

/** Removes, with an audit event and a new revision, an outing given to bytes this track no longer shows. */
function clearGpxOutingFromReplacedBytes(db, track, timestamp) {
  if (track.outing_id === null || !hasGpxOutingFromReplacedBytes(db, track)) return
  const revisionSequence = Number(track.revision_sequence) + 1
  const auditEventId = insertGpxOutingClearedEvent(db, track, revisionSequence, timestamp)
  insertGpxOutingRevision(db, track, null, revisionSequence, timestamp, auditEventId)
}

/**
 * Refuses an operator's change when the track no longer shows the file their
 * screen named. A shared track keeps its ID but passes to the other file when the
 * file it was listed under changes, and that can commit while a scan is still
 * running, before the list is read again [audit B5].
 */
function assertGpxTrackShowsExpectedFile(track, expectedSourcePath, expectedRevision) {
  if (typeof expectedSourcePath === 'string' && track.source_path !== expectedSourcePath) {
    throw new Error(`Nothing was changed. The file listed on this row changed and now has its own track; this track now shows ${track.file_name}. Check the track list, then choose again.`)
  }
  if (typeof expectedSourcePath !== 'string' || !Number.isSafeInteger(expectedRevision)
    || expectedRevision < 1 || track.revision_sequence !== expectedRevision) {
    throw new Error('Nothing was changed. The GPX track may have changed. Check the latest track on the map and in the list, then choose again.')
  }
}

/** Replays which files shared this track, to find a replacement made while more than one did. */
function wasGpxTrackReplacedWhileShared(db, track, afterEventRowid) {
  const first = db.prepare(`SELECT source_path FROM gpx_import_revisions
    WHERE import_id = ? ORDER BY revision_sequence LIMIT 1`).get(track.id)
  const sharingPaths = new Set(first === undefined ? [] : [first.source_path])
  const history = db.prepare(`SELECT rowid AS event_rowid, event_type,
      json_extract(details_json, '$.previous_source_path') AS previous_source_path,
      json_extract(details_json, '$.source_path') AS source_path
    FROM mission_events
    WHERE mission_id = @missionId AND (
      (event_type IN ('gpx_import_created', 'gpx_import_alias_added', 'gpx_import_updated', 'gpx_move_completed')
        AND json_extract(details_json, '$.gpx_import_id') = @importId)
      OR (event_type = 'gpx_import_file_separated'
        AND json_extract(details_json, '$.previous_gpx_import_id') = @importId))
    ORDER BY rowid`).all({ missionId: track.mission_id, importId: track.id })
  for (const event of history) {
    if (event.event_type === 'gpx_move_completed') sharingPaths.delete(event.previous_source_path)
    if (event.event_type === 'gpx_import_file_separated') {
      sharingPaths.delete(event.source_path)
      continue
    }
    sharingPaths.add(event.source_path)
    if (event.event_type === 'gpx_import_updated' && sharingPaths.size > 1
      && Number(event.event_rowid) > afterEventRowid) return true
  }
  return false
}

/**
 * The outing a file's new bytes may keep. An outing given to bytes that several
 * files shared does not say which file it was for. Once one of those files has
 * changed away and this one changes too, neither may claim it: the track becomes
 * unassigned until the operator chooses again, never another team's.
 */
function inheritGpxOuting(db, existing) {
  if (existing === undefined || existing.outing_id === null) return null
  const assignment = readLastGpxOutingAssignment(db, existing)
  const separatedSince = db.prepare(`SELECT 1 FROM mission_events
    WHERE mission_id = ? AND event_type = 'gpx_import_file_separated' AND rowid > ?
      AND json_extract(details_json, '$.previous_gpx_import_id') = ? LIMIT 1`)
    .get(existing.mission_id, assignment.eventRowid, existing.id)
  return separatedSince === undefined ? existing.outing_id : null
}

/** Audits that a track lost its outing because the outing may be another file's. */
function insertGpxOutingClearedEvent(db, track, revisionSequence, timestamp) {
  return insertEvent(db, track.mission_id, 'gpx_import_outing_cleared', timestamp, {
    gpx_import_id: track.id,
    display_name: track.display_name,
    previous_outing_id: track.outing_id,
    revision_sequence: revisionSequence,
  })
}

/** Records, with its publication, that a changed file now has a track of its own. */
function insertGpxFileSeparatedEvent(db, separation, input, importId, contentSha256, timestamp, joinedExisting = false) {
  insertEvent(db, input.mission_id, 'gpx_import_file_separated', timestamp, {
    gpx_import_id: importId,
    previous_gpx_import_id: separation.shared.id,
    source_path: input.source_path,
    file_name: input.file_name,
    previous_content_sha256: separation.shared.content_sha256,
    content_sha256: contentSha256,
    ...(joinedExisting ? { joined_existing_track: true } : {}),
  })
}

/**
 * Returns the stored track, naming the shared track its file left. That track's
 * name, path or outing may have changed too, so the caller must re-read it.
 */
function readPublishedGpxImport(db, importId, separation) {
  const stored = getById(db, 'gpx_track_imports', importId, 'GPX import')
  return separation === null ? stored : { ...stored, separated_from_import_id: separation.shared.id }
}

/**
 * Path held by a staged track whose real path still belongs to the shared track.
 * Paths are unique, and the shared track must not move until publication. It is
 * not an absolute path, so no imported file can have it.
 */
const STAGED_GPX_PATH_PREFIX = 'sartracker-staged-gpx:'

/** The name a track gets from its file until the operator chooses one. */
function defaultGpxDisplayName(fileName) {
  return fileName.replace(/\.[^.]+$/u, '')
}

/** Stores an exact GPX source as append-only evidence, deduplicated by byte digest. */
function upsertGpxEvidence(db, input, publicationReceipt = null) {
  const missionId = input.mission_id
  assertNoUnsettledLegacyGpxTarget(db, input.id, missionId, input.source_path)
  const timestamp = now()
  const normalizedHash = normalizeGpxContentHash(
    input.content_sha256,
    input.source_bytes_base64,
  )
  const displayGeometryJson = compactGpxDisplayGeometry(input.geometry_json)
  const { existing, separation } = resolveGpxImportTarget(db, input, normalizedHash)

  if (normalizedHash !== null && existing === undefined) {
    const contentMatch = db.prepare(`SELECT * FROM gpx_track_imports
      WHERE mission_id = ? AND content_sha256 = ? AND retired_at IS NULL
        AND import_state = 'complete'
        AND EXISTS (
          SELECT 1 FROM gpx_import_revisions AS revisions
          WHERE revisions.import_id = gpx_track_imports.id
        )
      ORDER BY imported_at ASC LIMIT 1`).get(missionId, normalizedHash)
    if (contentMatch !== undefined && contentMatch.id !== existing?.id) {
      assertSameHashGpxEvidenceMatches(db, contentMatch, input, displayGeometryJson)
      const transaction = db.transaction(() => {
        ensureWritableMission(db, missionId)
        const current = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(contentMatch.id)
        if (current === undefined || current.mission_id !== missionId
          || current.retired_at !== null || current.import_state !== 'complete'
          || current.content_sha256 !== normalizedHash
          || Number(current.revision_sequence) !== Number(contentMatch.revision_sequence)) {
          throw new Error('GPX evidence changed while a same-content alias was being checked; retry the import.')
        }
        if (separation !== null) {
          releaseSharedGpxPath(db, separation, input.source_path, normalizedHash, timestamp)
          insertGpxFileSeparatedEvent(db, separation, input, current.id, normalizedHash, timestamp, true)
        }
        upsertGpxAlias(db, missionId, current.id, input.source_path, input.file_name, timestamp)
        insertEvent(db, missionId, 'gpx_import_alias_added', timestamp, {
          gpx_import_id: current.id,
          source_path: input.source_path,
          content_sha256: normalizedHash,
        })
        if (publicationReceipt !== null) {
          settleGpxImportSourceReceiptWithinTransaction(db, publicationReceipt, timestamp)
        }
      })
      transaction.immediate()
      return { ...readPublishedGpxImport(db, contentMatch.id, separation), duplicate: true }
    }
  }

  // A deliberate import of a retired track's own file (same path or alias)
  // restores it; a watched-folder scan never does [DON-309].
  const restoring = existing?.retired_at !== null && existing?.retired_at !== undefined
  if (restoring && input.restore_retired !== true) {
    throw new Error(RETIRED_GPX_REIMPORT_MESSAGE)
  }

  const id = existing?.id ?? input.id ?? randomUUID()
  const changedSource = existing !== undefined
    && (normalizedHash === null || normalizedHash !== existing.content_sha256)
  if (restoring && !changedSource) {
    assertSameHashGpxEvidenceMatches(db, existing, input, displayGeometryJson)
    restoreRetainedGpx(db, existing, {
      sourcePath: input.source_path, fileName: input.file_name, hash: normalizedHash, publicationReceipt,
    })
    return { ...getById(db, 'gpx_track_imports', existing.id, 'GPX import'), restored: true }
  }
  const revisionSequence = existing === undefined
    ? 1
    : changedSource ? Number(existing.revision_sequence) + 1 : Number(existing.revision_sequence)
  const restoredPresentation = restoring ? presentationForRestoredGpx(existing, input) : null
  const row = {
    id,
    mission_id: missionId,
    source_path: existing?.source_path ?? input.source_path,
    file_name: input.file_name,
    display_name: restoredPresentation?.display_name ?? input.display_name,
    geometry_json: displayGeometryJson,
    metadata_json: restoredPresentation?.metadata_json ?? importMetadataWithColour(existing, input),
    content_sha256: normalizedHash ?? existing?.content_sha256 ?? null,
    source_bytes_base64: input.source_bytes_base64 ?? existing?.source_bytes_base64 ?? null,
    timing_class: normalizeGpxTimingClass(input.timing_class ?? existing?.timing_class ?? 'undated'),
    outing_id: input.outing_id ?? (changedSource ? inheritGpxOuting(db, existing) : existing?.outing_id ?? null),
    import_state: 'complete',
    revision_sequence: revisionSequence,
    retired_at: null,
    retired_by: null,
    imported_at: existing?.imported_at ?? timestamp,
    updated_at: timestamp,
  }
  const shouldRecordRevision = existing === undefined || changedSource
  const completeness = normalizedHash === null || input.source_bytes_base64 === undefined
    ? 'legacy_baseline'
    : 'complete'
  if (existing !== undefined && !changedSource) {
    assertSameHashGpxEvidenceMatches(db, existing, input, displayGeometryJson)
  }

  const transaction = db.transaction(() => {
    ensureWritableMission(db, missionId)
    if (existing !== undefined && !changedSource) {
      const current = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(existing.id)
      if (current === undefined || current.mission_id !== missionId
        || current.retired_at !== null || current.import_state !== 'complete'
        || current.content_sha256 !== normalizedHash
        || Number(current.revision_sequence) !== Number(existing.revision_sequence)) {
        throw new Error('GPX evidence changed while an idempotent retry was being checked; retry the import.')
      }
      upsertGpxAlias(db, missionId, current.id, input.source_path, input.file_name, timestamp)
      if (publicationReceipt !== null) {
        settleGpxImportSourceReceiptWithinTransaction(db, publicationReceipt, timestamp)
      }
      return
    }
    if (existing !== undefined) {
      // A retire or another revision committed after the lookup must not be
      // overwritten silently (it would revive a retired track) [DON-309].
      const current = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(existing.id)
      if (current === undefined || current.mission_id !== missionId
        || current.import_state !== 'complete'
        || current.retired_at !== existing.retired_at
        || current.metadata_json !== existing.metadata_json
        || Number(current.revision_sequence) !== Number(existing.revision_sequence)
        || current.content_sha256 !== existing.content_sha256) {
        throw new Error('GPX evidence changed while its new revision was being saved; retry the import.')
      }
    }
    if (separation !== null) {
      releaseSharedGpxPath(db, separation, input.source_path, normalizedHash, timestamp)
      insertGpxFileSeparatedEvent(db, separation, input, id, normalizedHash, timestamp)
    }
    const columns = Object.keys(row)
    const assignments = columns
      .filter((column) => !IMMUTABLE_UPSERT_COLUMNS.gpx_track_imports.has(column))
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')
    db.prepare(`INSERT INTO gpx_track_imports (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${assignments}`)
      .run(...columns.map((column) => row[column]))
    upsertGpxAlias(db, missionId, id, input.source_path, input.file_name, timestamp)
    if (restoring) insertGpxRestoredEvent(db, missionId, existing, row, input.source_path, timestamp)
    if (existing !== undefined && existing.outing_id !== null && row.outing_id === null) {
      insertGpxOutingClearedEvent(db, existing, revisionSequence, timestamp)
    }
    const auditEventId = insertEvent(
      db,
      missionId,
      existing === undefined ? 'gpx_import_created' : 'gpx_import_updated',
      timestamp,
      {
        gpx_import_id: id,
        source_path: input.source_path,
        file_name: input.file_name,
        display_name: input.display_name,
        content_sha256: row.content_sha256,
        revision_sequence: revisionSequence,
        timing_class: row.timing_class,
        completeness,
      },
    )
    if (shouldRecordRevision) {
      db.prepare(`INSERT INTO gpx_import_revisions (
        id, mission_id, import_id, revision_sequence, source_revision_sequence, content_sha256,
        source_bytes_base64, source_path, file_name, display_name, geometry_json,
        metadata_json, timing_class, outing_id, import_state, completeness, recorded_at, audit_event_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete', ?, ?, ?)`)
        .run(
          randomUUID(), missionId, id, revisionSequence, revisionSequence, row.content_sha256,
          row.source_bytes_base64, input.source_path, row.file_name, row.display_name,
          displayGeometryJson, row.metadata_json, row.timing_class, row.outing_id, completeness,
          timestamp, auditEventId,
        )
      for (const point of input.points ?? []) {
        db.prepare(`INSERT INTO gpx_evidence_points (
          import_id, revision_sequence, segment_index, point_index, track_name,
          lat, lon, elevation, source_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            id, revisionSequence, point.segment_index, point.point_index,
            point.track_name ?? null, point.lat, point.lon, point.elevation ?? null,
            point.timestamp === null || point.timestamp === undefined
              ? null
              : normalizeIsoTimestamp(point.timestamp, 'GPX source time'),
          )
      }
      for (const rejection of input.rejections ?? []) {
        db.prepare(`INSERT INTO gpx_evidence_rejections (
          id, import_id, revision_sequence, kind, segment_index, point_index, reason, source_value
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            randomUUID(), id, revisionSequence, rejection.kind,
            rejection.segment_index, rejection.point_index ?? null,
            rejection.reason, rejection.source_value ?? null,
          )
      }
    }
    if (publicationReceipt !== null) {
      settleGpxImportSourceReceiptWithinTransaction(db, publicationReceipt, timestamp)
    }
  })
  transaction.immediate()
  const published = readPublishedGpxImport(db, id, separation)
  if (restoring) return { ...published, restored: true }
  return shouldRecordRevision ? published : { ...published, duplicate: true }
}

/** Refuses same-byte retries whose evidence projection or parsed rows disagree. */
function assertSameHashGpxEvidenceMatches(db, current, input, displayGeometryJson) {
  const revision = db.prepare(`SELECT geometry_json, timing_class, outing_id,
      source_revision_sequence
    FROM gpx_import_revisions
    WHERE import_id = ? AND revision_sequence = ? AND import_state = 'complete'`)
    .get(current.id, current.revision_sequence)
  const requestedTimingClass = normalizeGpxTimingClass(input.timing_class ?? current.timing_class)
  const requestedOutingId = input.outing_id ?? current.outing_id ?? null
  if (revision === undefined
    || revision.geometry_json !== displayGeometryJson
    || revision.timing_class !== requestedTimingClass
    || (revision.outing_id ?? null) !== requestedOutingId) {
    throw new Error('The same retained GPX bytes cannot change evidence fields; use the presentation or outing-assignment operation instead.')
  }
  const retainedPoints = db.prepare(`SELECT segment_index, point_index, track_name,
    lat, lon, elevation, source_time AS timestamp
    FROM gpx_evidence_points WHERE import_id = ? AND revision_sequence = ?
    ORDER BY segment_index, point_index`).all(current.id, revision.source_revision_sequence)
  const requestedPoints = (input.points ?? []).map((point) => ({
    segment_index: point.segment_index,
    point_index: point.point_index,
    track_name: point.track_name ?? null,
    lat: point.lat,
    lon: point.lon,
    elevation: point.elevation ?? null,
    timestamp: point.timestamp === null || point.timestamp === undefined
      ? null
      : normalizeIsoTimestamp(point.timestamp, 'GPX source time'),
  }))
  if (JSON.stringify(retainedPoints) !== JSON.stringify(requestedPoints)) {
    throw new Error('The same retained GPX bytes cannot change evidence fields; parsed points differ from the retained revision.')
  }
  const retainedRejections = db.prepare(`SELECT kind, segment_index, point_index, reason, source_value
    FROM gpx_evidence_rejections WHERE import_id = ? AND revision_sequence = ?
    ORDER BY segment_index, COALESCE(point_index, -1), kind, reason, COALESCE(source_value, '')`)
    .all(current.id, revision.source_revision_sequence)
  const requestedRejections = (input.rejections ?? []).map((rejection) => ({
    kind: rejection.kind,
    segment_index: rejection.segment_index,
    point_index: rejection.point_index ?? null,
    reason: rejection.reason,
    source_value: rejection.source_value ?? null,
  })).sort((left, right) => left.segment_index - right.segment_index
    || (left.point_index ?? -1) - (right.point_index ?? -1)
    || left.kind.localeCompare(right.kind)
    || left.reason.localeCompare(right.reason)
    || String(left.source_value ?? '').localeCompare(String(right.source_value ?? '')))
  if (JSON.stringify(retainedRejections) !== JSON.stringify(requestedRejections)) {
    throw new Error('The same retained GPX bytes cannot change evidence fields; retained rejection evidence differs.')
  }
}

/** Yields after each GPX writer slice so current-position writers can acquire WAL ownership. */
async function yieldGpxWriterTurn(beforeWrite) {
  await new Promise((resolve) => setTimeout(resolve, 5))
  if (beforeWrite !== null) await beforeWrite()
}

/** Persists large GPX point sets in short writer slices, publishing only after a final fence. */
async function upsertGpxEvidenceChunked(db, input, chunkSize = 25, publicationReceipt = null, beforeWrite = null) {
  if (beforeWrite !== null) await beforeWrite()
  if ((input.points?.length ?? 0) <= chunkSize
    && (input.rejections?.length ?? 0) <= chunkSize
    && (input.source_bytes_base64?.length ?? 0) <= MAX_INLINE_GPX_SOURCE_BASE64_LENGTH) {
    return upsertGpxEvidence(db, input, publicationReceipt)
  }
  const missionId = input.mission_id
  assertNoUnsettledLegacyGpxTarget(db, input.id, missionId, input.source_path)
  const timestamp = now()
  const normalizedHash = normalizeGpxContentHash(input.content_sha256, input.source_bytes_base64)
  const { existing, separation } = resolveGpxImportTarget(db, input, normalizedHash)
  const restoring = existing?.retired_at !== null && existing?.retired_at !== undefined
  if (restoring && input.restore_retired !== true) {
    throw new Error(RETIRED_GPX_REIMPORT_MESSAGE)
  }
  if (existing === undefined) {
    const contentMatch = db.prepare(`SELECT * FROM gpx_track_imports
      WHERE mission_id = ? AND content_sha256 = ? AND retired_at IS NULL
        AND import_state = 'complete'
        AND EXISTS (
          SELECT 1 FROM gpx_import_revisions AS revisions
          WHERE revisions.import_id = gpx_track_imports.id
        )
      ORDER BY imported_at ASC LIMIT 1`).get(missionId, normalizedHash)
    if (contentMatch !== undefined) return upsertGpxEvidence(
      db,
      input,
      publicationReceipt,
    )
  }
  if (existing !== undefined && normalizedHash === existing.content_sha256) {
    return upsertGpxEvidence(
      db,
      input,
      publicationReceipt,
    )
  }

  const id = existing?.id ?? input.id ?? randomUUID()
  const revisionSequence = existing === undefined ? 1 : Number(existing.revision_sequence) + 1
  const completeness = normalizedHash === null || input.source_bytes_base64 === undefined
    ? 'legacy_baseline'
    : 'complete'
  const displayGeometryJson = compactGpxDisplayGeometry(input.geometry_json)
  const restoredPresentation = restoring ? presentationForRestoredGpx(existing, input) : null
  const row = {
    id,
    mission_id: missionId,
    source_path: existing?.source_path ?? input.source_path,
    file_name: input.file_name,
    display_name: restoredPresentation?.display_name ?? input.display_name,
    geometry_json: displayGeometryJson,
    metadata_json: restoredPresentation?.metadata_json ?? importMetadataWithColour(existing, input),
    content_sha256: normalizedHash ?? existing?.content_sha256 ?? null,
    // Exact bytes are authoritative in the immutable revision. Keeping a
    // second multi-megabyte copy in the active projection doubles one writer
    // turn and can delay current-position commits on slower field storage.
    source_bytes_base64: null,
    timing_class: normalizeGpxTimingClass(input.timing_class ?? existing?.timing_class ?? 'undated'),
    outing_id: input.outing_id ?? inheritGpxOuting(db, existing),
    import_state: 'complete',
    revision_sequence: revisionSequence,
    retired_at: null,
    retired_by: null,
    imported_at: existing?.imported_at ?? timestamp,
    updated_at: timestamp,
  }

  // Bind the temporary wrapper to this revision so legacy metadata cannot
  // supply a batch identity. Preserve the caller's opaque text verbatim.
  const stagingRevisionId = randomUUID()
  const stageMetadata = JSON.stringify({
    stagingRevisionId,
    originalMetadataJson: row.metadata_json,
    stagingBatchId: publicationReceipt?.batchId ?? null,
  })
  // Nothing about the shared track changes until this file is published.
  const stagedSourcePath = separation?.shared.source_path === row.source_path
    ? `${STAGED_GPX_PATH_PREFIX}${id}`
    : row.source_path
  const stage = db.transaction(() => {
    ensureWritableMission(db, missionId)
    if (existing === undefined) {
      const stagedRow = { ...row, source_path: stagedSourcePath, import_state: 'staging' }
      const columns = Object.keys(stagedRow)
      db.prepare(`INSERT INTO gpx_track_imports (${columns.join(', ')})
        VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => stagedRow[column]))
    }
    db.prepare(`INSERT INTO gpx_import_revisions (
      id, mission_id, import_id, revision_sequence, source_revision_sequence, content_sha256,
      source_bytes_base64, source_path, file_name, display_name, geometry_json,
      metadata_json, timing_class, outing_id, import_state, completeness,
      recorded_at, audit_event_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?, ?, NULL)`)
      .run(
        stagingRevisionId, missionId, id, revisionSequence, revisionSequence, row.content_sha256,
        input.source_bytes_base64 ?? null, input.source_path, row.file_name, row.display_name,
        row.geometry_json, stageMetadata, row.timing_class, row.outing_id,
        completeness, timestamp,
      )
  })
  stage.immediate()
  await yieldGpxWriterTurn(beforeWrite)

  const pointStatement = db.prepare(`INSERT INTO gpx_evidence_points (
    import_id, revision_sequence, segment_index, point_index, track_name,
    lat, lon, elevation, source_time
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  for (let offset = 0; offset < (input.points?.length ?? 0); offset += chunkSize) {
    const chunk = input.points.slice(offset, offset + chunkSize)
    const writeChunk = db.transaction(() => {
      ensureWritableMission(db, missionId)
      for (const point of chunk) {
        pointStatement.run(
          id, revisionSequence, point.segment_index, point.point_index,
          point.track_name ?? null, point.lat, point.lon, point.elevation ?? null,
          point.timestamp === null || point.timestamp === undefined
            ? null
            : normalizeIsoTimestamp(point.timestamp, 'GPX source time'),
        )
      }
    })
    writeChunk.immediate()
    await yieldGpxWriterTurn(beforeWrite)
  }
  const rejectionStatement = db.prepare(`INSERT INTO gpx_evidence_rejections (
    id, import_id, revision_sequence, kind, segment_index, point_index, reason, source_value
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  for (let offset = 0; offset < (input.rejections?.length ?? 0); offset += chunkSize) {
    const chunk = input.rejections.slice(offset, offset + chunkSize)
    const writeChunk = db.transaction(() => {
      ensureWritableMission(db, missionId)
      for (const rejection of chunk) {
        rejectionStatement.run(
          randomUUID(), id, revisionSequence, rejection.kind, rejection.segment_index,
          rejection.point_index ?? null, rejection.reason, rejection.source_value ?? null,
        )
      }
    })
    writeChunk.immediate()
    await yieldGpxWriterTurn(beforeWrite)
  }

  await yieldGpxWriterTurn(beforeWrite)

  const publish = db.transaction(() => {
    ensureWritableMission(db, missionId)
    const publicationTimestamp = now()
    const current = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(id)
    // Retiring the shared track while its changed file is staged also stops that file [DON-309].
    const sharedRetiredWhileStaged = separation !== null && separation.shared.retired_at === null
      && db.prepare('SELECT 1 FROM gpx_track_imports WHERE id = ? AND retired_at IS NOT NULL')
        .get(separation.shared.id) !== undefined
    const currentMatchesStage = existing === undefined
      ? !sharedRetiredWhileStaged && current?.mission_id === missionId && current.import_state === 'staging'
        && (separation === null || readSeparableGpxTrack(db, separation, input.source_path) !== undefined)
        && Number(current.revision_sequence) === revisionSequence
        && current.source_path === stagedSourcePath
        && current.content_sha256 === row.content_sha256
      : current?.mission_id === existing.mission_id && current.import_state === 'complete'
        && current.retired_at === existing.retired_at
        && Number(current.revision_sequence) === Number(existing.revision_sequence)
        && current.source_path === existing.source_path
        && current.content_sha256 === existing.content_sha256
        && current.metadata_json === existing.metadata_json
        && current.outing_id === existing.outing_id
        && current.updated_at === existing.updated_at
    if (!currentMatchesStage) {
      const reason = sharedRetiredWhileStaged
        || (current?.retired_at !== null && current?.retired_at !== undefined)
        ? 'GPX evidence was retired while its replacement revision was staged; the staged revision was not published.'
        : 'GPX evidence changed while its replacement revision was staged; the stale revision was not published.'
      db.prepare(`DELETE FROM gpx_import_revisions
        WHERE import_id = ? AND revision_sequence = ? AND import_state = 'staging'`)
        .run(id, revisionSequence)
      if (existing === undefined) {
        db.prepare(`DELETE FROM gpx_track_imports
          WHERE id = ? AND revision_sequence = ? AND import_state = 'staging'`)
          .run(id, revisionSequence)
      }
      if (publicationReceipt !== null) {
        recordGpxImportFailureWithinTransaction(db, {
          batchId: publicationReceipt.batchId,
          missionId: publicationReceipt.missionId,
          sourcePath: publicationReceipt.sourcePath,
          fileName: row.file_name,
          contentSha256: row.content_sha256,
          sourceBytesBase64: input.source_bytes_base64 ?? null,
          reason,
        }, publicationTimestamp)
      }
      return { published: false, reason }
    }
    const publishedRow = {
      ...row,
      imported_at: existing?.imported_at ?? publicationTimestamp,
      updated_at: publicationTimestamp,
    }
    if (separation !== null) {
      releaseSharedGpxPath(db, separation, input.source_path, normalizedHash, publicationTimestamp)
    }
    const columns = Object.keys(publishedRow)
    const assignments = columns
      .filter((column) => !IMMUTABLE_UPSERT_COLUMNS.gpx_track_imports.has(column))
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')
    db.prepare(`INSERT INTO gpx_track_imports (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT(id) DO UPDATE SET ${assignments}`)
      .run(...columns.map((column) => publishedRow[column]))
    if (existing === undefined) {
      db.prepare(`UPDATE gpx_track_imports SET imported_at = ? WHERE id = ?`)
        .run(publicationTimestamp, id)
    }
    upsertGpxAlias(db, missionId, id, input.source_path, input.file_name, publicationTimestamp)
    if (separation !== null) {
      insertGpxFileSeparatedEvent(db, separation, input, id, row.content_sha256, publicationTimestamp)
    }
    if (restoring) {
      insertGpxRestoredEvent(db, missionId, existing, row, input.source_path, publicationTimestamp)
    }
    if (existing !== undefined && existing.outing_id !== null && row.outing_id === null) {
      insertGpxOutingClearedEvent(db, existing, revisionSequence, publicationTimestamp)
    }
    const auditEventId = insertEvent(
      db,
      missionId,
      existing === undefined ? 'gpx_import_created' : 'gpx_import_updated',
      publicationTimestamp,
      {
        gpx_import_id: id,
        source_path: input.source_path,
        content_sha256: row.content_sha256,
        revision_sequence: revisionSequence,
        timing_class: row.timing_class,
        completeness,
      },
    )
    db.prepare(`UPDATE gpx_import_revisions
      SET import_state = 'complete', metadata_json = ?, recorded_at = ?, audit_event_id = ?
      WHERE import_id = ? AND revision_sequence = ?`)
      .run(row.metadata_json, publicationTimestamp, auditEventId, id, revisionSequence)
    if (publicationReceipt !== null) {
      settleGpxImportSourceReceiptWithinTransaction(
        db,
        publicationReceipt,
        publicationTimestamp,
      )
    }
    return { published: true, reason: null }
  })
  const publication = publish.immediate()
  if (!publication.published) throw new Error(publication.reason)
  const published = readPublishedGpxImport(db, id, separation)
  return restoring ? { ...published, restored: true } : published
}

/** Updates renderer presentation metadata without resending or rewriting retained GPX evidence. */
function updateGpxImportPresentation(db, input) {
  const candidate = normalizeGpxRendererRecord(input, 'GPX presentation')
  const importId = normalizeGpxRendererId(candidate.id, 'GPX import')
  const missionId = normalizeGpxRendererId(candidate.mission_id, 'GPX import mission')
  const displayName = candidate.display_name === undefined
    ? undefined
    : normalizeBoundedRequiredText(candidate.display_name, 'GPX display name', 500)
  if (
    candidate.metadata_json !== undefined && candidate.metadata_json !== null &&
    (typeof candidate.metadata_json !== 'string' || candidate.metadata_json.length > 100_000)
  ) {
    throw new Error('GPX import presentation metadata must be bounded JSON text.')
  }
  if (candidate.metadata_json !== undefined && candidate.metadata_json !== null) {
    try {
      JSON.parse(candidate.metadata_json)
    } catch {
      throw new Error('GPX import presentation metadata must be valid JSON text.')
    }
  }
  const timestamp = now()
  const transaction = db.transaction(() => {
    assertNoUnsettledLegacyGpxTarget(db, importId, missionId, null)
    ensureWritableMission(db, missionId)
    const existing = db.prepare(`SELECT id, mission_id, import_state, retired_at,
      source_path, file_name, display_name, metadata_json, revision_sequence
      FROM gpx_track_imports WHERE id = ?`).get(importId)
    if (existing === undefined || existing.mission_id !== missionId) {
      throw new Error('Active GPX evidence was not found in the requested mission.')
    }
    if (existing.import_state !== 'complete' || existing.retired_at !== null) {
      throw new Error('Only active, complete GPX evidence presentation can be updated.')
    }
    assertGpxTrackShowsExpectedFile(existing, candidate.expected_source_path, candidate.expected_revision_sequence)
    db.prepare(`UPDATE gpx_track_imports
      SET display_name = ?, metadata_json = ?, updated_at = ? WHERE id = ?`)
      .run(
        displayName ?? existing.display_name,
        candidate.metadata_json === undefined ? existing.metadata_json : candidate.metadata_json,
        timestamp,
        importId,
      )
    insertEvent(db, missionId, 'gpx_import_presentation_updated', timestamp, {
      gpx_import_id: importId,
      fields: [
        ...(displayName === undefined ? [] : ['display_name']),
        ...(candidate.metadata_json === undefined ? [] : ['metadata_json']),
      ],
    })
    return projectGpxImportForRenderer(readGpxImportWithoutRetainedBytes(db, importId))
  })
  return transaction.immediate()
}

/** Removes exact retained bytes and enforces the single-response renderer budget. */
function projectGpxImportForRenderer(row) {
  const { source_bytes_base64: _retainedSourceBytes, ...projection } = row
  return packGpxRendererPage([projection], { limit: 1 }).entries[0]
}

/** Reads one GPX projection without materializing retained source bytes in Electron main. */
function readGpxImportWithoutRetainedBytes(db, importId) {
  const row = db.prepare(`SELECT id, mission_id, source_path, file_name, display_name,
      geometry_json, metadata_json, content_sha256, timing_class, outing_id,
      import_state, revision_sequence, retired_at, retired_by, imported_at, updated_at
    FROM gpx_track_imports WHERE id = ?`).get(importId)
  if (row === undefined) throw new Error(`GPX import ${importId} was not found.`)
  return row
}

/** Saves a track's new outing (or none) as an immutable revision of the same evidence. */
function insertGpxOutingRevision(db, track, outingId, nextSequence, timestamp, auditEventId) {
  db.prepare(`UPDATE gpx_track_imports
    SET outing_id = ?, revision_sequence = ?, updated_at = ? WHERE id = ?`)
    .run(outingId, nextSequence, timestamp, track.id)
  db.prepare(`INSERT INTO gpx_import_revisions (
    id, mission_id, import_id, revision_sequence, source_revision_sequence, content_sha256,
    source_bytes_base64, source_path, file_name, display_name, geometry_json,
    metadata_json, timing_class, outing_id, completeness, recorded_at, audit_event_id
  ) SELECT ?, mission_id, import_id, ?, source_revision_sequence, content_sha256, NULL,
    source_path, file_name, display_name, geometry_json, metadata_json, timing_class,
    ?, completeness, ?, ?
  FROM gpx_import_revisions WHERE import_id = ? AND revision_sequence = ?`)
    .run(randomUUID(), nextSequence, outingId, timestamp, auditEventId, track.id, Number(track.revision_sequence))
}

/** Assigns retained GPX evidence to an outing as a new immutable revision. */
function assignGpxEvidenceToOuting(db, input) {
  const candidate = normalizeGpxRendererRecord(input, 'GPX outing assignment')
  const importId = normalizeGpxRendererId(candidate.import_id, 'GPX import')
  const outingId = normalizeGpxRendererId(
    candidate.outing_id,
    'GPX outing',
    MAX_GPX_RENDERER_OUTING_ID_LENGTH,
  )
  const assignedBy = normalizeBoundedOptionalTextValue(
    candidate.assigned_by,
    'GPX outing assignment coordinator',
    MAX_GPX_RENDERER_ACTOR_LENGTH,
  )
  // Read inside the write transaction: an import worker can publish at any moment.
  const transaction = db.transaction(() => {
    assertNoUnsettledLegacyGpxTarget(db, importId, null, null)
    const existing = db.prepare(`SELECT id, mission_id, source_path, file_name, outing_id, import_state,
        retired_at, revision_sequence
      FROM gpx_track_imports WHERE id = ?`).get(importId)
    if (existing === undefined || existing.retired_at !== null) {
      throw new Error(`Active GPX evidence ${importId} was not found.`)
    }
    const outing = db.prepare('SELECT * FROM outings WHERE id = ?').get(outingId)
    if (outing?.mission_id !== existing.mission_id) {
      throw new Error('GPX evidence outing is not in the same mission.')
    }
    assertGpxTrackShowsExpectedFile(existing, candidate.expected_source_path, candidate.expected_revision_sequence)
    if (existing.outing_id === outingId) return readGpxImportWithoutRetainedBytes(db, importId)
    const timestamp = now()
    const nextSequence = Number(existing.revision_sequence) + 1
    ensureWritableMission(db, existing.mission_id)
    const auditEventId = insertEvent(db, existing.mission_id, 'gpx_import_outing_assigned', timestamp, {
      gpx_import_id: importId,
      outing_id: outingId,
      assigned_by: assignedBy,
      revision_sequence: nextSequence,
    })
    insertGpxOutingRevision(db, existing, outingId, nextSequence, timestamp, auditEventId)
    return readGpxImportWithoutRetainedBytes(db, importId)
  })
  return transaction.immediate()
}

/** Retires the transaction-current GPX revision without deleting retained evidence. */
// DON-306: a retired track keeps its path identity, so replay stays truthful
// (retired_at bounds its visibility). Tell the operator how to proceed in plain
// words; a real Restore needs retire/restore intervals (DON-309).
/**
 * Drops the watched-folder paths that would only repeat a known answer: a
 * retired file whose bytes are unchanged, or a retired file whose current
 * state (changed bytes, or a read failure) was already reported. Anything else
 * goes to the worker, so new evidence is never hidden. Reads use the worker's
 * 8 MiB bound; paths arrive already normalized.
 */
async function selectWatchedGpxPathsToImport(db, missionId, paths, fingerprints = null, areaScan = false) {
  const selected = []
  const unchanged = []
  let retiredCount = 0
  let retiredIssueCount = 0
  for (const normalizedPath of paths) {
    const retired = readRetiredGpxSource(db, missionId, normalizedPath)
    if (retired === undefined) {
      if (await isUnchangedLiveGpxSource(db, missionId, normalizedPath, fingerprints, areaScan)) {
        unchanged.push(normalizedPath)
      } else {
        selected.push(normalizedPath)
      }
      continue
    }
    let contentSha256 = null
    let reason = RETIRED_GPX_CHANGED_MESSAGE
    try {
      const bytes = await readBoundedGpxSource(normalizedPath, areaScan)
      contentSha256 = createHash('sha256').update(bytes).digest('hex')
      if (contentSha256 === retired.content_sha256) {
        retiredCount++
        continue
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
    if (hasReportedGpxFailure(db, missionId, normalizedPath, contentSha256, reason)) {
      // Avoid another alert record for identical evidence, but this scan is still incomplete.
      retiredIssueCount++
      continue
    }
    selected.push(normalizedPath)
  }
  return { selected, unchanged, retiredCount, retiredIssueCount }
}

/**
 * True when this watched path already backs a live import with exactly these
 * bytes. A matching file identity (device, inode, size, mtime, ctime) verified within
 * the last few minutes skips the read;
 * any difference re-reads and re-hashes, so changed bytes always reach the
 * worker. A read failure is left to the worker, which records it visibly
 * [DON-350] [M-38].
 */
async function isUnchangedLiveGpxSource(db, missionId, sourcePath, fingerprints, areaScan) {
  const live = readLiveGpxSourceHash(db, missionId, sourcePath)
  if (live === undefined) return false
  const stat = await fs.stat(sourcePath).catch(() => null)
  if (stat === null || !stat.isFile()) return false
  const key = `${missionId}\u0000${sourcePath}`
  const known = fingerprints?.get(key)
  // Change time moves on every write and cannot be set back by sync tools, unlike the
  // modified time; the cache is also re-verified by hashing at least every few minutes.
  // Coarse timestamps (FAT/exFAT SD cards) or a write in the same tick as the last hash
  // cannot prove the bytes are unchanged, so those files are always re-hashed.
  if (known !== undefined && sameGpxFileIdentity(known, stat)
    && canTrustGpxStatFingerprint(known, known.verifiedAt)
    && Date.now() - known.verifiedAt < WATCHED_GPX_REHASH_INTERVAL_MS
    && known.contentSha256 === live) {
    return true
  }
  let contentSha256
  let after
  try {
    contentSha256 = createHash('sha256').update(await readBoundedGpxSource(sourcePath, areaScan)).digest('hex')
    after = await fs.stat(sourcePath)
  } catch {
    fingerprints?.delete(key)
    return false
  }
  // Cache only when the file did not change while it was read.
  if (sameGpxFileIdentity(stat, after)) {
    fingerprints?.set(key, {
      dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
      contentSha256, verifiedAt: Date.now(),
    })
  } else {
    fingerprints?.delete(key)
  }
  return contentSha256 === live
}

/** A cached unchanged-file verdict is re-checked by hashing at least this often. */
const WATCHED_GPX_REHASH_INTERVAL_MS = 5 * 60_000

/** True when two stats describe the same file with no write between them. */
function sameGpxFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

/** Returns the digest of the live, complete import this path (or an alias of it) names. */
function readLiveGpxSourceHash(db, missionId, sourcePath) {
  const row = db.prepare(`SELECT content_sha256 FROM gpx_track_imports
      WHERE mission_id = ? AND source_path = ? AND retired_at IS NULL
        AND import_state = 'complete' AND content_sha256 IS NOT NULL
    UNION ALL
    SELECT imports.content_sha256 FROM gpx_import_aliases AS aliases
      JOIN gpx_track_imports AS imports ON imports.id = aliases.import_id
      WHERE aliases.mission_id = ? AND aliases.source_path = ?
        AND imports.retired_at IS NULL AND imports.import_state = 'complete'
        AND imports.content_sha256 IS NOT NULL
    LIMIT 1`).get(missionId, sourcePath, missionId, sourcePath)
  return typeof row?.content_sha256 === 'string' ? row.content_sha256 : undefined
}

/** Matches the worker's path identity, so receipts and failures agree. */
function normalizeGpxSourcePathIdentity(sourcePath) {
  return path.isAbsolute(sourcePath) ? path.normalize(sourcePath) : sourcePath
}

/** Returns the retired import this exact source path (or an alias of it) names. */
function readRetiredGpxSource(db, missionId, sourcePath) {
  return db.prepare(`SELECT content_sha256 FROM gpx_track_imports
      WHERE mission_id = ? AND source_path = ? AND retired_at IS NOT NULL
    UNION ALL
    SELECT imports.content_sha256 FROM gpx_import_aliases AS aliases
      JOIN gpx_track_imports AS imports ON imports.id = aliases.import_id
      WHERE aliases.mission_id = ? AND aliases.source_path = ?
        AND imports.retired_at IS NOT NULL
    LIMIT 1`).get(missionId, sourcePath, missionId, sourcePath)
}

/** True once this exact path, content and reason were recorded as an import issue. */
function hasReportedGpxFailure(db, missionId, sourcePath, contentSha256, reason) {
  return db.prepare(`SELECT 1 FROM gpx_import_failures
    WHERE mission_id = ? AND source_path = ? AND content_sha256 IS ? AND reason = ?
    LIMIT 1`).get(missionId, sourcePath, contentSha256, safeEvidenceFailureReason(reason)) !== undefined
}

const RETIRED_GPX_CHANGED_MESSAGE = 'This GPX file was retired and has since changed. To bring the track back with the new version, use Import Files.'

const RETIRED_GPX_REIMPORT_MESSAGE = 'This GPX track was retired from the mission, so the same file cannot be imported again. To bring it back, copy or rename the file and import the copy.'

function retireGpxEvidence(db, importId, faultInjection, expectedSourcePath, expectedRevision) {
  let retired = false
  const transaction = db.transaction(() => {
    assertNoUnsettledLegacyGpxTarget(db, importId, null, null)
    const existing = db.prepare('SELECT * FROM gpx_track_imports WHERE id = ?').get(importId)
    if (existing === undefined || existing.retired_at !== null) return
    assertGpxTrackShowsExpectedFile(existing, expectedSourcePath, expectedRevision)
    ensureWritableMission(db, existing.mission_id)
    const timestamp = now()
    db.prepare('UPDATE gpx_track_imports SET retired_at = ?, updated_at = ? WHERE id = ?')
      .run(timestamp, timestamp, importId)
    insertEvent(db, existing.mission_id, 'gpx_import_deleted', timestamp, {
      gpx_import_id: importId,
      content_sha256: existing.content_sha256,
      revision_sequence: existing.revision_sequence,
      retired: true,
    })
    retired = true
  })
  faultInjection.beforeTransaction?.()
  transaction.immediate()
  return retired
}

/** Restores one observed retirement. Only verified file imports can add aliases and settle receipts. */
function restoreRetainedGpx(db, target, file = null) {
  if (!Number.isSafeInteger(target.revision_sequence) || target.revision_sequence < 1) {
    throw new Error('GPX revision is invalid. Reopen Retired tracks and try again.')
  }
  const missionId = target.mission_id
  const restore = db.transaction(() => {
    ensureWritableMission(db, missionId)
    assertNoUnsettledLegacyGpxTarget(db, target.id, null, null)
    const current = db.prepare(`SELECT id, source_path, retired_at, revision_sequence, content_sha256
      FROM gpx_track_imports
      WHERE id = ? AND mission_id = ? AND ${RETIRED_GPX_IMPORT_PREDICATE}`).get(target.id, missionId)
    if (current === undefined || current.retired_at !== target.retired_at
      || current.revision_sequence !== target.revision_sequence
      || (file !== null && current.content_sha256 !== file.hash)) {
      throw new Error('GPX evidence changed. Check the track in GPX Tracks before trying again.')
    }
    const timestamp = now()
    if (timestamp < current.retired_at) {
      throw new Error('The computer clock is earlier than the GPX retirement. Check the time before restoring.')
    }
    db.prepare(`UPDATE gpx_track_imports SET retired_at = NULL, retired_by = NULL, updated_at = ?
      WHERE id = ?`).run(timestamp, current.id)
    if (file !== null) upsertGpxAlias(db, missionId, current.id, file.sourcePath, file.fileName, timestamp)
    insertGpxRestoredEvent(db, missionId, current, current, file?.sourcePath ?? current.source_path, timestamp)
    if (file !== null && file.publicationReceipt !== null) {
      settleGpxImportSourceReceiptWithinTransaction(db, file.publicationReceipt, timestamp)
    }
  })
  restore.immediate()
}

/**
 * Records that a retired GPX track is back. Replay reads this event (with the
 * matching gpx_import_deleted) to hide the track only while it was retired.
 */
function insertGpxRestoredEvent(db, missionId, previous, result, sourcePath, timestamp) {
  return insertEvent(db, missionId, 'gpx_import_restored', timestamp, {
    gpx_import_id: previous.id,
    source_path: sourcePath,
    // The observed retirement time, so replay can hide the whole gap even
    // for a track retired before retire events carried its id.
    previous_retired_at: previous.retired_at,
    previous_revision_sequence: Number(previous.revision_sequence),
    previous_content_sha256: previous.content_sha256,
    content_sha256: result.content_sha256,
    revision_sequence: Number(result.revision_sequence),
    restored: true,
  })
}

/** Only new worker imports start red. A replacement keeps even the absence of a legacy colour. */
function importMetadataWithColour(existing, input) {
  if (input.new_track_color === undefined) return input.metadata_json ?? null
  if (existing !== undefined) return presentationForRestoredGpx(existing, input).metadata_json
  return JSON.stringify({ ...JSON.parse(input.metadata_json), color: input.new_track_color })
}

/**
 * Keeps the operator's chosen name and colour when a retired track comes back
 * with changed bytes; parser counts come from the new file.
 */
function presentationForRestoredGpx(existing, input) {
  let parsed = {}
  let previous = {}
  try { parsed = JSON.parse(input.metadata_json ?? '{}') ?? {} } catch { parsed = {} }
  try { previous = JSON.parse(existing.metadata_json ?? '{}') ?? {} } catch { previous = {} }
  const metadata = typeof previous?.color === 'string'
    ? { ...parsed, color: previous.color }
    : parsed
  return {
    display_name: existing.display_name,
    metadata_json: input.metadata_json === undefined && existing.metadata_json === null
      ? null
      : JSON.stringify(metadata),
  }
}

function upsertGpxAlias(db, missionId, importId, sourcePath, fileName, timestamp) {
  db.prepare(`INSERT INTO gpx_import_aliases (
    mission_id, import_id, source_path, file_name, first_seen_at, last_seen_at
  ) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(mission_id, source_path) DO UPDATE SET
    import_id = excluded.import_id,
    file_name = excluded.file_name,
    last_seen_at = excluded.last_seen_at`)
    .run(missionId, importId, sourcePath, fileName, timestamp, timestamp)
}

function assertGpxIdentityPathAgreement(...candidates) {
  const identities = [...new Set(candidates.filter(Boolean).map((candidate) => candidate.id))]
  if (identities.length > 1) {
    throw new Error(
      `GPX identity ${identities[0]} cannot use a path that belongs to different GPX evidence ${identities[1]}.`,
    )
  }
}

/** Prevents a revisionless legacy artifact from changing before reconstruction or bounded repair. */
function assertNoUnsettledLegacyGpxTarget(db, importId, missionId, sourcePath) {
  const byId = importId === undefined || importId === null
    ? undefined
    : db.prepare(`SELECT 1 FROM gpx_track_imports AS imports
        WHERE imports.id = ? AND NOT EXISTS (
          SELECT 1 FROM gpx_import_revisions AS revisions WHERE revisions.import_id = imports.id
        ) LIMIT 1`).get(importId)
  const byPath = missionId === undefined || missionId === null
    || sourcePath === undefined || sourcePath === null
    ? undefined
    : db.prepare(`SELECT 1 FROM gpx_track_imports AS imports
        WHERE imports.mission_id = ? AND imports.source_path = ? AND NOT EXISTS (
          SELECT 1 FROM gpx_import_revisions AS revisions WHERE revisions.import_id = imports.id
        ) LIMIT 1`)
      .get(missionId, sourcePath)
  if (byId !== undefined || byPath !== undefined) {
    throw new Error(
      'Revisionless legacy GPX evidence cannot be changed or retired while bounded reconstruction or quarantine repair remains unsettled.',
    )
  }
}

function normalizeGpxContentHash(value, sourceBytesBase64) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error('GPX source content hash must be a SHA-256 hexadecimal digest.')
  }
  const normalized = value.toLowerCase()
  if (sourceBytesBase64 !== undefined && sourceBytesBase64 !== null) {
    if (typeof sourceBytesBase64 !== 'string') {
      throw new Error('GPX retained source bytes must be Base64 text.')
    }
    const bytes = Buffer.from(sourceBytesBase64, 'base64')
    if (bytes.toString('base64') !== sourceBytesBase64.replace(/\s+/gu, '')) {
      throw new Error('GPX retained source bytes are not valid Base64.')
    }
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== normalized) {
      throw new Error('GPX source content hash does not match retained source bytes.')
    }
  }
  return normalized
}

function normalizeGpxTimingClass(value) {
  if (!['fully_dated', 'partially_dated', 'undated'].includes(value)) {
    throw new Error('GPX timing class is invalid.')
  }
  return value
}

function normalizeIsoTimestamp(value, label) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${label} is invalid.`)
  }
  return new Date(Date.parse(value)).toISOString()
}

/** Requires an explicit-offset, calendar-valid instant for coordinator pass evidence. */
function normalizeStrictSearchTimestamp(value, label) {
  const normalized = normalizeBoundedRequiredText(
    value,
    label,
    MAX_SEARCH_OPERATION_TIMESTAMP_LENGTH,
  )
  if (!isStrictTrackingTimestamp(normalized)) {
    throw new Error(`${label} must be a valid ISO8601 date-time with an explicit offset.`)
  }
  return new Date(Date.parse(normalized)).toISOString()
}

function gpxDefaults(input) {
  const timestamp = now()
  return {
    id: input.id ?? randomUUID(),
    mission_id: input.mission_id,
    source_path: input.source_path,
    file_name: input.file_name,
    display_name: input.display_name,
    geometry_json: input.geometry_json,
    metadata_json: input.metadata_json ?? null,
    imported_at: timestamp,
    updated_at: timestamp,
  }
}

function listLayerCatalogMetadata(db, missionId) {
  return all(
    db,
    `SELECT mission_id, node_id, parent_node_id, node_kind, alias, is_favorite, is_visible,
            display_order, metadata_json, updated_at
       FROM layer_catalog_entries
      WHERE mission_id = ?
      ORDER BY parent_node_id ASC, display_order ASC, node_id ASC`,
    missionId,
  ).map(fromLayerCatalogRow)
}

function upsertLayerCatalogMetadata(db, input) {
  ensureWritableMission(db, input.missionId)
  const timestamp = now()
  const transaction = db.transaction(() => {
    db.prepare(`INSERT INTO layer_catalog_entries (
      mission_id, node_id, parent_node_id, node_kind, alias, is_favorite, is_visible,
      display_order, metadata_json, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mission_id, node_id) DO UPDATE SET
      parent_node_id = excluded.parent_node_id,
      node_kind = excluded.node_kind,
      alias = excluded.alias,
      is_favorite = excluded.is_favorite,
      is_visible = excluded.is_visible,
      display_order = excluded.display_order,
      metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at`)
    .run(
      input.missionId,
      input.nodeId,
      input.parentNodeId,
      input.nodeKind,
      input.alias ?? null,
      Number(input.isFavorite ?? false),
      Number(input.isVisible ?? true),
      input.displayOrder ?? 0,
      input.metadataJson ?? null,
      timestamp,
    )
    insertEvent(db, input.missionId, 'layer_catalog_metadata_updated', timestamp, {
      node_id: input.nodeId,
      parent_node_id: input.parentNodeId,
      node_kind: input.nodeKind,
      is_visible: Boolean(input.isVisible ?? true),
    })
  })
  transaction()
  const row = db.prepare(`SELECT mission_id, node_id, parent_node_id, node_kind, alias, is_favorite,
      is_visible, display_order, metadata_json, updated_at
      FROM layer_catalog_entries
      WHERE mission_id = ? AND node_id = ?`)
    .get(input.missionId, input.nodeId)
  return fromLayerCatalogRow(row)
}

const LAYER_CATALOG_NODE_KINDS = new Set(['group', 'layer', 'feature_item'])
const MAX_LAYER_CATALOG_PATCHES = 5_000
const MAX_LAYER_CATALOG_ALIAS_LENGTH = 500
const LAYER_CATALOG_ROOT_NODE_ID = 'root:mission-catalog'
const LAYER_CATALOG_GROUP_IDS = new Set(['group:tracking', 'group:helicopters', 'group:map-tools', 'group:gpx-tracks'])
const MARKER_LAYER_BY_TYPE = {
  ipp_lkp: 'layer:markers:ipp-lkp', clue: 'layer:markers:clues', hazard: 'layer:markers:hazards', casualty: 'layer:markers:casualties',
}
const DRAWING_LAYER_BY_TYPE = {
  line: 'layer:drawings:line', search_area: 'layer:drawings:search-area', range_ring: 'layer:drawings:range-ring',
  bearing_line: 'layer:drawings:bearing-line', search_sector: 'layer:drawings:search-sector', text_label: 'layer:drawings:text-label',
}
const HELICOPTER_LAYER_BY_SLOT = {
  slot_1: 'layer:helicopters:slot-1', slot_2: 'layer:helicopters:slot-2', slot_3: 'layer:helicopters:slot-3', slot_4: 'layer:helicopters:slot-4',
}
const LAYER_CATALOG_STATIC_LAYER_PARENTS = new Map([
  ['layer:tracking:devices', 'group:tracking'],
  ['layer:tracking:breadcrumbs', 'group:tracking'],
  ['layer:map-tools:measurements', 'group:map-tools'],
  ...Object.values(MARKER_LAYER_BY_TYPE).map((id) => [id, 'group:map-tools']),
  ...Object.values(DRAWING_LAYER_BY_TYPE).map((id) => [id, 'group:map-tools']),
  ...Object.values(HELICOPTER_LAYER_BY_SLOT).map((id) => [id, 'group:helicopters']),
])
const MAP_TOOLS_GROUP_ID = 'group:map-tools'
/** Each Map Tools layer with the order the catalog lists it in; used when a row is first written. */
const MAP_TOOLS_LAYER_ORDER = new Map([
  ['layer:markers:ipp-lkp', 10], ['layer:markers:clues', 20], ['layer:markers:hazards', 30], ['layer:markers:casualties', 40],
  ['layer:drawings:line', 50], ['layer:drawings:search-area', 60], ['layer:drawings:range-ring', 70],
  ['layer:drawings:bearing-line', 80], ['layer:drawings:search-sector', 90], ['layer:drawings:text-label', 100],
  ['layer:map-tools:measurements', 110],
])
const LAYER_CATALOG_CHANGE_FIELDS = new Set(['missionId', 'patches'])
const LAYER_CATALOG_PATCH_FIELDS = new Set(['nodeId', 'parentNodeId', 'nodeKind', 'defaults', 'isVisible', 'alias', 'displayOrder'])
const LAYER_CATALOG_DEFAULT_FIELDS = new Set(['isVisible', 'alias', 'displayOrder'])

function assertOnlyFields(value, allowed, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${label} has an unknown field: ${key}.`)
  }
}

function assertLayerCatalogAlias(value, label) {
  if (value === null) return
  if (typeof value !== 'string') throw new Error(`${label} has an invalid alias: it must be text or empty.`)
  if (value.length > MAX_LAYER_CATALOG_ALIAS_LENGTH) throw new Error(`${label} has an alias longer than ${MAX_LAYER_CATALOG_ALIAS_LENGTH} characters.`)
}

/**
 * Where a node belongs in the layer catalog: its kind and allowed parents. A
 * mission item must exist in this mission and sit under the layer for its
 * type. Anything else is not a node the catalog can hold [DON-406].
 */
function expectedLayerCatalogPlace(db, missionId, nodeId) {
  if (LAYER_CATALOG_GROUP_IDS.has(nodeId)) return { nodeKind: 'group', parents: [null, LAYER_CATALOG_ROOT_NODE_ID] }
  const staticParent = LAYER_CATALOG_STATIC_LAYER_PARENTS.get(nodeId)
  if (staticParent !== undefined) return { nodeKind: 'layer', parents: [staticParent] }
  const [scope, kind, ...rest] = nodeId.split(':')
  const id = rest.join(':')
  const entity = (table, label, column = 'id') => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE ${column} = ? AND mission_id = ?`).get(id, missionId)
    if (row === undefined) throw new Error(`Layer catalog node ${nodeId} refers to no ${label} ${id} in this mission.`)
    return row
  }
  if (id !== '' && scope === 'layer' && kind === 'gpx') {
    entity('gpx_track_imports', 'GPX track')
    return { nodeKind: 'layer', parents: ['group:gpx-tracks'] }
  }
  if (id !== '' && scope === 'feature') {
    switch (kind) {
      case 'device': return { nodeKind: 'feature_item', parents: ['layer:tracking:devices'] }
      case 'tracking-breadcrumb': return { nodeKind: 'feature_item', parents: ['layer:tracking:breadcrumbs'] }
      case 'measurement': return { nodeKind: 'feature_item', parents: ['layer:map-tools:measurements'] }
      case 'marker': return { nodeKind: 'feature_item', parents: [MARKER_LAYER_BY_TYPE[entity('markers', 'marker').type]] }
      case 'drawing': return { nodeKind: 'feature_item', parents: [DRAWING_LAYER_BY_TYPE[entity('drawings', 'drawing').type]] }
      case 'helicopter': return { nodeKind: 'feature_item', parents: [HELICOPTER_LAYER_BY_SLOT[entity('helicopters', 'helicopter').slot_key]] }
      case 'gpx':
        entity('gpx_track_imports', 'GPX track')
        return { nodeKind: 'feature_item', parents: [`layer:gpx:${id}`] }
      default: break
    }
  }
  throw new Error(`${nodeId} is not a layer catalog node that can be saved.`)
}

/**
 * Makes a newly saved drawing visible: switches on its layer and the Map Tools
 * group if either is saved off, and saves hidden whatever was hidden only by
 * them (the layer's other drawings; under the group, the other layers), so
 * showing the new drawing never brings anything else back. Runs inside the
 * caller's transaction and writes one audit event per row. Changes nothing
 * when the layer is already shown. Returns the rows written.
 */
function showNewDrawingLayer(db, drawing) {
  const missionId = drawing.mission_id
  const layerId = DRAWING_LAYER_BY_TYPE[drawing.type]
  if (layerId === undefined) throw new Error(`Drawing type ${drawing.type} has no layer to show it in.`)
  const select = db.prepare(`SELECT mission_id, node_id, parent_node_id, node_kind, alias, is_favorite,
      is_visible, display_order, metadata_json, updated_at
      FROM layer_catalog_entries
      WHERE mission_id = ? AND node_id = ?`)
  const isSavedHidden = (nodeId) => select.get(missionId, nodeId)?.is_visible === 0
  const groupHidden = isSavedHidden(MAP_TOOLS_GROUP_ID)
  const layerHidden = isSavedHidden(layerId)
  const ownNodeId = `feature:drawing:${drawing.id}`
  const changes = []
  if (groupHidden || layerHidden) {
    const siblings = db.prepare(`SELECT id, display_order FROM drawings
      WHERE mission_id = ? AND type = ? AND retired_at IS NULL AND id <> ?`).all(missionId, drawing.type, drawing.id)
    for (const sibling of siblings) {
      changes.push({ nodeId: `feature:drawing:${sibling.id}`, parentNodeId: layerId, nodeKind: 'feature_item', isVisible: false, displayOrder: sibling.display_order })
    }
  }
  if (groupHidden) {
    for (const [otherLayerId, order] of MAP_TOOLS_LAYER_ORDER) {
      if (otherLayerId !== layerId) changes.push({ nodeId: otherLayerId, parentNodeId: MAP_TOOLS_GROUP_ID, nodeKind: 'layer', isVisible: false, displayOrder: order })
    }
    changes.push({ nodeId: MAP_TOOLS_GROUP_ID, parentNodeId: LAYER_CATALOG_ROOT_NODE_ID, nodeKind: 'group', isVisible: true, displayOrder: 30 })
  }
  if (layerHidden) changes.push({ nodeId: layerId, parentNodeId: MAP_TOOLS_GROUP_ID, nodeKind: 'layer', isVisible: true, displayOrder: MAP_TOOLS_LAYER_ORDER.get(layerId) })
  changes.push({ nodeId: ownNodeId, parentNodeId: layerId, nodeKind: 'feature_item', isVisible: true, displayOrder: drawing.display_order })

  const timestamp = now()
  const write = db.prepare(`INSERT INTO layer_catalog_entries (
      mission_id, node_id, parent_node_id, node_kind, alias, is_favorite, is_visible,
      display_order, metadata_json, updated_at
    )
    VALUES (?, ?, ?, ?, NULL, 0, ?, ?, NULL, ?)
    ON CONFLICT(mission_id, node_id) DO UPDATE SET
      is_visible = excluded.is_visible,
      updated_at = excluded.updated_at`)
  const written = []
  for (const change of changes) {
    // A row that already says so is left alone; one with no row yet is shown by default.
    const stored = select.get(missionId, change.nodeId)
    if (stored === undefined ? change.isVisible : Boolean(stored.is_visible) === change.isVisible) continue
    write.run(missionId, change.nodeId, change.parentNodeId, change.nodeKind, Number(change.isVisible), change.displayOrder, timestamp)
    insertEvent(db, missionId, 'layer_catalog_metadata_updated', timestamp, {
      node_id: change.nodeId,
      parent_node_id: stored?.parent_node_id ?? change.parentNodeId,
      node_kind: change.nodeKind,
      is_visible: change.isVisible,
      reason: 'new_drawing_shown',
      drawing_id: drawing.id,
    })
    written.push(fromLayerCatalogRow(select.get(missionId, change.nodeId)))
  }
  return written
}

/**
 * Applies several layer catalog changes as one SQLite transaction [DON-406].
 *
 * Input is checked strictly before anything is written: only known fields,
 * values of the right type (nothing is converted), and every row must be a
 * node the catalog can hold, in its proper place. A row for a drawing, marker,
 * helicopter or GPX track must refer to one in this mission. A change never
 * moves a row to another parent or kind.
 *
 * Each patch changes only the fields it names (visibility, alias, order) on
 * the row as stored, so an alias save never overwrites a visibility change.
 * A row that does not exist yet starts from the patch's defaults (the value
 * the catalog showed). Every row gets its audit event in the same transaction;
 * if any row fails, nothing is saved and nothing is recorded. Returns the
 * committed rows in patch order.
 */
function patchLayerCatalogMetadata(db, input) {
  assertOnlyFields(input, LAYER_CATALOG_CHANGE_FIELDS, 'Layer catalog change')
  const missionId = input.missionId
  if (typeof missionId !== 'string' || missionId === '') throw new Error('Layer catalog change needs a mission id.')
  const patches = input.patches
  if (!Array.isArray(patches) || patches.length === 0) throw new Error('Layer catalog change has no rows to save.')
  if (patches.length > MAX_LAYER_CATALOG_PATCHES) throw new Error(`Layer catalog change has too many rows (${patches.length}).`)
  ensureWritableMission(db, missionId)
  const timestamp = now()
  const select = db.prepare(`SELECT mission_id, node_id, parent_node_id, node_kind, alias, is_favorite,
      is_visible, display_order, metadata_json, updated_at
      FROM layer_catalog_entries
      WHERE mission_id = ? AND node_id = ?`)
  const write = db.prepare(`INSERT INTO layer_catalog_entries (
      mission_id, node_id, parent_node_id, node_kind, alias, is_favorite, is_visible,
      display_order, metadata_json, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mission_id, node_id) DO UPDATE SET
      alias = excluded.alias,
      is_visible = excluded.is_visible,
      display_order = excluded.display_order,
      updated_at = excluded.updated_at`)
  const transaction = db.transaction(() => patches.map((patch, index) => {
    const label = `Layer catalog row ${index + 1}`
    assertOnlyFields(patch, LAYER_CATALOG_PATCH_FIELDS, label)
    if (typeof patch.nodeId !== 'string' || patch.nodeId === '') throw new Error(`${label} has no node id.`)
    const rowLabel = `${label} (${patch.nodeId})`
    if (!LAYER_CATALOG_NODE_KINDS.has(patch.nodeKind)) throw new Error(`${rowLabel} has an unknown node kind: ${String(patch.nodeKind)}.`)
    if (patch.parentNodeId !== null && typeof patch.parentNodeId !== 'string') throw new Error(`${rowLabel} has an invalid parent.`)
    if (patch.isVisible !== undefined && typeof patch.isVisible !== 'boolean') throw new Error(`${rowLabel} has an invalid visibility: it must be true or false.`)
    if (patch.alias !== undefined) assertLayerCatalogAlias(patch.alias, rowLabel)
    if (patch.displayOrder !== undefined && !Number.isInteger(patch.displayOrder)) throw new Error(`${rowLabel} has an invalid order: it must be a whole number.`)
    if (patch.isVisible === undefined && patch.alias === undefined && patch.displayOrder === undefined) {
      throw new Error(`${rowLabel} has nothing to change.`)
    }
    assertOnlyFields(patch.defaults, LAYER_CATALOG_DEFAULT_FIELDS, `${rowLabel} defaults`)
    const defaults = patch.defaults

    const place = expectedLayerCatalogPlace(db, missionId, patch.nodeId)
    if (patch.nodeKind !== place.nodeKind) throw new Error(`${rowLabel} is a ${place.nodeKind}; a change cannot make it a ${patch.nodeKind}.`)
    if (!place.parents.includes(patch.parentNodeId)) {
      throw new Error(`${rowLabel} belongs under ${place.parents.filter((parent) => parent !== null).join(' or ')}, not ${String(patch.parentNodeId)}.`)
    }

    const stored = select.get(missionId, patch.nodeId)
    // Only what is written is checked: the defaults are written only when the
    // row is new. A stored value the change keeps (an older alias over the
    // limit) never blocks showing, hiding or clearing it [DON-406].
    if (stored === undefined) {
      if (typeof defaults.isVisible !== 'boolean') throw new Error(`${rowLabel} has an invalid default visibility: it must be true or false.`)
      assertLayerCatalogAlias(defaults.alias, `${rowLabel} defaults`)
      if (!Number.isInteger(defaults.displayOrder)) throw new Error(`${rowLabel} has an invalid default order: it must be a whole number.`)
    }
    const isVisible = patch.isVisible ?? (stored === undefined ? defaults.isVisible : Boolean(stored.is_visible))
    const alias = patch.alias !== undefined ? patch.alias : (stored === undefined ? defaults.alias : stored.alias)
    const displayOrder = patch.displayOrder ?? (stored === undefined ? defaults.displayOrder : stored.display_order)
    write.run(
      missionId, patch.nodeId, patch.parentNodeId, patch.nodeKind, alias,
      stored === undefined ? 0 : stored.is_favorite, Number(isVisible), displayOrder,
      stored === undefined ? null : stored.metadata_json, timestamp,
    )
    insertEvent(db, missionId, 'layer_catalog_metadata_updated', timestamp, {
      node_id: patch.nodeId,
      parent_node_id: patch.parentNodeId,
      node_kind: patch.nodeKind,
      is_visible: isVisible,
    })
    return fromLayerCatalogRow(select.get(missionId, patch.nodeId))
  }))
  return transaction()
}

function clearLayerCatalogMetadata(db, missionId) {
  ensureWritableMission(db, missionId)
  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM layer_catalog_entries WHERE mission_id = ?').run(missionId)
    insertEvent(db, missionId, 'layer_catalog_repaired', now(), {
      action: 'reset_metadata',
      mission_id: missionId,
    })
  })
  transaction()
}

function fromLayerCatalogRow(row) {
  return {
    missionId: row.mission_id,
    nodeId: row.node_id,
    parentNodeId: row.parent_node_id,
    nodeKind: row.node_kind,
    alias: row.alias,
    isFavorite: Boolean(row.is_favorite),
    isVisible: Boolean(row.is_visible),
    displayOrder: row.display_order,
    metadataJson: row.metadata_json,
    updatedAt: row.updated_at,
  }
}

function getById(db, table, id, label) {
  const row = stripUnusedDayRevision(db.prepare(`${evidenceSelect(table)} WHERE id = ?`).get(id))
  if (row === undefined) {
    throw new Error(`${label} not found: ${id}`)
  }
  return row
}

/**
 * Deletes a row by id, mirroring the Rust reference: a no-op (returns false) when the
 * row is absent, otherwise enforcing the writable-mission guard so records on a
 * finished/finalized (locked) mission cannot be silently destroyed, and emitting the
 * matching `*_deleted` audit event inside the same transaction as the row removal.
 */
function deleteById(db, table, id) {
  const existing = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
  if (existing === undefined) {
    return false
  }
  ensureWritableMission(db, existing.mission_id)
  const audit = AUDIT_EVENT_TABLES[table]
  const transaction = db.transaction(() => {
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)
    insertEvent(db, existing.mission_id, audit.deleted, now(), audit.deleteDetails(existing))
  })
  transaction()
  return true
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params)
}

function ensureWritableMission(db, missionId, shown) {
  if (readUnlockedMission(db, missionId).status === 'finished') assertFinishedMissionEditApproved(db, missionId, shown)
}

/** Keeps breadcrumbs as they are until a search found running after a restart is resumed. */
function assertBreadcrumbsNotOnHold(db, missionId) {
  const mission = getMission(db, missionId)
  if (mission.status === 'paused' && isOnRecoveryHold(db, mission)) {
    throw new Error('This mission is waiting to be resumed after a restart. Resume it before changing breadcrumbs.')
  }
}

/** Allows preparing a change without approval, because preparing it writes nothing. */
function assertMissionChangeCanBePrepared(db, missionId) {
  if (readUnlockedMission(db, missionId).status === 'finished') assertFinishedMissionOpenToApproval(db, missionId)
}

/** Returns a mission that is not locked or under archive recovery. */
function readUnlockedMission(db, missionId) {
  assertArchiveCorrectionWriterIdleForDatabase(db, missionId)
  const mission = readStoredMission(db, missionId)
  assertMissionArchiveCorrectionWritable(db, missionId)
  if (mission.status === 'finalized') {
    throw new Error(
      `Cannot write data to finished mission ${missionId}; two admins must reopen it first.`,
    )
  }
  return mission
}

/** The one rule for changing anything in a finished search, whichever store writes it. */
function assertFinishedMissionEditApproved(db, missionId, shown) {
  assertFinishedMissionOpenToApproval(db, missionId)
  assertClosedEditApproved(db, missionId, shown)
}

/** Refuses a finished search that no approval could change. */
function assertFinishedMissionOpenToApproval(db, missionId) {
  assertMissionFinalizationNotInProgress(db, missionId)
  // Refuses a search whose reopening record is damaged, approval or not.
  readActiveMissionCorrectionAuthorization(db, missionId)
}

/** Applies the store-owned archive-correction writer fence to one mutation. */
function assertArchiveCorrectionWriterIdleForDatabase(db, missionId) {
  archiveCorrectionWriterGuards.get(db)?.(missionId)
}


/** Fences every mission mutation while correction attachment custody is unresolved. */
function assertMissionArchiveCorrectionWritable(db, missionId) {
  assertArchiveCorrectionWriterIdleForDatabase(db, missionId)
  if (readMissionLiveReviewStorageState(db, missionId, { comparePhotoRecords: false }) !== 'recovery_required') return
  throw correctionRecoveryBlocker(db)
}

/** Explains why an archive correction still blocks editing or unlocking. */
function correctionRecoveryBlocker(db) {
  const uncertain = isCorrectionCommitUnverified(db) && !correctionCommitRechecks.has(db)
  const error = new Error(uncertain ? CORRECTION_UNVERIFIED_GUIDANCE
    : 'Wait for archive recovery. If still blocked, restart SAR Tracker when safe. If the warning persists, export a support bundle and contact support.')
  // Evidence outbox replay pauses on this exact code for both kinds of block.
  error.code = ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED
  return error
}

/** Rejects finished-mission bookkeeping while its immutable archive is being sealed. */
function assertMissionFinalizationNotInProgress(db, missionId) {
  const pending = db.prepare(`SELECT 1 FROM mission_finalization_fences
    WHERE mission_id = ?`).get(missionId)
  if (pending !== undefined) {
    throw new Error(
      'Mission finalization is in progress; retry this change after finalization completes.',
    )
  }
}

/** Returns a safely parsed active journal identity for migration fence ownership. */
function readArchiveCustodyMigrationIdentity(db) {
  const row = db.prepare('SELECT value FROM metadata WHERE key = ?')
    .get(ACTIVE_ARCHIVE_CUSTODY_JOURNAL_KEY)
  if (row === undefined) return null
  try {
    const record = JSON.parse(row.value)
    if (record === null || typeof record !== 'object' || Array.isArray(record)
      || record.journalVersion !== 1
      || !['building', 'publish_prepared', 'staging_cleanup_planned', 'quarantine_planned']
        .includes(record.state)
      || !ARCHIVE_UUID_V4.test(record.operationId)
      || !ARCHIVE_UUID_V4.test(record.archiveId)
      || !ARCHIVE_UUID_V4.test(record.requestEventId)
      || typeof record.missionId !== 'string' || record.missionId.length < 1
      || !Number.isSafeInteger(record.requestEventRowid) || record.requestEventRowid < 1
      || typeof record.fenceRequestedAt !== 'string'
      || Number.isNaN(Date.parse(record.fenceRequestedAt))
      || !['finalized', 'direct', 'finalized_recovery'].includes(record.archiveKind)
      || record.finalRelativePath !== `${record.archiveId}.sararch`
      || (record.protectedFinalizationEpoch !== null
        && (!Number.isSafeInteger(record.protectedFinalizationEpoch)
          || record.protectedFinalizationEpoch < 1))) {
      return Object.freeze({ corrupt: true })
    }
    return Object.freeze({ corrupt: false, record })
  } catch {
    return Object.freeze({ corrupt: true })
  }
}

/** Returns whether request details identify the journalled SARARCH2 lifecycle. */
function isJournalArchiveRequest(details) {
  return details !== null && typeof details === 'object'
    && ARCHIVE_UUID_V4.test(details.archive_id)
    && ARCHIVE_UUID_V4.test(details.operation_id)
    && ['finalized', 'direct', 'finalized_recovery'].includes(details.archive_kind)
    && details.archive_relative_path === `${details.archive_id}.sararch`
    && Object.hasOwn(details, 'protected_finalization_epoch')
}

/** Returns whether one exact active journal record owns the request fence. */
function journalOwnsArchiveFence(identity, fence, details) {
  if (!journalOwnsArchiveFenceIdentity(identity, fence)) return false
  const record = identity.record
  return record.archiveId === details.archive_id
    && record.operationId === details.operation_id
    && record.archiveKind === details.archive_kind
    && record.finalRelativePath === details.archive_relative_path
    && record.protectedFinalizationEpoch === details.protected_finalization_epoch
}

/** Returns whether the active journal owns a fence before trusting event details. */
function journalOwnsArchiveFenceIdentity(identity, fence) {
  if (identity === null || identity.corrupt === true) return false
  const record = identity.record
  return record.missionId === fence.mission_id
    && record.fenceRequestedAt === fence.requested_at
    && record.requestEventId === fence.event_id
    && record.requestEventRowid === Number(fence.event_rowid)
}

/** Detects a corrupt or incomplete request row before recovery can settle its journal. */
function activeJournalRequestIntegrityIsInvalid(db) {
  const identity = readArchiveCustodyMigrationIdentity(db)
  if (identity === null) return false
  if (identity.corrupt === true) return true
  const record = identity.record
  const row = db.prepare(`SELECT fence.mission_id, fence.requested_at,
      event.rowid AS event_rowid, event.id AS event_id, event.details_json
    FROM mission_finalization_fences AS fence
    INNER JOIN mission_events AS event
      ON event.mission_id = fence.mission_id
      AND event.timestamp = fence.requested_at
    WHERE fence.mission_id = ? AND fence.requested_at = ?
      AND event.rowid = ? AND event.id = ?`).get(
    record.missionId,
    record.fenceRequestedAt,
    record.requestEventRowid,
    record.requestEventId,
  )
  if (row === undefined || !journalOwnsArchiveFenceIdentity(identity, row)) return true
  const details = readEventDetails(row.details_json)
  return !isJournalArchiveRequest(details) || !journalOwnsArchiveFence(identity, row, details)
}

/** After direct ZIP migration only the exact legacy finalization request can resume without custody. */
function hasUnsettledJournalArchiveFence(db) {
  const fences = db.prepare('SELECT mission_id, requested_at FROM mission_finalization_fences').all()
  return fences.some((fence) => {
    const requests = readFencedArchiveRequests(db, fence.mission_id, fence.requested_at)
    if (requests.length !== 1 || requests[0].event_type !== 'mission_finalize_requested') return true
    const details = readEventDetails(requests[0].details_json)
    return details.resulting_status !== 'finished' || Object.keys(details).length !== 1
      || hasOtherArchiveCustodyClaim(db, requests[0].id, fence.mission_id, fence.requested_at)
  })
}

/** Recovers a legacy direct-archive crash without weakening a journal-owned fence. */
function recoverInterruptedDirectArchiveFences(db, migrationTime) {
  const hasFence = db.prepare(`SELECT 1 FROM mission_finalization_fences
    LIMIT 1`).get()
  if (hasFence === undefined) return
  const activeIdentity = readArchiveCustodyMigrationIdentity(db)
  const interrupted = db.prepare(`SELECT fence.mission_id, fence.requested_at,
      event.rowid AS event_rowid, event.id AS event_id, event.details_json
    FROM mission_finalization_fences AS fence
    INNER JOIN mission_events AS event
      ON event.mission_id = fence.mission_id
      AND event.event_type = 'mission_archive_requested'
      AND event.timestamp = fence.requested_at`).all()
  let unresolvedJournalFence = false
  for (const fence of interrupted) {
    const requestedDetails = readEventDetails(fence.details_json)
    if (journalOwnsArchiveFenceIdentity(activeIdentity, fence)) {
      if (!isJournalArchiveRequest(requestedDetails)
        || !journalOwnsArchiveFence(activeIdentity, fence, requestedDetails)) {
        unresolvedJournalFence = true
      }
      continue
    }
    if (activeIdentity?.corrupt === true) {
      unresolvedJournalFence = true
      continue
    }
    if (isJournalArchiveRequest(requestedDetails)) {
      if (!journalOwnsArchiveFence(activeIdentity, fence, requestedDetails)) {
        unresolvedJournalFence = true
      }
      continue
    }
    // Missing or damaged journal details are not proof that this was a ZIP.
    if (readFencedArchiveRequests(db, fence.mission_id, fence.requested_at).length !== 1
      || !['finished', 'finalized'].includes(requestedDetails.resulting_status)
      || !['direct', 'finalized_recovery'].includes(requestedDetails.archive_kind)
      || hasOtherArchiveCustodyClaim(db, fence.event_id, fence.mission_id, fence.requested_at)
      || hasLaterArchiveTransition(db, fence.mission_id, fence.event_rowid)
      || db.prepare('SELECT 1 FROM mission_archives WHERE request_event_id = ?').get(fence.event_id)
      || Object.keys(requestedDetails).some((key) => ![
        'resulting_status', 'archive_kind', 'finalization_epoch', 'replaces_archive_path',
      ].includes(key))) {
      unresolvedJournalFence = true
      continue
    }
    insertEvent(db, fence.mission_id, 'mission_archive_failed', migrationTime, {
      resulting_status: getMission(db, fence.mission_id).status,
      archive_kind: requestedDetails.archive_kind ?? 'direct',
      ...(requestedDetails.finalization_epoch === undefined
        ? {}
        : { finalization_epoch: requestedDetails.finalization_epoch }),
      ...(requestedDetails.replaces_archive_path === undefined
        ? {}
        : { replaces_archive_path: requestedDetails.replaces_archive_path }),
      error: 'SAR Tracker restarted before the direct mission archive could be sealed; retry archive creation.',
    })
    db.prepare(`DELETE FROM mission_finalization_fences
      WHERE mission_id = ? AND requested_at = ?`).run(fence.mission_id, fence.requested_at)
  }
  if (unresolvedJournalFence || activeIdentity?.corrupt === true) {
    db.prepare(`INSERT INTO metadata (key, value) VALUES (
      'archive_custody_recovery_failure', 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED'
    ) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run()
  }
}

/** Revalidates a finished-only write after any asynchronous prerequisite settles. */
function assertFinishedMissionBookkeepingAllowed(db, missionId) {
  const mission = readStoredMission(db, missionId)
  assertMissionArchiveCorrectionWritable(db, missionId)
  if (mission.status !== 'finished') {
    throw new Error('Finished-mission bookkeeping is unavailable after finalization.')
  }
  assertMissionFinalizationNotInProgress(db, missionId)
}

function validateLatLon(lat, lon, label) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new Error(`${label} latitude must be a finite value between -90 and 90.`)
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error(`${label} longitude must be a finite value between -180 and 180.`)
  }
}

/**
 * Validates the v2 custody fields a live attachment write reports with the
 * archive reader's own rules, so the ingest event never records custody the
 * archive would later reject [M-41]. Returns only the known fields.
 */
function normalizeMarkerAttachmentCustody(custody, missionId, attachmentPath) {
  let valid = custody !== null && typeof custody === 'object'
    && custody.custody_version === 2
    && typeof custody.attachment_id === 'string'
    && path.basename(attachmentPath).startsWith(`${custody.attachment_id}-`)
  if (valid) {
    try {
      readCustodyV2(custody, missionId, attachmentPath)
    } catch {
      valid = false
    }
  }
  if (!valid) {
    throw new Error('Attachment custody record is invalid; the attachment was not saved.')
  }
  return {
    custody_version: 2,
    attachment_id: custody.attachment_id,
    size_bytes: custody.size_bytes,
    sha256: custody.sha256,
    relative_path: custody.relative_path,
    display_name: custody.display_name,
  }
}

function appendEvent(db, missionId, eventType, detailsJson, timestamp = now()) {
  return insertEvent(db, missionId, eventType, timestamp, detailsJson)
}

function insertEvent(db, missionId, eventType, timestamp, detailsJson, recordedAt = now()) {
  return insertEventWithId(db, randomUUID(), missionId, eventType, timestamp, detailsJson, recordedAt)
}

function insertEventWithId(db, eventId, missionId, eventType, timestamp, detailsJson, recordedAt = now()) {
  recordClosedEditApproval(db, missionId)
  db.prepare(`INSERT INTO mission_events (
    id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
  ) VALUES (?, ?, ?, ?, ?, ?, 'complete')`)
    .run(
      eventId,
      missionId,
      eventType,
      timestamp,
      detailsJson === undefined || detailsJson === null ? null : JSON.stringify(detailsJson),
      recordedAt,
    )
  // A completed mirror adds an audit receipt only. Keep the current generation,
  // including any evidence changes committed while the backup worker ran.
  if (eventType !== 'mission_backup_synced') bumpMissionReplayGeneration(db, missionId)
  return eventId
}

function now() {
  return new Date().toISOString()
}

/** Invalidates open replay track cursors after evidence becomes newly queryable. */
function bumpMissionReplayGeneration(db, missionId) {
  db.prepare(`INSERT INTO mission_replay_generations (mission_id, generation)
    VALUES (?, 1)
    ON CONFLICT(mission_id) DO UPDATE SET generation = generation + 1`)
    .run(missionId)
  // This build invalidates coverage for its own promotions in the same transaction.
  writeCoveragePromotionFence(db, missionId)
}

/** Creates the stable cancellation error surfaced by renderer-owned coverage reads. */
function createCoverageRequestAbortError() {
  const error = new Error('Coverage tile request was cancelled.')
  error.name = 'AbortError'
  return error
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  computeBackupRequiredFreeBytes,
  RETIRED_GPX_CHANGED_MESSAGE,
  readRetiredGpxSource,
  createElectronMissionStore,
  migrateMissionStoreForArchiveReview,
  finishGpxImportBatch,
  recordGpxImportFailure,
  recordGpxImportSourceReceipt,
  retainGpxImportSourceBytes,
  settleGpxImportSourceReceipt,
  startGpxImportBatch,
  backfillLegacyGpxRevisions,
  upsertGpxEvidence,
  upsertGpxEvidenceChunked,
}
