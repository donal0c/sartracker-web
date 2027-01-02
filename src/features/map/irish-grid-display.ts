import type { Map as MapLibreMap } from 'maplibre-gl'
import { create } from 'zustand'
import { DISCOVERY, discoveryGridStatus, GRID_UNCONFIRMED, invalidateDiscoveryTile } from './discovery-grid-source'
import { gridLines } from './irish-grid'
import { drawGrid, gridControls } from './irish-grid-svg'

/** One display choice per renderer session. Nothing is written to missions or settings. */
export const useIrishGrid = create(() => ({ enabled: true }))

/** Reproject when this camera settles. Never leave a stale line over moving or replaced imagery. */
export function watchIrishGrid(map: MapLibreMap, report: (message: string) => void, showZoomHint = true) {
  let overlay: SVGSVGElement | undefined
  let dirty = true
  let lost = false
  let timer = 0
  let observedSource: object | undefined
  let status = ''

  /** A notice belongs to this view only. Avoid writing React state on every tile event. */
  function publish(message: string) {
    if (status === message) return
    status = message
    report(message)
  }

  /** A failed replacement can leave a source behind without a visible raster layer. */
  function currentSource() {
    return map.style && map.getLayer(DISCOVERY + '-layer')?.type === 'raster'
      ? map.getSource(DISCOVERY) : undefined
  }

  /** Hide before the next paint, including raster replacement and context loss. */
  function clear() {
    window.clearTimeout(timer)
    timer = 0
    overlay?.remove()
    overlay = undefined
    dirty = true
    publish('')
  }

  /** Render only this camera's settled, known imagery. MapLibre rounds 256 px raster zooms. */
  function update() {
    if (!dirty || lost || map.isMoving() || !useIrishGrid.getState().enabled) return
    const source = currentSource()
    observedSource = source
    if (!source) {
      dirty = false
      return publish(GRID_UNCONFIRMED)
    }
    if (!map.isSourceLoaded(DISCOVERY)) return
    dirty = false
    try {
      const tiles = map.coveringTiles({tileSize: 256, maxzoom: 19, roundZoom: true}).map(id => id.canonical)
      const reason = discoveryGridStatus(source, tiles)
      if (reason) return publish(reason)
      // The Maps menu explains the zoom threshold. Keep actual grid failures on the map.
      if (map.getZoom() < 11) return publish(showZoomHint ? 'Zoom in for the 1 km Irish Grid.' : '')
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
    if (!dirty || timer || lost || !useIrishGrid.getState().enabled) return
    timer = window.setTimeout(() => { timer = 0; update() }, 350)
  }
  /** Withdraw lines during raster reloads. Background tracking events must not redraw the grid. */
  function loading(event: {sourceId?: string}) {
    if (event.sourceId === DISCOVERY) clear()
  }
  /** Removal can succeed before replacement fails. Drop lines even if a new tile never loads. */
  function checkSource() {
    const source = currentSource()
    if (observedSource !== source) {
      observedSource = source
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
  })
  /** Reposition labels on menu/alarm changes even when the map itself hasn't resized. */
  function reposition() {
    if (!overlay?.isConnected || dirty) return
    clear()
    update()
  }
  const controls = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reposition)
  /** Alerts can mount or disappear without changing the persistent controls. */
  function observeControls() {
    if (!controls) return
    controls.disconnect()
    for (const control of gridControls(map)) controls.observe(control)
  }
  const changes = new MutationObserver(observeControls)
  const host = map.getContainer?.().parentElement
  if (host && controls) {
    changes.observe(host, {childList: true})
    // The tracking exception shortcuts mount alongside the live map shell.
    if (host.parentElement?.parentElement?.classList.contains('ws-map-area')) {
      changes.observe(host.parentElement, {childList: true})
      // Opening or closing the mission card moves the map warnings without resizing them. Observing the
      // controls afresh reports their boxes once, so the labels are placed again exactly once.
      const side = host.closest('.ws-row')?.querySelector('.ws-side')
      if (side) changes.observe(side, {attributes: true, attributeFilter: ['data-mission-card']})
    }
    observeControls()
  }
  map.on('movestart', clear)
  map.on('moveend', schedule)
  map.on('sourcedataloading', loading)
  map.on('sourcedata', schedule)
  /** A style may fail before it ever emits source data. */
  function styleLoading() { clear(); schedule() }
  map.on('styledataloading', styleLoading)
  map.on('styledata', checkSource)
  map.on('error', failed)
  map.on('webglcontextlost', lose)
  map.on('webglcontextrestored', restore)
  map.on('idle', update)
  schedule()
  return () => {
    clear()
    controls?.disconnect()
    changes.disconnect()
    unsubscribe()
    map.off('movestart', clear)
    map.off('moveend', schedule)
    map.off('sourcedataloading', loading)
    map.off('sourcedata', schedule)
    map.off('styledataloading', styleLoading)
    map.off('styledata', checkSource)
    map.off('error', failed)
    map.off('webglcontextlost', lose)
    map.off('webglcontextrestored', restore)
    map.off('idle', update)
  }
}
