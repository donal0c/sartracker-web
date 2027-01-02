/// <reference lib="webworker" />
import { projectReplayRemainder, projectReplayTracks, type ReplayLatestFixes, type ReplayProjectedCollection, type ReplayProjectionLimitation } from './replay-map-projection'
import type { MissionReplayReadResult, MissionReplayTrackRecord } from '../../infrastructure/mission-store/tauri-mission-store'

const latest: ReplayLatestFixes = new Map()
const objects: MissionReplayReadResult['objects'][number][] = []
const parts: Blob[] = []
const inspection: Record<string, Uint8Array<ArrayBuffer>> = {}
const encoder = new TextEncoder()
const limitations: ReplayProjectionLimitation[] = []
const bounds: [number, number, number, number] = [180, 90, -180, -90]
const removed = { then: 0, later: 0 }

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
  for (const feature of data.features) {
    // A breadcrumb hidden at the start must not decide where the map opens.
    if ('coordinates' in feature.geometry && feature.properties?.category !== 'breadcrumbs_removed') extend(feature.geometry.coordinates)
  }
  parts.push(new Blob([parts.length ? ',' : '', JSON.stringify(data.features).slice(1, -1)]))
}

/**
 * Avoid a full feature and label index for every dot at every tile zoom. A MultiPoint
 * draws all its coordinates in order. Never regroup across intervening categories,
 * since that would change the topmost dot. Keep short runs inline to avoid a swarm
 * of tiny Blobs on interleaved GPX and live tracks.
 */
function packDots(data: ReplayProjectedCollection): ReplayProjectedCollection {
  const features: GeoJSON.Feature[] = []
  for (let start = 0; start < data.features.length;) {
    const category = data.features[start]!.properties!.category
    let end = start + 1
    while (end < data.features.length && data.features[end]!.properties!.category === category) end++
    const run = data.features.slice(start, end)
    if (run.length < 16) features.push(...run)
    else {
      // The key must never resolve to a different snapshot during source replacement.
      const batch = crypto.randomUUID()
      const coordinates = run.map(({ geometry }) => {
        if (geometry.type !== 'Point') throw new Error('Unexpected Replay track geometry.')
        return geometry.coordinates
      })
      inspection[batch] = encoder.encode(JSON.stringify(run.map(({ properties }, index) =>
        [coordinates[index], properties!.label, properties!.time])))
      features.push({ type: 'Feature', geometry: { type: 'MultiPoint', coordinates }, properties: { category, batch } })
    }
    start = end
  }
  return { ...data, features }
}

/** Builds large GeoJSON away from the live renderer and hands MapLibre a Blob URL. */
self.onmessage = (event: MessageEvent<{ tracks?: MissionReplayTrackRecord[]; objects?: MissionReplayReadResult['objects']; finish?: boolean }>) => {
  try {
    for (const track of event.data.tracks ?? []) {
      if (track.map_removal === 'removed') removed.then++
      else if (track.map_removal === 'later') removed.later++
    }
    if (event.data.tracks) append(packDots(projectReplayTracks(event.data.tracks, latest)))
    if (event.data.objects) objects.push(...event.data.objects)
    if (!event.data.finish) { self.postMessage({ ready: true }); return }
    append(projectReplayRemainder(latest, objects))
    const blob = new Blob(['{"type":"FeatureCollection","features":[', ...parts, ']}'], { type: 'application/geo+json' })
    const transfer = Object.values(inspection).map((batch) => batch.buffer)
    const result = { blob, bounds: bounds[0] <= bounds[2] ? bounds : null, limitations,
      ...(removed.then + removed.later > 0 ? { removed } : {}) }
    if (transfer.length) self.postMessage({ ...result, inspection }, { transfer })
    else self.postMessage(result)
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Map projection failed.' })
  }
}
