import { describe, expect, it } from 'vitest'

import type { Marker } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { tm65ToWgs84 } from '../../src/lib/coordinates'
import {
  buildMarkerSaveInput,
  changeMarkerDraftType,
  appendTreatmentUpdate,
  createMarkerDraftAtCoordinate,
  createMarkerDraftFromIrishGridReference,
  createMarkerDraftFromMarker,
  getCasualtyValidationErrors,
} from '../../src/features/markers/marker-draft'
import {
  CASUALTY_CONDITIONS,
  EVACUATION_PRIORITIES,
} from '../../src/features/markers/marker-definitions'

const EXISTING_MARKER: Marker = {
  id: 'marker-1',
  mission_id: 'mission-1',
  type: 'clue',
  name: 'Boot print',
  description: 'Single print near stream',
  lat: 52.0599,
  lon: -9.5045,
  irish_grid_e: 496584,
  irish_grid_n: 591256,
  created_at: '2026-04-09T10:00:00.000Z',
  updated_at: '2026-04-09T10:10:00.000Z',
  display_order: 3,
  subject_category: null,
  clue_type: 'Footprint',
  confidence: 0.8,
  found_by: 'Team 2',
  hazard_type: null,
  severity: null,
  condition: null,
  treatment: null,
  evacuation_priority: null,
  updated_by: 'Ops Lead',
  coordinator_ids: 'C1, C2',
  attachment_path: '/tmp/missions/mission-1/attachments/boot-print.jpg',
}

