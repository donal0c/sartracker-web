// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { Map } from 'maplibre-gl'
import { useGpxStore } from '../../src/features/gpx/gpx-store'
import { useMapGpxOverlays, watchGpxMap, currentGpxMap } from '../../src/features/map/use-map-gpx-overlays'

vi.mock('../../src/features/map/register-map-overlay-sync', () => ({ registerMapOverlaySync: () => vi.fn() }))

it('notifies group zoom on mount and fallback only, never on a changed track list', () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.createElement('div'))
  const mapRef = { current: {} as Map }
  const notify = vi.fn()
  const stop = watchGpxMap(notify)
  const prior = useGpxStore.getState()
  function Overlay() {
    useMapGpxOverlays({ mapRef, mapReadyVersion: 1, activeBasemapId: 'openstreetmap' })
    return null
  }
  try {
    act(() => root.render(<Overlay />))
    expect(currentGpxMap()).toBe(mapRef.current)
    act(() => useGpxStore.setState({ mapImports: [] }))
    expect(notify).toHaveBeenCalledTimes(1)
    act(() => root.render(null))
    expect(currentGpxMap()).toBeNull()
    expect(notify).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    act(() => root.unmount())
    useGpxStore.setState(prior)
  }
})
