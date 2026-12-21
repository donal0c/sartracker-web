/// <reference lib="webworker" />
import { projectReplayRemainder, projectReplayTracks, type ReplayProjectedCollection, type ReplayProjectionLimitation } from './replay-map-projection'
import type { MissionReplayReadResult, MissionReplayTrackRecord } from '../../infrastructure/mission-store/tauri-mission-store'

const latest = new Map<string, MissionReplayTrackRecord>()
const objects: MissionReplayReadResult['objects'][number][] = []
const parts: Blob[] = []
const limitations: ReplayProjectionLimitation[] = []
const bounds: [number, number, number, number] = [180, 90, -180, -90]

/** Extends map bounds over already validated GeoJSON coordinates. */
function extend(value: unknown): void {
  if (!Array.isArray(value)) return
  if (typeof value[0] === 'number' && typeof value[1] === 'number') {
    bounds[0] = Math.min(bounds[0], value[0]); bounds[1] = Math.min(bounds[1], value[1])
    bounds[2] = Math.max(bounds[2], value[0]); bounds[3] = Math.max(bounds[3], value[1])
  } else for (const child of value) extend(child)
}

/** Keep encoded bytes instead of retaining the track records, features and full JSON string. */
function append(data: ReplayProjectedCollection): void {
  for (const limitation of data.limitations) limitations.push(limitation)
  if (!data.features.length) return
  for (const feature of data.features) if ('coordinates' in feature.geometry) extend(feature.geometry.coordinates)
  parts.push(new Blob([parts.length ? ',' : '', JSON.stringify(data.features).slice(1, -1)]))
}

/** Builds large GeoJSON away from the live renderer and hands MapLibre a Blob URL. */
self.onmessage = (event: MessageEvent<{ tracks?: MissionReplayTrackRecord[]; objects?: MissionReplayReadResult['objects']; finish?: boolean }>) => {
  try {
    if (event.data.tracks) append(projectReplayTracks(event.data.tracks, latest))
    if (event.data.objects) objects.push(...event.data.objects)
    if (!event.data.finish) { self.postMessage({ ready: true }); return }
    append(projectReplayRemainder(latest, objects))
    const blob = new Blob(['{"type":"FeatureCollection","features":[', ...parts, ']}'], { type: 'application/geo+json' })
    self.postMessage({ blob, bounds: parts.length ? bounds : null, limitations })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Map projection failed.' })
  }
}
