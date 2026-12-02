import type { Drawing, MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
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
   * Resolves null once the layer for this drawing type is saved as shown, or
   * the reason it could not be. A new drawing is saved only after this, so it
   * never lands in a hidden layer [DON-406].
   */
  readonly ensureLayerShown?: (type: Drawing['type']) => Promise<string | null>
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
    setActiveTool: (tool) => {
      setActiveDrawingTool(state, tool)
      publishRuntime()
    },
    cancelActiveTool: () => {
      cancelActiveDrawingTool(state)
      publishRuntime()
    },
    appendSketchPoint: (lon, lat) => {
      appendDrawingSketchPoint(state, lon, lat)
      publishRuntime()
    },
    completeSketch: () => {
      completeDrawingSketch(state)
      publishRuntime()
    },
    beginDialogAtPoint: (tool, lon, lat) => {
      beginDrawingDialogAtPoint(state, tool, lon, lat)
      publishRuntime()
    },
    beginEdit: (drawingId) => {
      beginDrawingEdit(state, drawingId)
      publishRuntime()
    },
    updateDraft: (draft) => {
      updateDrawingDraft(state, draft)
      publishRuntime()
    },
    closeDialog: () => {
      closeDrawingDialog(state)
      publishRuntime()
    },
    saveDialog: async () => {
      if (state.activeMissionId === null || state.dialog === null) {
        return null
      }

      beginDrawingSave(state)
      publishRuntime()

      if (state.dialog.mode === 'create' && dependencies.ensureLayerShown !== undefined) {
        const dialog = state.dialog
        const missionId = state.activeMissionId
        const refusal = await dependencies.ensureLayerShown(dialog.draft.type)
        // The operator closed the dialog or the mission changed meanwhile: nothing to save.
        if (state.dialog !== dialog || state.activeMissionId !== missionId) return null
        if (refusal !== null) {
          // Kept, not discarded: the drawn shape and details stay in the dialog
          // so nothing typed during an incident is lost. The tool is cancelled so
          // map clicks stop adding points, and nothing is saved until the layer
          // can be shown.
          state.activeTool = 'select'
          state.sketch = null
          applyDrawingSaveFailure(state, `Not saved: ${refusal}. Your drawing and details are kept; press Save again to try once more, or Cancel.`)
          publishRuntime()
          return null
        }
      }

      try {
        const drawing = await dependencies.drawingStore.upsertDrawing(
          buildDrawingInput({
            missionId: state.activeMissionId,
            displayOrder: getNextDrawingDisplayOrder(state, state.dialog.draft.id),
            draft: state.dialog.draft,
          }),
        )

        applyDrawingSaveSuccess(state, drawing)
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        applyDrawingSaveFailure(state, toErrorMessage(runtimeError))
        publishRuntime()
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

      beginDrawingSave(state)
      publishRuntime()

      try {
        const drawing = await dependencies.drawingStore.upsertDrawing(
          buildMovedTextLabelDrawingInput(target, lon, lat),
        )

        applyDrawingSaveSuccess(state, drawing)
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

      beginDrawingDelete(state)
      publishRuntime()

      try {
        const didDelete = await dependencies.drawingStore.deleteDrawing(
          state.selectedDrawingId,
        )
        if (!didDelete) {
          state.saving = false
          publishRuntime()
          return false
        }

        applyDrawingDeleteSuccess(state)
        publishRuntime()
        return true
      } catch (runtimeError) {
        applyDrawingDeleteFailure(state, toErrorMessage(runtimeError))
        publishRuntime()
        throw runtimeError
      }
    },
    selectDrawing: (drawingId) => {
      selectDrawing(state, drawingId)
      publishRuntime()
    },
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
