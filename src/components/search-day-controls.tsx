import { useMemo, useState } from 'react'
import { useCoverageFilterStore } from '../features/tracking/coverage-filter-store'
import { useCoverageStore } from '../features/tracking/coverage-store'
import { useTrackingStore } from '../features/tracking/tracking-store'
import { useOutingStore } from '../features/outings/outing-store'
import type { DayOmission } from '../features/outings/search-day-filter'

/** Include historical trackers even when the live roster no longer lists them. */
export function MissionSearchDays({ missionId }: { readonly missionId: string }) {
  const days = useOutingStore(s => s.activeMissionId === missionId ? s.trailOutings : null)
  const manifest = useCoverageStore(s => s.state.status !== 'inactive' && s.state.missionId === missionId ? s.state.manifest : null)
  const roster = useTrackingStore(s => s.snapshot.devices)
  const ready = useCoverageFilterStore(s => s.missionId === missionId)
  const filtered = useCoverageFilterStore(s => s.dayOmissions.length > 0)
  const reset = useCoverageFilterStore(s => s.setDayOmissions)
  const devices = useMemo(() => {
    const names = new Map(roster.map(d => [d.device_id, d.name]))
    for (const { key } of manifest?.chunks ?? []) if (!names.has(key.device_id)) names.set(key.device_id, key.device_id)
    return [...names].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label))
  }, [roster, manifest])
  if (!ready) return null
  if (!days?.length) return filtered ? <div className="sar-inline-alert p-2" role="alert">
    Search days unavailable. Check Mission → Outings before relying on filtered trails.
    <button className="sar-button p-1" type="button" onClick={() => reset(missionId, [])}>Show all days</button>
  </div> : null
  const labels = new Set(days.map(day => day.label))
  const choices = labels.size === days.length ? days : days.map(day => ({
    id: day.id, label: `${day.label} · ${day.started_at}`,
  }))
  return <SearchDayControls key={missionId} missionId={missionId} days={choices} devices={devices} />
}

/** Day choices narrow trails only. Existing People and Earlier tracks settings remain in force. */
export function SearchDayControls({ missionId, days, devices }: {
  readonly missionId: string
  readonly days: readonly { readonly id: string; readonly label: string }[]
  readonly devices: readonly { readonly id: string; readonly label: string }[]
}) {
  const hidden = useCoverageFilterStore(s => s.dayOmissions)
  const set = useCoverageFilterStore(s => s.setDayOmissions)
  const [expanded, expand] = useState<string | null>(null)
  const change = (id: string, devices: DayOmission['devices']) => {
    const other = hidden.filter(d => d.id !== id)
    set(missionId, devices?.length === 0 ? other : [...other, { id, devices }])
  }
  return <section className="mb-3 rounded border border-stone-600 p-2" data-testid="search-days">
    <div className="flex items-center justify-between gap-2">
      <strong>Search days</strong>
      {hidden.length > 0 && <button className="sar-button px-2 py-1" type="button" onClick={() => set(missionId, [])}>Show all days</button>}
    </div>
    <p className="my-1 text-xs text-stone-300">Filter trail lines and dots for this session. Live positions stay on their usual settings. People and Earlier tracks still apply.</p>
    {days.map(day => {
      const omitted = hidden.find(d => d.id === day.id)
      const allHidden = omitted?.devices === null
      const excluded = omitted?.devices ?? []
      const open = expanded === day.id
      return <div key={day.id} className="border-t border-stone-700 py-1">
        <div className="flex items-center justify-between gap-2">
          <label className="flex min-w-0 items-center gap-2 break-all py-1">
            <input type="checkbox" aria-label={day.label} checked={!allHidden}
              ref={box => { if (box) box.indeterminate = excluded.length > 0 }}
              onChange={() => change(day.id, omitted ? [] : null)} />
            {day.label}
          </label>
          <button type="button" className="sar-button shrink-0 px-2 py-1 text-xs" aria-expanded={open}
            onClick={() => expand(open ? null : day.id)}>Trackers {open ? '▴' : '▾'}</button>
        </div>
        {excluded.length > 0 && <p className="text-xs text-amber-200">{excluded.length} excluded</p>}
        {open && <div className="ml-3 text-xs">
          <p className="text-stone-300">{allHidden ? 'Turn this day on to choose trackers.' : 'Mission trackers. A tick allows a trail if one exists.'}</p>
          {devices.map(d => {
            const name = d.id === d.label ? d.id : `${d.label} (${d.id})`
            return <label key={d.id} className="flex items-center gap-2 break-all py-1.5">
              <input aria-label={`${day.label} · ${name}`} type="checkbox" disabled={allHidden}
                checked={!allHidden && !excluded.includes(d.id)}
                onChange={e => change(day.id, e.target.checked ? excluded.filter(id => id !== d.id) : [...excluded, d.id])} />
              {name}
            </label>
          })}
        </div>}
      </div>
    })}
    <p className="text-xs text-stone-300">Fixes outside named days are unaffected. A trail alone does not confirm a search.</p>
  </section>
}
