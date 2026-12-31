import type { Drawing } from '../../../infrastructure/mission-store/tauri-mission-store'
import { bearingLineHasSameInputs, buildBearingLineDrawingInput, createBearingLineDraftFromDrawing } from './bearing-line-drawing-persistence'
import { buildLineDrawingInput, createLineDraftFromDrawing, lineHasSameInputs } from './line-drawing-persistence'
import { buildRangeRingDrawingInput, createRangeRingDraftFromDrawing } from './range-ring-drawing-persistence'
import { buildSearchAreaDrawingInput, createSearchAreaDraftFromDrawing } from './search-area-drawing-persistence'
import { buildSearchSectorDrawingInput, createSearchSectorDraftFromDrawing } from './search-sector-drawing-persistence'
import {
  buildTextLabelDrawingInput,
  createTextLabelDraftFromDrawing,
} from './text-label-drawing-persistence'
import { SAVED_NOTES_LIMIT } from '../../../lib/saved-text-limit'
import {
  assertSavedTextFits,
  DrawingInputValidationError,
  editDrawingDescription,
  sameNumberInput,
  type BuildDrawingInputArgs,
  parsePersistedDrawing,
} from './shared'

/**
 * Builds a persisted drawing payload from an editable draft.
 */
export function buildDrawingInput({
  missionId,
  displayOrder,
  draft,
  original,
}: BuildDrawingInputArgs) {
  try {
    if (draft.type !== 'text_label') assertSavedTextFits('Description', draft.description, SAVED_NOTES_LIMIT)
    switch (draft.type) {
      case 'line':
        if (original?.type === 'line' && lineHasSameInputs(draft, original)) {
          return editDrawingDescription(original, draft)
        }
        return buildLineDrawingInput(missionId, displayOrder, draft)
      case 'search_area':
        return buildSearchAreaDrawingInput(missionId, displayOrder, draft, original)
      case 'range_ring':
        if (original?.type === 'range_ring' && original.id === draft.id) {
          const saved = createRangeRingDraftFromDrawing(original)
          if (draft.center?.[0] === saved.center?.[0] && draft.center?.[1] === saved.center?.[1] && draft.mode === saved.mode
            && (draft.mode === 'lpb' ? draft.lpbCategory === saved.lpbCategory
              : sameNumberInput(draft.manualRadiusM, saved.manualRadiusM)
                && sameNumberInput(draft.manualRingCount, saved.manualRingCount))) {
            return editDrawingDescription(original, draft)
          }
          if (saved.textOnly) throw new DrawingInputValidationError('The original centre or shape settings are unavailable. Draw a new shape.')
        }
        return buildRangeRingDrawingInput(missionId, displayOrder, draft)
      case 'bearing_line':
        if (original?.type === 'bearing_line' && bearingLineHasSameInputs(draft, original)) {
          return editDrawingDescription(original, draft)
        }
        return buildBearingLineDrawingInput(missionId, displayOrder, draft)
      case 'search_sector':
        if (original?.type === 'search_sector' && original.id === draft.id) {
          const saved = createSearchSectorDraftFromDrawing(original)
          if (draft.center?.[0] === saved.center?.[0] && draft.center?.[1] === saved.center?.[1]
            && sameNumberInput(draft.radiusM, saved.radiusM)
            && sameNumberInput(draft.startBearing, saved.startBearing)
            && sameNumberInput(draft.endBearing, saved.endBearing)) {
            return editDrawingDescription(original, draft)
          }
          if (saved.textOnly) throw new DrawingInputValidationError('The original centre or shape settings are unavailable. Draw a new shape.')
        }
        return buildSearchSectorDrawingInput(missionId, displayOrder, draft)
      case 'text_label':
        return buildTextLabelDrawingInput(missionId, displayOrder, draft)
    }
  } catch (error) {
    if (
      error instanceof DrawingInputValidationError ||
      error instanceof RangeError ||
      (error instanceof TypeError && error.message.includes('must be a number'))
    ) {
      throw new DrawingInputValidationError(error instanceof Error ? error.message : 'Invalid drawing input.')
    }

    throw error
  }
}

/**
 * Parses the stored geometry and metadata payloads for an editable drawing.
 */
export { parsePersistedDrawing }
export { bearingLineHasSameInputs, getBearingLineSaveError } from './bearing-line-drawing-persistence'
export { lineHasSameInputs }

/**
 * Creates an editable draft from a persisted drawing record.
 */
export function createDraftFromDrawing(drawing: Drawing) {
  switch (drawing.type) {
    case 'line':
      return createLineDraftFromDrawing(drawing)
    case 'search_area':
      return createSearchAreaDraftFromDrawing(drawing)
    case 'range_ring':
      return createRangeRingDraftFromDrawing(drawing)
    case 'bearing_line':
      return createBearingLineDraftFromDrawing(drawing)
    case 'search_sector':
      return createSearchSectorDraftFromDrawing(drawing)
    case 'text_label':
      return createTextLabelDraftFromDrawing(drawing)
    default:
      throw new Error(`Unsupported drawing type for editing: ${drawing.type}`)
  }
}
