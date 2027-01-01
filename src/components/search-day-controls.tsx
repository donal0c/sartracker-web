import { useMemo, useState } from 'react'
import { useCoverageFilterStore } from '../features/tracking/coverage-filter-store'
import { useCoverageStore } from '../features/tracking/coverage-store'
import { useTrackingStore } from '../features/tracking/tracking-store'
import { useOutingStore } from '../features/outings/outing-store'
import type { DayOmission } from '../features/outings/search-day-filter'
import { dayItemKey, daySelection, itemDays } from '../features/outings/day-items'
import { useMarkerStore } from '../features/markers/marker-store'
import { useDrawingStore } from '../features/drawings/drawing-store'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import type { Drawing, Marker } from '../infrastructure/mission-store/tauri-mission-store'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'

/** Reset only the current mission's temporary selection. */
function showAll(missionId: string) {
  const state = useCoverageFilterStore.getState()
  state.setHiddenDayItems(missionId, [])
  state.setDayOmissions(missionId, [])
}

/** Include historical trackers even when the live roster no longer lists them. */
export function MissionSearchDays({ missionId }: { readonly missionId: string }) {
  const days = useOutingStore(s => s.activeMissionId === missionId ? s.trailOutings : null)
  const manifest = useCoverageStore(s => s.state.status !== 'inactive' && s.state.missionId === missionId ? s.state.manifest : null)
  const roster = useTrackingStore(s => s.snapshot.devices)
  const ready = useCoverageFilterStore(s => s.missionId === missionId)
  const filtered = useCoverageFilterStore(s => s.dayOmissions.length > 0 || s.hiddenDayItems.length > 0)
  const devices = useMemo(() => {
    const names = new Map(roster.map(d => [d.device_id, d.name]))
    for (const { key } of manifest?.chunks ?? []) if (!names.has(key.device_id)) names.set(key.device_id, key.device_id)
    return [...names].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label))
  }, [roster, manifest])
  const choices = useMemo(() => {
    if (!days) return []
    const labels = new Set(days.map(day => day.label))
    return labels.size === days.length ? days : days.map(day => ({
      id: day.id, label: `${day.label} · ${day.started_at}`,
    }))
  }, [days])
  if (!ready) return null
  if (!days?.length) return filtered ? <div className="sar-inline-alert p-2" role="alert">
    Search days unavailable. Check Mission → Outings before relying on filtered trails.
    <button className="sar-button p-1" type="button" onClick={() => showAll(missionId)}>Show all days</button>
  </div> : null
  return <SearchDayControls key={missionId} missionId={missionId} days={choices} devices={devices} />
}

/** Group only explicit links. Share one area identity across all its days. */
function groupItems(rows: readonly (Marker | Drawing)[], missionId: string, days: readonly { id: string }[]) {
  const groups = new Map(days.map(d => [d.id, [] as (Marker | Drawing)[]]))
  const linked: { item: Marker | Drawing; ids: readonly string[] }[] = []
  let unresolved = false
  for (const item of rows) {
    if (item.mission_id !== missionId) continue
    const ids = itemDays(item)
    if (!ids || ids.some(id => !groups.has(id))) {
      unresolved = true
      continue
    }
    if (!ids.length) continue
    linked.push({ item, ids })
    for (const id of ids) groups.get(id)!.push(item)
  }
  const counts = new Map<string, number>()
  for (const { item } of linked) counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
  const identify = (item: Marker | Drawing) => {
    if (counts.get(item.name) === 1) return item.name
    const where = item.type === 'clue' ? item.lat.toFixed(5) + ', ' + item.lon.toFixed(5)
      : formatOperatorLocalTimestamp(item.created_at)
    return item.name + ' · ' + where + ' · ' + item.id
  }
  return { groups, linked, unresolved, identify }
}

