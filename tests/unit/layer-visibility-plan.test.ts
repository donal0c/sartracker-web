import { describe, expect, it } from 'vitest'

import { buildLayerCatalogTree } from '../../src/features/layers/layer-catalog-builder'
import {
  GPX_TRACKS_GROUP_NODE_ID,
  getDeviceFeatureNodeId,
  getGpxImportFeatureNodeId,
  getGpxImportLayerNodeId,
  MAP_TOOLS_GROUP_NODE_ID,
  TRACKING_BREADCRUMBS_LAYER_NODE_ID,
  TRACKING_DEVICES_LAYER_NODE_ID,
  TRACKING_GROUP_NODE_ID,
} from '../../src/features/layers/layer-catalog-ids'
import { isHiddenByAncestor, planLayerVisibilityChange } from '../../src/features/layers/layer-visibility-plan'

const SEARCH_AREAS = 'layer:drawings:search-area'
const area = (id: string) => `feature:drawing:${id}`

function catalog(options: {
  readonly saved: ReadonlyArray<readonly [string, string | null, string, boolean]>
  readonly drawings?: readonly string[]
  readonly gpx?: readonly string[]
  readonly devices?: readonly string[]
}) {
  return buildLayerCatalogTree({
    missionId: 'mission-1',
    devices: (options.devices ?? []).map((id) => ({ id: `device-${id}`, mission_id: 'mission-1', device_id: id, name: `Team ${id}`, color: '#38bdf8', last_seen: '2026-04-10T10:00:00.000Z', status: 'online' })),
    markers: [],
    drawings: (options.drawings ?? []).map((id) => ({ id, mission_id: 'mission-1', type: 'search_area', name: `Sector ${id}`, description: null, color: null, geometry_json: '{}', display_order: 1, created_at: '2026-04-10T10:00:00.000Z', updated_at: '2026-04-10T10:00:00.000Z' })),
    helicopters: [],
    gpxImports: (options.gpx ?? []).map((id) => ({ id, mission_id: 'mission-1', source_path: `/t/${id}.gpx`, file_name: `${id}.gpx`, display_name: `Track ${id}`, geometry_json: '{}', metadata_json: null })),
    measurements: [],
    metadataEntries: options.saved.map(([nodeId, parentNodeId, nodeKind, isVisible]) => ({
      missionId: 'mission-1', nodeId, parentNodeId, nodeKind, alias: null, isFavorite: false, isVisible,
      displayOrder: 10, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z',
    })),
    coverage: { devices: [], periods: [] },
  } as never)
}

const asRecord = (changes: ReadonlyArray<{ nodeId: string; visible: boolean }>) =>
  Object.fromEntries(changes.map((change) => [change.nodeId, change.visible]))

