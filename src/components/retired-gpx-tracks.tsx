import { useState } from 'react'
import type { GpxRuntimeController } from '../features/gpx/start-gpx-runtime'

export type RetiredProps = {
  readonly missionId: string
  readonly tracks: NonNullable<GpxRuntimeController['retiredTracks']>
  readonly beginRestore: () => (name: string) => void
}

const button = 'rounded-lg border border-stone-500 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-100 hover:border-amber-300 disabled:opacity-50'

/** Loads saved track metadata only when the operator opens this mission's list. */
export function RetiredGpxTracks(props: RetiredProps) {
  const [open, setOpen] = useState(false)
  const [List, setList] = useState<typeof import('./retired-gpx-list').RetiredList>()
  const [failed, setFailed] = useState(false)

  /** The button stays usable even if the optional list cannot be loaded. */
  function load() {
    setFailed(false)
    void import('./retired-gpx-list').then(module => setList(() => module.RetiredList), () => setFailed(true))
  }

  return (
    <div className="mt-3">
      <button type="button" className={button} aria-expanded={open} data-testid="gpx-retired-toggle"
        onClick={() => { if (!open && !List) load(); setOpen(!open) }}>Retired tracks</button>
      {open && <div className="min-h-24">{List ? <List {...props} /> : failed
        ? <p role="alert">Could not open retired tracks. <button type="button" className={button} onClick={load}>Retry</button></p>
        : <p role="status">Opening retired tracks…</p>}</div>}
    </div>
  )
}
