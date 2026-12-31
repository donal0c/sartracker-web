import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

type Row = Readonly<Record<string, unknown>>
type ReplayQuery = {
  readonly missionId: string
  readonly selectedTime: string
  readonly trackLimit: number
  readonly objectLimit?: number
  readonly replayGeneration?: number
  readonly outingIds?: readonly string[]
  readonly cursor?: string
  readonly objectCursor?: string
  readonly objectDetails?: { readonly objectType: string; readonly objectId: string; readonly offset: number }
}
type ReplayObject = {
  readonly object_id: string
  readonly version_sequence: number
  readonly operation: string
  readonly recorded_at: string
  readonly state: Row
}
type ReplayTrack = { readonly evidence_id: string; readonly lat: number; readonly recorded_at: string }
type TrackPage = {
  readonly tracks: readonly ReplayTrack[]
  readonly totalTrackCount: number
  readonly previousCursor: string | null
  readonly nextCursor: string | null
}
type ObjectPage = {
  readonly objects: readonly ReplayObject[]
  readonly totalObjectCount: number
  readonly nextObjectCursor: string | null
  readonly objectDetails?: { readonly versionSequence: number; readonly fragment: string }
}
type ReplayState = TrackPage & ObjectPage & {
  readonly replayGeneration: number
  readonly staticGpxPointCount: number
  readonly staticGpxEvidence: readonly { readonly import_id: string; readonly revision_sequence: number }[]
  readonly availableOutingIds: readonly string[]
}
type Store = {
  createMission(input: Row): Promise<{ readonly id: string }>
  createOuting(input: Row): Promise<{ readonly id: string }>
  upsertMarker(input: Row): Promise<{ readonly id: string }>
  deleteMarker(markerId: string): Promise<boolean>
  upsertDrawing(input: Row): Promise<{ readonly id: string }>
  endOuting(input: Row): Promise<unknown>
  upsertGpxImport(input: Row): Promise<{ readonly id: string }>
  assignGpxImportToOuting(input: Row): Promise<unknown>
  listMissionObjectVersions(input: Row): Promise<readonly ReplayObject[]>
  readMissionReplay(input: ReplayQuery): Promise<ReplayState>
  readMissionReplayTrackChunk(input: ReplayQuery): Promise<TrackPage>
  readMissionReplayObjectChunk(input: ReplayQuery): Promise<ObjectPage>
  readMissionReplayFilterPage(input: ReplayQuery & { readonly filterKind: 'outing' }): Promise<{
    readonly entries: readonly string[]
    readonly totalCount: number
  }>
  info(): Promise<{ readonly database_path: string }>
  prepareClose(): Promise<void>
  close(): void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { readonly userDataPath: string }): Store
}

const { EARLIER_RECORDED_TIME_ORDER, readMissionReplayState } = require('../../electron/mission-replay-query.cjs') as {
  readonly EARLIER_RECORDED_TIME_ORDER: symbol
  readMissionReplayState(
    database: InstanceType<typeof Database>, input: ReplayQuery & { readonly versionOrder?: unknown },
  ): ReplayState
}

const MISSION_START = '2026-08-27T09:00:00.000Z'
const FAST_CLOCK = '2026-08-27T10:10:00.000Z'
const CORRECTED_CLOCK = '2026-08-27T10:02:00.000Z'
const AFTER_BOTH = '2026-08-27T10:20:00.000Z'
/** The time Replay is opened, once the corrected clock has passed every saved version. */
const REPLAY_OPENED = '2026-08-27T10:30:00.000Z'
const MARKER = {
  type: 'clue', name: 'Boot print', description: 'First position', lat: 52.0599, lon: -9.5045,
  irish_grid_e: 480000, irish_grid_n: 580000, display_order: 0, updated_by: 'Coordinator One',
} as const
const DRAWING = {
  type: 'line', name: 'Search line', display_order: 0, geometry_json: JSON.stringify({
    type: 'LineString', coordinates: [[-9.7, 52], [-9.71, 52.01]],
  }),
} as const

