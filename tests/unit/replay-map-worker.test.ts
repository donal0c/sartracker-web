import { afterEach, expect, it, vi } from 'vitest'
import { projectReplayMap } from '../../src/features/mission-review/replay-map-projection'
import { unpackReplayDots } from '../../src/features/mission-review/inspect-replay-dots'

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

/** Loads the real worker entrypoint with its browser message boundary under test control. */
async function worker() {
  const scope = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: vi.fn() }
  vi.stubGlobal('self', scope)
  await import('../../src/features/mission-review/replay-map-worker')
  return { send: (data: unknown) => scope.onmessage!(new MessageEvent('message', { data })), replies: scope.postMessage }
}

it('returns the true bounds and per-object limitations without losing valid track data', async () => {
  const subject = await worker()
  subject.send({ tracks: [{ evidence_id: 'a', source_type: 'traccar_fix', track_id: 'x', lat: 52, lon: -9, effective_at: '2026-09-09T10:00:00Z' }] })
  subject.send({ objects: [{ object_type: 'drawing', object_id: 'bad', operation: 'created', state: { type: 'alien', geometry_json: '{' } }] })
  expect(subject.replies).toHaveBeenLastCalledWith({ ready: true })
  subject.send({ finish: true })
  expect(subject.replies).toHaveBeenLastCalledWith({ blob: expect.any(Blob), bounds: [-9, 52, -9, 52],
    limitations: [expect.objectContaining({ evidenceId: 'bad' })] })
})

it('projects before acknowledging and preserves full GeoJSON across batches [DON-428]', async () => {
  const subject = await worker()
  const fix = { evidence_id: 'a', source_type: 'traccar_fix' as const, track_id: 'Á 🧭', lat: 52, lon: -9, effective_at: '2026-09-09T10:00:00Z' }
  const invalid = { ...fix, evidence_id: 'bad', lat: NaN }
  const newest = { ...fix, evidence_id: 'b', lat: 53, effective_at: '2026-09-09T11:00:00Z' }
  const gpx = { ...fix, evidence_id: 'c', source_type: 'gpx_point' as const, lon: -8 }
  const objects = [{ object_id: 'area', object_type: 'drawing', operation: 'created',
    state: { geometry_json: JSON.stringify({ type: 'LineString', coordinates: [[-10, 52], [-9, 54]] }) } }] as const
  const expected = projectReplayMap([fix, invalid, newest, gpx, fix], objects)
  const read = vi.fn(() => fix.lat)
  subject.send({ tracks: [{ ...fix, get lat() { return read() } }] })
  expect(read).toHaveBeenCalled()
  subject.send({ tracks: [invalid] })
  subject.send({ tracks: [newest, gpx, fix] })
  subject.send({ objects })
  subject.send({ finish: true })
  const result = subject.replies.mock.lastCall![0]
  expect(result.bounds).toEqual([-10, 52, -8, 54])
  expect(result.limitations).toEqual(expected.limitations)
  expect(await result.blob.text()).toEqual(JSON.stringify({ type: expected.type, features: expected.features }))
})

it('indexes runs of exact dots together and retains every original hit in drawing order [DON-431]', async () => {
  const subject = await worker()
  const tracks = Array.from({ length: 1_000 }, (_, i) => ({
    evidence_id: String(i), source_type: i >= 200 && i < 300 ? 'gpx_point' as const : 'traccar_fix' as const,
    track_id: 'Éire ' + i % 2, lat: i === 250 ? NaN : 52, lon: -9 + (i % 3) / 1000,
    effective_at: new Date(1700000000000 + i).toISOString(),
  }))
  const expected = projectReplayMap(tracks, [])
  subject.send({ tracks: tracks.slice(0, 500) })
  subject.send({ tracks: tracks.slice(500) })
  subject.send({ finish: true })
  const result = subject.replies.mock.lastCall![0]
  const { features } = JSON.parse(await result.blob.text()) as GeoJSON.FeatureCollection
  expect(features).toHaveLength(6)
  expect(result.limitations).toEqual(expected.limitations)
  expect(result.bounds).toEqual([-9, 52, -8.998, 52])
  const restored = []
  for (const feature of features) {
    if (feature.geometry.type !== 'MultiPoint') { restored.push(feature); continue }
    const batch = result.inspection[feature.properties!.batch]
    const original = unpackReplayDots(batch, feature.properties!.category)
    expect(original.features.map(({ geometry }) => geometry.coordinates)).toEqual(feature.geometry.coordinates)
    expect(original.features.every(({ properties }) => properties!.category === feature.properties!.category)).toBe(true)
    restored.push(...original.features)
  }
  expect(restored).toEqual(expected.features)
})

it('returns null bounds for a valid empty replay', async () => {
  const subject = await worker()
  subject.send({ finish: true })
  expect(subject.replies).toHaveBeenLastCalledWith({ blob: expect.any(Blob), bounds: null, limitations: [] })
})

it('reports a malformed transport message as a worker error', async () => {
  const subject = await worker()
  subject.send(null)
  expect(subject.replies).toHaveBeenLastCalledWith({ error: expect.any(String) })
})

it('keeps conflicting newest positions that arrive in separate batches [audit V6]', async () => {
  const subject = await worker()
  const fix = { evidence_id: 'a', source_type: 'traccar_fix' as const, track_id: 'alpha', lat: 52, lon: -9, effective_at: '2026-09-09T10:00:00Z' }
  subject.send({ tracks: [fix] })
  subject.send({ tracks: [{ ...fix, evidence_id: 'b', lat: 52.01 }] })
  subject.send({ finish: true })
  const result = subject.replies.mock.lastCall![0]
  const { features } = JSON.parse(await result.blob.text()) as GeoJSON.FeatureCollection
  expect(features.filter((feature) => feature.properties?.category === 'current')).toHaveLength(2)
  expect(result.limitations).toMatchObject([{ code: 'conflicting_positions' }])
})

it('keeps removed breadcrumbs apart, counts them, and leaves the last known position alone', async () => {
  const subject = await worker()
  const fix = { source_type: 'traccar_fix' as const, track_id: 'x', lat: 52, lon: -9, effective_at: '2026-09-09T10:00:00Z' }
  subject.send({ tracks: [
    { ...fix, evidence_id: 'kept' },
    { ...fix, evidence_id: 'later', lon: -8.9, effective_at: '2026-09-09T10:01:00Z', map_removal: 'later' },
    { ...fix, evidence_id: 'gone', lon: -6, lat: 53, effective_at: '2026-09-09T09:59:00Z', map_removal: 'removed' },
    { ...fix, evidence_id: 'newest', lon: -8.8, effective_at: '2026-09-09T10:02:00Z', map_removal: 'removed' },
  ] })
  subject.send({ finish: true })
  const result = subject.replies.mock.lastCall![0]
  const { features } = JSON.parse(await result.blob.text()) as GeoJSON.FeatureCollection
  expect(features.map(feature => feature.properties!.category)).toEqual([
    'breadcrumbs', 'breadcrumbs_removed_later', 'breadcrumbs_removed', 'breadcrumbs_removed', 'current',
  ])
  expect(features.at(-1)!.geometry).toMatchObject({ coordinates: [-8.8, 52] })
  expect(result.removed).toEqual({ then: 2, later: 1 })
  // The far-off removed breadcrumb does not zoom the map out. The last known position still counts.
  expect(result.bounds).toEqual([-9, 52, -8.8, 52])
})
