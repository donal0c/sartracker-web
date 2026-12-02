import { create } from 'zustand'

/**
 * Shared state of show/hide saves for the Layers and People panels [DON-406].
 * `pending` counts saves under way: the panels hold their ticks still until
 * each one commits, so a second click can never act on a state that was not
 * saved. `error` is the last failed save in words a volunteer can act on; it
 * lives here, not in a panel, so it is still shown after the panel is closed
 * and reopened, and clears when a later save succeeds.
 */
export type LayerVisibilitySaveState = {
  readonly pending: number
  /** The last failed save, with the mission it was made in; shown only while that mission is open. */
  readonly error: { readonly missionId: string | null; readonly message: string } | null
}

export const useLayerVisibilitySaveStore = create<LayerVisibilitySaveState>(() => ({
  pending: 0,
  error: null,
}))

/** Words for a failed show/hide save; the map and ticks already show what was saved. */
export function describeVisibilitySaveFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : 'unknown error'
  return `What is shown on the map could not be saved (${reason}). Nothing was changed: the map and ticks show what was saved. Try again; if it keeps failing, open More, then Diagnostics.`
}

/** The failure note to show for the open mission, or null; a note from another mission is never shown. */
export function currentVisibilitySaveError(missionId: string | null): string | null {
  const error = useLayerVisibilitySaveStore.getState().error
  return error !== null && error.missionId === missionId ? error.message : null
}

/** React selector form of {@link currentVisibilitySaveError}. */
export function selectVisibilitySaveError(missionId: string | null): (state: LayerVisibilitySaveState) => string | null {
  return (state) => state.error !== null && state.error.missionId === missionId ? state.error.message : null
}
