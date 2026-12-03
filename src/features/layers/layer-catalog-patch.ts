import type {
  LayerCatalogMetadataEntry,
  PatchLayerCatalogMetadataInput,
} from './layer-catalog-types'

const NODE_KINDS: ReadonlySet<string> = new Set(['group', 'layer', 'feature_item'])

/**
 * Applies a layer catalog change to one mission's stored rows, all or nothing,
 * the same way the desktop store does in one SQLite transaction [DON-406].
 * Used by the browser-backed stores. Throws before returning anything if any
 * row is invalid. Unlike the desktop store it cannot check that a drawing or
 * marker exists, so a change with a wrong parent keeps the stored one. Returns the next stored rows and the changed rows in order.
 */
export function applyLayerCatalogPatches(
  stored: readonly LayerCatalogMetadataEntry[],
  input: PatchLayerCatalogMetadataInput,
  updatedAt: string,
): { readonly entries: readonly LayerCatalogMetadataEntry[]; readonly changed: readonly LayerCatalogMetadataEntry[] } {
  if (input.patches.length === 0) throw new Error('Layer catalog change has no rows to save.')
  const byId = new Map(stored.map((entry) => [entry.nodeId, entry]))
  const order = stored.map((entry) => entry.nodeId)
  const changed = input.patches.map((patch, index) => {
    if (!NODE_KINDS.has(patch.nodeKind)) {
      throw new Error(`Layer catalog row ${index + 1} (${patch.nodeId}) has an unknown node kind: ${String(patch.nodeKind)}.`)
    }
    const current = byId.get(patch.nodeId)
    const next: LayerCatalogMetadataEntry = {
      missionId: input.missionId,
      nodeId: patch.nodeId,
      // A stored row keeps its place; a cleared alias stays cleared (never refilled from defaults).
      parentNodeId: current === undefined ? patch.parentNodeId : current.parentNodeId,
      nodeKind: current === undefined ? patch.nodeKind : current.nodeKind,
      alias: patch.alias !== undefined ? patch.alias : (current === undefined ? patch.defaults.alias : current.alias),
      isFavorite: current?.isFavorite ?? false,
      isVisible: patch.isVisible ?? current?.isVisible ?? patch.defaults.isVisible,
      displayOrder: patch.displayOrder ?? current?.displayOrder ?? patch.defaults.displayOrder,
      metadataJson: current?.metadataJson ?? null,
      updatedAt,
    }
    if (current === undefined) order.push(patch.nodeId)
    byId.set(patch.nodeId, next)
    return next
  })
  return { entries: order.map((nodeId) => byId.get(nodeId)!), changed }
}
