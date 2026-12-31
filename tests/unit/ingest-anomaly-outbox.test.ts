import { assertReleaseResponsiveness } from '../support/release-responsiveness'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const fsPromises = require('node:fs/promises') as typeof import('node:fs/promises')
const {
  createIngestAnomalyOutbox,
} = require('../../electron/ingest-anomaly-outbox.cjs') as {
  readonly createIngestAnomalyOutbox: (options: {
    readonly directoryPath: string
    readonly projectionWaitMs?: number
    readonly removalFailureHoldMs?: number
    readonly projectEnvelope: (envelope: RejectionEnvelope) => void | Promise<void>
    readonly assertMissionMutationAllowed?: (missionId: string) => void | Promise<void>
    readonly platform?: NodeJS.Platform
    readonly faultInjection?: {
      readonly failStage?: boolean
      readonly failRemovalAfterProjection?: boolean
      failRendererStageAfterScopeCount?: number
    }
    readonly maxPendingFiles?: number
    readonly maxPendingBytes?: number
    readonly replayBatchSize?: number
    readonly retryDelayMs?: number
    readonly onReplayFailure?: (code: string) => void
  }) => {
    readonly initialize: () => Promise<void>
    readonly dispose: () => Promise<void>
    readonly deliver: (envelope: RejectionEnvelope) => Promise<{ readonly persisted: boolean }>
    readonly markEvidenceLoss: (missionId: string, reason: string, sealKey?: string) => Promise<void>
    readonly stageRendererEvidenceUncertainty: (
      missionId: string,
      incidentId: string,
      scopeReason: string,
    ) => Promise<void>
    readonly resolveRendererEvidenceUncertainty: (
      missionId: string,
      incidentId: string,
      outcome: 'drained' | 'lost',
    ) => Promise<void>
    readonly stageRendererEvidenceIncident: (
      scopes: readonly {
        readonly missionId: string
        readonly scopeReason: string
      }[],
      incidentId: string,
    ) => Promise<void>
    readonly resolveRendererEvidenceIncidents: (
      incidentId: string | null,
      outcome: 'drained' | 'lost',
    ) => Promise<void>
    readonly readEvidenceLossAcknowledgementCandidate: (missionId: string) => Promise<{
      readonly token: string
      readonly reasons: readonly string[]
    }>
    readonly runWithHealthyEvidenceFence: <Result>(
      missionId: string,
      operationName: string,
      operation: () => Promise<Result>,
      options?: {
        readonly acknowledgedLossToken?: string
        readonly readAcknowledgedLossToken?: () => string | null | Promise<string | null>
      },
    ) => Promise<Result>
    readonly setRendererEvidencePending: (missionId: string, pending: boolean) => Promise<void>
    readonly readRendererEvidencePending: () => Promise<{
      readonly markers: readonly { readonly missionId: string; readonly markerKey: string }[]
      readonly missionIds: readonly string[]
      readonly uncertain: boolean
    }>
    readonly invalidateRendererEvidenceProtocol: () => Promise<void>
    readonly establishRendererEvidenceProtocol: () => Promise<void>
    readonly clearRendererEvidencePending: (missionIds: readonly string[] | null) => Promise<void>
    readonly health: (missionId?: string) => Promise<{
      readonly pendingCount: number
      readonly corruptCount: number
      readonly lastFailure: string | null
    }>
  }
}

type RejectionEnvelope = {
  readonly deliveryId: string
  readonly missionId: string
  readonly anomalyKey: string
  readonly deviceId: string | null
  readonly sourcePositionId: string | null
  readonly reasonClass: string
  readonly receivedAt: string
  readonly canonicalEvidence: Readonly<Record<string, unknown>>
}

