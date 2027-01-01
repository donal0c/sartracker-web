import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { parseGpxFile } from '../../src/features/gpx/gpx-parser'
import { describeGpxMapCoverage } from '../../src/features/gpx/read-gpx-map-projection'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { createSavedGpxMapReader } = require('../../electron/gpx-saved-map.cjs')
const { runMissionReplayInWorker } = require('../../electron/mission-replay-runner.cjs')
const { createMissionReplayMapReader } = require('../../electron/mission-replay-map-reader.cjs')
const { readMissionReplayState } = require('../../electron/mission-replay-query.cjs')
const { enableGpxDisplay, prepareGpxDisplay, displayWarnings } = require('../../electron/gpx-replay-display.cjs')
const Database = require('better-sqlite3')

/** Two unambiguous legs, with an explicit or absent fix between them. */
function source(middle: string): string {
  const points = [0, 1, 2, 3, 4].map((index) =>
    `<trkpt lon="-9" lat="${index === 2 && middle === 'invalid' ? 100 : 52 + index / 100}">`
    + `<time>2026-03-01T10:0${index}:00Z</time>${index === 2 && middle !== 'invalid' ? middle : ''}</trkpt>`)
  return `<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${points.join('')}</trkseg></trk></gpx>`
}

const legs = [[[-9, 52], [-9, 52.01]], [[-9, 52.03], [-9, 52.04]]]

