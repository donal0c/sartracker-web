// Which participant-history rows the tracking server sent that could not be
// used, and the lasting operator warning naming whose trail they are missing
// from. The rows themselves are kept in the mission's evidence ledger.

import type { CurrentPositionRejection } from '../tracking/ingest-health'
import { formatOperatorClockRange } from '../tracking/history-gap-warning'
import type { TrackingWarning } from '../tracking/tracking-warnings'

const MAX_NAMED_DEVICES = 5

/** One settled backfill window that contained unusable rows. */
export type ParticipantHistoryWindowOutcome = {
  readonly rejected: readonly CurrentPositionRejection[]
  /** Usable fixes from the same window. */
  readonly usableCount: number
  readonly from: string
  readonly to: string
}

type DeviceExclusions = {
  readonly deviceName: string
  /** Row identities, so a fix on a window edge or a repeated window counts once. */
  readonly rowKeys: ReadonlySet<string>
  readonly from: string
  readonly to: string
  readonly hasWindowWithoutUsableFix: boolean
}

/** Rows left out of participant history so far, for one mission. */
export type ParticipantHistoryExclusions = {
  readonly missionId: string
  readonly byDevice: ReadonlyMap<string, DeviceExclusions>
}

/**
 * Folds one settled window into the mission's exclusions. A different mission
 * starts again; a window without unusable rows changes nothing.
 *
 * @param previous exclusions already known, or null
 * @param missionId mission the window belongs to
 * @param device the participant device the window was read for
 * @param window the settled window
 * @returns the updated exclusions, or `previous` when nothing was left out
 */
export function addParticipantHistoryExclusions(
  previous: ParticipantHistoryExclusions | null,
  missionId: string,
  device: { readonly id: string; readonly name: string },
  window: ParticipantHistoryWindowOutcome,
): ParticipantHistoryExclusions | null {
  if (window.rejected.length === 0) return previous
  const byDevice = new Map(previous?.missionId === missionId ? previous.byDevice : [])
  const known = byDevice.get(device.id)
  const rowKeys = new Set(known?.rowKeys)
  for (const row of window.rejected) rowKeys.add(row.anomalyKey ?? `${window.from}#${row.rowIndex}`)
  byDevice.set(device.id, {
    deviceName: device.name,
    rowKeys,
    from: known !== undefined && Date.parse(known.from) < Date.parse(window.from) ? known.from : window.from,
    to: known !== undefined && Date.parse(known.to) > Date.parse(window.to) ? known.to : window.to,
    hasWindowWithoutUsableFix: known?.hasWindowWithoutUsableFix === true || window.usableCount === 0,
  })
  return { missionId, byDevice }
}

/**
 * The lasting warning naming each participant whose earlier history had
 * unusable rows, how many, and when.
 *
 * @param exclusions the known exclusions, or null
 * @param missionId the mission the status is for, or null
 * @param nowMs the current time, which decides whether a date is shown
 * @param timeZone IANA zone; defaults to the operator's
 * @returns the warning, or null when nothing was left out of this mission
 */
export function buildParticipantHistoryExclusionWarning(
  exclusions: ParticipantHistoryExclusions | null,
  missionId: string | null,
  nowMs: number,
  timeZone?: string,
): TrackingWarning | null {
  if (exclusions === null || exclusions.missionId !== missionId) return null
  const devices = [...exclusions.byDevice.values()]
    .sort((left, right) => left.deviceName.localeCompare(right.deviceName))
  const named = devices.slice(0, MAX_NAMED_DEVICES).map((device) => {
    const count = device.rowKeys.size
    const range = formatOperatorClockRange(device.from, device.to, nowMs, timeZone)
    return `${device.deviceName}: ${count} ${count === 1 ? 'row' : 'rows'} between ${range}`
      + (device.hasWindowWithoutUsableFix ? ', with no usable position for some or all of that time' : '')
  })
  if (devices.length > MAX_NAMED_DEVICES) named.push(`and ${devices.length - MAX_NAMED_DEVICES} more`)
  return {
    code: 'history_rows_rejected',
    text: `EARLIER POSITIONS LEFT OUT — the tracking server sent unusable rows in participant history. ${named.join('; ')}. `
      + 'They are kept as evidence but are missing from the trail; check with the team before relying on that stretch.',
  }
}