describe('one show or hide is planned as one change [DON-406]', () => {
  it('Search Areas off, one area on: the others stay hidden and the layer comes on, in one change', () => {
    const root = catalog({
      drawings: ['a', 'b', 'c'],
      saved: [[SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer', false], ...['a', 'b', 'c'].map((id) => [area(id), SEARCH_AREAS, 'feature_item', false] as const)],
    })
    // a and c are already saved hidden, so the change only writes b and the layer.
    expect(asRecord(planLayerVisibilityChange(root, area('b'), true, { revealAncestors: true }))).toEqual({
      [area('b')]: true, [SEARCH_AREAS]: true,
    })
  })

  it('a GPX track that was hidden only by the GPX Tracks group stays hidden when another track is shown', () => {
    // Track "new" arrived from a watched folder after the group was hidden, so it has no saved row.
    const root = catalog({
      gpx: ['old', 'new'],
      saved: [
        [GPX_TRACKS_GROUP_NODE_ID, null, 'group', false],
        [getGpxImportLayerNodeId('old'), GPX_TRACKS_GROUP_NODE_ID, 'layer', false],
        [getGpxImportFeatureNodeId('old'), getGpxImportLayerNodeId('old'), 'feature_item', false],
      ],
    })
    const plan = asRecord(planLayerVisibilityChange(root, getGpxImportFeatureNodeId('old'), true, { revealAncestors: true }))
    expect(plan[GPX_TRACKS_GROUP_NODE_ID]).toBe(true)
    expect(plan[getGpxImportLayerNodeId('old')]).toBe(true)
    expect(plan[getGpxImportFeatureNodeId('old')]).toBe(true)
    expect(plan[getGpxImportLayerNodeId('new')]).toBe(false)
    expect(plan[getGpxImportFeatureNodeId('new')]).toBe(false)
  })

  it('one person shown under a hidden Tracking group: other trails stay hidden and the Location layer is not switched on', () => {
    const root = catalog({
      devices: ['1', '2'],
      saved: [[TRACKING_GROUP_NODE_ID, null, 'group', false], [TRACKING_DEVICES_LAYER_NODE_ID, TRACKING_GROUP_NODE_ID, 'layer', false]],
    })
    const plan = asRecord(planLayerVisibilityChange(root, getDeviceFeatureNodeId('1'), true, { revealAncestors: true }))
    expect(plan[TRACKING_GROUP_NODE_ID]).toBe(true)
    expect(plan[getDeviceFeatureNodeId('1')]).toBe(true)
    expect(plan[TRACKING_DEVICES_LAYER_NODE_ID]).toBeUndefined()
    // Person 2 already inherits hidden from Current Location, so nothing is written for them.
    expect(plan[getDeviceFeatureNodeId('2')]).not.toBe(true)
    expect(plan[TRACKING_BREADCRUMBS_LAYER_NODE_ID]).toBe(false)
  })

  it('Tracking saved off with each person on: showing one person keeps the other hidden (13.8 People state)', () => {
    const root = catalog({
      devices: ['1', '2'],
      saved: [
        [TRACKING_GROUP_NODE_ID, null, 'group', false],
        [getDeviceFeatureNodeId('1'), TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item', true],
        [getDeviceFeatureNodeId('2'), TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item', true],
      ],
    })
    const plan = asRecord(planLayerVisibilityChange(root, getDeviceFeatureNodeId('1'), true, { revealAncestors: true }))
    expect(plan).toMatchObject({ [TRACKING_GROUP_NODE_ID]: true, [getDeviceFeatureNodeId('1')]: true, [getDeviceFeatureNodeId('2')]: false })
  })

  it('Map Tools off with Search Areas on: showing one area keeps the other areas hidden', () => {
    const root = catalog({
      drawings: ['a', 'b'],
      saved: [[MAP_TOOLS_GROUP_NODE_ID, null, 'group', false], [SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer', true]],
    })
    expect(asRecord(planLayerVisibilityChange(root, area('a'), true, { revealAncestors: true }))).toMatchObject({
      [MAP_TOOLS_GROUP_NODE_ID]: true, [area('a')]: true, [area('b')]: false,
    })
  })

  it('a tool reveal shows the layer and the groups above it, but not the hidden items in that layer', () => {
    const root = catalog({
      drawings: ['a', 'b'],
      saved: [[MAP_TOOLS_GROUP_NODE_ID, null, 'group', false], [SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer', false], [area('a'), SEARCH_AREAS, 'feature_item', false]],
    })
    const plan = asRecord(planLayerVisibilityChange(root, SEARCH_AREAS, true, { revealAncestors: true, nodeOnly: true }))
    expect(plan[MAP_TOOLS_GROUP_NODE_ID]).toBe(true)
    expect(plan[SEARCH_AREAS]).toBe(true)
    // Already saved hidden: nothing to write.
    expect(plan[area('a')]).toBeUndefined()
    // Hidden only because Search Areas was off: stays hidden when the tool opens the layer.
    expect(plan[area('b')]).toBe(false)
  })

  it('hiding a layer hides it and everything under it; showing without reveal leaves the layer above alone', () => {
    const root = catalog({ drawings: ['a', 'b'], saved: [[SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer', false]] })
    expect(asRecord(planLayerVisibilityChange(root, SEARCH_AREAS, false))).toEqual({ [SEARCH_AREAS]: false, [area('a')]: false, [area('b')]: false })
    expect(asRecord(planLayerVisibilityChange(root, area('a'), true))).toEqual({ [area('a')]: true })
  })
})

describe('an item under a hidden layer is not shown as ticked (13.8 missions) [DON-406]', () => {
  it('is hidden by its layer or group, but a person under the per-person Location layer is not', () => {
    const root = catalog({
      drawings: ['a'], devices: ['1'],
      saved: [
        [SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer', false], [area('a'), SEARCH_AREAS, 'feature_item', true],
        [TRACKING_DEVICES_LAYER_NODE_ID, TRACKING_GROUP_NODE_ID, 'layer', false], [getDeviceFeatureNodeId('1'), TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item', true],
      ],
    })
    expect(isHiddenByAncestor(root, area('a'))).toBe(true)
    expect(isHiddenByAncestor(root, getDeviceFeatureNodeId('1'))).toBe(false)
    expect(isHiddenByAncestor(root, SEARCH_AREAS)).toBe(false)
  })
})
