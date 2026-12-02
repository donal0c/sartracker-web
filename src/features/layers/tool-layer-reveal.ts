import { useMissionStore } from '../mission/mission-store'
import { useLayerCatalogStore } from './layer-catalog-store'
import { findCatalogNode } from './layer-catalog-tree'
import { queueLayerSubtreeVisibility } from './layer-subtree-visibility'
import { isHiddenByAncestor } from './layer-visibility-plan'

/**
 * Showing a Map Tools layer for a drawing or measuring tool [DON-118, DON-406].
 *
 * Tools arm the moment they are chosen, exactly as before: Escape, switching
 * tools and map clicks are unchanged, and there is no "waiting" tool. The
 * layer's reveal is saved at the same moment, in the background. What must
 * wait is saving a new drawing: {@link ensureToolLayerShown} holds the save
 * until the layer is saved as shown, so a drawing is never saved into a
 * hidden layer. Measure saves nothing, so a failed reveal only shows the
 * shared note.
 */

const revealsUnderWay = new Map<string, Promise<void>>()

/** Starts saving the layer (and any hidden group above it) as shown; never throws. */
export function startToolLayerReveal(layerNodeId: string): void {
  if (isLayerShown(layerNodeId) && !revealsUnderWay.has(layerNodeId)) return
  const reveal = revealNow(layerNodeId).then(() => undefined, () => undefined)
  revealsUnderWay.set(layerNodeId, reveal)
  void reveal.then(() => {
    if (revealsUnderWay.get(layerNodeId) === reveal) revealsUnderWay.delete(layerNodeId)
  })
}

/**
 * Resolves null once the layer is saved as shown, waiting for a reveal under
 * way and trying once more if it is still hidden. Otherwise resolves the
 * reason in words; the shared note also says why the save failed.
 */
export async function ensureToolLayerShown(layerNodeId: string): Promise<string | null> {
  await revealsUnderWay.get(layerNodeId)
  if (isLayerShown(layerNodeId)) return null
  const label = findCatalogNode(useLayerCatalogStore.getState().root, layerNodeId)?.displayLabel ?? 'Its layer'
  try {
    await revealNow(layerNodeId)
  } catch (error) {
    return `${label} could not be shown on the map (${error instanceof Error ? error.message : 'unknown error'})`
  }
  return isLayerShown(layerNodeId) ? null : `${label} is still hidden on the map`
}

function revealNow(layerNodeId: string): Promise<void> {
  return queueLayerSubtreeVisibility({
    readMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
    readRoot: () => useLayerCatalogStore.getState().root,
    controller: useLayerCatalogStore.getState().controller,
    nodeId: layerNodeId,
    visible: true,
    revealAncestors: true,
    nodeOnly: true,
  })
}

/** Whether the map draws this layer: it and every group above it are on. No catalog listing means nothing to check. */
function isLayerShown(layerNodeId: string): boolean {
  const root = useLayerCatalogStore.getState().root
  const node = findCatalogNode(root, layerNodeId)
  if (node === null) return true
  return node.isVisible && !isHiddenByAncestor(root, layerNodeId)
}
