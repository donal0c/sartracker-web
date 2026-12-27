import type { Map as MapLibreMap } from 'maplibre-gl'
import { create } from 'zustand'
import { DISCOVERY, discoveryGridStatus, invalidateDiscoveryTile } from './discovery-grid-source'
import { gridLines } from './irish-grid'
import { drawGrid } from './irish-grid-svg'

/** One display choice per renderer session. Nothing is written to missions or settings. */
export const useIrishGrid = create(() => ({ enabled: true }))

/** Reproject when this camera settles. Never leave a stale line over moving or replaced imagery. */
export function watchIrishGrid(map: MapLibreMap, publish: (message: string) => void) {
  let overlay: SVGSVGElement | undefined
  let dirty = true
  let lost = false
  let timer = 0
  let observedSource: object | undefined

  /** Hide before the next paint, including raster replacement and context loss. */
  function clear() {
    window.clearTimeout(timer)
    timer = 0
    overlay?.remove()
    overlay = undefined
    dirty = true
  }

  /** Render only this camera's settled, known imagery. MapLibre rounds 256 px raster zooms. */
  function update() {
    if (!dirty || lost || map.isMoving() || !useIrishGrid.getState().enabled) return
    const source = map.style && map.getSource(DISCOVERY)
    if (!source || !map.isSourceLoaded(DISCOVERY)) return
    observedSource = source
    dirty = false
    try {
      const tiles = map.coveringTiles({tileSize: 256, maxzoom: 19, roundZoom: true}).map(id => id.canonical)
      const reason = discoveryGridStatus(source, tiles)
      if (reason) return publish(reason)
      if (map.getZoom() < 11) return publish('Zoom in for the 1 km Irish Grid.')
      const bounds = map.getBounds()
      const lines = gridLines({west: bounds.getWest(), east: bounds.getEast(), north: bounds.getNorth(), south: bounds.getSouth()})
      overlay = drawGrid(map, lines)
      if (!overlay.childElementCount) return publish('No Irish Grid line in view. Zoom out or move within Ireland.')
      map.getCanvasContainer().append(overlay)
      publish('')
    } catch (error) {
      console.error('Unable to draw Irish Grid', error)
      publish('Irish Grid unavailable. Reduce tilt or zoom in and check the cursor reference.')
    }
  }

  /** Idle waits for fades. Keep a second path when continuous mission updates prevent idle. */
  function schedule() {
    if (!dirty || timer || lost) return
    timer = window.setTimeout(() => { timer = 0; update() }, 350)
  }
  /** Withdraw lines during raster reloads. Background tracking events must not redraw the grid. */
  function loading(event: {sourceId?: string}) {
    if (event.sourceId === DISCOVERY) clear()
  }
  /** Removal can succeed before replacement fails. Drop lines even if a new tile never loads. */
  function checkSource() {
    if (observedSource && (!map.style || map.getSource(DISCOVERY) !== observedSource)) {
      observedSource = undefined
      clear()
      schedule()
    }
  }
  /** Reject decode failures even when bytes were returned by the bridge. */
  function failed(event: {sourceId?: string; tile?: {tileID: {canonical: {x:number; y:number; z:number}}}}) {
    if (event.sourceId !== DISCOVERY) return
    const source = map.style && map.getSource(DISCOVERY)
    if (source) invalidateDiscoveryTile(source, event.tile?.tileID.canonical)
    clear()
    schedule()
  }
  /** Withdraw the previous camera before rendering a recovered context. */
  function lose() { lost = true; clear() }
  /** Wait for the restored raster. */
  function restore() { lost = false; schedule() }
  const unsubscribe = useIrishGrid.subscribe(({enabled}) => {
    clear()
    if (enabled) update()
    else publish('')
  })
  map.on('movestart', clear)
  map.on('moveend', schedule)
  map.on('sourcedataloading', loading)
  map.on('sourcedata', schedule)
  map.on('styledataloading', clear)
  map.on('styledata', checkSource)
  map.on('error', failed)
  map.on('webglcontextlost', lose)
  map.on('webglcontextrestored', restore)
  map.on('idle', update)
  schedule()
  if (!useIrishGrid.getState().enabled) queueMicrotask(() => publish(''))
  return () => {
    clear()
    unsubscribe()
    map.off('movestart', clear)
    map.off('moveend', schedule)
    map.off('sourcedataloading', loading)
    map.off('sourcedata', schedule)
    map.off('styledataloading', clear)
    map.off('styledata', checkSource)
    map.off('error', failed)
    map.off('webglcontextlost', lose)
    map.off('webglcontextrestored', restore)
    map.off('idle', update)
  }
}
