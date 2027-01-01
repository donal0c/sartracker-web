import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const paths: string[] = []
const stores = new Set<MissionStore & { close(): void }>()
const monday = '2026-03-16T08:00:00.000Z'
const pause = '2026-03-16T18:00:00.000Z'
const tuesday = '2026-03-17T08:00:00.000Z'

/** Re-open the synthetic store to exercise the durable pause identity. */
async function open(path?: string) {
  const userDataPath = path ?? await mkdtemp(join(tmpdir(), 'search-days-'))
  if (!path) paths.push(userDataPath)
  const store = createElectronMissionStore({ userDataPath }) as MissionStore & { close(): void }
  stores.add(store)
  return store
}

afterEach(async () => {
  vi.useRealTimers()
  for (const store of stores) store.close()
  stores.clear()
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true })
})

/** Pause an explicitly named first day. */
async function pausedDay() {
  const store = await open()
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(pause))
  const { id } = await store.createMission({ name: 'Training', start_time: monday, first_day: 'Monday' })
  const paused = await store.pauseMission(id)
  const [first] = await store.listOutings!(id)
  expect(first).toMatchObject({ label: 'Monday', started_at: monday, ended_at: null })
  vi.setSystemTime(new Date(tuesday))
  return { store, id, first: first!, choice: { label: 'Tuesday', pauseEventId: paused.pause_event_id!, previous: first! } }
}

it('ends Monday at the pause and resumes Tuesday after restart with an unassigned night and auditable actions', async () => {
  const { store, id, choice } = await pausedDay()
  store.close()
  stores.delete(store)
  const next = await open(paths[0])
  const recovered = await next.resumeRecoveredMission(id)
  expect(recovered).toMatchObject({ status: 'paused', pause_event_id: choice.pauseEventId })
  const result = await next.resumeMission(id, choice)
  expect(result).toMatchObject({ status: 'active', paused_seconds: 14 * 3600 })
  expect(await next.listOutings!(id)).toMatchObject([
    { label: 'Monday', started_at: monday, ended_at: pause }, { label: 'Tuesday', started_at: tuesday, ended_at: null },
  ])
  const db = new Database(join(paths[0]!, 'mission-store.sqlite'), { readonly: true })
  try {
    const audit = db.prepare("SELECT event_type, timestamp FROM mission_events WHERE event_type IN ('outing_ended','outing_started','mission_resumed') ORDER BY rowid").all()
    expect(audit.slice(-3)).toEqual(['outing_ended', 'outing_started', 'mission_resumed'].map(event_type => ({ event_type, timestamp: tuesday })))
  } finally { db.close() }
  await expect(next.resumeMission(id, choice)).rejects.toThrow()
})

it('rolls back both outing changes and their audit if the final resume fails', async () => {
  const { store, id, first, choice } = await pausedDay()
  const db = new Database(join(paths[0]!, 'mission-store.sqlite'))
  try {
    db.exec("CREATE TRIGGER reject_resume BEFORE INSERT ON mission_events WHEN NEW.event_type='mission_resumed' BEGIN SELECT RAISE(ABORT, 'no room'); END")
    await expect(store.resumeMission(id, choice)).rejects.toThrow(/no room/u)
    expect(await store.listOutings!(id)).toEqual([first])
    expect(await store.getRecoverableMission()).toMatchObject({ status: 'paused', pause_time: pause })
    expect(db.prepare("SELECT id FROM mission_events WHERE event_type='outing_ended'").all()).toEqual([])
    db.exec('DROP TRIGGER reject_resume')
    await store.resumeMission(id)
    expect(await store.listOutings!(id)).toEqual([first])
  } finally { db.close() }
})

it('rejects a reversed clock, stale same-time pause and changed outing', async () => {
  const { store, id, first, choice } = await pausedDay()
  vi.setSystemTime(new Date(monday))
  await expect(store.resumeMission(id, choice)).rejects.toThrow(/clock|pause/iu)
  vi.setSystemTime(new Date(pause))
  await store.resumeMission(id)
  const again = await store.pauseMission(id)
  vi.setSystemTime(new Date(tuesday))
  await expect(store.resumeMission(id, choice)).rejects.toThrow(/changed/iu)
  await store.renameOuting!({ mission_id: id, outing_id: first.id, label: 'Other' })
  await expect(store.resumeMission(id, { ...choice, pauseEventId: again.pause_event_id! })).rejects.toThrow(/changed/iu)
  expect(await store.getRecoverableMission()).toMatchObject({ status: 'paused' })
})

it('preserves search passes crossing the pause and offers an unchanged resume', async () => {
  const { store, id, first, choice } = await pausedDay()
  const area = await store.upsertSearchArea!({
    mission_id: id, name: 'Alpha', status: 'active', updated_by: 'Coordinator',
    geometry_json: '{"type":"Polygon","coordinates":[]}',
  })
  const assignment = await store.upsertSearchAssignment!({
    mission_id: id, search_area_id: area.id, outing_id: first.id,
    team_id: 'team-1', participant_ids: [], updated_by: 'Coordinator',
  })
  await store.upsertSearchPass!({
    mission_id: id, search_area_id: area.id, assignment_id: assignment.id,
    started_at: monday, ended_at: tuesday, outcome: 'partial', coordinator_name: 'Coordinator',
    participant_ids: [], clue_ids: [], track_evidence_ids: [],
  })
  await expect(store.resumeMission(id, choice)).rejects.toThrow(/outside its outing/iu)
  expect(await store.listOutings!(id)).toEqual([first])
  await expect(store.resumeMission(id)).resolves.toMatchObject({ status: 'active' })
})

it('never creates a partial mission or invents a legacy day', async () => {
  const store = await open()
  await expect(store.createMission({ name: 'Bad', first_day: ' ' })).rejects.toThrow()
  expect(await store.listMissions()).toEqual([])
  const { id } = await store.createMission({ name: 'Legacy', start_time: monday })
  const paused = await store.pauseMission(id)
  await store.resumeMission(id, { label: 'Tuesday', pauseEventId: paused.pause_event_id!, previous: null })
  expect(await store.listOutings!(id)).toMatchObject([{ label: 'Tuesday' }])
})
