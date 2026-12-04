import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import {
  assertValidBearing,
  geodesicBearingEndpoint,
} from '../drawing-math'
import type { BearingLineDrawingDraft } from '../drawing-types'
import {
  describeDeclination,
  formatDrawingBearingLabel,
  readBearingLineInput,
  readRecordedDeclination,
  resolveDrawingBearings,
} from '../drawing-bearings'
import {
  assertValidName,
  DrawingInputValidationError,
  normalizeOptionalText,
  parsePersistedDrawing,
  parseRequiredBearing,
  parseRequiredPositiveNumber,
} from './shared'

/**
 * Builds the persisted payload for a bearing-line drawing draft.
 */
export function buildBearingLineDrawingInput(
  missionId: string,
  displayOrder: number,
  draft: BearingLineDrawingDraft,
) {
  assertValidName(draft.name)
  if (draft.origin === null) {
    throw new DrawingInputValidationError('The original bearing input is unavailable.')
  }
  const inputBearing = parseRequiredBearing(draft.inputBearing, 'Bearing')
  assertValidBearing(inputBearing, 'Bearing line input')
  const distanceM = parseRequiredPositiveNumber(draft.distanceM, 'Distance')
  const { trueBearing, magneticBearing, declination } = resolveDrawingBearings(
    draft.origin, draft.observationDate, draft.inputBearingType, inputBearing,
  )
  if (trueBearing === null) throw new DrawingInputValidationError(describeDeclination(declination))
  const [endLon, endLat] = geodesicBearingEndpoint(
    draft.origin[0],
    draft.origin[1],
    trueBearing,
    distanceM,
  )

  return {
    id: draft.id,
    mission_id: missionId,
    type: 'bearing_line' as const,
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
    display_order: displayOrder,
    geometry_json: JSON.stringify({
      type: 'LineString',
      coordinates: [
        [draft.origin[0], draft.origin[1]],
        [endLon, endLat],
      ],
    } satisfies GeoJSON.LineString),
    metadata_json: JSON.stringify({
      kind: 'bearing_line',
      trueBearing,
      inputBearingType: draft.inputBearingType,
      inputBearing,
      origin: draft.origin,
      magneticBearing: magneticBearing ?? undefined,
      declination,
    }),
    distance_m: distanceM,
    label: formatDrawingBearingLabel(distanceM, trueBearing, magneticBearing),
  }
}

/**
 * Creates an editable bearing-line draft from a persisted drawing.
 */
export function createBearingLineDraftFromDrawing(
  drawing: Drawing,
): BearingLineDrawingDraft {
  const parsed = parsePersistedDrawing(drawing)
  const metadata = readBearingLineInput(parsed.metadata)

  return {
    id: parsed.id,
    type: 'bearing_line',
    name: parsed.name,
    description: parsed.description ?? '',
    origin: metadata?.origin ?? null,
    inputBearingType: metadata?.inputBearingType ?? 'true',
    inputBearing: metadata?.inputBearing.toString() ?? '',
    distanceM: parsed.distance_m?.toString() ?? '',
    observationDate: readRecordedDeclination(metadata)?.observationDate ?? '',
  }
}

/** Allows text-only edits without recalculating the recorded bearing. */
export function bearingLineHasSameInputs(draft: BearingLineDrawingDraft, original: Drawing): boolean {
  const saved = createBearingLineDraftFromDrawing(original)
  return draft.origin?.[0] === saved.origin?.[0] && draft.origin?.[1] === saved.origin?.[1]
    && draft.inputBearingType === saved.inputBearingType
    && sameNumberInput(draft.inputBearing, saved.inputBearing)
    && sameNumberInput(draft.distanceM, saved.distanceM)
    && draft.observationDate === saved.observationDate
}

/** Treats formatting-only edits as identical without treating a blank input as zero. */
function sameNumberInput(current: string, saved: string): boolean {
  return current === saved || (current.trim() !== '' && saved.trim() !== '' && Number(current) === Number(saved))
}
