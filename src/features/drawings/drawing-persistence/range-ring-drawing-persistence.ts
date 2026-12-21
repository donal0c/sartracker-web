import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { formatDistance, geodesicCirclePoints, MAX_GEODESIC_DISTANCE_M } from '../drawing-math'
import {
  LPB_CATEGORIES,
  LPB_PERCENTILE_ORDER,
  LPB_RING_COLORS,
  type LpbCategoryId,
} from '../lpb-data'
import {
  MAX_MANUAL_RANGE_RING_COUNT,
  type DrawingMetadata,
  type RangeRingDrawingDraft,
} from '../drawing-types'
import {
  assertValidName,
  normalizeOptionalText,
  parsePersistedDrawing,
  recordedCenter,
  parseRequiredPositiveInteger,
  parseRequiredPositiveNumber,
  toMutableCoordinate,
} from './shared'

/**
 * Builds the persisted payload for a range-ring drawing draft.
 */
export function buildRangeRingDrawingInput(
  missionId: string,
  displayOrder: number,
  draft: RangeRingDrawingDraft,
) {
  assertValidName(draft.name)
  const { center } = draft
  if (center === null) throw new RangeError('The original centre is unavailable. Draw a new shape.')
  if (draft.textOnly || draft.mode === null || draft.lpbCategory === null) {
    throw new RangeError('The saved shape settings cannot be used. Draw a new shape.')
  }
  const ringSpec =
    draft.mode === 'lpb'
      ? buildLpbRingSpec(draft.lpbCategory)
      : buildManualRingSpec(draft.manualRadiusM, draft.manualRingCount)
  const coordinates = ringSpec.radiiM.map((radiusM) => [
    geodesicCirclePoints(center[0], center[1], radiusM).map(toMutableCoordinate),
  ])

  return {
    id: draft.id,
    mission_id: missionId,
    type: 'range_ring' as const,
    name: draft.name.trim(),
    description: normalizeOptionalText(draft.description),
    display_order: displayOrder,
    geometry_json: JSON.stringify({
      type: 'MultiPolygon',
      coordinates,
    } satisfies GeoJSON.MultiPolygon),
    metadata_json: JSON.stringify({
      kind: 'range_ring',
      mode: draft.mode,
      radiiM: ringSpec.radiiM,
      colors: ringSpec.colors,
      labels: ringSpec.labels,
      center,
      lpbCategory: draft.mode === 'lpb' ? draft.lpbCategory : null,
    }),
    label: draft.name.trim(),
  }
}

/**
 * Creates an editable range-ring draft from a persisted drawing.
 */
export function createRangeRingDraftFromDrawing(
  drawing: Drawing,
): RangeRingDrawingDraft {
  const parsed = parsePersistedDrawing(drawing)
  const metadata = parsed.metadata?.kind === 'range_ring' ? parsed.metadata : null
  const center = recordedCenter(metadata?.center)
  const complete = center !== null && metadata !== null && hasRecordedRingInputs(metadata)

  return {
    id: parsed.id,
    type: 'range_ring',
    name: parsed.name,
    description: parsed.description ?? '',
    center,
    textOnly: !complete,
    mode: complete ? metadata.mode : null,
    manualRadiusM: complete ? String(metadata.radiiM[0]) : '',
    manualRingCount: complete ? String(metadata.radiiM.length) : '',
    // Hiker is only the initial selection when switching a custom ring to LPB.
    lpbCategory: complete ? (metadata.mode === 'manual' ? 'hiker' : metadata.lpbCategory) : null,
  }
}

/** Only offer editable settings that represent the recorded radii and LPB percentiles. */
function hasRecordedRingInputs(metadata: Extract<DrawingMetadata, { kind: 'range_ring' }>): boolean {
  const { mode, radiiM, lpbCategory, labels, colors } = metadata
  if (!Array.isArray(radiiM) || !radiiM.length || radiiM.length > MAX_MANUAL_RANGE_RING_COUNT
    || !radiiM.every(radius => Number.isFinite(radius) && radius > 0 && radius <= MAX_GEODESIC_DISTANCE_M)) return false
  if (mode === 'manual') return radiiM.every((radius, index) => radius === radiiM[0]! * (index + 1))
  if (mode !== 'lpb' || typeof lpbCategory !== 'string' || !Object.hasOwn(LPB_CATEGORIES, lpbCategory)) return false
  const template = buildLpbRingSpec(lpbCategory)
  return radiiM.length === template.radiiM.length && radiiM.every((radius, index) => radius === template.radiiM[index])
    && Array.isArray(labels) && labels.length === template.labels.length && labels.every((label, index) => label === template.labels[index])
    && Array.isArray(colors) && colors.length === template.colors.length && colors.every((color, index) => color === template.colors[index])
}

function buildManualRingSpec(radiusInput: string, countInput: string) {
  const radiusM = parseRequiredPositiveNumber(radiusInput, 'Radius')
  const ringCount = parseRequiredPositiveInteger(countInput, 'Ring count')
  if (ringCount > MAX_MANUAL_RANGE_RING_COUNT) {
    throw new RangeError(
      `Ring count must be at most ${MAX_MANUAL_RANGE_RING_COUNT}.`,
    )
  }
  const radiiM = Array.from({ length: ringCount }, (_, index) => radiusM * (index + 1))

  return {
    radiiM,
    colors: radiiM.map(() => '#38BDF8'),
    labels: radiiM.map((distance) => formatDistance(distance)),
  }
}

function buildLpbRingSpec(categoryId: LpbCategoryId) {
  const category = LPB_CATEGORIES[categoryId]
  return {
    radiiM: LPB_PERCENTILE_ORDER.map((percentile) => category.distances[percentile]),
    colors: LPB_PERCENTILE_ORDER.map((percentile) => LPB_RING_COLORS[percentile]),
    labels: LPB_PERCENTILE_ORDER.map((percentile) => `${percentile.slice(1)}%`),
  }
}
