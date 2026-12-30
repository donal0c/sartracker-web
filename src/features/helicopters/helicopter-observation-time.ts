import type { Helicopter } from '../../infrastructure/mission-store/tauri-mission-store'
import { normalizeTrackingIsoTimestamp } from '../tracking/tracking-timestamp'

export const HELICOPTER_LAST_UPDATE_ERROR =
  'Last Update must be a full date and time with a time zone, for example 2026-04-11T14:30:00Z. Clear it to use the time you save.'

export type HelicopterObservation = Pick<
  Helicopter,
  'lat' | 'lon' | 'altitude' | 'speed' | 'heading'
>

/** Return an entered observation time in UTC, or null when it is not an exact instant. */
export function parseHelicopterLastUpdate(value: string): string | null {
  try {
    return normalizeTrackingIsoTimestamp(value, 'Last Update')
  } catch {
    return null
  }
}

/** Report whether the observed position, altitude, speed or heading differs from the saved one. */
export function isNewHelicopterObservation(
  saved: HelicopterObservation,
  next: HelicopterObservation,
): boolean {
  return saved.lat !== next.lat || saved.lon !== next.lon || saved.altitude !== next.altitude
    || saved.speed !== next.speed || saved.heading !== next.heading
}
