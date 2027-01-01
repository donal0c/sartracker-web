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
 * @param {(dataSource: object, secret: string) => Promise<'ok' | 'refused' | 'unreachable'>} options.tryLogin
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

  /** The password to use with these saved settings, if one is active for exactly them. */
  function passwordFor(settings) {
    if (held !== null && held.identity !== identityOf(settings)) drop()
    return held?.password ?? null
  }

  async function isActive() {
    return passwordFor((await readSaved()).settings) !== null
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
      const identity = identityOf(settings)
      // Nothing saved, or deliberately cleared, is not a login that failed.
      if (identity === null || (secret.value === null && secret.unsafeReason === undefined)) return { code: 'unavailable' }
      if (secret.value !== null) {
        const saved = await tryLogin(settings.dataSource, secret.value)
        if (saved !== 'refused') return { code: saved === 'ok' ? 'savedWorks' : 'unreachable' }
      }
      const offered = await tryLogin(settings.dataSource, password)
      if (offered !== 'ok') return { code: offered }
      const unchanged = await isSearchRunning() && identityOf((await readSaved()).settings) === identity
      if (!unchanged || changes !== startedAt) return { code: 'changed' }
      held = { identity, password }
      return { code: 'active' }
    } finally {
      checking = false
    }
  }

  return { use, isActive, passwordFor, drop }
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
