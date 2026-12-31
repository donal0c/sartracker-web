/** Select original fixes from a validated chronological device trail. */
export function selectTrailShape(
  points: readonly { readonly ms: number, readonly lat: number, readonly lon: number }[],
  limit: number,
  gapMs: number,
): { indices: number[], cuts: ReadonlyMap<number, 'endpoint' | 'span'>, geometryErrorBoundMetres: number | null }
