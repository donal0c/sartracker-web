import { expect, it } from 'vitest'
import { describeDiscovery, recordDiscoveryTile, resetDiscoveryTiles } from '../../src/features/map/discovery-notice'

it('only reports z19 enlargement after receiving actual imagery', () => {
  const view = { west: 0, east: 0.0001, south: -0.0001, north: 0 }
  const url = 'sartracker-official-map://tile/official_discovery_topo/19/262144/262144.png'
  resetDiscoveryTiles()
  expect(describeDiscovery(view, 20)).not.toContain('Enlarged')
  recordDiscoveryTile(url, { discovery: 'missing' })
  expect(describeDiscovery(view, 20)).not.toContain('Enlarged')
  recordDiscoveryTile(url, {})
  expect(describeDiscovery(view, 20)).toContain('Enlarged from z19')
  resetDiscoveryTiles()
})

it('binds the warning to map position, zoom and package changes', () => {
  const view = { west: 1, east: 100, north: -1, south: -20 }
  const url = 'sartracker-official-map://tile/official_discovery_topo/2/'
  recordDiscoveryTile(url + '2/2.png?revision=12', { sourceZoom: 1 })
  recordDiscoveryTile(url + '3/2.png', { discovery: 'online' })
  expect(describeDiscovery(view, 2)).toContain('Enlarged from z1')
  expect(describeDiscovery(view, 2)).toContain('online')
  expect(describeDiscovery({ ...view, east: 20 }, 2)).not.toContain('online')
  expect(describeDiscovery(view, 3)).not.toContain('Enlarged')
  recordDiscoveryTile(url + '2/2.png', { discovery: 'missing' })
  expect(describeDiscovery(view, 2)).toContain('missing')
  resetDiscoveryTiles()
  expect(describeDiscovery(view, 2)).not.toContain('missing')
})
