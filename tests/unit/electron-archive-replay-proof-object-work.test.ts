import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')
type ReplayDatabase = InstanceType<typeof Database>
type ReplayInput = Readonly<Record<string, unknown>> & { readonly versionOrder?: symbol }
type ReplayObject = { readonly object_id: string; readonly version_sequence: number }
type ReplayPage = {
  readonly objects: readonly ReplayObject[]
  readonly totalObjectCount: number
  readonly nextObjectCursor: string | null
}
type ObjectIndex = Readonly<Record<string, unknown>>

const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { readonly userDataPath: string }): { close(): void }
}
const { computeMissionReplaySemanticProof } = require('../../electron/archive-replay-proof.cjs') as {
  computeMissionReplaySemanticProof(db: ReplayDatabase, input: ReplayInput): {
    readonly sample_count: number
    readonly samples: readonly {
      readonly semantic_sha256: string
      readonly sampled_object_count: number
      readonly total_object_count: number
    }[]
  }
}
const {
  EARLIER_RECORDED_TIME_ORDER, createReplayObjectIndex, readMissionReplayObjectChunk, readMissionReplayState,
} = require('../../electron/mission-replay-query.cjs') as {
  readonly EARLIER_RECORDED_TIME_ORDER: symbol
  createReplayObjectIndex(): ObjectIndex
  readMissionReplayState(
    db: ReplayDatabase, input: ReplayInput, archiveDirectory?: string, index?: ObjectIndex,
  ): ReplayPage & { readonly replayGeneration: number }
  readMissionReplayObjectChunk(
    db: ReplayDatabase, input: ReplayInput, archiveDirectory?: string, index?: ObjectIndex,
  ): ReplayPage
}

const REQUEST_EVENT_ID = '33333333-3333-4333-8333-333333333333'
const AFTER_FINISH = '2026-08-29T13:00:00.000Z'
const ORDERS = [
  { name: 'the order Replay shows', versionOrder: undefined },
  { name: 'the earlier recorded-time order', versionOrder: EARLIER_RECORDED_TIME_ORDER },
] as const
const directories = new Set<string>()
const databases = new Set<ReplayDatabase>()

