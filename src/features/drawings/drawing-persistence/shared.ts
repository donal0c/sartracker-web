import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { assertValidWgs84Coordinate, MAX_GEODESIC_DISTANCE_M } from '../drawing-math'
import type { DrawingDraft, DrawingMetadata, PersistedDrawing } from '../drawing-types'
import type { LonLat } from '../drawing-math'
import { readLineMetadata } from '../drawing-bearings'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT } from '../../../lib/saved-text-limit'

const HEX_COLOR_PATTERN = /^#[0-9A-F]{6}$/i

/** Identifies malformed drawing input without swallowing infrastructure failures. */
export class DrawingInputValidationError extends RangeError {
  public constructor(message: string) {
    super(message)
    this.name = 'DrawingInputValidationError'
  }
}

export type BuildDrawingInputArgs = {
  readonly missionId: string
  readonly displayOrder: number
  readonly draft: DrawingDraft
  readonly original?: Drawing | undefined
}

/**
 * Parses the stored geometry and metadata payloads for an editable drawing.
 */
export function parsePersistedDrawing(drawing: Drawing): PersistedDrawing {
  return {
    ...drawing,
    parsedGeometry: JSON.parse(drawing.geometry_json) as GeoJSON.Geometry,
    metadata: drawing.type === 'line' || drawing.type === 'bearing_line' ? readLineMetadata(drawing)
      : drawing.metadata_json === null ? null : (JSON.parse(drawing.metadata_json) as DrawingMetadata),
  }
}

/** Keep missing or unusable centres distinct from a recorded [0, 0]. */
export function recordedCenter(value: unknown): LonLat | null {
  if (!Array.isArray(value) || value.length !== 2) return null
  try {
    return toLonLat(value)
  } catch {
    return null
  }
}

/** Treats formatting-only edits as identical without treating a blank input as zero. */
export function sameNumberInput(current: string, saved: string): boolean {
  if (current === saved) return true
  const recorded = Number(saved)
  return current.trim() !== '' && saved.trim() !== '' && Number.isFinite(recorded) && Number(current) === recorded
}

/** Keeps all stored drawing evidence and style for a non-geometric edit. */
export function editDrawingDescription(drawing: Drawing, draft: { readonly name: string; readonly description: string }) {
  assertValidName(draft.name)
  const { id, mission_id, type, color, width, distance_m, temporary_measure, label,
    display_order, geometry_json, metadata_json } = drawing
  return {
    id, mission_id, type, color, width, distance_m,
    // These tools use the name as the map label. Keep custom and measurement labels intact.
    label: (type === 'range_ring' || type === 'search_sector') && label === drawing.name ? draft.name.trim() : label,
    display_order, geometry_json, metadata_json,
    temporary_measure: temporary_measure === null ? null : Boolean(temporary_measure),
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
  }
}

/**
 * Validates that the drawing name is present and fits before persistence.
 */
export function assertValidName(name: string): void {
  if (name.trim() === '') {
    throw new DrawingInputValidationError('Drawing name is required.')
  }
  assertSavedTextFits('Name', name, SAVED_NAME_LIMIT)
}

/** Refuses text the save step would refuse, saying how far over it is [DON-478]. */
export function assertSavedTextFits(label: string, value: string, limit: number): void {
  const problem = describeSavedTextOverLimit(label, value.trim(), limit)
  if (problem !== null) throw new DrawingInputValidationError(problem)
}

/**
 * Normalizes optional text fields to the persisted null-or-trimmed-string contract.
 */
export function normalizeOptionalText(value: string): string | null {
  const normalized = value.trim()
  return normalized === '' ? null : normalized
}

/**
 * Normalizes optional numeric text fields to the persisted null-or-number contract.
 */
export function normalizeOptionalNumber(value: string): number | null {
  const normalized = value.trim()
  if (normalized === '') {
    return null
  }

  return Number(normalized)
}

/**
 * Parses a required positive numeric field for persistence.
 */
export function parseRequiredPositiveNumber(value: string, label: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_GEODESIC_DISTANCE_M) {
    throw new DrawingInputValidationError(
      `${label} must be greater than zero and no more than ${MAX_GEODESIC_DISTANCE_M} metres.`,
    )
  }

  return parsed
}

/**
 * Parses a required non-negative bearing field for persistence.
 */
export function parseRequiredBearing(value: string, label: string): number {
  if (value.trim() === '') {
    throw new RangeError(`${label} is required.`)
  }

  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 360) {
    throw new DrawingInputValidationError(`${label} must be between zero and 360 degrees.`)
  }

  return parsed
}

/**
 * Parses a required positive integer field for persistence.
 */
export function parseRequiredPositiveInteger(value: string, label: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new DrawingInputValidationError(`${label} must be a positive integer.`)
  }

  return parsed
}

/**
 * Normalizes six-digit hex colours before storing operator-facing map styles.
 */
export function normalizeHexColor(value: string, label: string = 'Colour'): string {
  const normalized = value.trim().toUpperCase()
  if (!HEX_COLOR_PATTERN.test(normalized)) {
    throw new Error(`${label} must be a valid 6-digit hex value.`)
  }

  return normalized
}

/**
 * Returns a mutable GeoJSON coordinate tuple from a readonly lon/lat pair.
 */
export function toMutableCoordinate([lon, lat]: LonLat): [number, number] {
  return [lon, lat]
}

/**
 * Returns a validated lon/lat pair from a persisted coordinate array.
 */
export function toLonLat(coordinate: readonly number[]): LonLat {
  const [lon, lat] = coordinate
  if (typeof lon !== 'number' || typeof lat !== 'number') {
    throw new Error('Invalid drawing geometry coordinate.')
  }

  assertValidWgs84Coordinate(lon, lat, 'persisted drawing geometry')

  return [lon, lat]
}
