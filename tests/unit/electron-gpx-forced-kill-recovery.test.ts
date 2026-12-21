import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as new (path: string, options?: Readonly<Record<string, unknown>>) => {
  close(): void
  prepare(sql: string): {
    get(...params: readonly unknown[]): Record<string, unknown> | undefined
  }
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Readonly<Record<string, unknown>>) => {
    createMission(input: { readonly name: string }): Promise<{ readonly id: string }>
    importGpxEvidencePaths(input: { missionId: string, paths: string[] }): Promise<unknown>
    prepareClose(): Promise<void>
    close(): void
  }
}

describe('GPX import forced-kill recovery [DON-274]', () => {
  let root: string | null = null
  let child: ChildProcess | null = null

  afterEach(async () => {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    child = null
    if (root !== null) await rm(root, { recursive: true, force: true })
    root = null
  })

  for (const phase of ['pending', 'retained', 'acknowledged'] as const) {
    it(`recovers an actual SIGKILL at the ${phase} boundary [DON-432]`, async () => {
      root = await mkdtemp(path.join(tmpdir(), `sartracker-gpx-kill-${phase}-`))
      const store = createElectronMissionStore({ userDataPath: root, readAdminRoster: async () => [] })
      const mission = await store.createMission({ name: `Forced kill ${phase}` })
      await store.prepareClose()
      store.close()
      const sourcePath = path.join(root, `${phase}.gpx`)
      const points = Array.from({ length: 60 }, (_, i) => `<trkpt lat="${52 + i / 1000}" lon="-9.7"/>`).join('')
      const source = `<gpx version="1.1"><trk><trkseg>${points}</trkseg></trk></gpx>`
      await writeFile(sourcePath, source)

      child = fork(
        path.join(process.cwd(), 'tests/fixtures/gpx-import-kill-child.cjs'),
        [root, mission.id, sourcePath, phase],
        { silent: true },
      )
      const databasePath = path.join(root, 'mission-store.sqlite')
      if (phase === 'acknowledged') {
        const [result] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) })
        expect(result).toEqual({ imported: 1, failures: 0 })
      } else {
        await waitForReceiptStatus(databasePath, phase, child)
      }
      child.kill('SIGKILL')
      const [, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
      expect(signal).toBe('SIGKILL')

      const recoveredStore = createElectronMissionStore({
        userDataPath: root,
        readAdminRoster: async () => [],
      })
      const database = new Database(databasePath, { readonly: true })
      try {
        if (phase !== 'acknowledged') await waitForRecoveredReceipt(databasePath, mission.id)
        const published = phase === 'acknowledged'
        expect(database.prepare('SELECT status, completed_files, failed_files FROM gpx_import_batches').get())
          .toEqual(published
            ? { status: 'completed', completed_files: 1, failed_files: 0 }
            : { status: 'interrupted', completed_files: 0, failed_files: 1 })
        expect(database.prepare('SELECT status FROM gpx_import_source_receipts').get())
          .toEqual({ status: published ? 'settled' : 'failed' })
        expect(database.prepare('SELECT COUNT(*) AS n FROM gpx_import_failures').get()).toEqual({ n: published ? 0 : 1 })
        const revisions = database.prepare('SELECT COUNT(*) AS n FROM gpx_import_revisions')
        expect(revisions.get()).toEqual({ n: published ? 1 : 0 })
        if (published) {
          expect(database.prepare('SELECT source_bytes_base64 FROM gpx_import_revisions').get())
            .toEqual({ source_bytes_base64: Buffer.from(source).toString('base64') })
        }
        await recoveredStore.importGpxEvidencePaths({ missionId: mission.id, paths: [sourcePath] })
        expect(revisions.get()).toEqual({ n: 1 })
        expect(database.prepare('SELECT COUNT(*) AS n FROM gpx_evidence_points').get()).toEqual({ n: 60 })
        expect(database.prepare("SELECT COUNT(*) AS n FROM gpx_import_source_receipts WHERE status = 'settled'").get())
          .toEqual({ n: published ? 2 : 1 })
        if (published) return
        checkInterruptedSource(database, mission.id, phase)
      } finally {
        database.close()
        await recoveredStore.prepareClose()
        recoveredStore.close()
      }
    }, 15_000)
  }
})

/** Checks what was retained before the unsuccessful attempt stopped. */
function checkInterruptedSource(database: InstanceType<typeof Database>, missionId: string, phase: 'pending' | 'retained') {
  const failure = database.prepare(`SELECT content_sha256, source_bytes_base64, reason
    FROM gpx_import_failures WHERE mission_id = ?`).get(missionId)
  expect(failure?.reason).toMatch(phase === 'retained'
    ? /after source bytes were retained/u
    : /before source bytes were retained/u)
  if (phase === 'retained') {
    expect(failure?.content_sha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(failure?.source_bytes_base64).toBeTypeOf('string')
  } else {
    expect(failure?.content_sha256).toBeNull()
    expect(failure?.source_bytes_base64).toBeNull()
  }
}

/** Waits for the bounded startup recovery turns to publish explicit failure evidence. */
async function waitForRecoveredReceipt(databasePath: string, missionId: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const database = new Database(databasePath, { readonly: true, fileMustExist: true })
    const receipt = database.prepare(`SELECT status FROM gpx_import_source_receipts
      WHERE mission_id = ?`).get(missionId)
    database.close()
    if (receipt?.status === 'failed') return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for bounded GPX receipt recovery.')
}

/** Waits until the child has durably reached the requested receipt lifecycle state. */
async function waitForReceiptStatus(
  databasePath: string,
  expectedStatus: 'pending' | 'retained',
  child: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`GPX import child exited before ${expectedStatus} receipt evidence was observed.`)
    }
    try {
      const database = new Database(databasePath, { readonly: true, fileMustExist: true })
      const row = database.prepare(`SELECT status FROM gpx_import_source_receipts
        ORDER BY updated_at DESC LIMIT 1`).get()
      database.close()
      if (row?.status === expectedStatus) return
    } catch {
      // The child may still be opening the existing store.
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for durable ${expectedStatus} GPX receipt evidence.`)
}