afterEach(() => {
  for (const db of databases) db.close()
  databases.clear()
  for (const directory of directories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
  directories.clear()
})

/**
 * Builds a finished mission whose objects each have three saves. The last save
 * has an earlier recorded time, as after a laptop clock correction, so the two
 * version orders pick different winners. Executed SQL is reported to onSql.
 */
function createFixture(objectCount: number, onSql: (sql: string) => void = () => undefined): ReplayDatabase {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-replay-object-work-'))
  directories.add(userDataPath)
  createElectronMissionStore({ userDataPath }).close()
  const db = new Database(path.join(userDataPath, 'mission-store.sqlite'), {
    verbose: (sql?: unknown) => onSql(String(sql)),
  })
  databases.add(db)
  db.prepare(`INSERT INTO missions (
    id, name, status, start_time, finish_time, paused_seconds, schema_version
  ) VALUES ('mission-a', 'Mission A', 'finished', '2026-08-29T10:00:00.000Z',
    '2026-08-29T12:00:00.000Z', 0, 13)`).run()
  const insert = db.prepare(`INSERT INTO mission_object_versions (
    id, mission_id, object_type, object_id, version_sequence, operation,
    effective_at, recorded_at, completeness, state_json
  ) VALUES (?, 'mission-a', ?, ?, ?, ?, ?, ?, 'complete', ?)`)
  const recordedAt = ['2026-08-29T10:10:00.000Z', '2026-08-29T11:30:00.000Z', '2026-08-29T11:20:00.000Z']
  db.transaction(() => {
    for (let version = 1; version <= 3; version += 1) {
      for (let index = 0; index < objectCount; index += 1) {
        const type = index % 2 === 0 ? 'marker' : 'drawing'
        const at = recordedAt[version - 1]!
        insert.run(`version-${index}-${version}`, type, `object-${index}`, version,
          version === 1 ? 'created' : 'updated', at, at,
          JSON.stringify({ id: `object-${index}`, type: 'clue', save: version }))
      }
    }
  })()
  db.prepare(`INSERT INTO mission_events (
    rowid, id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
  ) VALUES (42, ?, 'mission-a', 'mission_finalize_requested', '2026-08-29T14:00:00.000Z', '{}',
    '2026-08-29T14:00:00.000Z', 'complete')`).run(REQUEST_EVENT_ID)
  db.prepare(`INSERT INTO mission_replay_generations (mission_id, generation)
    VALUES ('mission-a', 1) ON CONFLICT(mission_id) DO UPDATE SET generation = 1`).run()
  return db
}

/** Computes the archive proof for one version order. */
function prove(db: ReplayDatabase, versionOrder: symbol | undefined) {
  return computeMissionReplaySemanticProof(db, {
    missionId: 'mission-a', requestEventId: REQUEST_EVENT_ID, archiveKind: 'finalized', versionOrder,
  })
}

/** Counts proof statements by whether they walk the object history or look up one page by row identity. */
function countObjectStatements(objectCount: number, versionOrder: symbol | undefined) {
  const statements: string[] = []
  const db = createFixture(objectCount, (sql) => statements.push(sql))
  statements.length = 0
  const proof = prove(db, versionOrder)
  const objectStatements = statements.filter((sql) => sql.includes('mission_object_versions'))
  return {
    proof,
    ranked: objectStatements.filter((sql) => sql.includes('ROW_NUMBER()')).length,
    historyReads: objectStatements.filter((sql) => !sql.includes('rowid IN (')).length,
  }
}

/** Reads every object page for one time, optionally sharing one index between pages. */
function readAllObjects(db: ReplayDatabase, versionOrder: symbol | undefined, index?: ObjectIndex) {
  const input = { missionId: 'mission-a', selectedTime: AFTER_FINISH, trackLimit: 1, objectLimit: 32, versionOrder }
  const state = readMissionReplayState(db, input, undefined, index)
  const pages: ReplayPage[] = [state]
  let objectCursor = state.nextObjectCursor
  while (objectCursor !== null) {
    const page = readMissionReplayObjectChunk(
      db, { ...input, objectCursor, replayGeneration: state.replayGeneration }, undefined, index,
    )
    pages.push(page)
    objectCursor = page.nextObjectCursor
  }
  return pages
}

describe('archive replay proof object work [DON-526]', () => {
  it.each(ORDERS)('reads the object history a fixed number of times per sample in $name', ({ versionOrder }) => {
    const few = countObjectStatements(20, versionOrder)
    const many = countObjectStatements(330, versionOrder)

    expect(many.proof.samples.at(-1)!.sampled_object_count).toBe(330)
    expect(many.ranked).toBe(many.proof.sample_count)
    expect(many.historyReads).toBe(few.historyReads)
  })

  it('keeps the exact digests computed before the object history was indexed', () => {
    const db = createFixture(129)
    expect(ORDERS.map(({ versionOrder }) =>
      prove(db, versionOrder).samples.map((sample) => sample.semantic_sha256))).toEqual([
      [
        '40ea2e4b53551e8b864c13840df9d7a1ea6c34b163a1e051a0792d3a2383be02',
        'e547fa0bdcf5adeb510ae9fb886ac5d87ade5b84ca98111c7c09c53ad0c48765',
        'fca42152bf38ff68a02ac9077c084c1efb691ef2faa7abf5d6069d473020a1d4',
        '187b1704fe2633801290fec9263630486c676b263683baffd0c79cda5666fc80',
        '53f74011cfb3b023ca363c993bb2f5083a518536c3b5962e9fd9c9d44c0eeec6',
      ],
      [
        '40ea2e4b53551e8b864c13840df9d7a1ea6c34b163a1e051a0792d3a2383be02',
        'e547fa0bdcf5adeb510ae9fb886ac5d87ade5b84ca98111c7c09c53ad0c48765',
        'c4381c911588208ca32733c9058c0bd53caf52035ce06ca1d263e74052b99db8',
        '527af100adc83725de710df723e84d9b4cad1956a5126f795c719ff7cc001b49',
        'b9b4a7b73dde7a0d1044c3cf0596fe0bcc2c9f6257a2ad1048cb4032d9328b35',
      ],
    ])
  })

  it('seals an ordinary Pause, Resume and Finish exactly as release 13.9 did [audit V5]', () => {
    const db = createFixture(0)
    const insert = db.prepare(`INSERT INTO mission_events (
      id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
    ) VALUES (?, 'mission-a', ?, ?, NULL, ?, 'complete')`)
    for (const [kind, time] of [['created', '10:00'], ['paused', '10:30'], ['resumed', '11:00'], ['finished', '12:00']]) {
      insert.run(`event-${kind}`, `mission_${kind}`, `2026-08-29T${time}:00.000Z`, `2026-08-29T${time}:00.000Z`)
    }
    db.prepare(`UPDATE mission_events SET timestamp = '2026-08-29T18:59:59.000Z', recorded_at = '2026-08-29T18:59:59.000Z'
      WHERE id = ?`).run(REQUEST_EVENT_ID)
    // Written by c7c65a7d for the same rows. Never regenerate from current code.
    for (const { versionOrder } of ORDERS) {
      expect(prove(db, versionOrder).samples.map((sample) => sample.semantic_sha256)).toEqual([
        'd8981ed516917b1d5898be559a1cd9d4133f38c7bde47d6fbeabf345f05da9f7',
        '02a4cddd8ef849f56aaf8875f666adc7a65f2822b5dfe27ec8eadf5a40d46273',
        '45840be0e8b5460f806fd21854587c717269b3913bee78251ad09ad4ec1fd6fa',
        '7e323be788973180012eafce3610a5f2eb023b3b06ddd2f5d903bbcc3212153f',
        '2b1d381fc535f89bc90c8c29f008fd010d57aaca03026a926f389f91c1815396',
      ])
    }
  })
})

describe('shared Replay object index [DON-526]', () => {
  it.each(ORDERS)('returns the same pages and winners as unshared reads in $name', ({ versionOrder }) => {
    const db = createFixture(129)
    const unshared = readAllObjects(db, versionOrder)
    const shared = db.transaction(() => readAllObjects(db, versionOrder, createReplayObjectIndex()))()

    expect(shared).toEqual(unshared)
    expect(shared).toHaveLength(5)
    const winner = versionOrder === undefined ? 3 : 2
    expect(shared.flatMap((page) => page.objects).every((object) => object.version_sequence === winner)).toBe(true)
  })

  it.each(ORDERS)('keeps exact row identities too large for a JavaScript number in $name', ({ versionOrder }) => {
    const db = createFixture(1)
    const winner = versionOrder === undefined ? 3 : 2
    const loser = versionOrder === undefined ? 2 : 3
    const setRowId = db.prepare('UPDATE mission_object_versions SET rowid = ? WHERE version_sequence = ?')
    // Both identities become 9007199254740992 if read as JavaScript numbers, which is the losing save.
    setRowId.run(9007199254740992n, loser)
    setRowId.run(9007199254740993n, winner)
    const setMarker = db.prepare('UPDATE mission_object_versions SET state_json = ? WHERE version_sequence = ?')
    const marker = (lat: number) => JSON.stringify({ id: 'object-0', type: 'clue', lat, lon: -9.7 })
    setMarker.run(marker(52.1), loser)
    setMarker.run(marker(52.2), winner)

    const shared = db.transaction(() => readAllObjects(db, versionOrder, createReplayObjectIndex()))()
    expect(shared).toEqual(readAllObjects(db, versionOrder))
    expect(shared.flatMap((page) => page.objects).map((object) => object.version_sequence)).toEqual([winner])

    const lastDigest = () => prove(db, versionOrder).samples.at(-1)!.semantic_sha256
    const before = lastDigest()
    setMarker.run(marker(52.3), winner)
    expect(lastDigest()).not.toBe(before)
  })

  it('refuses an index when no transaction pins a snapshot, where a later save could be missed', () => {
    const db = createFixture(40)
    expect(() => readAllObjects(db, undefined, createReplayObjectIndex())).toThrow(/pinned/u)
  })

  it('refuses to reuse an index for another time or version order', () => {
    const db = createFixture(40)
    const input = { missionId: 'mission-a', selectedTime: AFTER_FINISH, trackLimit: 1, objectLimit: 32 }
    db.transaction(() => {
      const index = createReplayObjectIndex()
      readMissionReplayState(db, input, undefined, index)
      for (const other of [
        { ...input, selectedTime: '2026-08-29T10:30:00.000Z' },
        { ...input, versionOrder: EARLIER_RECORDED_TIME_ORDER },
      ]) {
        expect(() => readMissionReplayState(db, other, undefined, index)).toThrow(/different request/u)
      }
    })()
  })
})
