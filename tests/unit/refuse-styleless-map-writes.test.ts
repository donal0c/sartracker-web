// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { refuseStylelessMapWrites, StylelessMapWriteError } from '../../src/features/map/refuse-styleless-map-writes'

/** A map with spy writes and a style that can be removed, as setStyle(null) does. */
function fakeMap() {
  const map = {
    style: {} as unknown,
    addSource: vi.fn(function (this: unknown) { return this }),
    addLayer: vi.fn(function (this: unknown) { return this }),
    addImage: vi.fn(function (this: unknown) { return this }),
  }
  const originals = { addSource: map.addSource, addLayer: map.addLayer, addImage: map.addImage }
  return { map, originals }
}

describe('refuseStylelessMapWrites [AUD-06]', () => {
  it('passes writes through while the map has a style', () => {
    const { map, originals } = fakeMap()
    refuseStylelessMapWrites(map as never)
    expect(map.addSource('s', {})).toBe(map)
    map.addLayer({ id: 'l' })
    map.addImage('i', {})
    expect(originals.addSource).toHaveBeenCalledWith('s', {})
    expect(originals.addLayer).toHaveBeenCalledWith({ id: 'l' })
    expect(originals.addImage).toHaveBeenCalledWith('i', {})
  })

  it.each(['addSource', 'addLayer', 'addImage'] as const)('refuses %s once the style is removed, without calling MapLibre', (write) => {
    const { map, originals } = fakeMap()
    refuseStylelessMapWrites(map as never)
    map.style = undefined
    expect(() => (map[write] as (...args: unknown[]) => unknown)('x', {})).toThrow(StylelessMapWriteError)
    expect(() => (map[write] as (...args: unknown[]) => unknown)('x', {})).toThrow('no map style')
    expect(originals[write]).not.toHaveBeenCalled()
  })

  it('refuses writes while WebGL context loss leaves the style null, and allows them once it is restored', () => {
    const { map, originals } = fakeMap()
    refuseStylelessMapWrites(map as never)
    map.style = null
    expect(() => map.addLayer({ id: 'l' })).toThrow(StylelessMapWriteError)
    map.style = {}
    map.addLayer({ id: 'l' })
    expect(originals.addLayer).toHaveBeenCalledTimes(1)
  })
})
