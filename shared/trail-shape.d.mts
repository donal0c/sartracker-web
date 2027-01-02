type TrailPoint = {
  readonly ms: number, readonly lat: number, readonly lon: number,
  readonly accuracy: number | null, readonly trail_jump_before?: 'endpoint' | 'span' | undefined,
  readonly timestamp_source?: 'fix' | 'device' | 'server' | undefined,
  readonly fix_time_unverified?: boolean | undefined,
}
type TrailShape = { indices: number[], cuts: ReadonlyMap<number, 'endpoint' | 'span'>, geometryErrorBoundMetres: number | null }
/** Select original fixes from a validated chronological device trail. */
export function selectTrailShape(points: readonly TrailPoint[], limit: number, gapMs: number): TrailShape
/** Thins a trail without losing the ends beside any removed fix. */
export function thinAroundRemoved(
  points: readonly (TrailPoint & { stretch: number })[],
  removedAt: ArrayLike<number>,
  limit: number,
  gapMs: number,
): TrailShape
