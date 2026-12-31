import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { useMapDrawingInteractions } from '../../src/features/map/use-map-drawing-interactions'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'

/**
 * A text label moves by as much as the pointer did, wherever on its text it
 * was grabbed [DON-494]. Real pointer events through the real interaction hook;
 * the map is a flat one that can be panned and zoomed.
 */

const view = { left: -10, top: 53, pxPerDegree: 100 }
const map = {
  getCanvas: () => host,
  doubleClickZoom: { enable: vi.fn(), disable: vi.fn() },
  dragPan: { isEnabled: () => true, enable: vi.fn(), disable: vi.fn() },
  project: ({ lng, lat }: { lng: number; lat: number }) => ({ x: (lng - view.left) * view.pxPerDegree, y: (view.top - lat) * view.pxPerDegree }),
  unproject: ([x, y]: [number, number]) => ({ lng: view.left + x / view.pxPerDegree, lat: view.top - y / view.pxPerDegree }),
  queryRenderedFeatures: () => [{ properties: { drawingId: 'label-1' } }],
}
const label = {
  id: 'label-1', mission_id: 'mission-1', type: 'text_label', name: 'Landing Zone West Ridge', label: 'Landing Zone West Ridge',
  geometry_json: '{"type":"Point","coordinates":[-8,51]}', metadata_json: null,
} as unknown as Drawing

let host: HTMLDivElement
let root: Root
const moveTextLabel = vi.fn()

function Harness() {
  useMapDrawingInteractions({ containerRef: { current: host }, mapRef: { current: map as never } })
  return null
}
const pointer = (type: string, x: number, y: number) => act(() => {
  host.dispatchEvent(new PointerEvent(type, {
    bubbles: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
  }))
})

beforeEach(() => {
  Object.assign(view, { left: -10, top: 53, pxPerDegree: 100 })
  moveTextLabel.mockReset()
  host = document.createElement('div')
  host.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600)
  document.body.append(host)
  useMissionStore.setState({ currentMission: { id: 'mission-1' } as never, phase: 'active' })
  useDrawingStore.setState({ controller: { moveTextLabel } as never, drawings: [label] })
  root = createRoot(document.createElement('div'))
  act(() => root.render(<Harness />))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useDrawingStore.setState(useDrawingStore.getInitialState())
  useMissionStore.setState(useMissionStore.getInitialState())
})

describe('dropping a dragged text label [DON-494]', () => {
  // The label's centre is on screen at 200, 200.
  it.each([['its centre', 200, 200], ['its last letter', 290, 204], ['its first letter', 110, 196]])('moves the centre by exactly the drag when grabbed by %s', (_where, x, y) => {
    pointer('pointerdown', x, y)
    pointer('pointermove', x + 10, y + 20)
    pointer('pointerup', x + 10, y + 20)
    expect(moveTextLabel).toHaveBeenCalledTimes(1)
    const [id, lng, lat] = moveTextLabel.mock.calls[0]!
    expect(id).toBe('label-1')
    expect(lng).toBeCloseTo(-7.9, 9)
    expect(lat).toBeCloseTo(50.8, 9)
  })

  it('keeps the grabbed letter under the pointer when the map pans and zooms mid-drag', () => {
    pointer('pointerdown', 290, 200)
    pointer('pointermove', 300, 200)
    Object.assign(view, { left: -9, top: 52, pxPerDegree: 200 })
    pointer('pointerup', 490, 300)
    // Centre is 90 px left of the pointer, on the map as it is at release: 400, 300.
    const [, lng, lat] = moveTextLabel.mock.calls[0]!
    expect(lng).toBeCloseTo(-7, 9)
    expect(lat).toBeCloseTo(50.5, 9)
  })

  it('a press that moves less than the drag threshold saves nothing', () => {
    pointer('pointerdown', 290, 200)
    pointer('pointermove', 294, 202)
    pointer('pointerup', 294, 202)
    expect(moveTextLabel).not.toHaveBeenCalled()
  })
})
