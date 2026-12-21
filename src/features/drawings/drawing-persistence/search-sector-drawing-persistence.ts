import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { geodesicSectorPoints, MAX_GEODESIC_DISTANCE_M } from '../drawing-math'
import type { SearchSectorDrawingDraft } from '../drawing-types'
import {
  assertValidName,
  normalizeOptionalText,
  parsePersistedDrawing,
  recordedCenter,
  parseRequiredBearing,
  parseRequiredPositiveNumber,
  toMutableCoordinate,
} from './shared'

/**
 * Builds the persisted payload for a search-sector drawing draft.
 */
export function buildSearchSectorDrawingInput(
  missionId: string,
  displayOrder: number,
  draft: SearchSectorDrawingDraft,
) {
  assertValidName(draft.name)
  const { center } = draft
  if (center === null) throw new RangeError('The original centre is unavailable. Draw a new shape.')
  if (draft.textOnly) throw new RangeError('The saved shape settings cannot be used. Draw a new shape.')
  const startBearing = parseRequiredBearing(draft.startBearing, 'Start bearing')
  const endBearing = parseRequiredBearing(draft.endBearing, 'End bearing')
  const radiusM = parseRequiredPositiveNumber(draft.radiusM, 'Radius')
  const points = geodesicSectorPoints(
    center[0],
    center[1],
    startBearing,
    endBearing,
    radiusM,
  )

  return {
    id: draft.id,
    mission_id: missionId,
    type: 'search_sector' as const,
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
    display_order: displayOrder,
    geometry_json: JSON.stringify({
      type: 'Polygon',
      coordinates: [points.map(toMutableCoordinate)],
    } satisfies GeoJSON.Polygon),
    metadata_json: JSON.stringify({
      kind: 'search_sector',
      center,
      startBearing,
      endBearing,
      radiusM,
    }),
    label: draft.name.trim(),
  }
}

/**
 * Creates an editable search-sector draft from a persisted drawing.
 */
export function createSearchSectorDraftFromDrawing(
  drawing: Drawing,
): SearchSectorDrawingDraft {
  const parsed = parsePersistedDrawing(drawing)
  const metadata = parsed.metadata?.kind === 'search_sector' ? parsed.metadata : null
  const center = recordedCenter(metadata?.center)
  const complete = center !== null && metadata !== null
    && [metadata.startBearing, metadata.endBearing].every(value => Number.isFinite(value) && value >= 0 && value <= 360)
    && Number.isFinite(metadata.radiusM) && metadata.radiusM > 0 && metadata.radiusM <= MAX_GEODESIC_DISTANCE_M

  return {
    id: parsed.id,
    type: 'search_sector',
    name: parsed.name,
    description: parsed.description ?? '',
    center,
    textOnly: !complete,
    startBearing: complete ? String(metadata.startBearing) : '',
    endBearing: complete ? String(metadata.endBearing) : '',
    radiusM: complete ? String(metadata.radiusM) : '',
  }
}
