import { DEFAULT_DEVICE_STALE_THRESHOLD_MS, annotatePositionHealth } from './tracking-snapshot-health'
import type { TrackingConnectionStatus, TrackingSnapshot } from './tracking-types'
import {
  MISSION_PAUSED_WARNING,
  MISSION_RECOVERY_WARNING,
  MISSION_WAITING_WARNING,
  type TrackingWarningCode,
} from './tracking-warnings'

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
 * Codes that only describe the live connection or routine progress. They mean
 * nothing once tracking has stopped; every other code, including one this list
 * does not know, is a problem the operator must keep seeing.
 */
const CONNECTION_STATE_CODES: ReadonlySet<TrackingWarningCode> = new Set([
  'connection_restored',
  'history_loading',
  'history_reconciling',
  'mission_paused',
  'mission_recovery',
  'mission_waiting',
  'offline_last_known',
  'offline_no_positions',
  'roster_refreshing',
  'tracking_not_configured',
  'tracking_reconnecting',
  'tracking_reconnect_failed',
  'tracking_stopped',
])

/** Sentences that say what the mission is doing. Joined to a real problem, they would contradict the stop. */
const MISSION_NOTICES = [MISSION_PAUSED_WARNING.text, MISSION_RECOVERY_WARNING.text, MISSION_WAITING_WARNING.text]

/** Takes the mission notices out of a warning, leaving every problem joined to them. */
function withoutMissionNotices(warning: string): string {
  return MISSION_NOTICES.reduce((text, notice) => text.replace(notice, ''), warning).replace(/\s+/gu, ' ').trim()
}

/** Problems reported before tracking stopped, and the last one reported while it was stopping. */
export type StoppedReport = {
  readonly before: string | null
  readonly latest: string | null
  readonly codes: readonly TrackingWarningCode[]
}

export const INITIAL_STOPPED_REPORT: StoppedReport = { before: null, latest: null, codes: [] }

/**
 * Keeps the problems a status reports. Nothing already kept is ever dropped:
 * the runtime that could confirm a problem was fixed is shutting down.
 */
export function mergeStoppedReport(
  report: StoppedReport,
  status: TrackingConnectionStatus,
  slot: 'before' | 'latest',
): StoppedReport {
  if (status.warning === null) return report
  const codes: readonly TrackingWarningCode[] = status.warningCodes !== undefined && status.warningCodes.length > 0
    ? status.warningCodes
    : ['unclassified']
  const problems = codes.filter((code) => !CONNECTION_STATE_CODES.has(code))
  const text = withoutMissionNotices(status.warning)
  if (problems.length === 0 || text === '') return report
  return { ...report, [slot]: text, codes: [...new Set([...report.codes, ...problems])] }
}

/** The status a stopped window shows: always offline, with the kept problems after the notice. */
export function toStoppedStatus(report: StoppedReport, lastSuccessAt: string | null): TrackingConnectionStatus {
  const { before, latest } = report
  // A later report usually repeats the earlier one; say it once.
  const kept = before !== null && latest?.includes(before) === true ? [latest]
    : latest !== null && before?.includes(latest) === true ? [before]
      : [before, latest]
  const problems = kept.filter((text): text is string => text !== null)
  return {
    mode: 'offline',
    consecutiveFailures: 0,
    recovered: false,
    lastSuccessAt,
    warning: problems.length === 0 ? STOPPED_NOTICE : `${STOPPED_NOTICE} Also reported: ${problems.join(' ')}`,
    warningCodes: ['tracking_stopped', ...report.codes],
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
