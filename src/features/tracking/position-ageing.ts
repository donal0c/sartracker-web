import { DEFAULT_DEVICE_STALE_THRESHOLD_MS, annotatePositionHealth } from './tracking-snapshot-health'
import type { TrackingSnapshot } from './tracking-types'

// The one rule for positions going out of date while nothing new arrives
// [DON-486]. It only changes what is shown: nothing here is saved.

/** The longest wait between checks, so a corrected clock or a laptop waking from sleep is noticed. */
export const MAX_AGEING_CHECK_MS = 15_000

/**
 * Marks positions that have gone out of date since they were last assessed. A
 * stale position never turns fresh here; only a newer position can do that.
 *
 * @param snapshot the positions being shown
 * @param now the laptop clock
 * @returns the same snapshot when nothing expired
 */
export function ageTrackingSnapshot(snapshot: TrackingSnapshot, now: Date): TrackingSnapshot {
  let changed = false
  const positions = snapshot.positions.map((position) => {
    if (position.device_cache_stale) return position
    const aged = annotatePositionHealth(position, undefined, now, DEFAULT_DEVICE_STALE_THRESHOLD_MS, null, 0)
    if (!aged.device_cache_stale) return position
    changed = true
    return {
      ...position,
      device_cache_stale: true,
      // Stale because of the clock, not its age: the two are worded differently.
      ...(aged.fix_time_ahead_of_clock === true ? { fix_time_ahead_of_clock: true } : {}),
    }
  })
  return changed ? { ...snapshot, positions } : snapshot
}

/**
 * How long until a position still shown as fresh next needs checking.
 *
 * @param snapshot the positions being shown
 * @param now the laptop clock
 * @returns milliseconds to wait, or null when no position is shown as fresh
 */
export function nextAgeingCheckMs(snapshot: TrackingSnapshot, now: Date): number | null {
  const fresh = snapshot.positions.filter((position) => !position.device_cache_stale)
  if (fresh.length === 0) return null
  // One millisecond past the limit, because a position exactly at it is still fresh.
  const waits = fresh.map((position) => Date.parse(position.timestamp) + DEFAULT_DEVICE_STALE_THRESHOLD_MS + 1 - now.getTime())
    .filter(Number.isFinite)
  return Math.max(1, Math.min(MAX_AGEING_CHECK_MS, ...waits))
}
