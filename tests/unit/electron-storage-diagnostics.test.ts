import fs, { mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createStorageDiagnostics, formatStorageDiagnostics } = require(
  '../../electron/storage-diagnostics.cjs',
) as {
  readonly createStorageDiagnostics: (options: StorageDiagnosticsOptions) => StorageDiagnostics
  readonly formatStorageDiagnostics: (snapshot: StorageDiagnosticsSnapshot) => string
}
const { readState } = require('../../electron/storage-diagnostics-state.cjs') as {
  readonly readState: (
    statePath: string,
    fileSystem?: {
      readonly lstat: (filePath: string) => Promise<{ readonly isFile: () => boolean }>
      readonly readFile: (filePath: string, encoding: string) => Promise<string>
    },
  ) => Promise<Record<string, unknown>>
}

type RuntimeEntry = {
  readonly level: string
  readonly event: string
  readonly fields?: Record<string, unknown>
}

type StorageOperation = {
  readonly id: string
  readonly type: 'backup'
  readonly requestedAtMs: number
}

type StorageDiagnosticsSnapshot = {
  readonly version: number
  readonly schemaVersion: number | null
  readonly validation: null | {
    readonly preset: string
    readonly generatorVersion: number
    readonly fixtureSha256: string
  }
  readonly activeOperation: null | {
    readonly type: string
    readonly stage: string
  }
  readonly previousInterruptedOperation: null | {
    readonly type: string
    readonly stage: string
  }
  readonly lastCompletedOperation: null | {
    readonly type: string
    readonly totalDurationMs: number
  }
  readonly fileSizes: Record<string, number>
  readonly mission: {
    readonly databaseGrowthBytes: number | null
    readonly configuredPollIntervalMs: number | null
    readonly observedPollCount: number
    readonly currentDeviceCount: number
    readonly peakDeviceCount: number
    readonly insertedPositionCount: number
    readonly changedDeviceEventCount: number
    readonly restartCount: number
  }
}

type StorageDiagnosticsOptions = {
  readonly userDataPath: string
  readonly runtimeLog: {
    readonly appendDurable: (entry: RuntimeEntry) => Promise<void>
  }
  readonly now?: () => string
  readonly monotonicNow?: () => number
  readonly createId?: () => string
}

type StorageDiagnostics = {
  readonly initialize: () => Promise<void>
  readonly configureStore: (input: { readonly schemaVersion: number }) => Promise<void>
  readonly createOperation: (type: 'backup') => StorageOperation
  readonly requested: (
    operation: StorageOperation,
    input: { readonly queueDepth: number; readonly trigger?: string },
  ) => Promise<void>
  readonly started: (operation: StorageOperation) => Promise<void>
  readonly phase: (
    operation: StorageOperation,
    stage: 'copied' | 'validation_started' | 'validated' | 'sanity_check_started' | 'sanity_checked' | 'renamed',
  ) => Promise<void>
  readonly completed: (operation: StorageOperation) => Promise<void>
  readonly failed: (
    operation: StorageOperation,
    input: { readonly stage: string; readonly errorName: string },
  ) => Promise<void>
  readonly startMission: (input: {
    readonly startedAt: string
  }) => Promise<void>
  readonly configurePolling: (input: { readonly configuredPollIntervalMs: number }) => Promise<void>
  readonly recordRestart: (input?: { readonly startedAt: string }) => Promise<void>
  readonly recordTrackingBatch: (input: {
    readonly durationMs: number
    readonly deviceCount: number
    readonly changedDeviceEventCount: number
    readonly observedAt: string
  }) => Promise<void>
  readonly recordInsertedPositions: (input: {
    readonly durationMs: number
    readonly insertedPositionCount: number
    readonly positionTelemetryEventCount: number
    readonly skippedAmbiguousLegacyAdoptionCount?: number
  }) => Promise<void>
  readonly flushTrackingSummary: () => Promise<void>
  readonly recordSlowWrite: (input: {
    readonly totalMs: number
    readonly bodyMs: number
    readonly commitMs: number
  }) => Promise<void>
  readonly readSupportSnapshot: () => Promise<StorageDiagnosticsSnapshot>
  readonly recordBackupTemporaryCleanup: (input: {
    readonly removedFileCount: number
    readonly removedBytes: number
    readonly preservedSetCount: number
    readonly failedFileCount: number
    readonly skippedRoot: boolean
    readonly sweepFailed?: boolean
  }) => Promise<void>
  readonly recordBackupShutdownTimeout: (input: { readonly pendingBackupCount: number }) => Promise<void>
}

