import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker, WorkerOptions } from 'node:worker_threads'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { assertGpxProofRecordBound, computeArchiveGpxContentProof } = require(
  '../../electron/archive-gpx-proof.cjs',
) as {
  readonly assertGpxProofRecordBound: (recordCount: number) => void
  readonly computeArchiveGpxContentProof: (
    db: BetterSqliteDatabase,
    missionId: string,
  ) => readonly Readonly<Record<string, unknown>>[]
}
const { Worker: MissionWorker } = require('../../electron/mission-worker.cjs') as {
  readonly Worker: new (filename: string, options: WorkerOptions) => Worker
}

type BetterSqliteStatement = {
  readonly run: (...parameters: readonly unknown[]) => unknown
  readonly get: (...parameters: readonly unknown[]) => unknown
  readonly iterate: (...parameters: readonly unknown[]) => IterableIterator<unknown>
}

type BetterSqliteDatabase = {
  readonly exec: (sql: string) => unknown
  readonly prepare: (sql: string) => BetterSqliteStatement
  readonly close: () => void
}

const databases: BetterSqliteDatabase[] = []
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const db of databases) db.close()
  databases.length = 0
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
  temporaryDirectories.length = 0
})

/** Creates only the authoritative GPX source-custody tables used by the proof. */
function createFixture(filename = ':memory:') {
  const db = new Database(filename) as BetterSqliteDatabase
  databases.push(db)
  db.exec(`
    CREATE TABLE gpx_import_revisions (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, import_id TEXT NOT NULL,
      revision_sequence INTEGER NOT NULL, source_revision_sequence INTEGER NOT NULL,
      content_sha256 TEXT, source_bytes_base64 TEXT, completeness TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE gpx_import_failures (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, batch_id TEXT NOT NULL,
      content_sha256 TEXT, source_bytes_base64 TEXT, recorded_at TEXT NOT NULL
    );
    CREATE TABLE gpx_track_imports (
      id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, content_sha256 TEXT,
      source_bytes_base64 TEXT, revision_sequence INTEGER NOT NULL,
      imported_at TEXT NOT NULL
    );
  `)
  return db
}

/** Returns canonical retained-byte inputs for one tiny GPX document. */
function source(value: string) {
  const bytes = Buffer.from(value, 'utf8')
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    base64: bytes.toString('base64'),
  }
}

/** Counts every loaded row value that carries one of the retained source texts. */
function observeSourceTextLoads(db: BetterSqliteDatabase, sourceTexts: ReadonlySet<string>) {
  const loads: string[] = []
  /** Records retained source text present in one row returned to JavaScript. */
  const observe = (row: unknown): unknown => {
    if (typeof row === 'object' && row !== null) {
      for (const value of Object.values(row)) {
        if (typeof value === 'string' && sourceTexts.has(value)) loads.push(value)
      }
    }
    return row
  }
  const observed: BetterSqliteDatabase = {
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    prepare: (sql) => {
      const statement = db.prepare(sql)
      return {
        run: (...parameters) => statement.run(...parameters),
        get: (...parameters) => observe(statement.get(...parameters)),
        *iterate(...parameters) {
          for (const row of statement.iterate(...parameters)) yield observe(row)
        },
      }
    },
  }
  return { observed, loads }
}

