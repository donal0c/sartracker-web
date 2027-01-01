// The lasting operator warning naming whose earlier history had rows the app
// could not use. The mission store records each such period as it settles; the
// rows themselves are kept in the mission's evidence ledger.

import type { MissionParticipant, ParticipantHistoryExclusion } from '../../infrastructure/mission-store/tauri-mission-store'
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
    text: `EARLIER POSITIONS LEFT OUT — some rows in participant history could not be used. ${named.join('; ')}. `
      + 'They are kept as evidence but are missing from the trail; check with the team before relying on that stretch.',
  }
}

/** Whether history that has finished loading is known to have left nothing out. */
export type HistoryLeftOutCheck =
  | { readonly kind: 'none_left_out' }
  | { readonly kind: 'left_out', readonly deviceCount: number }
  | { readonly kind: 'check_failed' }
  | { readonly kind: 'unchecked' }

/**
 * Checks what was left out of a mission's history, or of one participant's.
 * Finished loading does not mean nothing is missing, so only `none_left_out`
 * may be described as loaded or complete.
 *
 * @param exclusions what the store reported, or null before it has answered
 * @param missionId the mission being described
 * @param deviceIds the devices to look at; omit for the whole mission, null when they are not known
 * @returns the check's result; anything the store has not confirmed is `unchecked`
 */
export function checkHistoryLeftOut(
  exclusions: ParticipantHistoryExclusions | null,
  missionId: string | null,
  deviceIds?: readonly string[] | null,
): HistoryLeftOutCheck {
  if (exclusions === null || exclusions.missionId !== missionId) return { kind: 'unchecked' }
  if (exclusions.devices === null) return { kind: 'check_failed' }
  if (exclusions.devices.length === 0) return { kind: 'none_left_out' }
  if (deviceIds === null) return { kind: 'unchecked' }
  const deviceCount = exclusions.devices
    .filter((device) => deviceIds === undefined || deviceIds.includes(device.traccar_device_id)).length
  return deviceCount === 0 ? { kind: 'none_left_out' } : { kind: 'left_out', deviceCount }
}

/** The devices whose earlier history one participant needed, or null when they are not known. */
export function listParticipantHistoryDevices(
  participant: Pick<MissionParticipant, 'kind' | 'traccar_device_id' | 'backfill_member_device_ids'>,
): readonly string[] | null {
  if (participant.kind === 'group') return participant.backfill_member_device_ids ?? null
  return participant.traccar_device_id === null ? null : [participant.traccar_device_id]
}

/** Checks one participant row: its own device, or every member whose history the group needed. */
export function checkParticipantHistoryLeftOut(
  exclusions: ParticipantHistoryExclusions | null,
  participant: Pick<MissionParticipant, 'mission_id' | 'kind' | 'traccar_device_id' | 'backfill_member_device_ids'>,
): HistoryLeftOutCheck {
  return checkHistoryLeftOut(exclusions, participant.mission_id, listParticipantHistoryDevices(participant))
}

/** The words that follow "finished loading, but"; null when nothing was left out. */
export function describeHistoryLeftOut(check: HistoryLeftOutCheck, isGroup = false): string | null {
  if (check.kind === 'none_left_out') return null
  if (check.kind === 'check_failed') return 'the app could not check whether any positions were left out'
  if (check.kind === 'unchecked') return 'the app has not yet checked whether any positions were left out'
  const whose = isGroup ? ` for ${check.deviceCount} ${check.deviceCount === 1 ? 'person' : 'people'}` : ''
  return `some positions were left out${whose} (see the Tracking panel)`
}

/** Keeps the store's answer for the current mission, for as long as one tracking runtime lives. */
export type ParticipantHistoryExclusionReader = {
  /**
   * Reads the store again. Needed at start and when the mission changes, so the
   * warning never depends on this process having fetched the rows. A failed
   * read is shown and tried again; it is never taken as "nothing is missing".
   */
  readonly refresh: () => Promise<void>
  /**
   * Saves a window that left rows out, then reads the store again. That save can
   * also finish the device's history, so the earlier answer is not shared from
   * just before it until the new read returns. The warning keeps what it had.
   */
  readonly refreshAfter: <T>(save: () => Promise<T>) => Promise<T>
  /** Forgets the last answer, for a mission change. */
  readonly clear: () => void
  readonly warning: (nowMs: number) => TrackingWarning | null
  /** Stops reading and sharing. Call it before the runtime stops being active. */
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
  /** Shares each answer with the Mission panel; null while there is none. */
  readonly publish: (exclusions: ParticipantHistoryExclusions | null) => void
  readonly logger: { readonly warn: (message: string, error: unknown) => void }
}): ParticipantHistoryExclusionReader {
  let exclusions: ParticipantHistoryExclusions | null = null
  let sequence = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let saving = false

  /** Keeps the answer and shares it, unless a save may outdate it or a newer runtime now owns it. */
  function setAnswer(answer: ParticipantHistoryExclusions | null): void {
    exclusions = answer
    if (dependencies.isActive()) dependencies.publish(saving ? null : answer)
  }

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
      setAnswer({ missionId, devices })
    } catch (error) {
      if (!isCurrent()) return
      dependencies.logger.warn('Participant history left out of this mission could not be read; it will retry.', error)
      setAnswer({ missionId, devices: null })
      retryTimer = setTimeout(() => { void refresh() }, READ_RETRY_MS)
    }
    dependencies.onChange()
  }

  async function refreshAfter<T>(save: () => Promise<T>): Promise<T> {
    saving = true
    setAnswer(exclusions)
    try {
      return await save()
    } finally {
      saving = false
      await refresh()
    }
  }

  // An earlier runtime's answer may predate rows it left out as it stopped.
  setAnswer(null)

  return {
    refresh,
    refreshAfter,
    clear: () => {
      supersede()
      setAnswer(null)
    },
    warning: (nowMs) => buildParticipantHistoryExclusionWarning(exclusions, dependencies.currentMissionId(), nowMs),
    dispose: () => {
      supersede()
      // A window may still be saved while tracking stops, with nothing left to read it back.
      if (dependencies.isActive()) dependencies.publish(null)
    },
  }
}
