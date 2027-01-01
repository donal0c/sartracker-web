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
  const groups = useMemo(() => areaGroups(records ?? {}, gpx.watchedDirectories, gpx.areaRoot),
    [records, gpx.watchedDirectories, gpx.areaRoot])

  useEffect(() => {
    let active = true
    setLinks(null)
    if (api?.listGpxAreaLinks) void api.listGpxAreaLinks(missionId).then(result => {
      if (active) setLinks(result)
    }, () => { if (active) setProblem('Cannot read GPX area links. Close and reopen groups to retry.') })
    return () => { active = false }
  }, [api, missionId])

  const uncertain = gpx.gpxSourceWarning?.startsWith('GPX source status uncertain.')
  if (!records || !links || failed || gpx.activeMissionId !== missionId) {
    return <p role="status">{problem || gpx.gpxSourceWarning || (failed ? 'Check search area loading.' :
      'Waiting for GPX sources and links. If unavailable, rescan or reopen groups.')}</p>
  }
  const all = [...groups.values()].flat()
  const byFolder = new Map(links.map(link => [link.folder, link]))
  const byArea = new Map(areas.map(item => [item.id, item.name]))
  const selectedArea = selected && byArea.has(selected) ? selected : null
  const linked = (id: string) => links.filter(link => link.drawingId === id).flatMap(link => groups.get(link.folder) ?? [])
  const current = byFolder.get(folder)
  const isArea = folder.startsWith('area:')
  const lostGroup = folder !== '*' && !(isArea ? byArea.has(folder.slice(5)) : groups.has(folder))
  const lostDay = day !== '*' && day !== '' && !gpx.outings.some(item => item.id === day)
  const group = folder === '*' ? all : isArea ? linked(folder.slice(5)) : groups.get(folder) ?? []
  const ids = lostGroup || lostDay ? [] : group.filter(id => day === '*' || (records[id]?.outingId ?? '') === day)
  const omitted = new Set(gpx.omittedTracks)
  const hiddenRows = new Set(hidden)
  const visible = new Set(gpx.mapImports.filter(row => getEffectiveGpxTracksVisible(layers) && !hiddenRows.has(row.id)).map(row => row.id))
  const reliable = gpx.mapCountScope === 'mission'
  const linkable = !!folder && groups.has(folder) && folder !== 'shared'
  const unavailable = busy || gpx.loading || gpx.importing || gpx.mapCountScope === 'pending'
  const canEdit = !unavailable && !gpx.statusUnavailable && !uncertain
  const missing = new Set(gpx.missingGpxIds)
  const copies = new Set(gpx.savedCopies)
  const held = new Set(gpx.heldGpxIds)
  const unverified = (id: string) => gpx.statusUnavailable || held.has(id)
  const blocked = (id: string) => (unverified(id) || missing.has(id)) && !copies.has(id)
  const available = ids.filter(id => !blocked(id))
  const missingLinks = links.filter(link => link.drawingId && (!byArea.has(link.drawingId) || !groups.has(link.folder)))
  const onPage = Math.min(page, Math.max(0, Math.ceil(ids.length / 25) - 1))

  /** Refresh takes its id list from this render. Never apply another mission's pending click. */
  function choose(targets: readonly string[], show: boolean, saved?: readonly string[]) {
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
    void gpx.controller.selectTracks(missionId, [...next], gpx.omittedDays ?? [], ...(saved ? [saved] : []))
  }

  /** Recheck this exact location and saved watch scope before recognising a new absence. */
  async function confirmLocation(identity: string) {
    if (!gpx.controller || gpx !== useGpxStore.getState() || useMissionStore.getState().currentMission?.id !== missionId) return
    const request = beginGpxAction(missionId, null)
    setBusy(true)
    try {
      const result = await gpx.controller.rescanWatchedDirectories(undefined, 'manual', identity)
      const repair = identity === gpx.repairToken
      const latest = useGpxStore.getState()
      if (result.outcome === 'refused' || result.outcome === 'stale' || result.areaIncomplete ||
          result.outcome === 'failed' || latest.statusUnavailable || latest.unconfirmedGpxFolders?.some(item => item.identity === identity)) {
        if (repair) throw new Error('GPX file status not repaired. Check the drive and file warnings, then retry.')
        throw new Error('GPX folder check incomplete. Check the drive and saved watches, then retry.')
      }
      recordGpxActionResult(request, { tone: 'done', message: repair ? 'GPX file status repaired. Review unverified tracks.' : latest.unconfirmedGpxFolders?.length
        ? 'GPX folder checked. Other folders still need verification.' : 'GPX folder checked. Review the current file status.' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not verify the GPX folder. Check the drive and retry.'
      recordGpxActionResult(request, { tone: 'problem', message })
    } finally { setBusy(false) }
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
      if (uncertain || gpx.mapCountScope !== 'mission' || ids.some(id => !visible.has(id) || records?.[id]?.unchecked || records?.[id]?.pendingPaths?.length)) {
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
    {uncertain && <p role="alert" className="text-amber-200">Last known file status only. Check original files before relying on these tracks.</p>}
    <p>{all.length} active across all pages · {groups.get('')?.length} unallocated · {groups.get('shared')?.length} shared across folders</p>
    <p>Tick to include in this session. Layers and hidden days still apply. Tracks do not prove coverage.</p>
    {gpx.repairToken && <div className="text-amber-200">
      <p>Repair keeps damaged files and checks watched originals. Older tracks without fingerprints can reappear with warnings. Other unverified tracks stay off unless you select a saved copy.</p>
      <button className={button} disabled={unavailable} onClick={() => void confirmLocation(gpx.repairToken!)}>Repair GPX file status</button>
    </div>}
    {gpx.unconfirmedGpxFolders?.map(item => <div key={item.identity} className="text-amber-200">
      <p>Files unverified. Check the drive and folder. Confirming hides tracks with no remaining copies from the map.</p>
      <p className="break-all">{item.root}</p>
      <button className={button} disabled={unavailable} onClick={() => void confirmLocation(item.identity)}>Confirm this folder and rescan</button>
    </div>)}
    {problem && <p role="alert" className="text-amber-200">{problem}</p>}
    {selectedArea && <button className={button} onClick={() => { setFolder('area:' + selectedArea); setDay('*'); setPage(0) }}>
      Selected area · {byArea.get(selectedArea)} ({linked(selectedArea).length})</button>}
    <select aria-label="GPX folder or area" className={field} value={folder}
      onChange={event => { setFolder(event.target.value); setArea(''); setPage(0) }}>
      <option value="*">All tracks ({all.length})</option>
      {lostGroup && <option value={folder} disabled>Group unavailable. Choose again.</option>}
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
      {lostDay && <option value={day} disabled>Day unavailable. Choose again.</option>}
      {gpx.outings.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select>
    <p>{ids.length} selected · {reliable ? ids.filter(id => visible.has(id)).length + ' on map' : 'Map counts unconfirmed'}</p>
    <div className="flex flex-wrap gap-1">
      <button className={button} disabled={unavailable || !available.length} onClick={() => choose(available, true)}>Show group</button>
      <button className={button} disabled={unavailable || !available.length} onClick={() => choose(available, false)}>Hide group</button>
      <button className={button} disabled={unavailable || !ids.length || !mapReady} onClick={zoom}>Zoom to group</button>
      {!mapReady && <p>Group zoom needs the main GPX map.</p>}
      <button className={button} disabled={unavailable || !omitted.size} onClick={() => choose([...omitted], true)}>Clear GPX filter</button>
    </div>
    {ids.slice(onPage * 25, onPage * 25 + 25).map(id => {
      const source = records[id]!
      return <div key={id} className="break-all">
        {source.pendingPaths?.length ? <p className="text-amber-200">File not found. Verify the recorded location.</p> : null}
        {source.unverifiable && <p className="text-amber-200">No file fingerprint. Verify manually.</p>}
        {source.unchecked && <p className="text-amber-200">File status unverified. Check all recorded paths.</p>}
        <label><input type="checkbox" checked={!blocked(id) && !omitted.has(id)} disabled={unavailable || blocked(id)}
          onChange={event => choose([id], event.target.checked)} /> {source.displayName}</label>
        {' · '}{source.outingId ? gpx.outings.find(item => item.id === source.outingId)?.label ?? 'Unknown day' : 'No day'}
        {' · '}{!reliable ? 'Map unconfirmed' : visible.has(id) ? 'On map'
          : blocked(id) ? unverified(id) ? 'Unverified · off map' : 'Missing · off map' : omitted.has(id) ? 'Filtered out'
            : source.outingId && gpx.omittedDays?.includes(source.outingId) ? 'Day hidden'
              : !getEffectiveGpxTracksVisible(layers) || hiddenRows.has(id) ? 'Hidden in Layers' : 'Not drawn'}
        {(unverified(id) || missing.has(id)) && <div className="text-amber-200">
          {unverified(id) ? 'Unverified saved evidence only.' : 'Files missing. Saved evidence only.'}
          <button className={button} disabled={unavailable} onClick={() => {
            if (copies.has(id)) choose([], false, [...copies].filter(item => item !== id))
            else choose([id], true, [...copies, id])
          }}>{copies.has(id) ? 'Stop showing saved copy' : 'Show saved copy for this session'}</button>
        </div>}
        <details><summary>{source.paths.length > 1 ? source.paths.length + ' copies' : 'Recorded path'}</summary>
          {source.paths.map(path => <p key={path}>{path}{source.missingPaths.includes(path) && ' · missing'}
            {source.uncheckedPaths?.includes(path) && ' · unverified'}</p>)}</details>
      </div>
    })}
    {onPage > 0 && <button className={button} onClick={() => setPage(onPage - 1)}>Previous tracks</button>}
    {(onPage + 1) * 25 < ids.length && <button className={button} onClick={() => setPage(onPage + 1)}>Next tracks</button>}
  </section>
}
