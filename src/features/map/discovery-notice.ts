import type { Map as MapLibreMap } from 'maplibre-gl'
import type { ElectronOfficialMapTileResponse } from '../../types/electron-bridge'
import { latitudeToTileY, longitudeToTileX, type OfflineMapCoverageBounds } from './offline-map-coverage'
import { parseOfficialMapTileUrl, type OfficialMapTileRequest } from './official-map-export'

type Origin = Pick<ElectronOfficialMapTileResponse, 'discovery' | 'sourceZoom'>
// Keep source exceptions and z19 hits for overzoom. Never keep imagery or use this as coverage proof.
const observations = new Map<string, OfficialMapTileRequest & Origin>()

/** Forget the previous installation, including recently visited parts of the map. */
export function resetDiscoveryTiles() {
  observations.clear()
}

/** Remember which requests used enlarged, overview, missing or online imagery. */
export function recordDiscoveryTile(url: string, origin: Origin | null) {
  if (!url.includes('/official_discovery_topo/')) return
  const tile = parseOfficialMapTileUrl(url)
  const key = `${tile.z}/${tile.x}/${tile.y}`
  observations.delete(key)
  if (!origin) return
  const { discovery, sourceZoom } = origin
  if (discovery === undefined && sourceZoom === undefined && tile.z !== 19) return
  observations.set(key, { ...tile, ...(discovery && { discovery }), ...(sourceZoom !== undefined && { sourceZoom }) })
  if (observations.size > 2048) observations.delete(observations.keys().next().value!)
}

/** Summarize received images in this viewport, independent of the offline-only check. */
export function describeDiscovery(view: OfflineMapCoverageBounds, zoom: number): string {
  const z = Math.min(19, zoom)
  const west = longitudeToTileX(view.west, z)
  const east = longitudeToTileX(view.east, z)
  const north = latitudeToTileY(view.north, z)
  const south = latitudeToTileY(view.south, z)
  const kinds = new Set<Origin['discovery']>()
  const levels = new Set<number>()
  for (const tile of observations.values()) {
    if (tile.z !== z || tile.x < west || tile.x > east || tile.y < north || tile.y > south) continue
    kinds.add(tile.discovery)
    if (tile.sourceZoom !== undefined) levels.add(tile.sourceZoom)
    else if (zoom > z && tile.discovery !== 'missing') levels.add(z)
  }
  const notes = []
  if (kinds.has('missing')) notes.push('Offline imagery missing in places.')
  if (kinds.has('online')) notes.push('Uses online imagery.')
  if (kinds.has('overview')) notes.push(`Overview at z${z}.`)
  if (levels.size) notes.push(`Enlarged from z${[...levels].sort((a,b) => a-b).join('/z')}. No extra detail.`)
  return notes.join(' ')
}

/** Keep live and Replay warnings aligned with their own map camera, including cached revisits. */
export function watchDiscovery(map: MapLibreMap, publish: (message: string) => void) {
  let frame = 0
  function update() {
    frame = 0
    const bounds = map.getBounds()
    publish(describeDiscovery({
      west: bounds.getWest(), east: bounds.getEast(), north: bounds.getNorth(), south: bounds.getSouth(),
    }, Math.round(map.getZoom() + 1)))
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(update)
  }
  schedule()
  map.on('moveend', schedule)
  map.on('idle', schedule)
  map.on('sourcedata', schedule)
  return () => {
    cancelAnimationFrame(frame)
    map.off('moveend', schedule)
    map.off('idle', schedule)
    map.off('sourcedata', schedule)
  }
}
