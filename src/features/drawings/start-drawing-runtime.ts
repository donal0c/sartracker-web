import type { Drawing, MissionStore, UpsertDrawingInput } from '../../infrastructure/mission-store/tauri-mission-store'
import { buildDrawingInput } from './drawing-builders'
import { buildMovedTextLabelDrawingInput } from './drawing-persistence/text-label-drawing-persistence'
import {
  appendDrawingSketchPoint,
  beginDrawingDialogAtPoint,
  beginDrawingEdit,
  cancelActiveDrawingTool,
  closeDrawingDialog,
  createDrawingRuntimeMutableState,
  completeDrawingSketch,
  selectDrawing,
  setActiveDrawingTool,
  snapshotDrawingRuntimeState,
  updateDrawingDraft,
} from './drawing-runtime-editor'
import {
  applyDrawingDeleteFailure,
  applyDrawingDeleteSuccess,
  applyDrawingMissionRefreshFailure,
  applyDrawingMissionRefreshSuccess,
  applyDrawingSaveFailure,
  applyDrawingSaveSuccess,
  beginDrawingDelete,
  beginDrawingMissionRefresh,
  beginDrawingSave,
  getNextDrawingDisplayOrder,
} from './drawing-runtime-session'
import type { DrawingRuntimeState } from './drawing-store'
import type { DrawingDraft, DrawingTool } from './drawing-types'
import { assertValidWgs84Coordinate } from './drawing-math'
import { DrawingInputValidationError } from './drawing-persistence/shared'

type DrawingStoreBoundary = Pick<
  MissionStore,
  'listDrawings' | 'upsertDrawing' | 'deleteDrawing'
>

type StartDrawingRuntimeDependencies = {
  readonly drawingStore: DrawingStoreBoundary
  readonly applyRuntime: (runtime: DrawingRuntimeState) => void
  /**
   * Saves a new drawing and shows its layer as one store transaction, so a new
   * drawing never lands in a hidden layer and the runtime never orders a
   * reveal before a save [DON-406]. Edits use `drawingStore.upsertDrawing`.
   */
  readonly saveNewDrawing: (input: UpsertDrawingInput) => Promise<Drawing>
  /**
   * Shows a failure whose dialog is no longer open (an edit or retire that
   * failed after the operator moved on), so it is never silent and never
   * lands in another drawing's dialog. A failed new drawing is reported by
   * `saveNewDrawing` itself.
   */
  readonly reportFailure?: (missionId: string, message: string) => void
}

export type DrawingRuntimeController = {
  readonly refreshMission: (missionId: string | null) => Promise<void>
  readonly setActiveTool: (tool: DrawingTool) => void
  readonly cancelActiveTool: () => void
  readonly appendSketchPoint: (lon: number, lat: number) => void
  readonly completeSketch: () => void
  readonly beginDialogAtPoint: (
    tool: Extract<DrawingTool, 'range_ring' | 'bearing_line' | 'search_sector' | 'text_label'>,
    lon: number,
    lat: number,
  ) => void
  readonly beginEdit: (drawingId: string) => void
  readonly updateDraft: (draft: DrawingDraft | ((current: DrawingDraft) => DrawingDraft)) => void
  readonly closeDialog: () => void
  readonly saveDialog: () => Promise<Drawing | null>
  readonly moveTextLabel: (drawingId: string, lon: number, lat: number) => Promise<Drawing | null>
  readonly deleteSelectedDrawing: () => Promise<boolean>
  readonly selectDrawing: (drawingId: string | null) => void
}

/**
 * Starts the drawing runtime controller used by the map, dialog, and mission bridges.
 */
