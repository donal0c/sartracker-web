import type {
  CurrentPositionNormalizationResult,
  DeviceRosterNormalizationResult,
} from './traccar-client'
import type {
  NormalizedTrackingDevice,
} from './tracking-types'
import type { TrackingWarning } from './tracking-warnings'

export const ROSTER_UNAVAILABLE_WARNING =
  'DEVICE ROSTER UNAVAILABLE — current fixes are using last-known device details.'

/**
 * Builds the operator warning for a roster that left out rows Traccar sent but
 * the app could not read (ING-4 [DON-338]). A dropped row is a device whose
 * position and history may be missing from the map, so it must never pass
 * silently. The text counts the entries; it never names or invents a device.
 *
 * @param roster the settled roster result
 * @returns the roster warning, or null when the roster is complete
 */
export function createIncompleteRosterWarning(
  roster: DeviceRosterNormalizationResult,
): TrackingWarning | null {
  if (roster.complete) return null
  const count = roster.rejectedCount
  const text = count === 1
    ? '1 device entry from Traccar could not be read, so a tracker may be missing from the map.'
    : count !== undefined && Number.isSafeInteger(count) && count > 1
      ? `${count} device entries from Traccar could not be read, so trackers may be missing from the map.`
      : 'some device entries from Traccar could not be read, so trackers may be missing from the map.'
  return {
    // No dedicated code exists yet; part of the roster is unavailable.
    code: 'roster_unavailable',
    text: `DEVICE ROSTER INCOMPLETE — ${text} Check the device list in Traccar.`,
  }
}

type CurrentPositionPollClient = {
  readonly getDevices: () => Promise<readonly NormalizedTrackingDevice[]>
  readonly getDevicesWithReport?: () => Promise<DeviceRosterNormalizationResult>
  readonly getCurrentPositions: () => Promise<CurrentPositionNormalizationResult>
}

export type CurrentPositionPollResult = CurrentPositionNormalizationResult & {
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly rosterWarning: TrackingWarning | null
  readonly rosterFailure: unknown | null
  readonly rosterComplete: boolean
  /**
   * True only when `devices` is this poll's roster answer; false when the
   * last-known list was passed on because the answer failed or is still
   * pending [DON-402].
   */
  readonly rosterFresh: boolean
}

type CurrentPositionPollOptions = {
  readonly rosterGraceMs?: number
  readonly setTimeout?: typeof globalThis.setTimeout
  readonly settleRosterGrace?: Promise<void>
}

/**
 * Fetches roster metadata and current positions independently so roster failure
 * cannot withhold a valid current-position publication.
 */
export async function fetchRosterAndCurrentPositions(
  client: CurrentPositionPollClient,
  lastKnownDevices: readonly NormalizedTrackingDevice[],
  options: CurrentPositionPollOptions = {},
): Promise<CurrentPositionPollResult> {
  const rosterPromise = Promise.resolve(
    client.getDevicesWithReport?.() ?? client.getDevices().then((accepted) => ({
      accepted,
      complete: true,
    })),
  )
  const positions = await client.getCurrentPositions()
  const rosterResult = await settleRosterWithinGrace(
    rosterPromise,
    options.rosterGraceMs ?? 50,
    options.setTimeout ?? globalThis.setTimeout,
    options.settleRosterGrace,
  )

  if (rosterResult.status === 'pending') {
    return {
      ...positions,
      devices: lastKnownDevices,
      rosterWarning: { code: 'roster_refreshing', text: 'Current fixes loaded; refreshing device roster.' },
      rosterFailure: null,
      rosterComplete: false,
      rosterFresh: false,
    }
  }
  if (rosterResult.status === 'rejected') {
    return {
      ...positions,
      devices: lastKnownDevices,
      rosterWarning: { code: 'roster_unavailable', text: ROSTER_UNAVAILABLE_WARNING },
      rosterFailure: rosterResult.reason,
      rosterComplete: false,
      rosterFresh: false,
    }
  }

  return {
    ...positions,
    devices: rosterResult.value.accepted,
    rosterWarning: createIncompleteRosterWarning(rosterResult.value),
    rosterFailure: null,
    rosterComplete: rosterResult.value.complete,
    rosterFresh: true,
  }
}

/** Waits only the small metadata grace period; roster transport remains detached. */
async function settleRosterWithinGrace(
  roster: Promise<DeviceRosterNormalizationResult>,
  graceMs: number,
  scheduleTimeout: typeof globalThis.setTimeout,
  settleRosterGrace?: Promise<void>,
): Promise<
  | { readonly status: 'fulfilled'; readonly value: DeviceRosterNormalizationResult }
  | { readonly status: 'rejected'; readonly reason: unknown }
  | { readonly status: 'pending' }
> {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null
  const grace = new Promise<{ readonly status: 'pending' }>((resolve) => {
    timer = scheduleTimeout(() => resolve({ status: 'pending' }), graceMs)
  })
  const settled = roster.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  )
  const forced = settleRosterGrace?.then(() => ({ status: 'pending' as const }))
  const result = await Promise.race(
    forced === undefined ? [settled, grace] : [settled, grace, forced],
  )
  if (timer !== null) globalThis.clearTimeout(timer)
  return result
}
