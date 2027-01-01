// @vitest-environment node
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { it, expect, vi } from 'vitest'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { buildMarkerSaveInput, changeMarkerDraftType, createMarkerDraftFromMarker } from '../../src/features/markers/marker-draft'

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs')

it.each(['hazard', 'ipp_lkp', 'casualty'] as const)('converts %s to a dated clue and back without losing history or accepting stale edits', async type => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'day-transition-'))
  const store = createElectronMissionStore({ userDataPath }) as MissionStore & { close(): void }
  try {
    const start_time = '2026-03-16T08:00:00Z'
    const { id: missionId } = await store.createMission({ name: 'Training', start_time })
    const day = await store.createOuting!({ mission_id: missionId, label: 'Monday', started_at: start_time })
    const saved = await store.upsertMarker({ mission_id: missionId, type, name: 'Point', lat: 52, lon: -9,
      irish_grid_e: 483194, irish_grid_n: 581135, display_order: 0, condition: 'Stable', evacuation_priority: 'Priority 2' })
    const [opened] = await store.listMarkers(missionId)
    const before = createMarkerDraftFromMarker(opened!)
    const convert = buildMarkerSaveInput({ missionId, displayOrder: 0,
      draft: { ...changeMarkerDraftType(before, 'clue'), receivedDay: day.id } })
    const clue = await store.upsertMarker(convert)
    expect(clue).toMatchObject({ type: 'clue', received_day_id: day.id, created_at: saved.created_at })
    const leave = buildMarkerSaveInput({ missionId, displayOrder: 0,
      draft: { ...changeMarkerDraftType(createMarkerDraftFromMarker(clue), type), condition: 'Stable', evacuationPriority: 'Priority 2' } })
    expect(leave.received_day_id).toBeUndefined()
    const reverted = await store.upsertMarker(leave)
    expect(reverted).toMatchObject({ type, received_day_id: null, created_at: saved.created_at })
    await expect(store.upsertMarker(convert)).rejects.toThrow(/changed/i)
    await store.upsertMarker({ ...convert, expected_day_revision: reverted.day_revision! })
    await expect(store.upsertMarker(leave)).rejects.toThrow(/changed/i)
    const db = new Database(join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      expect(db.prepare("SELECT json_extract(state_json,'$.received_day_id') FROM mission_object_versions WHERE object_type='marker' ORDER BY version_sequence").pluck().all()).toEqual([null, day.id, null, day.id])
    } finally { db.close() }
  } finally {
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it('refuses to overwrite or silently clear corrupt historical links and explains how to proceed', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'day-corrupt-'))
  const store = createElectronMissionStore({ userDataPath }) as MissionStore & { close(): void }
  try {
    const { id: mission_id } = await store.createMission({ name: 'Training', start_time: '2026-03-16T08:00:00Z' })
    const point = { mission_id, name: 'Print', type: 'clue' as const, lat: 52, lon: -9,
      irish_grid_e: 483194, irish_grid_n: 581135, display_order: 0 }
    const polygon = { mission_id, name: 'Ridge', type: 'search_area' as const, display_order: 1,
      geometry_json: '{"type":"Polygon","coordinates":[[[-9,52],[-9.1,52],[-9.1,52.1],[-9,52]]]}' }
    const marker = await store.upsertMarker(point)
    const drawing = await store.upsertDrawing(polygon)
    const db = new Database(join(userDataPath, 'mission-store.sqlite'))
    try {
      db.prepare("UPDATE markers SET received_day_id='missing' WHERE id=?").run(marker.id)
      db.prepare("UPDATE drawings SET search_day_ids_json='broken' WHERE id=?").run(drawing.id)
      const problem = /invalid.*Mission.*Outings.*support/i
      await expect(store.upsertMarker({ ...point, id: marker.id, name: 'Edit' })).rejects.toThrow(problem)
      await expect(store.upsertMarker({ ...point, id: marker.id, type: 'hazard', expected_day_revision: marker.day_revision! })).rejects.toThrow(problem)
      await expect(store.upsertDrawing({ ...polygon, id: drawing.id, name: 'Edit' })).rejects.toThrow(problem)
      await expect(store.upsertDrawing({ ...polygon, id: drawing.id, expected_day: 'broken',
        expected_day_revision: drawing.day_revision!, search_day_ids_json: null })).rejects.toThrow(problem)
      expect(await store.listMarkers(mission_id)).toMatchObject([{ name: 'Print', received_day_id: 'missing' }])
      expect(await store.listDrawings(mission_id)).toMatchObject([{ name: 'Ridge', search_day_ids_json: 'broken' }])
    } finally { db.close() }
  } finally {
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it('keeps Tuesday entry, corrects the received day, validates associations and retains one reused area [DON-100]', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'day-items-'))
  const store = createElectronMissionStore({ userDataPath }) as MissionStore & { close(): void }
  const entered = '2026-03-17T09:00:00.000Z'
  try {
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(entered))
    const { id: mission_id } = await store.createMission({ name: 'Training', start_time: '2026-03-16T08:00:00Z' })
    const m = await store.createOuting!({ mission_id, label: 'Monday', started_at: '2026-03-16T08:00:00Z' })
    await store.endOuting!({ mission_id, outing_id: m.id, ended_at: '2026-03-16T18:00:00Z' })
    const t = await store.createOuting!({ mission_id, label: 'Tuesday', started_at: '2026-03-17T08:00:00Z' })
    const input = { mission_id, type: 'clue' as const, name: 'Boot', lat: 52, lon: -9,
      irish_grid_e: 483194, irish_grid_n: 581135, display_order: 0 }
    const clue = await store.upsertMarker({ ...input, received_day_id: m.id })
    expect(clue).toMatchObject({ received_day_id: m.id, created_at: entered })
    vi.setSystemTime(new Date('2026-03-17T08:30:00Z'))
    await expect(store.upsertMarker({ ...input, id: clue.id, received_day_id: t.id, expected_day: m.id, expected_day_revision: clue.day_revision! }))
      .resolves.toMatchObject({ created_at: entered, received_day_id: t.id })
    await expect(store.upsertMarker({ ...input, id: clue.id, received_day_id: null, expected_day: m.id }))
      .rejects.toThrow(/changed/i)
    await expect(store.upsertMarker({ ...input, id: clue.id, name: 'Boot print' })).resolves.toMatchObject({ received_day_id: t.id })
    await expect(store.upsertMarker({ ...input, received_day_id: 'other' })).rejects.toThrow(/mission/i)
    await expect(store.upsertMarker({ ...input, type: 'hazard', received_day_id: m.id })).rejects.toThrow(/day/i)
    const area = { mission_id, type: 'search_area' as const, name: 'Ridge', display_order: 1,
      geometry_json: '{"type":"Polygon","coordinates":[[[-9,52],[-9.1,52],[-9.1,52.1],[-9,52]]]}' }
    const ids = JSON.stringify([m.id, t.id])
    const drawing = await store.upsertDrawing({ ...area, search_day_ids_json: ids })
    await expect(store.upsertDrawing({ ...area, id: drawing.id, name: 'North ridge' })).resolves.toMatchObject({ search_day_ids_json: ids })
    await expect(store.upsertDrawing({ ...area, search_day_ids_json: '["other"]' })).rejects.toThrow(/mission/i)
    expect(await store.listDrawings(mission_id)).toHaveLength(1)
    const [opened] = await store.listDrawings(mission_id)
    const monday = JSON.stringify([m.id])
    const correction = { ...area, id: drawing.id, expected_day: ids, expected_day_revision: opened!.day_revision!, search_day_ids_json: monday }
    const changed = await store.upsertDrawing(correction)
    expect(changed).toMatchObject({ id: drawing.id, created_at: drawing.created_at, search_day_ids_json: monday })
    await expect(store.upsertDrawing({ ...correction, search_day_ids_json: null })).rejects.toThrow(/changed/i)
    const restored = await store.upsertDrawing({ ...correction, expected_day: monday, expected_day_revision: changed.day_revision!, search_day_ids_json: ids })
    expect(restored).toMatchObject({ search_day_ids_json: ids, updated_at: changed.updated_at })
    await expect(store.upsertDrawing(correction)).rejects.toThrow(/changed/i)
    expect(await store.listDrawings(mission_id)).toEqual([restored])
    const db = new Database(join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      const versions = db.prepare("SELECT json_extract(state_json,'$.received_day_id') AS day, recorded_at FROM mission_object_versions WHERE object_type='marker' ORDER BY version_sequence").all()
      expect(versions).toEqual([{ day: m.id, recorded_at: entered }, ...Array(2).fill({ day: t.id, recorded_at: '2026-03-17T08:30:00.000Z' })])
      expect(db.prepare('SELECT id FROM search_areas').all()).toEqual([{ id: drawing.id }])
      expect(db.prepare("SELECT json_extract(details_json,'$.search_day_labels') FROM mission_events WHERE event_type IN ('drawing_created','drawing_updated') ORDER BY rowid").pluck().all()).toEqual(['["Monday","Tuesday"]','["Monday","Tuesday"]','["Monday"]','["Monday","Tuesday"]'])
      expect(db.prepare("SELECT json_extract(details_json,'$.received_day_label') FROM mission_events WHERE event_type IN ('marker_created','marker_updated') ORDER BY rowid").pluck().all()).toEqual(['Monday','Tuesday','Tuesday'])
    } finally { db.close() }
  } finally {
    vi.useRealTimers()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
