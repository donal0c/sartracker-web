// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import GpxGroups from '../../src/components/gpx-groups'
import { useGpxStore } from '../../src/features/gpx/gpx-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { GpxRuntimeController } from '../../src/features/gpx/start-gpx-runtime'
import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'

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
