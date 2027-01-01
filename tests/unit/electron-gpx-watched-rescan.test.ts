import { appendFile, mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as new (path: string, options?: { readonly readonly?: boolean }) => {
  close(): void
  prepare(sql: string): {
    get(...params: readonly unknown[]): Record<string, unknown> | undefined
    all(...params: readonly unknown[]): readonly Record<string, unknown>[]
  }
}

type ImportResult = {
  readonly imports: readonly { readonly id: string; readonly revision_sequence?: number }[]
  readonly unchanged?: readonly string[]
  readonly failures: readonly { readonly sourcePath: string; readonly reason: string }[]
}

type RunnerInput = Readonly<Record<string, unknown>> & { readonly signal?: AbortSignal }
type Runner = (input: RunnerInput) => Promise<unknown> & { readonly workerExited?: Promise<void> }

type Store = {
  listGpxImportPage(input: { missionId: string; cursor?: string; limit: number }): Promise<{
    entries: { id: string; metadata_json: string | null }[]
    nextCursor: string | null
  }>
  updateGpxImportPresentation(input: Record<string, unknown>): Promise<unknown>
  prepareClose(): Promise<void>
  close(): void
  info(): Promise<{ readonly database_path: string }>
  createMission(input: { readonly name: string }): Promise<{ readonly id: string }>
  finishMission(missionId: string): Promise<{ readonly status: string }>
  importGpxEvidencePaths(input: {
    readonly missionId: string
    readonly paths: readonly string[]
    readonly skipRetiredSources?: boolean
    readonly areaScan?: boolean
  }): Promise<ImportResult>
  listGpxImportIssues(input: { readonly missionId: string; readonly limit?: number }): Promise<{
    readonly entries: readonly Readonly<Record<string, unknown>>[]
  }>
  listGpxMapProjectionPage(input: { readonly missionId: string; readonly cursor?: string }): Promise<{
    readonly entries: readonly { readonly id: string }[]
    readonly nextCursor: string | null
    readonly totalActive: number
  }>
}

const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly runGpxEvidenceImportInWorker?: Runner
    readonly gpxEvidenceImportFaultInjection?: Readonly<Record<string, unknown>>
    readonly gpxStoppedBatchSettlementFault?: Error | { readonly onceBeforeStagingCleanup: Error }
  }) => Store
}
const { runGpxEvidenceImportInWorker } = require('../../electron/gpx-evidence-import-runner.cjs') as {
  readonly runGpxEvidenceImportInWorker: Runner
}

/** A small, fully dated synthetic track; no real mission data. */
function gpxTrack(name: string, points: number, offset = 0): string {
  const trkpts = Array.from({ length: points }, (_unused, index) => {
    const at = new Date(Date.UTC(2026, 10, 21, 9, 0, index + offset)).toISOString()
    return `<trkpt lat="${(52 + (index + offset) / 100_000).toFixed(6)}" lon="${(-9.7 - (index + offset) / 100_000).toFixed(6)}"><time>${at}</time></trkpt>`
  }).join('\n')
  return `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${name}</name><trkseg>\n${trkpts}\n</trkseg></trk></gpx>`
}

