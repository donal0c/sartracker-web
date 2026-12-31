/** Select original fixes from a validated chronological device trail. */
export function selectTrailShape(
  points: readonly {
    readonly ms: number, readonly lat: number, readonly lon: number,
    readonly accuracy: number | null, readonly trail_jump_before?: 'endpoint' | 'span' | undefined,
    readonly timestamp_source?: 'fix' | 'device' | 'server' | undefined,
    readonly fix_time_unverified?: boolean | undefined,
  }[],
  limit: number,
  gapMs: number,
): { indices: number[], cuts: ReadonlyMap<number, 'endpoint' | 'span'>, geometryErrorBoundMetres: number | null }
