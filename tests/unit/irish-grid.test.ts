import { describe, expect, it } from 'vitest'
import { gridLines } from '../../src/features/map/irish-grid'
import { wgs84ToTM65 } from '../../src/lib/coordinates'
import { discoveryGridStatus, observeDiscoveryRequest, receiveDiscoveryTile } from '../../src/features/map/discovery-grid-source'

describe('offline Discovery Irish Grid [DON-346]', () => {
  it('passes through the independently projected TM65 crossing southwest of V 80269 84392, not the ITM crossing', () => {
    const lines = gridLines({ west: -9.76, east: -9.73, south: 51.99, north: 52.01 })
    for (const [axis, km] of [['E', 80], ['N', 84]] as const) {
      const line = lines.find(l => l.axis === axis && l.km === km)!
      expect(line.label).toBe(axis + ' 0' + km)
      expect(line.points.some(([lon, lat]) =>
        Math.abs(lon + 9.7478425032) < 1e-6 && Math.abs(lat - 51.9955909199) < 1e-6)).toBe(true)
      for (const [lon, lat] of line.points) {
        expect(wgs84ToTM65(lat, lon)[axis === 'E' ? 0 : 1]).toBeCloseTo(km * 1000, 2)
      }
    }
  })

  it('retains the hundred km digit across square boundaries and rejects invalid views', () => {
    const bounds = { west: -9.49, east: -9.43, south: 52.15, north: 52.20 }
    expect(gridLines(bounds).map(l => l.label)).toEqual(expect.arrayContaining(['E 099', 'E 100', 'N 104']))
    for (const west of [NaN, Infinity, -181, 90]) expect(() => gridLines({...bounds, west})).toThrow()
    expect(gridLines({west: -5.7, east: -5.5, south: 54.3, north: 54.4}).length).toBeGreaterThan(1)
    expect(gridLines({west: -5.7, east: -5.5, south: 53.3, north: 53.4})).toHaveLength(0)
  })

  it('isolates live, Replay and old source requests and suppresses online combinations, not explicit gaps', () => {
    const live = {}, replay = {}
    const tiles = [{z: 13, x: 3874, y: 2705}, {z: 13, x: 3875, y: 2705}]
    const request = (source: object, x: number) => observeDiscoveryRequest(
      'sartracker-official-map://tile/official_discovery_topo/13/' + x + '/2705.png', source)
    const stale = request(live, 3874)
    receiveDiscoveryTile(request(live, 3874), 'online')
    receiveDiscoveryTile(stale, 'local')
    receiveDiscoveryTile(request(live, 3875), 'local')
    receiveDiscoveryTile(request(replay, 3874), 'local')
    expect(discoveryGridStatus(replay, tiles)).toMatch(/unconfirmed/i)
    receiveDiscoveryTile(request(replay, 3875), 'missing')
    expect(discoveryGridStatus(replay, tiles)).toBe('')
    expect(discoveryGridStatus(live, tiles)).toMatch(/online/i)
    expect(discoveryGridStatus({}, tiles)).toMatch(/unconfirmed/i)
    expect(discoveryGridStatus(replay, tiles.slice(1))).toMatch(/missing/i)
  })
})