/** Day choices narrow the session view. Existing People and Earlier tracks settings remain in force. */
export function SearchDayControls({ missionId, days, devices }: {
  readonly missionId: string
  readonly days: readonly { readonly id: string; readonly label: string }[]
  readonly devices: readonly { readonly id: string; readonly label: string }[]
}) {
  const hidden = useCoverageFilterStore(s => s.dayOmissions)
  const set = useCoverageFilterStore(s => s.setDayOmissions)
  const excludedItems = useCoverageFilterStore(s => s.hiddenDayItems)
  const setItems = useCoverageFilterStore(s => s.setHiddenDayItems)
  const markers = useMarkerStore(s => s.markers)
  const drawings = useDrawingStore(s => s.drawings)
  const clues = useLayerVisibilityStore(s => s.groupVisibility.mapTools && s.markerTypeVisibility.clue)
  const areas = useLayerVisibilityStore(s => s.groupVisibility.mapTools && s.drawingTypeVisibility.search_area)
  const hiddenMarkers = useLayerVisibilityStore(s => s.hiddenMarkerIds)
  const hiddenDrawings = useLayerVisibilityStore(s => s.hiddenDrawingIds)
  const { groups, linked, unresolved, identify } = useMemo(() => groupItems([...markers, ...drawings], missionId, days),
    [markers, drawings, missionId, days])
  const blocked = daySelection({ missionId, dayOmissions: hidden, hiddenDayItems: excludedItems })
  const concealed = linked.filter(row => blocked(row.item, row.ids))
  const keys = new Set(excludedItems)
  const otherLayer = (item: Marker | Drawing) => item.type === 'clue'
    ? !clues || hiddenMarkers.includes(item.id)
    : !areas || hiddenDrawings.includes(item.id)
  const [expanded, expand] = useState<string | null>(null)
  const change = (id: string, devices: DayOmission['devices']) => {
    const other = hidden.filter(d => d.id !== id)
    set(missionId, devices?.length === 0 ? other : [...other, { id, devices }])
  }
  return <section className="mb-3 rounded border border-stone-600 p-2" data-testid="search-days">
    <div className="flex items-center justify-between gap-2">
      <strong>Search days</strong>
      {(hidden.length > 0 || excludedItems.length > 0) && <button className="sar-button px-2 py-1" type="button" onClick={() => showAll(missionId)}>Show all days</button>}
    </div>
    <p className="my-1 text-xs text-stone-300">Choose trails, clues and areas for this session. A shared area stays on if any of its days allows it. Live positions and safety layers keep their usual settings.</p>
    {unresolved && <p role="alert">Some day links could not be verified. Check Mission → Outings.</p>}
    {concealed.length > 0 && <div className="sar-inline-alert my-1 p-2 text-xs">
      <p>{concealed.length} hidden by day filters. Reveal turns on the named day.</p>
      <div className="max-h-28 overflow-auto">
        {concealed.map(({ item, ids }) => {
          const day = ids.find(id => !hidden.some(d => d.id === id && d.devices === null)) ?? ids[0]!
          return <button type="button" key={dayItemKey(day, item)} className="sar-button my-1 block max-w-full break-all p-1"
            onClick={() => {
              setItems(missionId, excludedItems.filter(key => key !== dayItemKey(day, item)))
              if (hidden.some(d => d.id === day && d.devices === null)) change(day, [])
            }}>Reveal {identify(item)} · {days.find(d => d.id === day)?.label}</button>
        })}
      </div>
    </div>}
    {linked.some(row => otherLayer(row.item)) && <p role="status">Some items are also hidden in Map Tools. Turn on their layers there.</p>}
    {days.map(day => {
      const omitted = hidden.find(d => d.id === day.id)
      const allHidden = omitted?.devices === null
      const excluded = omitted?.devices ?? []
      const open = expanded === day.id
      const items = groups.get(day.id) ?? []
      const missing = items.filter(item => keys.has(dayItemKey(day.id, item)))
      const count = excluded.length + missing.length
      return <div key={day.id} className="border-t border-stone-700 py-1">
        <div className="flex items-center justify-between gap-2">
          <label className="flex min-w-0 items-center gap-2 break-all py-1">
            <input type="checkbox" aria-label={day.label} checked={!allHidden}
              ref={box => { if (box) box.indeterminate = !allHidden && count > 0 }}
              onChange={() => {
                if (missing.length) {
                  const clear = new Set(missing.map(item => dayItemKey(day.id, item)))
                  setItems(missionId, excludedItems.filter(key => !clear.has(key)))
                }
                change(day.id, omitted || count ? [] : null)
              }} />
            {day.label}
          </label>
          <button type="button" className="sar-button shrink-0 px-2 py-1 text-xs" aria-expanded={open}
            aria-label={items.length ? day.label + ' items' : undefined}
            onClick={() => expand(open ? null : day.id)}>{items.length ? 'Items' : 'Trackers'} {open ? '▴' : '▾'}</button>
        </div>
        {!allHidden && count > 0 && <p className="text-xs text-amber-200">{count} excluded</p>}
        {open && <div className="ml-3 text-xs">
          {items.map(item => {
            const key = dayItemKey(day.id, item)
            const name = (item.type === 'clue' ? 'Clue' : 'Area') + ' · ' + identify(item)
            return <label key={key} className="flex items-center gap-2 break-all py-1.5">
              <input aria-label={day.label + ' · ' + name} type="checkbox" disabled={allHidden}
                checked={!allHidden && !keys.has(key)}
                onChange={event => setItems(missionId, event.target.checked
                  ? excludedItems.filter(id => id !== key) : [...excludedItems, key])} />
              {name}{otherLayer(item) ? ' · hidden in Map Tools' : ''}
            </label>
          })}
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
    <p className="text-xs text-stone-300">Unassigned items and fixes outside named days are unaffected. A trail alone does not confirm a search.</p>
  </section>
}
