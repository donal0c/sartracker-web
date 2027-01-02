'use strict'

const { FIRST_ADMINS, MAX_ADMINS, MAX_NAME_BYTES, createAdminAccess, nameKey } = require('./admin-access.cjs')
const { createAdminApprovals, digestRequest, readReason } = require('./admin-approval.cjs')
const { CLOSED_EDIT_APPROVAL_REQUIRED, runWithClosedEditClaim } = require('./closed-edit-authority.cjs')
const { CLOSED_EDITS, describeClosedEdit, showTime } = require('./closed-edit-description.cjs')
const { createLostHistoryCheck } = require('./lost-history-check.cjs')

const NOT_SET_UP =
  'This search is closed. Two admins must approve changes, and two are not set up on this computer. Open Settings, Mission defaults, Admin sign-off.'
const DAMAGED =
  'This search is closed. The admin sign-off files on this computer are missing or damaged, so it stays closed. Contact SAR Tracker support.'

const ONE_NOT_SET_UP =
  'This search is closed. One admin must sign this off, and none is set up on this computer. Open Settings, Mission defaults, Admin sign-off.'
const NOT_SIGNED_OFF =
  'Not finished. What is missing, the tracking server or the sign-off changed. Check again, then sign it off again.'
// Short, because the server could answer again at any time.
const LOST_HISTORY_MS = 5 * 60_000
// From the last answer of the server to the saved Finish. Nothing in between waits for the network.
const CONFIRMED_MS = 60_000
const MAX_GAPS = 50
// After any other answer, the change these approvals were for is over. "not_allowed"
// at the start means that no approval matched, so none was used or ended.
const STILL_GOING = Object.freeze({
  beginEnrolment: new Set(['confirm', 'not_allowed', 'weak', 'shared', 'unchecked', 'busy', 'storage']),
  beginReset: new Set(['confirm', 'not_allowed', 'weak', 'shared', 'unchecked', 'busy', 'storage']),
  confirm: new Set(['mismatch', 'busy', 'storage']),
})

/**
 * Joins personal admin proof, two-admin approval and the requests they guard.
 * First setup relies on the shared settings passphrase, because nothing better
 * exists yet; after that, only two enrolled admins can add or reset one.
 *
 * @param {{
 *   userDataPath: string,
 *   settingsAccess: { status: (sender: object) => Promise<{ state: string }>, isSharedPassphrase: (value: string) => Promise<boolean> },
 *   readMission: (missionId: string) => Promise<{ name: string }>,
 *   readSubject: (table: string, id: string) => Promise<object | null>,
 *   readMissingHistory?: (missionId: string) => Promise<object>,
 *   readConnection?: () => Promise<object | null>, fetchFn?: typeof fetch,
 *   monotonic?: () => number, now?: () => Date, log?: (entry: object) => void,
 * }} options
 */
