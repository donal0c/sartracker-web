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
    // Independent spherical endpoint at 87.838 degrees from the BGS WMM2025 value.
    const [lon, lat] = JSON.parse(input.geometry_json).coordinates[1]
    expect(lon).toBeCloseTo(-9.48976926, 6)
    expect(lat).toBeCloseTo(52.06023869, 6)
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
