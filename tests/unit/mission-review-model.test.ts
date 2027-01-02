import { describe, expect, it } from 'vitest'
import { createMarkerDraftFromIrishGridReference } from '../../src/features/markers/marker-draft'

import type {
  Device,
  Drawing,
  Marker,
  Mission,
  MissionEvent,
  MissionStoreInfo,
} from '../../src/infrastructure/mission-store/tauri-mission-store'
import type { LayerCatalogMetadataEntry } from '../../src/features/layers/layer-catalog-types'
import {
  buildMissionReviewSnapshot,
  filterMissionReviewMarkers,
} from '../../src/features/mission-review/mission-review-model'

describe('mission review model', () => {
  it('distinguishes captured day names, explicit clearance and legacy area saves', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), devices: [], markers: [],
      breadcrumbCount: 0, drawings: [], gpxImports: [], layerMetadata: [],
      events: [
        createEvent('drawing_created', { name: 'Ridge', search_day_labels: ['Monday', 'Tuesday'] }),
        createEvent('drawing_updated', { name: 'Ridge', search_day_labels: [] }),
        createEvent('drawing_updated', { name: 'Ridge' }),
      ],
    })
    expect(snapshot.eventRows[0]?.description).toContain('Monday, Tuesday')
    expect(snapshot.eventRows[1]?.description).toContain('Search days cleared')
    expect(snapshot.eventRows[2]?.description).not.toContain('Search days')
  })

  it('keeps entered Irish Grid precision separate from stored ITM in the Marker Log [DON-429]', () => {
    const fromGrid = (reference: string): Marker => {
      const { lat, lon, irishGridE, irishGridN } = createMarkerDraftFromIrishGridReference(reference).coordinates
      return {
        ...createMarker(), id: reference, lat, lon, irish_grid_e: irishGridE, irish_grid_n: irishGridN,
        entered_irish_grid_ref: reference,
      }
    }
    const coarse = fromGrid('V 80 84')
    // At this grid line a round trip through WGS84 would floor the northing one metre lower.
    const boundary = fromGrid('V 83219 81074')
    const rows = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), events: [], devices: [],
      breadcrumbCount: 0, drawings: [], gpxImports: [], layerMetadata: [],
      markers: [
        fromGrid('V 80269 84392'), coarse, boundary,
        { ...boundary, id: 'legacy', entered_irish_grid_ref: null },
        { ...boundary, id: 'stale', entered_irish_grid_ref: 'V 83219 81075' },
        { ...boundary, id: 'offshore', lat: 50, irish_grid_e: 123, irish_grid_n: 456 },
      ],
    }).markerRows
    expect(rows[0]?.detailRows).toContainEqual({ label: 'ITM', value: '480245, 584452' })
    expect(rows.map(row => row.detailRows.find(detail => detail.label === 'Irish Grid')?.value))
      .toEqual(['V 80269 84392', 'V 80 84', 'V 83219 81074', 'V 83219 81073', 'V 83219 81073', 'Outside Ireland'])
    expect(rows[5]?.detailRows).toContainEqual({ label: 'ITM', value: '123, 456' })
    expect(rows[1]).toMatchObject({ lat: coarse.lat, lon: coarse.lon })
  })

  it('builds summary counts and readable audit rows', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('mission_created', {
          name: 'Review Mission',
        }),
        createEvent('marker_created', {
          marker_id: 'marker-1',
          marker_type: 'clue',
          name: 'Boot Print',
          updated_by: 'Ops Lead',
        }),
      ],
      markers: [createMarker()],
      devices: [createDevice()],
      breadcrumbCount: 1,
      drawings: [createDrawing()],
      gpxImports: [],
      layerMetadata: [] satisfies readonly LayerCatalogMetadataEntry[],
    })

    expect(snapshot.summary.layerCount).toBeGreaterThan(0)
    expect(snapshot.summary.featureCount).toBe(3)
    expect(snapshot.summary.markerCount).toBe(1)
    expect(snapshot.summary.drawingCount).toBe(1)
    expect(snapshot.summary.trackingDeviceCount).toBe(1)
    expect(snapshot.summary.breadcrumbCount).toBe(1)
    expect(snapshot.eventRows[0]?.title).toBe('Mission Created')
    expect(snapshot.eventRows[1]?.description).toContain('Boot Print')
    expect(snapshot.eventRows[1]?.description).toContain('Ops Lead')
    expect(snapshot.markerRows[0]?.detailRows.some((row) => row.label === 'Clue Type')).toBe(
      true,
    )
    expect(snapshot.markerRows[0]?.detailRows.some((row) => row.label === 'Updated By')).toBe(
      true,
    )
    expect(snapshot.markerRows[0]?.historyRows).toHaveLength(1)
    expect(snapshot.markerRows[0]?.lat).toBe(52.0599)
    expect(snapshot.markerRows[0]?.lon).toBe(-9.5045)
  })

  it('shows a helicopter Last Update separately from the time its change was saved [audit B6]', () => {
    const rows = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), markers: [], devices: [],
      breadcrumbCount: 0, drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
      events: [
        createEvent('helicopter_updated', { call_sign: 'Rescue 118', last_update: '2026-01-06T10:00:00.000Z' }),
        createEvent('helicopter_created', { call_sign: 'Rescue 115' }),
      ],
    }).eventRows
    const shown = new Date('2026-01-06T10:00:00.000Z').toLocaleString('en-IE', {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    })
    expect(rows.map((row) => row.description)).toEqual([
      `Helicopter saved as Rescue 118. Last Update: ${shown}.`,
      'Helicopter saved as Rescue 115.',
    ])
  })

  it.each(['2026-02-30T14:30:00Z', '2026-07-06T14:30:00', '2026-07-06', '14:30'])(
    'shows a historical helicopter time of %s as recorded and unverified, never as a guessed date [audit B6]',
    (recorded) => {
      const [row] = buildMissionReviewSnapshot({
        mission: createMission(), info: createStoreInfo(), markers: [], devices: [],
        breadcrumbCount: 0, drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
        // Earlier versions also used the entered Last Update as the event's own time.
        events: [{
          ...createEvent('helicopter_updated', { call_sign: 'Rescue 118', last_update: recorded }),
          timestamp: recorded,
        }],
      }).eventRows
      expect(row).toMatchObject({
        timestampDisplay: `${recorded} (unverified time)`,
        description: `Helicopter saved as Rescue 118. Last Update recorded as "${recorded}" (unverified: not a full, valid date and time with a time zone).`,
        rawDetails: { last_update: recorded },
      })
    },
  )

  it.each([
    [{ error_code: 'ARCHIVE_DISK_FULL' }, 'Archive failed. Free up disk space without deleting mission or archive files, then retry. (Code ARCHIVE_DISK_FULL)'],
    [{ error_code: 'ARCHIVE_CANCELLED' }, 'Archive failed. It was cancelled before it finished. (Code ARCHIVE_CANCELLED)'],
    [{ error_code: 'ARCHIVE_CREATE_INTERRUPTED' }, 'Archive failed. It was interrupted before it finished. (Code ARCHIVE_CREATE_INTERRUPTED)'],
    [{ error_code: 'ARCHIVE_CREATE_FAILED' }, 'Archive failed. No more detail was recorded. If it fails again, contact support with this code. (Code ARCHIVE_CREATE_FAILED)'],
    [{ error: 'ENOSPC' }, 'Archive failed: ENOSPC'],
    [{}, 'Archive failed. No reason was recorded.'],
  ])('says why an archive failed from the saved record %j [DON-476]', (details, description) => {
    const [row] = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), markers: [], devices: [],
      breadcrumbCount: 0, drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
      events: [createEvent('mission_archive_failed', details)],
    }).eventRows
    expect(row?.description).toBe(description)
  })

  it.each([
    ['mission_archive_lock_released', {}, 'Archive Lock Released', /checked and kept, and archiving can continue/],
    ['mission_archive_leftover_cleared', { custody_outcome: 'emptied' }, 'Cancelled Archive Cleared', /was cleared.*empty file stays/],
    ['mission_archive_leftover_cleared', { custody_outcome: 'source_absent' }, 'Cancelled Archive Cleared', /was already gone/],
    ['mission_archive_leftover_kept', { custody_outcome: 'changed' }, 'Cancelled Archive Copy Kept', /left in place/],
    ['mission_archive_leftover_failed', { error_code: 'ARCHIVE_CUSTODY_OPERATION_FAILED' }, 'Cancelled Archive Copy Not Cleared', /could not be cleared.*next time it starts/],
  ])('explains %s %j in plain words [DON-477]', (eventType, details, title, description) => {
    const [row] = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), markers: [], devices: [],
      breadcrumbCount: 0, drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
      events: [createEvent(eventType, details)],
    }).eventRows
    expect(row?.title).toBe(title)
    expect(row?.description).toMatch(description)
  })

  it.each([
    ['closed_edit_approved', {
      change: 'Rename a search day', lines: ['Search: Synthetic', 'label: Day 1 → Day one'], reason: 'Wrong name.',
      admin_name: 'Admin One', approvals: [{ admin_name: 'Admin One' }, { admin_name: 'Admin Two' }],
    }, 'Closed Search Change Approved', 'Rename a search day; label: Day 1 → Day one. Admins: Admin One and Admin Two (Wrong name.).'],
    ['mission_unlocked', { admin_name: 'Admin One', reason: 'Fix a marker', approvals: [{ admin_name: 'Admin One' }, { admin_name: 'Admin Two' }] },
      'Mission Unlocked', 'Mission unlocked for correction. Admin: Admin One and Admin Two (Fix a marker).'],
    ['mission_unlocked', { admin_name: 'Roster Name', reason: 'Older record' },
      'Mission Unlocked', 'Mission unlocked for correction. Admin: Roster Name (Older record).'],
    ['closed_edit_approved', {}, 'Closed Search Change Approved', 'Change to a closed search. Admins: not recorded.'],
  ])('names everyone who approved %s [DON-220]', (eventType, details, title, description) => {
    const [row] = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), markers: [], devices: [],
      breadcrumbCount: 0, drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
      events: [createEvent(eventType, details)],
    }).eventRows
    expect(row).toMatchObject({ title, description })
  })

  it('builds a valid snapshot with zero data', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.summary.markerCount).toBe(0)
    expect(snapshot.summary.drawingCount).toBe(0)
    expect(snapshot.summary.trackingDeviceCount).toBe(0)
    expect(snapshot.summary.breadcrumbCount).toBe(0)
    expect(snapshot.summary.eventCount).toBe(0)
    expect(snapshot.summary.gpxImportCount).toBe(0)
    expect(snapshot.markerRows).toHaveLength(0)
    expect(snapshot.eventRows).toHaveLength(0)
    expect(snapshot.layerRoot.children.length).toBeGreaterThan(0)
  })

  it('describes legacy delete event names as retained evidence retirement [DON-277]', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('marker_deleted', { marker_type: 'clue', name: 'Boot Print' }),
        createEvent('drawing_deleted', { drawing_type: 'line', name: 'Track Line' }),
        createEvent('gpx_import_deleted', { display_name: 'Team Route' }),
      ],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.eventRows.map((row) => `${row.title}: ${row.description}`)).toEqual([
      expect.stringMatching(/retired.*history retained/i),
      expect.stringMatching(/retired.*history retained/i),
      expect.stringMatching(/GPX Import Retired.*retired.*evidence retained/i),
    ])
  })

  it('does not say that undoing a damaged removal put breadcrumbs back [DON-220]', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(), info: createStoreInfo(), markers: [], devices: [], breadcrumbCount: 0, drawings: [], gpxImports: [], layerMetadata: [],
      events: [
        createEvent('breadcrumbs_restored', { removal_id: 'r', position_count: 3 }),
        createEvent('breadcrumbs_restored', { removal_id: 'r', position_count: null, damaged: true }),
      ],
    })
    expect(snapshot.eventRows.map((row) => row.description)).toEqual([
      '3 breadcrumbs put back on the map.', 'Damaged removal record cleared. It was hiding no breadcrumbs.',
    ])
  })

  it('distinguishes the automatic recovery hold from an operator pause in the audit trail [DON-283]', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('mission_paused', { status: 'paused' }),
        createEvent('mission_resumed', { status: 'active' }),
        createEvent('mission_paused', { status: 'paused', reason: 'recovery_hold' }),
        createEvent('mission_resumed', { status: 'active', reason: 'recovery_resume' }),
      ],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.eventRows.map((row) => row.description)).toEqual([
      'Mission paused.',
      'Mission resumed.',
      'Paused automatically after an unexpected shutdown, until the operator chose to resume.',
      'Resumed by the operator after an unexpected shutdown.',
    ])
  })

  it('says in plain words when a changed GPX copy gets its own track [audit B5]', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('gpx_import_file_separated', { file_name: 'Current.gpx', source_path: '/watch/Current.gpx' }),
        createEvent('gpx_import_source_reassigned', {
          display_name: 'Team1', source_path: '/watch/Team1.gpx', previous_source_path: '/watch/Current.gpx',
        }),
        createEvent('gpx_import_file_separated', {
          file_name: 'Current.gpx', source_path: '/watch/Current.gpx', joined_existing_track: true,
        }),
        createEvent('gpx_import_outing_cleared', { display_name: 'Team1' }),
      ],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.eventRows.map((row) => `${row.title}: ${row.description}`)).toEqual([
      'GPX File Left Shared Track: Current.gpx changed and no longer matches the file it shared a track with, so it now has its own track. Source: /watch/Current.gpx.',
      'GPX Track Kept With Other File: GPX track Team1 stays with the other file that shared it. Source: /watch/Team1.gpx. Changed file: /watch/Current.gpx.',
      'GPX File Left Shared Track: Current.gpx changed and no longer matches the file it shared a track with. It now matches another track already in the mission and shares that one. Source: /watch/Current.gpx.',
      'GPX Track Outing Removed: GPX track Team1 no longer has an outing, because the outing may belong to a different file that shared the track. Check the track and choose its outing again.',
    ])
  })

  it('names a GPX import that was stopped part way and settled [DON-350]', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('gpx_import_batch_interrupted', { completed_files: 37, failed_files: 63, total_files: 100 }),
        createEvent('gpx_import_batch_interrupted', {}),
      ],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.eventRows.map((row) => `${row.title}: ${row.description}`)).toEqual([
      'GPX Import Stopped: GPX import stopped part way: 37 of 100 files imported, 63 listed as import issues.',
      'GPX Import Stopped: GPX import stopped part way; its files were settled for review.',
    ])
  })

  it('says whose earlier positions were left out, how many and when [audit B13]', () => {
    const period = {
      traccar_device_id: '20', window_from: '2026-08-20T09:00:00.000Z', window_to: '2026-08-20T11:00:00.000Z',
    }
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [
        createEvent('participant_history_rows_left_out', { ...period, rejected_count: 3, usable_count: 0 }),
        createEvent('participant_history_rows_left_out', { ...period, rejected_count: 1, usable_count: 4 }),
        createEvent('participant_history_none_received', period),
      ],
      markers: [],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    const between = 'left out of the trail of device 20 between 2026-08-20T09:00:00.000Z and 2026-08-20T11:00:00.000Z.'
    expect(snapshot.eventRows.map((row) => row.description)).toEqual([
      `3 unusable rows ${between} The server sent no usable position for that period.`,
      `1 unusable row ${between}`,
      'The tracking server had no positions for device 20 from 2026-08-20T09:00:00.000Z to 2026-08-20T11:00:00.000Z.',
    ])
  })

  it('produces safe coordinate display for invalid lat/lon', () => {
    const snapshot = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [],
      markers: [{ ...createMarker(), lat: NaN, lon: Infinity }],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    })

    expect(snapshot.markerRows[0]?.coordinateDisplay).toBe('Invalid, Invalid')
    expect(snapshot.markerRows[0]?.detailRows).toContainEqual({ label: 'Irish Grid', value: 'Invalid' })
    expect(snapshot.markerRows[0]?.detailRows.find((r) => r.label === 'Latitude')?.value).toBe('Invalid')
  })

  it('filters marker rows by query and type', () => {
    const markerRows = buildMissionReviewSnapshot({
      mission: createMission(),
      info: createStoreInfo(),
      events: [],
      markers: [
        createMarker(),
        {
          ...createMarker(),
          id: 'marker-2',
          type: 'hazard',
          name: 'Loose Scree',
          description: 'Steep unstable slope',
          updated_by: null,
          coordinator_ids: null,
          attachment_path: null,
          hazard_type: 'terrain',
          clue_type: null,
        },
      ],
      devices: [],
      breadcrumbCount: 0,
      drawings: [],
      gpxImports: [],
      layerMetadata: [],
    }).markerRows

    expect(filterMissionReviewMarkers(markerRows, { query: 'boot', type: 'all' })).toHaveLength(1)
    expect(filterMissionReviewMarkers(markerRows, { query: '', type: 'hazard' })).toHaveLength(1)
    expect(filterMissionReviewMarkers(markerRows, { query: 'terrain', type: 'hazard' })).toHaveLength(1)
  })
})

