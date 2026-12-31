import type { ParticipantBackfillCheckpoint } from '../../infrastructure/mission-store/tauri-mission-store'
import type { ParticipantHistoryFailures } from './participant-history-failures'

/**
 * Counts devices whose earlier history finished downloading with no position
 * saved for any of it, so "loaded" would claim a trail that is not there.
 *
 * @param checkpoints the saved history downloads
 * @param missionId the mission being described
 * @param deviceIds the devices to look at; omit for the whole mission, null when not known
 * @returns how many devices the tracking server had nothing for
 */
export function countServerHadNone(
  checkpoints: readonly ParticipantBackfillCheckpoint[],
  missionId: string | null,
  deviceIds?: readonly string[] | null,
): number {
  if (deviceIds === null) return 0
  const emptyByDevice = new Map<string, boolean>()
  for (const row of checkpoints) {
    if (row.mission_id !== missionId || deviceIds?.includes(row.traccar_device_id) === false) continue
    const empty = row.completed === 1 && row.server_had_none === 1
    emptyByDevice.set(row.traccar_device_id, empty && emptyByDevice.get(row.traccar_device_id) !== false)
  }
  return [...emptyByDevice.values()].filter(Boolean).length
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
