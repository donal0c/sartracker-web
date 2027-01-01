import { useEffect, useRef, useState } from 'react'
import { folderName, folderPrefix } from '../features/gpx/gpx-area-folders'
import { beginGpxAction, recordGpxActionResult, useGpxStore } from '../features/gpx/gpx-store'
import type { GpxFileMove } from '../features/gpx/gpx-source-state'
import { useMissionStore } from '../features/mission/mission-store'

const button = 'rounded border border-stone-500 px-2 py-1 font-semibold disabled:opacity-50'
const field = 'w-full rounded border border-stone-500 bg-stone-950 p-1'

/** Only a delimited prefix and exactly one matching name may suggest a destination. */
function suggestedFolder(source: string, folders: readonly string[]) {
  const prefix = /^(SA[0-9]+)(?=[._ -])/iu.exec(folderName(source))?.[1]?.toUpperCase()
  const matches = folders.filter(name => name.toUpperCase() === prefix)
  return matches.length === 1 ? matches[0] : undefined
}

/** A deliberate move applies to one exact source path, even when other files share its evidence. */
export function GpxFileMoves({ missionId, root, disabled, move, folders }: {
  missionId: string; root: string; disabled: boolean; move: GpxFileMove; folders: readonly string[] | undefined
}) {
  const records = useGpxStore(state => state.gpxSources)
  const held = new Set(useGpxStore(state => state.heldGpxIds))
  const statusUnavailable = useGpxStore(state => state.statusUnavailable)
  const pending = useGpxStore(state => state.pendingGpxMove)
  const tree = useGpxStore(state => state.areaRoot)
  const controller = useGpxStore(state => state.controller)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const [folder, setFolder] = useState('*')
  const [preview, setPreview] = useState<Awaited<ReturnType<GpxFileMove>> | null>(null)
  const [deferring, setDeferring] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  const session = useRef(0)
  useEffect(() => {
    const invalidate = () => { session.current++; setPreview(null) }
    const stop = useGpxStore.subscribe((next, prev) => {
      if (next.controller !== prev.controller || next.gpxSources !== prev.gpxSources ||
        next.heldGpxIds !== prev.heldGpxIds || next.statusUnavailable !== prev.statusUnavailable ||
        next.areaRoot !== prev.areaRoot || next.activeMissionId !== missionId) invalidate()
    })
    const stopMission = useMissionStore.subscribe((next, prev) => {
      if (next.phase !== prev.phase || next.currentMission?.id !== missionId) invalidate()
    })
    return () => { invalidate(); stop(); stopMission() }
  }, [missionId, root])
  const prefix = folderPrefix(root)
  const uncertainRoot = useGpxStore(state => state.unconfirmedGpxFolders?.some(location => location.root === root))
  let needsScan = !records || uncertainRoot || statusUnavailable
  const files = Object.entries(records ?? {}).flatMap(([id, row]) => {
    if (row.retired || uncertainRoot || statusUnavailable) return []
    if (held.has(id) || row.unchecked || row.unverifiable || row.pendingPaths?.length) {
      if (row.paths.some(file => file.startsWith(prefix))) needsScan = true
      return []
    }
    return row.paths.filter(file => file.startsWith(prefix) && !row.missingPaths.includes(file) &&
      file.slice(prefix.length).toLowerCase().includes(query.toLowerCase()))
      .map(file => ({ id, row, file }))
  })
  const chosen = files.find(item => item.file === source)
  const options = ['', ...(folders ?? [])].filter(name => source !== folderPrefix(name ? prefix + name : root) + folderName(source))
  const suggestion = suggestedFolder(source, options)
  const unavailable = disabled || busy || !controller

  /** Commit is a separate action. A closed panel never loses its result. */
  async function run(action: 'preview' | 'confirm' | 'resume' | 'defer') {
    const mission = useMissionStore.getState()
    const generation = session.current
    const live = () => useGpxStore.getState().activeMissionId === missionId &&
      useGpxStore.getState().controller === controller && useMissionStore.getState().currentMission?.id === missionId
    const recovering = action === 'resume' || action === 'defer'
    if (locked.current || unavailable || !controller || !live()) return
    if (action !== 'defer' && useGpxStore.getState().areaRoot !== root) return
    if (recovering ? pending?.root !== root : !chosen || !options.includes(folder)) return
    const token = recovering ? pending?.token : preview?.token
    if (action !== 'preview' && !token) return
    locked.current = true
    setBusy(true)
    setError('')
    setPreview(null)
    const request = beginGpxAction(missionId, mission.currentMission?.name ?? null)
    try {
      if (action === 'preview' && chosen) {
        const result = await move({ action, missionId, id: chosen.id, revision: chosen.row.revision, root, source, folder })
        if (generation === session.current && live()) setPreview(result)
      } else if (action !== 'preview' && token) {
        const result = await move({ action, missionId, token })
        if (generation === session.current && live()) {
          setSource('')
          setFolder('*')
        }
        recordGpxActionResult(request, { tone: 'done', message: action === 'defer'
          ? 'Manual recovery recorded. Check all locations before relying on these files.' : 'Moved GPX file to ' + result.target })
      }
    } catch (reason) {
      const message = (reason instanceof Error ? reason.message : String(reason)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
      if (generation === session.current && live()) setError(message)
      recordGpxActionResult(request, { tone: 'problem', message })
    } finally {
      if (action !== 'preview' && live()) {
        try { await controller.refreshMission(missionId) }
        catch { recordGpxActionResult(request, { tone: 'problem', message: 'GPX list not refreshed. Reopen this mission and check both folders.' }) }
      }
      locked.current = false
      setBusy(false)
    }
  }

  if (pending && pending.root !== root) return <p>Check the unfinished move under {pending.root} first.</p>
  if (!pending && !folders) return <p>Choose Find subfolders to move an imported file.</p>
  return <section className="space-y-2 border-y border-stone-600 py-2 [overflow-wrap:anywhere]" aria-label="Move one GPX file">
    <strong>Move one GPX file</strong>
    <p>Only on one drive with hard links. Some removable drives cannot do this. If unavailable, copy to a free name, check the copy and rescan before removing the original.</p>
    {pending ? <>
      <p>Move incomplete. Check both locations. Resume only if the selected file is unchanged.</p>
      <p>From {pending.source}</p><p>To {pending.target}</p>
      {pending.holding && <p>Temporary file may be at {pending.holding}</p>}
      {tree !== root && <p>Reconnect and enable subfolders for {root} to resume.</p>}
      <button type="button" className={button} disabled={unavailable || tree !== root} data-testid="gpx-move-resume" onClick={() => void run('resume')}>Resume this move</button>
      {deferring ? <>
        <p>This ends automatic recovery and allows Finish. No files change. Current watches will import files normally again. Stop affected watches first if you are unsure. Keep all copies and check all paths manually.</p>
        <button type="button" className={button} disabled={unavailable} data-testid="gpx-move-defer-confirm" onClick={() => void run('defer')}>Confirm manual recovery</button>
        <button type="button" className={button} disabled={busy} onClick={() => setDeferring(false)}>Cancel</button>
      </> : <button type="button" className={button} disabled={unavailable} data-testid="gpx-move-defer" onClick={() => setDeferring(true)}>Record for manual recovery</button>}
    </> : <>
      {needsScan && <p role="status">Unverified files cannot move. Check the drive, rescan watches and review GPX groups and days.</p>}
      <input className={field} disabled={busy} placeholder="Filter files by name or folder" aria-label="Filter GPX files"
        value={query} onChange={event => { setQuery(event.target.value); setSource(''); setFolder('*'); setPreview(null) }} />
      {files.length > 50 && <p>First 50 of {files.length} files. Filter to find the exact path.</p>}
      <select className={field} aria-label="File to move" data-testid="gpx-move-source" value={source} disabled={busy}
        onChange={event => { setSource(event.target.value); setFolder('*'); setPreview(null); setError('') }}>
        <option value="">Choose a file…</option>
        {files.slice(0, 50).map(item => <option key={item.file} value={item.file}>{item.file.slice(prefix.length)}</option>)}
      </select>
      {chosen && <>
        <p>From {source}</p>
        {chosen.row.paths.length > 1 && <p>Several files share this track. Only this file will move.</p>}
        {suggestion && <button type="button" className={button} disabled={busy} data-testid="gpx-move-suggest"
          onClick={() => { setFolder(suggestion); setPreview(null) }}>Suggest {suggestion} from file name</button>}
        <select className={field} aria-label="Destination folder" data-testid="gpx-move-target" disabled={busy}
          value={folder} onChange={event => { setFolder(event.target.value); setPreview(null) }}>
          <option value="*">Choose destination…</option>
          {options.map(name => <option key={name} value={name}>{name || 'Main folder (Unallocated)'}</option>)}
        </select>
        {preview ? <>
          <p>To {preview.target}</p>
          <button type="button" className={button} disabled={unavailable} data-testid="gpx-move-confirm" onClick={() => void run('confirm')}>Confirm move</button>
          <button type="button" className={button} disabled={busy} data-testid="gpx-move-cancel" onClick={() => setPreview(null)}>Cancel</button>
        </> : <button type="button" className={button} disabled={unavailable || !options.includes(folder)}
          data-testid="gpx-move-preview" onClick={() => void run('preview')}>Preview move</button>}
      </>}
    </>}
    {busy && <p role="status">Checking the GPX file…</p>}
    {error && <p role="alert" className="font-semibold text-rose-300">{error}</p>}
  </section>
}
