'use strict'

const { createHash, randomUUID } = require('node:crypto')
const { serialize } = require('node:v8')

const { MAX_CORRECTION_REASON_BYTES } = require('./correction-reason-limit.cjs')

const APPROVAL_MS = 10 * 60_000
const APPROVERS = 2
const MAX_WAITING = 8

/**
 * Collects admins' proof for one exact request from one window: two different
 * admins, or one where the request says `needed: 1`.
 * An approval covers that request with those contents and that state of the
 * search, is used once, and is kept only in memory [DON-220].
 *
 * @param {{
 *   verify: (input: { adminId: string, passphrase: string }) => Promise<{ code: string, proof?: object, retryAfterMs?: number }>,
 *   monotonic?: () => number,
 * }} options
 */
function createAdminApprovals({ verify, monotonic = () => performance.now() }) {
  const waiting = new Map()
  // Given to a request that is still on its way to the record. These can still be ended.
  const taken = new Set()

  /**
   * Starts, or returns, the approval one request needs.
   *
   * @param {number} owner the window asking
   * @param {{ digest: string, method?: string, scope: object, title: string, lines: string[], reason?: string | null, maxReasonBytes?: number, excludeAdminId?: string | null, lifetimeMs?: number, needed?: number, evidence?: object }} request
   *   `method` is the store request it is for; adding or resetting an admin has none.
   *   `reason` is already part of the request, or null when the admins must give one.
   */
  function open(owner, request) {
    sweep()
    if (typeof request.reason === 'string' && readReason(request.reason, request.maxReasonBytes) === null) {
      throw new Error('The reason is too long or has characters that cannot be saved. Nothing was changed. Type it again.')
    }
    for (const entry of waiting.values()) {
      if (entry.owner !== owner || entry.digest !== request.digest || entry.scope.stamp !== request.scope.stamp) continue
      // A finished approval never answers a new question, and newly checked evidence needs a new signature.
      if (request.evidence === undefined && entry.approvers.length < entry.needed) return describe(entry)
      waiting.delete(entry.approvalId)
    }
    const own = [...waiting.values()].filter((entry) => entry.owner === owner)
    if (own.length >= MAX_WAITING) waiting.delete(own[0].approvalId)
    const entry = {
      reason: null, excludeAdminId: null, needed: APPROVERS, ...request,
      approvalId: randomUUID(), owner, approvers: [], expiresAt: monotonic() + (request.lifetimeMs ?? APPROVAL_MS),
    }
    waiting.set(entry.approvalId, entry)
    return describe(entry)
  }

  /** Adds one admin's proof. The same person can never be both. */
  async function approve(owner, input) {
    const entry = find(owner, input?.approvalId)
    if (entry === null) return { code: 'expired' }
    // Already given, so there is nothing here for anyone to add to.
    if (entry.approvers.length >= entry.needed) return { code: 'expired' }
    if (entry.approvers.some((approver) => approver.admin_id === input.adminId)) return { code: 'same' }
    if (entry.excludeAdminId === input.adminId) return { code: 'excluded' }
    const reason = entry.reason ?? readReason(input.reason)
    if (reason === null) return { code: 'reason' }
    const { code, proof, retryAfterMs } = await verify({ adminId: input.adminId, passphrase: input.passphrase })
    if (code !== 'done') return { code, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
    // Everything may have moved on while the passphrase was being checked.
    if (find(owner, input.approvalId) !== entry) return { code: 'expired' }
    if (entry.approvers.length >= entry.needed || entry.approvers.some((approver) => approver.admin_id === proof.adminId)) return { code: 'same' }
    // The second admin approves the reason the first one gave, not another.
    if (entry.reason !== null && entry.reason !== reason) return { code: 'reason' }
    entry.reason = reason
    entry.approvers.push(Object.freeze({
      admin_id: proof.adminId, admin_name: proof.adminName, verified_at: proof.verifiedAt, enrolled_by: proof.enrolledBy,
    }))
    return { code: 'done', approval: describe(entry) }
  }

  /**
   * Takes the finished approval for exactly these contents, so that it cannot
   * be used again whatever happens next. Returns null when there is none.
   * Until the store uses it, revoking still ends it. The caller releases it
   * when its request is over.
   * Contents are read only when this kind of request has one waiting, so that
   * ordinary saves never pay for it.
   */
  function take(owner, method, args) {
    const entry = findReady(owner, method, args)
    if (entry === undefined) return null
    waiting.delete(entry.approvalId)
    taken.add(entry)
    return { ...createClaim(entry), release: () => { taken.delete(entry) } }
  }

  function findReady(owner, method, args) {
    sweep()
    const ready = [...waiting.values()].filter((entry) => entry.owner === owner && entry.method === method && entry.approvers.length === entry.needed)
    if (ready.length === 0) return undefined
    const digest = digestRequest(method, args)
    return ready.find((candidate) => candidate.digest === digest)
  }

  /** Who approved a change that is not a search edit, or null. Stays until it expires or is revoked. */
  function approvedBy(owner, digest) {
    sweep()
    const entry = [...waiting.values()].find((candidate) => candidate.owner === owner && candidate.method === undefined
      && candidate.digest === digest && candidate.approvers.length === APPROVERS)
    return entry === undefined ? null : entry.approvers.map((approver) => approver.admin_id)
  }

  function find(owner, approvalId) {
    sweep()
    const entry = waiting.get(approvalId)
    return entry?.owner === owner ? entry : null
  }

  function sweep() {
    for (const [id, entry] of waiting) if (monotonic() >= entry.expiresAt) waiting.delete(id)
  }

  return {
    open, approve, take, approvedBy,
    /** What the finished approval for exactly these contents rests on. It stays unused, and can still be ended. */
    readEvidence: (owner, method, args) => findReady(owner, method, args)?.evidence,
    /** Puts a newer check of the same facts under that approval. False when it has ended or rests on something else. */
    renewEvidence(owner, method, args, previous, evidence) {
      const entry = findReady(owner, method, args)
      if (entry === undefined || entry.evidence !== previous) return false
      entry.evidence = evidence
      return true
    },
    read(owner, approvalId) {
      const entry = find(owner, approvalId)
      return entry === null ? null : describe(entry)
    },
    cancel(owner, approvalId) {
      if (find(owner, approvalId) !== null) waiting.delete(approvalId)
      for (const entry of taken) if (entry.owner === owner && entry.approvalId === approvalId) entry.revoked = true
    },
    /** Drops the approvals one window holds for adding or resetting an admin. */
    cancelAdminChanges(owner) {
      for (const [id, entry] of waiting) if (entry.owner === owner && entry.method === undefined) waiting.delete(id)
    },
    /** Drops one window's approvals, or everyone's. */
    revoke(owner) {
      for (const [id, entry] of waiting) if (owner === undefined || entry.owner === owner) waiting.delete(id)
      for (const entry of taken) if (owner === undefined || entry.owner === owner) entry.revoked = true
    },
  }
}

/** Lets the store use an approval for the one scope it was given for, unless it was ended first. */
function createClaim(entry) {
  let used = null
  return {
    evidence: entry.evidence,
    claim(scope) {
      if (entry.revoked && used === null) return null
      if (scope.kind !== entry.scope.kind || scope.missionId !== entry.scope.missionId || scope.stamp !== entry.scope.stamp) return null
      used = { ...entry, kind: scope.kind }
      return used
    },
    claimed: (missionId) => used !== null && entry.scope.missionId === missionId ? used : undefined,
  }
}

/** What the admins are shown. */
function describe({ approvalId, title, lines, reason, approvers, needed, excludeAdminId }) {
  return { approvalId, title, lines, reason, approvedBy: approvers.map((approver) => approver.admin_name), needed, excludeAdminId }
}

/** A reason that fits every later record of it, or null. */
function readReason(value, maxBytes = MAX_CORRECTION_REASON_BYTES) {
  if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return null
  const reason = value.trim()
  return reason === '' || Buffer.byteLength(reason, 'utf8') > maxBytes ? null : reason
}

/** Identifies a request by its channel and every value in it. */
function digestRequest(channel, args) {
  return createHash('sha256').update(channel).update('\0').update(serialize(args)).digest('hex')
}

module.exports = { createAdminApprovals, digestRequest, readReason }
