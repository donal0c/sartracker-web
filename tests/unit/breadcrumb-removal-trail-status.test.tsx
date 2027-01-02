import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { useBreadcrumbRemovalStore, startBreadcrumbRemovalRuntime } from '../../src/features/breadcrumb-removals/breadcrumb-removal-runtime'
import { BreadcrumbRemovalRuntimeBridge } from '../../src/features/breadcrumb-removals/breadcrumb-removal-runtime-bridge'
import { useTrailSnapshot } from '../../src/features/map/use-trail-snapshot'
import { useMapInteractionMode } from '../../src/features/map/use-map-interaction-mode'
import { useMeasurementStore } from '../../src/features/measurements/measurement-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useOutingStore } from '../../src/features/outings/outing-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { createBreadcrumbFeatureCollection, createDeviceFeatureCollection } from '../../src/features/tracking/tracking-geojson'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { useTrailDisplayProblem } from '../../src/features/workspace/trail-display-problem'

const roots: Root[] = []

/** Renders one hook and keeps its latest value. */
function renderHook<T>(use: () => T) {
  const result = {} as { current: T }
  function Probe() {
    result.current = use()
    return null
  }
  const root = createRoot(document.createElement('div'))
  roots.push(root)
  act(() => root.render(<Probe />))
  return { result }
}

const START = Date.parse('2026-12-01T08:00:00.000Z')
const fixes = [0, 1, 2].map(index => ({
  id: `a-${index}`, device_id: 'a', lat: 52, lon: -9 + index / 1000, altitude: null, speed: null, battery: null, accuracy: 5,
  timestamp: new Date(START + index * 60_000).toISOString(), source: 'traccar', data_origin: 'live', cache_age_seconds: null,
  device_cache_stale: false,
}))
const initial = [useMissionStore, useOutingStore, useParticipantStore, useTrackingStore, useBreadcrumbRemovalStore, useMeasurementStore]
  .map(store => [store, store.getState()] as const)
const removed = { missionId: 'm', revision: 1, removals: [], hiddenCount: 1, unreadableCount: 0,
  devices: [{ deviceId: 'a', times: Float64Array.of(START + 60_000), xy: Float64Array.of(-8.999, 52), trail: null }] }

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial feature state for one rendered hook
const set = (store: any, state: object) => store.setState(state)

beforeEach(() => {
  set(useMissionStore, { phase: 'active', currentMission: { id: 'm', name: 'M', status: 'active' } })
  set(useOutingStore, { activeMissionId: 'm', trailOutings: [], loading: false })
  set(useParticipantStore, { activeMissionId: 'm', loading: false, boundariesLoaded: true, participants: [], membershipEvents: [], backfillCheckpoints: [] })
  set(useTrackingStore, { snapshot: { ...useTrackingStore.getState().snapshot, devices: [], positions: [fixes[2]], breadcrumbs: fixes } })
})
afterEach(() => {
  act(() => { for (const root of roots.splice(0)) root.unmount() })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- restores each store exactly
  for (const [store, state] of initial) (store as any).setState(state, true)
})

/** Starts removals over a store whose reads the test answers. */
function start(read: () => Promise<unknown>) {
  const answer = vi.fn(read)
  startBreadcrumbRemovalRuntime({
    readBreadcrumbRemovals: answer, previewBreadcrumbRemoval: vi.fn(), cancelBreadcrumbRemovalPreview: vi.fn(async () => true),
    confirmBreadcrumbRemoval: vi.fn(), restoreBreadcrumbRemoval: vi.fn(async () => ({ removalId: 'r' })), listDrawings: vi.fn(), listDevices: vi.fn(),
  } as never)
  const { result } = renderHook(() => ({ snapshot: useTrailSnapshot(), problem: useTrailDisplayProblem('m') }))
  return {
    answer,
    controller: () => useBreadcrumbRemovalStore.getState().controller!,
    snapshot: () => result.current.snapshot,
    problem: () => result.current.problem?.issue ?? null,
    lines: () => createBreadcrumbFeatureCollection(result.current.snapshot, 1_800_000).features.length,
    markers: () => createDeviceFeatureCollection(result.current.snapshot).features.length,
  }
}

