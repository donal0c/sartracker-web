'use strict'

const { trackingServerKey } = require('../shared/tracking-server.mjs')

const MAX_PASSWORD_BYTES = 1_024

/**
 * Holds one replacement tracking password in memory while a search runs, for
 * when the server refuses the saved one and nobody has the settings passphrase.
 * It is only ever paired with the saved server and account, and any change to
 * those or to the saved login ends it. It is never written, returned or logged
 * [DON-221].
 *
 * Tokens are not accepted: a token names its own account, so the app could not
 * tell that it belongs to the saved one.
 *
 * @param {object} options
 * @param {() => Promise<{ settings: object, secret: { value: string | null, unsafeReason?: string } }>} options.readSaved
 *   the saved settings with the saved login read from the same revision
 * @param {(dataSource: object, secret: string, beforeSend: () => Promise<void>) => Promise<'ok' | 'refused' | 'unreachable'>} options.tryLogin
 *   must await `beforeSend` immediately before every request, redirects included
 * @param {() => Promise<boolean>} options.isSearchRunning
 */
function createTemporaryTrackingLogin({ readSaved, tryLogin, isSearchRunning }) {
  let held = null
  let changes = 0
  let checking = false

  /** Ends the temporary password, and any check still running for one. */
  function drop() {
    held = null
    changes += 1
  }

  /**
   * The password to connect with for these saved settings, if one is active for
   * exactly them. One the server has since refused is not offered again, so
   * Reconnect goes back to the saved login.
   */
  function passwordFor(settings) {
    if (held !== null && (held.refused || held.identity !== identityOf(settings))) drop()
    return held?.password ?? null
  }

  /**
   * `active` while tracking uses one (a refused one stays in use until tracking
   * reconnects), `unavailable` when the saved login is not one it could replace,
   * otherwise `none`.
   */
  async function status() {
    const { settings, secret } = await readSaved()
    if (held !== null && held.identity !== identityOf(settings)) drop()
    if (held !== null) return 'active'
    return replaceableIdentity(settings, secret) === null ? 'unavailable' : 'none'
  }

  /** Learns from tracking's own requests whether the server still takes the password. */
  function noteReply(request, status) {
    if (held === null || !carriesLogin(request, held)) return
    if (status === 401 || status === 403) held.refused = true
    else if (status < 400) held.refused = false
  }

  async function use(input) {
    const password = typeof input === 'string' ? input.trim() : ''
    if (password === '' || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return { code: 'invalid' }
    if (checking) return { code: 'busy' }
    checking = true
    try {
      if (!await isSearchRunning()) return { code: 'noMission' }
      const startedAt = changes
      const { settings, secret } = await readSaved()
      const identity = replaceableIdentity(settings, secret)
      if (identity === null) return { code: 'unavailable' }
      const stillAllowed = async () => {
        const same = identityOf((await readSaved()).settings) === identity
        return await isSearchRunning() && same && changes === startedAt
      }
      let ended = false
      // Checked at the moment of sending: the search or the saved login can
      // change while an earlier request is still waiting for its answer.
      const beforeSend = async () => {
        if (await stillAllowed()) return
        ended = true
        throw new Error('The temporary tracking password is no longer allowed.')
      }
      if (secret.value !== null) {
        const saved = await tryLogin(settings.dataSource, secret.value, beforeSend)
        if (ended) return { code: 'changed' }
        if (saved === 'ok') drop()
        if (saved !== 'refused') return { code: saved === 'ok' ? 'savedWorks' : 'unreachable' }
      }
      const offered = await tryLogin(settings.dataSource, password, beforeSend)
      if (ended) return { code: 'changed' }
      if (offered !== 'ok') return { code: offered }
      if (!await stillAllowed()) return { code: 'changed' }
      held = { identity, account: settings.dataSource.email.trim(), password, refused: false }
      return { code: 'active' }
    } finally {
      checking = false
    }
  }

  return { use, status, passwordFor, noteReply, drop }
}

/** True when a tracking request itself carries this account and password, not just a session cookie. */
function carriesLogin({ headers, body }, { account, password }) {
  const form = new URLSearchParams(body ?? '')
  if (form.get('email')?.trim() === account && form.get('password') === password) return true
  const sent = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1]
  // Browsers encode Basic as latin1 and this process as UTF-8.
  return ['latin1', 'utf8'].some((encoding) =>
    sent === `Basic ${Buffer.from(`${account}:${password}`, encoding).toString('base64')}`)
}

/** The saved login a password could stand in for. Nothing saved, or deliberately cleared, is not a login that failed. */
function replaceableIdentity(settings, secret) {
  return secret.value === null && secret.unsafeReason === undefined ? null : identityOf(settings)
}

/** What the password is tied to, or null when there is no saved username login to replace. */
function identityOf({ settingsRecovery, credentialGeneration, dataSource }) {
  const server = trackingServerKey(dataSource.baseUrl)
  const account = dataSource.email.trim()
  if (settingsRecovery !== null || dataSource.providerType !== 'traccar_http'
    || dataSource.authMode !== 'basic' || server === null || account === '') return null
  return JSON.stringify([server, account, credentialGeneration ?? null])
}

module.exports = { createTemporaryTrackingLogin }
