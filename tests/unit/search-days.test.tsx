import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MissionSearchDays, SearchDayControls } from '../../src/components/search-day-controls'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { useCoverageFilterStore, selectCoverageChunkKeys } from '../../src/features/tracking/coverage-filter-store'
import { createDayFilter, projectDayDots } from '../../src/features/outings/search-day-filter'
import { createBreadcrumbFeatureCollection, createTrackingFeatureCollection } from '../../src/features/tracking/tracking-geojson'
import type { TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import { assembleDotHistory } from '../../src/features/tracking/exact-dot-history'
import { createTrailBoundaries } from '../../shared/trail-path.mjs'
import { useMapDots, useTrailSnapshot } from '../../src/features/map/use-trail-snapshot'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useOutingStore } from '../../src/features/outings/outing-store'
import { OutingRuntimeBridge } from '../../src/features/outings/outing-runtime-bridge'
import { useExactBreadcrumbDotStore } from '../../src/features/tracking/exact-breadcrumb-dot-store'
import { useMarkerStore } from '../../src/features/markers/marker-store'
import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { dayItemKey, pruneDayExclusions, visibleDayItems } from '../../src/features/outings/day-items'
import DayFields from '../../src/components/day-fields'

const start = '2026-03-16T08:00:00.000Z'
const end = '2026-03-16T18:00:00.000Z'
const next = '2026-03-17T08:00:00.000Z'
const days = [
  { id: 'm', label: 'Monday', started_at: start, ended_at: end },
  { id: 't', label: 'Tuesday', started_at: next, ended_at: null },
]
const manifest = { chunks: ['m', 't', ''].flatMap(period_id => ['a', 'b'].map(device_id => ({
  key: { period_id, device_id, period_kind: period_id ? 'outing' : 'unassigned' },
}))) }
const filters = useCoverageFilterStore.getState()
afterEach(() => {
  filters.resetMission(null)
  vi.unstubAllGlobals()
})

it('retains the day filter on unchanged mission and summary refreshes, withholding dots while rechecking edits', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const mission = useMissionStore.getState()
  const outings = useOutingStore.getState()
  const dots = useExactBreadcrumbDotStore.getState()
  const refreshMission = vi.fn()
  filters.resetMission('one')
  filters.setDayOmissions('one', [{ id: 'm', devices: null }])
  useMissionStore.setState({ currentMission: { id: 'one' } as never })
  useOutingStore.setState({ activeMissionId: 'one', trailOutings: days as never, controller: { refreshMission } as never })
  useExactBreadcrumbDotStore.setState({ state: { status: 'ready', missionId: 'one', positions: [
    { device_id: 'a', timestamp: start }, { device_id: 'a', timestamp: next },
  ] } as never })
  const root = createRoot(document.createElement('div'))
  const frames: unknown[][] = []
  function Probe() {
    const snapshot = useTrailSnapshot()
    const view = useMapDots(snapshot)
    frames.push([snapshot.trailDayFilter, view])
    return <OutingRuntimeBridge />
  }
  try {
    act(() => root.render(<Probe />))
    const first = frames.at(-1)!
    expect(first[1]).toMatchObject({ positions: [{ timestamp: next }] })
    act(() => {
      useMissionStore.setState({ currentMission: { id: 'one' } as never })
      useOutingStore.setState({ fixSummary: {} as never })
      filters.reconcile('one', manifest as never)
    })
    expect(refreshMission).toHaveBeenCalledOnce()
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.at(-1)![0]).toBe(first[0])
    expect(frames.at(-1)![1]).toBe(first[1])
    act(() => useOutingStore.setState({ trailOutings: null }))
    expect(frames.at(-1)![1]).toMatchObject({ status: 'loading' })
    act(() => useOutingStore.setState({ trailOutings: [{ ...days[0], started_at: '2026-03-16T09:00:00Z' }, days[1]] as never }))
    expect(frames.at(-1)![0]).not.toBe(first[0])
    expect(frames.at(-1)![1]).toMatchObject({ positions: [{ timestamp: start }, { timestamp: next }] })
  } finally {
    act(() => root.unmount())
    useMissionStore.setState(mission)
    useOutingStore.setState(outings)
    useExactBreadcrumbDotStore.setState(dots)
  }
})

