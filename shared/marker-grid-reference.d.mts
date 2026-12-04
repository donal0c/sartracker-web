type MarkerGridPosition = {
  readonly lat: number
  readonly lon: number
  readonly irish_grid_e: number
  readonly irish_grid_n: number
  readonly entered_irish_grid_ref?: string | null
}

export function normalizeMarkerGridReference(value: unknown): string | null
export function retainMarkerGridReference(
  input: MarkerGridPosition,
  existing: MarkerGridPosition | null | undefined,
): string | null