function createMission(): Mission {
  return {
    id: 'mission-1',
    name: 'Review Mission',
    status: 'finished',
    start_time: '2026-04-10T08:00:00.000Z',
    pause_time: null,
    finish_time: '2026-04-10T12:00:00.000Z',
    paused_seconds: 300,
    notes: 'Search completed successfully.',
    schema_version: 1,
  }
}

function createStoreInfo(): MissionStoreInfo {
  return {
    schema_version: 1,
    database_path: '/tmp/mission-store.sqlite',
    backup_path: '/tmp/mission-store.backup.sqlite',
  }
}

function createEvent(eventType: string, details: Record<string, unknown>): MissionEvent {
  return {
    id: `event-${eventType}`,
    mission_id: 'mission-1',
    event_type: eventType,
    timestamp: '2026-04-10T09:00:00.000Z',
    details_json: JSON.stringify(details),
  }
}

function createMarker(): Marker {
  return {
    id: 'marker-1',
    mission_id: 'mission-1',
    type: 'clue',
    name: 'Boot Print',
    description: 'Distinct tread pattern',
    lat: 52.0599,
    lon: -9.5045,
    irish_grid_e: 496584,
    irish_grid_n: 591256,
    created_at: '2026-04-10T09:15:00.000Z',
    updated_at: '2026-04-10T09:20:00.000Z',
    display_order: 1,
    subject_category: 'Walker',
    clue_type: 'footwear',
    confidence: 0.8,
    found_by: 'Team Alpha',
    hazard_type: null,
    severity: null,
    condition: null,
    treatment: null,
    evacuation_priority: null,
    updated_by: 'Ops Lead',
    coordinator_ids: 'Coord 1, Coord 2',
    attachment_path: '/tmp/missions/mission-1/attachments/boot-print.jpg',
  }
}

function createDevice(): Device {
  return {
    id: 'device-1',
    mission_id: 'mission-1',
    device_id: 'alpha',
    name: 'Alpha Team',
    color: '#38bdf8',
    last_seen: '2026-04-10T10:00:00.000Z',
    status: 'online',
  }
}

function createDrawing(): Drawing {
  return {
    id: 'drawing-1',
    mission_id: 'mission-1',
    type: 'line',
    name: 'Track Line',
    description: null,
    color: '#38bdf8',
    width: 2,
    distance_m: 1200,
    temporary_measure: false,
    label: null,
    display_order: 1,
    geometry_json: '{"type":"LineString","coordinates":[[-9.5,52.0],[-9.4,52.1]]}',
    metadata_json: null,
    created_at: '2026-04-10T09:30:00.000Z',
    updated_at: '2026-04-10T09:35:00.000Z',
  }
}
