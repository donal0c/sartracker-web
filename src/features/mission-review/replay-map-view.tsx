import { useEffect, useMemo, useRef, useState } from 'react'
import maplibregl, { type GeoJSONSource } from 'maplibre-gl'
import type { ReplayMapState } from './load-replay-map'
import { inspectReplayDots, REPLAY_INSPECTION_PREFIX } from './inspect-replay-dots'
import { createRasterStyle } from '../map/map-style'
import { refuseStylelessMapWrites } from '../map/refuse-styleless-map-writes'
import { ensureMarkerImages } from '../markers/sync-marker-overlay'
import { registerOfficialMapProtocol } from '../map/official-map-protocol'
import { watchDiscovery } from '../map/discovery-notice'
import { DISCOVERY, observeDiscoveryRequest } from '../map/discovery-grid-source'
import { watchIrishGrid } from '../map/irish-grid-display'
import { IrishGridToggle } from '../../components/irish-grid-toggle'
import { loadAppSettings } from '../../infrastructure/settings-store/tauri-settings-store'
import { resolveReplayBasemap, type ReplayBasemap } from './resolve-replay-basemap'
import { openMapNotice } from '../map/map-notice-popup'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'
import {
  applyReplayLayerFilters, EMPTY_REPLAY_EVIDENCE, ensureReplayEvidenceLayers,
  ensureReplayMarkerLayer, hiddenReplayCategories, REPLAY_EVIDENCE_SOURCE, replayHitLayers,
} from './replay-evidence-style'

type GraphicsStatus = 'available' | 'unavailable' | 'restoring'
type SourceStatus = 'pending' | 'ready' | 'failed'

const BASEMAP_WARNING = 'Basemap tiles could not be loaded.'
const EVIDENCE_WARNING = 'Replay evidence could not be drawn in full. Retry the selected time.'
const NO_RASTER_TILES = 'basemap-without-rendered-tiles'
const RASTER_CHECK_INTERVAL_MS = 500

type ReplayStyle = {
  readonly map: maplibregl.Map
  readonly style: maplibregl.Style
  readonly abort: AbortController
  raster: SourceStatus
  evidence: SourceStatus | 'unsubmitted' | 'broken'
  readonly failedTiles: Set<string>
  evidenceWarning?: boolean
  filtersFlushing?: boolean
  submit?: (() => void) | undefined
  pendingFilters?: readonly string[] | undefined
  inspection?: AbortController
  batches?: NonNullable<ReplayMapState['data']>['inspection']
  popup?: maplibregl.Popup
}

/** React effects and icon decodes may finish after the map has lost or replaced its style. */
function isCurrentStyle(session: ReplayStyle): boolean {
  return !session.abort.signal.aborted && session.map.style === session.style
}

