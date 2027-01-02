'use strict'

const { randomUUID } = require('node:crypto')

const { createMistakes, createVerifier, isVerifier, matches, readPassphrase, readRecoveryCode } = require('./access-secret.cjs')
const { generateRecoveryCode } = require('./archive-crypto.cjs')
const { createAccessStore } = require('./settings-access-store.cjs')

const CONFIRM_MS = 30 * 60_000
/** Once this many are enrolled, first setup is over for good. */
const FIRST_ADMINS = 2
// A new passphrase is compared with everyone else's, one 32 MB hash each, so
// this also limits how long one enrolment or recovery can take.
const MAX_ADMINS = 20
// The same limit as an admin name in the mission record, so that a person who
// can enrol can always be recorded.
const MAX_NAME_BYTES = 160

/**
 * Personal proof for each admin on this computer, working offline. Each has
 * their own passphrase and one-use recovery code; only salted hashes are kept.
 * It proves who typed a passphrase, not who a person is, and it cannot stop
 * someone who can edit the app's files [DON-220].
 *
 * `authorizeChange` decides who may add or reset an admin and answers with how
 * it was allowed. This module holds the part no caller may relax: after the
 * first two, both actions need two other enrolled admins. Someone with neither
 * their passphrase nor their code, and nobody to reset them, stays locked out.
 *
 * @param {{
 *   userDataPath: string,
 *   isSharedPassphrase: (passphrase: string) => Promise<boolean>,
 *   authorizeChange: (change: { action: 'enrolled' | 'reset', adminId: string | null, adminName: string, enrolled: number })
 *     => Promise<{ how: string, approvedBy: string[] } | null>,
 *   onChanged?: () => void,
 *   monotonic?: () => number, now?: () => Date, log?: (entry: object) => void,
 * }} options
 */
