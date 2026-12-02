import {
  isCoverageNodeId,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
  TRACKING_DEVICES_LAYER_NODE_ID,
} from './layer-catalog-ids'
import { findCatalogNode } from './layer-catalog-tree'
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
 * Hiding or showing sets the node and everything under it (`nodeOnly`: the
 * node itself, leaving what is under it as saved; used to open a layer for a
 * drawing tool). With `revealAncestors`, showing also switches on each hidden
 * group or layer above it. Everything under something being opened, other
 * than the path to the node, was hidden only because that was off, so it is
 * saved hidden first: one person, area or track shown never brings back
 * others, now or after the mission reopens. Per-person layers are never
 * switched on for one person (see {@link PER_PERSON_LAYER_NODE_IDS}), but
 * people under a group being opened stay hidden like everything else.
 *
 * `opened` lists what is being switched on, with everything under it seen
 * now, so the runtime can hide anything that arrives while the save runs.
 */
export function planLayerVisibilityChange(
  root: LayerCatalogRootNode,
  nodeId: string,
  visible: boolean,
  options: { readonly revealAncestors?: boolean; readonly nodeOnly?: boolean } = {},
): readonly LayerVisibilityChange[] {
  return planLayerVisibility(root, nodeId, visible, options).changes
}

/** {@link planLayerVisibilityChange}, plus what is being opened and what was under it when planned. */
export function planLayerVisibility(
  root: LayerCatalogRootNode,
  nodeId: string,
  visible: boolean,
  options: { readonly revealAncestors?: boolean; readonly nodeOnly?: boolean } = {},
): { readonly changes: readonly LayerVisibilityChange[]; readonly opened: readonly OpenedNode[] } {
  const node = findCatalogNode(root, nodeId)
  if (node === null) return { changes: [], opened: [] }
  const changes = new Map<string, boolean>()
  const nodeOnly = options.nodeOnly === true
  const targetIds = nodeOnly ? [nodeId] : collectSubtreeNodeIds(root, nodeId)
  const opened: OpenedNode[] = []
  if (visible && options.revealAncestors === true) {
    const ancestors = findAncestorNodeIds(root, nodeId)
    const keep = new Set([...ancestors, ...targetIds])
    const openedIds = ancestors
      .filter((id) => !PER_PERSON_LAYER_NODE_IDS.has(id))
      .filter((id) => findCatalogNode(root, id)?.isVisible === false)
    if (nodeOnly && node.isVisible === false && !PER_PERSON_LAYER_NODE_IDS.has(nodeId)) openedIds.push(nodeId)
    for (const openedId of openedIds) {
      const below = collectSubtreeNodeIds(root, openedId).filter((id) => id !== openedId)
      opened.push({ nodeId: openedId, knownNodeIds: below })
      for (const id of below) {
        if (keep.has(id)) continue
        if (findCatalogNode(root, id)?.isVisible === false) continue
        changes.set(id, false)
      }
    }
    for (const id of openedIds) changes.set(id, true)
  }
  for (const id of targetIds) changes.set(id, visible)
  return {
    changes: [...changes]
      .filter(([id]) => !isCoverageNodeId(id))
      .map(([id, isVisible]) => ({ nodeId: id, visible: isVisible })),
    opened,
  }
}

/** Something a show switches on, with every node under it when the change was planned. */
export type OpenedNode = { readonly nodeId: string; readonly knownNodeIds: readonly string[] }
