const TELEMETRY_EVENT_TYPES = Object.freeze([
  'device_updated',
  'position_recorded',
  'mission_backup_synced',
])
const MAX_AUDIT_QUERY_LIMIT = 5_001
const {
  assertMissionLiveReviewAvailable,
} = require('./mission-live-review-access.cjs')
const { readSavedLostHistory } = require('./lost-history.cjs')
// Long lists of fix IDs belong to a summary event that is listed.
const { REMOVED_PART } = require('./breadcrumb-removals.cjs')
const { summarizeOversizedCorrectionUnlock } = require('./archive-correction-unlock-event.cjs')
const { MAX_CORRECTION_REASON_BYTES } = require('./correction-reason-limit.cjs')
const {
  deriveArchiveLifecycleEventId,
  readCurrentMissionFinalizationBoundary,
} = require('./mission-finalization-boundary.cjs')

/**
 * Reads the bounded Mission Review audit page and exact breadcrumb count from
 * one SQLite snapshot. Callers must run this query outside Electron main.
 */
function readMissionReviewSummary(database, input) {
  const normalized = normalizeMissionReviewReadInput(input)
  const readSnapshot = database.transaction(() => {
    assertMissionLiveReviewAvailable(database, normalized.missionId)
    return {
      auditEvents: listMissionReviewAuditEvents(database, normalized)
        .map((event) => summarizeOversizedCorrectionUnlock(event, normalized.missionId)),
      breadcrumbCount: countMissionPositions(database, normalized.missionId),
      correctionAuthorized: readMissionCorrectionAuthorization(
        database,
        normalized.missionId,
      ),
      ...readFinishKnownAt(database, normalized.missionId),
      ...readLostHistoryWarning(database, normalized.missionId),
    }
  })
  const result = readSnapshot()
  assertArchiveReviewResultBudget(result)
  return result
}

/**
 * Reads when a recorded finish was first both effective and saved. The save can
 * follow the finish time by a moment, and Replay does not show the mission as
 * finished until then. A migrated finish has no original save time to offer.
 */
function readFinishKnownAt(database, missionId) {
  const mission = database.prepare('SELECT * FROM missions WHERE id = ?').get(missionId)
  if (typeof mission?.finish_time !== 'string') return {}
  const finish = database.prepare(`SELECT * FROM mission_events
    WHERE mission_id = ? AND timestamp = ? AND event_type = 'mission_finished'
    ORDER BY rowid DESC LIMIT 1`).get(missionId, mission.finish_time)
  if (finish?.recording_completeness !== 'complete' || typeof finish.recorded_at !== 'string') return {}
  return { finishKnownAt: finish.recorded_at > finish.timestamp ? finish.recorded_at : finish.timestamp }
}

/** Reads the permanent lost-history warning by its own id, however long the audit log is. */
function readLostHistoryWarning(database, missionId) {
  const lostHistory = readSavedLostHistory(database, missionId)
  return lostHistory === null ? {} : { lostHistory }
}

/** Reads the durable correction epoch independently of the bounded audit page. */
function readMissionCorrectionAuthorization(database, missionId) {
  const mission = database.prepare('SELECT status FROM missions WHERE id = ?').get(missionId)
  if (mission?.status !== 'finished') return false
  const finalized = readCurrentMissionFinalizationBoundary(database, { missionId })
  if (finalized === null) return false
  let unlockEventId
  try {
    unlockEventId = deriveArchiveLifecycleEventId(finalized.archiveId, 'mission-unlocked')
  } catch {
    return false
  }
  const unlocked = database.prepare(`SELECT rowid AS event_rowid, mission_id,
      event_type, details_json
    FROM mission_events WHERE id = ?`).get(unlockEventId)
  const unlockEventRowid = Number(unlocked?.event_rowid)
  if (unlocked?.mission_id !== missionId || unlocked.event_type !== 'mission_unlocked'
    || !Number.isSafeInteger(unlockEventRowid)
    || unlockEventRowid <= finalized.eventRowid) return false
  let details
  try {
    details = JSON.parse(unlocked.details_json ?? 'null')
  } catch {
    return false
  }
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return false
  const authority = typeof details.admin_name === 'string' ? details.admin_name.trim() : ''
  const reason = typeof details.reason === 'string' ? details.reason.trim() : ''
  return authority !== ''
    && Buffer.byteLength(authority, 'utf8') <= 200
    && reason !== ''
    && Buffer.byteLength(reason, 'utf8') <= MAX_CORRECTION_REASON_BYTES
}

/** Returns the bounded newest-first audit page with the established telemetry policy. */
function listMissionReviewAuditEvents(database, input) {
  if (input.includeTelemetry) {
    return database.prepare(
      `SELECT * FROM mission_events
       WHERE mission_id = ? AND event_type <> '${REMOVED_PART}'
       ORDER BY timestamp DESC, rowid DESC
       LIMIT ?`,
    ).all(input.missionId, input.auditLimit)
  }

  const placeholders = TELEMETRY_EVENT_TYPES.map(() => '?').join(', ')
  return database.prepare(
    `SELECT * FROM mission_events
     WHERE mission_id = ? AND event_type NOT IN (${placeholders}, '${REMOVED_PART}')
     ORDER BY timestamp DESC, rowid DESC
     LIMIT ?`,
  ).all(
    input.missionId,
    ...TELEMETRY_EVENT_TYPES,
    input.auditLimit,
  )
}

/** Counts accepted position rows without transferring them across the worker boundary. */
function countMissionPositions(database, missionId) {
  const row = database.prepare(
    'SELECT COUNT(*) AS count FROM positions WHERE mission_id = ?',
  ).get(missionId)
  const count = Number(row?.count)
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Mission Review breadcrumb count is invalid.')
  }
  return count
}

/** Validates the bounded query contract before any SQLite work begins. */
function normalizeMissionReviewReadInput(input) {
  if (
    typeof input?.missionId !== 'string' ||
    input.missionId.length < 1 ||
    input.missionId.length > 200
  ) {
    throw new Error('Mission Review mission ID is invalid.')
  }
  if (typeof input.includeTelemetry !== 'boolean') {
    throw new Error('Mission Review telemetry selection is invalid.')
  }
  if (
    !Number.isInteger(input.auditLimit) ||
    input.auditLimit < 1 ||
    input.auditLimit > MAX_AUDIT_QUERY_LIMIT
  ) {
    throw new Error(
      `Mission Review audit limit must be between 1 and ${MAX_AUDIT_QUERY_LIMIT}.`,
    )
  }
  return input
}

module.exports = {
  MAX_AUDIT_QUERY_LIMIT,
  TELEMETRY_EVENT_TYPES,
  listMissionReviewAuditEvents,
  normalizeMissionReviewReadInput,
  readMissionCorrectionAuthorization,
  readMissionReviewSummary,
}
const {
  assertArchiveReviewResultBudget,
} = require('./archive-review-result-budget.cjs')
