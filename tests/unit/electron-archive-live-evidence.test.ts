import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'

import { expect, it, vi } from 'vitest'

import type { CurrentPositionRejection } from '../../src/features/tracking/ingest-health'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import type { IngestEvidenceHealth } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { withTwoAdmins } from './helpers/two-admin-approval'

const require = createRequire(import.meta.url)
type RecordValue = Readonly<Record<string, unknown>>
type WorkerStart = (input: RecordValue) => Promise<unknown>
type RejectionResult = {
  readonly acknowledgedDeliveryIds: readonly string[]
  readonly health: IngestEvidenceHealth
}
type Database = {
  exec: (sql: string) => void
  prepare: (sql: string) => { get: (...values: readonly unknown[]) => unknown }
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
  recordIngestEvidenceLoss: (input: RecordValue) => Promise<IngestEvidenceHealth>
  acknowledgeIngestEvidenceLoss: (input: RecordValue) => Promise<IngestEvidenceHealth>
  getIngestEvidenceHealth: (missionId: string) => Promise<IngestEvidenceHealth>
  listIngestAnomalies: (missionId: string) => Promise<readonly unknown[]>
  prepareClose: () => Promise<void>
  close: () => void
}
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (input: {
    userDataPath: string
    startMissionArchiveCreateWorker: WorkerStart
    startArchiveCleanupWorker: WorkerStart
    readAdminRoster?: () => Promise<readonly string[]>
    onCoverageChanged?: (missionId: string, changeSeq: number, deliveryId?: string) => void
  }) => Store
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))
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

it('saves a live 0,0 fix and its trail cut while the real archive worker holds its open snapshot [audit P4]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
  const gate = new Int32Array(new SharedArrayBuffer(8))
  const cuts: (string | undefined)[] = []
  const store = createElectronMissionStore({
    userDataPath: directory,
    startArchiveCleanupWorker,
    onCoverageChanged: (_missionId, _changeSeq, deliveryId) => { cuts.push(deliveryId) },
    startMissionArchiveCreateWorker: (input) => startMissionArchiveCreateWorker({
      ...input,
      createWorker: ({ workerPath, workerData }: { workerPath: string; workerData: RecordValue }) => new Worker(`
        const { workerData } = require('node:worker_threads')
        const Database = require('better-sqlite3')
        const gate = new Int32Array(workerData.testGate)
        const exec = Database.prototype.exec
        Database.prototype.exec = function (sql) {
          const result = exec.call(this, sql)
          if (sql === 'BEGIN' && this.readonly && Atomics.load(gate, 0) === 0) {
            this.prepare('SELECT COUNT(*) FROM missions').get()
            Atomics.store(gate, 0, 1)
            Atomics.wait(gate, 1, 0, 20000)
          }
          return result
        }
        require(workerData.testWorkerPath)
      `, { eval: true, workerData: { ...workerData, testGate: gate.buffer, testWorkerPath: workerPath } }),
    }),
  })
  let running: Promise<unknown> | undefined
  try {
    const archived = await store.createMission({ name: 'Archived mission' })
    await store.finishMission(archived.id)
    const live = await store.createMission({ name: 'Live mission' })
    let jobSettled = false
    running = store.finalizeMission(archived.id, {
      passphrase: 'Four calm words 2026!',
      recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
    }, { operationId: randomUUID(), onProgress: () => undefined }).finally(() => { jobSettled = true })
    void running.catch(() => undefined)
    await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1), { timeout: 20_000 })

    await expect(store.recordIngestRejections({ mission_id: live.id, rejections: [{
      ...createRejection('zero'), reasonClass: 'suspect_zero_pair',
      canonicalEvidence: { latitude: 0, longitude: 0, fix_time: '2026-12-30T12:00:00.000Z' },
    }] })).resolves.toMatchObject({
      acknowledgedDeliveryIds: ['zero'], health: { state: 'healthy', pendingCount: 0 },
    })
    expect(cuts).toContain('zero')
    await expect(store.listIngestAnomalies(live.id)).resolves.toHaveLength(1)
    const claim = await store.readCoverageClaim({ missionId: live.id, selectedKeys: [] }, 'during-snapshot')
    expect(claim.blockers).not.toContain('ingest_outbox_pending')
    expect(claim.blockers).not.toContain('ingest_health_degraded')
    expect(jobSettled).toBe(false)

    Atomics.store(gate, 1, 1)
    Atomics.notify(gate, 1)
    await running
    await expect(store.listIngestAnomalies(live.id)).resolves.toHaveLength(1)
  } finally {
    Atomics.store(gate, 1, 1)
    Atomics.notify(gate, 1)
    await running?.catch(() => undefined)
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)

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