/** Runs the proof inside the production heap-limited worker and returns its counts. */
function computeProofInMissionWorker(databasePath: string): Promise<unknown> {
  const worker = new MissionWorker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const Database = require(workerData.databaseModule)
    const { computeArchiveGpxContentProof } = require(workerData.proofModule)
    const db = new Database(workerData.databasePath, { readonly: true })
    const proof = computeArchiveGpxContentProof(db, 'mission-a')
    db.close()
    parentPort.postMessage({
      record_count: proof.record_count, exact_bytes_count: proof.exact_bytes_count,
    })
  `, {
    eval: true,
    workerData: {
      databasePath,
      databaseModule: require.resolve('better-sqlite3'),
      proofModule: require.resolve('../../electron/archive-gpx-proof.cjs'),
    },
  })
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', (code) => reject(new Error(`Proof worker exited early with ${code}.`)))
  })
}

describe('archive GPX source-byte proof', () => {
  it('loads each retained source text once, only for its own hash verification', () => {
    const db = createFixture()
    const sources = [1, 2, 3].map((index) => source(`<gpx>source ${index}</gpx>`))
    for (const [index, retained] of sources.entries()) {
      const importId = `import-${index}`
      const insert = db.prepare(`INSERT INTO gpx_import_revisions VALUES (
        ?, 'mission-a', ?, ?, 1, ?, ?, 'complete', '2026-08-29T10:00:00.000Z'
      )`)
      insert.run(`source-${index}`, importId, 1, retained.sha256, retained.base64)
      insert.run(`edit-${index}-2`, importId, 2, retained.sha256, null)
      insert.run(`edit-${index}-3`, importId, 3, retained.sha256, null)
    }
    const { observed, loads } = observeSourceTextLoads(
      db,
      new Set(sources.map(({ base64 }) => base64)),
    )

    expect(computeArchiveGpxContentProof(observed, 'mission-a')).toMatchObject({
      record_count: 3,
      exact_bytes_count: 3,
      records: sources.map(({ sha256 }) => ({ observed_content_sha256: sha256 })),
    })
    expect(loads).toEqual(sources.map(({ base64 }) => base64))
  })

  it('proves more retained source text than the production archive worker heap can hold', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'archive-gpx-proof-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'mission.sqlite')
    const db = createFixture(databasePath)
    const retained = source(`<gpx>${' '.repeat(6 * 1024 * 1024)}</gpx>`)
    const insert = db.prepare(`INSERT INTO gpx_import_revisions VALUES (
      ?, 'mission-a', ?, 1, 1, ?, ?, 'complete', '2026-08-29T10:00:00.000Z'
    )`)
    // 20 sources of 8 MiB Base64 is 160 MiB against the worker's 128 MiB heap.
    for (let index = 0; index < 20; index += 1) {
      insert.run(`source-${index}`, `import-${index}`, retained.sha256, retained.base64)
    }

    await expect(computeProofInMissionWorker(databasePath)).resolves.toEqual({
      record_count: 20,
      exact_bytes_count: 20,
    })
  }, 60_000)

  it.each([
    ['a duplicate of the source bytes', source('<gpx/>').base64],
    ['an empty but present value', ''],
  ])('rejects a derived revision that stores %s', (_label, derivedBytes) => {
    const db = createFixture()
    const retained = source('<gpx/>')
    const insert = db.prepare(`INSERT INTO gpx_import_revisions VALUES (
      ?, 'mission-a', 'import-a', ?, 1, ?, ?, 'complete', '2026-08-29T10:00:00.000Z'
    )`)
    insert.run('source-row', 1, retained.sha256, retained.base64)
    insert.run('derived-row', 2, retained.sha256, derivedBytes)

    expect(() => computeArchiveGpxContentProof(db, 'mission-a')).toThrowError(
      expect.objectContaining({
        code: 'ARCHIVE_GPX_LINEAGE_INVALID',
        message: 'Mission archive derived GPX revision unexpectedly duplicates source bytes.',
      }),
    )
  })

  it('closes the record bound before projecting an oversized source-root set', () => {
    expect(() => assertGpxProofRecordBound(20_000)).not.toThrow()
    expect(() => assertGpxProofRecordBound(20_001)).toThrowError(
      expect.objectContaining({ code: 'ARCHIVE_GPX_PROOF_LIMIT' }),
    )
  })

  it('resolves presentation-only revisions to their immutable retained source revision', () => {
    const db = createFixture()
    const retained = source('<gpx>source</gpx>')
    db.prepare(`INSERT INTO gpx_import_revisions VALUES (
      'source-row', 'mission-a', 'import-a', 1, 1, ?, ?, 'complete', ?
    )`).run(retained.sha256, retained.base64, '2026-08-29T10:00:00.000Z')
    db.prepare(`INSERT INTO gpx_import_revisions VALUES (
      'presentation-row', 'mission-a', 'import-a', 2, 1, ?, NULL, 'complete', ?
    )`).run(retained.sha256, '2026-08-29T11:00:00.000Z')

    expect(computeArchiveGpxContentProof(db, 'mission-a')).toMatchObject({
      proof_version: 1,
      record_count: 1,
      exact_bytes_count: 1,
      records: [{
        kind: 'source_revision',
        import_id: 'import-a',
        source_revision_sequence: 1,
        completeness: 'complete',
        custody_class: 'exact_bytes',
        recorded_content_sha256: retained.sha256,
        observed_content_sha256: retained.sha256,
        decoded_size_bytes: Buffer.byteLength('<gpx>source</gpx>'),
      }],
    })
  })

  it('rejects changed bytes, missing complete sources and noncanonical base64', () => {
    const attacks = [
      { hash: '0'.repeat(64), base64: source('<gpx/>').base64 },
      { hash: source('<gpx/>').sha256, base64: null },
      { hash: source('<gpx/>').sha256, base64: `${source('<gpx/>').base64}!` },
    ]
    for (const [index, attack] of attacks.entries()) {
      const db = createFixture()
      db.prepare(`INSERT INTO gpx_import_revisions VALUES (
        ?, 'mission-a', 'import-a', 1, 1, ?, ?, 'complete', ?
      )`).run(
        `source-${index}`,
        attack.hash,
        attack.base64,
        '2026-08-29T10:00:00.000Z',
      )
      expect(() => computeArchiveGpxContentProof(db, 'mission-a')).toThrow()
      db.close()
      databases.splice(databases.indexOf(db), 1)
    }
  })

  it('records legacy and pre-read failure limitations without inventing retained bytes', () => {
    const db = createFixture()
    db.prepare(`INSERT INTO gpx_import_revisions VALUES (
      'legacy-row', 'mission-a', 'import-a', 1, 1, NULL, NULL, 'legacy_baseline', ?
    )`).run('2026-08-29T10:00:00.000Z')
    db.prepare(`INSERT INTO gpx_import_failures VALUES (
      'failure-row', 'mission-a', 'batch-a', NULL, NULL, ?
    )`).run('2026-08-29T10:01:00.000Z')

    expect(computeArchiveGpxContentProof(db, 'mission-a')).toMatchObject({
      proof_version: 1,
      record_count: 2,
      exact_bytes_count: 0,
      legacy_unavailable_count: 1,
      failure_unavailable_count: 1,
      records: [
        expect.objectContaining({
          kind: 'source_revision',
          custody_class: 'legacy_unavailable',
          recorded_content_sha256: null,
          observed_content_sha256: null,
        }),
        expect.objectContaining({
          kind: 'import_failure',
          custody_class: 'failure_unavailable',
          recorded_content_sha256: null,
          observed_content_sha256: null,
        }),
      ],
    })
  })
})
