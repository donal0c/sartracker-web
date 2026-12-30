import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

type ImportResult = {
  readonly imports: readonly {
    readonly id: string
    readonly revision_sequence: number
    readonly separated_from_import_id?: string
  }[]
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
  createOuting(input: Readonly<Record<string, unknown>>): Promise<{ readonly id: string }>
  endOuting(input: Readonly<Record<string, unknown>>): Promise<unknown>
  assignGpxImportToOuting(input: Readonly<Record<string, unknown>>): Promise<{ readonly outing_id: string }>
  readMissionReplay(input: Readonly<Record<string, unknown>>): Promise<{ readonly totalTrackCount: number }>
  deleteGpxImport(importId: string, expectedSourcePath?: string): Promise<boolean>
  finishMission(missionId: string): Promise<unknown>
  finalizeMission(missionId: string): Promise<unknown>
  unlockFinalizedMission(input: Readonly<Record<string, unknown>>): Promise<unknown>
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
  readonly outing_id: string | null
  readonly retired_at: string | null
  readonly revision_sequence: number
}

const { createElectronMissionStore, upsertGpxEvidenceChunked } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly readAdminRoster?: () => Promise<readonly string[]>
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
  let stopWorker: false | 'staged' | 'retained' | 'held' = false
  const workers = { staged: 'exit-after-chunk', retained: 'exit-after-retained', held: 'pause-after-publish' }

  beforeEach(async () => {
    stopWorker = false
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-gpx-split-'))
    openStore()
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

  function openStore(): void {
    store = createElectronMissionStore({
      userDataPath,
      readAdminRoster: async () => ['Duty Admin'],
      runGpxEvidenceImportInWorker: (input) => runGpxEvidenceImportInWorker(stopWorker
        ? { ...input, workerPath: path.resolve(`tests/fixtures/gpx-${workers[stopWorker]}-worker.cjs`) }
        : input),
    })
  }

  /** Closes and opens the mission store, as an app restart or upgrade does. */
  async function restart(): Promise<void> {
    await store.prepareClose()
    store.close()
    openStore()
  }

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
    expect((await scan()).imports).toEqual([
      expect.objectContaining({ id: thirdId, revision_sequence: 1, separated_from_import_id: sharedId }),
    ])
    expect((await tracks()).map((row) => [row.id, row.source_path])).toEqual([[sharedId, team1], [thirdId, third]])
    expect(await events('gpx_import_file_separated'))
      .toEqual([expect.objectContaining({ gpx_import_id: thirdId, previous_gpx_import_id: sharedId, source_path: current, joined_existing_track: true })])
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
    expect(await tracks()).toMatchObject([{ id: sharedId, source_path: current, retired_at: expect.any(String) }])
    expect(await events('gpx_import_file_separated')).toEqual([])
    expect(await events('gpx_import_source_reassigned')).toEqual([])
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
    stopWorker = 'staged'
    await expect(scan()).rejects.toThrow(/exited with code 17/u)
    expect(await tracks()).toMatchObject([
      { id: sharedId, source_path: current, content_sha256: sha256(original), retired_at: null, revision_sequence: 1 },
    ])
    expect(await events('gpx_import_file_separated')).toEqual([])
    expect(await events('gpx_import_source_reassigned')).toEqual([])

    stopWorker = false
    expect((await scan()).failures).toEqual([])
    expect((await tracks()).map((row) => row.source_path)).toEqual([current, team1])
    expect(await events('gpx_import_source_reassigned')).toHaveLength(1)
    await expectSettled()
  }, 60_000)

  /** Gives a track an outing, as the operator does from its row. */
  async function assignOuting(importId: string, label: string): Promise<string> {
    const outing = await store.createOuting({ mission_id: missionId, label })
    await store.assignGpxImportToOuting({ import_id: importId, outing_id: outing.id })
    return outing.id
  }

  const replayPoints = async (outingId: string) => (await store.readMissionReplay({
    missionId, selectedTime: new Date().toISOString(), timezone: 'Europe/Dublin', trackLimit: 100, outingIds: [outingId],
  })).totalTrackCount

  /** Saves one file over the shared track, as versions before this fix did, through either writer. */
  async function overwriteSharedTrack(id: string, sourcePath: string, contents: string): Promise<void> {
    const points = [...contents.matchAll(/lat="([^"]+)" lon="([^"]+)"><time>([^<]+)/gu)].map((match, index) => ({
      segment_index: 0, point_index: index, lat: Number(match[1]), lon: Number(match[2]), timestamp: match[3],
    }))
    const db = new Database((await store.info()).database_path)
    try {
      await upsertGpxEvidenceChunked(db, {
        id, mission_id: missionId, source_path: sourcePath, file_name: path.basename(sourcePath),
        display_name: path.basename(sourcePath, '.gpx'),
        geometry_json: JSON.stringify({ type: 'MultiLineString', coordinates: [points.map((point) => [point.lon, point.lat])] }),
        timing_class: 'fully_dated', content_sha256: sha256(contents),
        source_bytes_base64: Buffer.from(contents).toString('base64'), points,
      }, 25, null, async () => undefined)
    } finally {
      db.close()
    }
  }

  it.each([
    { order: 'original first', points: INLINE_POINTS },
    { order: 'copy first', points: INLINE_POINTS },
    { order: 'original first', points: CHUNKED_POINTS },
    { order: 'copy first', points: CHUNKED_POINTS },
  ])('gives neither file the shared outing when both changed, $order ($points points)', async ({ order, points }) => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', points))
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    expect(await replayPoints(outingId)).toBe(points)
    await writeFile(current, gpxTrack('Team 2', points, 500))
    await writeFile(team1, gpxTrack('Team 3', points, 900))
    expect((await scan(...(order === 'copy first' ? [team1, current] : [current, team1]))).failures).toEqual([])
    expect((await tracks()).map((row) => row.outing_id)).toEqual([null, null])
    expect(await replayPoints(outingId)).toBe(0)
    expect(await events('gpx_import_outing_cleared')).toEqual([
      expect.objectContaining({ gpx_import_id: sharedId, previous_outing_id: outingId, revision_sequence: 3 }),
    ])
    await expectSettled()
  }, 60_000)

  it('keeps the outing with the unchanged file, and once the operator chooses again it follows that file', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await scan()
    expect(await tracks()).toMatchObject([{ outing_id: null }, { id: sharedId, outing_id: outingId }])
    expect(await events('gpx_import_outing_cleared')).toEqual([])
    await store.endOuting({ mission_id: missionId, outing_id: outingId, ended_at: new Date().toISOString() })
    const chosen = await assignOuting(sharedId, 'Chosen after the split')
    await writeFile(team1, gpxTrack('Team 1', INLINE_POINTS + 1))
    await scan()
    expect(await tracks()).toMatchObject([{ outing_id: null }, { id: sharedId, outing_id: chosen }])
  }, 60_000)

  it.each([
    { writer: 'the original', restored: false, points: INLINE_POINTS },
    { writer: 'the original', restored: true, points: INLINE_POINTS },
    { writer: 'the copy', restored: false, points: INLINE_POINTS },
    { writer: 'the copy', restored: true, points: INLINE_POINTS },
    { writer: 'the original', restored: false, points: CHUNKED_POINTS },
    { writer: 'the original', restored: true, points: CHUNKED_POINTS },
    { writer: 'the copy', restored: false, points: CHUNKED_POINTS },
    { writer: 'the copy', restored: true, points: CHUNKED_POINTS },
  ])('repairs an affected mission without a wrong outing after $writer overwrote it (flipped back: $restored, $points points)', async ({ writer, restored, points }) => {
    const original = gpxTrack('Team 1', points)
    const other = gpxTrack('Team 2', points + 1, 500)
    const sharedId = await shareOneTrack(original)
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    const [changedPath, keptPath] = writer === 'the copy' ? [team1, current] : [current, team1]
    await writeFile(changedPath!, other)
    await overwriteSharedTrack(sharedId, changedPath!, other)
    if (restored) await overwriteSharedTrack(sharedId, keptPath!, original)
    expect(await replayPoints(outingId)).toBe(restored ? points : points + 1)

    expect((await scan()).failures).toEqual([])
    const outings = new Map((await tracks()).map((row) => [row.content_sha256, row.outing_id]))
    expect(outings).toEqual(new Map([[sha256(original), restored ? outingId : null], [sha256(other), null]]))
    expect(await replayPoints(outingId)).toBe(restored ? points : 0)
    expect(await events('gpx_import_outing_cleared')).toEqual(restored
      ? []
      : [expect.objectContaining({ gpx_import_id: sharedId, previous_outing_id: outingId })])
    await expectSettled()
  }, 60_000)

  it('clears an outing chosen while the copy was shown once the copy overwrote the track again', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const other = gpxTrack('Team 2', INLINE_POINTS, 500)
    await overwriteSharedTrack(sharedId, team1, other)
    const outingId = await assignOuting(sharedId, 'Chosen while the copy was shown')
    const later = gpxTrack('Team 3', INLINE_POINTS, 900)
    await writeFile(team1, later)
    await overwriteSharedTrack(sharedId, team1, later)
    await scan()
    expect((await tracks()).map((row) => row.outing_id)).toEqual([null, null])
    expect(await replayPoints(outingId)).toBe(0)
    expect(await events('gpx_import_outing_cleared')).toHaveLength(1)
  }, 60_000)

  it.each([
    { other: 'was deleted', writer: 'the original', points: INLINE_POINTS },
    { other: 'was deleted', writer: 'the copy', points: CHUNKED_POINTS },
    { other: 'now holds the same bytes', writer: 'the original', points: CHUNKED_POINTS },
    { other: 'now holds the same bytes', writer: 'the copy', points: INLINE_POINTS },
  ])('removes a wrong outing from an affected mission when the other file $other ($writer, $points points)', async ({ other, writer, points }) => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', points))
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    const [changedPath, otherPath] = writer === 'the copy' ? [team1, current] : [current, team1]
    const replacement = gpxTrack('Team 2', points + 1, 500)
    await writeFile(changedPath!, replacement)
    await overwriteSharedTrack(sharedId, changedPath!, replacement)
    if (other === 'was deleted') await rm(otherPath!)
    else await writeFile(otherPath!, replacement)
    expect(await replayPoints(outingId)).toBe(points + 1)

    await restart()
    expect(await tracks()).toMatchObject([{ id: sharedId, outing_id: null, content_sha256: sha256(replacement), revision_sequence: 4 }])
    expect(await replayPoints(outingId)).toBe(0)
    expect(await events('gpx_import_outing_cleared')).toEqual([
      expect.objectContaining({ gpx_import_id: sharedId, previous_outing_id: outingId, revision_sequence: 4 }),
    ])

    const repaired = await storedRows()
    expect(await scan(changedPath!)).toMatchObject({ imports: [], failures: [], unchanged: [changedPath] })
    await restart()
    expect(await storedRows()).toEqual(repaired)

    // The operator's new choice is kept.
    await store.assignGpxImportToOuting({ import_id: sharedId, outing_id: outingId })
    await restart()
    expect(await tracks()).toMatchObject([{ id: sharedId, outing_id: outingId }])
  }, 60_000)

  it('leaves a finished mission as it was recorded until it is unlocked for correction', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    await overwriteSharedTrack(sharedId, current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await store.endOuting({ mission_id: missionId, outing_id: outingId, ended_at: new Date().toISOString() })
    await store.finishMission(missionId)
    const recorded = await storedRows()
    await restart()
    expect(await storedRows()).toEqual(recorded)

    await store.finalizeMission(missionId)
    await restart()
    expect(await tracks()).toMatchObject([{ id: sharedId, outing_id: outingId }])
    await store.unlockFinalizedMission({ mission_id: missionId, admin_name: 'Duty Admin', reason: 'Check outings' })
    expect(await tracks()).toMatchObject([{ id: sharedId, outing_id: null }])
    expect(await events('gpx_import_outing_cleared')).toHaveLength(1)
    // The archive proof accepts the repaired track.
    await store.finalizeMission(missionId)
  }, 60_000)

  it('names the track as the list now shows it when its wrong outing is removed', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    await assignOuting(sharedId, 'Team 1 outing')
    await overwriteSharedTrack(sharedId, current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS + 1, 500))
    await scan(current)
    expect((await tracks()).find((row) => row.id === sharedId)).toMatchObject({ display_name: 'Team1', outing_id: null })
    expect(await events('gpx_import_outing_cleared')).toEqual([expect.objectContaining({ gpx_import_id: sharedId, display_name: 'Team1' })])
  }, 60_000)

  it('refuses a change aimed at a file that a running scan has already moved to its own track', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    const later = path.join(path.dirname(current), 'Later.gpx')
    await writeFile(later, gpxTrack('Later', CHUNKED_POINTS, 2_000))
    const outing = await store.createOuting({ mission_id: missionId, label: 'Current outing' })
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS, 500))
    stopWorker = 'held'
    const running = scan(current, later)
    await vi.waitFor(() => access(`${current}.published`), { timeout: 20_000 })
    try {
      // The operator's row still reads Current.gpx, with the ID that now belongs to Team1.gpx.
      const before = await storedRows()
      const refusal = /Nothing was changed.*this track now shows Team1\.gpx/u
      await expect(store.deleteGpxImport(sharedId, current)).rejects.toThrow(refusal)
      await expect(store.assignGpxImportToOuting({
        import_id: sharedId, outing_id: outing.id, expected_source_path: current,
      })).rejects.toThrow(refusal)
      await expect(store.updateGpxImportPresentation({
        id: sharedId, mission_id: missionId, metadata_json: '{"color":"#F032E6"}', expected_source_path: current,
      })).rejects.toThrow(refusal)
      expect(await storedRows()).toEqual(before)
    } finally {
      await writeFile(`${current}.continue`, '')
    }
    expect((await running).failures).toEqual([])

    // From the refreshed list the same changes reach the file they name.
    const newId = (await tracks()).find((row) => row.source_path === current)!.id
    await store.assignGpxImportToOuting({ import_id: newId, outing_id: outing.id, expected_source_path: current })
    await expect(store.deleteGpxImport(newId, current)).resolves.toBe(true)
    expect((await tracks()).find((row) => row.id === sharedId)).toMatchObject({ source_path: team1, outing_id: null, retired_at: null })
  }, 60_000)

  it('keeps an outing chosen after a split when that file grows alone and is then copied again', async () => {
    const sharedId = await shareOneTrack(gpxTrack('Team 1', INLINE_POINTS))
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await scan()
    const outingId = await assignOuting(sharedId, 'Chosen after the split')
    const grown = gpxTrack('Team 1', INLINE_POINTS + 1)
    await writeFile(team1, grown)
    await scan()
    const copy = path.join(path.dirname(current), 'Team1 copy.gpx')
    await writeFile(copy, grown)
    await scan(copy)
    await writeFile(copy, gpxTrack('Team 3', INLINE_POINTS, 900))
    await scan(copy)
    await restart()
    expect((await tracks()).find((row) => row.id === sharedId)).toMatchObject({ source_path: team1, outing_id: outingId })
    expect(await events('gpx_import_outing_cleared')).toEqual([])
  }, 60_000)

  it('keeps the outing of a file that grew by itself before it was copied', async () => {
    await writeFile(team1, gpxTrack('Team 1', INLINE_POINTS))
    const sharedId = (await scan(team1)).imports[0]!.id
    const outingId = await assignOuting(sharedId, 'Team 1 outing')
    const grown = gpxTrack('Team 1', INLINE_POINTS + 1)
    await writeFile(team1, grown)
    await scan(team1)
    await writeFile(current, grown)
    await scan()
    await restart()
    expect(await tracks()).toMatchObject([{ id: sharedId, outing_id: outingId }])
    await writeFile(current, gpxTrack('Team 2', INLINE_POINTS, 500))
    await scan()
    expect(await tracks()).toMatchObject([{ outing_id: null }, { id: sharedId, outing_id: outingId }])
  }, 60_000)

  it('records an interrupted re-import of the shared bytes as a failure, not as saved', async () => {
    const original = gpxTrack('Team 1', INLINE_POINTS)
    await shareOneTrack(original)
    const other = gpxTrack('Team 2', INLINE_POINTS, 500)
    await writeFile(current, other)
    const newId = (await scan()).imports[0]!.id
    await writeFile(current, original)
    stopWorker = 'retained'
    await expect(scan(current)).rejects.toThrow(/exited with code 17/u)
    expect(await read('SELECT status, failed_files FROM gpx_import_batches ORDER BY rowid DESC LIMIT 1'))
      .toEqual([{ status: 'interrupted', failed_files: 1 }])
    expect(await read('SELECT source_path, content_sha256 FROM gpx_import_failures'))
      .toEqual([{ source_path: current, content_sha256: sha256(original) }])

    stopWorker = false
    expect((await scan()).failures).toEqual([])
    expect((await tracks()).find((row) => row.id === newId)).toMatchObject({ content_sha256: sha256(original) })
  }, 60_000)

  it('leaves nothing staged or moved when saving a separated file fails, and the next scan finishes it', async () => {
    const original = gpxTrack('Team 1', CHUNKED_POINTS)
    const sharedId = await shareOneTrack(original)
    await writeFile(current, gpxTrack('Team 2', CHUNKED_POINTS, 500))
    const db = new Database((await store.info()).database_path)
    try {
      db.exec("CREATE TRIGGER fail_split BEFORE INSERT ON gpx_evidence_points BEGIN SELECT RAISE(ABORT, 'disk trouble'); END")
      expect((await scan()).failures).toEqual([{ sourcePath: current, reason: 'disk trouble' }])
      expect(await tracks()).toMatchObject([{ id: sharedId, source_path: current, display_name: 'Current' }])
      expect(await read("SELECT id FROM gpx_import_revisions WHERE import_state = 'staging'")).toEqual([])
      expect(await events('gpx_import_source_reassigned')).toEqual([])
      db.exec('DROP TRIGGER fail_split')
    } finally {
      db.close()
    }
    expect((await scan()).failures).toEqual([])
    expect((await tracks()).map((row) => row.source_path)).toEqual([current, team1])
    await expectSettled()
  }, 60_000)
})
