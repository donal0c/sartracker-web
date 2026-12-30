import { useEffect, useState } from 'react'

import { useGpxStore } from '../features/gpx/gpx-store'
import type { GpxRuntimeController } from '../features/gpx/start-gpx-runtime'
import type { RetiredGpxPage } from '../infrastructure/mission-store/tauri-mission-store'

type Props = {
  readonly missionId: string
  readonly tracks: NonNullable<GpxRuntimeController['retiredTracks']>
  readonly beginRestore: () => (name: string) => void
}

const button = 'rounded-lg border border-stone-500 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-100 hover:border-amber-300 disabled:opacity-50'

/** Loads saved track metadata only when the operator opens this mission's list. */
export function RetiredGpxTracks(props: Props) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-3">
      <button type="button" className={button} aria-expanded={open} data-testid="gpx-retired-toggle"
        onClick={() => setOpen(!open)}>Retired tracks</button>
      {open && <RetiredList {...props} />}
    </div>
  )
}

/** Keep the list current after retire, restore or file import, ignoring superseded page reads. */
function RetiredList({ missionId, tracks, beginRestore }: Props) {
  const imports = useGpxStore((state) => state.imports)
  const busy = useGpxStore((state) => state.loading || state.importing)
  const [cursor, setCursor] = useState<string>()
  const [page, setPage] = useState<RetiredGpxPage | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let active = true
    void tracks.list(missionId, cursor).then((result) => {
      if (!active) return
      setPage(result)
      setReadError(null)
    }).catch((error: unknown) => {
      if (!active) return
      setPage(null)
      setReadError(error instanceof Error ? error.message : String(error))
    })
    return () => { active = false }
  }, [missionId, tracks, cursor, imports, reload])

  /** Show the committed result only in the mission where Restore was pressed. */
  async function restore(row: RetiredGpxPage['entries'][number]): Promise<void> {
    const onRestored = beginRestore()
    setRestoring(row.id)
    setRestoreError(null)
    try {
      await tracks.restore(row)
      if (useGpxStore.getState().activeMissionId === missionId) onRestored(row.display_name)
    } catch (error) {
      setRestoreError(error instanceof Error ? error.message : String(error))
    } finally {
      setRestoring(null)
      setCursor(undefined)
      setPage(null)
      setReload((count) => count + 1)
    }
  }

  return (
    <section className="mt-2 space-y-2 text-xs text-stone-200" data-testid="gpx-retired-list" aria-label="Retired tracks">
      {restoreError && <p role="alert" className="text-rose-300">Could not restore the track. {restoreError}</p>}
      {readError ? <p role="alert" className="text-rose-300">
        Could not load retired tracks. {readError}{' '}
        <button type="button" className={button} onClick={() => { setCursor(undefined); setReload(reload + 1) }}>Retry</button>
      </p> : page === null ? <p>Loading retired tracks…</p> : page.entries.length === 0
        ? <p>{cursor === undefined ? 'No retired tracks in this mission.' : 'No more retired tracks.'}</p>
        : <>
          <p>Restore the saved track without the original file.</p>
          <ul className="space-y-2">
            {page.entries.map((row) => (
              <li key={row.id} className="flex items-start justify-between gap-2 rounded-lg border border-stone-700 p-3">
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <strong className="text-sm">{row.display_name}</strong>
                  <p className="mt-1">{row.source_path || row.file_name}</p>
                  <p className="mt-1 text-stone-300">Retired {new Date(row.retired_at).toLocaleString('en-IE')}</p>
                </div>
                <button type="button" className={button} data-testid={`gpx-restore-${row.id}`}
                  disabled={busy || restoring !== null} onClick={() => void restore(row)}>
                  {restoring === row.id ? 'Restoring…' : 'Restore'}
                </button>
              </li>
            ))}
          </ul>
        </>}
      {cursor !== undefined && <button className={button} type="button" disabled={restoring !== null}
        onClick={() => { setPage(null); setCursor(undefined) }}>First page</button>}
      {page?.nextCursor && <button className={button} type="button" disabled={restoring !== null}
        onClick={() => { setPage(null); setCursor(page.nextCursor ?? undefined) }}>Next page</button>}
    </section>
  )
}
