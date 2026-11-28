import { useEffect, useRef, useState } from 'react'
import maplibregl, { type GeoJSONSource } from 'maplibre-gl'
import type { ReplayMapState } from './load-replay-map'
import { createRasterStyle } from '../map/map-style'
import { refuseStylelessMapWrites } from '../map/refuse-styleless-map-writes'
import { ensureMarkerImages } from '../markers/sync-marker-overlay'
import { registerOfficialMapProtocol } from '../map/official-map-protocol'
import { loadAppSettings } from '../../infrastructure/settings-store/tauri-settings-store'
import { resolveReplayBasemap, type ReplayBasemap } from './resolve-replay-basemap'
import { openMapNotice } from '../map/map-notice-popup'

/** Associates recovery with the exact failed tile, never a neighbouring successful tile. */
function sourceFailureKey(sourceId: string, event: unknown): string {
  if (typeof event !== 'object' || event === null || !('tile' in event)) return sourceId
  const tile = event.tile
  if (typeof tile !== 'object' || tile === null || !('tileID' in tile)) return sourceId
  const id = tile.tileID
  if (typeof id !== 'object' || id === null || !('key' in id) || typeof id.key !== 'string') return sourceId
  return `${sourceId}:${id.key}`
}

/** Owns an isolated read-only map; never changes operational map or mission stores. */
export function ReplayMapView({ evidence }: { readonly evidence: ReplayMapState }) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [ready, setReady] = useState(false)
  const [hidden, setHidden] = useState<readonly string[]>([])
  const [basemap, setBasemap] = useState<ReplayBasemap | null>(null)
  useEffect(() => registerOfficialMapProtocol(maplibregl), [])
  useEffect(() => {
    let cancelled = false
    void resolveReplayBasemap(async () => (await loadAppSettings()).officialMaps)
      .then((resolved) => { if (!cancelled) setBasemap(resolved) })
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (container.current === null || basemap === null) return
    const style = createRasterStyle(basemap.mapId)
    const basemapSources = new Set(Object.keys(style.sources))
    const map = new maplibregl.Map({ container: container.current, style, center: [-9.7, 52], zoom: 10, attributionControl: {} })
    refuseStylelessMapWrites(map)
    const abort = new AbortController()
    mapRef.current = map
    map.addControl(new maplibregl.NavigationControl())
    map.on('error', (event) => {
      const sourceId = 'sourceId' in event && typeof event.sourceId === 'string' ? event.sourceId : 'map'
      const message = basemapSources.has(sourceId)
        ? 'Basemap tiles could not be loaded. Retained mission evidence remains available.'
        : 'Some replay map content could not be rendered. Retry the selected time.'
      setErrors((current) => ({ ...current, [sourceFailureKey(sourceId, event)]: message }))
    })
    map.on('sourcedata', (event) => {
      // Idle can follow an errored tile; only successful content establishes recovery.
      const tileLoaded = 'tile' in event && typeof event.tile === 'object' && event.tile !== null
        && 'state' in event.tile && event.tile.state === 'loaded'
      if (basemapSources.has(event.sourceId) ? !tileLoaded : event.sourceDataType !== 'content') return
      const key = sourceFailureKey(event.sourceId, event)
      if (!event.isSourceLoaded && (!basemapSources.has(event.sourceId) || key === event.sourceId)) return
      setErrors((current) => {
        if (!(key in current)) return current
        const remaining = { ...current }
        delete remaining[key]
        return remaining
      })
    })
    map.on('style.load', () => {
      map.addSource('review-evidence', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      map.addLayer({ id: 'review-fill', type: 'fill', source: 'review-evidence', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': ['coalesce', ['get', 'fillColor'], '#fbbf24'], 'fill-opacity': 0.2 } })
      map.addLayer({ id: 'review-lines', type: 'line', source: 'review-evidence', filter: ['!=', '$type', 'Point'], paint: { 'line-color': ['coalesce', ['get', 'strokeColor'], '#fbbf24'], 'line-width': ['coalesce', ['get', 'width'], 3] } })
      map.addLayer({ id: 'review-points', type: 'circle', source: 'review-evidence', filter: ['==', '$type', 'Point'], paint: {
        'circle-radius': ['match', ['get', 'category'], 'current', 7, 'objects', 6, 3],
        'circle-color': ['match', ['get', 'category'], 'current', '#38bdf8', 'gpx', '#c084fc', 'objects', '#fbbf24', '#fb923c'],
        'circle-stroke-width': 1, 'circle-stroke-color': '#0c0a09',
      } })
      map.addLayer({ id: 'review-labels', type: 'symbol', source: 'review-evidence',
        layout: { 'text-field': ['get', 'label'], 'text-size': 12, 'text-offset': [0, 1.2], 'text-allow-overlap': true },
        paint: { 'text-color': '#111827', 'text-halo-color': '#ffffff', 'text-halo-width': 2 },
      })
      void ensureMarkerImages(map, abort.signal).then(() => {
        if (abort.signal.aborted) return
        map.addLayer({ id: 'review-marker-icons', type: 'symbol', source: 'review-evidence', filter: ['has', 'iconId'],
          layout: { 'icon-image': ['get', 'iconId'], 'icon-allow-overlap': true, 'icon-ignore-placement': true } })
        setReady(true)
      }).catch(() => { if (!abort.signal.aborted) { setErrors((current) => ({ ...current, symbols: 'Marker symbols could not be loaded. Re-seek the selected time.' })); setReady(true) } })
      map.on('click', (event) => {
        const layers = ['review-marker-icons', 'review-labels', 'review-points', 'review-fill', 'review-lines'].filter((id) => map.getLayer(id))
        const hits = map.queryRenderedFeatures(event.point, { layers })
        const feature = hits[0]
        if (!feature) return
        openMapNotice(map, event.lngLat, `${feature.properties?.label ?? feature.properties?.objectName ?? 'Evidence'} ${feature.properties?.time ?? ''}`)
      })
    })
    return () => { abort.abort(); mapRef.current = null; map.remove() }
  }, [basemap])
  useEffect(() => {
    const map = mapRef.current
    if (!ready || !map) return
    const url = evidence.data ? URL.createObjectURL(evidence.data.blob) : null
    ;(map.getSource('review-evidence') as GeoJSONSource).setData(url ?? { type: 'FeatureCollection', features: [] })
    const bounds = evidence.data?.bounds
    if (bounds) map.fitBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]], { padding: 40, maxZoom: 15, duration: 0 })
    return () => { if (url) URL.revokeObjectURL(url) }
  }, [ready, evidence.data])
  useEffect(() => {
    const map = mapRef.current
    if (!ready || !map) return
    for (const id of ['review-fill', 'review-lines']) {
      const geometryFilter: maplibregl.ExpressionSpecification = id === 'review-fill' ? ['==', ['geometry-type'], 'Polygon'] : ['!=', ['geometry-type'], 'Point']
      map.setFilter(id, ['all', geometryFilter, ['!', ['in', ['get', 'category'], ['literal', hidden]]]])
    }
    map.setFilter('review-points', ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'featureKind'], 'label'], ['!', ['in', ['get', 'category'], ['literal', hidden]]]])
    map.setFilter('review-labels', ['all', ['==', ['geometry-type'], 'Point'], ['any', ['==', ['get', 'featureKind'], 'label'], ['has', 'iconId'], ['==', ['get', 'category'], 'current']], ['!', ['in', ['get', 'category'], ['literal', hidden]]]])
    if (map.getLayer('review-marker-icons')) map.setFilter('review-marker-icons', ['all', ['has', 'iconId'], ['!', ['in', ['get', 'category'], ['literal', hidden]]]])
  }, [ready, hidden])
  return <section className="space-y-3" data-testid="mission-replay-map">
    <p role={evidence.status === 'error' ? 'alert' : 'status'}>{evidence.message}</p>
    {evidence.data && evidence.data.limitations.length > 0 && <ul aria-label="Replay map evidence limitations" className="list-disc pl-5 text-amber-200">
      {evidence.data.limitations.map((limitation, index) => <li key={`${limitation.code}:${limitation.evidenceId}:${index}`}>{limitation.message}</li>)}
    </ul>}
    {evidence.status === 'loading' && <p>{evidence.loaded.toLocaleString()} / {evidence.total.toLocaleString()} records loaded; map reconstruction is not complete.</p>}
    {evidence.data !== null && <p>{evidence.loaded.toLocaleString()} / {evidence.total.toLocaleString()} selected-time records read.</p>}
    <div className="flex flex-wrap gap-4">
      {(['breadcrumbs', 'current', 'gpx', 'objects'] as const).map((category) => <label key={category} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={!hidden.includes(category)} onChange={(event) => setHidden(event.target.checked ? hidden.filter((value) => value !== category) : [...hidden, category])} />
        {category === 'current' ? 'Current at selected time' : category === 'gpx' ? 'Dated GPX' : category === 'objects' ? 'Markers and drawings' : 'Breadcrumbs'}
      </label>)}
    </div>
    {basemap?.notice ? <p role="status" className="text-amber-200" data-testid="replay-basemap-notice">{basemap.notice}</p> : null}
    {[...new Set(Object.values(errors))].map((message) => <p key={message} role="alert" className="text-amber-200">{message}</p>)}
    <div ref={container} className="h-[28rem] w-full rounded-xl border border-stone-600" aria-label="Read-only selected mission evidence map" data-basemap-id={basemap?.mapId} data-testid="mission-replay-map-canvas" />
    <p className="text-xs text-stone-300">Historical evidence only. Blue positions are last known at the selected time, not live locations. Purple dots have source GPX timestamps; undated GPX is static outing evidence outside precise replay. Click a point to inspect its identity and time.</p>
  </section>
}
