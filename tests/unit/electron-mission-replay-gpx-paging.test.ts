import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')

type ReplayQuery = {
  readonly missionId: string
  readonly selectedTime: string
  readonly trackLimit: number
  readonly cursor?: string
}
type ReplayTrack = {
  readonly evidence_id: string
  readonly source_type: string
  readonly effective_at: string
  readonly recorded_at: string
}
type ReplayChunk = {
  readonly tracks: readonly ReplayTrack[]
  readonly totalTrackCount: number
  readonly previousCursor: string | null
  readonly nextCursor: string | null
}
type Store = {
  createMission(input: { readonly name: string }): Promise<{ readonly id: string }>
  upsertDevice(input: Readonly<Record<string, unknown>>): Promise<unknown>
  importGpxEvidencePaths(input: {
    readonly missionId: string
    readonly paths: readonly string[]
  }): Promise<{ readonly imports: readonly { readonly id: string }[] }>
  readMissionReplayTrackChunk(input: ReplayQuery): Promise<ReplayChunk>
  info(): Promise<{ readonly database_path: string }>
  prepareClose(): Promise<void>
  close(): void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore(options: { readonly userDataPath: string }): Store
}
const { readMissionReplayTrackChunk } = require('../../electron/mission-replay-query.cjs') as {
  readMissionReplayTrackChunk(database: InstanceType<typeof Database>, input: ReplayQuery): ReplayChunk
}

const START_MS = Date.parse('2026-06-29T09:00:00.000Z')
const FILE_COUNT = 3
const POINTS_PER_FILE = 70
const FIX_COUNT = 50

/** Returns the canonical instant a number of seconds after the fixture start. */
function secondsAfterStart(seconds: number): string {
  return new Date(START_MS + seconds * 1_000).toISOString()
}

/**
 * Builds one GPX file whose times tie across files, with two points per instant
 * and one undated point that must never enter the dated Replay track.
 */
function gpxFile(fileIndex: number): string {
  const points = Array.from({ length: POINTS_PER_FILE }, (_, index) => {
    const lat = (52 + fileIndex / 100 + index / 100_000).toFixed(6)
    return `<trkpt lat="${lat}" lon="-9.700000"><time>${secondsAfterStart(Math.floor(index / 2) * 10)}</time></trkpt>`
  })
  return `<gpx version="1.1"><trk><name>Team ${fileIndex}</name><trkseg>${points.join('')}`
    + '<trkpt lat="52.500000" lon="-9.700000"></trkpt></trkseg></trk></gpx>'
}

