const { createWordKeyStore } = require('./what3words-key.cjs')

const TEST_WORDS = 'filled.count.soap'

/** Accept only three dot-separated words. Do not repair or suggest a location. */
function address(input) {
  if (typeof input !== 'string' || input.length > 200) return null
  const words = input.trim().replace(/^\/{3}/u, '').normalize('NFC').toLowerCase()
  return /^(?:\p{L}[\p{L}\p{M}-]*\.){2}\p{L}[\p{L}\p{M}-]*$/u.test(words) ? words : null
}

/** Reject blank, oversized and control-character header values locally. */
function validKey(key) {
  return typeof key === 'string' && /^[!-~]{1,512}$/u.test(key)
}

/** Fixed endpoint, no redirects, retries, raw diagnostics or provider-controlled text. */
async function convert(fetchFn, words, key, signal) {
  try {
    const response = await fetchFn(
      'https://api.what3words.com/v3/convert-to-coordinates?words=' + encodeURIComponent(words),
      { headers: { 'X-Api-Key': key }, redirect: 'error', cache: 'no-store', signal },
    )
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {})
      const code = { 400: 'address', 401: 'rejected', 402: 'limit', 403: 'denied', 429: 'rateLimited' }
      return { code: code[response.status] ?? 'service' }
    }
    const body = await response.json()
    const { lat, lng } = body?.coordinates ?? {}
    if (!words || body?.error || address(body?.words) !== words ||
      !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
      return { code: 'invalid' }
    }
    return { code: 'found', latitude: lat, longitude: lng }
  } catch (error) {
    return { code: error instanceof SyntaxError ? 'invalid' : 'network' }
  }
}

/** Keep all key material in main. Reject overlapping changes, including during a lookup. */
function createWhat3words({ store, fetchFn = fetch }) {
  let session = null
  let active = null
  return async function request(input) {
    const action = input?.action
    if (action === 'status') return { code: session === null ? 'idle' : 'session' }
    if (action === 'cancel') {
      if (active?.id && active.id === input.id) {
        const obsolete = active
        active = null
        obsolete.controller.abort()
      }
      return { code: 'cancelled' }
    }
    if (active) return { code: 'busy' }
    const online = action === 'lookup' || action === 'test'
    if (online && (typeof input.id !== 'string' || !input.id || input.id.length > 128)) {
      return { code: 'invalid' }
    }
    const operation = { id: online ? input.id : null, controller: new AbortController() }
    const { signal } = operation.controller
    active = operation
    try {
      if (action === 'save' || action === 'session') {
        if (!validKey(input.key)) return { code: 'rejected' }
        if (action === 'session') {
          session = input.key
          return { code: 'session' }
        }
        await store.save(input.key)
        session = null
        return { code: 'saved' }
      }
      if (action === 'clearSession') {
        session = null
        return { code: 'cleared' }
      }
      if (action === 'remove') {
        await store.remove()
        session = null
        return { code: 'removed' }
      }
      if (action !== 'test' && action !== 'lookup') return { code: 'invalid' }
      const words = action === 'test' ? TEST_WORDS : address(input.words)
      if (!words) return { code: 'address' }
      const key = session ?? await store.read(signal)
      if (signal.aborted) return { code: 'cancelled' }
      if (key === null) return { code: 'missing' }
      if (!validKey(key)) return { code: 'storage' }
      if (process.env.SARTRACKER_ELECTRON_BLOCK_NETWORK === '1') return { code: 'network' }
      const result = await convert(fetchFn, words, key, AbortSignal.any([
        signal, AbortSignal.timeout(10000),
      ]))
      if (signal.aborted) return { code: 'cancelled' }
      return action === 'test' && result.code === 'found' ? { code: 'tested' } : result
    } catch {
      if (signal.aborted) return { code: 'cancelled' }
      if (action === 'remove') return { code: 'removeFailed' }
      return { code: 'storage' }
    } finally {
      if (active === operation) active = null
    }
  }
}

/** Keep the sender check ahead of all credential and network operations. */
function registerWhat3words({ ipcMain, validateIpcSender, userDataPath, safeStorage, authorizeChange }) {
  const request = createWhat3words({ store: createWordKeyStore({ userDataPath, safeStorage }) })
  ipcMain.handle('sartracker:what3words', async (event, input) => {
    validateIpcSender(event)
    // The saved key is protected. Lookups and a temporary key stay open to all.
    if (input?.action === 'save' || input?.action === 'remove') {
      try {
        await authorizeChange?.(event.sender, `protected_what3words_${input.action}`)
      } catch {
        return { code: 'locked' }
      }
    }
    return request(input)
  })
}

module.exports = { createWhat3words, registerWhat3words }
