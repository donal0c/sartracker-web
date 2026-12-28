import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMapInstance, type MapInstanceController } from '../../src/features/map/use-map-instance'

const fake = vi.hoisted(() => ({
  handlers: new Map<string, Set<() => void>>(),
  tile: { state: 'loaded' },
  unchanged: false,
  failStyle: vi.fn<(message: string) => void>(),
}))
vi.mock('../../src/features/diagnostics/diagnostic-event-log', () => ({ recordDiagnosticEvent: async () => undefined }))
vi.mock('../../src/features/map/official-map-protocol', () => ({ registerOfficialMapProtocol: () => () => undefined }))
vi.mock('../../src/features/tracking/coverage-tile-protocol', () => ({ registerCoverageTileProtocol: () => () => undefined }))
vi.mock('../../src/features/map/apply-map-style-preserving-camera', () => ({
  applyMapStylePreservingCamera: (_map: unknown, _style: unknown, observers: {
    onUnchanged: () => void
    onFailure: (message: string) => void
  }) => {
    fake.failStyle.mockImplementation(observers.onFailure)
    if (fake.unchanged) observers.onUnchanged()
  },
}))
vi.mock('maplibre-gl', () => ({ default: {
  Map: class {
    style = { tileManagers: { opentopomap: {
      used: true, getTile: () => fake.tile, getSource: () => ({ type: 'raster', tileSize: 256 }),
    } } }
    on(name: string, handler: () => void) {
      const handlers = fake.handlers.get(name) ?? new Set()
      handlers.add(handler)
      fake.handlers.set(name, handlers)
    }
    off() {} addControl() {} remove() {}
    isMoving() { return false }
    // MapLibre short-circuits both after a previous tile error.
    loaded() { return true }
    isSourceLoaded() { return true }
    getSource() { return {} }
    coveringTiles() { return ['detail'] }
  },
  NavigationControl: class {},
} }))

let instance: MapInstanceController
let cleanup: () => void

/** Mount the real map health listeners with controlled renderer events. */
function Probe() {
  const controller = useMapInstance()
  const { containerRef } = controller
  React.useEffect(() => { instance = controller })
  return <div ref={containerRef} />
}

/** Fire a renderer event synchronously, including between selection and the style effect. */
function emit(name: string) {
  for (const handler of fake.handlers.get(name) ?? []) handler()
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  localStorage.clear()
  fake.handlers.clear()
  fake.tile.state = 'loaded'
  fake.unchanged = false
  const root = createRoot(document.createElement('div'))
  cleanup = () => act(() => root.unmount())
  act(() => root.render(<Probe />))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('follows pending detail through premature idle and a silent 404', () => {
  fake.tile.state = 'loading'
  act(() => emit('idle'))
  expect(instance.mapHealth.status).toBe('loading')
  act(() => { vi.advanceTimersByTime(550) })
  fake.tile.state = 'errored'
  act(() => { vi.advanceTimersByTime(550) })
  expect(instance.mapHealth.message).toContain('Some tiles failed')
})

it('ignores idle from the previous style between map choice and the style effect', () => {
  act(() => {
    instance.handleBasemapChange('esri_topo')
    emit('idle')
  })
  expect(instance.mapHealth.message).toBe('Loading ESRI World Topo basemap')
})

it('ignores a superseded style failure in the same gap', () => {
  act(() => instance.handleBasemapChange('esri_topo'))
  act(() => {
    instance.handleBasemapChange('opentopomap')
    fake.failStyle('Superseded')
  })
  act(() => emit('idle'))
  expect(instance.mapHealth.status).toBe('ready')
})

it.each([true, false])('rechecks retained detail even without idle or movement (unchanged: %s)', unchanged => {
  act(() => instance.handleBasemapChange('esri_topo'))
  fake.unchanged = unchanged
  fake.tile.state = 'loading'
  act(() => instance.handleBasemapChange('opentopomap'))
  if (!unchanged) act(() => emit('style.load'))
  act(() => { vi.advanceTimersByTime(200) })
  fake.tile.state = 'errored'
  act(() => { vi.advanceTimersByTime(550) })
  expect(instance.mapHealth.message).toContain('Some tiles failed')
})
