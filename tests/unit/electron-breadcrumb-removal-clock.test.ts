import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { createRemovalEventId, enableBreadcrumbRemovalDisplay, replayRemovalLimitations } = require('../../electron/breadcrumb-removals.cjs')
const { createMissionReplayMapReader } = require('../../electron/mission-replay-map-reader.cjs')
const { normalizeReplayWorkerQuery } = require('../../electron/mission-replay-query.cjs')
const { runMissionReplayInWorker } = require('../../electron/mission-replay-runner.cjs')

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- exercises the untyped CommonJS store boundary
type Any = any

const START = Date.parse('2026-12-01T08:00:00.000Z')
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString()
const directories: string[] = []

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/** A closed store with one mission. An upgraded store never received the Replay index. */
async function createStore(upgraded: boolean) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-crumb-clock-'))
  directories.push(userDataPath)
  const store = createElectronMissionStore({ userDataPath })
  const { id: missionId } = await store.createMission({ name: 'Synthetic', start_time: at(0) })
  const databasePath = (await store.info()).database_path as string
  await store.prepareClose()
  store.close()
  const db = new Database(databasePath)
  if (upgraded) db.exec('DROP INDEX idx_mission_events_replay')
  // Before every clock used below, so only the events written by a test count.
  db.prepare("UPDATE mission_events SET timestamp = ? WHERE event_type <> 'mission_created'").run(at(-1))
  return { db, databasePath, missionId }
}

/** Adds events in the order given, each with the time the laptop clock then showed. */
function append(db: Any, missionId: string, events: readonly { readonly type: string; readonly second: number; readonly removal?: string }[]) {
  const insert = db.prepare('INSERT INTO mission_events (id, mission_id, event_type, timestamp, details_json) VALUES (?, ?, ?, ?, ?)')
  db.transaction(() => {
    for (const [index, { type, second, removal }] of events.entries()) {
      const id = removal === undefined ? `plain-${db.prepare('SELECT MAX(rowid) FROM mission_events').pluck().get()}-${index}` : createRemovalEventId(missionId)
      insert.run(id, missionId, type, at(second), JSON.stringify(removal === undefined ? {} : { removal_id: removal }))
    }
  })()
}

const removed = (removal: string, second: number) => ({ type: 'breadcrumbs_removed', second, removal })
const restored = (removal: string, second: number) => ({ type: 'breadcrumbs_restored', second, removal })
const plain = (second: number) => ({ type: 'device_updated', second })
const typedStart = (second: number) => ({ type: 'mission_created', second })

/** The rule itself, worked out the slow way: changes saved after the clock had already shown a later time. */
function countReversals(db: Any, missionId: string): number {
  const events = db.prepare('SELECT event_type, timestamp FROM mission_events WHERE mission_id = ? ORDER BY rowid').all(missionId)
  return events.filter((event: Any, index: number) => /^breadcrumbs_(removed|restored)$/u.test(event.event_type) &&
    events.slice(0, index).some((earlier: Any) => earlier.event_type !== 'mission_created' && earlier.timestamp > event.timestamp)).length
}

/** What Replay says about the clock on one new connection, given what an earlier reader learned. */
function seek(databasePath: string, missionId: string, second: number, clock: Any = new Map()) {
  const db = new Database(databasePath, { readonly: true })
  let rows = 0
  const prepare = db.prepare.bind(db)
  // Counts the log rows each query walks, unless it names them by identity.
  db.prepare = (sql: string) => {
    const statement = prepare(sql)
    if (!/FROM mission_events/u.test(sql) || /\bid >= |WHERE rowid = \?/u.test(sql)) return statement
    const get = statement.get.bind(statement)
    statement.get = (...values: unknown[]) => {
      const bounds = values.filter(value => typeof value === 'number')
      const [from, to] = bounds.length > 1 ? bounds : [Number.MIN_SAFE_INTEGER, bounds[0]]
      if (to !== undefined) rows += Number(prepare('SELECT COUNT(*) FROM mission_events WHERE rowid >= ? AND rowid < ?').pluck().get(from, to))
      return get(...values)
    }
    return statement
  }
  try {
    enableBreadcrumbRemovalDisplay(db, clock)
    const warning = replayRemovalLimitations(db, { missionId, selectedTime: at(second) })
      .find((row: Any) => row.code === 'breadcrumb_removal_clock_put_back')
    return { reversals: Number(warning?.count ?? 0), rows }
  } finally { db.close() }
}