describe('watched GPX rescans and interrupted batches [DON-350]', () => {
  let userDataPath: string | null = null
  let store: Store | null = null

  afterEach(async () => {
    await store?.prepareClose()
    store?.close()
    store = null
    if (userDataPath !== null) await rm(userDataPath, { recursive: true, force: true })
    userDataPath = null
  })

  async function createStore(options: Omit<Parameters<typeof createElectronMissionStore>[0], 'userDataPath'> = {}) {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-don-350-'))
    store = createElectronMissionStore({ userDataPath, ...options })
    return store
  }

  async function countRows(missionId: string) {
    const db = new Database((await store!.info()).database_path, { readonly: true })
    try {
      const count = (sql: string) => Number(db.prepare(sql).get(missionId)?.count)
      return {
        batches: count('SELECT COUNT(*) AS count FROM gpx_import_batches WHERE mission_id = ?'),
        receipts: count('SELECT COUNT(*) AS count FROM gpx_import_source_receipts WHERE mission_id = ?'),
        revisions: count('SELECT COUNT(*) AS count FROM gpx_import_revisions WHERE mission_id = ?'),
        events: count('SELECT COUNT(*) AS count FROM mission_events WHERE mission_id = ?'),
      }
    } finally {
      db.close()
    }
  }

  it('keeps area identities and rejects a replaced child before the real worker reads it [DON-536]', async () => {
    const db = await createStore()
    const { id: missionId } = await db.createMission({ name: 'GPX tree' })
    const scan = (paths: string[]) => db.importGpxEvidencePaths({ missionId, paths, areaScan: true, skipRetiredSources: true })
    const paths = ['SA1', 'SA2'].map(name => path.join(userDataPath!, name, 'track.gpx'))
    for (const [index, file] of paths.entries()) {
      await mkdir(path.dirname(file))
      await writeFile(file, gpxTrack('Alpha', 4, index * 10))
    }
    const first = await scan(paths)
    expect(new Set(first.imports.map(row => row.id)).size).toBe(2)
    const counts = await countRows(missionId)
    expect((await scan(paths)).unchanged).toEqual(paths)
    expect(await countRows(missionId)).toEqual(counts)
    await symlink(path.dirname(paths[0]!), path.join(userDataPath!, 'swapped'), 'junction')
    const refused = await scan([path.join(userDataPath!, 'swapped', 'track.gpx')])
    expect(refused.failures[0]?.reason).toMatch(/link/i)
    expect(refused.imports).toEqual([])
    expect((await countRows(missionId)).revisions).toBe(2)
  })

  it('accounts for 45 files across pages, starts red and keeps a chosen colour through revisions', async () => {
    const native = await createStore()
    const { id: missionId } = await native.createMission({ name: 'GPX totals' })
    const paths = Array.from({ length: 45 }, (_, i) => path.join(userDataPath!, `track-${i}.gpx`))
    // Approximate the reported 11.3 MiB in total without adding a slow point-count benchmark.
    const source = (i: number) => gpxTrack(String(i), 2, i).padEnd(263_309, ' ')
    await Promise.all(paths.map((file, i) => writeFile(file, source(i))))
    const result = await native.importGpxEvidencePaths({ missionId, paths })
    expect(result.failures).toEqual([])
    expect(result.imports).toHaveLength(45)
    const first = await native.listGpxImportPage({ missionId, limit: 25 })
    expect(first.entries).toHaveLength(25)
    expect(first.nextCursor).toBeTruthy()
    const second = await native.listGpxImportPage({ missionId, limit: 25, cursor: first.nextCursor! })
    expect(second.entries).toHaveLength(20)
    expect(second.nextCursor).toBeNull()
    const rows = [...first.entries, ...second.entries]
    expect(new Set(rows.map(row => row.id)).size).toBe(45)
    expect((await native.listGpxMapProjectionPage({ missionId })).totalActive).toBe(45)
    expect.soft(new Set(rows.map(row => JSON.parse(row.metadata_json!).color))).toEqual(new Set(['#FF0000']))
    const duplicate = path.join(userDataPath!, 'same-content.gpx')
    await writeFile(duplicate, source(1))
    const alias = await native.importGpxEvidencePaths({ missionId, paths: [duplicate] })
    expect(alias.imports).toMatchObject([{ id: result.imports[1]!.id, duplicate: true }])
    expect((await native.listGpxMapProjectionPage({ missionId })).totalActive).toBe(45)
    const id = result.imports[0]!.id
    await native.updateGpxImportPresentation({
      id, mission_id: missionId, expected_source_path: paths[0], expected_revision_sequence: 1, display_name: 'track-0',
      metadata_json: JSON.stringify({ ...JSON.parse(rows.find(row => row.id === id)!.metadata_json!), color: '#123456' }),
    })
    for (const points of [3, 30]) {
      await writeFile(paths[0]!, gpxTrack('Revised', points))
      const changed = await native.importGpxEvidencePaths({ missionId, paths: [paths[0]!], skipRetiredSources: true })
      expect(changed.failures).toEqual([])
      const page = await native.listGpxImportPage({ missionId, limit: 25 })
      expect.soft(JSON.parse(page.entries.find(row => row.id === id)!.metadata_json!)).toMatchObject({ color: '#123456', pointCount: points })
    }
  })

  it('a rescan of unchanged files adds no batch, receipt, revision or event, and reports them as unchanged [M-38] [M-37]', async () => {
    await createStore()
    const mission = await store!.createMission({ name: 'Unchanged watched folder' })
    const watch = path.join(userDataPath!, 'watch')
    await import('node:fs/promises').then((fs) => fs.mkdir(watch))
    const alpha = path.join(watch, 'alpha.gpx')
    const bravo = path.join(watch, 'bravo.gpx')
    await writeFile(alpha, gpxTrack('Alpha', 5_000))
    await writeFile(bravo, gpxTrack('Bravo', 5_000, 10))

    const first = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha, bravo], skipRetiredSources: true })
    expect(first.imports).toHaveLength(2)
    const afterFirst = await countRows(mission.id)

    for (let scan = 0; scan < 2; scan += 1) {
      const again = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha, bravo], skipRetiredSources: true })
      expect(again.imports).toEqual([])
      expect(again.failures).toEqual([])
      expect(again.unchanged).toEqual([alpha, bravo])
    }
    expect(await countRows(mission.id)).toEqual(afterFirst)

    // New bytes are never hidden: one grown file gives one revision and one batch.
    await appendFile(bravo, '\n<!-- device sync -->\n')
    await writeFile(bravo, gpxTrack('Bravo', 5_100, 10))
    const grown = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha, bravo], skipRetiredSources: true })
    expect(grown.imports).toEqual([expect.objectContaining({ revision_sequence: 2 })])
    expect(grown.unchanged).toEqual([alpha])
    const afterGrowth = await countRows(mission.id)
    expect(afterGrowth.batches).toBe(afterFirst.batches + 1)
    expect(afterGrowth.receipts).toBe(afterFirst.receipts + 1)
    expect(afterGrowth.revisions).toBe(afterFirst.revisions + 1)
  }, 60_000)

  it('a same-size rewrite that keeps the old modified time is still imported [M-38] [review P1]', async () => {
    await createStore()
    const mission = await store!.createMission({ name: 'Timestamp-preserving sync' })
    const alpha = path.join(userDataPath!, 'alpha.gpx')
    await writeFile(alpha, gpxTrack('Alpha', 50))
    const pinned = new Date('2026-11-21T09:00:00.000Z')
    await utimes(alpha, pinned, pinned)
    const first = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha], skipRetiredSources: true })
    expect(first.imports).toHaveLength(1)
    // Warm the unchanged-file cache.
    expect((await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha], skipRetiredSources: true })).unchanged).toEqual([alpha])
    const before = await stat(alpha)
    expect(before.mtimeMs).toBe(pinned.getTime())
    // Same length, different bytes, original modified time put back, as some sync tools do.
    await writeFile(alpha, gpxTrack('Alphb', 50))
    expect((await stat(alpha)).size).toBe(before.size)
    await utimes(alpha, pinned, pinned)
    expect((await stat(alpha)).mtimeMs).toBe(before.mtimeMs)
    const rescanned = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha], skipRetiredSources: true })
    expect(rescanned.unchanged).toEqual([])
    expect(rescanned.imports).toEqual([expect.objectContaining({ revision_sequence: 2 })])
  }, 60_000)

  it('when a stopped batch cannot be settled, later imports are refused visibly instead of racing recovery [M-36] [review P1]', async () => {
    const stalledRunner: Runner = (input) => runGpxEvidenceImportInWorker({ ...input, inactivityTimeoutMs: 2_000 })
    await createStore({
      runGpxEvidenceImportInWorker: stalledRunner,
      gpxEvidenceImportFaultInjection: { pauseAfter: 'retained', pauseAtPathIndex: 0 },
      gpxStoppedBatchSettlementFault: new Error('disk I/O error'),
    })
    const mission = await store!.createMission({ name: 'Unsettled stop' })
    const one = path.join(userDataPath!, 'one.gpx')
    const two = path.join(userDataPath!, 'two.gpx')
    await writeFile(one, gpxTrack('One', 20))
    await writeFile(two, gpxTrack('Two', 20, 500))

    const stalled = store!.importGpxEvidencePaths({ missionId: mission.id, paths: [one] })
    const queued = store!.importGpxEvidencePaths({ missionId: mission.id, paths: [two] })
    await expect(stalled).rejects.toThrow(/could not be tidied up[\s\S]*disk I\/O error[\s\S]*restart/iu)
    await expect(queued).rejects.toThrow(/could not be tidied up/iu)

    // A later request is refused before it writes any batch.
    const three = path.join(userDataPath!, 'three.gpx')
    await writeFile(three, gpxTrack('Three', 20, 900))
    await expect(store!.importGpxEvidencePaths({ missionId: mission.id, paths: [three] }))
      .rejects.toThrow(/could not be tidied up/iu)

    const databasePath = (await store!.info()).database_path
    const db = new Database(databasePath, { readonly: true })
    try {
      // The queued import's worker never ran, so nothing of two.gpx was retained or published.
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_source_receipts
        WHERE mission_id = ? AND source_path = ? AND status <> 'pending'`).get(mission.id, two)).toEqual({ count: 0 })
      expect(db.prepare('SELECT COUNT(*) AS count FROM gpx_track_imports WHERE mission_id = ? AND source_path = ?')
        .get(mission.id, two)).toEqual({ count: 0 })
      // The stopped batch and the one queued before the fault; the later request wrote nothing.
      expect(db.prepare('SELECT COUNT(*) AS count FROM gpx_import_batches WHERE mission_id = ?').get(mission.id))
        .toEqual({ count: 2 })
      expect(db.prepare('SELECT COUNT(*) AS count FROM gpx_import_source_receipts WHERE mission_id = ? AND source_path = ?')
        .get(mission.id, three)).toEqual({ count: 0 })
    } finally {
      db.close()
    }

    // The restart the message asks for settles everything.
    await store!.prepareClose()
    store!.close()
    store = createElectronMissionStore({ userDataPath: userDataPath! })
    await store.info()
    const reopened = new Database(databasePath, { readonly: true })
    try {
      expect(reopened.prepare(`SELECT COUNT(*) AS count FROM gpx_import_batches
        WHERE mission_id = ? AND status = 'running'`).get(mission.id)).toEqual({ count: 0 })
    } finally {
      reopened.close()
    }
  }, 60_000)

  it('a settlement that fails part way is finished before the next import starts [M-36] [review P2]', async () => {
    const stalledRunner: Runner = (input) => runGpxEvidenceImportInWorker({ ...input, inactivityTimeoutMs: 2_000 })
    await createStore({
      runGpxEvidenceImportInWorker: stalledRunner,
      gpxEvidenceImportFaultInjection: { pauseAfter: 'retained', pauseAtPathIndex: 0 },
      gpxStoppedBatchSettlementFault: { onceBeforeStagingCleanup: new Error('database is locked') },
    })
    const mission = await store!.createMission({ name: 'Partial settlement' })
    const one = path.join(userDataPath!, 'one.gpx')
    await writeFile(one, gpxTrack('One', 20))
    await expect(store!.importGpxEvidencePaths({ missionId: mission.id, paths: [one] }))
      .rejects.toThrow(/stopped responding[\s\S]*0 of 1 GPX file was imported/u)
    const db = new Database((await store!.info()).database_path, { readonly: true })
    try {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_revisions
        WHERE mission_id = ? AND import_state = 'staging'`).get(mission.id)).toEqual({ count: 0 })
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_source_receipts
        WHERE mission_id = ? AND status IN ('pending', 'retained')`).get(mission.id)).toEqual({ count: 0 })
    } finally {
      db.close()
    }
  }, 60_000)

  it('reports a stopped staged replacement once, then publishes on the next rescan [DON-438]', async () => {
    let stop = false
    const active = await createStore({
      runGpxEvidenceImportInWorker: (input) => runGpxEvidenceImportInWorker(stop
        ? { ...input, workerPath: path.resolve('tests/fixtures/gpx-exit-after-chunk-worker.cjs') }
        : input),
      gpxStoppedBatchSettlementFault: { onceBeforeStagingCleanup: new Error('database is locked') },
    })
    const { id: missionId } = await active.createMission({ name: 'Interrupted replacement' })
    const file = path.join(userDataPath!, 'route.gpx')
    const scan = () => active.importGpxEvidencePaths({ missionId, paths: [file], skipRetiredSources: true })
    await writeFile(file, gpxTrack('First', 26))
    const first = await scan()
    const replacement = gpxTrack('Replacement', 52)
    await writeFile(file, replacement)
    stop = true
    await expect(scan()).rejects.toThrow(/exited with code 17/u)
    expect(await countRows(missionId)).toMatchObject({ batches: 2, receipts: 2, revisions: 1 })
    expect((await active.listGpxImportIssues({ missionId })).entries).toHaveLength(1)
    stop = false
    expect((await scan()).imports).toMatchObject([{ id: first.imports[0]!.id, revision_sequence: 2 }])
    expect((await scan()).unchanged).toEqual([file])
    const db = new Database((await active.info()).database_path, { readonly: true })
    try {
      expect(db.prepare('SELECT source_bytes_base64 FROM gpx_import_failures').all())
        .toEqual([{ source_bytes_base64: Buffer.from(replacement).toString('base64') }])
      const metadata = db.prepare('SELECT metadata_json FROM gpx_import_revisions ORDER BY revision_sequence').all()
      expect(metadata.map((row) => JSON.parse(String(row.metadata_json))))
        .toMatchObject([{ pointCount: 26 }, { pointCount: 52 }])
      expect(JSON.stringify(metadata)).not.toContain('stagingBatchId')
    } finally {
      db.close()
    }
  })

  it('a deliberate import of the same files still reaches the worker and its audit trail', async () => {
    await createStore()
    const mission = await store!.createMission({ name: 'Deliberate re-import' })
    const alpha = path.join(userDataPath!, 'alpha.gpx')
    await writeFile(alpha, gpxTrack('Alpha', 10))
    await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha] })
    const before = await countRows(mission.id)
    const again = await store!.importGpxEvidencePaths({ missionId: mission.id, paths: [alpha] })
    expect(again.imports).toHaveLength(1)
    expect((await countRows(mission.id)).batches).toBe(before.batches + 1)
  })

  it('settles a batch whose worker stalled, without a restart, so Finish works and the operator is told what imported [M-36]', async () => {
    const stalledRunner: Runner = (input) => runGpxEvidenceImportInWorker({ ...input, inactivityTimeoutMs: 5_000 })
    await createStore({
      runGpxEvidenceImportInWorker: stalledRunner,
      // The second file freezes right after its bytes are retained, like a worker that hangs mid-batch.
      gpxEvidenceImportFaultInjection: { pauseAfter: 'retained', pauseAtPathIndex: 1 },
    })
    const mission = await store!.createMission({ name: 'Stalled import' })
    const paths = ['one', 'two', 'three'].map((name) => path.join(userDataPath!, `${name}.gpx`))
    for (const [index, sourcePath] of paths.entries()) await writeFile(sourcePath, gpxTrack(`Team ${index}`, 20, index * 100))

    await expect(store!.importGpxEvidencePaths({ missionId: mission.id, paths }))
      .rejects.toThrow(/stopped responding[\s\S]*1 of 3 GPX files were imported/u)

    const db = new Database((await store!.info()).database_path, { readonly: true })
    try {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_batches
        WHERE mission_id = ? AND status = 'running'`).get(mission.id)).toEqual({ count: 0 })
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_source_receipts
        WHERE mission_id = ? AND status IN ('pending', 'retained')`).get(mission.id)).toEqual({ count: 0 })
      expect(db.prepare(`SELECT COUNT(*) AS count FROM gpx_import_revisions
        WHERE mission_id = ? AND import_state = 'staging'`).get(mission.id)).toEqual({ count: 0 })
      expect(db.prepare(`SELECT status, completed_files, failed_files FROM gpx_import_batches
        WHERE mission_id = ?`).get(mission.id)).toEqual({ status: 'interrupted', completed_files: 1, failed_files: 2 })
      // The interrupted file's exact bytes stay retained as a reviewable failure.
      expect(db.prepare(`SELECT source_bytes_base64 IS NOT NULL AS retained FROM gpx_import_failures
        WHERE mission_id = ? AND source_path = ?`).get(mission.id, paths[1])).toEqual({ retained: 1 })
      // The in-session settlement is audited like every other state change [coordinator 3].
      const settled = db.prepare(`SELECT details_json FROM mission_events
        WHERE mission_id = ? AND event_type = 'gpx_import_batch_interrupted'`).all(mission.id)
      expect(settled).toHaveLength(1)
      expect(JSON.parse(String(settled[0]?.details_json))).toMatchObject({
        completed_files: 1, failed_files: 2, total_files: 3, settled_in_session: true,
      })
    } finally {
      db.close()
    }
    const issues = await store!.listGpxImportIssues({ missionId: mission.id, limit: 100 })
    expect(issues.entries).toHaveLength(2)
    await expect(store!.finishMission(mission.id)).resolves.toMatchObject({ status: expect.any(String) })
  }, 60_000)

  it('serves a map projection that holds every active import [M-87]', async () => {
    await createStore()
    const mission = await store!.createMission({ name: 'Many tracks' })
    const paths = Array.from({ length: 30 }, (_unused, index) => path.join(userDataPath!, `team-${String(index).padStart(2, '0')}.gpx`))
    for (const [index, sourcePath] of paths.entries()) await writeFile(sourcePath, gpxTrack(`Team ${index}`, 3, index * 10))
    await store!.importGpxEvidencePaths({ missionId: mission.id, paths })

    const drawn: string[] = []
    let cursor: string | undefined
    let totalActive = 0
    do {
      const page = await store!.listGpxMapProjectionPage({ missionId: mission.id, ...(cursor === undefined ? {} : { cursor }) })
      drawn.push(...page.entries.map((entry) => entry.id))
      totalActive = page.totalActive
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(totalActive).toBe(30)
    expect(new Set(drawn).size).toBe(30)
  }, 60_000)
})
