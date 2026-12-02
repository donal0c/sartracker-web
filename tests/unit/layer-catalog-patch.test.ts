import { describe, expect, it } from 'vitest'

import { applyLayerCatalogPatches } from '../../src/features/layers/layer-catalog-patch'
import type { LayerCatalogMetadataEntry } from '../../src/features/layers/layer-catalog-types'

const stored: readonly LayerCatalogMetadataEntry[] = [{
  missionId: 'mission-1', nodeId: 'feature:marker:m1', parentNodeId: 'layer:markers:casualty', nodeKind: 'feature_item',
  alias: 'Walker', isFavorite: true, isVisible: false, displayOrder: 3, metadataJson: '{"k":1}', updatedAt: '2026-04-10T10:00:00.000Z',
}]
const defaults = { isVisible: true, alias: null, displayOrder: 0 }

describe('browser layer catalog change, all or nothing [DON-406]', () => {
  it('changes only the named fields and keeps the rest as stored', () => {
    const { entries, changed } = applyLayerCatalogPatches(stored, { missionId: 'mission-1', patches: [
      { nodeId: 'feature:marker:m1', parentNodeId: 'layer:markers:casualty', nodeKind: 'feature_item', defaults, alias: 'Casualty' },
      { nodeId: 'feature:marker:m2', parentNodeId: 'layer:markers:casualty', nodeKind: 'feature_item', defaults: { ...defaults, isVisible: false }, alias: 'New' },
    ] }, '2026-04-10T11:00:00.000Z')
    expect(changed[0]).toMatchObject({ alias: 'Casualty', isVisible: false, isFavorite: true, displayOrder: 3, metadataJson: '{"k":1}' })
    expect(changed[1]).toMatchObject({ nodeId: 'feature:marker:m2', alias: 'New', isVisible: false })
    expect(entries.map((entry) => entry.nodeId)).toEqual(['feature:marker:m1', 'feature:marker:m2'])
  })

  it('throws, and returns nothing to save, when any row is invalid', () => {
    expect(() => applyLayerCatalogPatches(stored, { missionId: 'mission-1', patches: [
      { nodeId: 'feature:marker:m1', parentNodeId: 'layer:markers:casualty', nodeKind: 'feature_item', defaults, isVisible: true },
      { nodeId: 'x', parentNodeId: null, nodeKind: 'bogus' as never, defaults, isVisible: true },
    ] }, '2026-04-10T11:00:00.000Z')).toThrow(/unknown node kind/u)
    expect(stored[0]?.isVisible).toBe(false)
  })
})
