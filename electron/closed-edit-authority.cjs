'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')

const CLOSED_EDIT_APPROVAL_REQUIRED = 'CLOSED_EDIT_APPROVAL_REQUIRED'
/** How an approved change is described in the mission record. */
const TWO_ADMIN_RULE = 'two_admins'
// Written by the app on its own, so they do not mean the search was changed.
const MACHINE_EVENTS = ['device_updated', 'position_recorded', 'mission_backup_synced']

// Carries the approval from the window's request to the store's own guard,
// through every await, without any store method having to pass it on. A caller
// that brings none, such as a background job, is refused.
const claims = new AsyncLocalStorage()

/** Runs one request with the approval two admins gave for exactly that request, or with none. */
function runWithClosedEditClaim(claim, task) {
  return claims.run(claim ? { claim, startedAt: new Date().toISOString() } : undefined, task)
}

/**
 * Allows a change to a finished search only with an approval for this request
 * and this state of the search. The approval itself is recorded with the first
 * event the change writes, so a change that alters nothing leaves no record of
 * one. Later checks in the same request then pass because it is there [DON-220].
 * `shown` identifies saved details the admins were shown that can change with
 * no event of their own. The approval then covers only those.
 */
function assertClosedEditApproved(db, missionId, shown) {
  const claim = claims.getStore()?.claim
  const held = claim?.claimed(missionId)
  if (held !== undefined && isRecorded(db, held)) return
  requireApproval({ kind: 'edit', missionId, stamp: `${readClosedEditStamp(db, missionId)}${shown === undefined ? '' : `:${shown}`}` },
    `Cannot write data to finished mission ${missionId} until two admins approve this change.`)
}

/** Returns the approval for reopening one locked search, bound to that one lock. */
function requireUnlockApproval(missionId, finalizedEpoch) {
  return requireApproval({ kind: 'unlock', missionId, stamp: `locked:${finalizedEpoch}` },
    'Two admins must approve reopening this search.')
}

/** Returns one admin's own signature for finishing without exactly these missing periods. */
function requireLostHistoryApproval(missionId, stamp) {
  return requireApproval({ kind: 'lost_history', missionId, stamp },
    'Not finished. An admin has not signed off exactly what is missing now.', 1)
}

/** Returns one admin's own signature for accepting exactly this known evidence loss. */
function requireEvidenceLossApproval(missionId, lossToken) {
  return requireApproval({ kind: 'evidence_loss', missionId, stamp: lossToken }, 'An admin must sign this off with their own passphrase.', 1)
}

function requireApproval(scope, message, needed = 2) {
  const approval = claims.getStore()?.claim.claim(scope)
  if (approval && approval.approvers.length >= needed) return approval
  const error = new Error(message)
  error.code = CLOSED_EDIT_APPROVAL_REQUIRED
  error.scope = scope
  throw error
}

/**
 * Puts the approval in the mission record in the same transaction as the
 * change, before the change's own event. Called for every audit event, and does
 * nothing unless this request is using an approval for this search.
 */
function recordClosedEditApproval(db, missionId) {
  const request = claims.getStore()
  const approval = request?.claim.claimed(missionId)
  if (approval === undefined || approval.kind !== 'edit') return
  db.prepare(`INSERT OR IGNORE INTO mission_events (
    id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
  ) VALUES (?, ?, 'closed_edit_approved', ?, ?, ?, 'complete')`).run(
    // When the request began, so that no reader can list the approval after the change it allowed.
    approval.approvalId, missionId, request.startedAt,
    JSON.stringify({ change: approval.title, lines: approval.lines, ...approvalEvidence(approval) }), new Date().toISOString())
}

/** What is kept about an approval: who, when each proved it, and why. Never a secret. */
function approvalEvidence({ approvalId, approvers, reason }, rule = TWO_ADMIN_RULE) {
  return {
    admin_name: approvers[0].admin_name, reason,
    approval_rule: rule, approval_id: approvalId, approvals: approvers.map((approver) => ({ ...approver })),
  }
}

/** Requires two different people in an approval that crosses a process boundary. */
function isApprovalEvidence(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'approvalId,approvers'
    && /^[0-9a-f-]{36}$/u.test(value.approvalId ?? '')
    && Array.isArray(value.approvers) && value.approvers.length === 2
    && value.approvers.every((approver) => approver !== null && typeof approver === 'object'
      && Object.keys(approver).sort().join(',') === 'admin_id,admin_name,enrolled_by,verified_at'
      && Object.values(approver).every((text) => typeof text === 'string' && text !== '' && Buffer.byteLength(text, 'utf8') <= 200))
    && value.approvers[0].admin_id !== value.approvers[1].admin_id
}

/** Changes whenever anything is recorded about the search, so an approval cannot outlive what it was for. */
function readClosedEditStamp(db, missionId) {
  const mission = db.prepare('SELECT status FROM missions WHERE id = ?').get(missionId)
  const latest = db.prepare(`SELECT MAX(rowid) AS latest FROM mission_events
    WHERE mission_id = ? AND event_type NOT IN (${MACHINE_EVENTS.map(() => '?').join(', ')})`).get(missionId, ...MACHINE_EVENTS)
  return `${mission?.status}:${latest?.latest ?? 0}`
}

function isRecorded(db, approval) {
  return db.prepare('SELECT 1 FROM mission_events WHERE id = ?').get(approval.approvalId) !== undefined
}

module.exports = {
  CLOSED_EDIT_APPROVAL_REQUIRED, approvalEvidence, assertClosedEditApproved, isApprovalEvidence,
  recordClosedEditApproval, requireEvidenceLossApproval, requireLostHistoryApproval, requireUnlockApproval, runWithClosedEditClaim,
}
