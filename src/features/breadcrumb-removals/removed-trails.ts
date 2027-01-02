import { hashFix, hashSourceId } from '../../../shared/fix-identity.mjs'
import { MAX_THINNED_SPACING_MS, type TrailBoundaries } from '../../../shared/trail-path.mjs'
import { thinAroundRemoved } from '../../../shared/trail-shape.mjs'
import type { BreadcrumbDrawnTrail, BreadcrumbRemovalState } from '../../infrastructure/mission-store/tauri-mission-store'
import { MAX_BREADCRUMB_POSITIONS_PER_DEVICE } from '../tracking/breadcrumb-accumulator'
import type { NormalizedTrackingPosition } from '../tracking/tracking-types'

type Breadcrumbs = readonly NormalizedTrackingPosition[]

/** What the live line leaves out. Never given to markers, alerts or saved records. */
export type RemovedTrails = {
  readonly key: string
  /** People with a removed fix. Only their lines can change when storage is read again. */
  readonly deviceIds: readonly string[]
  /**
   * The breadcrumbs to draw for this live trail. The answer depends only on
   * this trail and what storage reported, never on an earlier trail, so a
   * reload, a late fix or a narrower trail is always followed. The same trail
   * always gets the same list, so an ordinary redraw costs nothing.
   */
  readonly draw: (breadcrumbs: Breadcrumbs) => Breadcrumbs
  /** When this person's removed fixes interrupt their line, in order. */
  readonly moments: (deviceId: string) => Float64Array | undefined
}

/** Whether a person was taking part at a saved time. */
export type IncludesAt = (deviceId: string, timestamp: string) => boolean

/** One fix to draw. `sourceHash` is set only on a fix read from storage. */
type Point = { readonly ms: number; readonly fix: NormalizedTrackingPosition; readonly sourceHash?: number }
type DeviceState = BreadcrumbRemovalState['devices'][number]

/**
 * Prepares the removed fixes by person, moment and place. Null when nothing is
 * removed. `includesAt` holds stored fixes to the times the live trail shows.
 */
export function createRemovedTrails(state: BreadcrumbRemovalState | null, includesAt?: IncludesAt): RemovedTrails | null {
  if (state === null || state.hiddenCount === 0) return null
  const devices = new Map(state.devices.map(device => [device.deviceId, { removed: device, line: createLine(device, includesAt) }]))
  const drawn = new WeakMap<Breadcrumbs, Breadcrumbs>()
  return {
    key: `${state.missionId}:${state.revision}`,
    deviceIds: [...devices.keys()],
    draw(breadcrumbs) {
      const known = drawn.get(breadcrumbs)
      if (known !== undefined) return known
      // Keep people in the order they came, which decides whose line is on top.
      const people = new Map<string, NormalizedTrackingPosition[]>()
      for (const fix of breadcrumbs) {
        const fixes = people.get(fix.device_id)
        if (fixes === undefined) people.set(fix.device_id, [fix])
        else fixes.push(fix)
      }
      const result: NormalizedTrackingPosition[] = []
      for (const [deviceId, fixes] of people) for (const fix of devices.get(deviceId)?.line(fixes) ?? fixes) result.push(fix)
      drawn.set(breadcrumbs, result)
      return result
    },
    moments: deviceId => devices.get(deviceId)?.removed.times,
  }
}

/** The first place in an ordered list holding at least this value. */
function findFirst(values: Float64Array, value: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (values[middle]! < value) low = middle + 1
    else high = middle
  }
  return low
}

/** Whether this exact fix was removed. */
function isRemoved({ times, xy }: DeviceState, ms: number, fix: NormalizedTrackingPosition): boolean {
  for (let at = findFirst(times, ms); times[at] === ms; at += 1) {
    if (xy[at * 2] === fix.lon && xy[at * 2 + 1] === fix.lat) return true
  }
  return false
}

/**
 * Works out one person's line. Storage chose the best line through every fix it
 * held. The live trail adds only fixes storage had not seen, matched by exact
 * identity: a time alone cannot tell a late fix from one already considered.
 * Remembers the last answer and nothing older.
 */
