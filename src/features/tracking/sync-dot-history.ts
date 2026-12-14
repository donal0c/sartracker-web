import type { Feature, MultiPoint } from 'geojson'
import type { GeoJSONSource, Map as LibreMap } from 'maplibre-gl'

import type { DotBlock, DotHistory } from './exact-dot-history'
import { recordDiagnosticEvent } from '../diagnostics/diagnostic-event-log'
import { createDeviceColor } from './tracking-color'
import { useExactBreadcrumbDotStore } from './exact-breadcrumb-dot-store'

export const HISTORY_DOTS_ID = 'tracking-breadcrumbs-dots-history'
const synced = new WeakMap<GeoJSONSource, {
  history: DotHistory | undefined
  colors: Readonly<Record<string, string>>
  requestedColors: Readonly<Record<string, string>>
  ids: Map<DotBlock, number>
  pending: boolean
}>()
// Keep the cost of serialising each MapLibre worker message independent of
// mission length. Wait for the worker before submitting the next batch.
const MAX_BATCH_POINTS = 200_000
let nextId = 0

/** Rejected history tiles must not leave the operator trusting a partial trail. */
export function reportDotHistoryFailure(): void {
  const { state, applyState, controller } = useExactBreadcrumbDotStore.getState()
  if (state.status === 'ready') {
    void recordDiagnosticEvent({ level: 'error', category: 'map', event: 'exact_dot_history_draw_failed', fields: {} })
    if (controller) {
      controller.reportDrawFailure()
      return
    }
    applyState({ status: 'unavailable', missionId: state.missionId,
      message: 'The map could not draw the recorded dots. Switch to Solid line and retry Breadcrumb dots.' })
  }
}

/**
 * One MultiPoint per block, one circle per stored position. Keep the source
 * separate so replacing the 10k inspection page does not re-send history.
 */
export function syncDotHistory(
  map: LibreMap,
  history: DotHistory | undefined,
  colors: Readonly<Record<string, string>>,
): boolean {
  let source = map.getSource<GeoJSONSource>(HISTORY_DOTS_ID)
  if (!source && !history?.blocks.length) {
    if (useExactBreadcrumbDotStore.getState().historyPending) {
      useExactBreadcrumbDotStore.setState({ historyPending: false })
    }
    return false
  }
  if (!source) {
    map.addSource(HISTORY_DOTS_ID, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
    source = map.getSource<GeoJSONSource>(HISTORY_DOTS_ID)
    if (!source) throw new Error('The map could not display earlier dots.')
    source.on('error', () => {
      if (!source || map.getSource(HISTORY_DOTS_ID) !== source) return
      synced.delete(source)
      reportDotHistoryFailure()
    })
    source.on('data', (event) => {
      if (event.sourceDataType !== 'content' || !source || !source.loaded() ||
        map.getSource(HISTORY_DOTS_ID) !== source) return
      const current = synced.get(source)
      if (current?.pending) {
        syncDotHistory(map, current.history, current.requestedColors)
      } else if (current && useExactBreadcrumbDotStore.getState().historyPending) {
        useExactBreadcrumbDotStore.setState({ historyPending: false })
      }
    })
  }
  const old = synced.get(source)
  if (old && old.history === history && old.colors === colors && !old.pending) return true
  if (old?.pending && history && old.history?.continuity === history.continuity && !source.loaded()) {
    // A poll arrived mid-load. Finish from the newest snapshot, retaining
    // blocks already sent. Never queue a second full mission behind it.
    synced.set(source, { ...old, history, requestedColors: colors })
    return true
  }
  const ids = new Map<DotBlock, number>()
  const add: Feature<MultiPoint>[] = []
  let added = 0
  let pending = false
  for (const block of history?.blocks ?? []) {
    const { device, xy } = block
    const existing = old?.ids.get(block)
    if (existing !== undefined && old?.colors[device] === colors[device]) {
      ids.set(block, existing)
      continue
    }
    if (added + xy.length / 2 > MAX_BATCH_POINTS) {
      pending = true
      continue
    }
    added += xy.length / 2
    const coordinates = []
    for (let i = 0; i < xy.length; i += 2) coordinates.push([xy[i]!, xy[i + 1]!])
    const id = ++nextId
    ids.set(block, id)
    add.push({
      type: 'Feature', id, geometry: { type: 'MultiPoint', coordinates },
      properties: { deviceId: device, featureKind: 'breadcrumb', color: colors[device] ?? createDeviceColor(device) },
    })
  }
  const remove: number[] = []
  for (const [block, id] of old?.ids ?? []) {
    // Paging moves the boundary but never invalidates a fix. Keep the
    // previous dots until the last replacement batch is sent, and never
    // carry them across a context change or failure.
    if (pending && history?.continuity && history.continuity === old?.history?.continuity &&
        !ids.has(block) && old?.colors[block.device] === colors[block.device]) {
      ids.set(block, id)
      continue
    }
    if (ids.get(block) !== id) remove.push(id)
  }
  const replace = !old || !ids.size || remove.length === old.ids.size
  if (replace) {
    source.setData({ type: 'FeatureCollection', features: add })
  } else if (remove.length || add.length) {
    source.updateData({ remove, add })
  }
  synced.set(source, { history, colors, requestedColors: colors, ids, pending })
  if (pending && !useExactBreadcrumbDotStore.getState().historyPending) {
    useExactBreadcrumbDotStore.setState({ historyPending: true })
  }
  // A poll can replace the queued remainder with exactly the blocks the
  // worker just acknowledged. No new write means no further content event.
  const finishedWithoutWrite = !pending && !replace && !remove.length && !add.length && old?.pending
  if ((!history?.blocks.length || finishedWithoutWrite) && useExactBreadcrumbDotStore.getState().historyPending) {
    useExactBreadcrumbDotStore.setState({ historyPending: false })
  }
  return true
}
