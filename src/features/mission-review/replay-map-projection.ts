import type { Feature, FeatureCollection, Geometry } from 'geojson'
import type { MissionReplayReadResult, MissionReplayTrackRecord } from '../../infrastructure/mission-store/tauri-mission-store'
import type { Drawing, Marker } from '../../infrastructure/mission-store/tauri-mission-store'
import { createDrawingFeatureCollection } from '../drawings/drawing-geojson'
import { createMarkerFeatureCollection } from '../markers/marker-geojson'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'

type Track = Pick<MissionReplayTrackRecord, 'evidence_id' | 'source_type' | 'track_id' | 'lat' | 'lon' | 'effective_at' | 'map_removal'>
type ReplayObject = Pick<MissionReplayReadResult['objects'][number], 'object_type' | 'object_id' | 'operation' | 'state'>

export type ReplayProjectionLimitation = {
  readonly code: 'object_not_projected' | 'track_not_projected' | 'conflicting_positions'
  readonly evidenceId: string
  readonly message: string
}
export type ReplayProjectedCollection = FeatureCollection & { readonly limitations: readonly ReplayProjectionLimitation[] }

/** One device's newest fix time and every different position reported for it. */
type LatestFixes = { time: number; first: Track; others: Map<string, Track> | null }
export type ReplayLatestFixes = Map<string, LatestFixes>

/** Projects exact dated dots and retained object geometry; it never interpolates missing routes. */
export function projectReplayMap(tracks: readonly Track[], objects: readonly ReplayObject[]): ReplayProjectedCollection {
  const latest: ReplayLatestFixes = new Map()
  const dots = projectReplayTracks(tracks, latest)
  const remainder = projectReplayRemainder(latest, objects)
  return { type: 'FeatureCollection', features: dots.features.concat(remainder.features),
    limitations: dots.limitations.concat(remainder.limitations) }
}

// The worker supplies one latest-fix map per projection across all its pages.
const warnedAboutZero = new WeakSet<ReplayLatestFixes>()

/** Projects one batch, carrying only the newest valid positions per device across batches. */
export function projectReplayTracks(tracks: readonly Track[], latest: ReplayLatestFixes): ReplayProjectedCollection {
  const features: Feature[] = []
  const limitations: ReplayProjectionLimitation[] = []
  for (const track of tracks) {
    if (track.source_type === 'traccar_fix' && track.lat === 0 && track.lon === 0) {
      if (!warnedAboutZero.has(latest)) {
        warnedAboutZero.add(latest)
        limitations.push({ code: 'track_not_projected', evidenceId: track.evidence_id,
          message: 'Suspect tracking reports at 0,0 excluded. Check the last known fix time.' })
      }
      continue
    }
    try { assertCoordinate([track.lon, track.lat]) } catch {
      limitations.push({ code: 'track_not_projected', evidenceId: track.evidence_id,
        message: `Track record ${track.evidence_id} has an invalid map coordinate and is not drawn.` })
      continue
    }
    features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [track.lon, track.lat] },
      properties: { category: trackCategory(track), label: track.track_id, time: track.effective_at } })
    if (track.source_type === 'traccar_fix') keepNewestPositions(latest, track)
  }
  return { type: 'FeatureCollection', features, limitations }
}

/** Breadcrumbs taken off the map stay in the evidence, in their own switchable layers. */
function trackCategory(track: Track): string {
  if (track.source_type === 'gpx_point') return 'gpx'
  return track.map_removal === 'removed' ? 'breadcrumbs_removed'
    : track.map_removal === 'later' ? 'breadcrumbs_removed_later' : 'breadcrumbs'
}

/**
 * Keeps every different position tied for a device's newest fix time. Neither
 * receipt order nor distance says which is right, so neither may choose [audit V6].
 */
function keepNewestPositions(latest: ReplayLatestFixes, track: Track): void {
  const time = Date.parse(track.effective_at)
  const newest = latest.get(track.track_id)
  if (newest === undefined) latest.set(track.track_id, { time, first: track, others: null })
  else if (time > newest.time) {
    newest.time = time
    newest.first = track
    newest.others = null
  } else if (time === newest.time && (track.lat !== newest.first.lat || track.lon !== newest.first.lon)) {
    newest.others ??= new Map()
    const position = `${track.lat},${track.lon}`
    if (!newest.others.has(position)) newest.others.set(position, track)
  }
}

/** Marks one agreed position as last known, or every conflicting one without choosing between them. */
function projectNewestPositions(newest: LatestFixes, features: Feature[], limitations: ReplayProjectionLimitation[]): void {
  const tracks = newest.others === null ? [newest.first] : [newest.first, ...newest.others.values()]
  const { track_id, effective_at } = newest.first
  tracks.forEach((track, index) => features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [track.lon, track.lat] },
    properties: { category: 'current', time: track.effective_at, label: tracks.length === 1
      ? `${track_id} · last known at selected time`
      : `${track_id} · conflicting position ${index + 1} of ${tracks.length}` } }))
  if (tracks.length > 1) limitations.push({ code: 'conflicting_positions', evidenceId: track_id,
    message: `${track_id} reported ${tracks.length.toLocaleString('en-IE')} different positions for the same time, ${formatOperatorLocalTimestamp(effective_at, { timeZone: 'Europe/Dublin' })}. ${tracks.length === 2 ? 'Both are marked. Neither' : 'All are marked. None'} is confirmed as the last known position. Check with the team.` })
}

