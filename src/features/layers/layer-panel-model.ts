import {
  isCoverageNodeId,
  MEASUREMENTS_LAYER_NODE_ID,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
  TRACKING_DEVICES_LAYER_NODE_ID,
} from './layer-catalog-ids'
import type { LayerCatalogNode } from './layer-catalog-tree'
import type { LayerCatalogRootNode } from './layer-catalog-types'
import { isHiddenByAncestor, PER_PERSON_LAYER_NODE_IDS } from './layer-visibility-plan'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'
import { getDrawingBearingNotice } from '../drawings/drawing-bearings'

export type LayerInspectionCounts = {
  readonly trackingDeviceCount: number
  readonly trackingBreadcrumbCount: number
  readonly measurementCount: number
}

export type LayerNodeCountContext = {
  readonly trackingBreadcrumbCount: number
  readonly measurementCount: number
}

export type LayerInspectionRow = {
  readonly label: string
  readonly value: string
}

/**
 * The tick for a tree row, as the map draws it [DON-406].
 *
 * - Anything under a group or layer that is off is unticked, whatever its own
 *   saved tick says (a 13.8 mission can hold such rows), because it is not drawn.
 * - A heading reads like Everyone in People: ticked when everything under it
 *   shows, a dash when only some of it does, unticked when none does. Ticking
 *   a dash shows everything under it.
 * - Current Location and Breadcrumbs follow each person's own tick.
 */
export function getLayerVisibilityCheckboxState(node: LayerCatalogNode, root: LayerCatalogRootNode): { checked: boolean; mixed: boolean } {
  // Mission History rows are history filters, not layers: a heading there is
  // ticked only when nothing under it is omitted, and never hides its rows.
  if (isCoverageNodeId(node.id)) return { checked: node.isVisible, mixed: false }
  if (isHiddenByAncestor(root, node.id)) return { checked: false, mixed: false }
  return getShownStateBelow(node)
}

function getShownStateBelow(node: LayerCatalogNode): { checked: boolean; mixed: boolean } {
  if (node.kind === 'layer' && PER_PERSON_LAYER_NODE_IDS.has(node.id) && node.children.length > 0) {
    const visibleCount = node.children.filter((child) => child.isVisible).length
    return { checked: visibleCount === node.children.length, mixed: visibleCount > 0 && visibleCount < node.children.length }
  }
  if (!node.isVisible) return { checked: false, mixed: false }
  const children: readonly LayerCatalogNode[] = node.kind === 'feature_item' ? [] : node.children
  if (children.length === 0) return { checked: true, mixed: false }
  const states = children.map(getShownStateBelow)
  const all = states.every((state) => state.checked)
  const some = states.some((state) => state.checked || state.mixed)
  return { checked: all, mixed: some && !all }
}

/**
 * Builds the operator-facing inspection rows for the selected layer tree node.
 */
export function buildLayerInspectionRows(
  node: LayerCatalogNode,
  counts: LayerInspectionCounts,
): readonly LayerInspectionRow[] {
  if (node.kind === 'group') {
    return [
      { label: 'Group Key', value: node.groupKey },
      { label: 'Child Layers', value: String(node.children.length) },
      { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
    ]
  }

  if (node.kind === 'layer') {
    if (node.id === TRACKING_BREADCRUMBS_LAYER_NODE_ID) {
      return [
        { label: 'Layer Key', value: node.layerKey },
        { label: 'Breadcrumb Points', value: String(counts.trackingBreadcrumbCount) },
        { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
      ]
    }
    if (node.id === TRACKING_DEVICES_LAYER_NODE_ID) {
      return [
        { label: 'Layer Key', value: node.layerKey },
        { label: 'Current Locations', value: String(counts.trackingDeviceCount) },
        { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
      ]
    }
    if (node.id === MEASUREMENTS_LAYER_NODE_ID) {
      return [
        { label: 'Layer Key', value: node.layerKey },
        { label: 'Active Measurements', value: String(counts.measurementCount) },
        { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
      ]
    }
    return [
      { label: 'Layer Key', value: node.layerKey },
      { label: 'Visible Items', value: `${node.summary.visibleCount}/${node.summary.totalCount}` },
      { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
    ]
  }

  if (node.kind === 'feature_item') {
    if (node.entity?.type === 'device') {
      return [
        { label: 'Device ID', value: node.entity.device.device_id },
        { label: 'Status', value: node.entity.device.status },
        {
          label: 'Last Seen',
          value: node.entity.device.last_seen === null
            ? 'No fix'
            : formatOperatorLocalTimestamp(node.entity.device.last_seen),
        },
      ]
    }
    if (node.entity?.type === 'coverage_device') {
      return [
        { label: 'History scope', value: 'Participant' },
        { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
      ]
    }
    if (node.entity?.type === 'coverage_period') {
      return [
        { label: 'History scope', value: node.displayLabel },
        { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
      ]
    }
    if (node.entity?.type === 'marker') {
      return [
        { label: 'Marker Type', value: node.entity.marker.type },
        { label: 'Coordinates', value: `${node.entity.marker.lat.toFixed(4)}, ${node.entity.marker.lon.toFixed(4)}` },
        { label: 'Updated', value: node.entity.marker.updated_at },
      ]
    }
    if (node.entity?.type === 'drawing') {
      const notice = getDrawingBearingNotice(node.entity.drawing)
      return [
        { label: 'Drawing Type', value: node.entity.drawing.type },
        ...(notice === null ? [] : [{ label: notice.badge, value: notice.detail }]),
        { label: notice === null ? 'Label' : 'Recorded label', value: node.entity.drawing.label ?? 'None' },
        { label: 'Updated', value: node.entity.drawing.updated_at },
      ]
    }
    if (node.entity?.type === 'gpx_import') {
      return [
        { label: 'Source Path', value: node.entity.gpxImport.source_path },
        { label: 'File Name', value: node.entity.gpxImport.file_name },
        { label: 'Imported', value: node.entity.gpxImport.imported_at },
      ]
    }
  }

  return [
    { label: 'Node ID', value: node.id },
    { label: 'Visible', value: node.isVisible ? 'Yes' : 'No' },
  ]
}

/**
 * Returns the compact count displayed beside a layer tree row.
 */
export function getLayerNodeCountLabel(
  node: LayerCatalogNode,
  context: LayerNodeCountContext,
): string {
  if (node.kind === 'group') {
    return String(node.children.length)
  }
  if (node.kind === 'layer') {
    if (node.id === TRACKING_BREADCRUMBS_LAYER_NODE_ID) {
      return String(context.trackingBreadcrumbCount)
    }
    if (node.id === MEASUREMENTS_LAYER_NODE_ID) {
      return String(context.measurementCount)
    }
    return String(node.summary.totalCount)
  }
  return ''
}

/**
 * Normalizes catalog node IDs into stable DOM test id suffixes.
 */
export function toLayerTreeTestId(value: string): string {
  return value.replace(/[^a-zA-Z0-9]+/g, '-')
}
