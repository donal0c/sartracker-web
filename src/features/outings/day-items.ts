import { useMemo } from 'react'
import { areaDays } from '../../../shared/day-items.mjs'
import type { Drawing, Marker } from '../../infrastructure/mission-store/tauri-mission-store'
import { useCoverageFilterStore, type CoverageFilterState } from '../tracking/coverage-filter-store'

type Item = Drawing | Marker
type Filter = Pick<CoverageFilterState, 'missionId' | 'dayOmissions' | 'hiddenDayItems'>

/** Qualify by kind because drawing and marker identities are independent. */
export function dayItemKey(day: string, item: Pick<Item, 'type' | 'id'>) {
  return JSON.stringify([day, item.type, item.id])
}

/** Invalid historical associations must never hide an item. Callers display the unresolved warning. */
export function itemDays(item: Item): readonly string[] | null {
  if (item.type === 'clue' && item.received_day_id) return [item.received_day_id]
  if (item.type !== 'search_area') return []
  try { return areaDays(item.search_day_ids_json) } catch { return null }
}

/** Remove only obsolete exclusions after a confirmed write, never during a partial refresh. */
export function pruneDayExclusions(mission: string | null, type: 'clue' | 'search_area', id: string, saved?: Item) {
  const { missionId, hiddenDayItems, setHiddenDayItems } = useCoverageFilterStore.getState()
  if (!mission || mission !== missionId || !hiddenDayItems.length) return
  const days = saved ? itemDays(saved) ?? [] : []
  const remaining = hiddenDayItems.filter(key => {
    const [day, kind, object] = JSON.parse(key)
    return kind !== type || object !== id || days.includes(day)
  })
  if (remaining.length !== hiddenDayItems.length) setHiddenDayItems(mission, remaining)
}

/** A reused area remains one feature whenever at least one of its days permits it. */
export function daySelection(filter: Filter) {
  const off = new Set(filter.dayOmissions.filter(day => day.devices === null).map(day => day.id))
  const items = new Set(filter.hiddenDayItems)
  return (item: Item, ids = itemDays(item)) => item.mission_id === filter.missionId && !!ids?.length &&
    ids.every(day => off.has(day) || items.has(dayItemKey(day, item)))
}

/** Scope click candidates and both map renderers without changing catalog or saved evidence. */
export function visibleDayItems<T extends Item>(rows: readonly T[], filter: Filter = useCoverageFilterStore.getState()) {
  if (!filter.dayOmissions.length && !filter.hiddenDayItems.length) return rows
  const hidden = daySelection(filter)
  return rows.filter(item => !hidden(item))
}

/** No per-fix work. Selection and evidence references drive all map recomputation. */
export function useVisibleDayItems<T extends Item>(rows: readonly T[]) {
  const missionId = useCoverageFilterStore(s => s.missionId)
  const dayOmissions = useCoverageFilterStore(s => s.dayOmissions)
  const hiddenDayItems = useCoverageFilterStore(s => s.hiddenDayItems)
  return useMemo(() => visibleDayItems(rows, { missionId, dayOmissions, hiddenDayItems }),
    [rows, missionId, dayOmissions, hiddenDayItems])
}
