import { useLayoutEffect } from 'react'
import { areaDays } from '../../shared/day-items.mjs'
import { useMissionStore } from '../features/mission/mission-store'
import { useOutingStore } from '../features/outings/outing-store'
import { useCoverageFilterStore } from '../features/tracking/coverage-filter-store'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { dayItemKey } from '../features/outings/day-items'

/** Explicit coordinator choice only. A late report never changes the time of entry. */
export default function DayFields({ type, id, value, entered, change, disabled, onReady }: {
  onReady?: (ready: boolean) => void
  type: 'clue' | 'search_area'; id: string | null; value?: string | null | undefined
  entered?: string | undefined; change: (value: string | null) => void; disabled?: boolean
}) {
  const mission = useMissionStore(s => s.currentMission?.id ?? s.governanceMission?.id)
  const days = useOutingStore(s => s.activeMissionId === mission ? s.trailOutings : null)
  const off = useCoverageFilterStore(s => s.dayOmissions)
  const excluded = useCoverageFilterStore(s => s.hiddenDayItems)
  const layerHidden = useLayerVisibilityStore(s => !s.groupVisibility.mapTools || (type === 'clue'
    ? !s.markerTypeVisibility.clue || !!id && s.hiddenMarkerIds.includes(id)
    : !!id && (!s.drawingTypeVisibility.search_area || s.hiddenDrawingIds.includes(id))))
  const clue = type === 'clue'
  useLayoutEffect(() => {
    onReady?.(true)
    return () => onReady?.(false)
  }, [onReady])
  if (!days?.length && value == null) return null
  let selected: readonly string[] = []
  let malformed = false
  try { selected = clue ? value != null ? [value] : [] : areaDays(value) } catch { malformed = true }
  const unresolved = malformed || selected.some(day => !days?.some(d => d.id === day))
  const hidden = selected.length > 0 && selected.every(day => off.some(d => d.id === day && d.devices === null)
    || !!id && excluded.includes(dayItemKey(day, { id, type })))
  const labels = new Set(days?.map(d => d.label))
  const choices = days?.map(day => ({ id: day.id, name: labels.size === days.length
    ? day.label : day.label + ' · ' + formatOperatorLocalTimestamp(day.started_at) }))
  return <fieldset disabled={disabled || unresolved} className="col-span-full space-y-1 text-sm">
    {unresolved ? <p role="alert">Cannot verify the saved day. Check Mission → Outings. If the stored link is invalid, changes cannot be saved. Contact support if this persists.</p>
      : clue ? <label>Day received
        <select className="sar-input mt-1 w-full" value={value ?? ''} aria-label="Day received"
          onChange={event => change(event.target.value || null)}>
          <option value="">Unassigned</option>
          {choices?.map(day => <option key={day.id} value={day.id}>{day.name}</option>)}
        </select>
      </label> : <>
        <legend>Search days · tick every day this area belongs to</legend>
        {selected.length >= 128 && <p role="status">128 days selected. Clear a day before adding another.</p>}
        <div className="max-h-32 overflow-auto">
          {choices?.map(day => <label className="flex items-center gap-2 break-all py-1" key={day.id}>
            <input type="checkbox" checked={selected.includes(day.id)}
              disabled={selected.length >= 128 && !selected.includes(day.id)} onChange={event => {
              const next = event.target.checked ? [...selected, day.id] : selected.filter(d => d !== day.id)
              change(next.length ? JSON.stringify(next) : null)
            }} />{day.name}
          </label>)}
        </div>
      </>}
    {(clue || !unresolved) && <p className="text-xs">{clue ? entered ? 'Entered ' + formatOperatorLocalTimestamp(entered) + '. Changing the day keeps this time.'
      : 'The entry time is recorded when you save.' : 'Leave all blank for unassigned. One area can appear on several days.'}</p>}
    {hidden && <p className="sar-inline-alert p-2" role="status">This item will be hidden by day filters. Reveal it in Layers → Search days.</p>}
    {layerHidden && <p className="sar-inline-alert p-2" role="status">Also check its hidden layer in Layers → Map Tools.</p>}
  </fieldset>
}
