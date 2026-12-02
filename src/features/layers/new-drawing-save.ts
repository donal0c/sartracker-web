import type { Drawing, MissionStore, UpsertDrawingInput } from '../../infrastructure/mission-store/tauri-mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'
import { useLayerVisibilitySaveStore } from './layer-visibility-save-store'

/**
 * Saves a new drawing and shows its layer as one store transaction [DON-406].
 *
 * The store does both or neither, for the mission named in the drawing, so
 * nothing here orders a reveal before a save or retries one afterwards. On
 * success the layer rows the store changed go straight to the catalog, so the
 * map and ticks follow. On failure nothing was saved: the shared note says so
 * for the mission the save was made in, and the error is passed on so the
 * dialog can keep the drawing.
 */
export async function saveNewDrawingShown(
  store: Pick<MissionStore, 'createDrawingShown'>,
  input: UpsertDrawingInput,
): Promise<Drawing> {
  const missionId = input.mission_id
  try {
    const saved = await store.createDrawingShown(input)
    useLayerCatalogStore.getState().controller?.applyCommittedEntries(missionId, saved.catalogEntries)
    useLayerVisibilitySaveStore.setState((state) => state.error?.missionId === missionId ? { error: null } : {})
    return saved.drawing
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error'
    useLayerVisibilitySaveStore.setState({ error: {
      missionId,
      message: `The new drawing could not be saved (${reason}). Nothing was changed: the map and ticks show what was saved. Your drawing is still in its dialog; press Save there to try again. If it keeps failing, open More, then Diagnostics.`,
    } })
    throw error
  }
}
