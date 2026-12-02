import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { DRAWING_PREVIEW_SOURCE_ID } from '../../src/features/drawings/sync-drawing-overlay'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { useMapDrawingOverlays } from '../../src/features/map/use-map-drawing-overlays'
import { useMapMeasurementOverlays } from '../../src/features/map/use-map-measurement-overlays'
import { useMeasurementStore } from '../../src/features/measurements/measurement-store'
import { MEASUREMENT_PREVIEW_SOURCE_ID, MEASUREMENT_SOURCE_ID } from '../../src/features/measurements/sync-measurement-overlay'

/**
 * What a tool is drawing shows while that tool is in use, whatever Layers
 * says [DON-406 r7]. Layer ticks govern saved features only. These run the
 * real map hooks and overlay sync against a map that records its sources.
 */

// Each registered overlay sync runs at once, as it does on a loaded style.
vi.mock('../../src/features/map/register-map-overlay-sync', () => ({
  registerMapOverlaySync: (_map: unknown, _id: string, _family: string, synchronize: () => void) => {
    synchronize()
    return () => undefined
  },
}))

type FeatureCollection = { readonly features: readonly { readonly geometry: { readonly type: string } }[] }

function createRecordingMap() {
  const data = new Map<string, FeatureCollection>()
  const layers = new Set<string>()
  return {
    featureCount: (sourceId: string) => data.get(sourceId)?.features.length ?? 0,
    getSource: (id: string) => data.has(id) ? { setData: (next: FeatureCollection) => { data.set(id, next) } } : undefined,
    addSource: (id: string, source: { readonly data: FeatureCollection }) => { data.set(id, source.data) },
    getLayer: (id: string) => layers.has(id) ? { id } : undefined,
    addLayer: (layer: { readonly id: string }) => { layers.add(layer.id) },
    getFilter: () => undefined,
    setFilter: () => undefined,
    setLayoutProperty: () => undefined,
    setPaintProperty: () => undefined,
    moveLayer: () => undefined,
    hasImage: () => true,
    addImage: () => undefined,
  }
}

function Overlays(props: { readonly map: unknown }) {
  const options = { activeBasemapId: 'osm' as never, mapRef: { current: props.map as never }, mapReadyVersion: 1 }
  useMapDrawingOverlays(options)
  useMapMeasurementOverlays(options)
  return null
}

const measurement = (id: string) => ({
  id, missionId: 'mission-1', number: 1, start: [-9.7, 52] as const, end: [-9.69, 52.01] as const, midpoint: [-9.695, 52.005] as const,
  distanceM: 1300, trueBearing: 31, magneticBearing: 35.5, label: '#1 1.30 km',
})

describe('a tool in use draws on the map whatever Layers says [DON-406 r7]', () => {
  let host: HTMLDivElement | null = null
  let root: Root | null = null

  afterEach(() => {
    act(() => root?.unmount())
    host?.remove()
    root = null
    host = null
    useDrawingStore.setState(useDrawingStore.getInitialState())
    useMeasurementStore.setState(useMeasurementStore.getInitialState())
    useLayerVisibilityStore.setState(useLayerVisibilityStore.getInitialState())
  })

  function mount(map: ReturnType<typeof createRecordingMap>) {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root?.render(React.createElement(Overlays, { map })))
  }
  const mapToolsOff = () => useLayerVisibilityStore.setState((state) => ({ groupVisibility: { ...state.groupVisibility, mapTools: false } }))

  it('three Search Area corners give a visible sketch with Map Tools off, the same as with it on', () => {
    // Codex review round 7: zero preview features with the group off, five with it on.
    const sketch = { tool: 'search_area' as const, points: [[-9.7, 52], [-9.69, 52], [-9.695, 52.01]] as never }
    const counts = [true, false].map((mapToolsOn) => {
      const map = createRecordingMap()
      useLayerVisibilityStore.setState(useLayerVisibilityStore.getInitialState())
      if (!mapToolsOn) mapToolsOff()
      useDrawingStore.setState({ activeTool: 'search_area', sketch })
      mount(map)
      const count = map.featureCount(DRAWING_PREVIEW_SOURCE_ID)
      act(() => root?.unmount())
      host?.remove()
      return count
    })
    expect(counts[0]).toBeGreaterThan(0)
    expect(counts[1]).toBe(counts[0])
  })

  it('a Line sketch shows with the Lines layer off', () => {
    const map = createRecordingMap()
    useLayerVisibilityStore.setState((state) => ({ drawingTypeVisibility: { ...state.drawingTypeVisibility, line: false } }))
    useDrawingStore.setState({ activeTool: 'line', sketch: { tool: 'line', points: [[-9.7, 52], [-9.69, 52.01]] as never } })
    mount(map)
    expect(map.featureCount(DRAWING_PREVIEW_SOURCE_ID)).toBeGreaterThan(0)
  })

  it('while Measure is armed the line in hand shows with Measurements off, and measurements already made still follow Layers', () => {
    const map = createRecordingMap()
    mapToolsOff()
    useLayerVisibilityStore.setState({ measurementsVisible: false })
    useMeasurementStore.setState({ mode: 'armed', measurements: [measurement('m-1')] as never, draftStart: [-9.7, 52], hoverPoint: [-9.69, 52.01] })
    mount(map)
    expect(map.featureCount(MEASUREMENT_PREVIEW_SOURCE_ID)).toBeGreaterThan(0)
    expect(map.featureCount(MEASUREMENT_SOURCE_ID)).toBe(0)

    act(() => useMeasurementStore.setState({ mode: 'idle', draftStart: null, hoverPoint: null }))
    expect(map.featureCount(MEASUREMENT_PREVIEW_SOURCE_ID)).toBe(0)
    expect(map.featureCount(MEASUREMENT_SOURCE_ID)).toBe(0)
  })

  it('arming Measure never brings back a measurement hidden by its own tick [DON-406 r8]', () => {
    // Codex review round 8: with Measurements on and one measurement unticked,
    // arming Measure redrew its line and label. Master keeps it off the map.
    const map = createRecordingMap()
    useLayerVisibilityStore.setState({ hiddenMeasurementIds: ['m-hidden'] })
    useMeasurementStore.setState({ mode: 'idle', measurements: [measurement('m-hidden'), measurement('m-shown')] as never })
    mount(map)
    const shownBefore = map.featureCount(MEASUREMENT_SOURCE_ID)
    expect(shownBefore).toBeGreaterThan(0)

    act(() => useMeasurementStore.setState({ mode: 'armed', draftStart: [-9.7, 52], hoverPoint: [-9.69, 52.01] }))
    expect(map.featureCount(MEASUREMENT_SOURCE_ID)).toBe(shownBefore)
    expect(map.featureCount(MEASUREMENT_PREVIEW_SOURCE_ID)).toBeGreaterThan(0)
  })
})