describe('durable ingest anomaly outbox [DON-268]', () => {
  let directoryPath: string | null = null

  afterEach(async () => {
    if (directoryPath !== null) {
      await rm(directoryPath, { recursive: true, force: true })
    }
  })

  it('tries again by itself, and reports once, when a saved file cannot be removed [DON-464]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const onReplayFailure = vi.fn()
    const outbox = createIngestAnomalyOutbox({
      directoryPath, retryDelayMs: 10, projectEnvelope: () => undefined, onReplayFailure,
    })
    const unlinkSpy = vi.spyOn(fsPromises, 'unlink')
      .mockRejectedValue(Object.assign(new Error('unlink failed'), { code: 'EIO' }))
    try {
      await expect(outbox.deliver(createEnvelope('delivery-a'))).rejects.toThrow('unlink failed')
      // Nothing else is delivered or read: only the scheduled retry can try again.
      await vi.waitFor(() => expect(unlinkSpy.mock.calls.length).toBeGreaterThanOrEqual(3))
      expect(onReplayFailure.mock.calls).toEqual([['EIO']])
      unlinkSpy.mockRestore()
      await vi.waitFor(async () => expect((await readdir(directoryPath!))
        .filter((name) => name.endsWith('.json'))).toEqual([]))
    } finally {
      unlinkSpy.mockRestore()
      await outbox.dispose()
    }
  })

  it('reports a failed start and then replays the waiting evidence by itself [DON-464]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    await writeFile(path.join(directoryPath, 'waiting.json'), JSON.stringify(createEnvelope('waiting')), 'utf8')
    const onReplayFailure = vi.fn()
    const projected: string[] = []
    const mkdirSpy = vi.spyOn(fsPromises, 'mkdir')
      .mockRejectedValueOnce(Object.assign(new Error('disk refused'), { code: 'EACCES' }))
    const outbox = createIngestAnomalyOutbox({
      directoryPath, retryDelayMs: 10, onReplayFailure,
      projectEnvelope: ({ deliveryId }) => { projected.push(deliveryId) },
    })
    try {
      await expect(outbox.initialize()).rejects.toThrow('disk refused')
      expect(onReplayFailure.mock.calls).toEqual([['EACCES']])
      await vi.waitFor(() => expect(projected).toEqual(['waiting']))
    } finally {
      mkdirSpy.mockRestore()
      await outbox.dispose()
    }
  })

  it('saves evidence that arrives while closing, then refuses it once closed [DON-464]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const projected: string[] = []
    const outbox = createIngestAnomalyOutbox({
      directoryPath, projectEnvelope: ({ deliveryId }) => { projected.push(deliveryId) },
    })
    const closing = outbox.dispose()
    let saved = false
    const arriving = outbox.deliver(createEnvelope('arriving')).then(() => { saved = true })
    await closing
    // Closing waited for the row that arrived after it began.
    expect(saved).toBe(true)
    await arriving
    expect(projected).toEqual(['arriving'])

    await expect(outbox.deliver(createEnvelope('late'))).rejects.toThrow('mission store has closed')
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json'))).toEqual([])
  })

  it('stages before projection and replays after restart when projection fails', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const envelope = createEnvelope('delivery-a')
    const failing = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => {
        throw new Error('database unavailable')
      },
    })

    await expect(failing.deliver(envelope)).resolves.toEqual({ persisted: true })
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json'))).toHaveLength(1)

    const projected: RejectionEnvelope[] = []
    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (entry) => projected.push(entry),
    })
    await restarted.initialize()

    expect(projected).toEqual([envelope])
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json'))).toHaveLength(0)
  })

  it('does not recreate its app-addressable directory after disposal wins startup', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-dispose-'))
    const outboxDirectory = path.join(directoryPath, 'ingest-anomaly-outbox')
    const outbox = createIngestAnomalyOutbox({
      directoryPath: outboxDirectory,
      projectEnvelope: vi.fn(),
    })

    const initialization = outbox.initialize()
    outbox.dispose()
    await initialization

    await expect(readdir(directoryPath)).resolves.toEqual([])
  })

  it('durably stages later unique envelopes while an earlier projection remains unavailable', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    let projectionAvailable = false
    const projected: string[] = []
    const sameProcess = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (entry) => {
        if (!projectionAvailable) throw new Error('database unavailable')
        projected.push(entry.deliveryId)
      },
    })
    await expect(sameProcess.deliver(createEnvelope('delivery-a'))).resolves.toEqual({
      persisted: true,
    })
    projectionAvailable = true
    await expect(sameProcess.deliver({
      ...createEnvelope('delivery-b'),
      anomalyKey: 'source:456',
      sourcePositionId: '456',
      canonicalEvidence: { source_position_id: '456' },
    })).resolves.toEqual({ persisted: true })

    expect(new Set(projected)).toEqual(new Set(['delivery-a', 'delivery-b']))
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json'))).toHaveLength(0)
  })

  it('retries failed projection in the same process without another delivery', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    let projectionAvailable = false
    const projected: string[] = []
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (entry) => {
        if (!projectionAvailable) throw new Error('database unavailable')
        projected.push(entry.deliveryId)
      },
      retryDelayMs: 5,
    })
    await outbox.deliver(createEnvelope('delivery-background-retry'))

    projectionAvailable = true

    await vi.waitFor(() => expect(projected).toEqual(['delivery-background-retry']))
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: null,
    })
  })

  it('does not let one envelope-specific projection failure block later evidence', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const projected: string[] = []
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (entry) => {
        if (entry.deliveryId === 'poison-a') throw new Error('invalid mission reference')
        projected.push(entry.deliveryId)
      },
    })

    await outbox.deliver(createEnvelope('poison-a'))
    await outbox.deliver({
      ...createEnvelope('later-b'),
      anomalyKey: 'source:456',
      sourcePositionId: '456',
    })

    expect(projected).toContain('later-b')
    await expect(outbox.health()).resolves.toMatchObject({
      pendingCount: 1,
      lastFailure: 'ledger_projection_failed',
    })
  })

  it('removes an envelope only after projection commits and safely replays a removal failure', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const committedDeliveryIds = new Set<string>()
    const project = vi.fn((entry: RejectionEnvelope) => {
      committedDeliveryIds.add(entry.deliveryId)
    })
    const interrupted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: project,
      faultInjection: { failRemovalAfterProjection: true },
    })

    await expect(interrupted.deliver(createEnvelope('delivery-b'))).rejects.toThrow(
      /removal after projection/iu,
    )
    expect(committedDeliveryIds).toEqual(new Set(['delivery-b']))

    const replayed = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (entry) => committedDeliveryIds.add(entry.deliveryId),
    })
    await replayed.initialize()
    expect(committedDeliveryIds).toEqual(new Set(['delivery-b']))
    expect((await replayed.health()).pendingCount).toBe(0)
  })

  it('quarantines corrupt records and keeps degraded health persistent', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    await writeFile(path.join(directoryPath, 'corrupt.json'), '{not-json', 'utf8')
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await outbox.initialize()

    expect(await outbox.health()).toMatchObject({
      pendingCount: 0,
      corruptCount: 1,
      lastFailure: 'outbox_corrupt_record',
    })
    expect(await readdir(directoryPath)).toContain('corrupt.json.corrupt')
  })

  it('reports an honest storage failure without retaining an unbounded memory queue', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      faultInjection: { failStage: true },
    })

    await expect(outbox.deliver(createEnvelope('delivery-c'))).rejects.toThrow(
      /durable outbox write failed/iu,
    )
    await expect(outbox.health()).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'outbox_storage_unavailable',
    })

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health()).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'outbox_storage_unavailable',
    })
  })

  it('clears durable storage degradation only after the failed envelope stages', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const faultInjection = { failStage: true }
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      faultInjection,
    })
    await expect(outbox.deliver(createEnvelope('delivery-stage-fail'))).rejects.toThrow()

    faultInjection.failStage = false
    await expect(outbox.deliver(createEnvelope('delivery-stage-fail'))).resolves.toEqual({
      persisted: true,
    })
    await expect(outbox.health()).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: null,
    })
  })

  it('does not clear possible evidence loss from a writable health probe alone', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const faultInjection = { failStage: true }
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      faultInjection,
    })
    await expect(outbox.deliver(createEnvelope('delivery-stage-fail'))).rejects.toThrow()

    faultInjection.failStage = false

    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'outbox_storage_unavailable',
    })
  })

  it('persists invalid-envelope degradation instead of reporting healthy after restart', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await expect(outbox.deliver({
      ...createEnvelope('delivery-invalid'),
      reasonClass: '',
    })).rejects.toThrow(/reasonClass/iu)

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health()).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'outbox_invalid_envelope',
    })
  })

  it('persists an explicit evidence-loss marker across restart', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_capacity_exhausted')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'renderer_pending_capacity_exhausted',
    })
  })

  it('persists renderer teardown evidence loss across restart', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'renderer_pending_evidence_lost',
    })
  })

  it('persists accepted mission-write evidence loss across restart', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await outbox.markEvidenceLoss('mission-1', 'mission_persistence_failed')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: 'mission_persistence_failed',
    })
  })

  it('retracts a late-clean renderer drain without consuming the acknowledged loss generation [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')
    const acknowledgedOccurrence = await outbox.readEvidenceLossAcknowledgementCandidate(
      'mission-1',
    )

    await outbox.stageRendererEvidenceUncertainty(
      'mission-1',
      'request-slow-clean-drain',
      'finished_unfinalized_mission',
    )
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      lastFailure: 'renderer_pending_evidence_lost',
    })
    await expect(
      outbox.readEvidenceLossAcknowledgementCandidate('mission-1'),
    ).rejects.toThrow(/isolated mission evidence loss/iu)

    await outbox.resolveRendererEvidenceUncertainty(
      'mission-1',
      'request-slow-clean-drain',
      'drained',
    )

    await expect(outbox.readEvidenceLossAcknowledgementCandidate('mission-1')).resolves.toEqual(
      acknowledgedOccurrence,
    )
    const marker = JSON.parse(
      await fsPromises.readFile(
        path.join(
          directoryPath,
          `degraded-health-${createHash('sha256').update('mission-1').digest('hex').slice(0, 16)}.json.marker`,
        ),
        'utf8',
      ),
    ) as { readonly rendererEvidenceContexts?: Record<string, unknown> }
    expect(marker.rendererEvidenceContexts).toEqual({})
  })

  it('rechecks mutation permission after async setup before resolving renderer evidence [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    let phase: 'stage' | 'resolve' = 'stage'
    let resolveChecks = 0
    const recoveryError = Object.assign(new Error('custody recovery required'), {
      code: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED',
    })
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      assertMissionMutationAllowed: () => {
        if (phase === 'resolve') {
          resolveChecks += 1
          if (resolveChecks > 1) throw recoveryError
        }
      },
    })
    await outbox.stageRendererEvidenceUncertainty(
      'mission-1',
      'request-race-check',
      'finished_unfinalized_mission',
    )
    phase = 'resolve'
    await expect(outbox.resolveRendererEvidenceUncertainty(
      'mission-1',
      'request-race-check',
      'drained',
    )).rejects.toMatchObject({
      code: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED',
    })
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      lastFailure: 'renderer_evidence_pending',
    })
  })

  it('does not downgrade a recovery race during envelope staging into storage degradation [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    let checks = 0
    const recoveryError = Object.assign(new Error('custody recovery required'), {
      code: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED',
    })
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      assertMissionMutationAllowed: () => {
        checks += 1
        if (checks > 1) throw recoveryError
      },
    })

    await expect(outbox.deliver(createEnvelope('recovery-race'))).rejects.toMatchObject({
      code: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED',
    })
    expect(checks).toBe(2)
    await expect(readdir(directoryPath)).resolves.not.toContain('recovery-race.json')
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: null,
    })
  })

  it('pauses replay without rewriting health when custody recovery fences a staged envelope [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const envelope = createEnvelope('replay-recovery-fence')
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { throw new Error('projection unavailable') },
    })
    await expect(staging.deliver(envelope)).resolves.toEqual({ persisted: true })
    const markerPath = path.join(
      directoryPath,
      `degraded-health-${createHash('sha256').update(envelope.missionId).digest('hex').slice(0, 16)}.json.marker`,
    )
    const markerBefore = await fsPromises.readFile(markerPath, 'utf8')
    const projected = vi.fn()
    let recoveryRequired = true
    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: projected,
      retryDelayMs: 5,
      assertMissionMutationAllowed: () => {
        if (recoveryRequired) {
          throw Object.assign(new Error('custody recovery required'), {
            code: 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED',
          })
        }
      },
    })
    await restarted.initialize()
    expect(projected).not.toHaveBeenCalled()
    expect(await fsPromises.readFile(markerPath, 'utf8')).toBe(markerBefore)
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json')))
      .toHaveLength(1)
    recoveryRequired = false
    await vi.waitFor(() => expect(projected).toHaveBeenCalledOnce())
    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json')))
      .toHaveLength(0)
    restarted.dispose()
  })

  it('promotes unresolved renderer uncertainty to permanent loss exactly once after restart [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await staging.stageRendererEvidenceUncertainty(
      'mission-1',
      'request-process-lost',
      'active_mission',
    )

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restarted.initialize()
    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      lastFailure: 'renderer_pending_evidence_lost',
    })
    const first = await restarted.readEvidenceLossAcknowledgementCandidate('mission-1')

    const restartedAgain = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restartedAgain.initialize()
    await expect(
      restartedAgain.readEvidenceLossAcknowledgementCandidate('mission-1'),
    ).resolves.toEqual(first)
  })

  it('uses one durable incident record to recover a partial multi-mission stage after a later clean drain [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const faultInjection = { failRendererStageAfterScopeCount: 1 }
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      faultInjection,
    })

    await expect(staging.stageRendererEvidenceIncident([
      { missionId: 'mission-a', scopeReason: 'active_mission' },
      { missionId: 'mission-b', scopeReason: 'paused_recoverable_mission' },
    ], 'request-partial-incident')).rejects.toThrow(/renderer.*stage/iu)
    expect((await readdir(directoryPath)).filter((name) =>
      name.startsWith('renderer-evidence-incident-'))).toHaveLength(1)

    faultInjection.failRendererStageAfterScopeCount = Number.POSITIVE_INFINITY
    await staging.resolveRendererEvidenceIncidents(null, 'drained')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restarted.initialize()
    await expect(restarted.health('mission-a')).resolves.toMatchObject({ lastFailure: null })
    await expect(restarted.health('mission-b')).resolves.toMatchObject({ lastFailure: null })
    expect((await readdir(directoryPath)).filter((name) =>
      name.startsWith('renderer-evidence-incident-'))).toHaveLength(0)
  })

  it('does not retain volatile incident ownership when the durable incident write fails [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.initialize()
    const originalRename = fsPromises.rename
    const rename = vi.spyOn(fsPromises, 'rename').mockImplementation(async (source, destination) => {
      if (path.basename(String(destination)).startsWith('renderer-evidence-incident-')) {
        throw new Error('injected incident rename failure')
      }
      return originalRename(source, destination)
    })

    try {
      await expect(outbox.stageRendererEvidenceIncident([
        { missionId: 'mission-a', scopeReason: 'active_mission' },
      ], 'request-write-failed')).rejects.toThrow(/incident rename failure/iu)
    } finally {
      rename.mockRestore()
    }

    await expect(outbox.resolveRendererEvidenceIncidents(null, 'drained')).resolves.toEqual([])
    await expect(outbox.health('mission-a')).resolves.toMatchObject({ lastFailure: null })
  })

  it('promotes only scopes owned by a surviving durable renderer incident and does so once [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await staging.stageRendererEvidenceIncident([
      { missionId: 'mission-a', scopeReason: 'active_mission' },
      { missionId: 'mission-b', scopeReason: 'finished_unfinalized_mission' },
    ], 'request-process-lost-bulk')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restarted.initialize()
    const firstA = await restarted.readEvidenceLossAcknowledgementCandidate('mission-a')
    const firstB = await restarted.readEvidenceLossAcknowledgementCandidate('mission-b')

    const restartedAgain = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restartedAgain.initialize()
    await expect(restartedAgain.readEvidenceLossAcknowledgementCandidate('mission-a'))
      .resolves.toEqual(firstA)
    await expect(restartedAgain.readEvidenceLossAcknowledgementCandidate('mission-b'))
      .resolves.toEqual(firstB)
  })

  it('retains evidence loss while an exact durable acknowledgement token permits lifecycle closure [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')

    const candidate = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')
    expect(candidate.reasons).toEqual(['renderer_pending_evidence_lost'])
    await expect(outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'finalization',
      async () => 'finalized',
      { acknowledgedLossToken: candidate.token },
    )).resolves.toBe('finalized')
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      lastFailure: 'renderer_pending_evidence_lost',
    })

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    const restartedCandidate = await restarted.readEvidenceLossAcknowledgementCandidate(
      'mission-1',
    )
    expect(restartedCandidate).toEqual(candidate)
  })

  it('reads an acknowledgement lazily only when the fenced mission has acknowledgeable loss', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    const readAcknowledgedLossToken = vi.fn<() => string | null>()

    await expect(outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'finalization',
      async () => 'healthy',
      { readAcknowledgedLossToken },
    )).resolves.toBe('healthy')
    expect(readAcknowledgedLossToken).not.toHaveBeenCalled()

    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')
    const candidate = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')
    readAcknowledgedLossToken.mockReturnValue(candidate.token)

    await expect(outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'finalization',
      async () => 'acknowledged',
      { readAcknowledgedLossToken },
    )).resolves.toBe('acknowledged')
    expect(readAcknowledgedLossToken).toHaveBeenCalledOnce()
  })

  it('does not read an acknowledgement for a non-acknowledgeable outbox failure', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
      faultInjection: { failStage: true },
    })
    await expect(outbox.deliver(createEnvelope('failed-stage'))).rejects.toThrow(
      /storage is unavailable/iu,
    )
    const readAcknowledgedLossToken = vi.fn<() => string | null>()

    await expect(outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'archive',
      async () => 'must-not-run',
      { readAcknowledgedLossToken },
    )).rejects.toMatchObject({ code: 'EVIDENCE_HEALTH_BLOCKED' })
    expect(readAcknowledgedLossToken).not.toHaveBeenCalled()
  })

  it('refuses loss acknowledgement while the mission still has pending durable evidence', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')
    const missionPrefix = createHash('sha256').update('mission-1').digest('hex').slice(0, 16)
    await writeFile(path.join(directoryPath, `${missionPrefix}-pending.json`), '{}', 'utf8')

    await expect(
      outbox.readEvidenceLossAcknowledgementCandidate('mission-1'),
    ).rejects.toThrow(/isolated mission evidence loss/iu)
  })

  it('invalidates an earlier acknowledgement when another evidence-loss occurrence is recorded [DON-276]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')
    const earlier = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')

    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost')
    const later = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')

    expect(later.token).not.toBe(earlier.token)
    await expect(outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'archive',
      async () => 'archived',
      { acknowledgedLossToken: earlier.token },
    )).rejects.toMatchObject({
      code: 'EVIDENCE_HEALTH_BLOCKED',
      message: expect.stringMatching(/evidence health/iu),
    })
  })

  it('rejects renderer teardown when the evidence-loss marker cannot become durable', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await outbox.initialize()
    const originalRename = fsPromises.rename
    const rename = vi.spyOn(fsPromises, 'rename').mockImplementation(async (source, destination) => {
      if (String(destination).endsWith('.json.marker')) {
        throw new Error('injected health-marker rename failure')
      }
      return originalRename(source, destination)
    })

    try {
      await expect(
        outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost'),
      ).rejects.toThrow(/health-marker rename failure/iu)
      await expect(outbox.health('mission-1')).resolves.toMatchObject({
        lastFailure: 'renderer_pending_evidence_lost',
      })
      expect((await readdir(directoryPath)).some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      rename.mockRestore()
    }

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: null,
    })
  })

  it('scopes durable degradation to the affected mission', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })

    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_capacity_exhausted')

    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      lastFailure: 'renderer_pending_capacity_exhausted',
    })
    await expect(outbox.health('mission-2')).resolves.toMatchObject({
      lastFailure: null,
    })
  })

  it('applies explicit file and byte backpressure before staging another envelope', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { throw new Error('projection unavailable') },
      maxPendingFiles: 2,
      maxPendingBytes: 1_000_000,
    })

    await outbox.deliver(createEnvelope('delivery-1'))
    await outbox.deliver({ ...createEnvelope('delivery-2'), anomalyKey: 'source:2' })
    await expect(outbox.deliver({
      ...createEnvelope('delivery-3'),
      anomalyKey: 'source:3',
    })).rejects.toThrow(/capacity/iu)

    expect((await readdir(directoryPath)).filter((name) => name.endsWith('.json'))).toHaveLength(2)
    await expect(outbox.health('mission-1')).resolves.toMatchObject({
      pendingCount: 2,
      lastFailure: 'outbox_capacity_exhausted',
    })
  })

  it('bounds synchronous projection attempts per replay turn', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    let attempts = 0
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => {
        attempts += 1
        throw new Error('projection unavailable')
      },
      replayBatchSize: 2,
    })
    await outbox.deliver(createEnvelope('delivery-1'))
    await outbox.deliver({ ...createEnvelope('delivery-2'), anomalyKey: 'source:2' })
    await outbox.deliver({ ...createEnvelope('delivery-3'), anomalyKey: 'source:3' })

    attempts = 0
    await outbox.health('mission-1')

    expect(attempts).toBeLessThanOrEqual(2)
  })

  it('rotates replay past terminal records so later mission evidence cannot starve', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const terminal = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => {
        throw Object.assign(
          new Error('mission already finalized'),
          { code: 'LATE_EVIDENCE_AFTER_FINALIZATION' },
        )
      },
      replayBatchSize: 8,
      retryDelayMs: 60_000,
    })
    for (let index = 0; index < 8; index += 1) {
      await terminal.deliver({
        ...createEnvelope(`terminal-${index}`),
        missionId: 'mission-a',
        anomalyKey: `terminal:${index}`,
      })
    }
    terminal.dispose()

    const projected: string[] = []
    const replay = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: (envelope) => {
        if (envelope.missionId === 'mission-a') {
          throw Object.assign(new Error('mission already finalized'), {
            code: 'LATE_EVIDENCE_AFTER_FINALIZATION',
          })
        }
        projected.push(envelope.deliveryId)
      },
      replayBatchSize: 8,
      retryDelayMs: 60_000,
    })

    await replay.deliver({
      ...createEnvelope('valid-later'),
      missionId: 'mission-b',
      anomalyKey: 'valid:later',
    })
    await replay.health('mission-b')

    expect(projected).toEqual(['valid-later'])
    await expect(replay.health('mission-b')).resolves.toMatchObject({
      pendingCount: 0,
      lastFailure: null,
    })
  })

  it('yields between failed projections so one replay turn stays responsive', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { throw new Error('projection unavailable') },
      replayBatchSize: 1,
    })
    for (let index = 0; index < 8; index += 1) {
      await staging.deliver({
        ...createEnvelope(`delivery-${index}`),
        anomalyKey: `source:${index}`,
      })
    }

    const timerGaps: number[] = []
    let lastTimerAt = performance.now()
    const timer = setInterval(() => {
      const current = performance.now()
      timerGaps.push(current - lastTimerAt)
      lastTimerAt = current
    }, 5)
    const replay = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => {
        const blockedUntil = performance.now() + 30
        while (performance.now() < blockedUntil) {
          // Deliberate synchronous projection fixture.
        }
        throw new Error('projection unavailable')
      },
      replayBatchSize: 8,
    })

    await replay.health('mission-1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    clearInterval(timer)

    expect(timerGaps.length).toBeGreaterThan(0)
    assertReleaseResponsiveness(() => expect(Math.max(...timerGaps)).toBeLessThan(200))
  })

  it('applies byte backpressure independently of the pending-file count', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const first = createEnvelope('delivery-byte-1')
    const firstBytes = Buffer.byteLength(JSON.stringify(first), 'utf8')
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { throw new Error('projection unavailable') },
      maxPendingFiles: 10,
      maxPendingBytes: firstBytes,
    })

    await outbox.deliver(first)
    await expect(outbox.deliver({
      ...createEnvelope('delivery-byte-2'),
      anomalyKey: 'source:byte-2',
    })).rejects.toThrow(/capacity/iu)
  })

  it('attributes a quarantined staged record to its mission without poisoning others', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const staging = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { throw new Error('projection unavailable') },
    })
    await staging.deliver(createEnvelope('delivery-corrupt'))
    const [pendingName] = (await readdir(directoryPath)).filter((name) => name.endsWith('.json'))
    await writeFile(path.join(directoryPath, pendingName!), '{not-json', 'utf8')

    const restarted = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: vi.fn(),
    })
    await restarted.initialize()

    await expect(restarted.health('mission-1')).resolves.toMatchObject({
      corruptCount: 1,
      lastFailure: 'outbox_corrupt_record',
    })
    await expect(restarted.health('mission-2')).resolves.toMatchObject({
      corruptCount: 0,
      lastFailure: null,
    })
  })

  it('serializes finalization fences ahead of later evidence delivery', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const sequence: string[] = []
    let releaseFence: (() => void) | undefined
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => { sequence.push('projected') },
    })
    const fenced = outbox.runWithHealthyEvidenceFence(
      'mission-1',
      'finalization',
      async () => {
        sequence.push('fence-started')
        await new Promise<void>((resolve) => { releaseFence = resolve })
        sequence.push('fence-finished')
        return 'finalized'
      },
    )
    await vi.waitFor(() => expect(sequence).toEqual(['fence-started']))

    const lateDelivery = outbox.deliver(createEnvelope('delivery-after-fence'))
    await Promise.resolve()
    expect(sequence).toEqual(['fence-started'])
    releaseFence?.()

    await expect(fenced).resolves.toBe('finalized')
    await expect(lateDelivery).resolves.toEqual({ persisted: true })
    expect(sequence).toEqual(['fence-started', 'fence-finished', 'projected'])
  })

  describe('while another mission is being archived or cleaned [audit P4]', () => {
    /** Opens an outbox whose archived mission holds its fence until released. */
    async function holdFence(options: {
      readonly projectEnvelope?: (envelope: RejectionEnvelope) => void | Promise<void>
      readonly retryDelayMs?: number
    } = {}) {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const projected: string[] = []
      const events: string[] = []
      const gate: { release: () => void } = { release: () => undefined }
      const outbox = createIngestAnomalyOutbox({
        directoryPath,
        projectEnvelope: options.projectEnvelope
          ?? ((envelope) => { projected.push(envelope.deliveryId) }),
        ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
      })
      const fenced = outbox.runWithHealthyEvidenceFence('archived', 'finalization', async () => {
        events.push('started')
        await new Promise<void>((resolve) => { gate.release = resolve })
        events.push('finished')
      })
      await vi.waitFor(() => expect(events).toEqual(['started']))
      return { outbox, projected, events, gate, fenced, directory: directoryPath }
    }

    /** Builds one rejected fix for a named mission. */
    function rejectionFor(missionId: string, deliveryId: string): RejectionEnvelope {
      return { ...createEnvelope(deliveryId), missionId }
    }

    it('saves live rejected fixes, health and the crash marker before the archive ends', async () => {
      const { outbox, projected, events, gate, fenced, directory } = await holdFence()
      const live = Promise.all([
        outbox.setRendererEvidencePending('live', true),
        outbox.deliver(rejectionFor('live', 'live-1')),
        outbox.health('live'),
      ]).then(async ([, delivered, health]) => {
        await outbox.markEvidenceLoss('live', 'renderer_pending_capacity_exhausted')
        events.push('live-saved')
        return { delivered, health }
      })
      try {
        await vi.waitFor(() => expect(events).toEqual(['started', 'live-saved']))
        expect(projected).toEqual(['live-1'])
        expect((await readdir(directory)).filter((name) =>
          name.startsWith('renderer-evidence-pending-'))).toHaveLength(1)
      } finally { gate.release() }
      await expect(live).resolves.toMatchObject({
        delivered: { persisted: true },
        health: { pendingCount: 0, lastFailure: null },
      })
      await fenced
    })

    it('keeps every operation for the archived mission waiting in order', async () => {
      const { outbox, projected, events, gate, fenced, directory } = await holdFence()
      const waiting = [
        outbox.setRendererEvidencePending('archived', true),
        outbox.setRendererEvidencePending('archived', false),
        outbox.deliver(rejectionFor('archived', 'archived-1')),
        outbox.health('archived').then(() => { events.push('health') }),
        outbox.markEvidenceLoss('archived', 'mission_persistence_failed')
          .then(() => { events.push('loss') }),
      ]
      // A complete live round trip proves the shared queue moved past them.
      await outbox.deliver(rejectionFor('live', 'live-1'))
      expect(projected).toEqual(['live-1'])
      expect(events).toEqual(['started'])
      expect((await readdir(directory)).filter((name) => name.endsWith('.marker'))).toEqual([])
      gate.release()
      await fenced
      await Promise.all(waiting)
      expect(projected).toEqual(['live-1', 'archived-1'])
      // Health reads the newest state, so it may answer after the later loss.
      expect(events.slice(0, 2)).toEqual(['started', 'finished'])
      expect(events.slice(2).sort()).toEqual(['health', 'loss'])
      expect((await readdir(directory)).filter((name) =>
        name.startsWith('renderer-evidence-pending-'))).toEqual([])
    })

    it('never replays a staged fix of the archived mission from a live delivery', async () => {
      const { outbox, projected, gate, fenced, directory } = await holdFence()
      const scope = createHash('sha256').update('archived').digest('hex').slice(0, 16)
      const name = `${scope}-${'a'.repeat(64)}.json`
      await writeFile(path.join(directory, name), JSON.stringify(rejectionFor('archived', 'staged')))
      await outbox.deliver(rejectionFor('live', 'live-1'))
      await outbox.initialize()
      expect(projected).toEqual(['live-1'])
      expect(await readdir(directory)).toContain(name)
      gate.release()
      await fenced
      await outbox.health('archived')
      expect(projected).toEqual(['live-1', 'staged'])
    })

    it('holds profile-wide clears behind the archive and ahead of later live markers', async () => {
      const { outbox, events, gate, fenced } = await holdFence()
      const cleared = outbox.clearRendererEvidencePending(null)
        .then(() => { events.push('cleared') })
      const marked = outbox.setRendererEvidencePending('live', true)
        .then(() => { events.push('marked') })
      await outbox.initialize()
      expect(events).toEqual(['started'])
      gate.release()
      await Promise.all([fenced, cleared, marked])
      expect(events).toEqual(['started', 'finished', 'cleared', 'marked'])
      // A clear overtaken by the marker would have erased live crash evidence.
      await expect(outbox.readRendererEvidencePending())
        .resolves.toMatchObject({ missionIds: ['live'] })
    })

    it('withdraws marker trust at once when a live marker cannot be written', async () => {
      const { outbox, gate, fenced, directory } = await holdFence()
      await outbox.establishRendererEvidenceProtocol()
      expect(await readdir(directory)).toContain('renderer-evidence-protocol-v1.json.marker')
      await outbox.invalidateRendererEvidenceProtocol()
      expect(await readdir(directory)).not.toContain('renderer-evidence-protocol-v1.json.marker')
      gate.release()
      await fenced
    })

    it('withdraws marker trust before the archive ends even when profile-wide recovery is waiting', async () => {
      const { outbox, events, gate, fenced, directory } = await holdFence()
      const protocolName = 'renderer-evidence-protocol-v1.json.marker'
      await outbox.establishRendererEvidenceProtocol()
      const waitingRead = outbox.readRendererEvidencePending()
      // This older request must not restore the trust withdrawn after it.
      const waitingEstablish = outbox.establishRendererEvidenceProtocol()
      const withdrawn = outbox.invalidateRendererEvidenceProtocol()
        .then(() => { events.push('withdrawn') })
      try {
        await vi.waitFor(() => expect(events).toEqual(['started', 'withdrawn']))
        expect(await readdir(directory)).not.toContain(protocolName)
      } finally { gate.release() }
      await Promise.all([fenced, withdrawn, waitingEstablish])
      await expect(waitingRead).resolves.toMatchObject({ uncertain: true })
      expect(await readdir(directory)).not.toContain(protocolName)
      // A request made after the withdrawal starts a new trusted period.
      await outbox.establishRendererEvidenceProtocol()
      expect(await readdir(directory)).toContain(protocolName)
    })

    it.each(['background replay', 'live health check'] as const)(
      'writes a crash marker and withdraws marker trust while a %s waits for the database',
      async (holder) => {
        directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
        const directory = directoryPath
        const scope = createHash('sha256').update('live').digest('hex').slice(0, 16)
        await writeFile(
          path.join(directory, `${scope}-${'a'.repeat(64)}.json`),
          JSON.stringify(rejectionFor('live', 'staged')),
        )
        let projecting = false
        const gate: { release: () => void } = { release: () => undefined }
        const outbox = createIngestAnomalyOutbox({
          directoryPath: directory,
          projectEnvelope: () => {
            projecting = true
            return new Promise<void>((resolve) => { gate.release = resolve })
          },
        })
        await outbox.establishRendererEvidenceProtocol()
        const held = holder === 'background replay' ? outbox.initialize() : outbox.health('live')
        await vi.waitFor(() => expect(projecting).toBe(true))
        const events: string[] = []
        const marked = outbox.setRendererEvidencePending('live', true)
          .then(() => { events.push('marked') })
        try {
          await vi.waitFor(() => expect(events).toEqual(['marked']))
          const withdrawn = outbox.invalidateRendererEvidenceProtocol()
            .then(() => { events.push('withdrawn') })
          await vi.waitFor(() => expect(events).toEqual(['marked', 'withdrawn']))
          await withdrawn
          const names = await readdir(directory)
          expect(names).toContain(`renderer-evidence-pending-${scope}.json.marker`)
          expect(names).not.toContain('renderer-evidence-protocol-v1.json.marker')
        } finally { gate.release() }
        await Promise.all([held, marked])
      },
    )

    it('removes a crash marker once the earlier evidence of its mission is on disk, not before', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const directory = directoryPath
      let staging = false
      const stageGate: { release: () => void } = { release: () => undefined }
      const projectGate: { release: () => void } = { release: () => undefined }
      const outbox = createIngestAnomalyOutbox({
        directoryPath: directory,
        assertMissionMutationAllowed: () => {
          if (staging) return undefined
          staging = true
          return new Promise<void>((resolve) => { stageGate.release = resolve })
        },
        projectEnvelope: () => new Promise<void>((resolve) => { projectGate.release = resolve }),
      })
      const markers = async () => (await readdir(directory)).filter((name) =>
        name.startsWith('renderer-evidence-pending-'))
      await outbox.setRendererEvidencePending('live', true)
      const delivered = outbox.deliver(rejectionFor('live', 'live-1'))
      await vi.waitFor(() => expect(staging).toBe(true))
      const cleared = outbox.setRendererEvidencePending('live', false)
      // Another mission's marker round trip proves the marker queue moved on.
      await outbox.setRendererEvidencePending('other', true)
      expect(await markers()).toHaveLength(2)
      stageGate.release()
      await cleared
      expect(await markers()).toHaveLength(1)
      expect((await readdir(directory)).filter((name) => name.endsWith('.json'))).toHaveLength(1)
      projectGate.release()
      await delivered
    })

    it('stages later evidence and reports it pending while one projection waits, then drains before a fence', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const directory = directoryPath
      const projected: string[] = []
      const gate: { release: () => void } = { release: () => undefined }
      const held = new Promise<void>((resolve) => { gate.release = resolve })
      const outbox = createIngestAnomalyOutbox({
        directoryPath: directory,
        projectionWaitMs: 20,
        projectEnvelope: async (envelope) => {
          await held
          projected.push(envelope.deliveryId)
        },
      })
      const ids = Array.from({ length: 20 }, (_, index) => `live-${index}`)
      await expect(Promise.all(ids.map((id) => outbox.deliver(rejectionFor('live', id)))))
        .resolves.toHaveLength(20)
      expect((await readdir(directory)).filter((name) => name.endsWith('.json'))).toHaveLength(20)
      await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 20 })
      expect(projected).toEqual([])
      const pendingAtFence = outbox.runWithHealthyEvidenceFence('live', 'finalization', async () =>
        (await readdir(directory)).filter((name) => name.endsWith('.json')).length)
      // Joined after the fence: it must not change the mission under it.
      const late = outbox.deliver(rejectionFor('live', 'late'))
      gate.release()
      await expect(pendingAtFence).resolves.toBe(0)
      await late
      expect([...projected].sort()).toEqual([...ids, 'late'].sort())
      expect(projected.at(-1)).toBe('late')
    })

    it('reports and blocks on a failed removal after the delivery was answered, until the disk recovers', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const directory = directoryPath
      const gate: { release: () => void } = { release: () => undefined }
      const held = new Promise<void>((resolve) => { gate.release = resolve })
      const create = () => createIngestAnomalyOutbox({
        directoryPath: directory, projectionWaitMs: 20, removalFailureHoldMs: 0, projectEnvelope: () => held,
      })
      const outbox = create()
      await expect(outbox.deliver(rejectionFor('live', 'live-1'))).resolves.toEqual({ persisted: true })
      const originalOpen = fsPromises.open
      let failedSyncs = 0
      const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof originalOpen>) => {
        if (args[0] !== directory) return originalOpen(...args)
        failedSyncs += 1
        throw Object.assign(new Error('directory sync failed'), { code: 'EIO' })
      }) as typeof fsPromises.open)
      try {
        gate.release()
        await vi.waitFor(() => expect(failedSyncs).toBeGreaterThan(0))
        await expect(outbox.health('live')).resolves.toMatchObject({
          pendingCount: 0, lastFailure: 'outbox_removal_failed',
        })
        await expect(outbox.runWithHealthyEvidenceFence('live', 'finalization', async () => 'ran'))
          .rejects.toMatchObject({ code: 'EVIDENCE_HEALTH_BLOCKED' })
        // Another mission's evidence is unaffected by this mission's failure.
        await expect(outbox.health('other')).resolves.toMatchObject({ lastFailure: null })
      } finally { openSpy.mockRestore() }
      await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 0, lastFailure: null })
      await expect(outbox.runWithHealthyEvidenceFence('live', 'finalization', async () => 'ran'))
        .resolves.toBe('ran')
      await outbox.dispose()
      const restarted = create()
      await expect(restarted.health('live')).resolves.toMatchObject({ lastFailure: null })
      await restarted.dispose()
    })

    it('still reports a single failed removal after the disk has recovered, then clears it', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const directory = directoryPath
      const gate: { release: () => void } = { release: () => undefined }
      const held = new Promise<void>((resolve) => { gate.release = resolve })
      let now = 0
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
      const originalOpen = fsPromises.open
      const openSpy = vi.spyOn(fsPromises, 'open')
      const outbox = createIngestAnomalyOutbox({
        directoryPath: directory, projectionWaitMs: 20, projectEnvelope: () => held,
      })
      try {
        await expect(outbox.deliver(rejectionFor('live', 'live-1'))).resolves.toEqual({ persisted: true })
        await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 1, lastFailure: null })
        // Exactly one directory sync fails, after both answers; the disk is then healthy.
        let failedSyncs = 0
        openSpy.mockImplementation((async (...args: Parameters<typeof originalOpen>) => {
          if (args[0] !== directory || failedSyncs > 0) return originalOpen(...args)
          failedSyncs += 1
          throw Object.assign(new Error('directory sync failed'), { code: 'EIO' })
        }) as typeof fsPromises.open)
        gate.release()
        await vi.waitFor(async () => expect((await readdir(directory))
          .filter((name) => name.startsWith('degraded-health-') && name.endsWith('.marker'))).toHaveLength(1))
        expect(failedSyncs).toBe(1)
        // Later evidence that saves cleanly must not hide it either.
        await outbox.deliver(rejectionFor('live', 'live-2'))
        const failed = { pendingCount: 0, lastFailure: 'outbox_removal_failed' }
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
        // A coverage claim may read health first, so the window's next read still sees it.
        now = 59_000
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
        now = 60_000
        await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 0, lastFailure: null })
        await expect(outbox.runWithHealthyEvidenceFence('live', 'finalization', async () => 'ran'))
          .resolves.toBe('ran')
      } finally {
        openSpy.mockRestore()
        clock.mockRestore()
        await outbox.dispose()
      }
    })

    it('keeps reporting a failed removal while a legacy-named file is still waiting', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      // Legacy names do not say which mission they belong to. One is replayed per pass.
      for (const [name, missionId] of [['0', 'live'], ['1', 'other'], ['2', 'other']] as const) {
        await writeFile(path.join(directoryPath, `${name}.json`), JSON.stringify(rejectionFor(missionId, name)), 'utf8')
      }
      const outbox = createIngestAnomalyOutbox({
        directoryPath, replayBatchSize: 1, retryDelayMs: 60_000, removalFailureHoldMs: 0,
        projectEnvelope: (envelope) => {
          if (envelope.missionId === 'other') throw new Error('ledger refused')
        },
      })
      const unlinkSpy = vi.spyOn(fsPromises, 'unlink')
        .mockRejectedValue(Object.assign(new Error('unlink failed'), { code: 'EIO' }))
      try {
        await expect(outbox.health('live')).rejects.toThrow('unlink failed')
        const failed = { pendingCount: 3, lastFailure: 'outbox_removal_failed' }
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
      } finally {
        unlinkSpy.mockRestore()
        await outbox.dispose()
      }
    })

    it('keeps blocking finalization when the failure marker of a recovered removal cannot be deleted', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const directory = directoryPath
      const create = () => createIngestAnomalyOutbox({
        directoryPath: directory, retryDelayMs: 60_000, removalFailureHoldMs: 0, projectEnvelope: () => undefined,
      })
      const outbox = create()
      const originalOpen = fsPromises.open
      const originalUnlink = fsPromises.unlink
      const originalRm = fsPromises.rm
      let removed = false
      // One directory sync fails, straight after the staged file is removed.
      const unlinkSpy = vi.spyOn(fsPromises, 'unlink').mockImplementation(async (target) => {
        await originalUnlink(target)
        removed = true
      })
      const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof originalOpen>) => {
        if (args[0] !== directory || !removed) return originalOpen(...args)
        removed = false
        throw Object.assign(new Error('directory sync failed'), { code: 'EIO' })
      }) as typeof fsPromises.open)
      const failed = { pendingCount: 0, lastFailure: 'outbox_removal_failed' }
      let refusedDeletes = 0
      const rmSpy = vi.spyOn(fsPromises, 'rm').mockImplementation(async (target, options) => {
        if (!path.basename(String(target)).startsWith('degraded-health-')) return originalRm(target, options)
        refusedDeletes += 1
        throw Object.assign(new Error('marker delete failed'), { code: 'EIO' })
      })
      try {
        await outbox.deliver(rejectionFor('live', 'live-1')).catch(() => undefined)
        unlinkSpy.mockRestore()
        openSpy.mockRestore()
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
        // The directory is healthy again, but the durable marker cannot be deleted.
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
        expect(refusedDeletes).toBeGreaterThan(0)
        await expect(outbox.runWithHealthyEvidenceFence('live', 'finalization', async () => 'ran'))
          .rejects.toMatchObject({ code: 'EVIDENCE_HEALTH_BLOCKED' })
        // Later evidence that saves cleanly reaches the same refused delete.
        await outbox.deliver(rejectionFor('live', 'live-2')).catch(() => undefined)
        await expect(outbox.health('live')).resolves.toMatchObject(failed)
      } finally {
        unlinkSpy.mockRestore()
        openSpy.mockRestore()
        rmSpy.mockRestore()
      }
      await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 0, lastFailure: null })
      await expect(outbox.runWithHealthyEvidenceFence('live', 'finalization', async () => 'ran'))
        .resolves.toBe('ran')
      await outbox.dispose()
      const restarted = create()
      await expect(restarted.health('live')).resolves.toMatchObject({ lastFailure: null })
      await restarted.dispose()
    })

    it('refuses a fence promptly when its own evidence is refused, without draining other missions first', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      // Legacy names sort in this order: the fenced mission's refused file is in the first pass.
      const names = ['0', ...Array.from({ length: 9 }, (_, index) => String(index + 1))]
      for (const name of names) {
        await writeFile(path.join(directoryPath, `${name}.json`),
          JSON.stringify(rejectionFor(name === '0' ? 'late' : 'live', name)), 'utf8')
      }
      let livePasses = 0
      const outbox = createIngestAnomalyOutbox({
        directoryPath, replayBatchSize: 2, retryDelayMs: 60_000,
        projectEnvelope: (envelope) => {
          if (envelope.missionId === 'live') { livePasses += 1; return }
          throw Object.assign(new Error('mission is finalized'), { code: 'LATE_EVIDENCE_AFTER_FINALIZATION' })
        },
      })
      try {
        await expect(outbox.runWithHealthyEvidenceFence('late', 'cleanup', async () => 'ran'))
          .rejects.toMatchObject({ code: 'EVIDENCE_HEALTH_BLOCKED' })
        expect(livePasses).toBe(1)
      } finally { await outbox.dispose() }
    })

    it('spends one retry allowance per replay pass when the database stays locked', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      let attempts = 0
      const outbox = createIngestAnomalyOutbox({
        directoryPath,
        retryDelayMs: 60_000,
        projectEnvelope: () => {
          attempts += 1
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
        },
      })
      await Promise.all(['a', 'b', 'c'].map((id) => outbox.deliver(rejectionFor('live', id))))
      attempts = 0
      await expect(outbox.health('live')).resolves.toMatchObject({
        pendingCount: 3, lastFailure: 'ledger_projection_failed',
      })
      expect(attempts).toBe(1)
    })

    it('keeps retrying a failed live projection during the archive', async () => {
      let attempts = 0
      const { gate, fenced, outbox } = await holdFence({
        retryDelayMs: 1,
        projectEnvelope: () => {
          attempts += 1
          if (attempts === 1) throw new Error('ledger busy')
        },
      })
      await outbox.deliver(rejectionFor('live', 'live-1'))
      await vi.waitFor(() => expect(attempts).toBe(2))
      await expect(outbox.health('live')).resolves.toMatchObject({ pendingCount: 0, lastFailure: null })
      gate.release()
      await fenced
    })

    it('waits for the archive and its queued work before disposal settles', async () => {
      const { outbox, projected, events, gate, fenced } = await holdFence()
      const late = outbox.deliver(rejectionFor('archived', 'archived-1'))
      const disposed = Promise.resolve(outbox.dispose()).then(() => { events.push('disposed') })
      await outbox.deliver(rejectionFor('live', 'live-1'))
      expect(events).toEqual(['started'])
      gate.release()
      await Promise.all([fenced, late, disposed])
      expect(events).toEqual(['started', 'finished', 'disposed'])
      expect(projected).toEqual(['live-1', 'archived-1'])
    })

    it('releases the mission after a failed archive', async () => {
      directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
      const projected: string[] = []
      const outbox = createIngestAnomalyOutbox({
        directoryPath,
        projectEnvelope: (envelope) => { projected.push(envelope.deliveryId) },
      })
      await expect(outbox.runWithHealthyEvidenceFence('archived', 'finalization', async () => {
        throw new Error('archive failed')
      })).rejects.toThrow('archive failed')
      await outbox.deliver(rejectionFor('archived', 'after-failure'))
      expect(projected).toEqual(['after-failure'])
    })
  })

  it('keeps a staged fix without a failure marker when the store closes before projection [audit P4]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      projectEnvelope: () => {
        throw Object.assign(new Error('Mission database write was cancelled.'), { name: 'AbortError' })
      },
    })
    await expect(outbox.deliver(createEnvelope('at-shutdown'))).resolves.toEqual({ persisted: true })
    await outbox.dispose()
    const names = await readdir(directoryPath)
    expect(names.filter((name) => name.endsWith('.json'))).toHaveLength(1)
    expect(names.filter((name) => name.endsWith('.marker'))).toEqual([])
  })

  it('uses Windows-safe staged filenames and skips unsupported directory fsync', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-'))
    const outbox = createIngestAnomalyOutbox({
      directoryPath,
      platform: 'win32',
      projectEnvelope: () => {
        throw new Error('projection unavailable')
      },
    })

    await expect(outbox.deliver(createEnvelope('rejection:unsafe-colon'))).resolves.toEqual({
      persisted: true,
    })

    const pendingFiles = (await readdir(directoryPath)).filter((name) => name.endsWith('.json'))
    expect(pendingFiles).toHaveLength(1)
    expect(pendingFiles[0]).toMatch(/^[a-f0-9]{16}-[a-f0-9]{64}\.json$/u)
  })

  it('keeps a durable per-mission marker while the renderer holds rejected-position evidence [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-pending-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    // Before any session ran the marker protocol, absence proves nothing.
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: [], uncertain: true })
    await outbox.establishRendererEvidenceProtocol()
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: [], uncertain: false })

    await outbox.setRendererEvidencePending('mission-1', true)
    await outbox.setRendererEvidencePending('mission-2', true)
    const firstKey = (await outbox.readRendererEvidencePending()).markers[0]!.markerKey
    // Re-marking a held mission keeps its key: it is the same holding.
    await outbox.setRendererEvidencePending('mission-1', true)
    expect((await outbox.readRendererEvidencePending()).markers[0]!.markerKey).toBe(firstKey)
    expect((await readdir(directoryPath)).filter((name) => name.startsWith('renderer-evidence-pending-')))
      .toHaveLength(2)
    expect((await readdir(directoryPath)).some((name) => name.endsWith('.tmp'))).toBe(false)

    // A new process reads the same durable truth.
    const restarted = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await expect(restarted.readRendererEvidencePending()).resolves.toMatchObject({
      missionIds: ['mission-1', 'mission-2'],
      uncertain: false,
    })
    await restarted.setRendererEvidencePending('mission-1', false)
    await restarted.setRendererEvidencePending('mission-3', false)
    await expect(restarted.readRendererEvidencePending()).resolves.toMatchObject({
      missionIds: ['mission-2'],
      uncertain: false,
    })
    // A new holding after release gets a new key.
    await restarted.setRendererEvidencePending('mission-1', true)
    const renewed = (await restarted.readRendererEvidencePending()).markers.find((marker) => marker.missionId === 'mission-1')
    expect(renewed?.markerKey).not.toBe(firstKey)
    // Marker files are not envelopes: health and replay ignore them.
    await expect(restarted.health('mission-2')).resolves.toMatchObject({ pendingCount: 0, corruptCount: 0 })
  })

  it('treats a crash before the marker rename as no marker, and a damaged marker as uncertain until cleared [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-pending-crash-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await outbox.establishRendererEvidenceProtocol()
    await outbox.setRendererEvidencePending('mission-1', true)
    const [markerName] = (await readdir(directoryPath)).filter((name) => name.startsWith('renderer-evidence-pending-'))
    // An interrupted atomic write leaves only its temporary file behind.
    await writeFile(path.join(directoryPath, `renderer-evidence-pending-${'a'.repeat(16)}.json.marker.1234.tmp`), '{')
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: ['mission-1'], uncertain: false })

    // A marker we cannot read could belong to any mission: never "nothing pending".
    const damagedName = `renderer-evidence-pending-${'b'.repeat(16)}.json.marker`
    await writeFile(path.join(directoryPath, damagedName), 'not json')
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: ['mission-1'], uncertain: true })
    await writeFile(path.join(directoryPath, markerName!), JSON.stringify({ version: 1, missionId: 'other-mission' }))
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: [], uncertain: true })

    // Clearing the sealed missions also removes what cannot be attributed.
    await outbox.clearRendererEvidencePending(['mission-9'])
    await expect(outbox.readRendererEvidencePending()).resolves.toMatchObject({ missionIds: [], uncertain: false })
  })

  it('does not start a new loss generation when the same marker is sealed twice [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-seal-key-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    const markerKey = 'c'.repeat(64)
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', markerKey)
    const acknowledged = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')

    // The marker's removal failed, and a later failure seals it again.
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', markerKey)
    const restarted = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await restarted.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', markerKey)
    await expect(restarted.readEvidenceLossAcknowledgementCandidate('mission-1'))
      .resolves.toEqual(acknowledged)

    // A different holding that was lost is a new loss the admin must see.
    await restarted.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', 'd'.repeat(64))
    await expect(restarted.readEvidenceLossAcknowledgementCandidate('mission-1'))
      .resolves.not.toEqual(acknowledged)
    await expect(restarted.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', 'not-a-key'))
      .rejects.toThrow(/seal key/u)
  })

  it('re-seals after a failed seal write instead of treating the key as done [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-seal-retry-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    const markerKey = 'f'.repeat(64)
    const original = fsPromises.open.bind(fsPromises)
    const openSpy = vi.spyOn(fsPromises, 'open').mockImplementationOnce((async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }) as typeof fsPromises.open).mockImplementation(original as typeof fsPromises.open)
    try {
      await expect(outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', markerKey))
        .rejects.toThrow('disk full')
    } finally {
      openSpy.mockRestore()
    }
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', markerKey)

    const restarted = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await expect(restarted.readEvidenceLossAcknowledgementCandidate('mission-1'))
      .resolves.toMatchObject({ reasons: ['renderer_pending_evidence_lost'] })
  })

  it('gives a new holding a fresh key when a sealed marker was left behind [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-sealed-leftover-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await outbox.establishRendererEvidenceProtocol()
    await outbox.setRendererEvidencePending('mission-1', true)
    const sealedKey = (await outbox.readRendererEvidencePending()).markers[0]!.markerKey
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', sealedKey)
    // The marker's removal failed, so it is still there when new evidence is held.
    await outbox.setRendererEvidencePending('mission-1', true)

    const freshKey = (await outbox.readRendererEvidencePending()).markers[0]!.markerKey
    expect(freshKey).not.toBe(sealedKey)
    const acknowledged = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', freshKey)
    await expect(outbox.readEvidenceLossAcknowledgementCandidate('mission-1'))
      .resolves.not.toEqual(acknowledged)
  })

  it('makes a newly lost staged incident a new loss generation over an acknowledged one [DON-318]', async () => {
    directoryPath = await mkdtemp(path.join(tmpdir(), 'sartracker-ingest-outbox-incident-generation-'))
    const outbox = createIngestAnomalyOutbox({ directoryPath, projectEnvelope: vi.fn() })
    await outbox.markEvidenceLoss('mission-1', 'renderer_pending_evidence_lost', 'a'.repeat(64))
    const acknowledged = await outbox.readEvidenceLossAcknowledgementCandidate('mission-1')

    await outbox.stageRendererEvidenceIncident(
      [{ missionId: 'mission-1', scopeReason: 'finished_unfinalized_mission' }],
      'incident-after-acknowledgement',
    )
    await outbox.resolveRendererEvidenceIncidents('incident-after-acknowledgement', 'lost')

    await expect(outbox.readEvidenceLossAcknowledgementCandidate('mission-1'))
      .resolves.not.toEqual(acknowledged)
  })

  function createEnvelope(deliveryId: string): RejectionEnvelope {
    return {
      deliveryId,
      missionId: 'mission-1',
      anomalyKey: 'source:123',
      deviceId: 'tracker-1',
      sourcePositionId: '123',
      reasonClass: 'invalid_coordinates',
      receivedAt: '2026-08-22T10:00:00.000Z',
      canonicalEvidence: {
        source_position_id: '123',
        device_id: 'tracker-1',
        latitude: 200,
      },
    }
  }
})
