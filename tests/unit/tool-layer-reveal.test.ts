import { afterEach, describe, expect, it } from 'vitest'

import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import { getDrawingLayerNodeId, MAP_TOOLS_GROUP_NODE_ID } from '../../src/features/layers/layer-catalog-ids'
import { applyLayerCatalogController, applyLayerCatalogRuntime, useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import type { LayerCatalogMetadataEntry, PatchLayerCatalogMetadataInput } from '../../src/features/layers/layer-catalog-types'
import { useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { ensureToolLayerShown, startToolLayerReveal } from '../../src/features/layers/tool-layer-reveal'
import { useMissionStore } from '../../src/features/mission/mission-store'

const SEARCH_AREAS = getDrawingLayerNodeId('search_area')
const hidden = (nodeId: string, parentNodeId: string | null, nodeKind: 'group' | 'layer'): LayerCatalogMetadataEntry => ({
  missionId: 'mission-1', nodeId, parentNodeId, nodeKind, alias: null, isFavorite: false, isVisible: false, displayOrder: 0, metadataJson: null, updatedAt: '2026-04-10T10:00:00.000Z',
})

/** The real catalog runtime with Map Tools and Search Areas saved hidden; each save held until released. */
async function catalog(options: { readonly fail?: boolean } = {}) {
  let entries: readonly LayerCatalogMetadataEntry[] = [hidden(MAP_TOOLS_GROUP_NODE_ID, 'root:mission-catalog', 'group'), hidden(SEARCH_AREAS, MAP_TOOLS_GROUP_NODE_ID, 'layer')]
  const held: Array<() => void> = []
  const controller = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: async () => entries,
      patchMetadata: (input: PatchLayerCatalogMetadataInput) => new Promise<readonly LayerCatalogMetadataEntry[]>((resolve, reject) => {
        held.push(() => {
          if (options.fail === true) { reject(new Error('disk unavailable')); return }
          const result = applyLayerCatalogPatches(entries, input, '2026-04-10T11:00:00.000Z')
          entries = result.entries
          resolve(result.changed)
        })
      }),
    },
    applyRuntime: applyLayerCatalogRuntime,
  })
  applyLayerCatalogController(controller)
  await controller.refreshCatalog({ missionId: 'mission-1', devices: [], markers: [], drawings: [], helicopters: [], gpxImports: [], measurements: [] })
  return {
    releaseOne: async () => {
      for (let round = 0; round < 10 && held.length === 0; round += 1) await new Promise((resolve) => setTimeout(resolve, 0))
      held.shift()?.()
    },
  }
}

describe('a new drawing waits for its layer to be shown [DON-406 r4]', () => {
  afterEach(() => {
    useLayerVisibilitySaveStore.setState({ pending: 0, error: null })
    useLayerCatalogStore.setState(useLayerCatalogStore.getInitialState())
  })

  it('waits for the reveal started when the tool was chosen, then lets the save go ahead', async () => {
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    const store = await catalog()
    startToolLayerReveal(SEARCH_AREAS)
    let answer: string | null | undefined
    const ensured = ensureToolLayerShown(SEARCH_AREAS).then((value) => { answer = value })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(answer).toBeUndefined()
    await store.releaseOne()
    await ensured
    expect(answer).toBeNull()
  })

  it('says why when the layer cannot be shown, after one more try', async () => {
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    const store = await catalog({ fail: true })
    startToolLayerReveal(SEARCH_AREAS)
    const ensured = ensureToolLayerShown(SEARCH_AREAS)
    await store.releaseOne()
    await store.releaseOne()
    expect(await ensured).toMatch(/^Search Areas could not be shown on the map \(disk unavailable\)$/u)
  })
})
