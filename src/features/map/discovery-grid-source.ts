import { OFFICIAL_MAP_TILE_PROTOCOL, parseOfficialMapTileUrl } from './official-map-export'

export const DISCOVERY = 'official_discovery_topo'
export const GRID_UNCONFIRMED = 'Irish Grid hidden. Map source unconfirmed. Reopen Discovery to retry.'
type Tile = { x: number; y: number; z: number }
type Observation = { origin: 'local' | 'online' | 'missing' | 'unknown' }
// A raster source object belongs to one camera and one installation. Never infer
// local imagery from the absence of an online warning in another camera's cache.
const sources = new WeakMap<object, Map<string, Observation>>()
const pending = new WeakMap<object, Observation>()

/** The raster's canonical ID also covers repeated world copies and overzoom. */
function key(tile: Tile): string {
  return [tile.z, tile.x, tile.y].join('/')
}

/** MapLibre passes this request object to the custom protocol. If identity is lost we fail closed. */
export function observeDiscoveryRequest(url: string, source: object | undefined) {
  const request = { url }
  if (source && url.startsWith(OFFICIAL_MAP_TILE_PROTOCOL + '://tile/' + DISCOVERY + '/')) {
    const tiles = sources.get(source) ?? new Map<string, Observation>()
    sources.set(source, tiles)
    const id = key(parseOfficialMapTileUrl(url))
    const observation: Observation = { origin: 'unknown' }
    pending.set(request, observation)
    tiles.delete(id)
    tiles.set(id, observation)
    if (tiles.size > 4096) tiles.delete(tiles.keys().next().value!)
  }
  return request
}

/** A superseded or aborted fetch can update only its own detached observation. */
export function receiveDiscoveryTile(request: object, origin: Observation['origin']) {
  const observation = pending.get(request)
  if (observation) observation.origin = origin
}

/** A decoder error can leave parent imagery visible even after a successful download. */
export function invalidateDiscoveryTile(source: object, tile: Tile | undefined) {
  if (tile) sources.get(source)?.delete(key(tile))
  else sources.delete(source)
}

/** A known coverage hatch is safe alongside local detail. Never combine with printed online grids. */
export function discoveryGridStatus(source: object, visible: readonly Tile[]): string {
  const tiles = sources.get(source)
  const origins = visible.map(tile => tiles?.get(key(tile))?.origin)
  if (origins.includes('online')) return 'Irish Grid hidden. This view uses online maps with possible printed lines. Check references with the cursor.'
  if (!origins.length || origins.some(origin => origin !== 'local' && origin !== 'missing')) {
    return GRID_UNCONFIRMED
  }
  return origins.includes('local') ? '' : 'Irish Grid hidden. Offline imagery missing throughout this view.'
}