/** Builds one GPX save of dated points plus one undated point at the given latitude. */
function gpxImport(fileName: string, lat: number, datedPoints: number): Row {
  const points = Array.from({ length: datedPoints + 1 }, (_, index) => ({
    segment_index: 0, point_index: index, track_name: 'Team', lat, lon: -9.7, elevation: null,
    timestamp: index < datedPoints ? `2026-08-27T09:1${index}:00.000Z` : null,
  }))
  return {
    source_path: `/evidence/${fileName}`, file_name: fileName, display_name: fileName,
    geometry_json: JSON.stringify({
      type: 'MultiLineString', coordinates: [points.map((point) => [point.lon, point.lat])],
    }),
    content_sha256: createHash('sha256').update(`${fileName}:${lat}`).digest('hex'),
    timing_class: 'partially_dated', points,
  }
}

describe('Replay after the laptop clock is corrected [DON-489]', () => {
  let userDataPath: string
  let store: Store
  let missionId: string
  let query: ReplayQuery

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(MISSION_START)
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-clock-'))
    store = createElectronMissionStore({ userDataPath })
    missionId = (await store.createMission({ name: 'Clock correction' })).id
    query = { missionId, selectedTime: AFTER_BOTH, trackLimit: 100 }
  })

  afterEach(async () => {
    vi.useRealTimers()
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it.each([AFTER_BOTH, FAST_CLOCK])('shows a moved marker at its last saved position at %s', async (selectedTime) => {
    vi.setSystemTime(FAST_CLOCK)
    const { id } = await store.upsertMarker({ mission_id: missionId, ...MARKER })
    vi.setSystemTime(CORRECTED_CLOCK)
    await store.upsertMarker({ mission_id: missionId, ...MARKER, id, lat: 52.1, description: 'Moved' })

    vi.setSystemTime(REPLAY_OPENED)
    const replay = await store.readMissionReplay({ ...query, selectedTime })
    expect(replay.objects).toMatchObject([{
      object_id: id, version_sequence: 2, recorded_at: CORRECTED_CLOCK, state: { lat: 52.1 },
    }])
    const details = await store.readMissionReplayObjectChunk({
      ...query, selectedTime, replayGeneration: replay.replayGeneration,
      objectDetails: { objectType: 'marker', objectId: id, offset: 0 },
    })
    expect(details.objectDetails?.versionSequence).toBe(2)
    expect(JSON.parse(details.objectDetails?.fragment ?? '')).toMatchObject({ lat: 52.1 })
  })

  it('shows a removed marker as removed and keeps the recorded times as saved', async () => {
    vi.setSystemTime(FAST_CLOCK)
    const { id } = await store.upsertMarker({ mission_id: missionId, ...MARKER })
    vi.setSystemTime(CORRECTED_CLOCK)
    await store.deleteMarker(id)

    vi.setSystemTime(REPLAY_OPENED)
    const replay = await store.readMissionReplay(query)
    expect(replay.objects).toMatchObject([{
      object_id: id, version_sequence: 2, operation: 'retired', state: { retired_at: CORRECTED_CLOCK },
    }])
    const versions = await store.listMissionObjectVersions({ missionId, objectType: 'marker', objectId: id })
    expect(versions.map(({ version_sequence, recorded_at }) => [version_sequence, recorded_at]).sort())
      .toEqual([[1, FAST_CLOCK], [2, CORRECTED_CLOCK]])
  })

  it('shows an edited drawing as last saved, and pages objects without repeats or gaps', async () => {
    vi.setSystemTime(FAST_CLOCK)
    const { id: drawingId } = await store.upsertDrawing({ mission_id: missionId, ...DRAWING })
    const { id: markerId } = await store.upsertMarker({ mission_id: missionId, ...MARKER })
    vi.setSystemTime(CORRECTED_CLOCK)
    await store.upsertDrawing({ mission_id: missionId, ...DRAWING, id: drawingId, name: 'Renamed line' })
    await store.upsertMarker({ mission_id: missionId, ...MARKER, id: markerId, lat: 52.1 })

    vi.setSystemTime(REPLAY_OPENED)
    const first = await store.readMissionReplay({ ...query, objectLimit: 1 })
    expect(first.totalObjectCount).toBe(2)
    const second = await store.readMissionReplayObjectChunk({
      ...query, objectLimit: 1, replayGeneration: first.replayGeneration,
      objectCursor: first.nextObjectCursor ?? undefined,
    })
    expect(second.nextObjectCursor).toBeNull()
    expect([...first.objects, ...second.objects]).toMatchObject([
      { object_id: drawingId, version_sequence: 2, state: { name: 'Renamed line' } },
      { object_id: markerId, version_sequence: 2, state: { lat: 52.1 } },
    ])
  })

  it('still hides versions recorded after the selected time', async () => {
    vi.setSystemTime(CORRECTED_CLOCK)
    const { id } = await store.upsertMarker({ mission_id: missionId, ...MARKER })
    vi.setSystemTime(FAST_CLOCK)
    await store.upsertMarker({ mission_id: missionId, ...MARKER, id, lat: 52.1 })

    vi.setSystemTime(REPLAY_OPENED)
    const read = async (selectedTime: string) =>
      (await store.readMissionReplay({ ...query, selectedTime })).objects.map((row) => row.version_sequence)
    await expect(read('2026-08-27T10:01:00.000Z')).resolves.toEqual([])
    await expect(read('2026-08-27T10:05:00.000Z')).resolves.toEqual([1])
    await expect(read(AFTER_BOTH)).resolves.toEqual([2])
  })

  it('uses the last saved GPX revision for points, counts, undated evidence and paging', async () => {
    vi.setSystemTime(FAST_CLOCK)
    const { id: teamId } = await store.upsertGpxImport({ mission_id: missionId, ...gpxImport('team.gpx', 52.1, 3) })
    await store.upsertGpxImport({ mission_id: missionId, ...gpxImport('other.gpx', 52.3, 4) })
    vi.setSystemTime(CORRECTED_CLOCK)
    await store.upsertGpxImport({ mission_id: missionId, id: teamId, ...gpxImport('team.gpx', 52.2, 5) })
    expect(readRevisions((await store.info()).database_path, teamId))
      .toEqual([[1, FAST_CLOCK], [2, CORRECTED_CLOCK]])

    vi.setSystemTime(REPLAY_OPENED)
    const replay = await store.readMissionReplay(query)
    expect(replay.totalTrackCount).toBe(9)
    expect(replay.tracks.filter((track) => track.lat === 52.2)).toHaveLength(5)
    expect(replay.tracks.filter((track) => track.lat === 52.3)).toHaveLength(4)
    expect(replay.staticGpxPointCount).toBe(2)
    expect(replay.staticGpxEvidence.find((entry) => entry.import_id === teamId)?.revision_sequence).toBe(2)

    const allIds = replay.tracks.map((track) => track.evidence_id)
    const pages: TrackPage[] = [await store.readMissionReplay({ ...query, trackLimit: 2 })]
    for (let next = pages[0]?.nextCursor; next; next = pages.at(-1)?.nextCursor) {
      pages.push(await store.readMissionReplayTrackChunk({ ...query, trackLimit: 2, cursor: next }))
    }
    expect(pages.flatMap((page) => page.tracks.map((track) => track.evidence_id))).toEqual(allIds)
    const backwards: TrackPage[] = []
    for (let previous = pages.at(-1)?.previousCursor; previous; previous = backwards[0]?.previousCursor) {
      backwards.unshift(await store.readMissionReplayTrackChunk({ ...query, trackLimit: 2, cursor: previous }))
    }
    expect(backwards.map((page) => page.tracks)).toEqual(pages.slice(0, -1).map((page) => page.tracks))
  })

  it('recomputes the earlier order only for the verifier, never for a request that names it', async () => {
    vi.setSystemTime(FAST_CLOCK)
    const { id } = await store.upsertGpxImport({ mission_id: missionId, ...gpxImport('team.gpx', 52.1, 3) })
    vi.setSystemTime(CORRECTED_CLOCK)
    await store.upsertGpxImport({ mission_id: missionId, id, ...gpxImport('team.gpx', 52.2, 5) })

    vi.setSystemTime(REPLAY_OPENED)
    const db = new Database((await store.info()).database_path, { readonly: true })
    try {
      const read = (versionOrder: unknown) => {
        const { totalTrackCount, tracks, staticGpxEvidence } = readMissionReplayState(db, { ...query, versionOrder })
        return [totalTrackCount, tracks[0]?.lat, staticGpxEvidence[0]?.revision_sequence]
      }
      expect(read(EARLIER_RECORDED_TIME_ORDER)).toEqual([3, 52.1, 1])
      expect(read('earlier-recorded-time-order')).toEqual([5, 52.2, 2])
    } finally {
      db.close()
    }
  })

  it('uses the last saved GPX outing for the outing choices and the outing filter', async () => {
    vi.setSystemTime('2026-08-27T09:50:00.000Z')
    const firstOuting = await store.createOuting({
      mission_id: missionId, label: 'First', started_at: '2026-08-27T09:05:00.000Z',
    })
    await store.endOuting({
      mission_id: missionId, outing_id: firstOuting.id, ended_at: '2026-08-27T09:25:00.000Z',
    })
    const secondOuting = await store.createOuting({
      mission_id: missionId, label: 'Second', started_at: '2026-08-27T09:30:00.000Z',
    })
    const track = gpxImport('team.gpx', 52.1, 3)
    const { id: importId } = await store.upsertGpxImport({ mission_id: missionId, ...track })
    const assign = (outingId: string, revision: number) => store.assignGpxImportToOuting({
      import_id: importId, outing_id: outingId, assigned_by: 'Coordinator One',
      expected_source_path: track.source_path, expected_revision_sequence: revision,
    })
    vi.setSystemTime(FAST_CLOCK)
    await assign(firstOuting.id, 1)
    vi.setSystemTime(CORRECTED_CLOCK)
    // The first assignment created revision 2 even though the clock moved back.
    await assign(secondOuting.id, 2)

    vi.setSystemTime(REPLAY_OPENED)
    const replay = await store.readMissionReplay(query)
    expect(replay.availableOutingIds).toEqual([secondOuting.id])
    await expect(store.readMissionReplayFilterPage({ ...query, filterKind: 'outing' }))
      .resolves.toMatchObject({ entries: [secondOuting.id], totalCount: 1 })
    await expect(store.readMissionReplay({ ...query, outingIds: [secondOuting.id] }))
      .resolves.toMatchObject({ totalTrackCount: 3, staticGpxPointCount: 1 })
    await expect(store.readMissionReplay({ ...query, outingIds: [firstOuting.id] }))
      .resolves.toMatchObject({ totalTrackCount: 0, staticGpxPointCount: 0, tracks: [], staticGpxEvidence: [] })
  })
})

/** Reads one import's saved revision order and its unmodified recorded times. */
function readRevisions(databasePath: string, importId: string): readonly (readonly [number, string])[] {
  const db = new Database(databasePath, { readonly: true })
  try {
    const rows = db.prepare(`SELECT revision_sequence, recorded_at FROM gpx_import_revisions
      WHERE import_id = ? ORDER BY revision_sequence`).all(importId) as {
      revision_sequence: number; recorded_at: string
    }[]
    return rows.map((row) => [row.revision_sequence, row.recorded_at] as const)
  } finally {
    db.close()
  }
}
