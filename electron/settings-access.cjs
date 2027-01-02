'use strict'

const { randomUUID } = require('node:crypto')

const { createMistakes, createVerifier, matches, readPassphrase, readRecoveryCode } = require('./access-secret.cjs')
const { generateRecoveryCode } = require('./archive-crypto.cjs')
const { createSettingsAccessStore } = require('./settings-access-store.cjs')

const IDLE_MS = 10 * 60_000
const CONFIRM_MS = 30 * 60_000

const LOCKED_MESSAGE = 'Protected settings are locked. Enter the settings passphrase, then try again.'
const DAMAGED_MESSAGE =
  'The settings protection files on this computer are missing or damaged, so protected settings stay locked. Searches and tracking are not affected. Contact SAR Tracker support.'

/**
 * Local protection for settings on a trusted team computer. It is a shared
 * passphrase, not a login: it cannot say who used it, and it cannot stop
 * someone who can edit the app's files [DON-219, DON-221].
 *
 * Secrets arrive as strings over IPC, are hashed here and are never returned,
 * logged or kept, except a new recovery code while it waits to be confirmed.
 */
function createSettingsAccess(options) {
  const monotonic = options.monotonic ?? (() => performance.now())
  const now = options.now ?? (() => new Date())
  const log = options.log ?? (() => undefined)
  const store = createSettingsAccessStore({ userDataPath: options.userDataPath, now })
  const mistakes = { unlock: createMistakes(monotonic), beginRecovery: createMistakes(monotonic) }
  const watched = new WeakSet()
  const epochs = new Map()
  let grant = null
  const pending = new Map()
  let checking = false

  /** Current state for one window. Also drops access that has expired. */
  async function status(sender) {
    const found = await store.load()
    if (found.state !== 'configured') {
      grant = null
      return { state: found.state }
    }
    const copyWarning = !found.healthy
    return holdsGrant(sender)
      ? { state: 'unlocked', expiresInMs: Math.ceil(grant.expiresAt - monotonic()), copyWarning }
      : { state: 'locked', copyWarning }
  }

  /**
   * Gate for every protected change. Passes while protection has never been
   * set up, or for the window that entered the passphrase.
   *
   * @returns {Promise<'unconfigured' | 'unlocked'>}
   */
  async function assertAllowed(sender) {
    const { state } = await status(sender)
    if (state === 'damaged') throw new Error(DAMAGED_MESSAGE)
    if (state === 'locked') throw new Error(LOCKED_MESSAGE)
    if (state === 'unlocked') grant.expiresAt = monotonic() + IDLE_MS
    return state
  }

  /** Runs one action and always answers with the state it left behind. */
  async function request(sender, input) {
    const reply = await act(sender, input)
    return { ...reply, ...await status(sender) }
  }

  async function act(sender, input) {
    switch (input?.action) {
      case 'lock':
        revoke(sender)
        return { code: 'done' }
      case 'touch':
        if (holdsGrant(sender)) grant.expiresAt = monotonic() + IDLE_MS
        return { code: 'done' }
      case 'unlock': case 'beginSetup': case 'beginRecovery': case 'confirm':
        break
      default:
        return { code: 'invalid' }
    }
    if (checking) return { code: 'busy' }
    checking = true
    const epoch = watch(sender)
    try {
      const current = () => epochs.get(sender.id) === epoch && !sender.isDestroyed()
      if (input.action === 'confirm') return await confirm(sender, input, current)
      return await check(sender, input, current)
    } catch {
      // Node and file errors can quote their input; say only what happened.
      log({ level: 'error', event: 'settings_access_storage_failed', fields: { action: input.action } })
      return { code: 'storage' }
    } finally {
      checking = false
    }
  }

  /** Verifies what was typed, then unlocks or prepares a change that still needs confirming. */
  async function check(sender, input, current) {
    const found = await store.load()
    if (found.state === 'damaged') return { code: 'damaged' }
    const setup = input.action === 'beginSetup'
    if (setup !== (found.state === 'unconfigured')) return { code: setup ? 'exists' : 'missing' }

    const passphrase = readPassphrase(input.passphrase)
    if (input.action !== 'unlock' && passphrase === null) return { code: 'weak' }
    if (!setup) {
      const attempts = mistakes[input.action]
      const retryAfterMs = attempts.retryAfterMs()
      if (retryAfterMs > 0) return { code: 'wait', retryAfterMs }
      const [secret, verifier] = input.action === 'unlock'
        ? [passphrase, found.record.passphrase]
        : [readRecoveryCode(input.recoveryCode), found.record.recovery]
      if (secret === null || !await matches(secret, verifier)) {
        attempts.note()
        log({ level: 'warn', event: 'settings_access_refused', fields: { action: input.action } })
        return { code: 'wrong' }
      }
      attempts.clear()
    }
    if (!current()) return { code: 'cancelled' }
    if (input.action === 'unlock') {
      open(sender)
      log({ level: 'info', event: 'settings_access_unlocked', fields: {} })
      return { code: 'done' }
    }

    const recoveryCode = generateRecoveryCode()
    const previous = found.record
    const record = {
      enrollmentId: previous?.enrollmentId ?? randomUUID(),
      generation: (previous?.generation ?? 0) + 1,
      passphrase: await createVerifier(passphrase),
      recovery: await createVerifier(recoveryCode),
      history: [...(previous?.history ?? []), { action: setup ? 'setup' : 'recovered', recordedAt: now().toISOString() }],
    }
    if (!current()) return { code: 'cancelled' }
    const change = {
      ticket: randomUUID(), recoveryCode, record,
      expectedGeneration: previous?.generation ?? 0, expiresAt: monotonic() + CONFIRM_MS,
    }
    pending.set(sender.id, change)
    return { code: 'confirm', ticket: change.ticket, recoveryCode }
  }

  /** Commits setup or recovery once the operator proves the new code was written down. */
  async function confirm(sender, input, current) {
    const change = pending.get(sender.id)
    if (change === undefined || change.ticket !== input.ticket
      || monotonic() >= change.expiresAt) return { code: 'expired' }
    if (readRecoveryCode(input.recoveryCode) !== change.recoveryCode) return { code: 'mismatch' }
    // Time of saving, not of preparing: the code may have taken a while to copy.
    change.record.history.at(-1).recordedAt = now().toISOString()
    const { committed } = await store.replace(change.expectedGeneration, change.record)
    if (pending.get(sender.id) === change) pending.delete(sender.id)
    if (!committed) return { code: 'expired' }
    // Anyone still unlocked with the replaced passphrase has to start again.
    grant = null
    log({ level: 'warn', event: `settings_access_${change.record.history.at(-1).action}`, fields: {} })
    if (current()) open(sender)
    return { code: 'done' }
  }

  function open(sender) {
    grant = { senderId: sender.id, expiresAt: monotonic() + IDLE_MS }
  }

  function holdsGrant(sender) {
    if (grant !== null && monotonic() >= grant.expiresAt) grant = null
    return grant?.senderId === sender.id
  }

  /** Ends one window's access, its unconfirmed change, and any check still running for it. */
  function revoke(sender) {
    epochs.set(sender.id, (epochs.get(sender.id) ?? 0) + 1)
    if (grant?.senderId === sender.id) grant = null
    pending.delete(sender.id)
  }

  /** Ends all access, for example when the computer sleeps or its screen locks. */
  function revokeAll() {
    for (const id of epochs.keys()) epochs.set(id, epochs.get(id) + 1)
    grant = null
    pending.clear()
  }

  /** Ties access to the page that asked: a reload, crash or close starts again locked. */
  function watch(sender) {
    if (!watched.has(sender)) {
      watched.add(sender)
      if (!epochs.has(sender.id)) epochs.set(sender.id, 0)
      sender.on('did-start-navigation', (details) => {
        if (details?.isMainFrame !== false && details?.isSameDocument !== true) revoke(sender)
      })
      sender.on('render-process-gone', () => revoke(sender))
      sender.once('destroyed', () => {
        revoke(sender)
        epochs.delete(sender.id)
      })
    }
    return epochs.get(sender.id)
  }

  /**
   * Whether a passphrase is the shared settings one, so that it can be refused
   * as someone's personal proof. Counts no mistakes: only ask for a person
   * already allowed to choose a passphrase.
   */
  async function isSharedPassphrase(value) {
    const found = await store.load()
    if (found.state === 'damaged') throw new Error(DAMAGED_MESSAGE)
    const passphrase = readPassphrase(value)
    return found.state === 'configured' && passphrase !== null && matches(passphrase, found.record.passphrase)
  }

  return { status, request, assertAllowed, revokeAll, isSharedPassphrase }
}

module.exports = { createSettingsAccess }
