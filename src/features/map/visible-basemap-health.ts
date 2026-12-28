import type { Map as MapLibreMap } from 'maplibre-gl'
import { getRenderableMapLabel, isOfficialMapId, type RenderableMapId } from '../../lib/map-config'
import {
  createDegradedMapHealth, createLoadingMapHealth, createReadyMapHealth, type MapHealth,
} from '../../lib/map-health'

/**
 * MapLibre counts errored tiles as loaded and may paint parents behind them.
 * Inspect only the selected raster's ideal tiles. This also catches missing
 * (404) tiles, for which MapLibre emits no error event. Keep the dependency
 * on MapLibre 5's typed tile manager here, away from the React lifecycle.
 */
export function visibleBasemapHealth(map: MapLibreMap, id: RenderableMapId, settled: boolean): {
  health: MapHealth
  pending: boolean
} {
  const label = getRenderableMapLabel(id)
  const unknown = () => ({
    health: settled
      ? createDegradedMapHealth(label, 'Map detail unverified. Check another map.')
      : createLoadingMapHealth(label),
    pending: false,
  })
  const manager = map.style?.tileManagers?.[id]
  if (!manager?.used || !manager.getTile || !manager.getSource) return unknown()
  const source = manager.getSource()
  if (source.type !== 'raster') return unknown()
  const tiles = map.coveringTiles({
    tileSize: source.tileSize,
    minzoom: source.minzoom,
    maxzoom: source.maxzoom,
    roundZoom: source.roundZoom ?? false,
  })
  if (!tiles.length) return unknown()
  let complete = true
  let pending = false
  let failed = false
  for (const tileId of tiles) {
    const tile = manager.getTile(tileId)
    if (tile?.state !== 'loaded' || tile.aborted) complete = false
    if (!tile || tile.aborted) continue
    if (tile.state === 'errored') failed = true
    if (tile.state === 'loading' || tile.state === 'reloading' || tile.state === 'expired') pending = true
  }
  if (failed) return {
    health: createDegradedMapHealth(label, 'Some tiles failed to load. Detail may be missing. Check another map.'),
    pending,
  }
  // An earlier tile error can make MapLibre report idle even while a
  // different visible request is still in flight.
  if (pending) return { health: createLoadingMapHealth(label), pending }
  if (!complete) return unknown()
  // Official packages can return a valid image showing no-coverage hatching.
  // Only Check View can establish offline coverage.
  return {
    health: isOfficialMapId(id)
      ? { status: 'ready', message: `${label} display loaded` }
      : createReadyMapHealth(label),
    pending: false,
  }
}
