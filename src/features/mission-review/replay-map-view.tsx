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
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'
import {
  applyReplayLayerFilters, EMPTY_REPLAY_EVIDENCE, ensureReplayEvidenceLayers,
  ensureReplayMarkerLayer, REPLAY_EVIDENCE_SOURCE, replayHitLayers,
} from './replay-evidence-style'

type GraphicsStatus = 'available' | 'unavailable' | 'restoring'

type ReplayStyle = {
  readonly map: maplibregl.Map
  readonly style: maplibregl.Style
  readonly abort: AbortController
  rasterLoaded: boolean
  evidenceSubmitted: boolean
  evidenceLoaded: boolean
}

/** React effects and icon decodes may finish after the map has lost or replaced its style. */
function isCurrentStyle(session: ReplayStyle): boolean {
  return !session.abort.signal.aborted && session.map.style === session.style
}

/** Records a Replay renderer failure while the UI keeps mission review open. */
function reportReplayMapFailure(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error)
  void recordDiagnosticEvent({ level: 'error', category: 'map', event: 'replay_map_unavailable',
    fields: { reason: reason.slice(0, 500) } })
}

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
  const readyStyle = useRef<ReplayStyle | null>(null)
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [styleVersion, setStyleVersion] = useState(0)
  const [graphics, setGraphics] = useState<GraphicsStatus>('available')
  const [retry, setRetry] = useState(0)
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
    const basemapStyle = createRasterStyle(basemap.mapId)
    const basemapSources = new Set(Object.keys(basemapStyle.sources))
    const basemapLayers = basemapStyle.layers.map(({ id }) => id)
    let map: maplibregl.Map
    try {
      map = new maplibregl.Map({ container: container.current, style: basemapStyle, center: [-9.7, 52], zoom: 10, attributionControl: {} })
    } catch (error) {
      let cancelled = false
      queueMicrotask(() => { if (!cancelled) setGraphics('unavailable') })
      reportReplayMapFailure(error)
      return () => { cancelled = true }
    }

    let session: ReplayStyle | null = null
    let popup: maplibregl.Popup | null = null
    let disposed = false
    let loadedStyle: maplibregl.Style | null = null
    let contextLost = false
    let recovering = retry > 0

    /** Invalidates style-owned work before a new style can accept it. */
    const invalidateStyle = () => {
      if (readyStyle.current === session) readyStyle.current = null
      session?.abort.abort()
      session = null
      popup?.remove()
      popup = null
    }

    /** A context lost before the first style load has no MapLibre snapshot to restore. */
    const dispose = () => {
      if (disposed) return
      disposed = true
      invalidateStyle()
      map.remove()
    }

    refuseStylelessMapWrites(map)
    map.addControl(new maplibregl.NavigationControl())
    map.on('webglcontextlost', () => {
      contextLost = true
      invalidateStyle()
      setStyleVersion((version) => version + 1)
      setGraphics('unavailable')
      if (!loadedStyle) dispose()
    })
    map.on('webglcontextrestored', () => {
      if (disposed) return
      contextLost = false
      recovering = true
      setGraphics('restoring')
      setErrors({})
      try {
        // MapLibre queues its snapshot before this event. Start from the chosen
        // basemap so the restored style carries no old overlays or evidence URL.
        map.setStyle(createRasterStyle(basemap.mapId), { diff: false })
      } catch (error) {
        setGraphics('unavailable')
        reportReplayMapFailure(error)
      }
    })
    map.on('styledataloading', () => {
      if (map.style !== loadedStyle) loadedStyle = null
      if (!session || isCurrentStyle(session)) return
      invalidateStyle()
      setStyleVersion((version) => version + 1)
    })
    map.on('error', (event) => {
      if (disposed || contextLost) return
      const sourceId = 'sourceId' in event && typeof event.sourceId === 'string' ? event.sourceId : 'map'
      const message = basemapSources.has(sourceId)
        ? 'Basemap tiles could not be loaded. Retained mission evidence remains available.'
        : 'Some replay map content could not be rendered. Retry the selected time.'
      setErrors((current) => ({ ...current, [sourceFailureKey(sourceId, event)]: message }))
    })
    map.on('sourcedata', (event) => {
      if (disposed || contextLost) return
      // Idle can follow an errored tile; only successful content establishes recovery.
      const tileLoaded = 'tile' in event && typeof event.tile === 'object' && event.tile !== null
        && 'state' in event.tile && event.tile.state === 'loaded'
      const isBasemap = basemapSources.has(event.sourceId)
      if (isBasemap ? !tileLoaded : event.sourceDataType !== 'content') return
      if (recovering && session && isCurrentStyle(session)) {
        if (isBasemap) session.rasterLoaded = true
        // A successful worker update precedes loading its visible GPU tiles.
        // A queued newer update keeps the source itself unready.
        if (event.sourceId === REPLAY_EVIDENCE_SOURCE && session.evidenceSubmitted
          && map.getSource<GeoJSONSource>(REPLAY_EVIDENCE_SOURCE)?.loaded()) {
          session.evidenceLoaded = true
        }
      }
      const key = sourceFailureKey(event.sourceId, event)
      if (!event.isSourceLoaded && (!isBasemap || key === event.sourceId)) return
      setErrors((current) => {
        if (!(key in current)) return current
        const remaining = { ...current }
        delete remaining[key]
        return remaining
      })
    })
    map.on('render', () => {
      if (!recovering || !session || !isCurrentStyle(session) || !session.rasterLoaded || !session.evidenceLoaded) return
      if (!map.getSource(REPLAY_EVIDENCE_SOURCE) || !map.isSourceLoaded(REPLAY_EVIDENCE_SOURCE)) return
      recovering = false
      setGraphics('available')
    })
    map.on('style.load', () => {
      if (disposed || contextLost || !map.style || session?.style === map.style) return
      loadedStyle = map.style
      invalidateStyle()
      if ([...basemapSources].some((id) => !map.getSource(id))
        || basemapLayers.some((id) => map.getLayer(id)?.type !== 'raster')) {
        setStyleVersion((version) => version + 1)
        setGraphics('unavailable')
        reportReplayMapFailure('The selected Replay basemap is missing from the loaded style.')
        return
      }
      const current: ReplayStyle = {
        map, style: map.style, abort: new AbortController(),
        rasterLoaded: false, evidenceSubmitted: false, evidenceLoaded: false,
      }
      session = current
      try {
        ensureReplayEvidenceLayers(map)
      } catch (error) {
        invalidateStyle()
        setStyleVersion((version) => version + 1)
        setGraphics('unavailable')
        reportReplayMapFailure(error)
        return
      }
      void ensureMarkerImages(map, current.abort.signal).then(() => {
        if (isCurrentStyle(current)) ensureReplayMarkerLayer(map)
      }).catch(() => {
        if (isCurrentStyle(current)) {
          setErrors((previous) => ({ ...previous, symbols: 'Marker symbols could not be loaded. Re-seek the selected time.' }))
        }
      }).then(() => {
        if (!isCurrentStyle(current)) return
        readyStyle.current = current
        setStyleVersion((version) => version + 1)
      })
    })
    map.on('click', (event) => {
      if (recovering || !session || !isCurrentStyle(session)) return
      const layers = replayHitLayers(map)
      if (!layers.length) return
      const [feature] = map.queryRenderedFeatures(event.point, { layers })
      if (!feature) return
      popup = openMapNotice(map, event.lngLat, `${feature.properties?.label ?? feature.properties?.objectName ?? 'Evidence'} ${feature.properties?.time ?? ''}`)
    })
    return dispose
  }, [basemap, retry])
  useEffect(() => {
    const current = readyStyle.current
    if (!current || !isCurrentStyle(current)) return
    const { map } = current
    const source = map.getSource<GeoJSONSource>(REPLAY_EVIDENCE_SOURCE)
    if (!source) return
    const url = evidence.data ? URL.createObjectURL(evidence.data.blob) : null
    current.evidenceSubmitted = true
    current.evidenceLoaded = false
    source.setData(url ?? EMPTY_REPLAY_EVIDENCE)
    const bounds = evidence.data?.bounds
    if (bounds) map.fitBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]], { padding: 40, maxZoom: 15, duration: 0 })
    return () => { if (url) URL.revokeObjectURL(url) }
  }, [styleVersion, evidence.data])
  useEffect(() => {
    const current = readyStyle.current
    if (current && isCurrentStyle(current)) applyReplayLayerFilters(current.map, hidden)
  }, [styleVersion, hidden])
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
    {graphics !== 'available' && <div className="space-y-2 rounded-xl border border-amber-500 p-3">
      <p role="alert" className="text-amber-200">
        Replay map unavailable.{graphics === 'restoring' && ' Restoring the basemap and selected-time evidence.'}
      </p>
      <button type="button" className="rounded border border-stone-500 px-2 py-1 text-sm" onClick={() => {
        setGraphics('restoring')
        setErrors({})
        setStyleVersion((version) => version + 1)
        setRetry((count) => count + 1)
      }}>Retry Replay map</button>
    </div>}
    {[...new Set(Object.values(errors))].map((message) => <p key={message} role="alert" className="text-amber-200">{message}</p>)}
    <div key={retry} ref={container} className={`h-[28rem] w-full rounded-xl border border-stone-600 ${graphics === 'available' ? '' : 'invisible'}`}
      aria-hidden={graphics !== 'available'} aria-label="Read-only selected mission evidence map" data-basemap-id={basemap?.mapId} data-testid="mission-replay-map-canvas" />
    <p className="text-xs text-stone-300">Historical evidence only. Blue positions are last known at the selected time, not live locations. Purple dots have source GPX timestamps; undated GPX is static outing evidence outside precise replay. Click a point to inspect its identity and time.</p>
  </section>
}
