import { create } from 'zustand'

/** One drawing change that could not be saved, kept until that same change succeeds or is dismissed. */
export type DrawingFailure = {
  /** Identifies the one drawing change this failure belongs to. */
  readonly key: string
  readonly missionId: string
  readonly message: string
}

/**
 * Shared state of show/hide saves for the Layers and People panels [DON-406].
 * `pending` counts saves under way: the panels hold their ticks still until
 * each one commits, so a second click can never act on a state that was not
 * saved. `error` is the last failed show or hide in words a volunteer can act
 * on; it lives here, not in a panel, so it is still shown after the panel is
 * closed and reopened, and clears when a later show or hide succeeds.
 *
 * `drawingFailures` holds one entry per drawing change that could not be
 * saved. They are separate entries so that one drawing saving never removes
 * the warning that another did not.
 */
export type LayerVisibilitySaveState = {
  readonly pending: number
  /** The last failed save, with the mission it was made in; shown only while that mission is open. */
  readonly error: { readonly missionId: string | null; readonly message: string } | null
  readonly drawingFailures: readonly DrawingFailure[]
}

export const useLayerVisibilitySaveStore = create<LayerVisibilitySaveState>(() => ({
  pending: 0,
  error: null,
  drawingFailures: [],
}))

/** Words for a failed show/hide save; the map and ticks already show what was saved. */
export function describeVisibilitySaveFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : 'unknown error'
  return `What is shown on the map could not be saved (${reason}). Nothing was changed: the map and ticks show what was saved. Try again; if it keeps failing, open More, then Diagnostics.`
}

/** Records that one drawing change failed, replacing an earlier failure of the same change. */
export function reportDrawingFailure(missionId: string, key: string, message: string): void {
  useLayerVisibilitySaveStore.setState((state) => ({
    drawingFailures: [...state.drawingFailures.filter((failure) => failure.key !== key), { key, missionId, message }],
  }))
}

/** Removes the failure of one drawing change (it has now succeeded, or was dismissed); no other entry is touched. */
export function clearDrawingFailure(key: string): void {
  useLayerVisibilitySaveStore.setState((state) => state.drawingFailures.some((failure) => failure.key === key)
    ? { drawingFailures: state.drawingFailures.filter((failure) => failure.key !== key) }
    : {})
}

/** The failure note to show for the open mission, or null; a note from another mission is never shown. */
export function currentVisibilitySaveError(missionId: string | null): string | null {
  return selectVisibilitySaveError(missionId)(useLayerVisibilitySaveStore.getState())
}

/** React selector form of {@link currentVisibilitySaveError}: the failed show or hide and every drawing failure for this mission. */
export function selectVisibilitySaveError(missionId: string | null): (state: LayerVisibilitySaveState) => string | null {
  return (state) => {
    const messages = [
      ...(state.error !== null && state.error.missionId === missionId ? [state.error.message] : []),
      ...state.drawingFailures.filter((failure) => failure.missionId === missionId).map((failure) => failure.message),
    ]
    return messages.length === 0 ? null : messages.join(' ')
  }
}