describe.each([['upgraded store', true], ['new store', false]])('Replay clock check on an %s', (_name, upgraded) => {
  it('reads the log at most once across repeated seeks with many removals and undos', async () => {
    const { db, databasePath, missionId } = await createStore(upgraded)
    for (let change = 0; change < 20; change += 1) {
      const filler = (from: number) => Array.from({ length: 250 }, (_, index) => plain(from + index))
      const base = change * 1_000
      append(db, missionId, [...filler(base), removed(`r${change}`, base + 300), ...filler(base + 400), restored(`r${change}`, base + 700)])
    }
    const total = db.prepare('SELECT COUNT(*) FROM mission_events').pluck().get()
    db.close()
    const clock = new Map()
    let rows = 0
    for (let second = 0; second < 6; second += 1) rows += seek(databasePath, missionId, 20_000 + second, clock).rows
    expect(total).toBeGreaterThan(10_000)
    expect(rows).toBeLessThanOrEqual(total)
    expect(seek(databasePath, missionId, 21_000, clock)).toEqual({ reversals: 0, rows: 0 })
  })

  it('gives the slow rule\'s answer for any clock history, learned at once or as changes arrive', async () => {
    const { db, databasePath, missionId } = await createStore(upgraded)
    const clock = new Map()
    let state = 7
    const random = (limit: number) => { state = (state * 48_271) % 2_147_483_647; return state % limit }
    let seen = 0
    for (let step = 0; step < 60; step += 1) {
      const events = [plain(random(500) + step * 20), typedStart(90_000), plain(random(500) + step * 20)]
      const kept = random(3) === 0 ? [] : [removed(`r${step}`, random(500) + step * 20)]
      append(db, missionId, [...events, ...kept, ...(kept.length && random(2) ? [restored(`r${step}`, random(500) + step * 20)] : [])])
      const expected = countReversals(db, missionId)
      expect(seek(databasePath, missionId, 50_000, clock).reversals).toBe(expected)
      expect(seek(databasePath, missionId, 50_000).reversals).toBe(expected)
      seen = Math.max(seen, expected)
    }
    expect(seen).toBeGreaterThan(5)
    db.close()
  })

  it('checks again when cleanup has taken away the clock reading it relied on', async () => {
    const { db, databasePath, missionId } = await createStore(upgraded)
    append(db, missionId, [plain(900), plain(200), removed('r', 500)])
    const clock = new Map()
    expect(seek(databasePath, missionId, 1_000, clock).reversals).toBe(1)
    db.prepare('DELETE FROM mission_events WHERE timestamp = ?').run(at(900))
    expect(seek(databasePath, missionId, 1_000, clock).reversals).toBe(0)
    db.close()
  })

  it('does not trust what it learned from a later copy of the same mission', async () => {
    const { db, databasePath, missionId } = await createStore(upgraded)
    append(db, missionId, [plain(100), plain(900), removed('r', 500)])
    const earlier = `${databasePath}.earlier`
    db.prepare('VACUUM INTO ?').run(earlier)
    // The later copy was cleaned and then carried on, as a second archive of one mission is.
    db.prepare('DELETE FROM mission_events WHERE timestamp = ?').run(at(900))
    append(db, missionId, [plain(1_000)])
    const clock = new Map()
    expect(seek(databasePath, missionId, 2_000, clock).reversals).toBe(0)
    expect(seek(earlier, missionId, 2_000, clock).reversals).toBe(1)
    db.close()
  })

  it('carries the check between real Replay workers, from a page or from the map', async () => {
    for (const first of ['page', 'map']) {
      const { db, databasePath, missionId } = await createStore(upgraded)
      append(db, missionId, [plain(900), removed('r', 500), restored('r', 600)])
      db.close()
      const given: Any[] = []
      const createWorker = (file: string) => (options: Any) => {
        given.push(options.workerData.removalClock)
        return new Worker(path.join(process.cwd(), 'electron', file), options)
      }
      const query = (second: number) => ({ missionId, selectedTime: at(second), trackLimit: 10, objectLimit: 10 })
      const warned = (state: Any) => state.limitations.filter((row: Any) => row.code === 'breadcrumb_removal_clock_put_back').map((row: Any) => row.count)
      const page = async (second: number) => warned(await runMissionReplayInWorker({
        databasePath, kind: 'state', query: query(second), createWorker: createWorker('mission-replay-worker.cjs') }))
      const map = async (second: number) => {
        const reader = createMissionReplayMapReader({ databasePath, missionId, createWorker: createWorker('mission-replay-map-worker.cjs') })
        try { return warned(await reader.read({ kind: 'state', query: normalizeReplayWorkerQuery(query(second), 'state') })) } finally { reader.retire(); await reader.workerExited }
      }
      expect(await (first === 'page' ? page : map)(1_000)).toEqual([2])
      expect(await page(1_001)).toEqual([2])
      expect(await map(1_002)).toEqual([2])
      expect(given[0]).toBeUndefined()
      // Everything a later worker needs arrives with it, so it walks no log of its own.
      for (const clock of given.slice(1)) expect(seek(databasePath, missionId, 1_003, clock)).toEqual({ reversals: 2, rows: 0 })
    }
  })
})