/** Records a Replay renderer failure while the UI keeps mission review open. */
function reportReplayMapFailure(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error)
  void recordDiagnosticEvent({ level: 'error', category: 'map', event: 'replay_map_render_failed',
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
  const [hiddenLayers, setHidden] = useState<readonly string[]>([])
  const [showRemoved, setShowRemoved] = useState(false)
  const [hideLater, setHideLater] = useState(false)
  const hasRemoved = evidence.data?.removed !== undefined
  const hidden = useMemo(() => hasRemoved ? hiddenReplayCategories(hiddenLayers, { showRemoved, hideLater }) : hiddenLayers,
    [hasRemoved, hiddenLayers, showRemoved, hideLater])
  const [basemap, setBasemap] = useState<ReplayBasemap | null>(null)
  const [detail, setDetail] = useState('')
  const [gridStatus, setGridStatus] = useState('')

  /** A partially applied style or camera change cannot be repaired by a tile loading. */
  function failUpdate(current: ReplayStyle, error: unknown): void {
    current.evidence = 'broken'
    current.submit = undefined
    current.pendingFilters = undefined
    current.inspection?.abort()
    current.popup?.remove()
    reportReplayMapFailure(error)
    setErrors(previous => ({ ...previous, [REPLAY_EVIDENCE_SOURCE]: EVIDENCE_WARNING }))
    current.map.triggerRepaint()
  }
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
      map = new maplibregl.Map({ container: container.current, style: basemapStyle, center: [-9.7, 52], zoom: 10, attributionControl: {},
        transformRequest: url => observeDiscoveryRequest(url, map?.style && map.getSource(DISCOVERY)),
      })
    } catch (error) {
      let cancelled = false
      queueMicrotask(() => { if (!cancelled) setGraphics('unavailable') })
      reportReplayMapFailure(error)
      return () => { cancelled = true }
    }

    const stopDiscovery = basemap.mapId === 'official_discovery_topo' ? watchDiscovery(map, setDetail) : null
    const stopGrid = basemap.mapId === DISCOVERY ? watchIrishGrid(map, setGridStatus) : null
    let session: ReplayStyle | null = null
    let disposed = false
    let loadedStyle: maplibregl.Style | null = null
    let contextLost = false
    let recovering = retry > 0
    let rasterCheck: number | undefined

    /** Checks whether the current style has finished trying its raster sources. */
    const rasterIsSettled = () => [...basemapSources].every((id) => map.getSource(id) && map.isSourceLoaded(id))

    /** Cancels the recovery check for a retired style. */
    const stopRasterCheck = () => {
      window.clearTimeout(rasterCheck)
      rasterCheck = undefined
    }

    /** MapLibre can settle a raster without an error event when all tiles return 404. */
    const checkForMissingRaster = (current: ReplayStyle) => {
      rasterCheck = undefined
      if (!recovering || !isCurrentStyle(current) || current.raster !== 'pending') return
      if (!map.loaded() || !rasterIsSettled()) {
        rasterCheck = window.setTimeout(() => checkForMissingRaster(current), RASTER_CHECK_INTERVAL_MS)
        return
      }
      current.raster = 'failed'
      setErrors((previous) => ({ ...previous, [NO_RASTER_TILES]: BASEMAP_WARNING }))
      map.triggerRepaint()
    }

    /** Invalidates style-owned work before a new style can accept it. */
    const invalidateStyle = () => {
      stopRasterCheck()
      if (readyStyle.current === session) readyStyle.current = null
      session?.inspection?.abort()
      session?.popup?.remove()
      session?.abort.abort()
      session = null
    }

    /** Fences this renderer before releasing it, including queued snapshot callbacks. */
    const dispose = () => {
      if (disposed) return
      disposed = true
      stopDiscovery?.()
      stopGrid?.()
      invalidateStyle()
      try {
        map.remove()
      } catch (error) {
        reportReplayMapFailure(error)
      }
    }

    refuseStylelessMapWrites(map)
    map.addControl(new maplibregl.NavigationControl())
    map.on('webglcontextlost', () => {
      if (disposed) return
      contextLost = true
      invalidateStyle()
      setStyleVersion((version) => version + 1)
      setGraphics('unavailable')
      setErrors({})
      // MapLibre cannot restore a context lost before the first style load.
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
        dispose()
        setGraphics('unavailable')
        reportReplayMapFailure(error)
      }
    })
    map.on('styledataloading', () => {
      if (disposed) return
      if (map.style !== loadedStyle) loadedStyle = null
      if (!session || isCurrentStyle(session)) return
      invalidateStyle()
      setStyleVersion((version) => version + 1)
    })
    /** MapLibre counts errored tiles as settled. Require positive recovery as well. */
    function clearEvidenceWarning(current: ReplayStyle): void {
      if (!current.evidenceWarning || current.evidence !== 'ready' || current.failedTiles.size
        || current.submit || !map.isSourceLoaded(REPLAY_EVIDENCE_SOURCE)) return
      current.evidenceWarning = false
      setErrors(previous => {
        const remaining = { ...previous }
        delete remaining[REPLAY_EVIDENCE_SOURCE]
        return remaining
      })
    }

    map.on('error', (event) => {
      if (disposed || contextLost || ('style' in event && event.style !== map.style)) return
      const sourceId = 'sourceId' in event && typeof event.sourceId === 'string' ? event.sourceId : 'map'
      // The short-lived picking layer reports its own warning at the click.
      if (sourceId.startsWith(REPLAY_INSPECTION_PREFIX)) return
      const isBasemap = basemapSources.has(sourceId)
      const isEvidence = sourceId === REPLAY_EVIDENCE_SOURCE
      if (session && isCurrentStyle(session)) {
        if (isBasemap && session.raster === 'pending') session.raster = 'failed'
        if (isEvidence) {
          // A revoked URL may fail before the replacement reaches MapLibre.
          if (session.submit || session.evidence === 'broken') return
          const key = sourceFailureKey(sourceId, event)
          if (key !== sourceId) session.failedTiles.add(key)
          else {
            if (!map.getSource<GeoJSONSource>(sourceId)?.loaded()) return
            session.evidence = 'failed'
          }
          session.evidenceWarning = true
          session.inspection?.abort()
          session.popup?.remove()
        }
        if ((recovering && (isBasemap || isEvidence)) || (isEvidence && session.pendingFilters)) map.triggerRepaint()
      }
      const message = isBasemap ? BASEMAP_WARNING : isEvidence ? EVIDENCE_WARNING
        : 'Some replay map content could not be rendered. Retry the selected time.'
      setErrors((current) => ({ ...current, [isEvidence ? sourceId : sourceFailureKey(sourceId, event)]: message }))
    })
    map.on('sourcedata', (event) => {
      if (disposed || contextLost || ('style' in event && event.style !== map.style)) return
      // Idle can follow an errored tile; only successful content establishes recovery.
      const tileLoaded = 'tile' in event && typeof event.tile === 'object' && event.tile !== null
        && 'state' in event.tile && event.tile.state === 'loaded'
      const isBasemap = basemapSources.has(event.sourceId)
      if (event.sourceId === REPLAY_EVIDENCE_SOURCE) {
        if (!session || !isCurrentStyle(session) || session.submit || session.evidence === 'broken'
          || session.evidence === 'unsubmitted') return
        if (tileLoaded) session.failedTiles.delete(sourceFailureKey(event.sourceId, event))
        else if (event.sourceDataType === 'content' && map.getSource<GeoJSONSource>(event.sourceId)?.loaded()) {
          session.evidence = 'ready'
        }
        clearEvidenceWarning(session)
        return
      }
      if (isBasemap ? !tileLoaded : event.sourceDataType !== 'content') return
      if (isBasemap && session && isCurrentStyle(session)) session.raster = 'ready'
      const key = sourceFailureKey(event.sourceId, event)
      const recoveredKeys = isBasemap ? [NO_RASTER_TILES] : []
      if (event.isSourceLoaded || (isBasemap && key !== event.sourceId)) recoveredKeys.push(key)
      if (!recoveredKeys.length) return
      setErrors((current) => {
        if (!recoveredKeys.some((key) => key in current)) return current
        const remaining = { ...current }
        for (const key of recoveredKeys) delete remaining[key]
        return remaining
      })
    })
    map.on('render', () => {
      if (!session || !isCurrentStyle(session)) return
      // Adding layers and changing filters both reparse tiles. In MapLibre 5.22
      // a second reparse can consume a symbol index without its raw tile bytes.
      // Flush the initial style first, then serialize filter changes against
      // Replay's tiles only. Stalled raster requests must never gate inspection.
      session.filtersFlushing = false
      try {
        if (session.submit) {
          const submit = session.submit
          session.submit = undefined
          submit()
          return
        }
        if (session.pendingFilters && map.isSourceLoaded(REPLAY_EVIDENCE_SOURCE)) {
          applyReplayLayerFilters(map, session.pendingFilters)
          session.pendingFilters = undefined
          // setFilter schedules the reload for the next frame. Until then
          // isSourceLoaded still describes the old selection.
          session.filtersFlushing = true
          map.triggerRepaint()
          return
        }
      } catch (error) {
        failUpdate(session, error)
        return
      }
      clearEvidenceWarning(session)
      if (!recovering) return
      const rasterReady = session.raster === 'ready'
      const evidenceReady = session.evidence === 'ready' && !session.failedTiles.size
        && !!map.getSource(REPLAY_EVIDENCE_SOURCE) && map.isSourceLoaded(REPLAY_EVIDENCE_SOURCE)
      const rasterFailed = session.raster === 'failed' && rasterIsSettled()
      const evidenceFailed = session.evidence === 'failed' || session.evidence === 'broken' || session.failedTiles.size > 0
      if (!evidenceReady && !evidenceFailed) return
      if (!rasterReady && !rasterFailed) {
        if (session.raster === 'pending' && rasterCheck === undefined) {
          const current = session
          rasterCheck = window.setTimeout(() => checkForMissingRaster(current), RASTER_CHECK_INTERVAL_MS)
        }
        return
      }
      stopRasterCheck()
      if (!rasterReady && !evidenceReady) {
        setGraphics('unavailable')
        return
      }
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
        raster: 'pending', evidence: 'unsubmitted', failedTiles: new Set(),
      }
      session = current
      try {
        ensureReplayEvidenceLayers(map)
      } catch (error) {
        failUpdate(current, error)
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
      const current = session
      current.inspection?.abort()
      current.popup?.remove()
      const layers = replayHitLayers(map)
      if (!layers.length) return
      const report = (text: string) => { current.popup = openMapNotice(map, event.lngLat, text) }
      if (current.evidence === 'failed' || current.evidence === 'broken' || current.failedTiles.size) {
        return report('Replay point details unavailable. Re-seek the selected time.')
      }
      if (current.submit || current.pendingFilters || current.filtersFlushing
        || current.evidence !== 'ready' || !map.isSourceLoaded(REPLAY_EVIDENCE_SOURCE)) {
        return report('Replay map is still updating. Click the point again when it settles.')
      }
      let feature: maplibregl.MapGeoJSONFeature | undefined
      try {
        feature = map.queryRenderedFeatures(event.point, { layers })[0]
      } catch (error) {
        // A lower layer may belong to somebody else. Never retry without symbols.
        reportReplayMapFailure(error)
        return report('Replay point details unavailable. Re-seek the selected time.')
      }
      if (!feature) return
      if (typeof feature.properties?.batch === 'string') {
        const batch = current.batches?.[feature.properties.batch]
        if (!batch) return report('Replay point details unavailable. Re-seek the selected time.')
        current.inspection = new AbortController()
        inspectReplayDots(map, event.point, batch, feature.properties.category, current.inspection.signal, report, reportReplayMapFailure)
      } else report(`${feature.properties?.label ?? feature.properties?.objectName ?? 'Evidence'} ${feature.properties?.time ?? ''}`)
    })
    return dispose
  }, [basemap, retry])
  useEffect(() => {
    const current = readyStyle.current
    if (!current || !isCurrentStyle(current) || current.evidence === 'broken') return
    const { map } = current
    const source = map.getSource<GeoJSONSource>(REPLAY_EVIDENCE_SOURCE)
    if (!source) return
    const url = evidence.data ? URL.createObjectURL(evidence.data.blob) : null
    current.batches = evidence.data?.inspection
    current.submit = () => {
      current.failedTiles.clear()
      current.evidence = 'pending'
      source.setData(url ?? EMPTY_REPLAY_EVIDENCE)
      const bounds = evidence.data?.bounds
      if (bounds) map.fitBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]], { padding: 40, maxZoom: 15, duration: 0 })
    }
    map.triggerRepaint()
    return () => {
      current.submit = undefined
      current.inspection?.abort()
      current.popup?.remove()
      if (url) URL.revokeObjectURL(url)
    }
  }, [styleVersion, evidence.data])
  useEffect(() => {
    const current = readyStyle.current
    if (!current || !isCurrentStyle(current) || current.evidence === 'broken') return
    if (current.evidence === 'unsubmitted') {
      try {
        applyReplayLayerFilters(current.map, hidden)
      } catch (error) {
        failUpdate(current, error)
      }
    } else {
      current.pendingFilters = hidden
      current.map.triggerRepaint()
    }
    return () => { current.inspection?.abort(); current.popup?.remove() }
  }, [styleVersion, hidden])
  return <section className="space-y-3" data-testid="mission-replay-map">
    <p role={evidence.status === 'error' ? 'alert' : 'status'} className={evidence.status === 'partial' ? 'text-amber-200' : undefined}>{evidence.message}</p>
    {evidence.data && evidence.data.limitations.length > 0 && <ul aria-label="Replay map evidence limitations" className="list-disc pl-5 text-amber-200">
      {evidence.data.limitations.map((limitation, index) => <li key={`${limitation.code}:${limitation.evidenceId}:${index}`}>{limitation.message}</li>)}
    </ul>}
    {evidence.status === 'loading' && <p>{evidence.loaded.toLocaleString()} / {evidence.total.toLocaleString()} records loaded; map reconstruction is not complete.</p>}
    {evidence.data !== null && <p>{evidence.loaded.toLocaleString()} / {evidence.total.toLocaleString()} selected-time records read.</p>}
    <div className="flex flex-wrap gap-4">
      {basemap?.mapId === DISCOVERY && <IrishGridToggle />}
      {(['breadcrumbs', 'current', 'gpx', 'objects'] as const).map((category) => <label key={category} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={!hiddenLayers.includes(category)} onChange={(event) => setHidden(event.target.checked ? hiddenLayers.filter((value) => value !== category) : [...hiddenLayers, category])} />
        {category === 'current' ? 'Current at selected time' : category === 'gpx' ? 'Dated GPX' : category === 'objects' ? 'Markers and drawings' : 'Breadcrumbs'}
      </label>)}
    </div>
    {evidence.data?.removed && <ReplayRemovedBreadcrumbs {...evidence.data.removed} {...{ showRemoved, setShowRemoved, hideLater, setHideLater }} />}
    {basemap?.notice ? <p role="status" className="text-amber-200" data-testid="replay-basemap-notice">{basemap.notice}</p> : null}
    {gridStatus && graphics === 'available' && basemap?.mapId === DISCOVERY &&
      <p role="status" className="text-amber-200" data-testid="irish-grid-status">{gridStatus}</p>}
    {detail && graphics === 'available' && <p role="status" className="text-amber-200" data-testid="discovery-detail-notice">Discovery · {detail}</p>}
    {graphics !== 'available' && <div className="space-y-2 rounded-xl border border-amber-500 p-3">
      <p role="alert" className="text-amber-200">
        Replay map unavailable.{graphics === 'restoring' && ' Restoring the basemap and selected-time evidence.'}
      </p>
      <button type="button" className="rounded border border-stone-500 px-2 py-1 text-sm" onClick={() => {
        setGraphics('restoring')
        setGridStatus('')
        setErrors({})
        setStyleVersion((version) => version + 1)
        setRetry((count) => count + 1)
      }}>Retry Replay map</button>
    </div>}
    {[...new Set(Object.values(errors))].map((message) => <p key={message} role="alert" className="text-amber-200">{message}</p>)}
    <div key={retry} ref={container} className={`h-[28rem] w-full rounded-xl border border-stone-600 ${graphics === 'available' ? '' : 'invisible'}`}
      aria-hidden={graphics !== 'available'} aria-label="Read-only selected mission evidence map" data-basemap-id={basemap?.mapId} data-testid="mission-replay-map-canvas" />
    <p className="text-xs text-stone-300">Historical evidence only. Blue positions are last known at the selected time, not live locations. When a device reported different positions for the same time, every one is marked as conflicting. Purple dots have source GPX timestamps; undated GPX is static outing evidence outside precise replay. Click a point to inspect its identity and time.</p>
  </section>
}

