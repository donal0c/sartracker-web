import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { geodesicBearing, geodesicDistance } from '../drawing-math'
import type { LineDrawingDraft } from '../drawing-types'
import { formatDrawingBearingLabel, readRecordedDeclination, resolveDrawingBearings } from '../drawing-bearings'
import {
  assertValidName,
  normalizeOptionalText,
  parsePersistedDrawing,
  toLonLat,
  toMutableCoordinate,
} from './shared'

/**
 * Builds the persisted payload for a line drawing draft.
 */
export function buildLineDrawingInput(
  missionId: string,
  displayOrder: number,
  draft: LineDrawingDraft,
) {
  assertValidName(draft.name)
  const coordinates = draft.points.map(toMutableCoordinate)
  const distanceM = totalDistance(draft.points)
  const trueBearing = lineEndpointBearing(draft.points)
  const { magneticBearing, declination } = resolveDrawingBearings(draft.points[0]!, draft.observationDate, 'true', trueBearing)

  return {
    id: draft.id,
    mission_id: missionId,
    type: 'line' as const,
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
    display_order: displayOrder,
    geometry_json: JSON.stringify({
      type: 'LineString',
      coordinates,
    } satisfies GeoJSON.LineString),
    metadata_json: JSON.stringify({
      kind: 'line',
      distanceM,
      trueBearing,
      magneticBearing: magneticBearing ?? undefined,
      declination,
    }),
    distance_m: distanceM,
    label: formatDrawingBearingLabel(distanceM, trueBearing, magneticBearing),
  }
}

/**
 * Creates an editable line draft from a persisted drawing.
 */
export function createLineDraftFromDrawing(drawing: Drawing): LineDrawingDraft {
  const parsed = parsePersistedDrawing(drawing)
  const geometry = parsed.parsedGeometry as GeoJSON.LineString

  return {
    id: parsed.id,
    type: 'line',
    name: parsed.name,
    description: parsed.description ?? '',
    points: geometry.coordinates.map((coordinate) => toLonLat(coordinate)),
    observationDate: readRecordedDeclination('line', parsed.metadata)?.observationDate ?? '',
  }
}

function totalDistance(points: readonly (readonly [number, number])[]): number {
  if (points.length < 2) {
    throw new Error('Lines require at least two points.')
  }

  let distance = 0
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!
    const next = points[index]!
    distance += geodesicDistance(previous[0], previous[1], next[0], next[1])
  }

  return distance
}

function lineEndpointBearing(points: readonly (readonly [number, number])[]): number {
  const first = points[0]
  const last = points.at(-1)
  if (first === undefined || last === undefined || first === last) {
    throw new Error('Lines require distinct start and end points.')
  }

  const bearing = geodesicBearing(first[0], first[1], last[0], last[1])
  if (bearing === null) {
    throw new Error('Lines require distinct start and end points.')
  }

  return bearing
}

/** Preserves saved geometry and the recorded label through descriptive edits. */
export function lineHasSameInputs(draft: LineDrawingDraft, original: Drawing): boolean {
  const saved = createLineDraftFromDrawing(original)
  return draft.observationDate === saved.observationDate
    && draft.points.length === saved.points.length
    && draft.points.every(([lon, lat], index) => lon === saved.points[index]?.[0] && lat === saved.points[index]?.[1])
}
