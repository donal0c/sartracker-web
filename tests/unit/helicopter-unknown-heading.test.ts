import { createPropertyExpression, latest } from '@maplibre/maplibre-gl-style-spec'
import type maplibregl from 'maplibre-gl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createHelicopterFeatureCollection } from '../../src/features/helicopters/helicopter-geojson'
import { syncHelicopterOverlay } from '../../src/features/helicopters/sync-helicopter-overlay'
import { loadSvgIcon } from '../../src/features/map/map-overlay-primitives'
import type { Helicopter } from '../../src/infrastructure/mission-store/tauri-mission-store'

vi.mock('../../src/features/map/map-overlay-primitives', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/features/map/map-overlay-primitives')>(),
  loadSvgIcon: vi.fn(),
}))

const SLOTS = ['slot_1', 'slot_2', 'slot_3', 'slot_4'] as const

describe('a helicopter with an unknown heading is never drawn as facing north [DON-466]', () => {
  beforeEach(() => {
    vi.mocked(loadSvgIcon).mockReset()
    vi.mocked(loadSvgIcon).mockImplementation(async (svg) => ({ svg }) as never)
  })

  it('says the heading is unknown and uses its own marker, while a true north heading keeps the arrow', () => {
    const properties = (heading: number | null) =>
      createHelicopterFeatureCollection([helicopter({ heading })]).features[0]!.properties
    expect(properties(null)).toMatchObject({
      heading: null, iconId: 'helicopter-slot_1-heading-unknown', label: 'Rescue 118\nHeading unknown',
    })
    expect(properties(999)).toEqual(properties(null))
    expect(properties(360)).toMatchObject({ heading: 360, iconId: 'helicopter-slot_1' })
    expect(properties(0)).toMatchObject({ heading: 0, iconId: 'helicopter-slot_1', label: 'Rescue 118' })
    expect(properties(180)).toMatchObject({ heading: 180, iconId: 'helicopter-slot_1', label: 'Rescue 118' })
  })

  it('gives every slot a round marker with no pointer, and draws the label that says so', async () => {
    const images = new Map<string, { readonly svg: string }>()
    const layers = new Map<string, { readonly layout: Record<string, unknown>; readonly paint?: Record<string, unknown> }>()
    const map = {
      hasImage: (id: string) => images.has(id),
      addImage: (id: string, image: { readonly svg: string }) => { images.set(id, image) },
      getSource: () => undefined,
      addSource: vi.fn(),
      getLayer: (id: string) => layers.get(id),
      addLayer: (layer: { readonly id: string; readonly layout: Record<string, unknown>; readonly paint?: Record<string, unknown> }) => { layers.set(layer.id, layer) },
      getFilter: () => undefined,
      setFilter: vi.fn(),
    } as unknown as maplibregl.Map

    await syncHelicopterOverlay(map, SLOTS.map((slot_key) => helicopter({ id: slot_key, slot_key, heading: null })),
      { slot_1: true, slot_2: true, slot_3: true, slot_4: true }, [], new AbortController().signal)

    for (const slot of SLOTS) {
      expect(images.get(`helicopter-${slot}`)?.svg).toContain('<path')
      const unknown = images.get(`helicopter-${slot}-heading-unknown`)?.svg
      expect(unknown).toContain('<circle')
      expect(unknown).not.toContain('<path')
    }
    expect(layers.get('mission-helicopters-label')?.layout['text-field']).toEqual(['get', 'label'])
    // A null heading is given a number for MapLibre only on the round marker, where turning shows nothing.
    expect(layers.get('mission-helicopters-symbol')?.layout['icon-rotate']).toEqual(['coalesce', ['get', 'heading'], 0])

    // Read over busy map detail: larger dark text on a wide white edge [DON-529].
    const label = layers.get('mission-helicopters-label')!
    const style = (heading: number | null) => {
      const { properties } = createHelicopterFeatureCollection([helicopter({ heading })]).features[0]!
      const read = (value: unknown, spec: object) => {
        const parsed = createPropertyExpression(value, spec as never)
        if (parsed.result !== 'success') throw new Error(JSON.stringify(parsed.value))
        return String(parsed.value.evaluate({ zoom: 14 }, { type: 'Point', properties: properties! }))
      }
      return {
        color: read(label.paint!['text-color'], latest.paint_symbol['text-color']),
        halo: read(label.paint!['text-halo-color'], latest.paint_symbol['text-halo-color']),
        haloWidth: Number(read(label.paint!['text-halo-width'], latest.paint_symbol['text-halo-width'])),
        size: Number(read(label.layout['text-size'], latest.layout_symbol['text-size'])),
      }
    }
    const known = style(90)
    const unknownStyle = style(null)
    expect(unknownStyle).toMatchObject({ color: 'rgba(17,24,39,1)', halo: 'rgba(255,255,255,1)' })
    expect(unknownStyle.size).toBeGreaterThan(known.size)
    expect(unknownStyle.haloWidth).toBeGreaterThan(known.haloWidth)
    expect(known).toEqual({ color: 'rgba(244,63,94,1)', halo: 'rgba(2,6,23,1)', haloWidth: 1.4, size: 11 })
  })
})

/** One saved helicopter. */
function helicopter(overrides: Partial<Helicopter>): Helicopter {
  return {
    id: 'heli-1', mission_id: 'mission-1', slot_key: 'slot_1', call_sign: 'Rescue 118', hex_id: null,
    lat: 52.05, lon: -9.51, altitude: null, speed: null, heading: null, last_update: '2026-04-11T10:05:00.000Z',
    created_at: '2026-04-11T10:00:00.000Z', updated_at: '2026-04-11T10:05:00.000Z', ...overrides,
  }
}
