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
  // Another mission's drawings leave the map at once; a reload of the same mission keeps them until it answers [DON-465].
  // Its load failure goes with them; one for this mission stands until its drawings load [DON-493].
  if (missionId !== state.activeMissionId) {
    state.drawings = []
    state.loadError = null
  }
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
  state.loadError = null
}

/**
 * Records that the open mission's saved drawings did not load, apart from tool
 * errors so that using a tool never clears it [DON-493]. Anything listed
 * already belongs to this mission (another mission's drawings went when it was
 * opened), such as one drawn since, so it stays on the map.
 */
export function applyDrawingMissionRefreshFailure(
  state: DrawingRuntimeMutableState,
  error: string,
): void {
  state.loading = false
  state.loadError = error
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
 * Applies a successful save: the drawing is listed. `closesDialog` is true
 * only when the dialog it was saved from is still the open one and is
 * waiting on this save; then that dialog closes, the drawing becomes the
 * selection and the editor returns to select mode. Otherwise nothing else
 * changes: another dialog, its selection (what Retire acts on) and its Save
 * are left exactly as they are [DON-406].
 */
export function applyDrawingSaveSuccess(
  state: DrawingRuntimeMutableState,
  drawing: Drawing,
  closesDialog = true,
): void {
  state.drawings = upsertDrawing(state.drawings, drawing)
  if (!closesDialog) return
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
 * selection if it was selected. `closesDialog` is true only when what was
 * open when it was retired is still open and waiting on it; a dialog opened
 * since is left alone [DON-406].
 */
export function applyDrawingDeleteSuccess(
  state: DrawingRuntimeMutableState,
  drawingId: string | null = state.selectedDrawingId,
  closesDialog = true,
): void {
  if (drawingId === null) {
    return
  }

  state.drawings = state.drawings.filter((drawing) => drawing.id !== drawingId)
  if (state.selectedDrawingId === drawingId) state.selectedDrawingId = null
  if (!closesDialog) return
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