it('draws no live line until the removals for this mission are known, and keeps current positions', async () => {
  const view = start(async () => removed)
  // First render, before anything has asked.
  expect([view.lines(), view.markers()]).toEqual([0, 1])
  expect(view.problem()).toMatch(/removed breadcrumbs/u)
  await act(() => view.controller().setMission('m'))
  expect([view.lines(), view.markers(), view.problem()]).toEqual([2, 1, null])
})

it('keeps the line hidden and says why when the removals cannot be read, until Retry works', async () => {
  const view = start(async () => { throw new Error('Synthetic read failure') })
  await act(() => view.controller().setMission('m'))
  expect([view.lines(), view.markers()]).toEqual([0, 1])
  expect(view.problem()).toMatch(/could not be read/u)
  view.answer.mockImplementation(async () => removed)
  await act(() => view.controller().retry())
  expect([view.lines(), view.problem()]).toEqual([2, null])
})

it('hides a line drawn from an earlier list when the reread after a change fails', async () => {
  const view = start(async () => removed)
  await act(() => view.controller().setMission('m'))
  view.answer.mockImplementation(async () => { throw new Error('Synthetic read failure') })
  await act(() => view.controller().restore('r'))
  expect([view.lines(), view.markers()]).toEqual([0, 1])
})

it('still draws the line with a store that has no removals at all', () => {
  startBreadcrumbRemovalRuntime({})
  const { result } = renderHook(() => useTrailSnapshot())
  expect(createBreadcrumbFeatureCollection(result.current, 1_800_000).features).toHaveLength(1)
})

it('stops waiting for breadcrumb clicks when another map tool is in use', async () => {
  const view = start(async () => removed)
  await act(() => view.controller().setMission('m'))
  const { result } = renderHook(() => { BreadcrumbRemovalRuntimeBridge(); return useMapInteractionMode() })
  act(() => view.controller().setPicking(true))
  expect(result.current).toBe('breadcrumb_pick')
  act(() => set(useMeasurementStore, { mode: 'armed' }))
  act(() => set(useMeasurementStore, { mode: 'idle' }))
  expect(result.current).toBe('idle')
  expect(useBreadcrumbRemovalStore.getState()).toMatchObject({ picking: false, problem: expect.stringMatching(/another map tool/iu) })
})

it('rereads once a person has gathered many fixes since the list was read, and not before', async () => {
  const observed = (total: number) => act(() => set(useTrackingStore, { snapshot: { ...useTrackingStore.getState().snapshot,
    breadcrumbMetadata: { totalRetained: 3, totalObserved: total, deviceBudgets: [{ deviceId: 'a', total }, { deviceId: 'nobody-removed', total: total * 50 }] } } }))
  const view = start(async () => ({ ...removed }))
  renderHook(() => BreadcrumbRemovalRuntimeBridge())
  await act(async () => { await Promise.resolve() })
  expect(view.answer).toHaveBeenCalledTimes(1)
  observed(6_000)
  observed(6_300)
  expect(view.answer).toHaveBeenCalledTimes(1)
  observed(6_301)
  await act(async () => { await Promise.resolve() })
  expect(view.answer).toHaveBeenCalledTimes(2)
  expect(view.lines()).toBe(2)
  observed(6_500)
  expect(view.answer).toHaveBeenCalledTimes(2)
})

it('draws no stored breadcrumb from before a person took part', async () => {
  const from = new Date(START).toISOString()
  set(useParticipantStore, { scope: { includesAt: (_device: string, timestamp: string) => timestamp >= from } })
  const time = Float64Array.of(START - 60_000, START, START + 120_000)
  const trail = { known: new Float64Array(0), sources: new Float64Array(3), times: time, xy: Float64Array.of(-9.5, 52, -9, 52, -8.998, 52),
    accuracy: new Float64Array(3), jumps: new Uint8Array(3) }
  const view = start(async () => ({ ...removed, devices: [{ ...removed.devices[0], trail }] }))
  await act(() => view.controller().setMission('m'))
  const places = createBreadcrumbFeatureCollection(view.snapshot(), 1_800_000).features
    .flatMap(({ geometry }) => geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates)
  expect(places).toContainEqual([-9, 52])
  expect(places).not.toContainEqual([-9.5, 52])
})
