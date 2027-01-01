import type { ParticipantBackfillCheckpoint } from '../../infrastructure/mission-store/tauri-mission-store'
import type { ParticipantHistoryFailures } from './participant-history-failures'
import type { ParticipantRuntimeState } from './participant-store'

/** The part of the participant store that says which history downloads are saved. */
type SavedDownloads = Pick<ParticipantRuntimeState, 'activeMissionId' | 'boundariesLoaded' | 'backfillCheckpoints'>

/**
 * Says for whom a finished history download, or any request within it, came back
 * empty, so "loaded" never claims a trail the server did not send.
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
  const empty = new Set(rows.filter((row) => row.server_had_none).map((row) => row.traccar_device_id))
  if (empty.size === 0) return null
  // Someone added twice can have one download with positions and one without.
  // A download of no length, from being added "from now", asked for nothing.
  const partly = rows.some((row) => empty.has(row.traccar_device_id) &&
    row.server_had_none !== 'all' && row.window_from !== row.window_to)
  return `the tracking server had none${partly ? ' for at least part of the time' : ''}${who === undefined ? '' : ` for ${who(empty.size)}`}`
}

/**
 * Whether the saved list was read for this mission and shows every download
 * finished. A list that is unread, failed or behind cannot support an all-clear.
 *
 * @param saved the participant store
 * @param missionId the mission being described
 */
export function isHistoryListFinished(saved: SavedDownloads, missionId: string | null): boolean {
  return saved.activeMissionId === missionId && saved.boundariesLoaded &&
    !saved.backfillCheckpoints.some((row) => row.mission_id === missionId && row.completed !== 1)
}

/**
 * For a whole mission whose history has finished loading: who the server had
 * nothing for, and whether the app cannot yet tell for everyone.
 *
 * @param saved the participant store
 * @param missionId the mission being described
 * @param who names that many devices, for example "2 devices"
 * @returns the note, or null only when a finished list shows every download returned something
 */
export function describeMissionHadNone(
  saved: SavedDownloads, missionId: string | null, who: (count: number) => string,
): string | null {
  const none = describeServerHadNone(saved.backfillCheckpoints, missionId, undefined, who)
  if (isHistoryListFinished(saved, missionId)) return none
  return `${none === null ? '' : `${none}; `}the app has not yet confirmed that the tracking server had positions for everyone`
}

/**
 * Joins what must follow "finished loading". Neither fact hides the other: they
 * can be about different people.
 *
 * @returns for example ', but some positions were left out; the tracking server had none for 1 device', or ''
 */
export function joinHistoryNotes(leftOutNote: string | null, noneNote: string | null): string {
  return `${leftOutNote === null ? '' : `, but ${leftOutNote}`}${noneNote === null ? '' : `; ${noneNote}`}`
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
