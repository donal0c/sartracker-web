import type { Map as MapLibreMap } from 'maplibre-gl'
import { expect, it, vi } from 'vitest'
import { visibleBasemapHealth } from '../../src/features/map/visible-basemap-health'

/** Model an ideal tile and its retained substitute in the same source. */
function view() {
  const detail = { state: 'loaded', aborted: false }
  const parent = { state: 'errored', aborted: false }
  const manager = {
    used: true,
    getSource: () => ({ type: 'raster', tileSize: 256, minzoom: 0, maxzoom: 17, roundZoom: true }),
    getTile: (id: string) => id === 'detail' ? detail : id === 'parent' ? parent : undefined,
  }
  const coveringTiles = vi.fn(() => ['detail'])
  const map = { style: { tileManagers: { opentopomap: manager } }, coveringTiles } as unknown as MapLibreMap
  const health = (settled = true) => visibleBasemapHealth(map, 'opentopomap', settled)
  return { detail, parent, manager, coveringTiles, health, map }
}

it('checks only the selected source at the zoom requested for each visible tile', () => {
  const { health, coveringTiles, detail, parent } = view()
  expect(health().status).toBe('ready')
  expect(coveringTiles).toHaveBeenCalledWith({ tileSize: 256, minzoom: 0, maxzoom: 17, roundZoom: true })
  parent.state = 'loaded'
  detail.state = 'errored'
  expect(health().status).toBe('degraded')
  expect(health(false).status).toBe('degraded')
  detail.state = 'loaded'
  expect(health().status).toBe('ready')
})

it('does not count a cancelled request or a hidden source as a visible failure', () => {
  const { health, manager, detail } = view()
  detail.state = 'errored'
  detail.aborted = true
  expect(health(false).status).toBe('loading')
  detail.aborted = false
  manager.used = false
  expect(health(false).status).toBe('loading')
  expect(health().message).toContain('unverified')
})

it('withholds readiness if the selected source or part of its visible tile set is unknown', () => {
  const { health, map, coveringTiles } = view()
  expect(visibleBasemapHealth(map, 'esri_topo', true).message).toContain('unverified')
  for (const tiles of [[], ['detail', 'absent']]) {
    coveringTiles.mockReturnValue(tiles)
    expect(health(false).status).toBe('loading')
    expect(health().message).toContain('unverified')
  }
})
