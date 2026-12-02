import { describe, expect, it } from 'vitest'

import {
  buildLayerInspectionRows,
  getLayerNodeCountLabel,
  getLayerVisibilityCheckboxState,
  toLayerTreeTestId,
} from '../../src/features/layers/layer-panel-model'
import { buildLayerCatalogTree } from '../../src/features/layers/layer-catalog-builder'
import {
  getBreadcrumbDeviceFeatureNodeId,
  getDeviceFeatureNodeId,
} from '../../src/features/layers/layer-catalog-ids'
import { findCatalogNode } from '../../src/features/layers/layer-catalog-tree'
import type { NormalizedTrackingDevice } from '../../src/features/tracking/tracking-types'
import type { Drawing, Marker } from '../../src/infrastructure/mission-store/tauri-mission-store'

describe('layer panel model', () => {
  it('shows mixed tracking visibility and derives all-off from children rather than the saved default', () => {
    const layer = findCatalogNode(createRoot(), 'layer:tracking:devices')!
    if (layer.kind !== 'layer') throw new Error('Expected tracking layer')
    expect(getLayerVisibilityCheckboxState({ ...layer, isVisible: false,
      children: layer.children.map((child, index) => ({ ...child, isVisible: index === 0 })),
    })).toEqual({ checked: false, mixed: true })
    expect(getLayerVisibilityCheckboxState({ ...layer, isVisible: true,
      children: layer.children.map((child) => ({ ...child, isVisible: false })),
    })).toEqual({ checked: false, mixed: false })
  })
  it('shows Search Areas as mixed when some areas are shown and some hidden, as Everyone does [DON-406]', () => {
    const layer = findCatalogNode(createRoot(), 'layer:drawings:search-area')!
    if (layer.kind !== 'layer') throw new Error('Expected search area layer')
    const area = layer.children[0]!
    const areas = [area, { ...area, id: 'feature:drawing:drawing-2' }, { ...area, id: 'feature:drawing:drawing-3' }]
    const withShown = (layerVisible: boolean, shown: readonly boolean[]) => getLayerVisibilityCheckboxState({
      ...layer, isVisible: layerVisible, children: areas.map((child, index) => ({ ...child, isVisible: shown[index]! })),
    })

    expect(withShown(true, [false, true, false])).toEqual({ checked: false, mixed: true })
    expect(withShown(true, [true, true, true])).toEqual({ checked: true, mixed: false })
    expect(withShown(true, [false, false, false])).toEqual({ checked: false, mixed: false })
    // A hidden layer draws none of its areas, whatever each area says.
    expect(withShown(false, [true, true, true])).toEqual({ checked: false, mixed: false })
  })
  it('builds operator inspection rows for tracking, measurement, and feature nodes', () => {
    const root = createRoot()

    expect(findCatalogNode(root, 'layer:tracking:devices')?.displayLabel).toBe('Current Location')
    expect(findCatalogNode(root, 'layer:tracking:devices')?.children).toHaveLength(2)
    expect(findCatalogNode(root, 'layer:tracking:breadcrumbs')?.children).toHaveLength(2)

    expect(buildLayerInspectionRows(findCatalogNode(root, 'layer:tracking:devices')!, {
      trackingDeviceCount: 2,
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toContainEqual({ label: 'Current Locations', value: '2' })

    expect(buildLayerInspectionRows(findCatalogNode(root, 'layer:tracking:breadcrumbs')!, {
      trackingDeviceCount: 2,
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toContainEqual({ label: 'Breadcrumb Points', value: '8' })

    expect(buildLayerInspectionRows(findCatalogNode(root, 'layer:map-tools:measurements')!, {
      trackingDeviceCount: 2,
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toContainEqual({ label: 'Active Measurements', value: '3' })

    expect(buildLayerInspectionRows(findCatalogNode(root, 'feature:marker:marker-1')!, {
      trackingDeviceCount: 2,
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toContainEqual({ label: 'Marker Type', value: 'clue' })
  })

  it('keeps row count labels stable for operator-visible layer totals', () => {
    const root = createRoot()

    expect(getLayerNodeCountLabel(findCatalogNode(root, 'group:tracking')!, {
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toBe('2')
    expect(getLayerNodeCountLabel(findCatalogNode(root, 'layer:tracking:breadcrumbs')!, {
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toBe('8')
    expect(getLayerNodeCountLabel(findCatalogNode(root, 'layer:map-tools:measurements')!, {
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toBe('3')
    expect(getLayerNodeCountLabel(findCatalogNode(root, getDeviceFeatureNodeId('alpha'))!, {
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toBe('')
    expect(getLayerNodeCountLabel(findCatalogNode(root, getBreadcrumbDeviceFeatureNodeId('alpha'))!, {
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toBe('')
  })

  it('normalizes layer node ids into stable test ids', () => {
    expect(toLayerTreeTestId('layer:map-tools:measurements')).toBe('layer-map-tools-measurements')
  })

  it('formats device Last Seen as explicit operator local time [DON-267]', () => {
    const root = createRoot()
    expect(buildLayerInspectionRows(findCatalogNode(root, getDeviceFeatureNodeId('alpha'))!, {
      trackingDeviceCount: 2,
      trackingBreadcrumbCount: 8,
      measurementCount: 3,
    })).toContainEqual({
      label: 'Last Seen',
      value: expect.stringMatching(/^10\/04\/2026, \d{2}:00:00 GMT[+-]\d{2}:\d{2} \(.+\)$/u),
    })
  })
})

function createRoot() {
  return buildLayerCatalogTree({
    missionId: 'mission-1',
    devices: [createDevice('alpha', 'Alpha Team'), createDevice('bravo', 'Bravo Team')],
    markers: [createMarker()],
    drawings: [createDrawing()],
    gpxImports: [],
    metadataEntries: [],
  })
}

function createDevice(deviceId: string, name: string): NormalizedTrackingDevice {
  return {
    device_id: deviceId,
    name,
    last_seen: '2026-04-10T10:00:00.000Z',
    status: 'online',
    unique_id: null,
    category: null,
  }
}

function createMarker(): Marker {
  return {
    id: 'marker-1',
    mission_id: 'mission-1',
    type: 'clue',
    name: 'Boot Print',
    description: null,
    lat: 52,
    lon: -9.7,
    irish_grid_e: 496584,
    irish_grid_n: 591256,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
    display_order: 1,
    subject_category: null,
    clue_type: 'Footprint',
    confidence: 0.5,
    found_by: 'Team 1',
    hazard_type: null,
    severity: null,
    condition: null,
    treatment: null,
    evacuation_priority: null,
    updated_by: null,
    coordinator_ids: null,
    attachment_path: null,
  }
}

function createDrawing(): Drawing {
  return {
    id: 'drawing-1',
    mission_id: 'mission-1',
    type: 'search_area',
    name: 'Sector Alpha',
    description: null,
    color: null,
    width: null,
    distance_m: null,
    temporary_measure: null,
    label: null,
    display_order: 1,
    geometry_json: '{}',
    metadata_json: null,
    created_at: '2026-04-10T10:00:00.000Z',
    updated_at: '2026-04-10T10:00:00.000Z',
  }
}
