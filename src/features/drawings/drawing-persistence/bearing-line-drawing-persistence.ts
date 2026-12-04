import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import {
  assertValidWgs84Coordinate,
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
  const { origin, distanceM, inputBearing, trueBearing, magneticBearing, declination } = validateBearingLineInputs(draft)
  const [endLon, endLat] = geodesicBearingEndpoint(
    origin[0],
    origin[1],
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
        [origin[0], origin[1]],
        [endLon, endLat],
      ],
    } satisfies GeoJSON.LineString),
    metadata_json: JSON.stringify({
      kind: 'bearing_line',
      trueBearing,
      inputBearingType: draft.inputBearingType,
      inputBearing,
      origin,
      magneticBearing: magneticBearing ?? undefined,
      declination,
    }),
    distance_m: distanceM,
    label: formatDrawingBearingLabel(distanceM, trueBearing, magneticBearing),
  }
}

/** Uses the same retained-input and plotting rules for the editor and persistence. */
export function getBearingLineSaveError(draft: BearingLineDrawingDraft, original?: Drawing): string | null {
  if (original !== undefined && bearingLineHasSameInputs(draft, original)) return null
  try {
    validateBearingLineInputs(draft)
    return null
  } catch (error) {
    if (error instanceof RangeError) return error.message
    throw error
  }
}

/** Validates the information needed to construct a new bearing line. */
function validateBearingLineInputs(draft: BearingLineDrawingDraft) {
  const origin = draft.origin
  if (origin === null) throw new DrawingInputValidationError('The original bearing input is unavailable.')
  assertValidWgs84Coordinate(origin[0], origin[1], 'Bearing line origin')
  const inputBearing = parseRequiredBearing(draft.inputBearing, 'Bearing')
  const distanceM = parseRequiredPositiveNumber(draft.distanceM, 'Distance')
  const { trueBearing, magneticBearing, declination } = resolveDrawingBearings(
    origin, draft.observationDate, draft.inputBearingType, inputBearing,
  )
  if (trueBearing === null) throw new DrawingInputValidationError(describeDeclination(declination))
  return { origin, distanceM, inputBearing, trueBearing, magneticBearing, declination }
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
    observationDate: readRecordedDeclination('bearing_line', metadata)?.observationDate ?? '',
  }
}

/** Allows text-only edits without recalculating the recorded bearing. */
export function bearingLineHasSameInputs(draft: BearingLineDrawingDraft, original: Drawing): boolean {
  if (draft.id !== original.id || original.type !== 'bearing_line') return false
  const saved = createBearingLineDraftFromDrawing(original)
  return draft.origin?.[0] === saved.origin?.[0] && draft.origin?.[1] === saved.origin?.[1]
    && draft.inputBearingType === saved.inputBearingType
    && sameNumberInput(draft.inputBearing, saved.inputBearing)
    && sameNumberInput(draft.distanceM, saved.distanceM)
    && draft.observationDate === saved.observationDate
}

/** Treats formatting-only edits as identical without treating a blank input as zero. */
function sameNumberInput(current: string, saved: string): boolean {
  if (current === saved) return true
  const recorded = Number(saved)
  return current.trim() !== '' && saved.trim() !== '' && Number.isFinite(recorded) && Number(current) === recorded
}