it('does not reparse shared areas on a tracker refresh when outing labels collide', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  filters.resetMission('one')
  const drawings = useDrawingStore.getState()
  const outings = useOutingStore.getState()
  const tracking = useTrackingStore.getState()
  const read = vi.fn(() => '["m","t"]')
  const area = { id: 'a', type: 'search_area', mission_id: 'one', name: 'Ridge', get search_day_ids_json() { return read() } }
  useDrawingStore.setState({ drawings: [area] as never })
  useOutingStore.setState({ activeMissionId: 'one', trailOutings: days.map(day => ({ ...day, label: 'Day' })) as never })
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(<MissionSearchDays missionId="one" />))
    expect(read).toHaveBeenCalledOnce()
    act(() => useTrackingStore.setState({ snapshot: { ...tracking.snapshot, devices: [] } }))
    expect(read).toHaveBeenCalledOnce()
    act(() => useDrawingStore.setState({ drawings: [area] as never }))
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    useDrawingStore.setState(drawings)
    useOutingStore.setState(outings)
    useTrackingStore.setState(tracking)
  }
})

it('keeps malformed historical areas visible and warns without crashing their editor', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    act(() => root.render(<DayFields type="search_area" id="a" value="bad" change={vi.fn()} />))
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Cannot verify')
    expect(host.querySelector('[role=alert]')?.textContent).toContain('invalid')
    expect(host.querySelector('[role=alert]')?.textContent).not.toContain('will be retained')
    expect(host.textContent).not.toContain('Leave all blank')
  } finally { act(() => root.unmount()) }
})

it('drops only removed item links and does not silently re-hide a later correction', () => {
  filters.resetMission('one')
  const area = { type: 'search_area', id: 'a' } as const
  const clue = { type: 'clue', id: 'a' } as const
  const keys = [dayItemKey('m', area), dayItemKey('t', area), dayItemKey('m', clue)]
  filters.setHiddenDayItems('one', keys)
  pruneDayExclusions('two', 'clue', 'a')
  expect(useCoverageFilterStore.getState().hiddenDayItems).toEqual(keys)
  pruneDayExclusions('one', 'search_area', 'a', { ...area, search_day_ids_json: '["t"]' } as never)
  expect(useCoverageFilterStore.getState().hiddenDayItems).toEqual(keys.slice(1))
  pruneDayExclusions('one', 'clue', 'a', { ...clue, received_day_id: 't' } as never)
  pruneDayExclusions('one', 'search_area', 'a')
  expect(useCoverageFilterStore.getState().hiddenDayItems).toEqual([])
  const returned = [{ ...clue, mission_id: 'one', received_day_id: 'm' }]
  expect(visibleDayItems(returned as never)).toBe(returned)
})

it('distinguishes duplicate names and never suppresses unassigned or safety markers', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  filters.resetMission('one')
  const markerState = useMarkerStore.getState()
  const drawingState = useDrawingStore.getState()
  const markers = ['clue', 'clue', 'clue', 'hazard', 'ipp_lkp', 'casualty'].map((type, i) => ({
    id: 'm' + i, mission_id: 'one', type, name: 'Print', received_day_id: i === 2 ? null : 'm',
    lat: 52 + i / 100, lon: -9, created_at: start,
  }))
  const drawings = ['a', 'b'].map(id => ({
    id, mission_id: 'one', name: 'Ridge', type: 'search_area', search_day_ids_json: '["m"]', created_at: start,
  }))
  useMarkerStore.setState({ markers: markers as never })
  useDrawingStore.setState({ drawings: drawings as never })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    act(() => root.render(<SearchDayControls missionId="one" days={days} devices={[]} />))
    act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="Monday · "]')]
    expect(new Set(boxes.map(box => box.ariaLabel)).size).toBe(4)
    act(() => boxes[0]!.click())
    act(() => boxes[3]!.click())
    expect(visibleDayItems(markers as never)).toEqual(markers.slice(1))
    expect(visibleDayItems(drawings as never)).toEqual(drawings.slice(0, 1))
    act(() => filters.setDayOmissions('one', [{ id: 'm', devices: null }]))
    expect(visibleDayItems(markers as never)).toEqual(markers.slice(2))
    expect(visibleDayItems(drawings as never)).toEqual([])
    act(() => filters.resetMission('two'))
    expect(visibleDayItems(markers as never)).toEqual(markers)
  } finally {
    act(() => root.unmount())
    useMarkerStore.setState(markerState)
    useDrawingStore.setState(drawingState)
  }
})

