import { normalizeBreadcrumbSelection, readAreaPolygons, selectBreadcrumbs } from '../../../shared/breadcrumb-selection.mjs'
import type {
  BreadcrumbRemoval, BreadcrumbRemovalPreview, Drawing, MissionEvent, Position,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { BreadcrumbRemovalStoreBoundary } from '../breadcrumb-removals/breadcrumb-removal-controller'

type RemovalRecords = {
  readonly missionEvents: readonly MissionEvent[]
  readonly positions: readonly Position[]
  readonly drawings: readonly (Drawing & { readonly retired_at?: string | null })[]
}
type Details = { removal_id: string; reason: string; position_ids: string[]; mode: BreadcrumbRemoval['mode']; areas: string[]; from: string; to: string }

const CHANGED_AREA = 'A chosen search area was changed or taken off the map after this preview. Nothing was removed. Preview the breadcrumbs again.'
const STALE = 'This preview is out of date. Nothing was removed. Preview the breadcrumbs again.'

/** Every removal for one mission, and the positions it hides now or by a past instant. */
function readRemovals(events: readonly MissionEvent[], missionId: string, until?: string) {
  const removals: (BreadcrumbRemoval & { readonly positionIds: readonly string[] })[] = []
  let revision = 0
  for (const event of events) {
    if (event.mission_id !== missionId || (until !== undefined && event.timestamp > until)) continue
    if (event.event_type !== 'breadcrumbs_removed' && event.event_type !== 'breadcrumbs_restored') continue
    revision += 1
    const details = JSON.parse(event.details_json ?? '{}') as Details
    if (event.event_type === 'breadcrumbs_restored') {
      const index = removals.findIndex(removal => removal.id === details.removal_id)
      if (index >= 0) removals[index] = { ...removals[index]!, restoredAt: event.timestamp }
    } else removals.push({
      id: details.removal_id, readable: true, removedAt: event.timestamp, restoredAt: null, reason: details.reason,
      positionCount: details.position_ids.length, mode: details.mode, areaNames: details.areas,
      from: details.from, to: details.to, positionIds: details.position_ids,
    })
  }
  return { removals, revision, ids: new Set(removals.flatMap(removal => removal.restoredAt === null ? removal.positionIds : [])) }
}

/** Positions hidden from harness maps now, or by a past instant. */
export function readBrowserRemovedPositionIds(events: readonly MissionEvent[], missionId: string, until?: string): ReadonlySet<string> {
  return readRemovals(events, missionId, until).ids
}

/** Keeps each person's positions in their given order. */
function groupByDevice(positions: readonly Position[]): ReadonlyMap<string, readonly Position[]> {
  const groups = new Map<string, Position[]>()
  for (const position of positions) groups.set(position.device_id, [...groups.get(position.device_id) ?? [], position])
  return groups
}

/** The same operator rules as the desktop store, kept in the browser for UI checks only. */
export function createBrowserBreadcrumbRemovals(store: {
  readonly read: () => RemovalRecords
  /** Refuses a locked search. Preparing a change to a finished one needs no approval. */
  readonly assertPreviewable: (missionId: string) => unknown
  /** Refuses, or records the approval a finished search needs, once the change could otherwise be saved. */
  readonly authorize: (missionId: string, method: string, reason: string | null, input: unknown) => void
  readonly append: (missionId: string, eventType: string, details: Record<string, unknown>) => void
}): BreadcrumbRemovalStoreBoundary {
  const held = new Map<string, { readonly preview: BreadcrumbRemovalPreview; readonly details: Omit<Details, 'removal_id' | 'reason'>; readonly areas: readonly Drawing[] }>()
  const findArea = (missionId: string, id: string) => store.read().drawings.find(drawing => drawing.id === id && drawing.mission_id === missionId &&
    (drawing.type === 'search_area' || drawing.type === 'search_sector') && !drawing.retired_at)
  return {
    readBreadcrumbRemovals: async missionId => {
      const { missionEvents, positions } = store.read()
      const { removals, revision, ids } = readRemovals(missionEvents, missionId)
      const hidden = groupByDevice(positions.filter(position => position.mission_id === missionId && ids.has(position.id))
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)))
      return {
        missionId, revision, hiddenCount: ids.size, unreadableCount: 0,
        removals: removals.map(({ positionIds, ...removal }) => ({ ...removal, positionCount: positionIds.length })),
        devices: [...hidden].map(([deviceId, rows]) => ({
          deviceId,
          times: Float64Array.from(rows, row => Date.parse(row.timestamp)),
          xy: Float64Array.from(rows.flatMap(row => [row.lon, row.lat])),
          // The harness never holds more fixes than the live map does.
          trail: null,
        })),
      }
    },
    previewBreadcrumbRemoval: async input => {
      const selection = normalizeBreadcrumbSelection(input)
      const { missionId } = selection
      store.assertPreviewable(missionId)
      const { missionEvents, positions } = store.read()
      const { revision, ids: removed } = readRemovals(missionEvents, missionId)
      const areas = (selection.areaIds ?? []).map(id => {
        const area = findArea(missionId, id)
        if (area === undefined) throw new Error('A chosen search area is no longer on the map. Choose the areas again.')
        return area
      })
      const rows = positions.filter(position => position.mission_id === missionId && (position.lat !== 0 || position.lon !== 0) &&
        (selection.deviceIds === null || selection.deviceIds.includes(position.device_id)) &&
        (selection.from === null || Date.parse(position.timestamp) >= selection.from) &&
        (selection.to === null || Date.parse(position.timestamp) < selection.to) &&
        (selection.mode !== 'points' || !removed.has(position.id)))
      const matches = [...selectBreadcrumbs(selection, areas.flatMap(area => readAreaPolygons(area.geometry_json, area.name)), () => rows)]
      const chosen = matches.filter(position => !removed.has(position.id)).sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      const devices = [...groupByDevice(chosen)].map(([deviceId, own]) => ({
        deviceId, count: own.length, from: own[0]!.timestamp, to: own.at(-1)!.timestamp,
        includesNewest: !positions.some(position => position.mission_id === missionId && position.device_id === deviceId &&
          position.timestamp > own.at(-1)!.timestamp),
      }))
      const preview: BreadcrumbRemovalPreview = {
        missionId, revision, token: crypto.randomUUID(), positionCount: chosen.length, alreadyRemovedCount: matches.length - chosen.length,
        devices, from: chosen[0]?.timestamp ?? null, to: chosen.at(-1)?.timestamp ?? null, searchPassCount: 0,
        xy: Float64Array.from(chosen.flatMap(position => [position.lon, position.lat])),
      }
      held.set(missionId, { preview, areas, details: {
        position_ids: chosen.map(position => position.id), mode: selection.mode, areas: areas.map(area => area.name),
        from: preview.from ?? '', to: preview.to ?? '',
      } })
      return preview
    },
    cancelBreadcrumbRemovalPreview: async target => {
      // A harness preview answers at once, so one asked to stop is already held.
      if (typeof target === 'object') return held.delete(target.missionId)
      for (const [missionId, { preview }] of held) if (preview.token === target) return held.delete(missionId)
      return false
    },
    confirmBreadcrumbRemoval: async (input) => {
      const { missionId, token, reason } = input
      if (reason.trim() === '') throw new Error('Enter a reason for removing these breadcrumbs.')
      const current = held.get(missionId)
      if (current === undefined || current.preview.token !== token ||
        readRemovals(store.read().missionEvents, missionId).revision !== current.preview.revision) throw new Error(STALE)
      for (const { id, name, geometry_json } of current.areas) {
        const area = findArea(missionId, id)
        if (area?.geometry_json !== geometry_json || area.name !== name) throw new Error(CHANGED_AREA)
      }
      store.authorize(missionId, 'confirmBreadcrumbRemoval', reason.trim(), input)
      const removalId = crypto.randomUUID()
      const { positionCount } = current.preview
      store.append(missionId, 'breadcrumbs_removed', { removal_id: removalId, reason: reason.trim(), position_count: positionCount, ...current.details })
      held.delete(missionId)
      return { removalId, positionCount }
    },
    restoreBreadcrumbRemoval: async (input) => {
      const { missionId, removalId } = input
      const removal = readRemovals(store.read().missionEvents, missionId).removals.find(candidate => candidate.id === removalId)
      if (removal === undefined) throw new Error('This removal is not in the mission record.')
      if (removal.restoredAt !== null) throw new Error('These breadcrumbs are already back on the map.')
      store.authorize(missionId, 'restoreBreadcrumbRemoval', null, input)
      store.append(missionId, 'breadcrumbs_restored', { removal_id: removalId, position_count: removal.positionCount })
      return { removalId }
    },
  }
}
