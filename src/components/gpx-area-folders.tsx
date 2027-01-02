import { useEffect, useRef, useState } from 'react'
import type { GpxImportSource } from '../infrastructure/gpx-import-source/tauri-gpx-import-source'
import { groupGpxPage } from '../features/gpx/group-gpx-page'
import { GpxFileMoves } from './gpx-file-moves'
import { folderName, folderPrefix } from '../features/gpx/gpx-area-folders'
import { beginGpxAction, recordGpxActionResult, useGpxStore, type GpxActionRequest } from '../features/gpx/gpx-store'
import { useMissionStore } from '../features/mission/mission-store'

const button = 'rounded-lg border border-stone-500 bg-stone-800 px-2 py-1 font-semibold disabled:opacity-50'
const field = 'min-w-0 rounded-lg border border-stone-600 bg-stone-950 px-2 py-1.5'

/** Only an open, live mission can widen a folder watch. */
function readOnly(state: ReturnType<typeof useMissionStore.getState>) {
  const mission = state.currentMission
  return (state.phase !== 'active' && state.phase !== 'paused') || !mission
    || (mission.status !== 'active' && mission.status !== 'paused')
    || (mission.storage_state !== undefined && mission.storage_state !== 'live')
}

/** Lists only on request. Folder creation and watching are separate deliberate actions. */
export function GpxAreaFolders({ missionId, root, roots, source, disabled: unavailable, chooseRoot, watch }: {
  readonly missionId: string
  readonly root: string
  readonly roots: readonly string[]
  readonly source: NonNullable<GpxImportSource['areaFolders']>
  readonly disabled: boolean
  readonly chooseRoot: (selection: { mission: string; path: string; group: typeof groupGpxPage } | null) => void
  readonly watch: (path: string, request: GpxActionRequest) => Promise<void>
}) {
  const disabled = useMissionStore(readOnly) || unavailable
  const [name, setName] = useState('')
  const recovery = useGpxStore(state => state.pendingGpxMove)
  const activeTree = useGpxStore(state => state.areaRoot)
  const pending = useGpxStore(state => state.pendingAreaRoot)
  const recursive = activeTree === root
  const [snapshot, setPreview] = useState<{ root: string; missionId: string; result: Awaited<ReturnType<typeof source.preview>> } | null>(null)
  const preview = snapshot?.root === root && snapshot.missionId === missionId ? snapshot.result : null
  const [listing, setListing] = useState<{ names: readonly string[]; incomplete: boolean } | null>(null)
  const [created, setCreated] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const locked = useRef(false)
  const byteCount = new TextEncoder()
  const nameError = byteCount.encode(name).length > 255 || byteCount.encode(folderPrefix(root) + name).length > 4096
    ? 'Shorten the folder name. Use up to 255 bytes for the name and 4096 bytes for the full path.' : null
  const generation = useRef(0)
  useEffect(() => {
    const expire = () => { generation.current++ }
    const invalidate = () => { expire(); setPreview(null) }
    const unsubscribe = useGpxStore.subscribe((next, prev) => {
      if (next.activeMissionId !== prev.activeMissionId || !next.watchedDirectories.includes(root)) {
        invalidate()
        chooseRoot(null)
      } else if (next.controller !== prev.controller) invalidate()
    })
    const stop = useMissionStore.subscribe((next, prev) => {
      if (next.currentMission?.id !== prev.currentMission?.id) {
        invalidate()
        chooseRoot(null)
      } else if (readOnly(next)) invalidate()
    })
    return () => { expire(); unsubscribe(); stop() }
  }, [root, missionId, chooseRoot])

  /** Keep failures tied to the initiating mission even if the user closed the panel. */
  async function run(action: 'list' | 'create' | 'watch' | 'preview' | 'enable' | 'disable', child = '') {
    const token = generation.current
    const current = () => token === generation.current && useGpxStore.getState().activeMissionId === missionId
      && useGpxStore.getState().watchedDirectories.includes(root) && useMissionStore.getState().currentMission?.id === missionId
    const mission = useMissionStore.getState()
    if (!current() || locked.current || disabled || readOnly(mission)) return
    locked.current = true
    setBusy(true)
    const request = beginGpxAction(missionId, mission.currentMission?.name ?? null)
    try {
      if (action === 'preview') {
        setPreview(null)
        const result = await source.preview(missionId, root)
        if (current()) setPreview({ root, missionId, result })
      } else if (action === 'enable' || action === 'disable') {
        const save = useGpxStore.getState().controller?.setAreaRoot
        if (!save || (action === 'enable' && !preview)) throw new Error('Preview the watched folder again.')
        await save(action === 'enable' ? root : null)
        if (current()) setPreview(null)
      } else if (action === 'list') {
        setListing(null)
        setCreated(null)
        const result = await source.list(missionId, root)
        if (current()) setListing(result)
      } else if (action === 'create') {
        await source.create(missionId, root, child)
        if (!current()) {
          recordGpxActionResult(request, { tone: 'done', message: 'Created ' + child + ' in ' + root + '. Check the folder before watching it.' })
          return
        }
        setName('')
        setPreview(null)
        setCreated(child)
        setListing(null)
      } else {
        const path = await source.check(missionId, root, child)
        if (!current()) throw new Error('Watch cancelled because the mission or folder changed.')
        const state = useGpxStore.getState()
        if (state.watchedDirectories.length >= 50) throw new Error('This mission already watches 50 folders.')
        if (state.importing || state.loading) throw new Error('Wait for GPX to finish loading, then choose Watch again.')
        await watch(path, request)
      }
      if (current()) setProblem(null)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const message = 'GPX folders · ' + reason.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      if (current()) setProblem(message)
      else recordGpxActionResult(request, { tone: 'problem', message })
    } finally {
      locked.current = false
      setBusy(false)
    }
  }

  const picker = (
    <label className="block font-semibold">Area folders under
      <select className={field + ' mt-1 w-full'} disabled={busy || disabled} value={root}
        data-testid="gpx-area-root" onChange={event => {
          setPreview(null)
          const path = event.target.value
          chooseRoot(path ? { mission: missionId, path, group: groupGpxPage } : null)
        }}>
        <option value="">Choose a watched folder…</option>
        {roots.map(path => <option key={path} value={path}>{folderName(path)} · {path}</option>)}
      </select>
    </label>
  )
  const fallback = recovery && source.move && (!recursive || root !== recovery.root) &&
    <GpxFileMoves key={recovery.token} missionId={missionId} root={recovery.root}
      disabled={disabled || busy} move={source.move} folders={undefined} />
  if (!root) return <>{picker}{fallback}</>
  return (
    <div className="space-y-2 rounded-xl border border-stone-700 bg-stone-900/30 p-3 text-xs text-stone-100">
      {picker}
      {fallback}
      <p className="break-all text-stone-300">This page groups tracks by recorded folder under {root}. Copies can share one track. Other tracks stay under Unallocated.</p>
      {pending === root && <>
        <p>Backup recovered. Preview and include subfolders again or keep this watch on the main folder only.</p>
        <button type="button" className={button} disabled={disabled || busy} data-testid="gpx-area-decline"
          onClick={() => void run('disable')}>Keep main folder only</button>
      </>}
      {recursive ? <>
        <p>Watching this folder and its subfolders, including new ones. Scans start every 30 seconds when available.</p>
        <button type="button" className={button} disabled={disabled || busy} data-testid="gpx-area-disable"
          onClick={() => void run('disable')}>Stop including subfolders</button>
      </> : <>
        <p>Subfolders need separate watches unless you include them here.</p>
        {pending && pending !== root ? <p className="break-all">Review the recovered folder first: {pending}</p> :
          activeTree ? <p className="break-all">Already including subfolders under {activeTree}.</p> :
          <button type="button" className={button} disabled={disabled || busy} data-testid="gpx-area-preview"
            onClick={() => void run('preview')}>Preview all subfolders</button>}
        {!activeTree && preview && <div className="space-y-2 border-l-2 border-stone-500 pl-2">
          <p>Found {preview.files} GPX {preview.files === 1 ? 'file' : 'files'} across this folder and {preview.folders} {preview.folders === 1 ? 'subfolder' : 'subfolders'}.</p>
          {preview.examples.length > 0 && <p className="break-all">Includes {preview.examples.join(', ')}</p>}
          {preview.warning && <p role="alert" className="text-amber-200">{preview.warning}</p>}
          <p>Use a dedicated mission folder. This will import files from all current and future subfolders, including any backups.</p>
          <button type="button" className={button} disabled={disabled || busy} data-testid="gpx-area-enable"
            onClick={() => void run('enable')}>Include current and future subfolders</button>
        </div>}
      </>}
      <button type="button" className={button} disabled={disabled || busy} data-testid="gpx-area-list"
        onClick={() => void run('list')}>{listing ? 'Refresh folders' : 'Find subfolders'}</button>
      <div className="flex gap-2">
        <input aria-label="New area folder" placeholder="New folder, e.g. SA1" value={name}
          data-testid="gpx-area-name" disabled={disabled || busy} className={field + ' flex-1'}
          onChange={event => { setName(event.target.value); setProblem(null) }} />
        <button type="button" className={button} disabled={disabled || busy || !name.trim() || !!nameError}
          data-testid="gpx-area-create" onClick={() => void run('create', name)}>Create folder</button>
      </div>
      {nameError && <p role="alert" className="font-semibold text-rose-300">{nameError}</p>}
      {busy && <p role="status">Checking folders…</p>}
      {problem && <p role="alert" data-testid="gpx-area-error" className="break-all font-semibold text-rose-300">{problem}</p>}
      {created && <p role="status" className="break-all">Created {created}.{!recursive && !roots.includes(folderPrefix(root) + created) && ' Choose Watch to import files from it.'}</p>}
      {listing?.incomplete && <p role="alert" className="text-amber-200">Some folders or links are left out. Check names and use Watch Folder to select a folder directly.</p>}
      {listing && !listing.incomplete && !listing.names.length && <p>No subfolders found.</p>}
      {recursive && !fallback && source.move && <GpxFileMoves key={recovery?.token ?? root} missionId={missionId} root={root} disabled={disabled || busy}
        move={source.move} folders={listing?.names} incomplete={listing?.incomplete} />}
      <div className="space-y-1">
        {(listing?.names ?? (created ? [created] : [])).map(child => (
          <div className="flex items-center justify-between gap-2" key={child}>
            <span className="break-all">{child}</span>
            {recursive ? <span>Included in scan</span> : roots.includes(folderPrefix(root) + child) ? <span>Watched</span> :
              <button type="button" className={button} disabled={busy || disabled || roots.length >= 50}
                data-testid={'gpx-area-watch-' + child} aria-label={'Watch ' + child}
                onClick={() => void run('watch', child)}>Watch</button>}
          </div>
        ))}
      </div>
      {roots.length >= 50 && <p className="text-amber-200">All 50 watches are in use.</p>}
      <p className="text-stone-300">Folders do not assign search areas or days.</p>
    </div>
  )
}