it('reuses unchanged day lines on redraw and invalidates on fixes, selection, boundaries or style', () => {
  const day = createDayFilter(days, [{ id: 'm', devices: null }])!
  const allows = vi.fn(day.allows)
  const trailDayFilter = { ...day, allows }
  const breadcrumbs = [start, next, '2026-03-17T08:01:00Z'].map((timestamp, i) =>
    ({ device_id: 'a', timestamp, lat: 52, lon: -9 + i / 10000, id: String(i) }))
  const snapshot = { devices: [], positions: [], breadcrumbs, trailDayFilter,
    trailBoundaries: createTrailBoundaries([], days, [], [], []) } as unknown as TrackingSnapshot
  const draw = (s: TrackingSnapshot) => createBreadcrumbFeatureCollection(s, 1200000).features
  const first = draw(snapshot)
  expect(first[0]?.geometry.type).toBe('LineString')
  expect(draw({ ...snapshot, devices: [], positions: [] })[0]).toBe(first[0])
  expect(allows).toHaveBeenCalledTimes(3)
  expect(draw({ ...snapshot, trailBoundaries: createTrailBoundaries(['2026-03-17T08:00:30Z'], days, [], [], []) })).toHaveLength(2)
  expect(createBreadcrumbFeatureCollection(snapshot, 1200000, { deviceColors: { a: '#abcdef' } })
    .features[0]?.properties.color).toBe('#abcdef')
  expect(allows).toHaveBeenCalledTimes(3)
  expect(draw({ ...snapshot, breadcrumbs: snapshot.breadcrumbs.slice(0, 2) })[0]?.geometry.type).toBe('Point')
  expect(allows).toHaveBeenCalledTimes(5)
  expect(draw({ ...snapshot, trailDayFilter: createDayFilter(days, [{ id: 't', devices: null }]) })[0]?.geometry)
    .toEqual({ type: 'Point', coordinates: [-9, 52] })
})

it('selects one tracker on one day, keeps outside fixes, and resets on mission change', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  filters.resetMission('one')
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(<SearchDayControls missionId="one" days={days} devices={[{ id: 'a', label: 'Ana' }, { id: 'b', label: 'Ben' }]} />))
  act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
  act(() => host.querySelector<HTMLInputElement>('[aria-label="Monday · Ana (a)"]')!.click())
  const keys = () => selectCoverageChunkKeys(manifest as never, useCoverageFilterStore.getState())
    ?.map(k => k.period_id + k.device_id)
  expect(keys()).toEqual(['mb', 'ta', 'tb', 'a', 'b'])
  act(() => host.querySelector<HTMLInputElement>('[aria-label="Tuesday"]')!.click())
  expect(keys()).toEqual(['mb', 'a', 'b'])
  act(() => filters.reconcile('one', { chunks: [] } as never))
  expect(keys()).toEqual(['mb', 'a', 'b'])
  act(() => filters.setDeviceVisibility('b', false))
  expect(keys()).toEqual(['a'])
  act(() => root.unmount())
  filters.resetMission('two')
  filters.setDayOmissions('one', [{ id: 'm', devices: null }])
  expect(keys()).toBeUndefined()
})

it('keeps the newest person location when hiding their trail and does not bridge an omitted day', () => {
  const trailDayFilter = createDayFilter(days, [{ id: 'm', devices: null }])
  const breadcrumbs = ['2026-03-16T07:59:59Z', start, end].map((timestamp, i) =>
    ({ device_id: 'a', timestamp, lat: 52, lon: -9 + i / 10000, id: String(i) }))
  const features = (rows: typeof breadcrumbs) => createTrackingFeatureCollection({
    devices: [], positions: [rows[0]], breadcrumbs: rows, trailDayFilter,
    trailBoundaries: createTrailBoundaries([], days, [], [], []),
  } as never, 1200000).features
  expect(features(breadcrumbs.slice(0, 2)).find(f => f.properties?.featureKind === 'device')?.properties?.sourcePositionId).toBe('1')
  expect(features(breadcrumbs).map(f => f.properties?.featureKind)).toEqual(['breadcrumbLoneFix', 'breadcrumbLoneFix', 'device'])
})

