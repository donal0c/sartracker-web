import { useMissionStore } from '../mission/mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'
import { queueLayerSubtreeVisibility } from './layer-subtree-visibility'

/**
 * Shows a Map Tools layer when its drawing or measuring tool is chosen
 * [DON-118, DON-406]. This is an ordinary show, saved like a tick in Layers,
 * so the operator sees the layer come on; a failure shows the shared note.
 * Nothing waits for it and nothing depends on it: the tool is already armed,
 * and saving a new drawing shows its layer in the same store transaction.
 */
export function startToolLayerReveal(layerNodeId: string): void {
  void queueLayerSubtreeVisibility({
    readMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
    readRoot: () => useLayerCatalogStore.getState().root,
    controller: useLayerCatalogStore.getState().controller,
    nodeId: layerNodeId,
    visible: true,
    revealAncestors: true,
    nodeOnly: true,
  }).catch(() => undefined)
}
