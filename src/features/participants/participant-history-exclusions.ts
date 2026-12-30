// The lasting operator warning naming whose earlier history had rows the app
// could not use. The mission store records each such period as it settles; the
// rows themselves are kept in the mission's evidence ledger.

import type { ParticipantHistoryExclusion } from '../../infrastructure/mission-store/tauri-mission-store'
import { formatOperatorClockRange } from '../tracking/history-gap-warning'
import type { TrackingWarning } from '../tracking/tracking-warnings'

const MAX_NAMED_DEVICES = 5
const READ_RETRY_MS = 5_000

/** What the mission store says was left out of one mission's participant history. */
export type ParticipantHistoryExclusions = {
  readonly missionId: string
  /** Null when the store could not be read: whether anything is missing is unknown. */
  readonly devices: readonly ParticipantHistoryExclusion[] | null
}

/**
 * The lasting warning naming each participant whose earlier history had
 * unusable rows, how many, and when.
 *
 * @param exclusions what the store reported, or null before it has answered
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
  if (exclusions.devices === null) {
    return {
      code: 'history_rows_rejected',
      text: 'EARLIER POSITIONS CHECK FAILED — SAR Tracker could not read whether earlier positions were left out of this mission. '
        + 'Do not assume the trails are complete. It keeps trying; restart the app if this does not clear.',
    }
  }
  if (exclusions.devices.length === 0) return null
  const devices = exclusions.devices
    .map((device) => ({ ...device, name: device.device_name ?? `Device ${device.traccar_device_id}` }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const named = devices.slice(0, MAX_NAMED_DEVICES).map((device) => {
    const count = device.rejected_count
    const range = formatOperatorClockRange(device.window_from, device.window_to, nowMs, timeZone)
    return `${device.name}: ${count} ${count === 1 ? 'row' : 'rows'} between ${range}`
      + (device.has_period_without_usable_fix === 1 ? ', with no usable position for some or all of that time' : '')
  })
  if (devices.length > MAX_NAMED_DEVICES) named.push(`and ${devices.length - MAX_NAMED_DEVICES} more`)
  return {
    code: 'history_rows_rejected',
    text: `EARLIER POSITIONS LEFT OUT — the tracking server sent unusable rows in participant history. ${named.join('; ')}. `
      + 'They are kept as evidence but are missing from the trail; check with the team before relying on that stretch.',
  }
}

/** Keeps the store's answer for the current mission, for as long as one tracking runtime lives. */
export type ParticipantHistoryExclusionReader = {
  /**
   * Reads the store again. Needed at start, when the mission changes and after
   * each window that left rows out, so the warning never depends on this
   * process having fetched them. A failed read is shown and tried again; it is
   * never taken as "nothing is missing".
   */
  readonly refresh: () => Promise<void>
  /** Forgets the last answer, for a mission change. */
  readonly clear: () => void
  readonly warning: (nowMs: number) => TrackingWarning | null
  readonly dispose: () => void
}

/**
 * Creates the reader behind the lasting left-out warning. It needs only the
 * mission store, so it works whether or not tracking is connected.
 *
 * @param dependencies the store read, the current mission and what to do when the answer changes
 * @returns the reader; dispose it with the runtime that owns it
 */
export function createParticipantHistoryExclusionReader(dependencies: {
  readonly read: () => ((missionId: string) => Promise<readonly ParticipantHistoryExclusion[]>) | undefined
  readonly currentMissionId: () => string | null
  readonly isActive: () => boolean
  readonly onChange: () => void
  readonly logger: { readonly warn: (message: string, error: unknown) => void }
}): ParticipantHistoryExclusionReader {
  let exclusions: ParticipantHistoryExclusions | null = null
  let sequence = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  /** Overtakes any read still in flight and any retry still waiting. */
  function supersede(): number {
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
    sequence += 1
    return sequence
  }

  async function refresh(): Promise<void> {
    const current = supersede()
    const missionId = dependencies.currentMissionId()
    const read = dependencies.read()
    if (missionId === null || read === undefined) return
    const isCurrent = (): boolean => current === sequence && dependencies.isActive()
    try {
      const devices = await read(missionId)
      if (!isCurrent()) return
      exclusions = { missionId, devices }
    } catch (error) {
      if (!isCurrent()) return
      dependencies.logger.warn('Participant history left out of this mission could not be read; it will retry.', error)
      exclusions = { missionId, devices: null }
      retryTimer = setTimeout(() => { void refresh() }, READ_RETRY_MS)
    }
    dependencies.onChange()
  }

  return {
    refresh,
    clear: () => {
      supersede()
      exclusions = null
    },
    warning: (nowMs) => buildParticipantHistoryExclusionWarning(exclusions, dependencies.currentMissionId(), nowMs),
    dispose: () => { supersede() },
  }
}