function createLine(removed: DeviceState, includesAt: IncludesAt | undefined): (fixes: Breadcrumbs) => Breadcrumbs {
  const { deviceId, trail, times } = removed
  let stored: readonly Point[] | null = null
  // Held only while the live trail holds the fix itself.
  const considered = new WeakMap<NormalizedTrackingPosition, boolean>()
  let last: { readonly added: readonly Point[]; readonly line: Breadcrumbs } | null = null

  const isConsidered = (fix: NormalizedTrackingPosition, ms: number): boolean => {
    let answer = considered.get(fix)
    if (answer === undefined) {
      const hash = trail === null ? 0 : hashFix(fix.id, ms, fix.lon, fix.lat)
      answer = (trail !== null && trail.known[findFirst(trail.known, hash)] === hash) || isRemoved(removed, ms, fix)
      considered.set(fix, answer)
    }
    return answer
  }

  return fixes => {
    const added: Point[] = []
    let previousMs = -Infinity
    for (const fix of fixes) {
      const ms = Date.parse(fix.timestamp)
      if (!isConsidered(fix, ms)) {
        // The live trail was thinned with the removed fixes in it. A jump it
        // reports across one is not a break between the fixes still drawn.
        const crossed = fix.trail_jump_before !== undefined && times[findFirst(times, previousMs)]! <= ms
        added.push({ ms, fix: crossed ? withJump(fix, undefined) : fix })
      }
      previousMs = ms
    }
    if (last !== null && last.added.length === added.length && added.every(({ fix }, index) => fix === last!.added[index]!.fix)) return last.line
    stored ??= trail === null ? [] : readStoredTrail(deviceId, trail, includesAt)
    const line = thin(merge(stored, added), times).map(point => point.fix)
    last = { added, line }
    return line
  }
}

/** Puts fixes storage had not seen into its line. A corrected fix leaves the place it was first given. */
function merge(stored: readonly Point[], added: readonly Point[]): Point[] {
  if (added.length === 0) return [...stored]
  const corrected = new Set(added.map(({ fix }) => hashSourceId(fix.id)))
  corrected.delete(0)
  const points = [...stored.filter(point => !corrected.has(point.sourceHash ?? 0)), ...added].sort((a, b) => a.ms - b.ms)
  // Storage marks a jump somewhere before this fix. A late fix splits that
  // interval, and either half may hold the jump, so neither is joined.
  for (let index = points.length - 2; index >= 0; index -= 1) {
    const { ms, fix, sourceHash } = points[index]!
    if (sourceHash === undefined && !fix.trail_jump_before && points[index + 1]!.fix.trail_jump_before && points[index + 1]!.sourceHash !== undefined) {
      points[index] = { ms, fix: withJump(fix, 'span') }
    }
  }
  return points
}

/** A copy of a fix for drawing, with the given mark before it. */
function withJump(fix: NormalizedTrackingPosition, jump: 'endpoint' | 'span' | undefined): NormalizedTrackingPosition {
  if (jump !== undefined) return { ...fix, trail_jump_before: jump }
  const copy: { -readonly [Key in keyof NormalizedTrackingPosition]: NormalizedTrackingPosition[Key] } = { ...fix }
  delete copy.trail_jump_before
  return copy
}

/** Holds one person's line to what the live map may draw, keeping the ends beside each removal. */
function thin(points: Point[], removedAt: Float64Array): Point[] {
  if (points.length <= MAX_BREADCRUMB_POSITIONS_PER_DEVICE) return points
  const { indices, cuts } = thinAroundRemoved(points.map(({ ms, fix }) => ({
    ms, lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy, trail_jump_before: fix.trail_jump_before,
    timestamp_source: fix.timestamp_source, fix_time_unverified: fix.fix_time_unverified, stretch: 0,
  })), removedAt, MAX_BREADCRUMB_POSITIONS_PER_DEVICE, MAX_THINNED_SPACING_MS)
  return indices.map(index => {
    const point = points[index]!
    const cut = cuts.get(index)
    return cut === undefined || point.fix.trail_jump_before ? point : { ms: point.ms, fix: withJump(point.fix, cut) }
  })
}

/** Turns the stored columns into fixes for drawing only. They are never markers, alerts or evidence. */
function readStoredTrail(deviceId: string, { times, xy, accuracy, jumps, sources }: BreadcrumbDrawnTrail, includesAt: IncludesAt | undefined): Point[] {
  const points: Point[] = []
  for (const [index, ms] of times.entries()) {
    const timestamp = new Date(ms).toISOString()
    if (includesAt !== undefined && !includesAt(deviceId, timestamp)) continue
    points.push({ ms, sourceHash: sources[index]!, fix: {
      id: '', device_id: deviceId, lon: xy[index * 2]!, lat: xy[index * 2 + 1]!, altitude: null, speed: null, battery: null,
      accuracy: Number.isNaN(accuracy[index]!) ? null : accuracy[index]!, timestamp, timestamp_source: 'fix',
      source: null, data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
      ...(jumps[index] ? { trail_jump_before: jumps[index] === 1 ? 'endpoint' as const : 'span' as const } : {}),
    } })
  }
  return points
}

/** Adds the removed moments to the mission's own line breaks. */
export function cutRemovedTrails(boundaries: TrailBoundaries, removed: RemovedTrails | null): TrailBoundaries {
  if (removed === null) return boundaries
  return Object.assign((deviceId: string) => boundaries(deviceId),
    { key: `${boundaries.key}|removed:${removed.key}`, removedAt: removed.moments })
}
