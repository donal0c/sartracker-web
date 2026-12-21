import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { runGpxEvidenceImportInWorker } = require('../../electron/gpx-evidence-import-runner.cjs')

it.each(['inline', 'chunked', 'full', 'wal', 'exception'])('checks GPX writer durability before import (%s) [DON-432]', async (mode) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'gpx-writer-'))
  const observed: unknown[] = []
  const createWorker = ({ workerData }: { workerData: Record<string, unknown> }) => {
    const worker = new Worker(path.resolve('tests/fixtures/gpx-durability-worker.cjs'), {
      workerData: { ...workerData, refuse: mode },
    })
    worker.on('message', (message) => {
      if (message.type === 'writer') observed.push(message)
    })
    return worker
  }
  const store = createElectronMissionStore({
    userDataPath,
    runGpxEvidenceImportInWorker: (input: Record<string, unknown>) =>
      runGpxEvidenceImportInWorker({ ...input, createWorker }),
  })
  try {
    const { id: missionId } = await store.createMission({ name: 'GPX writer' })
    const { database_path: databasePath, synchronous_mode: mainMode } = await store.info()
    expect(mainMode).toBe(2)
    const sourcePath = path.join(userDataPath, 'track.gpx')
    const points = Array.from({ length: mode === 'chunked' ? 60 : 2 },
      (_, i) => `<trkpt lat="${52 + i / 1000}" lon="-9"/>`).join('')
    await writeFile(sourcePath, `<gpx><trk><trkseg>${points}</trkseg></trk></gpx>`)
    const paths = [sourcePath]
    if (mode === 'inline' || mode === 'chunked') {
      // Exercise both ways receipts start, directly in the worker and via the store.
      const result = mode === 'inline'
        ? await runGpxEvidenceImportInWorker({ databasePath, missionId, paths, createWorker })
        : await store.importGpxEvidencePaths({ missionId, paths })
      expect(result.imports).toHaveLength(1)
      expect(observed.length).toBeGreaterThan(0)
      for (const writer of observed) expect(writer).toMatchObject({ journal: 'wal', synchronous: mainMode })
    } else {
      await expect(store.importGpxEvidencePaths({ missionId, paths })).rejects.toThrow(
        /cannot confirm safe storage.*keep.*original.*0 of 1 GPX/iu,
      )
      expect(observed).toEqual([])
      const db = new Database(databasePath, { readonly: true })
      try {
        expect(db.prepare('SELECT status FROM gpx_import_source_receipts').all()).toEqual([{ status: 'failed' }])
        expect(db.prepare('SELECT * FROM gpx_track_imports').all()).toEqual([])
      } finally {
        db.close()
      }
    }
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