export async function startDrawingRuntime(
  dependencies: StartDrawingRuntimeDependencies,
): Promise<DrawingRuntimeController> {
  const state = createDrawingRuntimeMutableState()

  publishRuntime()

  return {
    refreshMission: async (missionId) => {
      beginDrawingMissionRefresh(state, missionId)
      publishRuntime()

      if (missionId === null) {
        return
      }

      try {
        applyDrawingMissionRefreshSuccess(
          state,
          await dependencies.drawingStore.listDrawings(missionId),
        )
        publishRuntime()
      } catch (runtimeError) {
        applyDrawingMissionRefreshFailure(state, toErrorMessage(runtimeError))
        publishRuntime()
        throw runtimeError
      }
    },
    setActiveTool: (tool) => edit(() => setActiveDrawingTool(state, tool)),
    cancelActiveTool: () => edit(() => cancelActiveDrawingTool(state)),
    appendSketchPoint: (lon, lat) => edit(() => appendDrawingSketchPoint(state, lon, lat)),
    completeSketch: () => edit(() => completeDrawingSketch(state)),
    beginDialogAtPoint: (tool, lon, lat) => edit(() => beginDrawingDialogAtPoint(state, tool, lon, lat)),
    beginEdit: (drawingId) => edit(() => beginDrawingEdit(state, drawingId)),
    updateDraft: (draft) => edit(() => updateDrawingDraft(state, draft)),
    closeDialog: () => edit(() => closeDrawingDialog(state)),
    saveDialog: async () => {
      if (state.activeMissionId === null || state.dialog === null || state.saving) {
        return null
      }

      // This save belongs to this mission and this dialog. Its answer may
      // only touch them: by then the operator may have closed the dialog and
      // opened another drawing, or changed mission [DON-406].
      const missionId = state.activeMissionId
      const dialog = state.dialog
      let savedName = 'a drawing'
      beginDrawingSave(state)
      publishRuntime()

      try {
        const input = buildDrawingInput({
          missionId,
          displayOrder: getNextDrawingDisplayOrder(state, dialog.draft.id),
          draft: dialog.draft,
        })
        savedName = `"${input.name}"`
        const drawing = dialog.mode === 'create'
          ? await dependencies.saveNewDrawing(input)
          : await dependencies.drawingStore.upsertDrawing(input)
        if (state.activeMissionId !== missionId) return null

        applyDrawingSaveSuccess(state, drawing, dialog)
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        if (state.activeMissionId !== missionId) return null
        // Nothing was saved. If its dialog is still open, the drawn shape and
        // details stay there with the reason and Save works again. If it was
        // closed, no other dialog is told: the shared note names the drawing.
        if (state.dialog === dialog) {
          applyDrawingSaveFailure(state, dialog.mode === 'create' && !isExpectedDrawingValidationError(runtimeError)
            ? `Not saved (${toErrorMessage(runtimeError)}). Your drawing and details are kept; press Save to try again, or Cancel.`
            : toErrorMessage(runtimeError))
          publishRuntime()
        } else if (dialog.mode !== 'create') {
          dependencies.reportFailure?.(missionId, `The change to ${savedName} could not be saved (${toErrorMessage(runtimeError)}). Nothing was changed.`)
        }
        if (isExpectedDrawingValidationError(runtimeError)) {
          return null
        }
        throw runtimeError
      }
    },
    moveTextLabel: async (drawingId, lon, lat) => {
      if (state.activeMissionId === null) {
        return null
      }

      try {
        assertValidWgs84Coordinate(lon, lat, 'text label point')
      } catch (runtimeError) {
        state.error = toErrorMessage(runtimeError)
        publishRuntime()
        return null
      }

      const target = state.drawings.find((candidate) => candidate.id === drawingId)
      if (target === undefined || target.type !== 'text_label') {
        return null
      }

      const dialogAtStart = state.dialog
      beginDrawingSave(state)
      publishRuntime()

      try {
        const drawing = await dependencies.drawingStore.upsertDrawing(
          buildMovedTextLabelDrawingInput(target, lon, lat),
        )

        applyDrawingSaveSuccess(state, drawing, dialogAtStart)
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        applyDrawingSaveFailure(state, toErrorMessage(runtimeError))
        publishRuntime()
        throw runtimeError
      }
    },
    deleteSelectedDrawing: async () => {
      if (state.selectedDrawingId === null || state.saving) {
        return false
      }

      // The answer may only touch the drawing and dialog it was asked for [DON-406].
      const missionId = state.activeMissionId
      const drawingId = state.selectedDrawingId
      const dialog = state.dialog
      beginDrawingDelete(state)
      publishRuntime()

      try {
        const didDelete = await dependencies.drawingStore.deleteDrawing(drawingId)
        if (state.activeMissionId !== missionId) return didDelete
        if (!didDelete) {
          if (state.dialog === dialog) state.saving = false
          publishRuntime()
          return false
        }

        applyDrawingDeleteSuccess(state, drawingId, dialog)
        publishRuntime()
        return true
      } catch (runtimeError) {
        if (state.activeMissionId === missionId && state.dialog === dialog) {
          applyDrawingDeleteFailure(state, toErrorMessage(runtimeError))
          publishRuntime()
        } else if (missionId !== null) {
          dependencies.reportFailure?.(missionId, `The drawing could not be retired (${toErrorMessage(runtimeError)}). Nothing was changed.`)
        }
        throw runtimeError
      }
    },
    selectDrawing: (drawingId) => {
      selectDrawing(state, drawingId)
      publishRuntime()
    },
  }

  /**
   * Runs one editor step and publishes. "Saving" describes the open dialog:
   * when a step closes it or opens another, the new state is not saving, so a
   * drawing opened while an earlier one is still being saved takes edits and
   * can be saved itself. The earlier save's answer finds its dialog gone and
   * leaves this one alone [DON-406].
   */
  function edit(step: () => void): void {
    const dialogBefore = state.dialog
    step()
    if (state.dialog !== dialogBefore) state.saving = false
    publishRuntime()
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(snapshotDrawingRuntimeState(state))
  }
}

/**
 * Converts an unknown runtime error into an operator-visible message.
 */
function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message
  }

  return 'Drawing operation failed.'
}

function isExpectedDrawingValidationError(error: unknown): boolean {
  return error instanceof DrawingInputValidationError
}
