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
   * Records that one drawing change (one dialog's save, one drawing's retire,
   * one label's move) failed, under a key for that change alone, so it is
   * never silent and never lands in another drawing's dialog [DON-406].
   */
  readonly reportFailure?: (missionId: string, key: string, message: string) => void
  /** Removes the failure recorded under one key: that same change has now succeeded, or its dialog was closed. */
  readonly clearFailure?: (key: string) => void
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
  // Every save, retire and label move is its own request, and its reply may
  // change only what that request asked for [DON-406]. `owner` is the request
  // the open dialog (or, with none open, the selection) is waiting on: only
  // that reply may release it. Closing the dialog or opening another starts a
  // new session, which no earlier reply owns.
  let lastRequestId = 0
  let dialogSession = 0
  let owner: number | null = null
  const retiring = new Set<string>()

  publishRuntime()

  return {
    refreshMission: async (missionId) => {
      endDialogSession()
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
    // Editing the draft keeps the session: it is still the same dialog.
    updateDraft: (draft) => {
      updateDrawingDraft(state, draft)
      publishRuntime()
    },
    closeDialog: () => edit(() => closeDrawingDialog(state)),
    saveDialog: async () => {
      if (state.activeMissionId === null || state.dialog === null || owner !== null) {
        return null
      }

      const missionId = state.activeMissionId
      const dialog = state.dialog
      const requestId = ++lastRequestId
      const failureKey = `save:${dialogSession}`
      let savedName = 'a drawing'
      owner = requestId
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

        dependencies.clearFailure?.(failureKey)
        applyDrawingSaveSuccess(state, drawing, release(requestId))
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        if (state.activeMissionId !== missionId) return null
        const expected = isExpectedDrawingValidationError(runtimeError)
        const reason = toErrorMessage(runtimeError)
        if (!expected) {
          dependencies.reportFailure?.(missionId, failureKey, dialog.mode === 'create'
            ? `The new drawing ${savedName} could not be saved (${reason}). Nothing was changed.`
            : `The change to ${savedName} could not be saved (${reason}). Nothing was changed.`)
        }
        // Its own dialog, if still open, keeps the drawn shape and details
        // with the reason beside Save, and Save works again.
        if (release(requestId)) {
          applyDrawingSaveFailure(state, dialog.mode === 'create' && !expected
            ? `Not saved (${reason}). Your drawing and details are kept; press Save to try again, or Cancel.`
            : reason)
          publishRuntime()
        }
        if (expected) {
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

      // A move waits on nothing and holds nothing: its reply updates that
      // label in the list and never a dialog, its error or its Save.
      const missionId = state.activeMissionId
      const failureKey = `move:${drawingId}`
      try {
        const drawing = await dependencies.drawingStore.upsertDrawing(
          buildMovedTextLabelDrawingInput(target, lon, lat),
        )
        if (state.activeMissionId !== missionId) return null

        dependencies.clearFailure?.(failureKey)
        applyDrawingSaveSuccess(state, drawing, false)
        publishRuntime()
        return drawing
      } catch (runtimeError) {
        if (state.activeMissionId === missionId) {
          dependencies.reportFailure?.(missionId, failureKey, `The text label "${target.name}" could not be moved (${toErrorMessage(runtimeError)}). It is still where it was saved.`)
        }
        throw runtimeError
      }
    },
    deleteSelectedDrawing: async () => {
      const drawingId = state.selectedDrawingId
      if (drawingId === null || owner !== null || retiring.has(drawingId)) {
        return false
      }

      const missionId = state.activeMissionId
      const requestId = ++lastRequestId
      const failureKey = `retire:${drawingId}`
      const name = state.drawings.find((candidate) => candidate.id === drawingId)?.name ?? 'The drawing'
      owner = requestId
      retiring.add(drawingId)
      beginDrawingDelete(state)
      publishRuntime()

      try {
        const didDelete = await dependencies.drawingStore.deleteDrawing(drawingId)
        if (state.activeMissionId !== missionId) return didDelete
        if (!didDelete) {
          if (release(requestId)) state.saving = false
          publishRuntime()
          return false
        }

        dependencies.clearFailure?.(failureKey)
        applyDrawingDeleteSuccess(state, drawingId, release(requestId))
        publishRuntime()
        return true
      } catch (runtimeError) {
        if (state.activeMissionId === missionId) {
          if (release(requestId)) {
            applyDrawingDeleteFailure(state, toErrorMessage(runtimeError))
            publishRuntime()
          } else if (missionId !== null) {
            dependencies.reportFailure?.(missionId, failureKey, `"${name}" could not be retired (${toErrorMessage(runtimeError)}). Nothing was changed.`)
          }
        }
        throw runtimeError
      } finally {
        retiring.delete(drawingId)
      }
    },
    selectDrawing: (drawingId) => {
      selectDrawing(state, drawingId)
      publishRuntime()
    },
  }

  /**
   * Runs one editor step and publishes. A step that closes the dialog or
   * opens another ends the session: nothing is waiting any more, so a drawing
   * opened while an earlier one is still being saved takes edits and can be
   * saved itself, and the earlier reply finds it owns nothing [DON-406].
   */
  function edit(step: () => void): void {
    const dialogBefore = state.dialog
    step()
    if (state.dialog !== dialogBefore) endDialogSession()
    publishRuntime()
  }

  /** Ends the dialog session. A failure shown in that dialog has been seen, so its note goes with it. */
  function endDialogSession(): void {
    dependencies.clearFailure?.(`save:${dialogSession}`)
    dialogSession += 1
    owner = null
    state.saving = false
  }

  /** True, once, if this request is the one being waited on: it may then close or release the dialog. */
  function release(requestId: number): boolean {
    if (owner !== requestId) return false
    owner = null
    return true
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
