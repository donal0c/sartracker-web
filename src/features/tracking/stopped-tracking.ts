import { DEFAULT_DEVICE_STALE_THRESHOLD_MS, annotatePositionHealth } from './tracking-snapshot-health'
import type { TrackingConnectionStatus, TrackingSnapshot } from './tracking-types'
import type { TrackingWarningCode } from './tracking-warnings'

// Rules for a window whose tracking runtime has shut down but which is still
// open because the close, reload or quit failed or has not finished [audit B1].

/** Shown when the operator asks a stopped window to reconnect. */
export const TRACKING_STOPPED_RECONNECT_MESSAGE =
  'Tracking has stopped and cannot reconnect in this window. Close SAR Tracker, then start it again.'

/** Shown when the operator tries to start or resume a mission in a stopped window. */
export const TRACKING_STOPPED_MISSION_MESSAGE =
  'Tracking has stopped, so a mission cannot be started or resumed in this window. Close SAR Tracker, then start it again.'

const STOPPED_NOTICE = 'Tracking has stopped because SAR Tracker was asked to close or reload.'

/**
 * What a stopped window says about each problem reported before or while
 * tracking stopped. The runtime's own sentences are not repeated: many promise
 * a retry or say positions are live, which is no longer true. Null marks a code
 * that only describes the live connection, the mission or routine progress.
 */
const STOPPED_PROBLEMS: Readonly<Record<TrackingWarningCode, string | null>> = {
  auth_failed: 'The tracking server refused the saved login.',
  cache_mission_mismatch: 'The last-known positions saved on this computer could not be matched to this mission.',
  cache_unreadable: 'The last-known positions saved on this computer could not be read.',
  cache_update_failed: 'The last-known positions on this computer could not be updated, so they may be missing after a restart.',
  cached_operational_data: 'Some positions or trails shown came from saved data on this computer.',
  connection_restored: null,
  evidence_backpressure: 'New positions were not being saved to the mission record.',
  evidence_custody_unsettled: 'Some earlier tracking evidence was not confirmed as saved. Check Diagnostics.',
  history_incomplete: 'Some trail history is missing from the map.',
  history_loading: null,
  history_recheck_behind: 'Positions uploaded late may be missing from the map.',
  history_reconciling: null,
  history_refresh_failed: 'BREADCRUMB HISTORY REFRESH FAILED: trails on the map may be incomplete.',
  history_rows_rejected: 'Some trail history was left out or could not be checked. Do not assume the trails are complete.',
  history_storage_failed: 'Saved trail history could not be loaded from the mission record.',
  mission_paused: null,
  mission_recovery: null,
  mission_storage_failed: 'MISSION STORAGE FAILED: some new trail history may not have been saved.',
  mission_storage_rows_rejected: 'Mission storage refused some positions and left them out of the saved trail.',
  mission_waiting: null,
  offline_last_known: null,
  offline_no_positions: null,
  participant_history_unavailable: "Some participants' earlier history is missing, and Finish stays blocked until it is recovered.",
  participant_scope: 'The list of people taking part was not fully loaded, so someone may be missing from the map.',
  persisted_breadcrumbs_dropped: 'Some saved trail positions could not be read and were left out.',
  positions_rejected: 'Some position data was rejected, so an older position may be shown.',
  roster_refreshing: null,
  roster_unavailable: 'The device list was incomplete or unavailable, so a tracker may be missing from the map.',
  source_position_id_reused: 'The tracking server reused position IDs, so some conflicting positions were not saved to the trail. Check positions independently.',
  tracking_credentials_unreadable: 'The saved tracking password or token could not be used.',
  tracking_not_configured: null,
  tracking_reconnecting: null,
  tracking_reconnect_failed: null,
  tracking_settings_unreadable: 'The saved tracking settings were damaged and set aside.',
  tracking_stopped: null,
  unclassified: 'Another tracking problem was reported.',
}

/** Every problem reported before tracking stopped or while it was stopping, without repeats. */
export type StoppedReport = readonly TrackingWarningCode[]

/**
 * Keeps the problems a status reports. Nothing already kept is ever dropped:
 * the runtime that could confirm a problem was fixed is shutting down.
 */
export function mergeStoppedReport(report: StoppedReport, status: TrackingConnectionStatus): StoppedReport {
  if (status.warning === null) return report
  const codes: readonly TrackingWarningCode[] = status.warningCodes !== undefined && status.warningCodes.length > 0
    ? status.warningCodes
    : ['unclassified']
  return [...new Set([...report, ...codes.filter((code) => STOPPED_PROBLEMS[code] !== null)])]
}

/** The status a stopped window shows: always offline, with the kept problems after the notice. */
export function toStoppedStatus(report: StoppedReport, lastSuccessAt: string | null): TrackingConnectionStatus {
  // A code this build does not know is still a problem, so it is named as one.
  const problems = new Set(report.map((code) => STOPPED_PROBLEMS[code] ?? STOPPED_PROBLEMS.unclassified))
  return {
    mode: 'offline',
    consecutiveFailures: 0,
    recovered: false,
    lastSuccessAt,
    warning: problems.size === 0 ? STOPPED_NOTICE : `${STOPPED_NOTICE} Also reported: ${[...problems].join(' ')}`,
    warningCodes: ['tracking_stopped', ...report],
  }
}

/** Whether any position is still shown as fresh. */
export function hasFreshPosition(snapshot: TrackingSnapshot): boolean {
  return snapshot.positions.some((position) => !position.device_cache_stale)
}

/** Marks positions that have gone out of date since the last poll. A stale position never turns fresh. */
export function ageStoppedSnapshot(snapshot: TrackingSnapshot, now: Date): TrackingSnapshot {
  let changed = false
  const positions = snapshot.positions.map((position) => {
    if (position.device_cache_stale) return position
    const aged = annotatePositionHealth(position, undefined, now, DEFAULT_DEVICE_STALE_THRESHOLD_MS, null, 0)
    if (!aged.device_cache_stale) return position
    changed = true
    return { ...position, device_cache_stale: true }
  })
  return changed ? { ...snapshot, positions } : snapshot
}