describe('dated GPX Replay paging [audit P2]', () => {
  let userDataPath: string
  let store: Store
  let query: ReplayQuery
  let expectedIds: readonly string[]

  beforeEach(async () => {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-gpx-paging-'))
    store = createElectronMissionStore({ userDataPath })
    const mission = await store.createMission({ name: 'Replay GPX paging' })
    await store.upsertDevice({
      mission_id: mission.id, device_id: 'device-1', name: 'Device 1',
      color: '#38bdf8', status: 'online',
    })
    const paths = await Promise.all(Array.from({ length: FILE_COUNT }, async (_, index) => {
      const filePath = path.join(userDataPath, `team-${index}.gpx`)
      await writeFile(filePath, gpxFile(index))
      return filePath
    }))
    const { imports } = await store.importGpxEvidencePaths({ missionId: mission.id, paths })
    expect(imports).toHaveLength(FILE_COUNT)

    const db = new Database((await store.info()).database_path)
    try {
      const insertFix = db.prepare(`INSERT INTO positions (
        id, mission_id, device_id, lat, lon, timestamp, received_at, data_origin, timestamp_source
      ) VALUES (?, ?, 'device-1', 52, -9.7, ?, ?, 'live', 'fix')`)
      db.transaction(() => {
        for (let index = 0; index < FIX_COUNT; index += 1) {
          insertFix.run(
            `fix-${String(index).padStart(3, '0')}`, mission.id,
            secondsAfterStart(index * 7), secondsAfterStart(index * 7 + 1),
          )
        }
      })()
      expectedIds = independentTrackOrder(db, mission.id)
    } finally {
      db.close()
    }
    query = { missionId: mission.id, selectedTime: new Date().toISOString(), trackLimit: 60 }
  })

  afterEach(async () => {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it.each([
    { trackLimit: 7 }, { trackLimit: 20 }, { trackLimit: 60 }, { trackLimit: 1_000 },
  ])('reads dated GPX once per $trackLimit-row page in both directions', async ({ trackLimit }) => {
    const gpxReads: string[] = []
    const db = new Database((await store.info()).database_path, {
      readonly: true,
      verbose: (sql) => {
        if (isGpxTrackPageRead(String(sql))) gpxReads.push(String(sql))
      },
    })
    try {
      const pages: ReplayChunk[] = []
      let cursor: string | null | undefined
      while (cursor !== null) {
        const page = readMissionReplayTrackChunk(db, {
          ...query, trackLimit, ...(cursor === undefined ? {} : { cursor }),
        })
        pages.push(page)
        cursor = page.nextCursor
      }
      expect(expectedIds).toHaveLength(FILE_COUNT * POINTS_PER_FILE + FIX_COUNT)
      expect(pages.flatMap(trackIds)).toEqual(expectedIds)
      expect(pages).toHaveLength(Math.ceil(expectedIds.length / trackLimit))
      expect(gpxReads).toHaveLength(pages.length)

      gpxReads.length = 0
      const backwards: ReplayChunk[] = []
      cursor = pages.at(-1)?.previousCursor ?? null
      while (cursor !== null) {
        const page = readMissionReplayTrackChunk(db, { ...query, trackLimit, cursor })
        backwards.unshift(page)
        cursor = page.previousCursor
      }
      expect(backwards.map(trackIds)).toEqual(pages.slice(0, -1).map(trackIds))
      expect(gpxReads).toHaveLength(backwards.length)
    } finally {
      db.close()
    }
  })

  it('returns every mixed fix and GPX point in order through the real Replay worker', async () => {
    const ids: string[] = []
    let cursor: string | null | undefined
    while (cursor !== null) {
      const page = await store.readMissionReplayTrackChunk({
        ...query, trackLimit: 100, ...(cursor === undefined ? {} : { cursor }),
      })
      expect(page.totalTrackCount).toBe(expectedIds.length)
      ids.push(...trackIds(page))
      cursor = page.nextCursor
    }
    expect(ids).toEqual(expectedIds)
  })
})

/** Projects one page to its exact evidence identities in returned order. */
function trackIds(page: ReplayChunk): readonly string[] {
  return page.tracks.map((track) => track.evidence_id)
}

/** Recognises the row-returning dated GPX query, excluding the count query. */
function isGpxTrackPageRead(sql: string): boolean {
  return sql.includes('gpx_evidence_points') && sql.includes("'gpx_source_time'")
}

/** Orders all stored dated evidence in plain JavaScript, independently of the Replay SQL. */
function independentTrackOrder(
  db: InstanceType<typeof Database>,
  missionId: string,
): readonly string[] {
  const fixes = db.prepare('SELECT id, timestamp, received_at FROM positions WHERE mission_id = ?')
    .all(missionId) as { id: string; timestamp: string; received_at: string }[]
  const points = db.prepare(`SELECT points.import_id, points.revision_sequence, points.segment_index,
      points.point_index, points.source_time, revisions.recorded_at
    FROM gpx_evidence_points AS points
    JOIN gpx_import_revisions AS revisions ON revisions.import_id = points.import_id
      AND revisions.revision_sequence = points.revision_sequence
    WHERE revisions.mission_id = ? AND points.source_time IS NOT NULL`).all(missionId) as {
    import_id: string; revision_sequence: number; segment_index: number
    point_index: number; source_time: string; recorded_at: string
  }[]
  const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
  return [
    ...fixes.map((fix) => ({
      id: fix.id, at: fix.timestamp, recordedAt: fix.received_at,
      source: 0, stable: fix.id, segment: 0, point: 0,
    })),
    ...points.map((point) => ({
      id: `${point.import_id}:${point.revision_sequence}:${point.segment_index}:${point.point_index}`,
      at: point.source_time, recordedAt: point.recorded_at,
      source: 1, stable: point.import_id, segment: point.segment_index, point: point.point_index,
    })),
  ].sort((left, right) => compareText(left.at, right.at)
    || compareText(left.recordedAt, right.recordedAt)
    || left.source - right.source
    || compareText(left.stable, right.stable)
    || left.segment - right.segment
    || left.point - right.point)
    .map((entry) => entry.id)
}
