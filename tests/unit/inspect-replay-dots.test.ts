import type maplibregl from 'maplibre-gl'
import { afterEach, expect, it, vi } from 'vitest'
import { inspectReplayDots } from '../../src/features/mission-review/inspect-replay-dots'

afterEach(() => vi.useRealTimers())

/** Snapshot listeners so tests can deliver callbacks already queued before teardown. */
function begin() {
  vi.useFakeTimers()
  const abort = new AbortController()
  const reply = vi.fn()
  const pending: Record<string, (event?: object) => void> = {}
  const map = {
    style: {}, addSource: vi.fn(), addLayer: vi.fn(), getSource: () => ({}), getLayer: () => ({}),
    removeLayer: vi.fn(), removeSource: vi.fn(), isSourceLoaded: vi.fn(() => true),
    on: (name: string, handler: () => void) => { pending[name] = handler }, off: vi.fn(),
    queryRenderedFeatures: vi.fn(() => [{ properties: { label: 'Team B', time: '10:03' } }]),
  }
  const points = new TextEncoder().encode(JSON.stringify([[[-9, 52], 'Team A', '10:01'], [[-9, 52], 'Team B', '10:03']]))
  inspectReplayDots(map as unknown as maplibregl.Map, { x: 10, y: 30 } as maplibregl.Point,
    points, 'breadcrumbs', abort.signal, reply)
  return { map, pending, abort, reply, id: map.addSource.mock.calls[0]![0] }
}

it('waits for loaded tiles, picks the rendered hit and releases the temporary source [DON-431]', () => {
  const { map, pending, reply, id } = begin()
  map.isSourceLoaded.mockReturnValueOnce(false)
  pending.idle!()
  expect(reply).not.toHaveBeenCalled()
  pending.idle!()
  expect(reply).toHaveBeenCalledWith('Team B 10:03')
  expect(map.queryRenderedFeatures).toHaveBeenCalledWith({ x: 10, y: 30 }, { layers: [id] })
  expect(map.removeLayer).toHaveBeenCalledWith(id)
  expect(map.removeSource).toHaveBeenCalledWith(id)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['movestart', 'move', 'abort', 'new style'])('discards late results after %s [DON-431]', (event) => {
  const { map, pending, abort, reply } = begin()
  if (event === 'new style') map.style = {}
  else if (event === 'abort') abort.abort()
  else pending[event]!()
  pending.idle!()
  vi.advanceTimersByTime(11_000)
  expect(reply).not.toHaveBeenCalled()
  expect(map.queryRenderedFeatures).not.toHaveBeenCalled()
  expect(map.removeSource).toHaveBeenCalledTimes(event === 'new style' ? 0 : 1)
})

it.each(['timeout', 'tile error', 'no hit'])('warns without misidentifying a point on %s [DON-431]', (failure) => {
  const { map, pending, reply, id } = begin()
  pending.error!({ sourceId: 'basemap' })
  expect(reply).not.toHaveBeenCalled()
  if (failure === 'timeout') vi.advanceTimersByTime(11_000)
  else if (failure === 'tile error') pending.error!({ sourceId: id })
  else { map.queryRenderedFeatures.mockReturnValueOnce([]); pending.idle!() }
  pending.idle!()
  expect(reply).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Could not identify'))
  expect(map.removeSource).toHaveBeenCalledOnce()
})
