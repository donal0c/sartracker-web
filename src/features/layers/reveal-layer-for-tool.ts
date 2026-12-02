import { useMissionStore } from '../mission/mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'
import { queueLayerSubtreeVisibility } from './layer-subtree-visibility'

/**
 * Shows one Map Tools layer (and any hidden group above it) before a drawing
 * or measuring tool is armed, so nothing is drawn into a hidden layer
 * [DON-118]. The layer's own hidden items stay hidden, as does anything else
 * that was hidden only by the group [DON-406].
 *
 * Resolves true once the change is saved, or when nothing needed to change.
 * Resolves false if it could not be saved: the tool must not be armed, or a
 * new drawing would be saved into a layer that is still hidden. The failure
 * is shown by the shared save note, as for any show or hide.
 */
export async function revealLayerForTool(layerNodeId: string): Promise<boolean> {
  try {
    await queueLayerSubtreeVisibility({
      readMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
      readRoot: () => useLayerCatalogStore.getState().root,
      controller: useLayerCatalogStore.getState().controller,
      nodeId: layerNodeId,
      visible: true,
      revealAncestors: true,
      nodeOnly: true,
    })
    return true
  } catch {
    return false
  }
}