function createAdminAuthority(options) {
  const { settingsAccess, monotonic = () => performance.now() } = options
  const watched = new WeakSet()
  let asking = null
  const access = createAdminAccess({
    userDataPath: options.userDataPath, monotonic: options.monotonic, now: options.now, log: options.log,
    isSharedPassphrase: settingsAccess.isSharedPassphrase,
    authorizeChange: async (change) => {
      if (asking === null) return null
      if (change.enrolled < FIRST_ADMINS) {
        if (change.action !== 'enrolled') return null
        const { state } = await settingsAccess.status(asking)
        return state === 'unlocked' ? { how: 'first_setup', approvedBy: [] } : null
      }
      const approvedBy = approvals.approvedBy(asking.id, digestAdminChange(change))
      return approvedBy === null ? null : { how: 'two_admins', approvedBy }
    },
    // A changed passphrase or person ends every approval that relied on the old one.
    onChanged: () => approvals.revoke(),
  })
  const approvals = createAdminApprovals({ verify: access.verify, monotonic: options.monotonic })
  const serverCheck = createLostHistoryCheck({
    readConnection: options.readConnection ?? (async () => null),
    fetchFn: options.fetchFn, monotonic: options.monotonic, now: options.now,
  })

  /** What Settings and the approval window show. Names only, never a hash. */
  async function status() {
    const { state, copyWarning, admins } = await access.list()
    return { state, copyWarning, ready: admins.length >= FIRST_ADMINS, admins: admins.map(({ adminId, adminName, enrolledBy }) => ({ adminId, adminName, enrolledBy })) }
  }

  /** Runs one action for one window and always answers with the state it left. */
  async function request(sender, input) {
    watch(sender)
    const reply = await act(sender, input)
    return { ...reply, ...await status() }
  }

  async function act(sender, input) {
    switch (input?.action) {
      case 'status': return { code: 'done' }
      case 'readApproval': {
        const approval = approvals.read(sender.id, input.approvalId)
        return approval === null ? { code: 'expired' } : { code: 'done', approval }
      }
      case 'approve': return approvals.approve(sender.id, input)
      case 'cancelApproval':
        approvals.cancel(sender.id, input.approvalId)
        return { code: 'done' }
      case 'cancel':
        access.revokeAll()
        approvals.cancelAdminChanges(sender.id)
        return { code: 'done' }
      case 'checkLostHistory': return { code: 'done', lostHistory: describeLostHistory(await checkLostHistory(input.missionId)) }
      case 'askLostHistory': return askLostHistory(sender, input)
      case 'confirmLostHistory': return confirmLostHistory(sender, input)
      case 'askToAdd': case 'askToReset': return askForAdminChange(sender, input)
      case 'beginEnrolment': case 'beginReset': case 'beginRecovery': case 'confirm': break
      default: return { code: 'invalid' }
    }
    if (asking !== null) return { code: 'busy' }
    asking = sender
    try {
      const reply = await access[input.action](input)
      if (STILL_GOING[input.action]?.has(reply.code) === false) approvals.cancelAdminChanges(sender.id)
      return reply
    } finally {
      asking = null
    }
  }

  /** Starts the two-admin approval that adding or resetting someone needs after first setup. */
  async function askForAdminChange(sender, input) {
    const { state, admins } = await access.list()
    if (state === 'damaged') return { code: 'damaged' }
    const reset = input.action === 'askToReset'
    const target = reset ? admins.find((admin) => admin.adminId === input.adminId) : undefined
    const adminName = reset ? target?.adminName : readText(input.adminName)
    if (adminName === undefined) return { code: reset ? 'unknown' : 'name' }
    // Anything that could not be saved anyway is said before two people are asked.
    if (!reset && admins.some((admin) => nameKey(admin.adminName) === nameKey(adminName))) return { code: 'exists' }
    if (!reset && admins.length >= MAX_ADMINS) return { code: 'full' }
    // Someone being reset cannot approve it, so two others must exist.
    if (admins.length - (reset ? 1 : 0) < FIRST_ADMINS) return { code: 'too_few' }
    const change = { action: reset ? 'reset' : 'enrolled', adminId: target?.adminId ?? null, adminName }
    return {
      code: 'approval',
      approval: approvals.open(sender.id, {
        digest: digestAdminChange(change), scope: { kind: 'admin', missionId: null, stamp: 'admins' },
        title: reset ? 'Replace an admin’s passphrase and recovery code' : 'Add an admin',
        lines: [`Admin: ${adminName}`], reason: reset ? 'Reset' : 'Add', excludeAdminId: change.adminId,
        // Long enough to choose a passphrase and write down the recovery code.
        lifetimeMs: 30 * 60_000,
      }),
    }
  }

  /**
   * What is missing, and whether normal recovery has been tried for long
   * enough. With `signed`, also whether that evidence has held until now.
   */
  async function checkLostHistory(missionId, signed) {
    const saved = await options.readMissingHistory(missionId)
    const report = saved.missing.length === 0
      ? { ready: false, blocked: 'Nothing is missing. Finish this search in the normal way.' }
      : saved.missing.length > MAX_GAPS ? { ready: false, blocked: 'Too many periods are missing to record. Contact SAR Tracker support.' }
        : saved.blocker !== null ? { ready: false, blocked: saved.blocker } : await serverCheck.check(saved, signed)
    return { saved, report }
  }

  /**
   * Starts one admin's sign-off for finishing without exactly what is missing
   * now. The admin states how the loss was confirmed; the app cannot prove it.
   */
  async function askLostHistory(sender, input) {
    const confirmation = readReason(input.confirmation)
    if (confirmation === null) return { code: 'confirmation' }
    const reason = readReason(input.reason)
    if (reason === null) return { code: 'reason' }
    const { state, admins } = await access.list()
    if (state === 'damaged') return { code: 'damaged' }
    if (admins.length === 0) return { code: 'no_admin' }
    const checked = await checkLostHistory(input.missionId)
    const { saved, report } = checked
    if (!report.ready) return { code: 'not_lost', lostHistory: describeLostHistory(checked) }
    const evidence = { ...report.evidence, confirmation, stamp: saved.stamp }
    return {
      code: 'approval',
      approval: approvals.open(sender.id, {
        method: 'finishMission', digest: digestRequest('finishMission', [input.missionId, { confirmation: input.confirmation, reason: input.reason }]),
        scope: { kind: 'lost_history', missionId: input.missionId, stamp: saved.stamp },
        title: 'Finish this search without its missing tracker history',
        lines: [
          `Search: ${saved.missionName}`,
          ...saved.missing.map((gap) => `Missing: ${gap.deviceName ?? 'Device'} (${gap.deviceId}), ${showTime(gap.missingFrom)} to ${showTime(gap.missingTo)}`),
          `Confirmed by: ${confirmation}`,
        ],
        reason, needed: 1, evidence, lifetimeMs: LOST_HISTORY_MS,
      }),
    }
  }

  /**
   * Asks the server once more after the sign-off. The window does this while
   * the search is still recording, because it can take minutes; Finish itself
   * then asks nobody and only checks that nothing has changed.
   */
  async function confirmLostHistory(sender, input) {
    const args = [input.missionId, { confirmation: input.confirmation, reason: input.reason }]
    const signed = approvals.readEvidence(sender.id, 'finishMission', args)
    if (signed === undefined || !serverCheck.isCurrent(signed)) return { code: 'expired' }
    let renewed = false
    try {
      const checked = await checkLostHistory(input.missionId, signed)
      if (!checked.report.ready) return { code: 'not_lost', lostHistory: describeLostHistory(checked) }
      renewed = checked.saved.stamp === signed.stamp && approvals.renewEvidence(sender.id, 'finishMission', args, signed, {
        ...checked.report.evidence, confirmation: signed.confirmation, stamp: signed.stamp, confirmedAt: monotonic(),
      })
      return { code: renewed ? 'done' : 'expired' }
    } finally {
      // Used up, even if the server recovers.
      if (!renewed) approvals.take(sender.id, 'finishMission', args)?.release()
    }
  }

  /**
   * Finishes with the sign-off given for exactly these words, if the server
   * was asked again just before. The store can use it only while nothing has
   * gone wrong with the server since.
   */
  async function finishWithLostHistory(sender, method, args, task) {
    const claim = approvals.take(sender.id, method, args)
    const holds = () => claim?.evidence?.confirmedAt !== undefined && serverCheck.isCurrent(claim.evidence)
      && monotonic() - claim.evidence.confirmedAt <= CONFIRMED_MS
    const checkedClaim = { claimed: claim?.claimed, claim: (scope) => holds() ? claim.claim(scope) : null }
    try {
      if (!holds()) throw new Error(NOT_SIGNED_OFF)
      return await runWithClosedEditClaim(checkedClaim, task)
    } catch (error) {
      throw error?.code === CLOSED_EDIT_APPROVAL_REQUIRED ? new Error(NOT_SIGNED_OFF) : error
    } finally {
      claim?.release()
    }
  }

  /**
   * Runs one request from the window, with the approval given for exactly that
   * request if there is one. When the store says the search is closed, answers
   * with an approval to collect; the window then sends the same request again.
   */
  async function run(sender, method, args, task) {
    watch(sender)
    if (method === 'finishMission' && args.length > 1 && args[1] !== undefined) return finishWithLostHistory(sender, method, args, task)
    const edit = Object.hasOwn(CLOSED_EDITS, method)
    const claim = edit ? approvals.take(sender.id, method, args) : null
    try {
      return await runWithClosedEditClaim(claim, task)
    } catch (error) {
      if (error?.code !== CLOSED_EDIT_APPROVAL_REQUIRED) throw error
      if (!edit) throw new Error('This search is closed, so this was not saved.')
      const { state, ready, admins } = await status()
      const one = CLOSED_EDITS[method].needed === 1
      if (state === 'damaged') throw new Error(DAMAGED)
      if (one ? admins.length === 0 : !ready) throw new Error(one ? ONE_NOT_SET_UP : NOT_SET_UP)
      const mission = await options.readMission(error.scope.missionId)
      const description = await describeClosedEdit(method, args, { missionName: mission.name, readSubject: options.readSubject })
      const { approvalId } = approvals.open(sender.id, { ...description, method, digest: digestRequest(method, args), scope: error.scope })
      throw new Error(`This search is closed. ${one ? 'One admin must sign this off' : 'Two admins must approve this change'}. [admin-approval:${approvalId}]`)
    } finally {
      claim?.release()
    }
  }

  /** Ends everything unfinished, for example on sleep or screen lock. A request still waiting for the store then fails. */
  function revokeAll() {
    access.revokeAll()
    approvals.revoke()
    serverCheck.end()
  }

  /** A reload, crash or closed window leaves nothing behind for the next page. */
  function watch(sender) {
    if (watched.has(sender)) return
    watched.add(sender)
    const end = () => {
      approvals.revoke(sender.id)
      access.revokeAll()
    }
    sender.on('did-start-navigation', (details) => {
      if (details?.isMainFrame !== false && details?.isSameDocument !== true) end()
    })
    sender.on('render-process-gone', end)
    sender.once('destroyed', end)
  }

  return {
    request, run, revokeAll,
    /** Hears every reply ordinary tracking gets: when it starts, and a 200 again with its whole text. */
    noteTrackingReply: serverCheck.note,
    /** A changed server or login starts the waiting time again. */
    noteSettingsSaved: serverCheck.settingsSaved,
  }
}

/** What the window shows. */
function describeLostHistory({ saved, report }) {
  return {
    ready: report.ready, blocked: report.blocked,
    gaps: saved.missing.map(({ deviceId, deviceName, missingFrom, missingTo, savedPositions }) =>
      ({ deviceId, deviceName, missingFrom, missingTo, savedPositions })),
  }
}

function readText(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_NAME_BYTES || /[\u0000-\u001f\u007f]/u.test(value)) return undefined
  return value.normalize('NFC').trim() || undefined
}

/** One approval covers one person and one action, whatever is typed afterwards. */
function digestAdminChange({ action, adminId, adminName }) {
  return digestRequest('admin-change', [action, adminId ?? null, adminName])
}

module.exports = { createAdminAuthority }