function createAdminAccess(options) {
  const { isSharedPassphrase, authorizeChange } = options
  if (typeof isSharedPassphrase !== 'function' || typeof authorizeChange !== 'function') {
    throw new Error('Admin access needs the shared-passphrase check and the enrolment rule.')
  }
  const monotonic = options.monotonic ?? (() => performance.now())
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => undefined)
  const store = createAccessStore({
    userDataPath: options.userDataPath, baseName: 'admin-access', isRecord: isAdminRecord, now,
  })
  const mistakes = new Map()
  // One at a time: it holds a new passphrase and recovery code in memory.
  let pending = null
  let epoch = 0
  let checking = false

  /** Who is enrolled. Damaged files are reported as damage, never as nobody enrolled. */
  async function list() {
    const found = await store.load()
    return found.state === 'configured'
      ? { state: 'configured', copyWarning: !found.healthy, admins: found.record.admins.map(describeAdmin) }
      : { state: found.state, copyWarning: false, admins: [] }
  }

  /** Checks one admin's own passphrase. The proof is for the caller in the main process only. */
  function verify(input) {
    return exclusive('verify', async (current) => {
      const { code, retryAfterMs, admin } = await checkSecret(input, 'passphrase', current)
      if (code !== 'ok') return { code, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
      // The shared passphrase can be changed to match a personal one later, so ask every time.
      const refusal = await refuseShared(input.passphrase)
      if (!current()) return { code: 'cancelled' }
      if (refusal !== null) return { code: refusal }
      return { code: 'done', proof: Object.freeze({ ...describeAdmin(admin), verifiedAt: now().toISOString() }) }
    })
  }

  /** Prepares a new admin. Nothing is saved until the recovery code is typed back. */
  function beginEnrolment(input) {
    return exclusive('enrol', async (current) => {
      const adminName = readName(input?.adminName)
      if (adminName === null) return { code: 'name' }
      const found = await store.load()
      if (found.state === 'damaged') return { code: 'damaged' }
      const admins = found.record?.admins ?? []
      if (admins.some((admin) => nameKey(admin.adminName) === nameKey(adminName))) return { code: 'exists' }
      if (admins.length >= MAX_ADMINS) return { code: 'full' }
      if (readPassphrase(input.passphrase) === null) return { code: 'weak' }
      const request = { action: 'enrolled', adminId: null, adminName, enrolled: admins.length }
      // Asked first, so a refused person learns nothing about anyone's passphrase.
      if (await readPermission(request, admins) === null) return { code: 'not_allowed' }
      return prepare({
        found, current, passphrase: input.passphrase, action: 'enrolled', request,
        admin: { adminId: randomUUID(), adminName },
      })
    })
  }

  /** Prepares new secrets for an admin who has lost both of theirs, typed by that admin. */
  function beginReset(input) {
    return exclusive('reset', async (current) => {
      if (readPassphrase(input?.passphrase) === null) return { code: 'weak' }
      const found = await store.load()
      if (found.state === 'damaged') return { code: 'damaged' }
      const admins = found.record?.admins ?? []
      const admin = admins.find((entry) => entry.adminId === input.adminId)
      if (admin === undefined) return { code: 'unknown' }
      const request = { action: 'reset', adminId: admin.adminId, adminName: admin.adminName, enrolled: admins.length }
      if (await readPermission(request, admins) === null) return { code: 'not_allowed' }
      return prepare({ found, current, passphrase: input.passphrase, action: 'reset', request, admin })
    })
  }

  /** Prepares an admin's new passphrase from their own recovery code. */
  function beginRecovery(input) {
    return exclusive('recover', async (current) => {
      if (readPassphrase(input?.passphrase) === null) return { code: 'weak' }
      const { code, retryAfterMs, admin, found } = await checkSecret(input, 'recovery', current)
      if (code !== 'ok') return { code, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
      return prepare({ found, current, passphrase: input.passphrase, action: 'recovered', admin })
    })
  }

  /** Saves a prepared change once the new code is proved to be written down. */
  function confirm(input) {
    return exclusive('confirm', async (current) => {
      const change = pending
      if (change === null || change.ticket !== input?.ticket) return { code: 'expired' }
      /** Why this change may no longer be saved, or null. */
      const stopped = () => {
        if (monotonic() >= change.expiresAt) return 'expired'
        return current() && pending === change ? null : 'cancelled'
      }
      if (stopped() !== null) {
        drop(change)
        return { code: 'expired' }
      }
      if (readRecoveryCode(input.recoveryCode) !== change.recoveryCode) return { code: 'mismatch' }
      const { previous, request } = change
      const permission = request === null
        ? { how: change.action, approvedBy: [] }
        : await readPermission(request, previous?.admins ?? [])
      const late = stopped()
      if (late !== null || permission === null) {
        drop(change)
        return { code: late ?? 'not_allowed' }
      }
      const recordedAt = now().toISOString()
      const admin = {
        ...change.admin,
        enrolledAt: change.admin.enrolledAt ?? recordedAt,
        enrolledBy: change.admin.enrolledBy ?? permission.how,
      }
      const { committed, healthy, damaged, refusal } = await store.replace(previous?.generation ?? 0, {
        enrollmentId: previous?.enrollmentId ?? randomUUID(),
        generation: (previous?.generation ?? 0) + 1,
        admins: [...(previous?.admins ?? []).filter((entry) => entry.adminId !== admin.adminId), admin],
        history: [...(previous?.history ?? []), { action: change.action, adminId: admin.adminId, recordedAt, ...permission }],
      }, { refuse: () => refuseShared(change.passphrase), stillWanted: stopped })
      // Saved or not, it was prepared from a record this can no longer replace.
      drop(change)
      if (!committed) return { code: damaged === true ? 'damaged' : refusal ?? 'expired' }
      for (const kind of ['passphrase', 'recovery']) mistakes.delete(`${kind}:${admin.adminId}`)
      log({ level: 'warn', event: `admin_access_${change.action}`, fields: {} })
      if (!healthy) log({ level: 'error', event: 'admin_access_copy_failed', fields: {} })
      options.onChanged?.()
      return { code: 'done', admin: describeAdmin(admin), copyWarning: !healthy }
    })
  }

  /** Drops the change that is waiting for its recovery code. */
  function cancel(ticket) {
    if (pending?.ticket === ticket) drop(pending)
  }

  /** Drops any unconfirmed change and any check still running, for example on sleep or screen lock. */
  function revokeAll() {
    epoch += 1
    drop(pending)
  }

  function drop(change) {
    if (change === null || pending !== change) return
    clearTimeout(change.timer)
    pending = null
  }

  /** Runs one check at a time: each uses 32 MB, and a change must not overtake a check. */
  async function exclusive(action, task) {
    if (checking) return { code: 'busy' }
    checking = true
    const started = epoch
    try {
      return await task(() => epoch === started)
    } catch {
      // Node and file errors can quote their input; say only what happened.
      log({ level: 'error', event: 'admin_access_storage_failed', fields: { action } })
      return { code: 'storage' }
    } finally {
      checking = false
    }
  }

  /** How a change is allowed, or null. First setup cannot be used again once it is over. */
  async function readPermission(request, admins) {
    const permission = await authorizeChange(request)
    if (!isPermission(permission)) return null
    const approvers = new Set(permission.approvedBy)
    const proven = approvers.size >= 2 && !approvers.has(request.adminId)
      && [...approvers].every((id) => admins.some((admin) => admin.adminId === id))
    const firstSetup = request.action === 'enrolled' && admins.length < FIRST_ADMINS
    return proven || (firstSetup && approvers.size === 0)
      ? { how: permission.how, approvedBy: [...approvers] } : null
  }

  /** Checks one admin's passphrase or recovery code, slowing repeated mistakes for that admin alone. */
  async function checkSecret(input, kind, current) {
    const found = await store.load()
    if (found.state === 'damaged') return { code: 'damaged' }
    const admin = found.record?.admins.find((entry) => entry.adminId === input?.adminId)
    if (admin === undefined) return { code: 'unknown' }
    const key = `${kind}:${admin.adminId}`
    if (!mistakes.has(key)) mistakes.set(key, createMistakes(monotonic))
    const attempts = mistakes.get(key)
    const retryAfterMs = attempts.retryAfterMs()
    if (retryAfterMs > 0) return { code: 'wait', retryAfterMs }
    const secret = kind === 'passphrase' ? readPassphrase(input.passphrase) : readRecoveryCode(input.recoveryCode)
    if (!current()) return { code: 'cancelled' }
    if (secret === null || !await matches(secret, admin[kind])) {
      attempts.note()
      log({ level: 'warn', event: 'admin_access_refused', fields: { action: kind } })
      return { code: 'wrong' }
    }
    attempts.clear()
    return current() ? { code: 'ok', admin, found } : { code: 'cancelled' }
  }

  /** A passphrase several people know is not personal proof. If that cannot be checked, refuse. */
  async function refuseShared(passphrase) {
    try {
      return await isSharedPassphrase(passphrase) === false ? null : 'shared'
    } catch {
      return 'unchecked'
    }
  }

  /** Every step is one hash, so a cancelled change stops within one. */
  async function prepare({ found, current, passphrase, action, admin, request = null }) {
    const cancelled = { code: 'cancelled' }
    if (!current()) return cancelled
    const refusal = await refuseShared(passphrase)
    if (!current()) return cancelled
    if (refusal !== null) return { code: refusal }
    const text = readPassphrase(passphrase)
    for (const other of found.record?.admins ?? []) {
      if (other.adminId === admin.adminId) continue
      const same = await matches(text, other.passphrase)
      if (!current()) return cancelled
      if (same) return { code: 'shared' }
    }
    const recoveryCode = generateRecoveryCode()
    const verifier = await createVerifier(text)
    if (!current()) return cancelled
    const recovery = await createVerifier(recoveryCode)
    if (!current()) return cancelled
    drop(pending)
    const change = {
      ticket: randomUUID(), action, request, recoveryCode, passphrase: text, previous: found.record,
      admin: { ...admin, passphrase: verifier, recovery }, expiresAt: monotonic() + CONFIRM_MS,
    }
    change.timer = setTimeout(() => drop(change), CONFIRM_MS)
    change.timer.unref?.()
    pending = change
    return { code: 'confirm', ticket: change.ticket, recoveryCode }
  }

  return { list, verify, beginEnrolment, beginReset, beginRecovery, confirm, cancel, revokeAll }
}

/** What may be shown or recorded about an admin: never a hash. */
function describeAdmin({ adminId, adminName, enrolledAt, enrolledBy }) {
  return { adminId, adminName, enrolledAt, enrolledBy }
}

/** A name that fits the mission record, trimmed; null if it cannot be one. */
function readName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return null
  const name = value.normalize('NFC').trim()
  return name === '' || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES ? null : name
}

