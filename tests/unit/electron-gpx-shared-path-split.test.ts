import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

type ImportResult = {
  readonly imports: readonly { readonly id: string; readonly revision_sequence: number }[]
  readonly failures: readonly { readonly sourcePath: string; readonly reason: string }[]
  readonly unchanged: readonly string[]
}
type RunnerInput = Readonly<Record<string, unknown>>
type Runner = (input: RunnerInput) => Promise<unknown>
type Store = {
  prepareClose(): Promise<void>
  close(): void
  info(): Promise<{ readonly database_path: string }>
  createMission(input: { readonly name: string }): Promise<{ readonly id: string }>
  deleteGpxImport(importId: string): Promise<boolean>
  upsertGpxImport(input: Readonly<Record<string, unknown>>): Promise<unknown>
  updateGpxImportPresentation(input: Readonly<Record<string, unknown>>): Promise<unknown>
  importGpxEvidencePaths(input: {
    readonly missionId: string
    readonly paths: readonly string[]
    readonly skipRetiredSources?: boolean
  }): Promise<ImportResult>
}
type TrackRow = {
  readonly id: string
  readonly source_path: string
  readonly file_name: string
  readonly display_name: string
  readonly content_sha256: string
  readonly metadata_json: string
  readonly retired_at: string | null
  readonly revision_sequence: number
}

const { createElectronMissionStore, upsertGpxEvidenceChunked } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly runGpxEvidenceImportInWorker?: Runner
  }) => Store
  readonly upsertGpxEvidenceChunked: (
    db: InstanceType<typeof Database>, input: Readonly<Record<string, unknown>>, chunkSize: number,
    receipt: null, beforeWrite: () => Promise<void>,
  ) => Promise<unknown>
}
const { runGpxEvidenceImportInWorker } = require('../../electron/gpx-evidence-import-runner.cjs') as {
  readonly runGpxEvidenceImportInWorker: Runner
}

/** At most this many points go through the inline writer; more are staged in chunks. */
const INLINE_POINTS = 5
const CHUNKED_POINTS = 60

/** A small, fully dated synthetic track; no real mission data. */
function gpxTrack(name: string, points: number, offset = 0): string {
  const trkpts = Array.from({ length: points }, (_unused, index) => {
    const at = new Date(Date.UTC(2026, 10, 21, 9, 0, index + offset)).toISOString()
    return `<trkpt lat="${(52 + (index + offset) / 100_000).toFixed(6)}" lon="-9.700000"><time>${at}</time></trkpt>`
  }).join('\n')
  return `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${name}</name><trkseg>\n${trkpts}\n</trkseg></trk></gpx>`
}

const sha256 = (contents: string) => createHash('sha256').update(contents).digest('hex')

