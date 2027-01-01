import { describe, expect, it } from 'vitest'

import {
  buildDrawingInput,
  createBearingLineDraft,
  createDraftFromDrawing,
  createLineDraft,
  createRangeRingDraft,
  createSearchAreaDraft,
  createSearchSectorDraft,
  createTextLabelDraft,
  isDrawingDraftSaveable,
  parsePersistedDrawing,
} from '../../src/features/drawings/drawing-builders'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'

describe('drawing builders', () => {
  it('builds persisted line input with computed distance and bearing labels', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 1,
      draft: {
        ...createLineDraft([
          [-9.744, 51.999],
          [-9.734, 52.009],
        ]),
        name: 'Track line',
        observationDate: '2026-12-04',
      },
    })

    expect(input.type).toBe('line')
    expect(input.distance_m).toBeGreaterThan(1000)
    expect(input.label).toContain('km')
    expect(input.label).toContain('°T')
    expect(input.label).toContain('°M')
    expect(JSON.parse(input.metadata_json ?? '{}')).toMatchObject({
      kind: 'line',
      distanceM: expect.any(Number),
      trueBearing: expect.any(Number),
      magneticBearing: expect.any(Number),
    })
  })

  it('builds search area input with metadata, polygon geometry, and operator styling', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 2,
      draft: {
        ...createSearchAreaDraft([
          [-9.744, 51.999],
          [-9.734, 51.999],
          [-9.734, 52.009],
        ]),
        name: 'Area Alpha',
        team: 'Team 1',
        poaPercent: '45',
        labelFontSize: '16',
        fillColor: '#0EA5E9',
      },
    })

    expect(input.type).toBe('search_area')
    expect(input.color).toBe('#0EA5E9')
    expect(input.geometry_json).toContain('"Polygon"')
    expect(JSON.parse(input.metadata_json ?? '{}')).toMatchObject({
      kind: 'search_area',
      team: 'Team 1',
      poaPercent: 45,
      labelFontSize: 16,
      fillColor: '#0EA5E9',
      showLabel: true,
    })
  })

  it('retains the exact saved polygon and custom metadata on a day-only edit [DON-100]', () => {
    const original = {
      id: 'a', mission_id: 'm', name: 'Ridge', type: 'search_area', display_order: 0,
      geometry_json: '{"type":"Polygon", "coordinates":[[[-9,52],[-9.1,52],[-9.1,52.1],[-9,52]], [[-9.08,52.01],[-9.07,52.01],[-9.08,52.02],[-9.08,52.01]]]}',
      metadata_json: '{"kind":"search_area","custom":"Retain"}', description: null, color: null, label: null,
    } as Drawing
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'search_area') throw new Error('Expected area')
    const value = buildDrawingInput({ original, draft: { ...draft, dayLinks: '["day"]' }, displayOrder: 0, missionId: 'm' })
    expect(value).toMatchObject({ geometry_json: original.geometry_json, metadata_json: original.metadata_json,
      search_day_ids_json: '["day"]', expected_day: null })
  })

  it('defaults new search areas to a red outline for upland map contrast', () => {
    const draft = createSearchAreaDraft([
      [-9.744, 51.999],
      [-9.734, 51.999],
      [-9.734, 52.009],
    ])

    expect(draft.fillColor).toBe('#F43F5E')
  })

  it('persists hidden search-area label intent separately from the drawing name', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 2,
      draft: {
        ...createSearchAreaDraft([
          [-9.744, 51.999],
          [-9.734, 51.999],
          [-9.734, 52.009],
        ]),
        name: 'Area Alpha',
        showLabel: false,
      },
    })

    expect(input.name).toBe('Area Alpha')
    expect(input.label).toBeNull()
    expect(JSON.parse(input.metadata_json ?? '{}')).toMatchObject({
      kind: 'search_area',
      showLabel: false,
    })
  })

  it('builds LPB range rings using the locked category data', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 3,
      draft: {
        ...createRangeRingDraft([-9.744, 51.999]),
        name: 'LPB Hiker',
        mode: 'lpb',
        lpbCategory: 'hiker',
      },
    })

    expect(input.type).toBe('range_ring')
    expect(input.geometry_json).toContain('"MultiPolygon"')
    expect(input.metadata_json).toContain('"lpbCategory":"hiker"')
    expect(input.metadata_json).toContain('8000')
    const original = { ...input, id: 'template' } as Drawing
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'range_ring') throw new Error('Expected ring')
    expect(draft).toMatchObject({ textOnly: false, mode: 'lpb', lpbCategory: 'hiker' })
    const changed = buildDrawingInput({ missionId: 'mission-1', displayOrder: 3, original,
      draft: { ...draft, lpbCategory: 'hunter' } })
    expect(JSON.parse(changed.metadata_json ?? '{}')).toMatchObject({ lpbCategory: 'hunter', radiiM: [1200, 3000, 5500, 10000] })
  })

  it('rejects manual range-ring counts above the renderer safety bound', () => {
    expect(() =>
      buildDrawingInput({
        missionId: 'mission-1',
        displayOrder: 3,
        draft: {
          ...createRangeRingDraft([-9.744, 51.999]),
          name: 'Too many rings',
          manualRadiusM: '500',
          manualRingCount: '65',
        },
      }),
    ).toThrow(/Ring count must be at most 64/)
  })

  it('rejects manual range-ring radii beyond the geometry safety bound', () => {
    expect(() =>
      buildDrawingInput({
        missionId: 'mission-1',
        displayOrder: 3,
        draft: {
          ...createRangeRingDraft([-9.744, 51.999]),
          name: 'Oversized ring',
          manualRadiusM: '1000000000000',
        },
      }),
    ).toThrow(RangeError)
  })

  it('builds bearing lines from magnetic bearings by converting to true', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 4,
      draft: {
        ...createBearingLineDraft([-9.5044, 52.0599]),
        observationDate: '2026-12-04',
        name: 'Bearing 90M',
        inputBearingType: 'magnetic',
        inputBearing: '90',
        distanceM: '1000',
      },
    })

    expect(input.type).toBe('bearing_line')
    expect(input.label).toContain('87.8°T / 90.0°M')
    expect(JSON.parse(input.metadata_json ?? '{}')).toMatchObject({
      inputBearing: 90,
      inputBearingType: 'magnetic',
      declination: { model: 'WMM2025', observationDate: '2026-12-04', degreesEast: expect.closeTo(-2.162, 3) },
    })
    // Python GeographicLib 2.1 WGS84 Direct at 87.838 degrees from BGS WMM2025.
    const [lon, lat] = JSON.parse(input.geometry_json).coordinates[1]
    expect(lon).toBeCloseTo(-9.48983010, 6)
    expect(lat).toBeCloseTo(52.06023814, 6)
  })

  it('rejects an empty bearing instead of persisting an implicit north bearing', () => {
    expect(() =>
      buildDrawingInput({
        missionId: 'mission-1',
        displayOrder: 4,
        draft: {
          ...createBearingLineDraft([-9.744, 51.999]),
          name: 'Incomplete bearing',
          inputBearing: '',
          distanceM: '1000',
        },
      }),
    ).toThrow(RangeError)
  })

  it.each(['true', 'magnetic'] as const)('labels a 360° %s bearing as north and records the original input', (inputBearingType) => {
    const saved = buildDrawingInput({
      missionId: 'mission-1', displayOrder: 1,
      draft: { ...createBearingLineDraft([-9.7, 52]), name: 'North', observationDate: '2026-12-04', inputBearingType, inputBearing: '360' },
    })
    expect(saved.label).toContain(inputBearingType === 'true' ? ' @ 0.0°T' : '/ 0.0°M')
    expect(JSON.parse(saved.metadata_json ?? '{}')).toMatchObject({ inputBearing: 360, inputBearingType })
  })

  it('does not reproject an old line until its bearing inputs are deliberately changed', () => {
    const legacy = {
      id: 'bearing', mission_id: 'mission-1', type: 'bearing_line', name: 'Old bearing',
      description: null, display_order: 1, distance_m: 1000, color: null, width: null, temporary_measure: null,
      label: '1.00 km @ 94.5°T / 90.0°M', geometry_json: '{"type":"LineString","coordinates":[[-9.5044,52.0599],[-9.49,52.059]]}',
      metadata_json: '{"kind":"bearing_line","origin":[-9.5044,52.0599],"inputBearingType":"magnetic","inputBearing":90,"trueBearing":94.5}',
    } as Drawing
    const draft = createDraftFromDrawing(legacy)
    if (draft.type !== 'bearing_line') throw new Error('Expected bearing line')
    const args = { missionId: legacy.mission_id, displayOrder: legacy.display_order, original: legacy }
    expect(draft.observationDate).toBe('')
    expect(buildDrawingInput({ ...args, draft: { ...draft, name: 'Renamed', inputBearing: '90.0' } }))
      .toMatchObject({ name: 'Renamed', geometry_json: legacy.geometry_json, metadata_json: legacy.metadata_json, label: legacy.label })
    expect(() => buildDrawingInput({ ...args, draft: { ...draft, inputBearing: '0' } })).toThrow('Enter the observation date.')
    const corrected = buildDrawingInput({ ...args, draft: { ...draft, inputBearing: '0', observationDate: '2026-12-04' } })
    expect(JSON.parse(corrected.geometry_json).coordinates[1][0]).toBeLessThan(-9.5044)
    expect(corrected.label).toContain('357.8°T / 0.0°M')
  })

  it.each(['range_ring', 'search_sector'] as const)('preserves a recorded %s until its radius changes', (type) => {
    const center = [-9.744, 51.999]
    const arc = [center, [-9.744, 52.044], [-9.670894646156512, 51.99897737316542], center]
    const ring = type === 'range_ring'
    const original = {
      id: 'legacy', mission_id: 'mission-1', type, name: 'Old', description: null, display_order: 1,
      distance_m: null, color: null, width: null, temporary_measure: null, label: 'Recorded label',
      geometry_json: JSON.stringify(ring ? { type: 'MultiPolygon', coordinates: [[arc]] } : { type: 'Polygon', coordinates: [arc] }),
      metadata_json: JSON.stringify(ring
        ? { kind: type, center, mode: 'manual', radiiM: [5000], labels: ['5 km'], colors: [] }
        : { kind: type, center, startBearing: 0, endBearing: 90, radiusM: 5000 }),
    } as Drawing
    const args = { missionId: original.mission_id, displayOrder: 1, original }
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'range_ring' && draft.type !== 'search_sector') throw new Error('Expected ring or sector')
    const withRadius = (radius: string) => draft.type === 'range_ring'
      ? { ...draft, manualRadiusM: radius } : { ...draft, radiusM: radius }
    expect(buildDrawingInput({ ...args, draft: { ...withRadius('5000.0'), description: 'Updated' } }))
      .toMatchObject({ description: 'Updated', geometry_json: original.geometry_json,
        metadata_json: original.metadata_json, label: original.label })
    const changed = JSON.parse(buildDrawingInput({ ...args, draft: withRadius('20000') }).geometry_json)
    const east = ring ? changed.coordinates[0][0][16] : changed.coordinates[0].at(-2)
    expect(east).toEqual([expect.closeTo(-9.452794042437956, 8), expect.closeTo(51.998640054788524, 8)])
  })

  it.each(['range_ring', 'search_sector'] as const)('never invents a missing %s centre', (type) => {
    const original = { id: 'legacy', type, name: 'Old', metadata_json: null, geometry_json: '{"type":"Polygon","coordinates":[]}' } as Drawing
    const args = { missionId: 'm', displayOrder: 1, original }
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'range_ring' && draft.type !== 'search_sector') throw new Error('Expected ring or sector')
    expect(draft.center).toBeNull()
    expect(buildDrawingInput({ ...args, draft: { ...draft, description: 'Updated' } }))
      .toMatchObject({ description: 'Updated', geometry_json: original.geometry_json, metadata_json: null })
    const changed = draft.type === 'range_ring' ? { ...draft, manualRadiusM: '200' } : { ...draft, radiusM: '200' }
    expect(() => buildDrawingInput({ ...args, draft: changed })).toThrow(/centre/i)
  })

  it.each([
    { kind: 'search_sector', endBearing: 90, radiusM: 1000 },
    { kind: 'search_sector', startBearing: 0, radiusM: 1000 },
    { kind: 'search_sector', startBearing: 0, endBearing: 90 },
    { kind: 'search_sector', startBearing: -1, endBearing: 90, radiusM: 1000 },
    { kind: 'search_sector', startBearing: 0, endBearing: '90', radiusM: 1000 },
    { kind: 'search_sector', startBearing: 0, endBearing: 90, radiusM: 0 },
    { kind: 'range_ring', mode: 'manual' },
    { kind: 'range_ring', mode: 'manual', radiiM: [] },
    { kind: 'range_ring', mode: 'manual', radiiM: [500, 1001] },
    { kind: 'range_ring', mode: 'manual', radiiM: [null] },
    { kind: 'range_ring', radiiM: [500] },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'hiker', radiiM: [800] },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'constructor', radiiM: [800, 2000, 4000, 8000] },
    { kind: 'range_ring', mode: 'lpb', radiiM: [800, 2000, 4000, 8000] },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'hiker', radiiM: [800, 2000, 4000, 8000] },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'hiker', radiiM: [800, 2000, 4000, 8000], labels: ['25%', '50%', '75%', '95%'] },
    { kind: 'range_ring', mode: 'lpb', lpbCategory: 'hiker', radiiM: [900, 2000, 4000, 8000], labels: ['25%', '50%', '75%', '95%'] },
  ])('allows only text edits when saved shape inputs are unusable (%j)', (metadata) => {
    const original = { id: 'legacy', type: metadata.kind, name: 'Old', label: 'Recorded label',
      metadata_json: JSON.stringify({ ...metadata, center: [-9.744, 51.999] }),
      geometry_json: '{"type":"Polygon","coordinates":[]}' } as Drawing
    const args = { missionId: 'm', displayOrder: 1, original }
    const draft = createDraftFromDrawing(original)
    if (draft.type !== 'range_ring' && draft.type !== 'search_sector') throw new Error('Expected ring or sector')
    expect(draft).toMatchObject({ textOnly: true, center: [-9.744, 51.999] })
    expect(isDrawingDraftSaveable(draft)).toBe(true)
    expect(buildDrawingInput({ ...args, draft: { ...draft, description: 'Updated' } }))
      .toMatchObject({ description: 'Updated', geometry_json: original.geometry_json,
        metadata_json: original.metadata_json, label: original.label })
    const changed = draft.type === 'range_ring'
      ? { ...createRangeRingDraft([0, 0]), id: original.id, name: 'New', manualRadiusM: '200' }
      : { ...createSearchSectorDraft([0, 0]), id: original.id, name: 'New', radiusM: '200' }
    expect(() => buildDrawingInput({ ...args, draft: changed })).toThrow(/shape/i)
  })

  it('uses the WGS84 distance for new lines while retaining older readings on rename', () => {
    const args = { missionId: 'm', displayOrder: 1 }
    const draft = { ...createLineDraft([[-9.744, 51.999], [-9.671198145687868, 51.998977503323104]]),
      name: 'East', observationDate: '2026-12-04' }
    const fresh = buildDrawingInput({ ...args, draft })
    expect(fresh.distance_m).toBeCloseTo(5000, 3)
    expect(fresh.label).toContain('5.00 km @ 90.0°T')
    const original = { ...fresh, id: 'legacy', distance_m: 4979, label: '4.98 km @ 90.0°T',
      metadata_json: '{"kind":"line","distanceM":4979,"trueBearing":90}' } as Drawing
    const renamed = buildDrawingInput({ ...args, original, draft: { ...createDraftFromDrawing(original), name: 'Renamed' } })
    expect(renamed).toMatchObject({ name: 'Renamed', distance_m: 4979, label: original.label,
      geometry_json: original.geometry_json, metadata_json: original.metadata_json })
  })

  it('retains historic LPB distances, labels and a genuine zero centre', () => {
    const original = {
      id: 'lpb', type: 'range_ring', name: 'Old', label: 'Old',
      geometry_json: '{"type":"MultiPolygon","coordinates":[[[[0,0.01],[0.01,0],[0,-0.01],[-0.01,0],[0,0.01]]]]}',
      metadata_json: '{"kind":"range_ring","center":[0,0],"mode":"lpb","lpbCategory":"hiker","radiiM":[1100],"labels":["25%"],"colors":[]}',
    } as Drawing
    const draft = createDraftFromDrawing(original)
    expect(draft).toMatchObject({ center: [0, 0] })
    const edited = buildDrawingInput({ missionId: 'm', displayOrder: 1, original, draft: { ...draft, name: 'New' } })
    expect(edited).toMatchObject({ name: 'New', label: 'New', geometry_json: original.geometry_json,
      metadata_json: original.metadata_json })
  })

  it('builds search sectors with polygon geometry', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 5,
      draft: {
        ...createSearchSectorDraft([-9.744, 51.999]),
        name: 'Sector North',
      },
    })

    expect(input.type).toBe('search_sector')
    expect(input.geometry_json).toContain('"Polygon"')
  })

  it('builds text labels with persisted style metadata', () => {
    const input = buildDrawingInput({
      missionId: 'mission-1',
      displayOrder: 6,
      draft: {
        ...createTextLabelDraft([-9.744, 51.999]),
        text: 'Landing Zone',
        fontSize: '18',
        color: '#FFCC00',
        rotation: '15',
      },
    })

    expect(input.type).toBe('text_label')
    expect(input.name).toBe('Landing Zone')
    expect(input.label).toBe('Landing Zone')
    expect(input.color).toBe('#FFCC00')
    expect(input.geometry_json).toContain('"Point"')
    expect(input.metadata_json).toContain('"fontSize":18')
    expect(input.metadata_json).toContain('"rotation":15')
  })

  it('rejects text-label rotations above one full turn', () => {
    expect(() =>
      buildDrawingInput({
        missionId: 'mission-1',
        displayOrder: 6,
        draft: {
          ...createTextLabelDraft([-9.744, 51.999]),
          text: 'Unsafe rotation',
          rotation: '361',
        },
      }),
    ).toThrow(RangeError)
  })

  it.each([
    [181, 52],
    [-181, 52],
    [-9, 91],
    [-9, -91],
    [Number.NaN, 52],
    [-9, Number.POSITIVE_INFINITY],
  ] as const)('rejects unsafe text-label coordinates: %s, %s', (lon, lat) => {
    expect(() =>
      buildDrawingInput({
        missionId: 'mission-1',
        displayOrder: 6,
        draft: { ...createTextLabelDraft([lon, lat]), text: 'Unsafe label' },
      }),
    ).toThrow(RangeError)
  })

  it('defaults new text labels to a high-contrast map colour', () => {
    const draft = createTextLabelDraft([-9.744, 51.999])

    expect(draft.color).toBe('#FAFAF9')
  })

  it('parses persisted drawing geometry and metadata', () => {
    const parsed = parsePersistedDrawing({
      id: 'drawing-1',
      mission_id: 'mission-1',
      type: 'line',
      name: 'Track line',
      description: null,
      color: null,
      width: null,
      distance_m: 1000,
      temporary_measure: null,
      label: '1.00 km',
      display_order: 1,
      geometry_json: '{"type":"LineString","coordinates":[[-9.7,52],[-9.69,52.01]]}',
      metadata_json: '{"kind":"line"}',
      created_at: '2026-04-09T00:00:00.000Z',
      updated_at: '2026-04-09T00:00:00.000Z',
    })

    expect(parsed.parsedGeometry.type).toBe('LineString')
    expect(parsed.metadata).toEqual({ kind: 'line' })
  })
})

