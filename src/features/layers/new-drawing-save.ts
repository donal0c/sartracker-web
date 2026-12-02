import type { Drawing, MissionStore, UpsertDrawingInput } from '../../infrastructure/mission-store/tauri-mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'

/**
 * Saves a new drawing and shows its layer as one store transaction [DON-406].
 *
 * The store does both or neither, for the mission named in the drawing, so
 * nothing here orders a reveal before a save or retries one afterwards. On
 * success the layer rows the store changed go straight to the catalog, so the
 * map and ticks follow. On failure nothing was saved and the error is passed
 * on; the drawing runtime, which knows which request this was, reports it.
 */
export async function saveNewDrawingShown(
  store: Pick<MissionStore, 'createDrawingShown'>,
  input: UpsertDrawingInput,
): Promise<Drawing> {
  const saved = await store.createDrawingShown(input)
  useLayerCatalogStore.getState().controller?.applyCommittedEntries(input.mission_id, saved.catalogEntries)
  return saved.drawing
}
