import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
type RecordValue = Readonly<Record<string, unknown>>
type WorkerStart = (input: RecordValue) => Promise<unknown>
type RejectionResult = {
  readonly acknowledgedDeliveryIds: readonly string[]
  readonly health: { readonly state: string; readonly pendingCount: number }
}
type Database = {
  exec: (sql: string) => void
  close: () => void
}
type Store = {
  createMission: (input: RecordValue) => Promise<{ id: string }>
  finishMission: (missionId: string) => Promise<unknown>
  finalizeMission: (missionId: string, custody: RecordValue, context: RecordValue) => Promise<{ archive: { id: string } }>
  startMissionCleanup: (input: RecordValue, context: RecordValue) => Promise<{ state: string }>
  recordIngestRejections: (input: RecordValue) => Promise<RejectionResult>
  setRendererEvidencePending: (input: RecordValue) => Promise<void>
  establishRendererEvidenceProtocol: () => Promise<void>
  listRendererEvidenceScopesAwaitingClosure: () => Promise<readonly RecordValue[]>
  readCoverageClaim: (input: RecordValue, requestId: string) => Promise<{ databaseReady: boolean; blockers: readonly string[] }>
  listIngestAnomalies: (missionId: string) => Promise<readonly unknown[]>
  prepareClose: () => Promise<void>
  close: () => void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (input: {
    userDataPath: string
    startMissionArchiveCreateWorker: WorkerStart
    startArchiveCleanupWorker: WorkerStart
  }) => Store
}
const Database = require('better-sqlite3') as new (file: string) => Database
const { createIngestAnomalyOutbox } = require('../../electron/ingest-anomaly-outbox.cjs') as {
  createIngestAnomalyOutbox: (input: RecordValue) => {
    readRendererEvidencePending: () => Promise<{ missionIds: readonly string[]; uncertain: boolean }>
  }
}
const { startMissionArchiveCreateWorker } = require('../../electron/mission-archive-runner.cjs') as {
  startMissionArchiveCreateWorker: WorkerStart
}
const { startArchiveCleanupWorker } = require('../../electron/archive-cleanup-runner.cjs') as {
  startArchiveCleanupWorker: WorkerStart
}

/** Builds one renderer rejection for the real store delivery boundary. */
function createRejection(deliveryId: string): RecordValue {
  return {
    deliveryId,
    anomalyKey: `anomaly-${deliveryId}`,
    deviceId: 'tracker',
    sourcePositionId: deliveryId,
    reasonClass: 'invalid_coordinates',
    receivedAt: '2026-12-30T12:00:00.000Z',
    canonicalEvidence: { latitude: null },
  }
}

it.each(['finalize', 'cleanup'] as const)(
  'saves live evidence and answers coverage claims while another mission is in %s [audit P4]',
  async (job) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
    let holding = false
    let workerEntered = false
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => { release = resolve })
    /** Runs the real worker, but only once the test lets the held job continue. */
    const hold = (start: WorkerStart): WorkerStart => async (input) => {
      if (holding) {
        workerEntered = true
        await released
      }
      return start(input)
    }
    const store = createElectronMissionStore({
      userDataPath: directory,
      startMissionArchiveCreateWorker: hold(startMissionArchiveCreateWorker),
      startArchiveCleanupWorker: hold(startArchiveCleanupWorker),
    })
    let running: Promise<unknown> | undefined
    try {
      const archived = await store.createMission({ name: 'Archived mission' })
      await store.finishMission(archived.id)
      const custody = {
        passphrase: 'Four calm words 2026!',
        recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
      }
      const context = () => ({ operationId: randomUUID(), onProgress: () => undefined })
      const finalize = () => store.finalizeMission(archived.id, custody, context())
      const finalized = job === 'cleanup' ? await finalize() : undefined
      const live = await store.createMission({ name: 'Live mission' })

      let jobSettled = false
      holding = true
      running = (finalized === undefined
        ? finalize()
        : store.startMissionCleanup({
          missionId: archived.id,
          archiveId: finalized.archive.id,
          slotType: 'passphrase',
          secret: custody.passphrase,
        }, { ...context(), reviewActivity: false })).finally(() => { jobSettled = true })
      void running.catch(() => undefined)
      await vi.waitFor(() => expect(workerEntered).toBe(true), { timeout: 20_000 })

      let lateSettled = false
      const late = store.recordIngestRejections({
        mission_id: archived.id, rejections: [createRejection('late')],
      }).finally(() => { lateSettled = true })
      void late.catch(() => undefined)

      await store.setRendererEvidencePending({ mission_id: live.id, pending: true })
      expect(readdirSync(path.join(directory, 'ingest-anomaly-outbox')).filter((name) =>
        name.startsWith('renderer-evidence-pending-'))).toHaveLength(1)
      await expect(store.recordIngestRejections({
        mission_id: live.id, rejections: [createRejection('live')],
      })).resolves.toMatchObject({
        acknowledgedDeliveryIds: ['live'],
        health: { state: 'healthy', pendingCount: 0 },
      })
      await expect(store.listIngestAnomalies(live.id)).resolves.toHaveLength(1)
      const claim = await store.readCoverageClaim({ missionId: live.id, selectedKeys: [] }, 'during-job')
      expect(claim.blockers).not.toContain('ingest_outbox_pending')
      expect(claim.blockers).not.toContain('ingest_health_degraded')

      expect(jobSettled).toBe(false)
      expect(lateSettled).toBe(false)
      release()
      await running
      // Same-mission evidence still lands only after the job and cannot change it.
      await expect(late).resolves.toMatchObject({ health: { state: 'critical' } })
      await expect(store.listIngestAnomalies(live.id)).resolves.toHaveLength(1)
    } finally {
      release()
      await running?.catch(() => undefined)
      await store.prepareClose()
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 60_000,
)