it('stages every live rejected fix, in this batch and the next, while the database writer stays locked [audit P4]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
  const outboxPath = path.join(directory, 'ingest-anomaly-outbox')
  const open = () => createElectronMissionStore({
    userDataPath: directory, startMissionArchiveCreateWorker, startArchiveCleanupWorker,
  })
  let store = open()
  let writer: Database | undefined
  const stagedCount = () => readdirSync(outboxPath).filter((name) => name.endsWith('.json')).length
  const healths: IngestEvidenceHealth[] = []
  const missionStore = store
  const delivery = createRejectionEvidenceDelivery({
    missionStore: {
      recordIngestRejections: (input) => missionStore.recordIngestRejections(input),
      setRendererEvidencePending: (input) => missionStore.setRendererEvidencePending(input),
      getIngestEvidenceHealth: (missionId) => missionStore.getIngestEvidenceHealth(missionId),
    },
    applyRejections: () => undefined,
    applyEvidenceHealth: (health) => { healths.push(health) },
    retryDelayMs: 50,
  })
  /** Reports a run of distinct rejected fixes exactly as a tracking poll does. */
  const poll = (missionId: string, first: number, count: number): void => {
    delivery.record(Array.from({ length: count }, (_, index): CurrentPositionRejection => ({
      deviceId: 'tracker', rowIndex: index, reason: 'invalid_coordinates',
      anomalyKey: `source:${first + index}`, sourcePositionId: String(first + index),
      canonicalEvidence: { latitude: null, source_position_id: String(first + index) },
    })), { missionId, observedAt: '2026-12-30T12:00:00.000Z' })
  }
  try {
    const live = await store.createMission({ name: 'Live mission' })
    writer = new Database(path.join(directory, 'mission-store.sqlite'))
    writer.exec('BEGIN IMMEDIATE')

    poll(live.id, 0, 12)
    await vi.waitFor(() => expect(stagedCount()).toBe(12), { timeout: 2_500 })
    poll(live.id, 12, 12)
    await vi.waitFor(() => expect(stagedCount()).toBe(24), { timeout: 2_500 })

    // Nothing has reached the database, and every reader says so without waiting for it.
    await expect(store.getIngestEvidenceHealth(live.id))
      .resolves.toMatchObject({ state: 'degraded', pendingCount: 24 })
    const claim = await store.readCoverageClaim({ missionId: live.id, selectedKeys: [] }, 'during-lock')
    expect(claim.blockers).toContain('ingest_outbox_pending')
    await expect(store.listIngestAnomalies(live.id)).resolves.toEqual([])
    // The renderer holds nothing now, so a crash here would lose nothing.
    await vi.waitFor(() => expect(readdirSync(outboxPath).filter((name) =>
      name.startsWith('renderer-evidence-pending-'))).toEqual([]), { timeout: 2_500 })
    expect(stagedCount()).toBe(24)

    // Close with the writer still locked, then restart on what is on disk.
    await delivery.dispose()
    const closing = store.prepareClose()
    writer.exec('ROLLBACK')
    await closing
    store.close()
    store = open()
    await vi.waitFor(async () => expect(await store.getIngestEvidenceHealth(live.id))
      .toMatchObject({ state: 'healthy', pendingCount: 0 }), { timeout: 10_000 })
    await expect(store.listIngestAnomalies(live.id)).resolves.toHaveLength(24)
    expect(healths.length).toBeGreaterThan(0)
  } finally {
    writer?.close()
    await delivery.dispose().catch(() => undefined)
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)

it('waits for the database writer without freezing when loss is acknowledged on another mission [audit P4]', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sartracker-archive-live-evidence-'))
  const store = createElectronMissionStore({
    userDataPath: directory, startMissionArchiveCreateWorker, startArchiveCleanupWorker,
    readAdminRoster: async () => ['Coordinator'],
  })
  let writer: Database | undefined
  let release: ReturnType<typeof setTimeout> | undefined
  try {
    const mission = await store.createMission({ name: 'Finished mission with a gap' })
    await store.recordIngestEvidenceLoss({ mission_id: mission.id, reason: 'renderer_pending_evidence_lost' })
    await store.finishMission(mission.id)
    writer = new Database(path.join(directory, 'mission-store.sqlite'))
    writer.exec('BEGIN IMMEDIATE')
    // This timer can release the lock only if the main thread is not blocked on it.
    release = setTimeout(() => { writer?.exec('ROLLBACK') }, 300)
    await expect(store.acknowledgeIngestEvidenceLoss({
      mission_id: mission.id, reason: 'Known gap',
    })).resolves.toMatchObject({ acknowledgedLoss: { adminName: 'Duty Admin' } })
    expect(writer.prepare(`SELECT COUNT(*) AS count FROM mission_events
      WHERE mission_id = ? AND event_type = 'mission_evidence_loss_acknowledged'`).get(mission.id))
      .toEqual({ count: 1 })
  } finally {
    clearTimeout(release)
    writer?.close()
    await store.prepareClose()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
