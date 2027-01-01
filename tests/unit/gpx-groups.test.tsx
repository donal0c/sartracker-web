// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import GpxGroups from '../../src/components/gpx-groups'
import * as overlays from '../../src/features/map/use-map-gpx-overlays'
import { useGpxStore } from '../../src/features/gpx/gpx-store'
import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { GpxRuntimeController } from '../../src/features/gpx/start-gpx-runtime'
import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'

it('refuses partial zoom when a scan added another map track but could not refresh the groups', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  const root = createRoot(host)
  const before = useGpxStore.getState()
  const map = { resize: vi.fn(), jumpTo: vi.fn(), cameraForBounds: () => ({ zoom: 9 }),
    getContainer: () => ({ clientWidth: 800, clientHeight: 600 }), project: () => ({ x: 100, y: 100 }) }
  const spy = vi.spyOn(overlays, 'currentGpxMap').mockReturnValue(map as never)
  try {
    const controller = { areaLinks: { listGpxAreaLinks: async () => [] } } as unknown as GpxRuntimeController
    useGpxStore.setState({ activeMissionId: 'm', controller, watchedDirectories: [], mapCountScope: 'mission',
      gpxSourceWarning: 'GPX source status uncertain. Drive missing.',
      mapImports: ['a', 'b'].map((id, i) => ({ id, geometry_json: JSON.stringify({
        type: 'MultiLineString', coordinates: [[[-9, 52 + i], [-9, 52.1 + i]]],
      }) } as never)),
      gpxSources: { a: { displayName: 'Sample', canonicalPath: '/files/a', paths: ['/files/a'],
        missingPaths: [], revision: 1, outingId: null, retired: false } } })
    await act(async () => root.render(<GpxGroups missionId="m"/>))
    const zoom = [...host.querySelectorAll('button')].find(button => button.textContent === 'Zoom to group')!
    act(() => zoom.click())
    expect(map.jumpTo).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Some tracks are hidden or unavailable')
  } finally {
    act(() => root.unmount())
    spy.mockRestore()
    useGpxStore.setState(before, true)
  }
})

it.each(['/files/SA1', 'area:ridge'])('requires a new choice when %s disappears and allows All tracks immediately', async key => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  const root = createRoot(host)
  const before = useGpxStore.getState()
  const drawings = useDrawingStore.getState()
  const source = { displayName: 'Sample', canonicalPath: '/files/SA1/a', paths: ['/files/SA1/a'], missingPaths: [],
    revision: 1, outingId: null, retired: false }
  const controller = { areaLinks: { listGpxAreaLinks: async () => [
    { folder: '/files/SA1', revision: 'r1', drawingId: 'ridge' },
  ] } } as unknown as GpxRuntimeController
  try {
    useDrawingStore.setState({ drawings: [{ type: 'search_area', mission_id: 'm', name: 'Ridge', id: 'ridge' } as never] })
    useGpxStore.setState({ activeMissionId: 'm', controller, watchedDirectories: ['/files'], areaRoot: '/files',
      gpxSources: { a: source, b: { ...source, paths: ['/files/b'] } } })
    await act(async () => root.render(<GpxGroups missionId="m"/>))
    const select = host.querySelector('select')!
    const choose = (value: string) => act(() => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
    choose(key)
    expect(host.textContent).toContain('1 selected')
    act(() => {
      if (key.startsWith('area:')) useDrawingStore.setState({ drawings: [] })
      else useGpxStore.setState({ watchedDirectories: [] })
    })
    expect(select.selectedOptions[0]?.textContent).toContain('unavailable')
    expect(host.textContent).toContain('0 selected')
    choose('*')
    expect(host.textContent).toContain('2 selected')
  } finally {
    act(() => root.unmount())
    useGpxStore.setState(before, true)
    useDrawingStore.setState(drawings, true)
  }
})

