import type {
  Drawing,
  GpxTrackImport,
  Helicopter,
  Marker,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { Measurement } from '../measurements/measurement-types'
import type { NormalizedTrackingDevice } from '../tracking/tracking-types'

export type LayerCatalogNodeKind = 'root' | 'group' | 'layer' | 'feature_item'

export type LayerCatalogGroupKey =
  | 'tracking'
  | 'coverage'
  | 'helicopters'
  | 'map_tools'
  | 'gpx_tracks'

export type LayerCatalogLayerKey =
  | 'tracking_devices'
  | 'tracking_breadcrumbs'
  | 'coverage_devices'
  | 'coverage_periods'
  | 'helicopter_slot_1'
  | 'helicopter_slot_2'
  | 'helicopter_slot_3'
  | 'helicopter_slot_4'
  | 'marker_ipp_lkp'
  | 'marker_clue'
  | 'marker_hazard'
  | 'marker_casualty'
  | 'drawing_line'
  | 'drawing_search_area'
  | 'drawing_range_ring'
  | 'drawing_bearing_line'
  | 'drawing_search_sector'
  | 'drawing_text_label'
  | 'measurement'
  | 'gpx_tracks'

export type LayerCatalogMetadataEntry = {
  readonly missionId: string
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly nodeKind: Exclude<LayerCatalogNodeKind, 'root'>
  readonly alias: string | null
  readonly isFavorite: boolean
  readonly isVisible: boolean
  readonly displayOrder: number
  readonly metadataJson: string | null
  readonly updatedAt: string
}

export type UpsertLayerCatalogMetadataInput = {
  readonly missionId: string
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly nodeKind: Exclude<LayerCatalogNodeKind, 'root'>
  readonly alias?: string | null
  readonly isFavorite?: boolean
  readonly isVisible?: boolean
  readonly displayOrder?: number
  readonly metadataJson?: string | null
}

/**
 * One row of an atomic layer catalog change [DON-406]. Only the fields given
 * change; the rest keep their stored value. `defaults` fill a row that does not
 * exist yet, from what the catalog showed.
 */
export type LayerCatalogMetadataPatch = {
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly nodeKind: Exclude<LayerCatalogNodeKind, 'root'>
  readonly defaults: { readonly isVisible: boolean; readonly alias: string | null; readonly displayOrder: number }
  readonly isVisible?: boolean
  readonly alias?: string | null
  readonly displayOrder?: number
}

export type PatchLayerCatalogMetadataInput = {
  readonly missionId: string
  readonly patches: readonly LayerCatalogMetadataPatch[]
}

type LayerCatalogBaseNode = {
  readonly id: string
  readonly kind: LayerCatalogNodeKind
  readonly label: string
  readonly alias: string | null
  readonly displayLabel: string
  readonly isFavorite: boolean
  readonly isVisible: boolean
  readonly displayOrder: number
  readonly parentId: string | null
}

export type LayerCatalogFeatureEntity =
  | { readonly type: 'device'; readonly device: NormalizedTrackingDevice }
  | { readonly type: 'coverage_device'; readonly deviceId: string }
  | { readonly type: 'coverage_period'; readonly periodKey: string }
  | { readonly type: 'helicopter'; readonly helicopter: Helicopter }
  | { readonly type: 'marker'; readonly marker: Marker }
  | { readonly type: 'drawing'; readonly drawing: Drawing }
  | { readonly type: 'gpx_import'; readonly gpxImport: GpxTrackImport }
  | { readonly type: 'measurement'; readonly measurement: Measurement }

export type LayerCatalogFeatureItemNode = LayerCatalogBaseNode & {
  readonly kind: 'feature_item'
  readonly entity: LayerCatalogFeatureEntity | null
}

export type LayerCatalogLayerNode = LayerCatalogBaseNode & {
  readonly kind: 'layer'
  readonly layerKey: LayerCatalogLayerKey
  readonly summary: {
    readonly totalCount: number
    readonly visibleCount: number
  }
  readonly children: readonly LayerCatalogFeatureItemNode[]
}

export type LayerCatalogGroupNode = LayerCatalogBaseNode & {
  readonly kind: 'group'
  readonly groupKey: LayerCatalogGroupKey
  readonly children: readonly LayerCatalogLayerNode[]
}

export type LayerCatalogRootNode = LayerCatalogBaseNode & {
  readonly kind: 'root'
  readonly children: readonly LayerCatalogGroupNode[]
}

export type LayerCatalogBuildInput = {
  readonly missionId: string | null
  readonly devices: readonly NormalizedTrackingDevice[]
  readonly markers: readonly Marker[]
  readonly drawings: readonly Drawing[]
  readonly helicopters: readonly Helicopter[]
  readonly gpxImports: readonly GpxTrackImport[]
  readonly measurements: readonly Measurement[]
  readonly metadataEntries: readonly LayerCatalogMetadataEntry[]
  readonly coverage?: {
    readonly devices: readonly {
      readonly deviceId: string
      readonly label: string
      readonly visible: boolean
    }[]
    readonly periods: readonly {
      readonly periodKey: string
      readonly label: string
      readonly visible: boolean
    }[]
  }
}

export type LayerCatalogTree = {
  readonly root: LayerCatalogRootNode
  readonly metadataEntries: readonly LayerCatalogMetadataEntry[]
}

export const LAYER_CATALOG_ROOT_ID = 'root:mission-catalog'

export function createEmptyLayerCatalogTree(): LayerCatalogTree {
  return {
    root: {
      id: LAYER_CATALOG_ROOT_ID,
      kind: 'root',
      label: 'Mission Catalog',
      alias: null,
      displayLabel: 'Mission Catalog',
      isFavorite: false,
      isVisible: true,
      displayOrder: 0,
      parentId: null,
      children: [],
    },
    metadataEntries: [],
  }
}
