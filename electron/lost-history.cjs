'use strict'

const { createHash } = require('node:crypto')

const { LOST_HISTORY_EVENT, lostHistoryEventId, readLostHistory } = require('../shared/lost-history.mjs')

// A saved event may be at most 64 KB when a search is restored from its archive.
const MAX_RECORD_BYTES = 60 * 1024
const MAX_NAME_CHARACTERS = 80

/**
 * Lists every period of tracker history the search is still waiting for, as
 * the unfinished downloads say it. Positions already saved inside a period are
 * counted, because the period is then only partly empty.
 */
function readMissingHistory(db, missionId) {
  return db.prepare(`SELECT checkpoint.traccar_device_id AS deviceId, device.name AS deviceName,
      checkpoint.window_from AS windowFrom, checkpoint.reconciled_until AS missingFrom, checkpoint.window_to AS missingTo,
      (SELECT COUNT(*) FROM positions AS position WHERE position.mission_id = checkpoint.mission_id
        AND position.device_id = checkpoint.traccar_device_id
        AND position.timestamp BETWEEN checkpoint.reconciled_until AND checkpoint.window_to) AS savedPositions
    FROM participant_backfill_checkpoints AS checkpoint
    LEFT JOIN devices AS device
      ON device.mission_id = checkpoint.mission_id AND device.device_id = checkpoint.traccar_device_id
    WHERE checkpoint.mission_id = ? AND checkpoint.completed = 0
    ORDER BY checkpoint.traccar_device_id, checkpoint.window_from`).all(missionId)
}

/**
 * Identifies exactly these missing periods, so that a sign-off cannot cover any
 * others. Once the search has a record of a tracker, its history can be saved,
 * so that is another question too.
 */
function stampMissingHistory(missing) {
  return createHash('sha256').update(JSON.stringify(missing.map(({ deviceId, deviceName, windowFrom, missingFrom, missingTo }) =>
    [deviceId, deviceName !== null, windowFrom, missingFrom, missingTo]))).digest('hex')
}

/**
 * Builds what is kept for good: who signed it off, their own words, what is
 * missing and what the server said. It records a statement, never proof.
 */
function buildLostHistoryRecord({ approval, missing }) {
  // Two periods of one tracker can start missing at the same time.
  const keyOf = (gap) => `${gap.deviceId}|${gap.windowFrom}|${gap.missingFrom}`
  const answers = new Map(approval.evidence.gaps.map((gap) => [keyOf(gap), gap]))
  return {
    admin_name: approval.approvers[0].admin_name,
    reason: approval.reason,
    confirmation: approval.evidence.confirmation,
    approval_rule: 'one_admin',
    approval_id: approval.approvalId,
    approvals: approval.approvers.map((approver) => ({ ...approver })),
    proved_by_app: false,
    server_checked_at: approval.evidence.checkedAt,
    server_answered_for_device_ids: approval.evidence.comparedWith,
    gaps: missing.map((gap) => {
      const answer = answers.get(keyOf(gap))
      return {
        traccar_device_id: gap.deviceId,
        device_name: gap.deviceName === null ? null : [...gap.deviceName].slice(0, MAX_NAME_CHARACTERS).join(''),
        window_from: gap.windowFrom, missing_from: gap.missingFrom, missing_to: gap.missingTo,
        saved_positions: gap.savedPositions,
        server_answer: answer.answer, listed_on_server: answer.listed,
        refusals: answer.tries, first_refused_at: answer.firstAt,
      }
    }),
  }
}

/** True when the record would still fit after the search is archived and restored. */
function lostHistoryRecordFits(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf8') <= MAX_RECORD_BYTES
}

/** The search's permanent warning, or null. One lookup by id. */
function readSavedLostHistory(db, missionId) {
  return readLostHistory(db.prepare('SELECT timestamp, details_json FROM mission_events WHERE id = ? AND mission_id = ?')
    .get(lostHistoryEventId(missionId), missionId))
}

module.exports = {
  LOST_HISTORY_EVENT, buildLostHistoryRecord, lostHistoryEventId, lostHistoryRecordFits,
  readMissingHistory, readSavedLostHistory, stampMissingHistory,
}
