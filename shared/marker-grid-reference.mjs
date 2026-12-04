const MARKER_GRID_REFERENCE_MAX_LENGTH = 13

/** Validates the canonical, equal-precision form sent by a marker writer. */
export function normalizeMarkerGridReference(value) {
  if (value === undefined || value === null) return null
  const match = typeof value === 'string' && value.length <= MARKER_GRID_REFERENCE_MAX_LENGTH
    ? /^([A-HJ-Z]) (\d{1,5}) (\d{1,5})$/u.exec(value)
    : null
  if (!match || match[0] !== value || match[2].length !== match[3].length) {
    throw new Error('Marker entered Irish Grid reference is invalid.')
  }
  return value
}

/** Keeps observed provenance for a new marker or an edit at the original position. */
export function retainMarkerGridReference(input, existing) {
  if (existing === undefined || existing === null) return input.entered_irish_grid_ref ?? null
  const samePosition = input.lat === existing.lat && input.lon === existing.lon
    && input.irish_grid_e === existing.irish_grid_e && input.irish_grid_n === existing.irish_grid_n
  return samePosition ? existing.entered_irish_grid_ref ?? null : null
}
