import type { ParticipantBackfillCheckpoint } from '../../infrastructure/mission-store/tauri-mission-store'
import type { ParticipantHistoryFailures } from './participant-history-failures'

/**
 * Says for whom a finished history download came back empty, so "loaded" never
 * claims a trail the server did not send.
 *
 * @param checkpoints the saved history downloads
 * @param missionId the mission being described
 * @param deviceIds the devices to look at; omit for the whole mission, null when not known
 * @param who names that many devices, for example "2 devices"; omit when describing one person
 * @returns for example 'the tracking server had none for 2 devices', or null when every download returned something
 */
export function describeServerHadNone(
  checkpoints: readonly ParticipantBackfillCheckpoint[],
  missionId: string | null,
  deviceIds?: readonly string[] | null,
  who?: (count: number) => string,
): string | null {
  if (deviceIds === null) return null
  const rows = checkpoints.filter((row) => row.mission_id === missionId && deviceIds?.includes(row.traccar_device_id) !== false)
  const empty = new Set(rows.filter((row) => row.server_had_none === 1).map((row) => row.traccar_device_id))
  if (empty.size === 0) return null
  // Someone added twice can have one download with positions and one without.
  const partly = rows.some((row) => row.server_had_none !== 1 && empty.has(row.traccar_device_id))
  return `the tracking server had none${partly ? ' for at least part of the time' : ''}${who === undefined ? '' : ` for ${who(empty.size)}`}`
}

/**
 * Says why the last history tries failed.
 *
 * @param failures what the tracking runtime last reported
 * @param missionId the mission being described
 * @param deviceIds the devices to look at; omit for the whole mission, null when not known
 * @returns for example 'Last try failed: the tracking server refused the login.', or null
 */
export function describeLastHistoryFailure(
  failures: ParticipantHistoryFailures | null,
  missionId: string | null,
  deviceIds?: readonly string[] | null,
): string | null {
  if (failures === null || failures.missionId !== missionId || deviceIds === null) return null
  const reasons = new Set(Object.entries(failures.byDeviceId)
    .filter(([deviceId]) => deviceIds === undefined || deviceIds.includes(deviceId))
    .map(([, reason]) => reason))
  return reasons.size === 0 ? null : `Last try failed: ${[...reasons].join('; ')}.`
}
