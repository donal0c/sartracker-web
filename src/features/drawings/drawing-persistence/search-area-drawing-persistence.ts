import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { geodesicPolygonArea } from '../drawing-math'
import type { SearchAreaDrawingDraft } from '../drawing-types'
import {
  assertValidName,
  DrawingInputValidationError,
  editDrawingDescription,
  normalizeHexColor,
  normalizeOptionalText,
  parsePersistedDrawing,
  parseRequiredPositiveInteger,
  toLonLat,
  toMutableCoordinate,
} from './shared'

const PERCENT_PATTERN = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*%?$/

/**
 * Reads a typed probability: blank means none recorded, a trailing % is
 * accepted, and anything that is not a number from 0 to 100 is refused rather
 * than saved as blank [DON-490].
 */
function parseProbabilityPercent(value: string): number | null {
  const typed = value.trim()
  if (typed === '') return null
  const digits = PERCENT_PATTERN.exec(typed)?.[1]
  if (digits === undefined) {
    throw new DrawingInputValidationError(`POA % must be a number from 0 to 100, such as 80 or 80%. "${typed}" was not saved.`)
  }
  const percent = Number(digits)
  if (percent < 0 || percent > 100) {
    throw new DrawingInputValidationError(`POA % must be between 0 and 100. "${typed}" was not saved.`)
  }
  return percent
}

/**
 * Returns the probability to save. One the operator did not touch is kept as
 * stored, so an older area holding an impossible value can still take other
 * edits [DON-490].
 */
function resolveProbabilityPercent(draft: SearchAreaDrawingDraft, original: Drawing | undefined): number | null {
  if (original?.type === 'search_area' && original.id === draft.id
    && createSearchAreaDraftFromDrawing(original).poaPercent === draft.poaPercent) {
    const { metadata } = parsePersistedDrawing(original)
    return metadata?.kind === 'search_area' ? metadata.poaPercent ?? null : null
  }
  return parseProbabilityPercent(draft.poaPercent)
}

/**
 * Builds the persisted payload for a search-area drawing draft. `original` is
 * the saved drawing being edited, if any.
 */
export function buildSearchAreaDrawingInput(
  missionId: string,
  displayOrder: number,
  draft: SearchAreaDrawingDraft,
  original?: Drawing,
) {
  assertValidName(draft.name)
  const expected = { expected_day: draft.originalDays ?? null,
    ...(draft.dayRevision === undefined ? {} : { expected_day_revision: draft.dayRevision }) }
  // The form describes the outer ring only. A day correction must retain every
  // original ring, decimal, and any metadata unknown to this version.
  if (original?.type === 'search_area' && original.mission_id === missionId && original.id === draft.id) {
    const saved = createSearchAreaDraftFromDrawing(original)
    if (draft.dayLinks !== saved.dayLinks && (Object.keys(saved) as (keyof SearchAreaDrawingDraft)[])
      .every(key => key === 'dayLinks' || (key === 'points'
        ? JSON.stringify(draft.points) === JSON.stringify(saved.points) : draft[key] === saved[key]))) {
      return { ...editDrawingDescription(original, draft), search_day_ids_json: draft.dayLinks ?? null,
        ...expected }
    }
  }
  const ring = closeRing(draft.points)
  const areaSqM = geodesicPolygonArea(ring)
  const labelFontSize = parseRequiredPositiveInteger(draft.labelFontSize, 'Search area label size')
  const fillColor = normalizeHexColor(draft.fillColor, 'Search area fill colour')

  return {
    id: draft.id,
    mission_id: missionId,
    search_day_ids_json: draft.dayLinks ?? null,
    ...(draft.id === null ? {} : expected),
    type: 'search_area' as const,
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
    color: fillColor,
    display_order: displayOrder,
    geometry_json: JSON.stringify({
      type: 'Polygon',
      coordinates: [ring.map(toMutableCoordinate)],
    } satisfies GeoJSON.Polygon),
    metadata_json: JSON.stringify({
      kind: 'search_area',
      team: normalizeOptionalText(draft.team),
      status: draft.status,
      poaPercent: resolveProbabilityPercent(draft, original),
      terrain: normalizeOptionalText(draft.terrain),
      notes: normalizeOptionalText(draft.notes),
      areaSqM,
      labelFontSize,
      fillColor,
      showLabel: draft.showLabel,
    }),
    label: draft.showLabel ? draft.name.trim() : null,
  }
}

/**
 * Creates an editable search-area draft from a persisted drawing.
 */
export function createSearchAreaDraftFromDrawing(
  drawing: Drawing,
): SearchAreaDrawingDraft {
  const parsed = parsePersistedDrawing(drawing)
  const geometry = parsed.parsedGeometry as GeoJSON.Polygon
  const metadata = parsed.metadata?.kind === 'search_area' ? parsed.metadata : null
  const ring = geometry.coordinates[0] ?? []

  return {
    id: parsed.id,
    dayLinks: drawing.search_day_ids_json ?? null,
    originalDays: drawing.search_day_ids_json ?? null,
    ...(drawing.day_revision === undefined ? {} : { dayRevision: drawing.day_revision }),
    type: 'search_area',
    name: parsed.name,
    description: parsed.description ?? '',
    points: ring
      .slice(0, Math.max(0, ring.length - 1))
      .map((coordinate) => toLonLat(coordinate)),
    team: metadata?.team ?? '',
    status: metadata?.status ?? 'Planned',
    poaPercent: metadata?.poaPercent?.toString() ?? '',
    labelFontSize: (metadata?.labelFontSize ?? 12).toString(),
    fillColor: metadata?.fillColor ?? parsed.color ?? '#F43F5E',
    showLabel: metadata?.showLabel ?? parsed.label !== null,
    terrain: metadata?.terrain ?? '',
    notes: metadata?.notes ?? '',
  }
}

function closeRing(points: readonly (readonly [number, number])[]) {
  if (points.length < 3) {
    throw new Error('Search areas require at least three points.')
  }

  const first = points[0]!
  const last = points.at(-1) ?? first
  if (first[0] === last[0] && first[1] === last[1]) {
    return points
  }

  return [...points, first] as const
}
