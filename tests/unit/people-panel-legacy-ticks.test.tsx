// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PeoplePanel } from '../../src/components/workspace/people-panel'
import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { applyLayerCatalogController, applyLayerCatalogRuntime } from '../../src/features/layers/layer-catalog-store'
import { getBreadcrumbDeviceFeatureNodeId, getDeviceFeatureNodeId, TRACKING_DEVICES_LAYER_NODE_ID, TRACKING_GROUP_NODE_ID } from '../../src/features/layers/layer-catalog-ids'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { PersonRow } from '../../src/features/workspace/people-model'

const row = (nodeId: string, parentNodeId: string | null, nodeKind: LayerCatalogMetadataEntry['nodeKind'], isVisible: boolean): LayerCatalogMetadataEntry => ({
  missionId: 'mission-1', nodeId, parentNodeId, nodeKind, alias: null, isFavorite: false, isVisible, displayOrder: 0, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z',
})
const person = (deviceId: string): PersonRow => ({
  deviceId, name: `Walker ${deviceId}`, statusText: 'Live', tone: 'ok', canZoom: false, latitude: null, longitude: null,
  positionHidden: useLayerVisibilityStore.getState().hiddenDeviceIds.includes(deviceId), canAcknowledge: false,
  attentionAcknowledged: false, urgency: 9, onlyPaused: false, lastContact: 'Unknown',
  cardStatus: 'No position', cardWarning: true,
})

/** A 13.8 mission: Tracking saved off, each person saved on. */
async function startLegacyCatalog() {
  let entries: readonly LayerCatalogMetadataEntry[] = [
    row(TRACKING_GROUP_NODE_ID, null, 'group', false),
    row(getDeviceFeatureNodeId('a'), TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item', true),
    row(getDeviceFeatureNodeId('b'), TRACKING_DEVICES_LAYER_NODE_ID, 'feature_item', true),
  ]
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: async () => entries,
      patchMetadata: async (input: PatchLayerCatalogMetadataInput) => {
        const result = applyLayerCatalogPatches(entries, input, '2026-04-10T11:00:00.000Z')
        entries = result.entries
        return result.changed
      },
    },
    applyRuntime: applyLayerCatalogRuntime,
  })
  applyLayerCatalogController(controller)
  const device = (id: string) => ({ device_id: id, name: `Walker ${id}`, status: 'online', last_seen: '2026-04-10T10:00:00.000Z', unique_id: null, category: null })
  await controller.refreshCatalog({ missionId: 'mission-1', devices: [device('a'), device('b')] as never, markers: [], drawings: [], helicopters: [], gpxImports: [], measurements: [] })
  return { saved: () => new Map(entries.map((entry) => [entry.nodeId, entry.isVisible])) }
}

describe('People does not tick a person the map is hiding (13.8 missions) [DON-406 r2]', () => {
  let host: HTMLDivElement
  let root: Root
  const tick = (id: string) => host.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!
  const render = () => act(() => root.render(createElement(PeoplePanel, { people: [person('a'), person('b')], onClose: () => undefined, onOpenMission: () => undefined })))

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    useLayerVisibilitySaveStore.setState({ pending: 0, error: null })
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  it('shows both people unticked while Tracking is off, and ticking one shows only that one', async () => {
    const catalog = await startLegacyCatalog()
    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(false)
    render()
    for (const id of ['ws-position-a', 'ws-position-b', 'ws-trail-a', 'ws-trail-b', 'ws-all-positions', 'ws-all-trails']) {
      expect(tick(id).checked).toBe(false)
    }

    await act(async () => { tick('ws-position-a').click() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    render()

    expect(useLayerVisibilityStore.getState().groupVisibility.tracking).toBe(true)
    expect(useLayerVisibilityStore.getState().hiddenDeviceIds).toEqual(['b'])
    expect(catalog.saved().get(getDeviceFeatureNodeId('b'))).toBe(false)
    expect(catalog.saved().get(getBreadcrumbDeviceFeatureNodeId('a'))).not.toBe(true)
    expect(tick('ws-position-a').checked).toBe(true)
    expect(tick('ws-position-b').checked).toBe(false)
  })
})