it('separates exact page and older dots by fix time, including after block coalescing', () => {
  const blocks = [start, end].map((time, i) => ({ before: true, device: 'a', xy: Float64Array.of(-9, 52 + i),
    times: Float64Array.of(Date.parse(time)) }))
  const history = assembleDotHistory(undefined, { blocks, count: 2, reused: 0, beforeCount: 2 }, null, 2)!
  const result = projectDayDots({ status: 'ready', missionId: 'one', history, positions: [
    { device_id: 'a', timestamp: start }, { device_id: 'a', timestamp: next },
  ] } as never, createDayFilter(days, [{ id: 'm', devices: ['a'] }]))
  if (result.status !== 'ready') throw Error('dots unavailable')
  expect(result.positions.map(p => p.timestamp)).toEqual([next])
  expect([...result.history!.blocks[0]!.xy]).toEqual([-9, 53])
  expect(history.blocks[0]!.xy.length).toBe(4)
})

it('reuses unchanged blocks and drops stale partial blocks on a change of day', () => {
  const m = Date.parse(start)
  const t = Date.parse(next)
  const times = Float64Array.of(m, t)
  const xy = Float64Array.of(-9, 52, -8, 53)
  const history = { continuity: {}, beforeCount: 2, before: null, blocks: [{ before: true, device: 'a', xy, times }] }
  const page = { status: 'ready', missionId: 'one', history, positions: [] } as const
  const filter = createDayFilter(days, [{ id: 'm', devices: null }])
  const project = (choice: typeof filter) => {
    const result = projectDayDots(page as never, choice)
    if (result.status !== 'ready') throw Error('dots unavailable')
    return result.history!
  }
  const first = project(filter)
  expect(project(filter).blocks[0]).toBe(first.blocks[0])
  const second = project(createDayFilter(days, [{ id: 't', devices: null }]))
  expect(first.continuity).not.toBe(second.continuity)
  expect([...second.blocks[0]!.xy]).toEqual([-9, 52])
  expect(() => assembleDotHistory(undefined, { blocks: [{ ...history.blocks[0]!, times: Float64Array.of(m) }],
    count: 2, reused: 0, beforeCount: 2 }, null, 2)).toThrow('Invalid recorded dot times')
})

it('projects seven named days without re-reading 691,200 dots on the next poll', () => {
  const base = Date.parse(start)
  const windows = Array.from({ length: 7 }, (_, index) => ({ id: String(index),
    started_at: new Date(base + index * 86400000).toISOString(),
    ended_at: new Date(base + (index + 1) * 86400000).toISOString() }))
  const blocks = Array.from({ length: 360 }, (_, index) => ({
    before: true, device: String(index % 40), xy: new Float64Array(3840),
    times: Float64Array.from({ length: 1920 }, (_, i) => base + (index * 1920 + i) * 875),
  }))
  const page = { status: 'ready', missionId: 'one', positions: [],
    history: { continuity: {}, blocks, before: null, beforeCount: 691200 } }
  const filter = createDayFilter(windows, [{ id: '1', devices: null }, { id: '5', devices: ['a'] }])!
  const began = performance.now()
  const first = projectDayDots(page as never, filter)
  const elapsed = performance.now() - began
  if (first.status !== 'ready') throw Error('dots unavailable')
  expect(first.history!.blocks.reduce((n, block) => n + block.xy.length / 2, 0))
    .toBe(691200 - (Math.ceil(172800000 / 875) - Math.ceil(86400000 / 875)))
  const again = performance.now()
  const second = projectDayDots(page as never, { ...filter, allows() { throw Error('Rescanned a prior dot') } })
  const poll = performance.now() - again
  if (second.status !== 'ready') throw Error('dots unavailable')
  expect(second.history!.blocks[0]).toBe(first.history!.blocks[0])
  console.info('Synthetic selection, 691200 dots, milliseconds', { elapsed, poll })
})
