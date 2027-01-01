import type { DotBlock } from '../tracking/exact-dot-history'
import type { TrackingSnapshot } from '../tracking/tracking-types'
import type { ExactBreadcrumbDotState } from '../tracking/exact-breadcrumb-dot-controller'

/** A null device list hides the entire outing, including later arrivals. */
export type DayOmission = { readonly id: string; readonly devices: readonly string[] | null }
export type DayWindow = { readonly id: string; readonly started_at: string; readonly ended_at: string | null }
export type DayFilter = {
  readonly lines: WeakMap<TrackingSnapshot['breadcrumbs'], TrackingSnapshot['breadcrumbs']>
  readonly allows: (device: string, time: number) => boolean
  readonly blocks: WeakMap<DotBlock, DotBlock | null>
  readonly continuity: WeakMap<object, object>
}

/** Use half-open, non-overlapping outing bounds. Unassigned fixes remain available. */
export function createDayFilter(days: readonly DayWindow[], omissions: readonly DayOmission[]): DayFilter | null {
  if (!omissions.length) return null
  const windows = days.flatMap(day => {
    const hidden = omissions.find(row => row.id === day.id)
    if (!hidden) return []
    return [{ start: Date.parse(day.started_at), end: day.ended_at === null ? Infinity : Date.parse(day.ended_at),
      devices: hidden.devices === null ? null : new Set(hidden.devices) }]
  }).sort((a, b) => a.start - b.start)
  if (!windows.length) return null
  return {
    lines: new WeakMap(), blocks: new WeakMap(), continuity: new WeakMap(),
    allows(device, time) {
      let low = 0
      let high = windows.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if (time < windows[mid]!.start) high = mid
        else low = mid + 1
      }
      const match = windows[low - 1]
      return !match || !(time < match.end) || match.devices?.has(device) === false
    },
  }
}

/** Keep unchanged blocks by identity so an ordinary poll never reloads whole days. */
function projectBlock(block: DotBlock, filter: DayFilter): DotBlock | null {
  const cached = filter.blocks.get(block)
  if (cached !== undefined) return cached
  const { times, xy, device } = block
  if (!times) return block
  let visible = 0
  for (const time of times) if (filter.allows(device, time)) visible++
  let result: DotBlock | null = visible ? block : null
  if (visible && visible !== times.length) {
    const selected = new Float64Array(visible * 2)
    const selectedTimes = new Float64Array(visible)
    let index = 0
    for (let i = 0; i < times.length; i++) {
      if (!filter.allows(device, times[i]!)) continue
      selected[index * 2] = xy[i * 2]!
      selected[index * 2 + 1] = xy[i * 2 + 1]!
      selectedTimes[index++] = times[i]!
    }
    result = { ...block, xy: selected, times: selectedTimes }
  }
  filter.blocks.set(block, result)
  return result
}

/** Map-only view. Keep the controller's original page, cursor and counts untouched. */
export function projectDayDots(state: ExactBreadcrumbDotState, filter: DayFilter | null): ExactBreadcrumbDotState {
  if (!filter || state.status !== 'ready') return state
  const history = state.history
  const positions = state.positions.filter(p => filter.allows(p.device_id, Date.parse(p.timestamp)))
  if (!history) return { ...state, positions }
  const key = history.continuity ?? history
  const continuity = filter.continuity.get(key) ?? {}
  filter.continuity.set(key, continuity)
  const blocks = history.blocks.map(b => projectBlock(b, filter)).filter(b => b !== null)
  return { ...state, positions, history: { ...history, blocks, continuity } }
}
