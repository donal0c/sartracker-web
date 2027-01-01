// @vitest-environment node
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { it, expect, vi } from 'vitest'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs')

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
    await expect(store.upsertMarker({ ...input, id: clue.id, received_day_id: t.id, expected_day: m.id }))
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
    const db = new Database(join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      const versions = db.prepare("SELECT json_extract(state_json,'$.received_day_id') AS day, recorded_at FROM mission_object_versions WHERE object_type='marker' ORDER BY version_sequence").all()
      expect(versions).toEqual([{ day: m.id, recorded_at: entered }, ...Array(2).fill({ day: t.id, recorded_at: '2026-03-17T08:30:00.000Z' })])
      expect(db.prepare('SELECT id FROM search_areas').all()).toEqual([{ id: drawing.id }])
      expect(db.prepare("SELECT json_extract(details_json,'$.received_day_label') FROM mission_events WHERE event_type IN ('marker_created','marker_updated') ORDER BY rowid").pluck().all()).toEqual(['Monday','Tuesday','Tuesday'])
    } finally { db.close() }
  } finally {
    vi.useRealTimers()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