it.each(['interrupted worker', 'page byte limit'])('rechecks only unfinished old tracks (%s) [DON-527]', async cause => {
  const directory = await mkdtemp(path.join(tmpdir(), 'gpx-map-retry-'))
  const databasePath = path.join(directory, 'saved.sqlite')
  const readPage = createSavedGpxMapReader(databasePath)
  const original = source('<fix>none</fix>')
  const last = {
    id: 'later', revision_sequence: 1, metadata_json: null, display_name: 'Later',
    content_sha256: createHash('sha256').update(original).digest('hex'),
    geometry_json: JSON.stringify({ type: 'MultiLineString', coordinates: [legs.flat()] }),
  }
  const page = { entries: [last], undrawn: [], totalActive: 1, truncated: false }
  try {
    if (cause === 'interrupted worker') {
      // The worker cannot open the source database yet. It becomes readable on the next refresh.
      expect(describeGpxMapCoverage(await readPage(page))).toContain('Unverified GPX')
    }
    const db = new Database(databasePath)
    try {
      db.exec(`CREATE TABLE gpx_import_revisions(import_id TEXT PRIMARY KEY, revision_sequence INTEGER,
        source_revision_sequence INTEGER, content_sha256 TEXT, source_bytes_base64 TEXT)`)
      const insert = db.prepare('INSERT INTO gpx_import_revisions VALUES (?,1,1,?,?)')
      insert.run(last.id, last.content_sha256, Buffer.from(original).toString('base64'))
      if (cause === 'page byte limit') {
        const padded = source('').padEnd(8 * 1024 * 1024)
        const hash = createHash('sha256').update(padded).digest('hex')
        for (const id of ['first', 'second']) {
          insert.run(id, hash, Buffer.from(padded).toString('base64'))
          page.entries.unshift({ ...last, id, content_sha256: hash })
        }
        page.totalActive = page.entries.length
        const partial = await readPage(page)
        expect(describeGpxMapCoverage(partial)).toContain('Unverified GPX')
        expect(partial.entries.at(-1).positionUnverified).toBe(true)
      }
    } finally { db.close() }
    const recovered = await readPage(page)
    expect(describeGpxMapCoverage(recovered)).toContain('GPX gaps')
    expect(describeGpxMapCoverage(recovered)).not.toContain('unverified')
    expect(JSON.parse(recovered.entries.at(-1).geometry_json).coordinates).toEqual(legs)
    await rm(databasePath)
    expect(await readPage(page)).toEqual(recovered)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
const cases = [
  ['<fix> <![CDATA[none]]> </fix>', 'no_fix'],
  ['invalid', 'invalid_coordinates'],
  ['', null],
  ['<fix>3d</fix>', null],
  ['<extensions><fix>none</fix></extensions>', null],
  ['<fix xmlns="urn:vendor">none</fix>', null],
] as const

it('keeps unverifiable old positions visible with explicit warnings on both maps [DON-527]', async () => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'gpx-unverified-'))
  const store = createElectronMissionStore({ userDataPath })
  try {
    const { id: missionId } = await store.createMission({ name: 'GPX unverified' })
    const file = path.join(userDataPath, 'old.gpx')
    await writeFile(file, source(''))
    await store.importGpxEvidencePaths({ missionId, paths: [file] })
    const db = new Database((await store.info()).database_path)
    try {
      for (const table of ['gpx_import_revisions', 'gpx_track_imports']) {
        db.prepare(`UPDATE ${table} SET source_bytes_base64=NULL, metadata_json=NULL`).run()
      }
    } finally { db.close() }
    for (let read = 0; read < 2; read++) {
      const page = await store.listGpxMapProjectionPage({ missionId })
      expect(JSON.parse(page.entries[0].geometry_json).coordinates[0]).toHaveLength(5)
      expect(describeGpxMapCoverage(page)).toContain('Unverified GPX tracks')
      const replay = await store.readMissionReplay({ missionId, selectedTime: new Date().toISOString(), trackLimit: 100 })
      expect(replay.tracks).toHaveLength(5)
      expect(replay.limitations).toContainEqual(expect.objectContaining({ code: 'gpx_position_unverified' }))
    }
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it('keeps bounded old-source decisions across a cold worker and repeated pages [DON-527]', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE gpx_track_imports(id TEXT PRIMARY KEY);
      CREATE TABLE gpx_import_revisions(import_id TEXT PRIMARY KEY, source_revision_sequence INTEGER,
        revision_sequence INTEGER, mission_id TEXT, recorded_at TEXT, import_state TEXT, outing_id TEXT,
        content_sha256 TEXT, source_bytes_base64 TEXT, metadata_json TEXT)`)
    const insert = db.prepare("INSERT INTO gpx_import_revisions VALUES (?,1,1,'test','2026','complete',NULL,?,?,NULL)")
    const large = source('<fix>none</fix>').replace('</trkseg>', '<trkpt lat="52" lon="-9"><fix>none</fix></trkpt>'.repeat(8192) + '</trkseg>')
    for (let i = 0; i < 513; i++) {
      const id = String(i).padStart(3, '0')
      const bytes = Buffer.from(i === 0 ? large : i === 1 ? 'unreadable' : source(''))
      db.prepare('INSERT INTO gpx_track_imports VALUES (?)').run(id)
      insert.run(id, createHash('sha256').update(bytes).digest('hex'), bytes.toString('base64'))
    }
    const state = enableGpxDisplay(db)
    for (let read = 0; read < 2; read++) {
      prepareGpxDisplay(db, { missionId: 'test', selectedTime: '2027' }, 'ORDER BY revisions.revision_sequence DESC',
        '? IS NOT NULL', { sql: '', params: [] })
      expect(displayWarnings(db)).toMatchObject([
        { code: 'gpx_position_omitted', count: 1 },
        { code: 'gpx_position_unverified', count: 2 },
      ])
      expect(state.cache.size).toBe(512)
      expect(db.prepare("SELECT gpx_position_usable('000', 0, 0) AS usable").get().usable).toBe(0)
    }
  } finally { db.close() }
})

it.each(['<fix>none</fix>', 'invalid', '<fix>3d</fix>'])('projects old saved tracks from original bytes without rewriting evidence (%s) [DON-527]', async middle => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'gpx-legacy-'))
  const store = createElectronMissionStore({ userDataPath })
  try {
    const { id: missionId } = await store.createMission({ name: 'GPX legacy' })
    const file = path.join(userDataPath, 'trail.gpx')
    await writeFile(file, source(''))
    await store.importGpxEvidencePaths({ missionId, paths: [file] })
    const db = new Database((await store.info()).database_path)
    const original = Buffer.from(source(middle))
    const hash = createHash('sha256').update(original).digest('hex')
    try {
      // Recreate the old parser's continuous geometry and receipt, then project from SQLite alone.
      for (const table of ['gpx_import_revisions', 'gpx_track_imports']) {
        db.prepare(`UPDATE ${table} SET source_bytes_base64=?, content_sha256=?,
          metadata_json=json_remove(metadata_json, '$.positionGapCount')`).run(original.toString('base64'), hash)
      }
      if (middle === 'invalid') db.prepare('DELETE FROM gpx_evidence_points WHERE point_index=2').run()
      await rm(file)
      const before = db.prepare('SELECT * FROM gpx_import_revisions').all()
      const gap = middle !== '<fix>3d</fix>'
      const databasePath = (await store.info()).database_path
      const query = { missionId, selectedTime: new Date().toISOString(), trackLimit: 100 }
      const originalState = readMissionReplayState(db, query)
      expect(originalState.totalTrackCount).toBe(middle === 'invalid' ? 4 : 5)
      const archived = await runMissionReplayInWorker({ databasePath, query, archiveReview: true, archiveSessionDirectory: userDataPath, kind: 'state' })
      expect(archived.totalTrackCount).toBe(gap ? 4 : 5)
      const reader = createMissionReplayMapReader({ databasePath, missionId })
      try {
        const map = await reader.read({ query, kind: 'state' })
        expect(map.tracks).toEqual(archived.tracks)
      } finally {
        reader.retire()
        await reader.workerExited
      }
      for (let read = 0; read < 2; read += 1) {
        const page = await store.listGpxMapProjectionPage({ missionId })
        expect(JSON.parse(page.entries[0].geometry_json).coordinates).toEqual(gap ? legs : [[...legs[0]!, [-9, 52.02], ...legs[1]!]])
        expect(Boolean(describeGpxMapCoverage(page))).toBe(gap)
        const replay = await store.readMissionReplay({ missionId, selectedTime: new Date().toISOString(), trackLimit: 2 })
        expect(replay.totalTrackCount).toBe(gap ? 4 : 5)
        expect(replay.limitations.some(({ code }: { code: string }) => code === 'gpx_position_gap')).toBe(gap)
        const next = await store.readMissionReplayTrackChunk({ missionId, selectedTime: replay.selectedTime, trackLimit: 2, cursor: replay.nextCursor })
        expect(next.tracks[0].lat).toBe(gap ? 52.03 : 52.02)
      }
      expect(db.prepare('SELECT * FROM gpx_import_revisions').all()).toEqual(before)
      expect(readMissionReplayState(db, query)).toEqual(originalState)
      await writeFile(file, source(middle))
      const retry = await store.importGpxEvidencePaths({ missionId, paths: [file] })
      expect(retry.failures.length).toBe(gap ? 1 : 0)
      expect(db.prepare('SELECT * FROM gpx_import_revisions').all()).toEqual(before)
      const projected = await store.listGpxMapProjectionPage({ missionId })
      expect(JSON.parse(projected.entries[0].geometry_json).coordinates).toHaveLength(gap ? 2 : 1)
    } finally { db.close() }
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it.each(cases)('keeps only uninterrupted GPX legs in browser imports (%s) [DON-527]', (middle, reason) => {
  const parsed = parseGpxFile({ contents: source(middle), sourcePath: '/trail.gpx', fileName: 'trail.gpx' })
  expect(JSON.parse(parsed.geometryJson).coordinates).toEqual(reason ? legs : [[...legs[0]!, [-9, 52.02], ...legs[1]!]])
  expect(parsed.points.map(point => point.pointIndex)).toEqual(reason ? [0, 1, 3, 4] : [0, 1, 2, 3, 4])
  expect(parsed.rejections).toEqual(reason ? [expect.objectContaining({ reason, pointIndex: 2 })] : [])
})

it.each(cases)('preserves exact bytes and gaps across native import, reopen and Replay (%s) [DON-527]', async (middle, reason) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'gpx-integrity-'))
  let store = createElectronMissionStore({ userDataPath })
  try {
    const { id: missionId } = await store.createMission({ name: 'GPX gap' })
    const file = path.join(userDataPath, 'trail.gpx')
    await writeFile(file, source(middle))
    const result = await store.importGpxEvidencePaths({ missionId, paths: [file] })
    expect(result.failures).toEqual([])
    expect(result.imports[0].positionGapCount ?? 0).toBe(reason ? 1 : 0)
    await store.prepareClose()
    store.close()
    store = createElectronMissionStore({ userDataPath })
    const page = await store.listGpxMapProjectionPage({ missionId })
    expect(JSON.parse(page.entries[0].geometry_json).coordinates).toEqual(reason ? legs : [[...legs[0]!, [-9, 52.02], ...legs[1]!]])
    expect(Boolean(describeGpxMapCoverage(page))).toBe(Boolean(reason))
    const replay = await store.readMissionReplay({ missionId, selectedTime: new Date().toISOString(), trackLimit: 100 })
    expect(replay.tracks).toHaveLength(reason ? 4 : 5)
    expect(replay.limitations.some(({ code }: { code: string }) => code === 'gpx_position_gap')).toBe(Boolean(reason))
    const db = new Database((await store.info()).database_path, { readonly: true })
    try {
      expect(db.prepare('SELECT source_bytes_base64 FROM gpx_import_revisions').get().source_bytes_base64)
        .toBe(Buffer.from(source(middle)).toString('base64'))
      expect(db.prepare('SELECT reason, point_index FROM gpx_evidence_rejections').all())
        .toEqual(reason ? [{ reason, point_index: 2 }] : [])
    } finally { db.close() }
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