describe('watched GPX files that once held the same bytes [audit B5]', () => {
  let userDataPath: string
  let store: Store
  let missionId: string
  let current: string
  let team1: string
  let stopWorker = false

  beforeEach(async () => {
    stopWorker = false
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-gpx-split-'))
    store = createElectronMissionStore({
      userDataPath,
      runGpxEvidenceImportInWorker: (input) => runGpxEvidenceImportInWorker(stopWorker
        ? { ...input, workerPath: path.resolve('tests/fixtures/gpx-exit-after-chunk-worker.cjs') }
        : input),
    })
    missionId = (await store.createMission({ name: 'Diverging copies' })).id
    const watch = path.join(userDataPath, 'watch')
    await mkdir(watch)
    current = path.join(watch, 'Current.gpx')
    team1 = path.join(watch, 'Team1.gpx')
  })

  afterEach(async () => {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  const scan = (...paths: string[]) => store.importGpxEvidencePaths({
    missionId, paths: paths.length === 0 ? [current, team1] : paths, skipRetiredSources: true,
  })

  async function read<T>(sql: string, ...params: readonly unknown[]): Promise<T[]> {
    const db = new Database((await store.info()).database_path, { readonly: true })
    try {
      return db.prepare(sql).all(...params) as T[]
    } finally {
      db.close()
    }
  }

  const tracks = () => read<TrackRow>('SELECT * FROM gpx_track_imports WHERE mission_id = ? ORDER BY source_path', missionId)
  const events = async (type: string) => (await read<{ details_json: string }>(
    'SELECT details_json FROM mission_events WHERE mission_id = ? AND event_type = ? ORDER BY rowid', missionId, type,
  )).map((row) => JSON.parse(row.details_json) as Record<string, unknown>)

  /** Everything a repeating rescan could add to. */
  const storedRows = async () => ({
    revisions: await read('SELECT id FROM gpx_import_revisions ORDER BY id'),
    batches: await read('SELECT id FROM gpx_import_batches ORDER BY id'),
    events: await read('SELECT id FROM mission_events ORDER BY id'),
    tracks: await tracks(),
  })

  /** Imports both files while they are byte-identical, so they share one track. */
  async function shareOneTrack(contents: string): Promise<string> {
    await writeFile(current, contents)
    await writeFile(team1, contents)
    const first = await scan()
    expect(first.failures).toEqual([])
    expect(new Set(first.imports.map((entry) => entry.id)).size).toBe(1)
    return first.imports[0]!.id
  }

  async function expectSettled(): Promise<void> {
    const settled = await storedRows()
    for (let pass = 0; pass < 3; pass += 1) {
      const again = await scan()
      expect(again).toMatchObject({ imports: [], failures: [], unchanged: [current, team1] })
    }
    expect(await storedRows()).toEqual(settled)
  }

  it.each([
    { changed: 'the first file', points: INLINE_POINTS },
    { changed: 'the copy', points: INLINE_POINTS },
    { changed: 'the first file', points: CHUNKED_POINTS },
    { changed: 'the copy', points: CHUNKED_POINTS },
  ])('keeps both tracks and settles when $changed changes ($points points)', async ({ changed, points }) => {
    const original = gpxTrack('Team 1', points)
    const sharedId = await shareOneTrack(original)
    const [changedPath, keptPath] = changed === 'the copy' ? [team1, current] : [current, team1]
    const other = gpxTrack('Team 2', points, 500)
    await writeFile(changedPath!, other)

    const split = await scan()
    expect(split.failures).toEqual([])
    expect(split.imports).toEqual([expect.objectContaining({ revision_sequence: 1 })])
    const newId = split.imports[0]!.id
    expect(newId).not.toBe(sharedId)

    const active = await tracks()
    expect(active).toHaveLength(2)
    expect(active.find((row) => row.id === sharedId)).toMatchObject({
      source_path: keptPath, file_name: path.basename(keptPath!), display_name: path.basename(keptPath!, '.gpx'),
      content_sha256: sha256(original), revision_sequence: 1, retired_at: null,
    })
    expect(active.find((row) => row.id === newId)).toMatchObject({
      source_path: changedPath, file_name: path.basename(changedPath!), display_name: path.basename(changedPath!, '.gpx'),
      content_sha256: sha256(other), retired_at: null,
    })
    expect(await read(`SELECT import_id, source_path FROM gpx_import_aliases ORDER BY source_path`))
      .toEqual([current, team1].map((sourcePath) => ({
        import_id: sourcePath === changedPath ? newId : sharedId, source_path: sourcePath,
      })))
    // The original revision keeps the path and name it was first seen with.
    expect(await read('SELECT source_path, content_sha256 FROM gpx_import_revisions WHERE import_id = ?', sharedId))
      .toEqual([{ source_path: current, content_sha256: sha256(original) }])

    expect(await events('gpx_import_file_separated')).toEqual([{
      gpx_import_id: newId, previous_gpx_import_id: sharedId, source_path: changedPath,
      file_name: path.basename(changedPath!), previous_content_sha256: sha256(original), content_sha256: sha256(other),
    }])
    expect(await events('gpx_import_source_reassigned')).toEqual(changedPath === current
      ? [expect.objectContaining({ gpx_import_id: sharedId, previous_source_path: current, source_path: team1 })]
      : [])

    await expectSettled()

    // Each file now revises only its own track.
    await writeFile(changedPath!, gpxTrack('Team 2', points + 5, 500))
    expect((await scan()).imports).toEqual([expect.objectContaining({ id: newId, revision_sequence: 2 })])
    expect(await tracks()).toHaveLength(2)
    await expectSettled()
  }, 60_000)

  it('keeps a name and colour the operator chose with the bytes they were given to', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    await store.updateGpxImportPresentation({
      id: sharedId, mission_id: missionId, display_name: 'Ridge party', metadata_json: '{"color":"#F032E6"}',
    })
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await scan()
    expect(await tracks()).toMatchObject([
      { source_path: current, display_name: 'Current' },
      { id: sharedId, source_path: team1, display_name: 'Ridge party', metadata_json: '{"color":"#F032E6"}' },
    ])
  }, 60_000)

  it('settles when both files change in the same scan', async () => {
    await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const contents = [gpxTrack('Team 1', INLINE_POINTS + 1), gpxTrack('Team 2', CHUNKED_POINTS, 500)]
    await writeFile(current, contents[0]!)
    await writeFile(team1, contents[1]!)
    expect((await scan()).failures).toEqual([])
    expect((await tracks()).map((row) => [row.source_path, row.content_sha256]))
      .toEqual([[current, sha256(contents[0]!)], [team1, sha256(contents[1]!)]])
    await expectSettled()
  }, 60_000)

  it.each([INLINE_POINTS, CHUNKED_POINTS])('joins an existing track when the changed file now matches it (%i points)', async (points) => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', points))
    const third = path.join(path.dirname(current), 'Team2.gpx')
    const other = gpxTrack('Team 2', points, 500)
    await writeFile(third, other)
    const thirdId = (await scan(third)).imports[0]!.id
    await writeFile(current, other)
    expect((await scan()).imports).toEqual([expect.objectContaining({ id: thirdId, revision_sequence: 1 })])
    expect((await tracks()).map((row) => [row.id, row.source_path])).toEqual([[sharedId, team1], [thirdId, third]])
    expect(await events('gpx_import_file_separated'))
      .toEqual([expect.objectContaining({ gpx_import_id: thirdId, previous_gpx_import_id: sharedId, source_path: current })])
    await expectSettled()
  }, 60_000)

  it.each([INLINE_POINTS, CHUNKED_POINTS])('never revives the unchanged retired file when its changed copy is imported deliberately (%i points)', async (points) => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', points))
    await store.deleteGpxImport(sharedId)
    await writeFile(current, gpxTrack('Team 2', points, 500))

    const watched = await scan()
    expect(watched.imports).toEqual([])
    expect(watched.failures).toEqual([{ sourcePath: current, reason: expect.stringMatching(/retired and has since changed/u) }])
    expect(await tracks()).toMatchObject([{ id: sharedId, source_path: current }])

    const deliberate = await store.importGpxEvidencePaths({ missionId, paths: [current] })
    expect(deliberate.failures).toEqual([])
    const settled = await tracks()
    expect(settled).toMatchObject([
      { id: deliberate.imports[0]!.id, source_path: current, retired_at: null },
      { id: sharedId, source_path: team1, retired_at: expect.any(String), revision_sequence: 1 },
    ])
    expect(await scan()).toMatchObject({ imports: [], failures: [], unchanged: [current] })
    expect(await tracks()).toEqual(settled)
  }, 60_000)

  it('does not publish a changed file whose shared track is retired while it is staged', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const changed = gpxTrack('Team 2', 2, 500)
    const db = new Database((await store.info()).database_path)
    try {
      await expect(upsertGpxEvidenceChunked(db, {
        mission_id: missionId, source_path: current, file_name: 'Current.gpx', display_name: 'Current',
        geometry_json: '{"type":"MultiLineString","coordinates":[[[-9.7,52],[-9.7,52.1]]]}',
        content_sha256: sha256(changed), source_bytes_base64: Buffer.from(changed).toString('base64'),
        timing_class: 'undated',
        points: [52, 52.1].map((lat, index) => ({ segment_index: 0, point_index: index, lat, lon: -9.7 })),
      }, 1, null, async () => {
        const staged = db.prepare("SELECT 1 FROM gpx_import_revisions WHERE import_state = 'staging'").get()
        if (staged !== undefined) await store.deleteGpxImport(sharedId)
      })).rejects.toThrow(/was retired while its replacement revision was staged/u)
    } finally {
      db.close()
    }
    expect(await tracks()).toMatchObject([{ id: sharedId, source_path: team1, retired_at: expect.any(String) }])
    expect(await events('gpx_import_file_separated')).toEqual([])
  }, 60_000)

  it('repairs a mission where one file had already replaced the other', async () => {
    const original = gpxTrack('Team 1', INLINE_POINTS)
    const sharedId = await shareOneTrack(original)
    const other = gpxTrack('Team 2', INLINE_POINTS, 500)
    await writeFile(team1, other)
    // Older versions saved the changed copy as a revision of the shared track.
    await store.upsertGpxImport({
      id: sharedId, mission_id: missionId, source_path: team1, file_name: 'Team1.gpx', display_name: 'Team1',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}', timing_class: 'undated',
      content_sha256: sha256(other), source_bytes_base64: Buffer.from(other).toString('base64'),
    })
    expect(await tracks()).toHaveLength(1)
    await scan()
    expect((await tracks()).map((row) => [row.source_path, row.display_name, row.content_sha256]))
      .toEqual([[current, 'Current', sha256(original)], [team1, 'Team1', sha256(other)]])
    expect(await read('SELECT id FROM gpx_import_revisions WHERE import_id = ?', sharedId)).toHaveLength(2)
    await expectSettled()
  }, 60_000)

  it('keeps the shared track when the worker stops part way through separating a file', async () => {
    const original = gpxTrack('Team 1', CHUNKED_POINTS)
    const sharedId = await shareOneTrack(original)
    await writeFile(current, gpxTrack('Team 2', CHUNKED_POINTS, 500))
    stopWorker = true
    await expect(scan()).rejects.toThrow(/exited with code 17/u)
    expect(await tracks()).toMatchObject([
      { id: sharedId, source_path: team1, content_sha256: sha256(original), retired_at: null, revision_sequence: 1 },
    ])
    expect(await events('gpx_import_file_separated')).toEqual([])

    stopWorker = false
    expect((await scan()).failures).toEqual([])
    expect((await tracks()).map((row) => row.source_path)).toEqual([current, team1])
    expect(await events('gpx_import_source_reassigned')).toHaveLength(1)
    await expectSettled()
  }, 60_000)
})