it('keeps unallocated, duplicate and missing records available and refuses group zoom without the main map', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  const root = createRoot(host)
  const selectTracks = vi.fn()
  const before = useGpxStore.getState()
  const mission = useMissionStore.getState()
  const controller = { selectTracks, areaLinks: { listGpxAreaLinks: async () => [
    { folder: '/files/old', revision: 'r1', drawingId: 'old' },
  ] } } as unknown as GpxRuntimeController
  const source = { displayName: 'Sample', canonicalPath: '/files/a', paths: ['/files/a'], missingPaths: [],
    revision: 1, outingId: null, retired: false }
  try {
    useMissionStore.setState({ currentMission: { id: 'm' } as Mission })
    useGpxStore.setState({ activeMissionId: 'm', controller, watchedDirectories: ['/files'], areaRoot: '/files', omittedDays: ['day'],
      gpxSourceWarning: '1 GPX track missing from watched folders.', missingGpxIds: ['a'],
      gpxSources: { a: { ...source, missingPaths: source.paths },
        b: { ...source, canonicalPath: '/files/D/b', paths: ['/files/D/b', '/files/E/b'] } } })
    await act(async () => root.render(<GpxGroups missionId="m"/>))
    const ready = useGpxStore.getState()
    act(() => useGpxStore.setState({ gpxSources: undefined, gpxSourceWarning: null }))
    expect(host.textContent).toContain('Waiting for GPX sources')
    expect(host.textContent).not.toContain('0 active')
    act(() => useGpxStore.setState({ gpxSources: {} }))
    expect(host.textContent).toContain('0 active across all pages')
    act(() => useGpxStore.setState(ready))
    expect(host.textContent).toContain('1 unallocated · 1 shared')
    const buttons = [...host.querySelectorAll('button')]
    expect(buttons.find(button => button.textContent === 'Unlink')?.disabled).toBe(false)
    expect(buttons.find(button => button.textContent === 'Show group')?.disabled).toBe(true)
    expect(host.querySelector('input')?.checked).toBe(false)
    expect(host.querySelector('input')?.disabled).toBe(true)
    expect(host.textContent).toContain('Show saved copy for this session')
    act(() => buttons.find(button => button.textContent === 'Show saved copy for this session')!.click())
    expect(selectTracks).toHaveBeenCalledWith('m', [], ['day'], ['a'])
    act(() => useGpxStore.setState({ gpxSourceWarning: 'GPX source status uncertain. Drive missing.', omittedTracks: ['b'] }))
    expect(host.textContent).toContain('Last known')
    expect(buttons.find(button => button.textContent === 'Unlink')?.disabled).toBe(true)
    act(() => buttons.find(button => button.textContent === 'Clear GPX filter')!.click())
    expect(selectTracks).toHaveBeenLastCalledWith('m', [], ['day'])
    act(() => buttons.find(button => button.textContent === 'Show saved copy for this session')!.click())
    expect(selectTracks).toHaveBeenLastCalledWith('m', ['b'], ['day'], ['a'])
    act(() => useGpxStore.setState(ready))
    selectTracks.mockClear()
    expect(buttons.find(button => button.textContent === 'Zoom to group')?.disabled).toBe(true)
    const select = host.querySelector('select')!
    expect(select.selectedOptions[0]?.textContent).toBe('Unallocated (1)')
    expect(select.options[0]?.textContent).toBe('All tracks (2)')
    act(() => { select.value = 'shared'; select.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(host.textContent).toContain('2 copies')
    act(() => buttons.find(button => button.textContent === 'Hide group')!.click())
    expect(selectTracks).toHaveBeenCalledWith('m', ['b'], ['day'])
    act(() => host.querySelector('input')!.click())
    expect(selectTracks).toHaveBeenCalledTimes(2)
    useMissionStore.setState({ currentMission: null })
    act(() => host.querySelector('input')!.click())
    expect(selectTracks).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    useGpxStore.setState(before, true)
    useMissionStore.setState(mission, true)
  }
})