/** Treats the same name in different case, spacing or accent encoding as one. */
function nameKey(name) {
  return name.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
}

/** A word for how a change was allowed, as kept with the admin. */
function isProvenance(value) {
  return typeof value === 'string' && /^[a-z][a-z_]{0,63}$/u.test(value)
}

function isPermission(value) {
  return isProvenance(value?.how) && Array.isArray(value.approvedBy)
    && value.approvedBy.every((id) => typeof id === 'string' && id !== '')
}

/** Accepts only the exact stored shape, with every id and name once; anything else is damage. */
function isAdminRecord(record) {
  const isTime = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value))
  return typeof record?.enrollmentId === 'string' && record.enrollmentId !== ''
    && Number.isSafeInteger(record.generation) && record.generation >= 1
    && Array.isArray(record.history) && Array.isArray(record.admins)
    && record.admins.length >= 1 && record.admins.length <= MAX_ADMINS
    && record.admins.every((admin) => typeof admin?.adminId === 'string' && admin.adminId !== ''
      && readName(admin.adminName) === admin.adminName && isTime(admin.enrolledAt) && isProvenance(admin.enrolledBy)
      && isVerifier(admin.passphrase) && isVerifier(admin.recovery))
    && new Set(record.admins.map((admin) => admin.adminId)).size === record.admins.length
    && new Set(record.admins.map((admin) => nameKey(admin.adminName))).size === record.admins.length
}

module.exports = { FIRST_ADMINS, MAX_ADMINS, MAX_NAME_BYTES, createAdminAccess, nameKey }