describe('marker draft helpers', () => {
  it('creates a new draft with derived coordinate displays', () => {
    const draft = createMarkerDraftAtCoordinate(52.0599, -9.5045)

    expect(draft.type).toBe('ipp_lkp')
    expect(draft.coordinates.lat).toBe(52.0599)
    expect(draft.coordinates.lon).toBe(-9.5045)
    expect(draft.coordinates.wgs84Display).toContain('52.059900°N')
    expect(draft.coordinates.tm65GridRef).toMatch(/^[A-Z] \d{5} \d{5}$/)
    expect(draft.coordinates.irishGridE).toBeGreaterThan(400_000)
    expect(draft.coordinates.irishGridN).toBeGreaterThan(500_000)
    expect(draft.labelSize).toBe('12')
  })

  it('uses a larger default label size for casualty markers', () => {
    const draft = createMarkerDraftAtCoordinate(52.0599, -9.5045, 'casualty')

    expect(draft.labelSize).toBe('16')
  })

  it('uses coordinator-requested casualty status and evacuation priority order', () => {
    expect(CASUALTY_CONDITIONS).toEqual([
      'Lost',
      'Crag Fast',
      'Medical Emergency',
      'Unknown',
      'Deceased',
    ])
    expect(EVACUATION_PRIORITIES).toEqual([
      'Normal',
      'Urgent',
      'Walk-Off',
      'None',
      'Self-Evacuation',
    ])
  })

  it('creates a typed marker draft from a TM65 Irish Grid reference', () => {
    const draft = createMarkerDraftFromIrishGridReference('V 80269 84392', 'hazard')

    expect(draft.type).toBe('hazard')
    expect(draft.coordinates.lat).toBeGreaterThan(51.99)
    expect(draft.coordinates.lat).toBeLessThan(52.01)
    expect(draft.coordinates.lon).toBeGreaterThan(-9.75)
    expect(draft.coordinates.lon).toBeLessThan(-9.73)
    expect(draft.coordinates.tm65GridRef).toBe('V 80269 84392')
  })

  it('places coarse TM65 Irish Grid marker references at the square centre', () => {
    const draft = createMarkerDraftFromIrishGridReference('V 80 84')

    expect(draft.coordinates.tm65GridRef).toBe('V 80 84')
    expect([draft.coordinates.lat, draft.coordinates.lon]).toEqual(tm65ToWgs84(80_500, 84_500))
  })

  it('displays the entered reference after loading the saved marker [DON-393]', () => {
    const draft = createMarkerDraftFromIrishGridReference('v, 83219, 81074')
    const input = buildMarkerSaveInput({
      missionId: EXISTING_MARKER.mission_id,
      displayOrder: EXISTING_MARKER.display_order,
      draft: { ...draft, name: 'Training IPP' },
    })
    const marker: Marker = {
      ...EXISTING_MARKER,
      lat: input.lat,
      lon: input.lon,
      irish_grid_e: input.irish_grid_e,
      irish_grid_n: input.irish_grid_n,
      entered_irish_grid_ref: input.entered_irish_grid_ref ?? null,
    }

    expect(createMarkerDraftFromMarker(marker).coordinates.tm65GridRef).toBe('V 83219 81074')
    expect(createMarkerDraftFromMarker({ ...marker, entered_irish_grid_ref: 'V 83219 81075' })
      .coordinates.tm65GridRef).toBe('V 83219 81073')
  })

  it('floors an arbitrary WGS84 position genuinely below the grid line [DON-393]', () => {
    const [lat, lon] = tm65ToWgs84(83_219.25, 81_073.9999)
    const draft = createMarkerDraftAtCoordinate(lat, lon)
    expect(draft.coordinates.tm65GridRef).toBe('V 83219 81073')
    expect(createMarkerDraftFromMarker({ ...EXISTING_MARKER, lat, lon }).coordinates.tm65GridRef)
      .toBe('V 83219 81073')
  })

  it('rejects malformed TM65 grid references before opening a marker draft', () => {
    expect(() => createMarkerDraftFromIrishGridReference('not a grid ref')).toThrow(
      /grid reference/i,
    )
  })

  it('rebuilds a draft from an existing persisted marker', () => {
    const draft = createMarkerDraftFromMarker(EXISTING_MARKER)

    expect(draft.id).toBe('marker-1')
    expect(draft.type).toBe('clue')
    expect(draft.name).toBe('Boot print')
    expect(draft.clueType).toBe('Footprint')
    expect(draft.confidence).toBe('Probable')
    expect(draft.foundBy).toBe('Team 2')
    expect(draft.updatedBy).toBe('Ops Lead')
    expect(draft.coordinatorIds).toBe('C1, C2')
    expect(draft.attachmentName).toBe('boot-print.jpg')
  })

  it('reopens a persisted marker stored outside Ireland without throwing (DON-171)', () => {
    // A marker persisted before Irish-bounds validation existed (or any out-of-bounds
    // record) must still open for edit. The grid reference is shown as "Outside Ireland"
    // rather than crashing the dialog.
    const offshoreMarker: Marker = {
      ...EXISTING_MARKER,
      lat: 50.0,
      lon: -9.0, // Bay of Biscay — outside the Irish envelope
    }

    const draft = createMarkerDraftFromMarker(offshoreMarker)

    expect(draft.coordinates.lat).toBe(50.0)
    expect(draft.coordinates.tm65GridRef).toBe('Outside Ireland')
  })

  it('keeps every entered value across a type change but saves only the chosen type\'s fields [audit B11]', () => {
    const changed = changeMarkerDraftType(
      {
        ...createMarkerDraftFromMarker(EXISTING_MARKER),
        treatment: 'Blanket',
      },
      'hazard',
    )

    expect(changed).toMatchObject({
      type: 'hazard',
      name: 'Boot print',
      description: 'Single print near stream',
      clueType: 'Footprint',
      foundBy: 'Team 2',
      treatment: 'Blanket',
      severity: 'Medium',
    })
    expect(buildMarkerSaveInput({ missionId: 'mission-1', displayOrder: 3, draft: changed })).toMatchObject({
      type: 'hazard',
      severity: 'Medium',
      clue_type: null,
      confidence: null,
      found_by: null,
      treatment: null,
    })
  })

  it('remembers an unsaved label size for each type and starts an unvisited type at its default [audit B11]', () => {
    const casualty = { ...createMarkerDraftAtCoordinate(52.0599, -9.5045, 'casualty'), labelSize: '24' }
    const clue = changeMarkerDraftType(casualty, 'clue')
    expect(clue.labelSize).toBe('12')

    const back = changeMarkerDraftType({ ...clue, labelSize: '10' }, 'casualty')
    expect(back.labelSize).toBe('24')
    expect(changeMarkerDraftType(back, 'clue').labelSize).toBe('10')
  })

  it('builds a persistence payload with only relevant type-specific fields', () => {
    const draft = {
      ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
      type: 'casualty' as const,
      name: 'Subject located',
      description: 'Sheltered near wall',
      condition: 'Injured - Conscious',
      treatment: 'Warm fluids',
      evacuationPriority: 'Urgent',
      foundBy: 'Alpha team',
      labelSize: '18',
    }

    const input = buildMarkerSaveInput({
      missionId: 'mission-1',
      displayOrder: 5,
      draft,
    })

    expect(input).toMatchObject({
      mission_id: 'mission-1',
      type: 'casualty',
      name: 'Subject located',
      display_order: 5,
      condition: 'Injured - Conscious',
      treatment: 'Warm fluids',
      evacuation_priority: 'Urgent',
      label_size: 18,
      found_by: 'Alpha team',
      updated_by: null,
      coordinator_ids: null,
      attachment_path: null,
      clue_type: null,
      hazard_type: null,
      severity: null,
    })
  })

  it('appends timestamped treatment updates without overwriting previous notes', () => {
    const treatment = appendTreatmentUpdate({
      existingTreatment: '[2026-06-02 10:00] Alpha: Blanket applied',
      note: 'Warm drink given',
      // Local-time components so the rendered prefix is "10:15" in any timezone.
      timestamp: new Date(2026, 5, 2, 10, 15, 0),
      updatedBy: '  Bravo  ',
    })

    expect(treatment).toBe(
      '[2026-06-02 10:00] Alpha: Blanket applied\n\n[2026-06-02 10:15] Bravo: Warm drink given',
    )
  })

  it('rejects empty treatment updates', () => {
    expect(() =>
      appendTreatmentUpdate({
        existingTreatment: '',
        note: '   ',
        timestamp: new Date(2026, 5, 2, 10, 15, 0),
        updatedBy: '',
      }),
    ).toThrow(/Treatment update is required/)
  })

  it('keeps an accumulated treatment log above 2,000 bytes and fails actionably at its evidence budget', () => {
    const existingTreatment = 'Earlier treatment evidence.\n\n'.repeat(100)
    const treatment = appendTreatmentUpdate({
      existingTreatment,
      note: 'Further treatment recorded',
      timestamp: new Date(2026, 5, 2, 10, 15, 0),
      updatedBy: 'Bravo',
    })

    expect(new TextEncoder().encode(treatment).byteLength).toBeGreaterThan(2_000)
    expect(() => appendTreatmentUpdate({
      existingTreatment: 'x'.repeat(512 * 1_024),
      note: 'Further treatment recorded',
      timestamp: new Date(2026, 5, 2, 10, 15, 0),
      updatedBy: 'Bravo',
    })).toThrow(/Treatment log must be 524288 UTF-8 bytes or fewer/i)
  })

  it('rejects a directly edited treatment log beyond the persistence budget before IPC', () => {
    expect(() => buildMarkerSaveInput({
      missionId: 'mission-1',
      displayOrder: 2,
      draft: {
        ...createMarkerDraftFromMarker(EXISTING_MARKER),
        type: 'casualty',
        condition: 'Stable',
        evacuationPriority: 'Priority 2',
        treatment: 'x'.repeat(512 * 1_024 + 1),
      },
    })).toThrow(/Treatment log must be 524288 UTF-8 bytes or fewer/i)
  })

  it('normalizes audit metadata and attachments into the save payload', () => {
    const input = buildMarkerSaveInput({
      missionId: 'mission-1',
      displayOrder: 2,
      draft: {
        ...createMarkerDraftFromMarker(EXISTING_MARKER),
        updatedBy: '  Donal  ',
        coordinatorIds: ' Ops 1, Ops 2 ,, ',
      },
    })

    expect(input.updated_by).toBe('Donal')
    expect(input.coordinator_ids).toBe('Ops 1, Ops 2')
    expect(input.attachment_path).toBe('/tmp/missions/mission-1/attachments/boot-print.jpg')
  })

  it('rejects save attempts without a marker name', () => {
    expect(() =>
      buildMarkerSaveInput({
        missionId: 'mission-1',
        displayOrder: 1,
        draft: {
          ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
          name: '   ',
        },
      }),
    ).toThrow(/Marker name is required/)
  })

  it('rejects casualty save without condition', () => {
    expect(() =>
      buildMarkerSaveInput({
        missionId: 'mission-1',
        displayOrder: 1,
        draft: {
          ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
          type: 'casualty',
          name: 'Subject A',
          condition: '',
          evacuationPriority: 'Urgent',
        },
      }),
    ).toThrow(/Casualty Status is required/)
  })

  it('rejects casualty save without evacuation priority', () => {
    expect(() =>
      buildMarkerSaveInput({
        missionId: 'mission-1',
        displayOrder: 1,
        draft: {
          ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
          type: 'casualty',
          name: 'Subject B',
          condition: 'Medical Emergency',
          evacuationPriority: '',
        },
      }),
    ).toThrow(/Evacuation Priority is required/)
  })

  it('validates all casualty required fields and reports the first missing', () => {
    const errors = getCasualtyValidationErrors({
      ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
      type: 'casualty',
      name: '',
      condition: '',
      evacuationPriority: '',
    })

    expect(errors).toContain('name')
    expect(errors).toContain('condition')
    expect(errors).toContain('evacuationPriority')
  })

  it('returns no casualty validation errors when all required fields are filled', () => {
    const errors = getCasualtyValidationErrors({
      ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
      type: 'casualty',
      name: 'Subject C',
      condition: 'Medical Emergency',
      evacuationPriority: 'Urgent',
    })

    expect(errors).toHaveLength(0)
  })

  it('returns no casualty validation errors for non-casualty markers with empty fields', () => {
    const errors = getCasualtyValidationErrors({
      ...createMarkerDraftAtCoordinate(52.0599, -9.5045),
      type: 'hazard',
      name: 'Cliff edge',
      condition: '',
      evacuationPriority: '',
    })

    expect(errors).toHaveLength(0)
  })
})
