import type maplibregl from 'maplibre-gl'

export const REPLAY_INSPECTION_PREFIX = 'review-hit-'

/** Rehydrate only the selected run of worker-validated points for native picking. */
export function unpackReplayDots(batch: Uint8Array, category: string): GeoJSON.FeatureCollection<GeoJSON.Point> {
  const rows: [number[], string, string][] = JSON.parse(new TextDecoder().decode(batch))
  return { type: 'FeatureCollection', features: rows.map(([coordinates, label, time]) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates }, properties: { category, label, time },
  })) }
}

/**
 * Resolve a MultiPoint hit with MapLibre's own tile clipping, pitch, radius
 * and draw order. Only the clicked run is indexed as individual points. A
 * nearest-coordinate guess could identify the wrong person on dense routes.
 */
export function inspectReplayDots(map: maplibregl.Map, point: maplibregl.Point, batch: Uint8Array, category: string,
  signal: AbortSignal, report: (text: string) => void, logFailure: (error: unknown) => void): void {
  const id = REPLAY_INSPECTION_PREFIX + crypto.randomUUID()
  const style = map.style
  let closed = false
  let contentReady = false
  const failure = 'Could not identify the selected dot. Retry the point or re-seek the selected time.'
  const timer = window.setTimeout(() => fail(new Error('Replay dot inspection timed out.')), 10_000)

  /** Ignore late responses and remove inspection work on map or selection changes. */
  function cancel(): void {
    if (closed) return
    closed = true
    window.clearTimeout(timer)
    map.off('movestart', cancel)
    map.off('move', cancel)
    map.off('sourcedata', onContent)
    map.off('render', inspect)
    map.off('error', failed)
    signal.removeEventListener('abort', cancel)
    if (map.style !== style) return
    if (map.getLayer(id)) map.removeLayer(id)
    if (map.getSource(id)) map.removeSource(id)
  }

  /** Only report a hit from this style at the original camera position. */
  function finish(message: string): void {
    if (closed) return
    cancel()
    if (!signal.aborted && map.style === style) report(message)
  }

  /** Log only the first failure of an active inspection. */
  function fail(error: unknown): void {
    if (closed) return
    logFailure(error)
    finish(failure)
  }

  /** Never inspect partially loaded tiles. */
  function failed(event: maplibregl.ErrorEvent): void {
    if ('sourceId' in event && event.sourceId === id) fail(event.error ?? new Error('Replay dot tile failed.'))
  }

  /** Source metadata can precede indexing. Ignore other sources and unrelated tiles. */
  function onContent(event: maplibregl.MapSourceDataEvent): void {
    if (!closed && event.sourceId === id && event.sourceDataType === 'content') contentReady = true
  }

  /** Await only the inspection tiles. Offline raster requests can prevent global idle. */
  function inspect(): void {
    if (closed || !contentReady || map.style !== style || !map.getLayer(id) || !map.isSourceLoaded(id)) return
    let hit: maplibregl.MapGeoJSONFeature | undefined
    try {
      hit = map.queryRenderedFeatures(point, { layers: [id] })[0]
    } catch (error) {
      return fail(error)
    }
    finish(hit ? `${hit.properties.label} ${hit.properties.time}` : failure)
  }

  signal.addEventListener('abort', cancel, { once: true })
  map.on('movestart', cancel)
  map.on('move', cancel)
  map.on('sourcedata', onContent)
  map.on('render', inspect)
  map.on('error', failed)
  try {
    map.addSource(id, { type: 'geojson', data: unpackReplayDots(batch, category) })
    if (closed) return
    map.addLayer({ id, source: id, type: 'circle', paint: {
      'circle-radius': 3, 'circle-stroke-width': 1, 'circle-opacity': 0, 'circle-stroke-opacity': 0,
    } })
  } catch (error) {
    fail(error)
  }
}