describe('Electron storage diagnostics [DON-244]', () => {
  let userDataPath: string | null = null

  afterEach(async () => {
    vi.restoreAllMocks()
    if (userDataPath !== null) {
      await rm(userDataPath, { recursive: true, force: true })
      userDataPath = null
    }
  })

  it('records cleanup counts and bounded shutdown refusal without operational identity [DON-329]', async () => {
    const harness = await createHarness()
    await harness.diagnostics.recordBackupTemporaryCleanup({
      removedFileCount: 3, removedBytes: 600_000, preservedSetCount: 1,
      failedFileCount: 0, skippedRoot: false,
    })
    await harness.diagnostics.recordBackupShutdownTimeout({ pendingBackupCount: 2 })
    expect(harness.entries).toEqual([
      { level: 'warn', event: 'storage_backup_temporary_cleanup', fields: {
        removedFileCount: 3, removedBytes: 600_000, preservedSetCount: 1,
        failedFileCount: 0, skippedRoot: false, sweepFailed: false,
      } },
      { level: 'error', event: 'storage_backup_shutdown_wait_timed_out', fields: { pendingBackupCount: 2 } },
    ])
    expect(JSON.stringify(harness.entries)).not.toContain(userDataPath)
  })

  it('folds per-write tracking facts into one summary entry per minute [DON-336]', async () => {
    const harness = await createHarness()
    for (let index = 0; index < 50; index += 1) {
      await harness.diagnostics.recordTrackingBatch({
        durationMs: 10 + index, deviceCount: 32, changedDeviceEventCount: 2,
        observedAt: '2026-07-10T12:00:00.000Z',
      })
      await harness.diagnostics.recordInsertedPositions({
        durationMs: 3, insertedPositionCount: 4, positionTelemetryEventCount: 0,
        skippedAmbiguousLegacyAdoptionCount: 1,
      })
      harness.advance(1_000)
    }
    expect(harness.entries).toEqual([])

    harness.advance(10_000)
    await harness.diagnostics.recordInsertedPositions({
      durationMs: 90, insertedPositionCount: 6, positionTelemetryEventCount: 0,
    })

    expect(harness.entries).toEqual([{ level: 'info', event: 'storage_tracking_summary', fields: {
      windowMs: 60_000,
      pollCount: 50,
      maxPollMs: 59,
      totalPollMs: 1_725,
      peakDeviceCount: 32,
      changedDeviceEventCount: 100,
      positionWriteCount: 51,
      insertedPositionCount: 206,
      positionTelemetryEventCount: 0,
      skippedAmbiguousLegacyAdoptionCount: 50,
      maxPositionWriteMs: 90,
      totalPositionWriteMs: 240,
      cumulativeInsertedPositionCount: 206,
      cumulativeObservedPollCount: 50,
    } }])
    // The checkpoint still carries every fact, so a crash between summaries loses no counts.
    expect((await harness.diagnostics.readSupportSnapshot()).mission).toMatchObject({
      observedPollCount: 50, insertedPositionCount: 206,
    })
  })

  it('flushes a partial tracking window on demand and stays silent with nothing to report [DON-336]', async () => {
    const harness = await createHarness()
    await harness.diagnostics.flushTrackingSummary()
    expect(harness.entries).toEqual([])

    await harness.diagnostics.recordInsertedPositions({
      durationMs: 7, insertedPositionCount: 3, positionTelemetryEventCount: 0,
    })
    harness.advance(4_000)
    await harness.diagnostics.flushTrackingSummary()
    await harness.diagnostics.flushTrackingSummary()

    expect(harness.entries).toEqual([{ level: 'info', event: 'storage_tracking_summary',
      fields: expect.objectContaining({ windowMs: 4_000, pollCount: 0, positionWriteCount: 1,
        insertedPositionCount: 3, maxPositionWriteMs: 7 }) }])
  })

  it('records a slow write as a warning split into body and commit time [DON-336]', async () => {
    const harness = await createHarness()
    await harness.diagnostics.recordSlowWrite({ totalMs: 150.4, bodyMs: 30.2, commitMs: 120.2 })
    expect(harness.entries).toEqual([
      { level: 'warn', event: 'storage_slow_write', fields: { totalMs: 150, bodyMs: 30, commitMs: 120 } },
    ])
  })

  it('caps slow-write entries per session so a pathological run cannot flood the log [DON-336]', async () => {
    const harness = await createHarness()
    for (let index = 0; index < 105; index += 1) {
      await harness.diagnostics.recordSlowWrite({ totalMs: 120, bodyMs: 10, commitMs: 110 })
    }
    expect(harness.entries.filter((entry) => entry.event === 'storage_slow_write')).toHaveLength(100)
    expect(harness.entries.filter((entry) => entry.event === 'storage_slow_write_suppressed')).toEqual([
      { level: 'warn', event: 'storage_slow_write_suppressed', fields: { limit: 100 } },
    ])
  })

  it('retains a durable warning when a cleanup scan could not finish [DON-329]', async () => {
    const harness = await createHarness()
    await harness.diagnostics.recordBackupTemporaryCleanup({
      removedFileCount: 0, removedBytes: 0, preservedSetCount: 0,
      failedFileCount: 0, skippedRoot: false, sweepFailed: true,
    })
    expect(harness.entries).toEqual([expect.objectContaining({ level: 'warn',
      fields: expect.objectContaining({ sweepFailed: true }) })])
  })

  it('rejects a non-regular checkpoint before a read can wait on a FIFO', async () => {
    const statePath = path.join(tmpdir(), 'sartracker-non-regular-state.json')
    const fileSystem = {
      lstat: vi.fn(async () => ({ isFile: () => false })),
      readFile: vi.fn(async () => ''),
    }

    await expect(readState(statePath, fileSystem)).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_NON_REGULAR_FILE',
    })
    expect(fileSystem.lstat).toHaveBeenCalledWith(statePath)
    expect(fileSystem.readFile).not.toHaveBeenCalled()
  })

  it('flushes a bounded backup lifecycle before blocking phases and records numeric timings', async () => {
    const harness = await createHarness()
    await harness.diagnostics.initialize()
    const operation = harness.diagnostics.createOperation('backup')

    await harness.diagnostics.requested(operation, { queueDepth: 1, trigger: 'interval' })
    harness.advance(25)
    await harness.diagnostics.started(operation)
    harness.advance(2_500)
    await harness.diagnostics.phase(operation, 'copied')
    harness.advance(10)
    await harness.diagnostics.phase(operation, 'sanity_check_started')
    harness.advance(2)
    await harness.diagnostics.phase(operation, 'sanity_checked')
    harness.advance(5)
    await harness.diagnostics.phase(operation, 'renamed')
    harness.advance(5)
    await harness.diagnostics.completed(operation)

    expect(harness.entries.map((entry) => entry.event)).toEqual([
      'storage_backup_requested',
      'storage_backup_started',
      'storage_backup_copied',
      'storage_backup_sanity_check_started',
      'storage_backup_sanity_checked',
      'storage_backup_renamed',
      'storage_backup_completed',
    ])
    expect(harness.entries[0]?.fields).toMatchObject({ trigger: 'interval' })
    expect(harness.entries[1]?.fields).toMatchObject({ queueWaitMs: 25 })
    expect(harness.entries[4]?.fields).toMatchObject({ phaseDurationMs: 2 })

    const snapshot = await harness.diagnostics.readSupportSnapshot()
    expect(snapshot.activeOperation).toBeNull()
    expect(snapshot.lastCompletedOperation).toMatchObject({
      type: 'backup',
      totalDurationMs: 2_547,
    })
    expect((await stat(path.join(userDataPath!, 'storage-diagnostics.json'))).size).toBeLessThan(16_384)
  })

  it('reports a blocked checkpoint and preserves later interrupted backup evidence', async () => {
    const { diagnostics } = await createHarness()
    await diagnostics.initialize()
    const checkpoint = path.join(userDataPath!, 'storage-diagnostics.json')
    await diagnostics.configureStore({ schemaVersion: 1 })
    await mkdir(`${checkpoint}.tmp`)
    await expect(diagnostics.configureStore({ schemaVersion: 2 })).rejects.toMatchObject({ code: 'EISDIR' })
    expect(await readState(checkpoint)).toMatchObject({ schemaVersion: 1, activeOperation: null })
    await rmdir(`${checkpoint}.tmp`)

    const operation = diagnostics.createOperation('backup')
    await diagnostics.started(operation)
    await diagnostics.phase(operation, 'copied')
    expect(await readState(checkpoint)).toMatchObject({
      schemaVersion: 2,
      activeOperation: { type: 'backup', stage: 'copied' },
    })
    const reopened = createStorageDiagnostics({
      userDataPath: userDataPath!,
      runtimeLog: { appendDurable: async () => undefined },
    })
    await reopened.initialize()
    expect(await readState(checkpoint)).toMatchObject({
      activeOperation: null,
      previousInterruptedOperation: { type: 'backup', stage: 'copied' },
    })
  })

  it('attempts each already queued snapshot in order after a failed rename', async () => {
    const { diagnostics } = await createHarness()
    const checkpoint = path.join(userDataPath!, 'storage-diagnostics.json')
    const rename = fs.rename
    const intervals: unknown[] = []
    const failure = new Error('one failed rename')
    vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      intervals.push(JSON.parse(await readFile(source, 'utf8')).mission.configuredPollIntervalMs)
      if (intervals.length === 1) throw failure
      await rename(source, target)
    })
    const results = await Promise.allSettled([1000, 2000, 3000].map((configuredPollIntervalMs) =>
      diagnostics.configurePolling({ configuredPollIntervalMs }),
    ))
    expect(results).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    expect(intervals).toEqual([1000, 2000, 3000])
    expect(await readState(checkpoint)).toMatchObject({ mission: { configuredPollIntervalMs: 3000 } })
  })

  it.each(['completed', 'failed'])('does not revive a %s backup after a rejected checkpoint', async (outcome) => {
    const { diagnostics } = await createHarness()
    const checkpoint = path.join(userDataPath!, 'storage-diagnostics.json')
    const operation = diagnostics.createOperation('backup')
    await diagnostics.started(operation)
    await diagnostics.phase(operation, 'copied')
    await mkdir(`${checkpoint}.tmp`)
    const finish = outcome === 'completed'
      ? diagnostics.completed(operation)
      : diagnostics.failed(operation, { stage: 'copied', errorName: 'Error' })
    await expect(finish).rejects.toMatchObject({ code: 'EISDIR' })
    await rmdir(`${checkpoint}.tmp`)

    await Promise.all([
      diagnostics.configurePolling({ configuredPollIntervalMs: 2000 }),
      diagnostics.recordInsertedPositions({ durationMs: 1, insertedPositionCount: 3, positionTelemetryEventCount: 0 }),
      diagnostics.configurePolling({ configuredPollIntervalMs: 3000 }),
    ])
    expect(await readState(checkpoint)).toMatchObject({
      activeOperation: null,
      previousInterruptedOperation: null,
      lastCompletedOperation: outcome === 'completed' ? { finalStage: 'copied' } : null,
      lastFailedOperation: outcome === 'failed' ? { stage: 'copied', errorName: 'Error' } : null,
      mission: { configuredPollIntervalMs: 3000, insertedPositionCount: 3 },
    })
  })

  it('survives forced termination and reports the previous incomplete phase after restart', async () => {
    const first = await createHarness()
    await first.diagnostics.initialize()
    const operation = first.diagnostics.createOperation('backup')
    await first.diagnostics.started(operation)
    first.advance(100)
    await first.diagnostics.phase(operation, 'validation_started')

    const secondEntries: RuntimeEntry[] = []
    const second = createStorageDiagnostics({
      userDataPath: userDataPath!,
      runtimeLog: {
        appendDurable: async (entry) => {
          secondEntries.push(entry)
        },
      },
      now: () => '2026-07-10T13:00:00.000Z',
      monotonicNow: () => 0,
      createId: () => 'next-operation',
    })
    await second.initialize()

    const snapshot = await second.readSupportSnapshot()
    expect(snapshot.activeOperation).toBeNull()
    expect(snapshot.previousInterruptedOperation).toMatchObject({
      type: 'backup',
      stage: 'validation_started',
    })
    expect(secondEntries).toContainEqual(
      expect.objectContaining({ event: 'storage_previous_run_interrupted' }),
    )
  })

  it('keeps only sanitized counts, timings, and known file-size labels in support output', async () => {
    const harness = await createHarness()
    await writeFile(path.join(userDataPath!, 'mission-store.sqlite'), 'database')
    await writeFile(path.join(userDataPath!, 'mission-store.sqlite-wal'), 'wal')
    await writeFile(path.join(userDataPath!, 'mission-store.backup.sqlite'), 'backup')
    await harness.diagnostics.configurePolling({
      configuredPollIntervalMs: 30_000,
    })
    await harness.diagnostics.configureStore({ schemaVersion: 4 })
    await harness.diagnostics.startMission({ startedAt: '2026-07-09T10:00:00.000Z' })
    await harness.diagnostics.recordRestart()
    await harness.diagnostics.recordTrackingBatch({
      durationMs: 18,
      deviceCount: 32,
      changedDeviceEventCount: 7,
      observedAt: '2026-07-10T12:00:00.000Z',
    })
    await harness.diagnostics.recordTrackingBatch({
      durationMs: 22,
      deviceCount: 30,
      changedDeviceEventCount: 2,
      observedAt: '2026-07-10T12:00:30.000Z',
    })
    await harness.diagnostics.recordInsertedPositions({
      durationMs: 12,
      insertedPositionCount: 5,
      positionTelemetryEventCount: 5,
    })

    const snapshot = await harness.diagnostics.readSupportSnapshot()
    expect(snapshot.mission).toMatchObject({
      configuredPollIntervalMs: 30_000,
      observedPollCount: 2,
      currentDeviceCount: 30,
      peakDeviceCount: 32,
      insertedPositionCount: 5,
      changedDeviceEventCount: 9,
      restartCount: 1,
      positionTelemetryEventCount: 5,
    })
    expect(snapshot.fileSizes).toMatchObject({ databaseBytes: 8, walBytes: 3, backupBytes: 6 })
    expect(snapshot.schemaVersion).toBe(4)

    const output = formatStorageDiagnostics(snapshot)
    expect(output).toContain('[storage-diagnostics]')
    expect(output).toContain('schema version: 4')
    expect(output).toContain('inserted positions: 5')
    expect(output).toContain('position telemetry events: 5')
    expect(output).toContain('observed polling cadence ms: 30000')
    expect(output).not.toMatch(
      /mission-store|\/home|device[_ -]?id|latitude|longitude|coordinates?|provider/iu,
    )
  })

  it('records failures without persisting arbitrary error text or operational identity', async () => {
    const harness = await createHarness()
    const operation = harness.diagnostics.createOperation('backup')
    await harness.diagnostics.started(operation)
    await harness.diagnostics.failed(operation, {
      stage: 'validation_started',
      errorName: 'SqliteError',
    })

    const state = await readFile(path.join(userDataPath!, 'storage-diagnostics.json'), 'utf8')
    expect(state).toContain('SqliteError')
    expect(state).not.toContain('/home/operator')
    expect(state).not.toContain('mission-123')
    expect(harness.entries.at(-1)).toMatchObject({
      level: 'error',
      event: 'storage_backup_failed',
    })
  })

  describe('mission start during independent storage observations [DON-441]', () => {
    it.each([false, true])('retains the real store backup result across mission start (fault %s)', async (fault) => {
      const { diagnostics } = await createHarness()
      const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
        createElectronMissionStore: (options: {
          userDataPath: string
          storageDiagnostics: StorageDiagnostics
          backupFaultInjection: { afterTemporaryBackup: boolean }
        }) => {
          createMission: (input: { name: string }) => Promise<{ id: string }>
          getActiveMission: () => Promise<{ id: string } | null>
          syncBackup: (trigger: string) => Promise<string>
          prepareClose: () => Promise<void>
          close: () => void
        }
      }
      const store = createElectronMissionStore({
        userDataPath: userDataPath!, storageDiagnostics: diagnostics,
        backupFaultInjection: { afterTemporaryBackup: fault },
      })
      const lookup = holdDatabaseSize()
      const creating = store.createMission({ name: 'Synthetic diagnostic overlap' })
      try {
        await lookup.reached
        // Interval autosave can already see the committed row, before createMission resolves.
        const active = await store.getActiveMission()
        expect(active).not.toBeNull()
        if (fault) {
          await expect(store.syncBackup('interval')).rejects.toThrow('Injected backup interruption')
        } else {
          const backupPath = await store.syncBackup('interval')
          expect((await stat(backupPath)).size).toBeGreaterThan(0)
        }
        lookup.release()
        expect((await creating).id).toBe(active?.id)
        expect(await readState(path.join(userDataPath!, 'storage-diagnostics.json'))).toMatchObject({
          activeOperation: null,
          lastCompletedOperation: fault ? null : { finalStage: 'renamed' },
          lastFailedOperation: fault ? { stage: 'copied' } : null,
        })
      } finally {
        lookup.release()
        await creating
        await store.prepareClose()
        store.close()
      }
    })

    it('never restores a completed marker and keeps only new mission observations', async () => {
      const { diagnostics } = await createHarness()
      await writeFile(path.join(userDataPath!, 'mission-store.sqlite'), '12345')
      await diagnostics.recordInsertedPositions({ durationMs: 1, insertedPositionCount: 9, positionTelemetryEventCount: 0 })
      const operation = diagnostics.createOperation('backup')
      await diagnostics.started(operation)
      const lookup = holdDatabaseSize()
      const starting = diagnostics.startMission({ startedAt: '2026-07-10T12:00:00.000Z' })
      await lookup.reached
      await diagnostics.completed(operation)
      await diagnostics.configureStore({ schemaVersion: 4 })
      await diagnostics.configurePolling({ configuredPollIntervalMs: 3000 })
      await diagnostics.recordInsertedPositions({ durationMs: 1, insertedPositionCount: 3, positionTelemetryEventCount: 0 })
      await diagnostics.recordTrackingBatch({
        durationMs: 2, deviceCount: 3, changedDeviceEventCount: 1, observedAt: '2026-07-10T12:00:05.000Z',
      })
      const pending = await diagnostics.readSupportSnapshot()
      lookup.release()
      await starting
      const reopened = createStorageDiagnostics({
        userDataPath: userDataPath!, runtimeLog: { appendDurable: async () => undefined },
      })
      await reopened.initialize()
      expect(await reopened.readSupportSnapshot()).toMatchObject({
        schemaVersion: 4, activeOperation: null, previousInterruptedOperation: null,
        lastCompletedOperation: { type: 'backup' },
        mission: {
          configuredPollIntervalMs: 3000, insertedPositionCount: 3, observedPollCount: 1,
          peakDeviceCount: 3, initialDatabaseBytes: 5, databaseGrowthBytes: 0,
        },
      })
      expect(formatStorageDiagnostics(pending)).toContain('database growth bytes: not observed')
    })

    it.each(['startMission', 'recordRestart'] as const)('ignores a late %s lookup from a prior mission', async (method) => {
      const { diagnostics } = await createHarness()
      const database = path.join(userDataPath!, 'mission-store.sqlite')
      await writeFile(database, '12345')
      const lookup = holdDatabaseSize()
      const older = diagnostics[method]({ startedAt: '2026-07-10T11:00:00.000Z' })
      await lookup.reached
      await writeFile(database, '12345678')
      await diagnostics.startMission({ startedAt: '2026-07-10T12:00:00.000Z' })
      lookup.release()
      await older
      expect(await readState(path.join(userDataPath!, 'storage-diagnostics.json'))).toMatchObject({
        mission: { startedAt: '2026-07-10T12:00:00.000Z', initialDatabaseBytes: 8, restartCount: 0 },
      })
    })

    it('does not measure growth across two missions when support export overlaps a start', async () => {
      const { diagnostics } = await createHarness()
      const database = path.join(userDataPath!, 'mission-store.sqlite')
      await writeFile(database, '12345678')
      const lookup = holdDatabaseSize()
      const previous = diagnostics.readSupportSnapshot()
      await lookup.reached
      await writeFile(database, '12345')
      await diagnostics.startMission({ startedAt: '2026-07-10T12:00:00.000Z' })
      lookup.release()
      expect((await previous).mission.databaseGrowthBytes).toBeNull()
      expect((await diagnostics.readSupportSnapshot()).mission.databaseGrowthBytes).toBe(0)
    })

    it.each([false, true])('tries to replace an older mission after a size error (write blocked %s)', async (blocked) => {
      const { diagnostics } = await createHarness()
      await writeFile(path.join(userDataPath!, 'mission-store.sqlite'), '12345')
      await diagnostics.startMission({ startedAt: '2026-07-10T11:00:00.000Z' })
      const checkpoint = path.join(userDataPath!, 'storage-diagnostics.json')
      if (blocked) await mkdir(`${checkpoint}.tmp`)
      const failure = new Error('size unavailable')
      vi.spyOn(fs, 'stat').mockRejectedValueOnce(failure)
      const startedAt = '2026-07-10T12:00:00.000Z'
      await expect(diagnostics.startMission({ startedAt })).rejects.toBe(failure)
      if (blocked) {
        expect(await readState(checkpoint)).toMatchObject({
          mission: { startedAt: '2026-07-10T11:00:00.000Z', initialDatabaseBytes: 5 },
        })
        await rmdir(`${checkpoint}.tmp`)
        await diagnostics.configureStore({ schemaVersion: 4 })
      }
      expect(await readState(checkpoint)).toMatchObject({ mission: { startedAt, initialDatabaseBytes: 0 } })
    })

    it('reports a size error while retaining independent facts and measuring from the next restart', async () => {
      const { diagnostics } = await createHarness()
      const database = path.join(userDataPath!, 'mission-store.sqlite')
      await writeFile(database, '12345')
      const operation = diagnostics.createOperation('backup')
      await diagnostics.started(operation)
      const failure = new Error('size unavailable')
      const lookup = holdDatabaseSize(failure)
      const starting = diagnostics.startMission({ startedAt: '2026-07-10T12:00:00.000Z' })
      await lookup.reached
      await diagnostics.completed(operation)
      lookup.release()
      await expect(starting).rejects.toBe(failure)
      await diagnostics.configurePolling({ configuredPollIntervalMs: 3000 })
      expect(await diagnostics.readSupportSnapshot()).toMatchObject({
        activeOperation: null, lastCompletedOperation: { type: 'backup' },
        mission: { startedAt: '2026-07-10T12:00:00.000Z', databaseGrowthBytes: null },
      })
      const restarted = createStorageDiagnostics({
        userDataPath: userDataPath!, runtimeLog: { appendDurable: async () => undefined },
      })
      await restarted.initialize()
      await restarted.recordRestart({ startedAt: '2026-07-10T12:00:00.000Z' })
      await writeFile(database, '1234567')
      expect((await restarted.readSupportSnapshot()).mission).toMatchObject({
        databaseGrowthBytes: 2, restartCount: 1, configuredPollIntervalMs: 3000,
      })
    })
  })

  it('keeps new observations through a restart write while the first size read is still pending [DON-443]', async () => {
    const { diagnostics } = await createHarness()
    const { missionCounterContext } = require('../../electron/mission-counter-context.cjs') as {
      missionCounterContext: (mission: { id: string; start_time: string }) => {
        startedAt: string
        checkCounters?: (nonce: string, observations: string) => string
      }
    }
    const database = path.join(userDataPath!, 'mission-store.sqlite')
    const start_time = '2026-07-10T12:00:00.000Z'
    const context = missionCounterContext({ id: randomUUID(), start_time })
    await writeFile(database, '12345')
    await diagnostics.startMission(missionCounterContext({ id: randomUUID(), start_time }))
    await diagnostics.recordInsertedPositions({ durationMs: 1, insertedPositionCount: 9, positionTelemetryEventCount: 9 })
    const open = async () => {
      const instance = createStorageDiagnostics({
        userDataPath: userDataPath!, runtimeLog: { appendDurable: async () => undefined },
      })
      await instance.initialize()
      return instance
    }
    // The next row has committed but its first checkpoint has not replaced the old one.
    const recovery = await open()
    await writeFile(database, '12345678')
    const lookup = holdDatabaseSize()
    const restarting = recovery.recordRestart(context)
    await lookup.reached
    try {
      await recovery.configurePolling({ configuredPollIntervalMs: 5000 })
      await recovery.recordInsertedPositions({ durationMs: 1, insertedPositionCount: 2, positionTelemetryEventCount: 1 })
      const interim = await recovery.readSupportSnapshot()
      expect(interim.mission).toMatchObject({
        insertedPositionCount: 2, positionTelemetryEventCount: 1, databaseGrowthBytes: null,
      })
    } finally {
      lookup.release()
      await restarting
    }
    const next = await open()
    await next.configurePolling({ configuredPollIntervalMs: 6000 })
    await next.recordRestart(context)
    expect((await next.readSupportSnapshot()).mission).toMatchObject({
      insertedPositionCount: 2, restartCount: 2, configuredPollIntervalMs: 6000,
      counterScope: 'since-recovery', initialDatabaseBytes: 8, databaseGrowthBytes: 0,
    })
  })

  it('uses the first restart of an existing mission as the earliest available growth checkpoint', async () => {
    const harness = await createHarness()
    const databasePath = path.join(userDataPath!, 'mission-store.sqlite')
    await writeFile(databasePath, '12345678')

    await harness.diagnostics.recordRestart({ startedAt: '2026-07-09T10:00:00.000Z' })
    await writeFile(databasePath, '1234567890')

    const snapshot = await harness.diagnostics.readSupportSnapshot()
    expect(snapshot.mission).toMatchObject({
      restartCount: 1,
      databaseGrowthBytes: 2,
    })
  })

  it('includes allow-listed fixture metadata only when explicit validation mode is enabled', async () => {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-storage-validation-'))
    await writeFile(
      path.join(userDataPath, 'mission-store.sqlite.manifest.json'),
      JSON.stringify({
        generatorVersion: 2,
        preset: 'field',
        syntheticDataOnly: true,
        database: { sha256: 'a'.repeat(64), privatePath: '/home/operator/private.sqlite' },
        secret: 'must-not-appear',
      }),
    )
    const diagnostics = createStorageDiagnostics({
      userDataPath,
      validationMode: true,
      runtimeLog: { appendDurable: async () => undefined },
    } as StorageDiagnosticsOptions & { readonly validationMode: true })

    const snapshot = await diagnostics.readSupportSnapshot()
    expect(snapshot.validation).toEqual({
      preset: 'field',
      generatorVersion: 2,
      fixtureSha256: 'a'.repeat(64),
    })
    expect(JSON.stringify(snapshot)).not.toContain('privatePath')
    expect(JSON.stringify(snapshot)).not.toContain('must-not-appear')
    expect(formatStorageDiagnostics(snapshot)).toContain('validation fixture preset: field')
  })

  it('distinguishes unavailable measurements from a real numeric zero in support output', () => {
    const output = formatStorageDiagnostics({} as StorageDiagnosticsSnapshot)
    expect(output).toContain('schema version: unknown')
    expect(output).toContain('configured polling cadence ms: not configured')
    expect(output).toContain('observed polling cadence ms: not observed')
    expect(output).toContain('event loop latest maximum delay ms: not observed')
  })

  /** Delay only the first real measurement so other observations can finish before it returns. */
  function holdDatabaseSize(failure?: Error) {
    const reached = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    const original = fs.stat
    vi.spyOn(fs, 'stat').mockImplementationOnce(async (file) => {
      const measured = await original(file)
      reached.resolve()
      await held.promise
      if (failure) throw failure
      return measured
    })
    return { reached: reached.promise, release: held.resolve }
  }

  async function createHarness() {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-storage-diagnostics-'))
    const entries: RuntimeEntry[] = []
    let monotonicMs = 1_000
    let id = 0
    const diagnostics = createStorageDiagnostics({
      userDataPath,
      runtimeLog: {
        appendDurable: vi.fn(async (entry: RuntimeEntry) => {
          entries.push(entry)
        }),
      },
      now: () => new Date(Date.UTC(2026, 6, 10, 12, 0, 0, monotonicMs)).toISOString(),
      monotonicNow: () => monotonicMs,
      createId: () => `operation-${(id += 1)}`,
    })
    return {
      diagnostics,
      entries,
      advance: (milliseconds: number) => {
        monotonicMs += milliseconds
      },
    }
  }
})
