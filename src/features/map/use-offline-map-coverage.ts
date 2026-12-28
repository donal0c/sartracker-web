import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type maplibregl from 'maplibre-gl'

import { getBasemapById, isOfficialMapId, type RenderableMapId } from '../../lib/map-config'
import { checkCachedRasterTiles } from './check-cached-raster-tiles'
import {
  MAP_TILE_CACHE_NAME,
  createCheckingOfflineMapCoverage,
  createErroredOfflineMapCoverage,
  createUnavailableOfflineMapCoverage,
  createUncheckedOfflineMapCoverage,
  describeOfflineMapCoverage,
  type OfflineMapCoverage,
} from './offline-map-coverage'

export type OfflineMapCoverageController = {
  readonly coverage: OfflineMapCoverage
  readonly checkCurrentViewCoverage: () => Promise<void>
}

const unchecked = createUncheckedOfflineMapCoverage()

/** MapLibre drops its style on context loss and getSource cannot run until it returns. */
function rasterSource(map: maplibregl.Map, id: RenderableMapId) {
  return map.style ? map.getSource<maplibregl.RasterTileSource>(id) : undefined
}

/** Provides a point-in-time cache check for one public map and camera. */
export function useOfflineMapCoverage(
  activeBasemapId: RenderableMapId,
  mapRef: RefObject<maplibregl.Map | null>,
): OfflineMapCoverageController {
  const [state, setState] = useState({basemapId: activeBasemapId, coverage: unchecked})
  const generation = useRef(0)
  const contextLost = useRef(false)

  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    /** Withdraw both published and pending results, even on a return to the same view. */
    function invalidate() {
      generation.current++
      setState(previous => previous.coverage === unchecked ? previous : {basemapId: activeBasemapId, coverage: unchecked})
    }
    /** A map switch can recreate a style before the graphics context recovers. */
    function loseContext() {
      contextLost.current = true
      invalidate()
    }
    /** Restoration still requires a new check, even for the same view. */
    function restoreContext() {
      contextLost.current = false
      invalidate()
    }
    map.on('webglcontextlost', loseContext)
    map.on('webglcontextrestored', restoreContext)
    const stopWatchingContext = () => {
      map.off('webglcontextlost', loseContext)
      map.off('webglcontextrestored', restoreContext)
    }
    if (isOfficialMapId(activeBasemapId)) return stopWatchingContext

    /** A raster may reload in place without changing the map selection or camera. */
    function loading(event: {sourceId?: string}) {
      if (event.sourceId === activeBasemapId) invalidate()
    }
    let source = rasterSource(map, activeBasemapId)
    /** A style update can also remove the raster without loading its replacement. */
    const checkSource = () => {
      const current = rasterSource(map, activeBasemapId)
      if (current !== source) {
        source = current
        invalidate()
      }
    }
    const workers = navigator.serviceWorker
    map.on('movestart', invalidate)
    map.on('resize', invalidate)
    map.on('styledataloading', invalidate)
    map.on('styledata', checkSource)
    map.on('sourcedataloading', loading)
    map.on('remove', invalidate)
    workers?.addEventListener('controllerchange', invalidate)
    return () => {
      stopWatchingContext()
      map.off('movestart', invalidate)
      map.off('resize', invalidate)
      map.off('styledataloading', invalidate)
      map.off('styledata', checkSource)
      map.off('sourcedataloading', loading)
      map.off('remove', invalidate)
      workers?.removeEventListener('controllerchange', invalidate)
      invalidate()
    }
  }, [activeBasemapId, mapRef])

  const checkCurrentViewCoverage = useCallback(async () => {
    const map = mapRef.current
    const request = ++generation.current
    /** Ignore delayed cache responses and failures from a superseded check. */
    function publish(coverage: OfflineMapCoverage) {
      if (request === generation.current) setState({basemapId: activeBasemapId, coverage})
    }

    try {
      if (!map || isOfficialMapId(activeBasemapId) || contextLost.current || map.isMoving()) {
        return publish(createUnavailableOfflineMapCoverage('Wait for the public map to settle and check again.'))
      }
      const worker = navigator.serviceWorker?.controller
      if (!worker || worker.scriptURL !== new URL('/sw.js', location.href).href ||
          !window.caches || typeof createImageBitmap !== 'function') {
        return publish(createUnavailableOfflineMapCoverage('Public tile caching is unavailable. Keep internet access.'))
      }
      const basemap = getBasemapById(activeBasemapId)
      const source = rasterSource(map, basemap.id)
      const manager = map.style?.tileManagers[basemap.id]
      const waiting = createUnavailableOfflineMapCoverage('Wait for the selected map to load and check again.')
      if (!source || source.type !== 'raster' || !source.loaded() || !manager || !Array.isArray(source.tiles) ||
          source.tiles.length !== 1 || source.tiles[0] !== basemap.tiles[0]) {
        return publish(waiting)
      }
      const view = publicRasterView(map, source)
      if (!view) {
        return publish(createUnavailableOfflineMapCoverage('Cannot check this view. Level the map and try again.'))
      }
      // One error can mark the whole source loaded. Before a render the tile
      // manager can also still hold the previous camera's settled tiles.
      const settled = view.tiles.every(id => {
        const tile = manager.getTile(id)
        return tile && !tile.aborted && (tile.state === 'loaded' || tile.state === 'errored')
      })
      if (!settled) return publish(waiting)

      publish(createCheckingOfflineMapCoverage())
      const cache = await window.caches.open(MAP_TILE_CACHE_NAME)
      const { cachedTiles, unreadable } = await checkCachedRasterTiles(
        cache, view.urls, () => request === generation.current,
      )
      if (request !== generation.current) return
      if (map !== mapRef.current || rasterSource(map, basemap.id) !== source ||
          navigator.serviceWorker.controller !== worker || map.isMoving()) {
        return publish(unchecked)
      }
      const coverage = describeOfflineMapCoverage({
        basemapLabel: basemap.label,
        cachedTiles,
        totalTiles: view.urls.length,
        zoom: view.zoom,
      })
      publish(unreadable === 0 ? coverage : {
        ...coverage,
        detail: coverage.detail + ' Some saved tiles cannot be read. Choose another map.',
      })
    } catch (error) {
      console.error('Public map tile cache check failed', error)
      publish(createErroredOfflineMapCoverage())
    }
  }, [activeBasemapId, mapRef])

  return {
    coverage: state.basemapId === activeBasemapId ? state.coverage : unchecked,
    checkCurrentViewCoverage,
  }
}

/** Match MapLibre's raster requests, including rotated views, rounding and source zoom caps. */
function publicRasterView(map: maplibregl.Map, source: maplibregl.RasterTileSource) {
  const { tileSize, minzoom, maxzoom, roundZoom } = source
  const tiles = map.coveringTiles({ tileSize, minzoom, maxzoom, roundZoom })
  const zoom = tiles[0]?.canonical.z
  // Steep pitches can span several levels. The operator summary only describes one.
  if (zoom === undefined || tiles.some(tile => tile.canonical.z !== zoom)) return null
  const urls = tiles.map(tile => tile.canonical.url(source.tiles, map.getPixelRatio(), source.scheme))
  return { zoom, tiles, urls: [...new Set(urls)] }
}