/** Says what an operator had taken off the map, and lets a reviewer choose either view. */
function ReplayRemovedBreadcrumbs(props: {
  readonly then: number
  readonly later: number
  readonly showRemoved: boolean
  readonly setShowRemoved: (show: boolean) => void
  readonly hideLater: boolean
  readonly setHideLater: (hide: boolean) => void
}) {
  const count = (value: number) => `${value.toLocaleString('en-IE')} ${value === 1 ? 'breadcrumb' : 'breadcrumbs'}`
  return <div className="space-y-2 rounded-xl border border-stone-600 p-3 text-sm" data-testid="replay-removed-breadcrumbs">
    {props.then > 0 && <>
      <p>{count(props.then)} had been removed from the map by this time. {props.showRemoved ? 'Shown in grey.' : 'Hidden here.'}</p>
      <label className="flex items-center gap-2"><input type="checkbox" checked={props.showRemoved}
        onChange={(event) => props.setShowRemoved(event.target.checked)} />Show breadcrumbs already removed</label>
    </>}
    {props.later > 0 && <>
      <p>{count(props.later)} {props.later === 1 ? 'was' : 'were'} removed after this time. {props.hideLater ? 'Hidden here.' : 'Shown, because the team could see them then.'}</p>
      <label className="flex items-center gap-2"><input type="checkbox" checked={props.hideLater}
        onChange={(event) => props.setHideLater(event.target.checked)} />Hide breadcrumbs removed later</label>
    </>}
    <p className="text-xs text-stone-300">Removing breadcrumbs changes the map only. Every position stays in the mission record.</p>
  </div>
}