/** Emits current markers once and keeps drawing deduplication global to the entire snapshot. */
export function projectReplayRemainder(latest: ReplayLatestFixes, objects: readonly ReplayObject[]): ReplayProjectedCollection {
  const features: Feature[] = []
  const limitations: ReplayProjectionLimitation[] = []
  const drawingGeometry = new Map<string, unknown>()
  for (const newest of latest.values()) projectNewestPositions(newest, features, limitations)
  // Admit drawings before mirrored search-area records, but only deduplicate shapes actually drawn.
  const ordered = [...objects.filter((object) => object.object_type === 'drawing'),
    ...objects.filter((object) => object.object_type !== 'drawing')]
  for (const object of ordered) {
    try {
      features.push(...projectRetainedObject(object, drawingGeometry))
    } catch (error) {
      limitations.push({ code: 'object_not_projected', evidenceId: object.object_id,
        message: `Retained ${object.object_type} ${object.object_id} is not drawn. ${error instanceof SyntaxError
          ? 'Its recorded geometry or style data could not be read.'
          : error instanceof Error ? error.message : 'Its recorded map data is unsupported.'}` })
    }
  }
  return { type: 'FeatureCollection', features, limitations }
}

/** Projects one retained object atomically, recording only successfully drawn mirrors. */
function projectRetainedObject(object: ReplayObject, drawingGeometry: Map<string, unknown>): Feature[] {
  if (object.operation === 'retired' || object.state.retired_at != null) return []
  const state = object.state
  if (object.object_type === 'search_area' && typeof state.legacy_drawing_id === 'string'
    && typeof state.geometry_json === 'string' && drawingGeometry.get(state.legacy_drawing_id) === state.geometry_json) return []
  const label = typeof state.name === 'string' ? state.name : object.object_id
  if (object.object_type === 'marker') {
    assertCoordinate([state.lon, state.lat])
    if (!['ipp_lkp', 'clue', 'hazard', 'casualty'].includes(String(state.type))) throw new Error('Replay marker type is invalid.')
    return createMarkerFeatureCollection([state as unknown as Marker]).features.map((feature) => ({ ...feature,
      properties: { ...feature.properties, category: 'objects', label } }))
  }
  if (typeof state.geometry_json === 'string') {
    const geometry: unknown = JSON.parse(state.geometry_json)
    assertGeometry(geometry)
    if (object.object_type === 'drawing' && typeof state.type === 'string') {
      if (!['line', 'search_area', 'range_ring', 'bearing_line', 'search_sector', 'text_label'].includes(state.type)) {
        throw new Error('The retained drawing type is unsupported.')
      }
      const projected = createDrawingFeatureCollection([state as unknown as Drawing], null).features
      for (const feature of projected) assertGeometry(feature.geometry)
      const result = projected.map((feature) => ({ ...feature,
        properties: { ...feature.properties, category: 'objects', objectName: label } }))
      drawingGeometry.set(object.object_id, state.geometry_json)
      return result
    }
    const result: Feature = { type: 'Feature', geometry, properties: { category: 'objects', label } }
    if (object.object_type === 'drawing') drawingGeometry.set(object.object_id, state.geometry_json)
    return [result]
  } else if (object.object_type === 'drawing' || object.object_type === 'search_area') {
    throw new Error(`Map geometry is unavailable for ${object.object_type} ${object.object_id}.`)
  }
  return []
}

/** Rejects non-finite or out-of-range WGS84 map coordinates. */
function assertCoordinate(value: unknown): asserts value is number[] {
  if (!Array.isArray(value) || value.length < 2 || !Number.isFinite(value[0]) || !Number.isFinite(value[1])
    || Math.abs(value[0]) > 180 || Math.abs(value[1]) > 90) throw new Error('Replay contains an invalid map coordinate.')
}

/** Checks coordinate nesting before retained GeoJSON reaches the renderer. */
function assertGeometry(value: unknown): asserts value is Geometry {
  if (typeof value !== 'object' || value === null || !('type' in value) || !('coordinates' in value)) throw new Error('Replay geometry is invalid.')
  const depths: Record<string, number> = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 }
  const depth = typeof value.type === 'string' ? depths[value.type] : undefined
  if (depth === undefined) throw new Error('Replay geometry type is unsupported.')
  validateCoordinates(value.coordinates, depth)
}

/** Validates each coordinate in a supported GeoJSON geometry. */
function validateCoordinates(value: unknown, depth: number): void {
  if (depth === 0) { assertCoordinate(value); return }
  if (!Array.isArray(value) || value.length === 0) throw new Error('Replay geometry has no coordinates.')
  for (const child of value) validateCoordinates(child, depth - 1)
}