describe('isDrawingDraftSaveable [DON-129]', () => {
  it('rejects a new manual range ring with empty radius', () => {
    const draft = createRangeRingDraft([-9.744, 51.999])
    expect(draft.manualRadiusM).toBe('')
    expect(isDrawingDraftSaveable(draft)).toBe(false)
  })

  it('accepts a manual range ring once radius is entered', () => {
    const draft = {
      ...createRangeRingDraft([-9.744, 51.999]),
      name: 'Ring',
      manualRadiusM: '500',
    }
    expect(isDrawingDraftSaveable(draft)).toBe(true)
  })

  it('rejects a manual range ring with invalid radius', () => {
    const draft = { ...createRangeRingDraft([-9.744, 51.999]), manualRadiusM: '0' }
    expect(isDrawingDraftSaveable(draft)).toBe(false)
  })

  it('accepts an LPB range ring with default category', () => {
    const draft = {
      ...createRangeRingDraft([-9.744, 51.999]),
      name: 'LPB rings',
      mode: 'lpb' as const,
    }
    expect(isDrawingDraftSaveable(draft)).toBe(true)
  })

  it('rejects drawing drafts with blank required names', () => {
    expect(isDrawingDraftSaveable(createLineDraft([[-9.7, 52]]))).toBe(false)
    expect(isDrawingDraftSaveable(createSearchAreaDraft([[-9.7, 52]]))).toBe(false)
  })

  it('accepts non-range-ring named drafts without additional restriction', () => {
    expect(isDrawingDraftSaveable({ ...createLineDraft([[-9.7, 52]]), name: 'Track' })).toBe(true)
    expect(isDrawingDraftSaveable({ ...createSearchAreaDraft([[-9.7, 52]]), name: 'Sector A' })).toBe(true)
  })
})
