export const SERVER_LOCK_MESSAGE =
  'Server address locked until this mission ends. The same device number can belong to someone else on another server. You can still reconnect or update your login.'

/** Match the URL used by Traccar requests. Leave blank or unusable settings repairable. */
export function trackingServerKey(baseUrl) {
  try {
    const url = new URL(baseUrl.trim().replace(/\/+$/u, ''))
    if (!['http:', 'https:'].includes(url.protocol) || includesCredentials(url)) return null
    return url.href
  } catch {
    return null
  }
}

/** Clearing a saved address is a change too, even with tracking turned off. */
export function changesTrackingServer(previous, next) {
  const saved = trackingServerKey(previous)
  return saved !== null && saved !== trackingServerKey(next)
}

export const LOGIN_DESTINATION_MESSAGE =
  'The server address has changed. Enter the password or token for that server, or clear the stored one. The saved login is only sent to the server it was saved for.'

/**
 * True when a draft would send the saved login to a server it was not saved
 * for. A newly typed login, or clearing the saved one, is the operator's own
 * decision about the new address [DON-219].
 */
export function reusesLoginElsewhere(savedBaseUrl, dataSource) {
  if (dataSource.clearSecret || (dataSource.secretInput ?? '').trim() !== '') return false
  const next = trackingServerKey(dataSource.baseUrl)
  return next !== null && next !== trackingServerKey(savedBaseUrl)
}

/** Reject secrets embedded in either the authority or parameters. */
export function includesCredentials(url) {
  return url.username !== '' || url.password !== '' ||
    containsCredentialParameters(url.search.slice(1)) || containsCredentialParameters(url.hash.slice(1))
}

/** Check encoded parameter names as well as plain names. */
function containsCredentialParameters(value) {
  if (value === '') {
    return false
  }
  const credentialKeyPattern = /^(?:session|password|secret|token|credential|api[-_]?key|authorization|(?:access|auth|refresh|id)[-_]?token)$/i
  const parameters = new URLSearchParams(value)
  for (const [rawKey] of parameters) {
    let key = rawKey
    for (let index = 0; index < 3; index += 1) {
      if (credentialKeyPattern.test(key)) {
        return true
      }
      try {
        const decoded = decodeURIComponent(key)
        if (decoded === key) {
          break
        }
        key = decoded
      } catch {
        break
      }
    }
  }
  return false
}
