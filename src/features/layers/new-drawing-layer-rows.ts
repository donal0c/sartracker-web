import type { Drawing } from '../../infrastructure/mission-store/tauri-mission-store'
import { MAP_TOOLS_LAYER_ORDER } from './layer-catalog-builder'
import { getDrawingFeatureNodeId, getDrawingLayerNodeId, MAP_TOOLS_GROUP_NODE_ID } from './layer-catalog-ids'
import { LAYER_CATALOG_ROOT_ID, type LayerCatalogMetadataEntry, type LayerCatalogMetadataPatch } from './layer-catalog-types'

type DrawingPlace = Pick<Drawing, 'id' | 'type' | 'display_order'>

/**
 * The layer rows that make a newly saved drawing visible [DON-406]: the same
 * rule the desktop store applies inside its transaction, for the browser
 * store. Its layer and the Map Tools group are switched on if saved off, and
 * what was hidden only by them is saved hidden (the layer's other drawings;
 * under the group, the other layers), so nothing else comes back. Returns only
 * rows that change; none when the layer is already shown.
 */
export function planNewDrawingLayerRows(
  stored: readonly LayerCatalogMetadataEntry[],
  drawing: DrawingPlace,
  /** The mission's other drawings of the same type. */
  siblings: readonly DrawingPlace[],
): readonly LayerCatalogMetadataPatch[] {
  const savedVisible = new Map(stored.map((entry) => [entry.nodeId, entry.isVisible]))
  const layerId = getDrawingLayerNodeId(drawing.type)
  const groupHidden = savedVisible.get(MAP_TOOLS_GROUP_NODE_ID) === false
  const layerHidden = savedVisible.get(layerId) === false
  const rows: { nodeId: string; parentNodeId: string; nodeKind: 'group' | 'layer' | 'feature_item'; isVisible: boolean; displayOrder: number }[] = []
  if (groupHidden || layerHidden) {
    for (const sibling of siblings) {
      rows.push({ nodeId: getDrawingFeatureNodeId(sibling.id), parentNodeId: layerId, nodeKind: 'feature_item', isVisible: false, displayOrder: sibling.display_order })
    }
  }
  if (groupHidden) {
    for (const [otherLayerId, displayOrder] of MAP_TOOLS_LAYER_ORDER) {
      if (otherLayerId !== layerId) rows.push({ nodeId: otherLayerId, parentNodeId: MAP_TOOLS_GROUP_NODE_ID, nodeKind: 'layer', isVisible: false, displayOrder })
    }
    rows.push({ nodeId: MAP_TOOLS_GROUP_NODE_ID, parentNodeId: LAYER_CATALOG_ROOT_ID, nodeKind: 'group', isVisible: true, displayOrder: 30 })
  }
  if (layerHidden) rows.push({ nodeId: layerId, parentNodeId: MAP_TOOLS_GROUP_NODE_ID, nodeKind: 'layer', isVisible: true, displayOrder: MAP_TOOLS_LAYER_ORDER.get(layerId) ?? 0 })
  rows.push({ nodeId: getDrawingFeatureNodeId(drawing.id), parentNodeId: layerId, nodeKind: 'feature_item', isVisible: true, displayOrder: drawing.display_order })
  return rows
    // A row with no saved value is shown by default.
    .filter((row) => (savedVisible.get(row.nodeId) ?? true) !== row.isVisible)
    .map(({ displayOrder, ...row }) => ({ ...row, defaults: { isVisible: true, alias: null, displayOrder } }))
}