it('leaves a restart uncertain when a live crash marker fails during an archive with recovery waiting [audit P4]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
  let workerEntered = false
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => { release = resolve })
  const store = createElectronMissionStore({
    userDataPath: directory,
    startMissionArchiveCreateWorker: async (input) => {
      workerEntered = true
      await released
      return startMissionArchiveCreateWorker(input)
    },
    startArchiveCleanupWorker,
  })
  let running: Promise<unknown> | undefined
  let recovery: Promise<unknown> | undefined
  try {
    const archived = await store.createMission({ name: 'Archived mission' })
    await store.finishMission(archived.id)
    const live = await store.createMission({ name: 'Live mission' })
    await store.establishRendererEvidenceProtocol()
    running = store.finalizeMission(archived.id, {
      passphrase: 'Four calm words 2026!',
      recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
    }, { operationId: randomUUID(), onProgress: () => undefined })
    void running.catch(() => undefined)
    await vi.waitFor(() => expect(workerEntered).toBe(true), { timeout: 20_000 })

    // A directory in the marker's place makes the real durable write fail.
    const outboxPath = path.join(directory, 'ingest-anomaly-outbox')
    const scope = createHash('sha256').update(live.id).digest('hex').slice(0, 16)
    const blocker = path.join(outboxPath, `renderer-evidence-pending-${scope}.json.marker`)
    mkdirSync(blocker)
    let failure: unknown
    const marked = store.setRendererEvidencePending({ mission_id: live.id, pending: true })
      .catch((error: unknown) => { failure = error })
    let recoverySettled = false
    recovery = store.listRendererEvidenceScopesAwaitingClosure()
      .finally(() => { recoverySettled = true })
    void recovery.catch(() => undefined)
    await vi.waitFor(() => expect(failure).toBeInstanceOf(Error), { timeout: 5_000 })
    await marked
    expect(recoverySettled).toBe(false)

    // A restart now sees only the files on disk, without the failed marker.
    rmdirSync(blocker)
    const restarted = createIngestAnomalyOutbox({
      directoryPath: outboxPath, projectEnvelope: () => undefined,
    })
    await expect(restarted.readRendererEvidencePending())
      .resolves.toMatchObject({ missionIds: [], uncertain: true })

    release()
    await running
    await expect(recovery).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ mission_id: live.id }),
    ]))
  } finally {
    release()
    await running?.catch(() => undefined)
    await recovery?.catch(() => undefined)
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)

it('leaves a restart uncertain when a live crash marker fails while replay waits for the database writer [audit P4]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
  const outboxPath = path.join(directory, 'ingest-anomaly-outbox')
  const store = createElectronMissionStore({
    userDataPath: directory, startMissionArchiveCreateWorker, startArchiveCleanupWorker,
  })
  let writer: Database | undefined
  let replaying: Promise<unknown> | undefined
  try {
    const replayed = await store.createMission({ name: 'Mission with staged evidence' })
    await store.finishMission(replayed.id)
    const live = await store.createMission({ name: 'Live mission' })
    await store.establishRendererEvidenceProtocol()
    /** Names one mission's files as the outbox does. */
    const scopeOf = (missionId: string) =>
      createHash('sha256').update(missionId).digest('hex').slice(0, 16)
    writeFileSync(
      path.join(outboxPath, `${scopeOf(replayed.id)}-${'a'.repeat(64)}.json`),
      JSON.stringify({ ...createRejection('staged'), missionId: replayed.id }),
    )
    // A second real connection owns the writer lock, as a cleanup worker does.
    writer = new Database(path.join(directory, 'mission-store.sqlite'))
    writer.exec('BEGIN IMMEDIATE')
    let replaySettled = false
    replaying = store.recordIngestRejections({ mission_id: replayed.id, rejections: [] })
      .finally(() => { replaySettled = true })
    void replaying.catch(() => undefined)

    const blocker = path.join(outboxPath, `renderer-evidence-pending-${scopeOf(live.id)}.json.marker`)
    mkdirSync(blocker)
    await expect(store.setRendererEvidencePending({ mission_id: live.id, pending: true }))
      .rejects.toThrow()
    // The replay is still inside its retry allowance, so the lock was really held.
    expect(replaySettled).toBe(false)
    rmdirSync(blocker)
    const restarted = createIngestAnomalyOutbox({
      directoryPath: outboxPath, projectEnvelope: () => undefined,
    })
    await expect(restarted.readRendererEvidencePending())
      .resolves.toMatchObject({ missionIds: [], uncertain: true })
    expect(replaySettled).toBe(false)

    writer.exec('ROLLBACK')
    await expect(replaying).resolves.toMatchObject({ health: { pendingCount: 0 } })
    await expect(store.listIngestAnomalies(replayed.id)).resolves.toHaveLength(1)
  } finally {
    writer?.close()
    await replaying?.catch(() => undefined)
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
