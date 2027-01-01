import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { GpxAreaLink } from '../infrastructure/mission-store/tauri-mission-store'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { areaGroups, boundsForTracks } from '../features/gpx/gpx-area-groups'
import { useGpxStore, beginGpxAction, recordGpxActionResult } from '../features/gpx/gpx-store'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { getEffectiveGpxTracksVisible } from '../features/layers/effective-overlay-visibility'
import { currentGpxMap, watchGpxMap } from '../features/map/use-map-gpx-overlays'
import { useMissionStore } from '../features/mission/mission-store'

const button = 'rounded border border-stone-500 px-2 py-1 disabled:opacity-50'
const field = 'w-full rounded border border-stone-500 bg-stone-950 p-1'

/** Separate session choices from saved Layers preferences, retired evidence and day exclusions. */
export default function GpxGroups({ missionId }: { missionId: string }) {
  const gpx = useGpxStore()
  const mapReady = useSyncExternalStore(watchGpxMap, currentGpxMap)
  const api = gpx.controller?.areaLinks
  const drawings = useDrawingStore(state => state.drawings)
  const selected = useDrawingStore(state => state.selectedDrawingId)
  const failed = useDrawingStore(state => state.loadError || state.loading)
  const areas = drawings.filter(area => area.mission_id === missionId && area.type === 'search_area')
  const layers = useLayerVisibilityStore(state => state.groupVisibility)
  const hidden = useLayerVisibilityStore(state => state.hiddenGpxImportIds)
  const [links, setLinks] = useState<readonly GpxAreaLink[] | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const [folder, setFolder] = useState('')
  const [area, setArea] = useState('')
  const [day, setDay] = useState('*')
  const [page, setPage] = useState(0)
  const records = gpx.gpxSources
  const groups = useMemo(() => areaGroups(records ?? {}, gpx.watchedDirectories), [records, gpx.watchedDirectories])

  useEffect(() => {
    let active = true
    setLinks(null)
    if (api?.listGpxAreaLinks) void api.listGpxAreaLinks(missionId).then(result => {
      if (active) setLinks(result)
    }, () => { if (active) setProblem('Cannot read GPX area links. Close and reopen groups to retry.') })
    return () => { active = false }
  }, [api, missionId])

  if (!records || !links || failed || gpx.gpxSourceWarning?.startsWith('GPX source status uncertain.') || gpx.activeMissionId !== missionId) {
    return <p role="status">{problem || gpx.gpxSourceWarning || (failed ? 'Check search area loading.' :
      'Waiting for GPX sources and links. If unavailable, rescan or reopen groups.')}</p>
  }
  const all = [...groups.values()].flat()
  const byFolder = new Map(links.map(link => [link.folder, link]))
  const byArea = new Map(areas.map(item => [item.id, item.name]))
  const selectedArea = selected && byArea.has(selected) ? selected : null
  const linked = (id: string) => links.filter(link => link.drawingId === id).flatMap(link => groups.get(link.folder) ?? [])
  const current = byFolder.get(folder)
  const group = folder === '*' ? all : folder.startsWith('area:') ? linked(folder.slice(5)) : groups.get(folder) ?? []
  const ids = group.filter(id => day === '*' || (records[id]?.outingId ?? '') === day)
  const omitted = new Set(gpx.omittedTracks)
  const hiddenRows = new Set(hidden)
  const visible = new Set(gpx.mapImports.filter(row => getEffectiveGpxTracksVisible(layers) && !hiddenRows.has(row.id)).map(row => row.id))
  const reliable = gpx.mapCountScope === 'mission'
  const linkable = !!folder && groups.has(folder) && folder !== 'shared'
  const unavailable = busy || gpx.loading || gpx.importing || gpx.mapCountScope === 'pending'
  const canEdit = !unavailable && !gpx.gpxSourceWarning
  const missingLinks = links.filter(link => link.drawingId && (!byArea.has(link.drawingId) || !groups.has(link.folder)))
  const onPage = Math.min(page, Math.max(0, Math.ceil(ids.length / 25) - 1))

  /** Refresh takes its id list from this render. Never apply another mission's pending click. */
  function choose(targets: readonly string[], show: boolean) {
    if (!gpx.controller?.selectTracks || useGpxStore.getState() !== gpx ||
      useMissionStore.getState().currentMission?.id !== missionId) {
      setProblem('GPX tracks changed. Check the selection and retry.')
      return
    }
    const next = new Set(gpx.omittedTracks)
    for (const id of targets) {
      if (show) next.delete(id)
      else next.add(id)
    }
    setProblem('')
    void gpx.controller.selectTracks(missionId, [...next], gpx.omittedDays ?? [])
  }

  /** Store only a deliberate link. Preserve errors in the mission even if the panel closes. */
  async function save(path: string, drawingId: string | null) {
    const mission = useMissionStore.getState().currentMission
    if (!api?.saveGpxAreaLink || saving.current || !mission || mission.id !== missionId ||
      gpx.controller !== useGpxStore.getState().controller) return
    const request = beginGpxAction(missionId, mission.name)
    saving.current = true
    setBusy(true)
    setProblem('')
    try {
      const saved = await api.saveGpxAreaLink({ missionId, folder: path, drawingId, expected: byFolder.get(path)?.revision ?? null })
      setLinks(saved)
      recordGpxActionResult(request, { tone: 'done', message: drawingId ? 'Folder linked.' : 'Folder unlinked.' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save folder link. Reopen GPX groups.'
      setProblem(message)
      recordGpxActionResult(request, { tone: 'problem', message })
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  /** Zoom only to visible geometry, never to a partial or out-of-date group. */
  function zoom() {
    try {
      const wanted = new Set(ids)
      if (gpx.mapCountScope !== 'mission' || ids.some(id => !visible.has(id))) {
        throw new Error('Some tracks are hidden or unavailable. Check Layers, days and the GPX map notice.')
      }
      const map = currentGpxMap()
      if (!map) throw new Error('GPX map unavailable. Return to the main map.')
      const bounds = boundsForTracks(gpx.mapImports.filter(row => wanted.has(row.id)))
      map.resize()
      const camera = map.cameraForBounds(bounds, { padding: 88, maxZoom: 16 })
      if (!camera || camera.zoom === undefined) throw new Error('Cannot fit these tracks. Check the map size.')
      map.jumpTo({ ...camera, zoom: camera.zoom - 0.25, bearing: 0, pitch: 0 })
      const { clientWidth, clientHeight } = map.getContainer()
      for (const point of bounds) {
        const { x, y } = map.project(point)
        if (!(x > 12 && y > 12 && x < clientWidth - 12 && y < clientHeight - 12)) {
          throw new Error('Some track ends are outside this map. Zoom out or check the map limits.')
        }
      }
      setProblem('')
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Unable to zoom to the selected GPX tracks.')
    }
  }

  return <section className="space-y-2 py-2 text-xs text-stone-100">
    <p>{all.length} active across all pages · {groups.get('')?.length} unallocated · {groups.get('shared')?.length} shared across folders</p>
    <p>These session filters affect current tracks only. Layers and hidden days still apply. Tracks do not prove coverage.</p>
    {problem && <p role="alert" className="text-amber-200">{problem}</p>}
    {selectedArea && <button className={button} onClick={() => { setFolder('area:' + selectedArea); setDay('*'); setPage(0) }}>
      Selected area · {byArea.get(selectedArea)} ({linked(selectedArea).length})</button>}
    <select aria-label="GPX folder or area" className={field} value={folder}
      onChange={event => { setFolder(event.target.value); setArea(''); setPage(0) }}>
      <option value="*">All tracks ({all.length})</option>
      {[...groups].map(([key, values]) => <option key={key} value={key}>
        {key === 'shared' ? 'Shared copies' : key || 'Unallocated'} ({values.length})</option>)}
      {areas.map(item => <option key={item.id} value={'area:' + item.id}>Area · {item.name} · {item.id} ({linked(item.id).length})</option>)}
    </select>
    {linkable && <div className="space-y-1 break-all">
      <p>{folder} · {current?.drawingId ? byArea.get(current.drawingId) ?? 'Area unavailable' : 'No area link'}</p>
      <select className={field} aria-label="Link to drawn search area" value={area} onChange={event => setArea(event.target.value)}>
        <option value="">Choose a drawn area</option>
        {areas.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
      </select>
      <button className={button} disabled={!canEdit || !byArea.has(area) || area === current?.drawingId}
        onClick={() => void save(folder, area)}>Confirm link</button>
      {current?.drawingId && <button className={button} disabled={!canEdit} onClick={() => void save(folder, null)}>Unlink</button>}
    </div>}
    {missingLinks.map(link => <p key={link.folder} className="break-all text-amber-200">Check unavailable link · {link.folder}
      <button className={button} disabled={!canEdit} onClick={() => void save(link.folder, null)}>Unlink</button></p>)}
    <select className={field} aria-label="Choose GPX day" value={day} onChange={event => { setDay(event.target.value); setPage(0) }}>
      <option value="*">All days</option><option value="">No day assigned</option>
      {gpx.outings.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select>
    <p>{ids.length} selected · {reliable ? ids.filter(id => visible.has(id)).length + ' on map' : 'Map counts unconfirmed'}</p>
    <div className="flex flex-wrap gap-1">
      <button className={button} disabled={unavailable || !ids.length} onClick={() => choose(ids, true)}>Show group</button>
      <button className={button} disabled={unavailable || !ids.length} onClick={() => choose(ids, false)}>Hide group</button>
      <button className={button} disabled={unavailable || !ids.length || !mapReady} onClick={zoom}>Zoom to group</button>
      {!mapReady && <p>Group zoom needs the main GPX map.</p>}
      <button className={button} disabled={unavailable || !omitted.size} onClick={() => choose([...omitted], true)}>Clear GPX filter</button>
    </div>
    {ids.slice(onPage * 25, onPage * 25 + 25).map(id => {
      const source = records[id]!
      return <div key={id} className="break-all">
        <label><input type="checkbox" checked={!omitted.has(id)} disabled={unavailable}
          onChange={event => choose([id], event.target.checked)} /> {source.displayName}</label>
        {' · '}{source.outingId ? gpx.outings.find(item => item.id === source.outingId)?.label ?? 'Unknown day' : 'No day'}
        {' · '}{!reliable ? 'Map unconfirmed' : visible.has(id) ? 'On map' : 'Not drawn'}
        <details><summary>{source.paths.length > 1 ? source.paths.length + ' copies' : 'Recorded path'}</summary>
          {source.paths.map(path => <p key={path}>{path}{source.missingPaths.includes(path) && ' · missing'}</p>)}</details>
      </div>
    })}
    {onPage > 0 && <button className={button} onClick={() => setPage(onPage - 1)}>Previous tracks</button>}
    {(onPage + 1) * 25 < ids.length && <button className={button} onClick={() => setPage(onPage + 1)}>Next tracks</button>}
  </section>
}
