import {
  isCoverageNodeId,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
  TRACKING_DEVICES_LAYER_NODE_ID,
} from './layer-catalog-ids'
import { findCatalogNode, getNodeChildren } from './layer-catalog-tree'
import type { LayerCatalogRootNode } from './layer-catalog-types'
import { collectSubtreeNodeIds } from './layer-visibility-service'
import type { LayerVisibilityChange } from './start-layer-catalog-runtime'

/**
 * Current Location and Breadcrumbs draw each person by their own tick, so a
 * person shows under them whatever the layer says. The layer's saved choice is
 * what a person who joins later starts with: after Everyone off and one person
 * on, a later joiner stays off, as on the old screen (parity-visibility batch 2).
 * Revealing one person must therefore never switch the layer on [DON-341].
 */
export const PER_PERSON_LAYER_NODE_IDS: ReadonlySet<string> = new Set([
  TRACKING_DEVICES_LAYER_NODE_ID,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
])

/** The group and layer nodes above a node, nearest last; never the root. */
export function findAncestorNodeIds(root: LayerCatalogRootNode, nodeId: string): readonly string[] {
  for (const group of root.children) {
    if (group.id === nodeId) return []
    for (const layer of group.children) {
      if (layer.id === nodeId) return [group.id]
      if (layer.children.some((item) => item.id === nodeId)) return [group.id, layer.id]
    }
  }
  return []
}

/**
 * Whether a group or layer above this node is off, so the map does not draw it
 * whatever its own tick says. A person under a per-person layer is drawn by
 * their own tick, so that layer does not count. A 13.8 mission can hold an
 * item saved on under a layer saved off; it is shown unticked, not ticked and
 * missing from the map [DON-406].
 */
export function isHiddenByAncestor(root: LayerCatalogRootNode, nodeId: string): boolean {
  return findAncestorNodeIds(root, nodeId)
    .filter((id) => !PER_PERSON_LAYER_NODE_IDS.has(id))
    .some((id) => findCatalogNode(root, id)?.isVisible === false)
}

/**
 * Works out every saved row one show or hide changes, so it can be saved as
 * one all-or-nothing write [DON-406].
 *
 * Hiding or showing sets the node and everything under it. With
 * `revealAncestors`, showing also switches on each hidden group or layer above
 * it, and first hides everything else under those, groups included: a thing
 * that was hidden only because its group or layer was off must stay hidden when
 * one item is shown, now and after the mission reopens. Per-person layers are
 * never switched on for one person (see {@link PER_PERSON_LAYER_NODE_IDS}).
 */
export function planLayerVisibilityChange(
  root: LayerCatalogRootNode,
  nodeId: string,
  visible: boolean,
  options: { readonly revealAncestors?: boolean } = {},
): readonly LayerVisibilityChange[] {
  const changes = new Map<string, boolean>()
  if (findCatalogNode(root, nodeId) === null) return []
  if (visible && options.revealAncestors === true) {
    const ancestors = findAncestorNodeIds(root, nodeId)
    const path = new Set([...ancestors, nodeId])
    const hidden = ancestors
      .filter((id) => !PER_PERSON_LAYER_NODE_IDS.has(id))
      .filter((id) => findCatalogNode(root, id)?.isVisible === false)
    for (const ancestorId of hidden) {
      const ancestor = findCatalogNode(root, ancestorId)
      if (ancestor === null) continue
      for (const child of getNodeChildren(ancestor)) {
        if (path.has(child.id)) continue
        for (const id of collectSubtreeNodeIds(root, child.id)) changes.set(id, false)
      }
    }
    for (const id of hidden) changes.set(id, true)
  }
  for (const id of collectSubtreeNodeIds(root, nodeId)) changes.set(id, visible)
  return [...changes]
    .filter(([id]) => !isCoverageNodeId(id))
    .map(([id, isVisible]) => ({ nodeId: id, visible: isVisible }))
}
