import { isGpsJump } from '../../../shared/trail-path.mjs'
import { selectNewestKnownFixes } from './newest-known-fix'
import type { NormalizedTrackingPosition as Fix, TrackingSnapshot } from './tracking-types'

export const GPS_JUMP_WARNING = 'GPS jump · verify position by radio'

type Tail = { latest: Fix; previous?: Fix; ties?: Fix[] }
const tails = new WeakMap<readonly Fix[], ReadonlyMap<string, Tail>>()
const displayed = new WeakMap<TrackingSnapshot, ReadonlySet<string>>()

/** Only source GPS times can establish how long someone had to travel. */
function trustedTime(fix: Fix) {
  return !fix.fix_time_unverified && (fix.timestamp_source === undefined || fix.timestamp_source === 'fix') &&
    !('fix_time_suspect' in fix && fix.fix_time_suspect)
}

/** Retain the latest two instants per radio once per immutable trail, including latest ties. */
function historyTails(history: readonly Fix[]) {
  const cached = tails.get(history)
  if (cached) return cached
  const index = new Map<string, Tail>()
  // Normalized fixes have canonical UTC timestamps. Read newest first to avoid
  // allocating a new record per row, even on a full mission history load.
  for (let i = history.length - 1; i >= 0; i--) {
    const fix = history[i]!
    if ((fix.lat === 0 && fix.lon === 0) || !trustedTime(fix)) continue
    const tail = index.get(fix.device_id)
    if (!tail) index.set(fix.device_id, { latest: fix })
    else if (fix.timestamp > tail.latest.timestamp) {
      index.set(fix.device_id, { latest: fix, previous: tail.latest })
    } else if (fix.timestamp === tail.latest.timestamp) {
      tail.ties ??= []
      tail.ties.push(fix)
    } else if (!tail.previous || fix.timestamp > tail.previous.timestamp) tail.previous = fix
  }
  tails.set(history, index)
  return index
}

/** Compare the actual marker to history and current, regardless of which response arrived first. */
export function gpsJumpDevices(snapshot: TrackingSnapshot, previous?: TrackingSnapshot, selected?: readonly Fix[]): ReadonlySet<string> {
  // Status changes reuse the immutable snapshot. A new poll with a previous
  // observation must still compare the two, even when history is unchanged.
  if (!previous) {
    const cached = displayed.get(snapshot)
    if (cached) return cached
  }
  const jumps = new Set(snapshot.gpsJumpDeviceIds)
  if (!previous && snapshot.gpsJumpDeviceIds) {
    displayed.set(snapshot, jumps)
    return jumps
  }
  // Only warn about destinations actually shown. History-only devices have
  // no current marker, but their trail still breaks independently.
  if ((!snapshot.positions.length && !snapshot.breadcrumbs.length) ||
      (!previous && !snapshot.breadcrumbs.length)) return jumps
  const markers = selected ?? selectNewestKnownFixes(snapshot.positions, snapshot.breadcrumbs)
  if (!markers.length) return jumps
  const history = historyTails(snapshot.breadcrumbs)
  const prior = new Map(previous && selectNewestKnownFixes(previous.positions, previous.breadcrumbs)
    .map(fix => [fix.device_id, fix]))
  const current = new Map(snapshot.positions.map(fix => [fix.device_id, fix]))
  for (const shown of markers) {
    const id = shown.device_id
    const tail = history.get(id)
    const last = prior.get(id)
    // Neither another poll of the same instant nor missing history corroborates it.
    if (last && (last.timestamp >= shown.timestamp || !trustedTime(shown)) && previous?.gpsJumpDeviceIds?.includes(id)) {
      jumps.add(id)
      continue
    }
    if (!trustedTime(shown)) continue
    if (tail?.latest.timestamp === shown.timestamp && tail.latest.trail_jump_before === 'endpoint') jumps.add(id)
    let before: Fix | undefined
    for (const fix of [last, current.get(id), tail?.latest, tail?.previous]) {
      if (!fix || fix === shown || (fix.lat === 0 && fix.lon === 0) || !trustedTime(fix)) continue
      if (fix.timestamp === shown.timestamp && isGpsJump(fix, shown, 0)) jumps.add(id)
      if (fix.timestamp < shown.timestamp && (!before || fix.timestamp > before.timestamp)) before = fix
    }
    if (tail?.latest.timestamp === shown.timestamp && tail.ties?.some(fix => isGpsJump(fix, shown, 0))) jumps.add(id)
    // Don't reparse history on routine polls for ordinary movement.
    if (before && isGpsJump(before, shown, 0) &&
        isGpsJump(before, shown, Date.parse(shown.timestamp) - Date.parse(before.timestamp))) jumps.add(id)
  }
  if (!previous) displayed.set(snapshot, jumps)
  return jumps
}
