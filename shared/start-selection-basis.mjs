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

const CONNECTION_CHANGED = 'The tracking connection changed while Start was being pressed (a different server or account, or tracking was disconnected), so no mission was started and nobody was added. Check who is ticked, then press Start again.'
const SELECTION_CHANGED = "Who is ticked, or the tracking server's list behind those ticks, changed while Start was being pressed, so no mission was started and nobody was added. Check who is ticked, then press Start again."

/**
 * Why a selection captured on `captured` cannot be written while `current`
 * is the last basis the Start screen reported, in words the coordinator can
 * act on; null when it is still current. `current` is null until the Start
 * screen has reported one in this run. A selection of nobody belongs to no
 * connection, so only its version is compared.
 */
export function describeStaleStartSelection(current, captured, selection) {
  if (current === null) return CONNECTION_CHANGED
  if (!isNobody(selection) && (current.server_url !== captured.server_url
    || current.login !== captured.login
    || current.connection_number !== captured.connection_number)) {
    return CONNECTION_CHANGED
  }
  return current.selection_version === captured.selection_version ? null : SELECTION_CHANGED
}

/**
 * Why a selection contradicts the latest device list the main process saw
 * the tracking server return (`roster`: its origin and each radio's group, or
 * null when there is none to judge by); null when it agrees. This does not
 * depend on anything the Start screen reports: the main process sees every
 * device list before the picker does.
 */
export function describeRosterContradiction(roster, captured, selection) {
  if (roster === null || isNobody(selection)) return null
  let origin
  try {
    origin = new URL(captured.server_url).origin
  } catch {
    return null
  }
  if (origin !== roster.origin) return CONNECTION_CHANGED
  for (const group of selection.groups) {
    const now = [...roster.groupByDevice].filter(([, groupId]) => groupId === group.traccar_group_id)
      .map(([deviceId]) => deviceId).sort()
    const atClick = [...group.member_device_ids].sort()
    if (now.length !== atClick.length || now.some((deviceId, index) => deviceId !== atClick[index])) {
      return SELECTION_CHANGED
    }
  }
  return selection.devices.every((device) => roster.groupByDevice.has(device.traccar_device_id))
    ? null
    : SELECTION_CHANGED
}

/** True when the selection adds no group and no radio. */
function isNobody(selection) {
  return selection.groups.length === 0 && selection.devices.length === 0
}
