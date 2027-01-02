/**
 * The permanent record that a search was finished although some tracker
 * history never came. Read by the store, the Review worker and the window, so
 * that the warning is the same in every place [DON-220].
 */
export const LOST_HISTORY_EVENT = 'mission_finished_with_lost_history'

/** One search can finish only once, so its record has one fixed id, found without a scan. */
export function lostHistoryEventId(missionId) {
  return `mission-lost-history:${missionId}`
}

/**
 * Reads a saved record for showing. One that cannot be read still warns, and
 * says so, because the gap it was written for is still there.
 *
 * @param {{ timestamp: string, details_json: string | null } | undefined | null} event
 */
export function readLostHistory(event) {
  if (event === undefined || event === null) return null
  const unreadable = { recordedAt: event.timestamp, unreadable: true, adminName: null, confirmation: null, reason: null, gaps: [] }
  let details
  try {
    details = JSON.parse(event.details_json ?? 'null')
  } catch {
    return unreadable
  }
  const isText = (value) => typeof value === 'string' && value.trim() !== ''
  const isTime = (value) => isText(value) && Number.isFinite(Date.parse(value))
  if (!isText(details?.admin_name) || !isText(details.confirmation) || !isText(details.reason)
    || !Array.isArray(details.gaps) || details.gaps.length === 0
    || !details.gaps.every((gap) => isText(gap?.traccar_device_id) && isTime(gap.missing_from) && isTime(gap.missing_to))) return unreadable
  return {
    recordedAt: event.timestamp, unreadable: false,
    adminName: details.admin_name, confirmation: details.confirmation, reason: details.reason,
    gaps: details.gaps.map((gap) => ({
      deviceId: gap.traccar_device_id, deviceName: isText(gap.device_name) ? gap.device_name : null,
      missingFrom: gap.missing_from, missingTo: gap.missing_to,
      savedPositions: Number.isSafeInteger(gap.saved_positions) ? gap.saved_positions : null,
    })),
  }
}
