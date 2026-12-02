import type { Drawing } from '../../infrastructure/mission-store/tauri-mission-store'
import {
  createDrawingRuntimeMutableState,
  snapshotDrawingRuntimeState,
  type DrawingRuntimeMutableState,
} from './drawing-runtime-state'

export { createDrawingRuntimeMutableState, snapshotDrawingRuntimeState }

/**
 * Resets editor state and enters mission-loading mode for the provided mission id.
 */
export function beginDrawingMissionRefresh(
  state: DrawingRuntimeMutableState,
  missionId: string | null,
): void {
  state.activeMissionId = missionId
  state.error = null
  // A save still in flight belongs to the mission being left, not this one [DON-406].
  state.saving = false
  state.dialog = null
  state.sketch = null
  state.selectedDrawingId = null

  if (missionId === null) {
    state.drawings = []
    state.loading = false
    return
  }

  state.loading = true
}

/**
 * Applies freshly loaded drawings for the active mission.
 */
export function applyDrawingMissionRefreshSuccess(
  state: DrawingRuntimeMutableState,
  drawings: readonly Drawing[],
): void {
  state.drawings = drawings
  state.loading = false
  state.error = null
}

/**
 * Applies a mission refresh failure and clears stale drawing state.
 */
export function applyDrawingMissionRefreshFailure(
  state: DrawingRuntimeMutableState,
  error: string,
): void {
  state.drawings = []
  state.loading = false
  state.error = error
}

/**
 * Returns the next display order for a drawing save operation.
 */
export function getNextDrawingDisplayOrder(
  state: DrawingRuntimeMutableState,
  editingDrawingId: string | null,
): number {
  if (editingDrawingId !== null) {
    const existing = state.drawings.find((drawing) => drawing.id === editingDrawingId)
    if (existing !== undefined) {
      return existing.display_order
    }
  }

  const maxDisplayOrder = state.drawings.reduce(
    (maximum, drawing) => Math.max(maximum, drawing.display_order),
    0,
  )

  return maxDisplayOrder + 1
}

/**
 * Marks the runtime as saving before the drawing store upsert runs.
 */
export function beginDrawingSave(state: DrawingRuntimeMutableState): void {
  state.saving = true
  state.error = null
}

/**
 * Marks the runtime as saving before the drawing store delete runs.
 */
export function beginDrawingDelete(state: DrawingRuntimeMutableState): void {
  state.saving = true
  state.error = null
}

/**
 * Applies a successful save. The drawing is listed. Only if the dialog it was
 * saved from is still the open one does anything else change: that dialog
 * closes, the drawing becomes the selection and the editor returns to select
 * mode. A dialog opened since, its selection (what Retire acts on) and its
 * Save are left exactly as they are [DON-406].
 */
export function applyDrawingSaveSuccess(
  state: DrawingRuntimeMutableState,
  drawing: Drawing,
  savedFrom: DrawingRuntimeMutableState['dialog'] = state.dialog,
): void {
  state.drawings = upsertDrawing(state.drawings, drawing)
  if (state.dialog !== savedFrom) return
  state.selectedDrawingId = drawing.id
  state.dialog = null
  state.activeTool = 'select'
  state.saving = false
}

/**
 * Applies a save failure and clears the saving flag.
 */
export function applyDrawingSaveFailure(
  state: DrawingRuntimeMutableState,
  error: string,
): void {
  state.saving = false
  state.error = error
}

/**
 * Applies a successful delete of one drawing: it leaves the list, and the
 * selection if it was selected. The dialog it was retired from closes only if
 * it is still the open one; a dialog opened since is left alone [DON-406].
 */
export function applyDrawingDeleteSuccess(
  state: DrawingRuntimeMutableState,
  drawingId: string | null = state.selectedDrawingId,
  deletedFrom: DrawingRuntimeMutableState['dialog'] = state.dialog,
): void {
  if (drawingId === null) {
    return
  }

  state.drawings = state.drawings.filter((drawing) => drawing.id !== drawingId)
  if (state.selectedDrawingId === drawingId) state.selectedDrawingId = null
  if (state.dialog !== deletedFrom) return
  state.dialog = null
  state.activeTool = 'select'
  state.saving = false
  state.error = null
}

/**
 * Applies a delete failure and clears the saving flag.
 */
export function applyDrawingDeleteFailure(
  state: DrawingRuntimeMutableState,
  error: string,
): void {
  state.saving = false
  state.error = error
}

function upsertDrawing(
  drawings: readonly Drawing[],
  drawing: Drawing,
): readonly Drawing[] {
  const existingIndex = drawings.findIndex((candidate) => candidate.id === drawing.id)
  if (existingIndex === -1) {
    return [...drawings, drawing]
  }

  return drawings.map((candidate) => (candidate.id === drawing.id ? drawing : candidate))
}
