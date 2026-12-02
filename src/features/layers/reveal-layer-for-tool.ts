import { useMissionStore } from '../mission/mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'
import { queueLayerSubtreeVisibility } from './layer-subtree-visibility'

let latestToolRequest = 0

/**
 * Forgets any tool still waiting for its layer to be shown, because the
 * operator has since chosen another tool or cancelled. Call on every Map Tools
 * choice that is not itself a reveal (cancel, Marker at GR) [DON-406].
 */
export function cancelPendingToolReveal(): void {
  latestToolRequest += 1
}

/**
 * Shows one Map Tools layer (and any hidden group above it) before a drawing
 * or measuring tool is armed, so nothing is drawn into a hidden layer
 * [DON-118]. The layer's own hidden items stay hidden, as does anything else
 * that was hidden only by the group [DON-406].
 *
 * Resolves true only if the change is saved (or nothing needed to change) and
 * this is still the operator's latest tool choice: latest click wins, so a
 * reveal that finishes after another tool was chosen never arms its tool, and
 * the toolbar and the map always agree on the one armed tool. Resolves false
 * if it could not be saved: the tool must not be armed, or a new drawing would
 * be saved into a layer that is still hidden. The failure is shown by the
 * shared save note, as for any show or hide.
 */
export async function revealLayerForTool(layerNodeId: string): Promise<boolean> {
  latestToolRequest += 1
  const request = latestToolRequest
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
  } catch {
    return false
  }
  return request === latestToolRequest
}
