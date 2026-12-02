/**
 * What a Start selection was resolved from: the tracking connection (server
 * URL and login, never a secret), counted each time it is replaced, and the
 * version of the resolved selection. Shared by the Electron mission store and
 * the browser harness store so both refuse a stale Start the same way [DON-402].
 */

/** Validates a Start selection basis and returns a plain copy. */
export function normalizeStartSelectionBasis(value) {
  const isCount = (candidate) => Number.isSafeInteger(candidate) && candidate >= 0
  if (value === null || typeof value !== 'object'
    || typeof value.server_url !== 'string' || value.server_url.length > 2048
    || typeof value.login !== 'string' || value.login.length > 512
    || !isCount(value.connection_number) || !isCount(value.selection_version)) {
    throw new Error('Start selection basis is invalid.')
  }
  return {
    server_url: value.server_url,
    login: value.login,
    connection_number: value.connection_number,
    selection_version: value.selection_version,
  }
}

/**
 * Why a selection captured on `captured` cannot be written while `current`
 * is the last basis the Start screen reported, in words the coordinator can
 * act on; null when it is still current. `current` is null until the Start
 * screen has reported one in this run.
 */
export function describeStaleStartSelection(current, captured) {
  if (current === null
    || current.server_url !== captured.server_url
    || current.login !== captured.login
    || current.connection_number !== captured.connection_number) {
    return 'The tracking connection changed while Start was being pressed (a different server or account, or tracking was disconnected), so no mission was started and nobody was added. Check who is ticked, then press Start again.'
  }
  if (current.selection_version !== captured.selection_version) {
    return "Who is ticked, or the tracking server's list behind those ticks, changed while Start was being pressed, so no mission was started and nobody was added. Check who is ticked, then press Start again."
  }
  return null
}
