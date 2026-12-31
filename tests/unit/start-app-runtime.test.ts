import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AutosaveStore } from '../../src/features/persistence/mission-autosave'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
import { startMissionRuntime } from '../../src/features/mission/start-mission-runtime'
import { useSettingsApplyStore } from '../../src/features/settings/settings-apply-store'
import { createSettingsDraft, DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { saveAppSettings } from '../../src/infrastructure/settings-store/tauri-settings-store'
import { useUnusedMissionRootsStore } from '../../src/features/settings/unused-mission-roots-store'
import type { CoreFeatureRuntimeHandles } from '../../src/features/runtime/start-core-feature-runtimes'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { startTrackingRuntime as realStartTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import type { TrackingHistoryChunkPersistenceInput } from '../../src/features/tracking/polling-manager'

type StartTrackingInput = Parameters<typeof realStartTrackingRuntime>[0]

const coverageFlagState = vi.hoisted(() => ({ enabled: false }))
const ARCHIVE_CUSTODY = {
  operationId: '0d1d5cad-68d8-4f2e-a9c7-8372f448d6c3',
  passphrase: 'Runtime archive passphrase 2026!',
  recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
} as const

vi.mock('../../src/features/runtime/coverage-flag', () => ({
  isCoverageEnabled: () => coverageFlagState.enabled,
  resolveCoverageRuntimeEnabled: (input: {
    readonly missionModelEnabled: boolean
    readonly coverageEnabled: boolean
  }) => input.missionModelEnabled && input.coverageEnabled,
}))

describe('app runtime startup', () => {
  afterEach(() => {
    coverageFlagState.enabled = false
    vi.unstubAllGlobals()
    useMissionStore.setState(useMissionStore.getInitialState())
    useSettingsApplyStore.setState(useSettingsApplyStore.getInitialState())
    useUnusedMissionRootsStore.setState(useUnusedMissionRootsStore.getInitialState())
    window.localStorage.clear()
    useIngestHealthStore.setState(useIngestHealthStore.getInitialState())
    useParticipantStore.setState(useParticipantStore.getInitialState())
  })

  it('publishes current rejections before non-blocking durable evidence delivery [DON-268]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 8,
      },
    })
    const recordIngestRejections = vi.fn().mockImplementation(async (input) => ({
      acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
      health: {
        state: 'healthy', reason: null, pendingCount: 0, corruptCount: 0,
        conflictCount: 0, rejectedCount: 1, affectedDeviceCount: 1,
        conflictDeviceIds: [],
      },
    }))
    const recordIngestEvidenceLoss = vi.fn().mockResolvedValue({
      state: 'critical', reason: 'mission_persistence_failed', pendingCount: 0,
      corruptCount: 0, conflictCount: 0, rejectedCount: 0,
      affectedDeviceCount: 0, conflictDeviceIds: [],
    })
    const missionStore = Object.assign(createMissionStoreStub(), {
      getActiveMission: vi.fn().mockResolvedValue(useMissionStore.getState().currentMission),
      recordIngestRejections,
      recordIngestEvidenceLoss,
      getIngestEvidenceHealth: vi.fn().mockResolvedValue({
        state: 'healthy', reason: null, pendingCount: 0, corruptCount: 0,
        conflictCount: 0, rejectedCount: 0, affectedDeviceCount: 0,
        conflictDeviceIds: [],
      }),
    })
    let rejectionHook: ((rejections: readonly {
      readonly deviceId: string | null
      readonly reason: 'invalid_coordinates'
      readonly rowIndex: number
      readonly anomalyKey: string
      readonly canonicalEvidence: Readonly<Record<string, unknown>>
    }[], context: {
      readonly missionId: string | null
      readonly observedAt: string
      readonly suppressOperationalPublication?: boolean
    }) => void | Promise<void>) | undefined
    let breadcrumbRejectionHook: typeof rejectionHook
    const createPollingManager = vi.fn().mockImplementation((_client, options) => {
      rejectionHook = options.onCurrentPositionRejections
      breadcrumbRejectionHook = options.onBreadcrumbRejections
      return { start: vi.fn(), stop: vi.fn() }
    })
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      input.createPoller({}, {
        onSnapshot: vi.fn(), onStatusChange: vi.fn(),
        getInitialBreadcrumbs: vi.fn().mockResolvedValue([]),
        getInitialBreadcrumbTotals: vi.fn().mockResolvedValue({}),
        getInitialBreadcrumbSelectionMetadata: vi.fn().mockResolvedValue({}),
        getInitialHistoryCheckpoints: vi.fn().mockResolvedValue({}),
        onPollDiagnostic: vi.fn(),
      })
      return vi.fn()
    })
    const startMissionGovernanceRuntime = vi.fn().mockResolvedValue({})

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(missionStore),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime,
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
    })
    rejectionHook?.(
      [{
        deviceId: 'device-1', reason: 'invalid_coordinates', rowIndex: 0,
        anomalyKey: 'source:bad-1', canonicalEvidence: { id: 'bad-1' },
      }],
      { missionId: 'mission-1', observedAt: '2026-08-22T10:00:01.000Z' },
    )

    expect(useIngestHealthStore.getState().summary.totalRejected).toBe(1)
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(1))
    expect(recordIngestRejections).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: 'mission-1',
      rejections: [expect.objectContaining({
        receivedAt: '2026-08-22T10:00:01.000Z',
      })],
    }))
    breadcrumbRejectionHook?.(
      [
        {
          deviceId: 'device-1', reason: 'invalid_coordinates', rowIndex: 0,
          anomalyKey: 'source:history-bad-1', canonicalEvidence: { id: 'history-bad-1' },
        },
        {
          deviceId: 'device-1', reason: 'invalid_coordinates', rowIndex: 1,
          anomalyKey: 'source:history-bad-2', canonicalEvidence: { id: 'history-bad-2' },
        },
      ],
      { missionId: 'mission-1', observedAt: '2026-08-22T10:00:02.000Z' },
    )
    expect(useIngestHealthStore.getState().summary.totalRejected).toBe(1)
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(2))
    expect(recordIngestRejections).toHaveBeenLastCalledWith(expect.objectContaining({
      mission_id: 'mission-1',
      rejections: [
        expect.objectContaining({ receivedAt: '2026-08-22T10:00:02.000Z' }),
        expect.objectContaining({ receivedAt: '2026-08-22T10:00:02.000Z' }),
      ],
    }))
    const selectedSummary = useIngestHealthStore.getState().summary
    const retiringContext = { missionId: 'mission-1',
      observedAt: '2026-08-22T10:00:03.000Z', suppressOperationalPublication: true }
    rejectionHook?.([], retiringContext)
    expect(useIngestHealthStore.getState().summary).toBe(selectedSummary)
    rejectionHook?.([{
      deviceId: 'device-2', reason: 'invalid_coordinates', rowIndex: 0,
      anomalyKey: 'source:retired-bad-1', canonicalEvidence: { id: 'retired-bad-1' },
    }], retiringContext)
    expect(useIngestHealthStore.getState().summary).toBe(selectedSummary)
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledTimes(3))
    expect(recordIngestRejections).toHaveBeenLastCalledWith(expect.objectContaining({
      mission_id: 'mission-1', rejections: [expect.objectContaining({
        receivedAt: retiringContext.observedAt,
      })],
    }))
    // A history reply larger than the renderer buffer is saved, not counted as lost [DON-464].
    await breadcrumbRejectionHook?.(Array.from({ length: 4_500 }, (_unused, rowIndex) => ({
      deviceId: 'device-1', reason: 'invalid_coordinates', rowIndex,
      anomalyKey: `source:burst-${rowIndex}`, canonicalEvidence: { id: `burst-${rowIndex}` },
    })), { missionId: 'mission-1', observedAt: '2026-08-22T10:00:04.000Z' })
    await vi.waitFor(() => expect(recordIngestRejections.mock.calls
      .reduce((total, [input]) => total + input.rejections.length, 0)).toBe(4 + 4_500))
    expect(recordIngestEvidenceLoss).not.toHaveBeenCalled()
    expect(missionStore.getIngestEvidenceHealth).toHaveBeenCalledWith('mission-1')
    await startTrackingRuntime.mock.calls[0]?.[0].recordMissionEvidenceLoss?.(
      'mission-1',
      'mission_persistence_failed',
    )
    expect(recordIngestEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      reason: 'mission_persistence_failed',
    })
    const governanceMissionStore = startMissionGovernanceRuntime.mock.calls[0]?.[0].missionStore
    expect(governanceMissionStore.finalizeMission).not.toBe(missionStore.finalizeMission)
    await governanceMissionStore.finalizeMission('mission-1', ARCHIVE_CUSTODY)
    expect(missionStore.finalizeMission).toHaveBeenCalledWith('mission-1', ARCHIVE_CUSTODY)
  })

  it('does not let delayed startup health clear newer renderer-held evidence', async () => {
    const activeMission = {
      id: 'mission-1', name: 'Mission 1', status: 'active' as const,
      start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
      finish_time: null, paused_seconds: 0, notes: null, schema_version: 10,
    }
    useMissionStore.setState({ phase: 'active', currentMission: activeMission })
    let resolveStartupHealth: ((health: ReturnType<typeof healthyEvidence>) => void) | undefined
    const missionStore = Object.assign(createMissionStoreStub(), {
      getActiveMission: vi.fn().mockResolvedValue(activeMission),
      getIngestEvidenceHealth: vi.fn(() => new Promise<ReturnType<typeof healthyEvidence>>(
        (resolve) => { resolveStartupHealth = resolve },
      )),
      recordIngestRejections: vi.fn(async () => new Promise(() => undefined)),
    })
    let rejectionHook: ((rejections: readonly {
      readonly deviceId: string | null
      readonly reason: 'invalid_coordinates'
      readonly rowIndex: number
      readonly anomalyKey: string
      readonly canonicalEvidence: Readonly<Record<string, unknown>>
    }[], context: { readonly missionId: string | null; readonly observedAt: string }) => void) | undefined
    const createPollingManager = vi.fn().mockImplementation((_client, options) => {
      rejectionHook = options.onCurrentPositionRejections
      return { start: vi.fn(), stop: vi.fn() }
    })
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      input.createPoller({}, {
        onSnapshot: vi.fn(), onStatusChange: vi.fn(),
        getInitialBreadcrumbs: vi.fn().mockResolvedValue([]),
        getInitialBreadcrumbTotals: vi.fn().mockResolvedValue({}),
        getInitialBreadcrumbSelectionMetadata: vi.fn().mockResolvedValue({}),
        getInitialHistoryCheckpoints: vi.fn().mockResolvedValue({}),
        onPollDiagnostic: vi.fn(),
      })
      return vi.fn()
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(missionStore),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
    })
    rejectionHook?.([{
      deviceId: 'device-1', reason: 'invalid_coordinates', rowIndex: 0,
      anomalyKey: 'source:pending', canonicalEvidence: { id: 'pending' },
    }], { missionId: 'mission-1', observedAt: '2026-08-22T10:00:01.000Z' })
    expect(useIngestHealthStore.getState().evidenceHealth).toMatchObject({
      state: 'degraded', reason: 'renderer_evidence_pending', pendingCount: 1,
    })

    resolveStartupHealth?.(healthyEvidence())
    await vi.waitFor(() => expect(missionStore.getIngestEvidenceHealth).toHaveBeenCalledOnce())
    await Promise.resolve()

    expect(useIngestHealthStore.getState().evidenceHealth).toMatchObject({
      state: 'degraded', reason: 'renderer_evidence_pending', pendingCount: 1,
    })
  })

  it('does not let delayed startup health resurrect a finalized mission', async () => {
    const activeMission = {
      id: 'mission-finalized', name: 'Mission finalized', status: 'active' as const,
      start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
      finish_time: null, paused_seconds: 0, notes: null, schema_version: 10,
    }
    let resolveStartupHealth: ((health: ReturnType<typeof healthyEvidence>) => void) | undefined
    const startupHealth = new Promise<ReturnType<typeof healthyEvidence>>((resolve) => {
      resolveStartupHealth = resolve
    })
    const missionStore = Object.assign(createMissionStoreStub(), {
      getActiveMission: vi.fn().mockResolvedValue(activeMission),
      getIngestEvidenceHealth: vi.fn().mockReturnValue(startupHealth),
      recordIngestRejections: vi.fn(),
      finalizeMission: vi.fn().mockResolvedValue({
        mission: { ...activeMission, status: 'finalized' as const },
        archive: {},
      }),
    })
    const startMissionGovernanceRuntime = vi.fn().mockResolvedValue({})

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(missionStore),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime,
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })
    await vi.waitFor(() => expect(missionStore.getIngestEvidenceHealth).toHaveBeenCalledOnce())
    const governanceStore = startMissionGovernanceRuntime.mock.calls[0]?.[0].missionStore
    await governanceStore.finalizeMission(activeMission.id, ARCHIVE_CUSTODY)

    resolveStartupHealth?.({
      ...healthyEvidence(),
      state: 'critical',
      reason: 'outbox_corrupt_record',
      corruptCount: 1,
    })
    await startupHealth
    await Promise.resolve()
    await Promise.resolve()

    expect(useIngestHealthStore.getState().evidenceHealth).toEqual(healthyEvidence())
  })

  it('does not let delayed startup health rejection resurrect a finalized mission', async () => {
    const activeMission = {
      id: 'mission-finalized', name: 'Mission finalized', status: 'active' as const,
      start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
      finish_time: null, paused_seconds: 0, notes: null, schema_version: 10,
    }
    let rejectStartupHealth: ((error: Error) => void) | undefined
    const startupHealth = new Promise<ReturnType<typeof healthyEvidence>>((_resolve, reject) => {
      rejectStartupHealth = reject
    })
    const missionStore = Object.assign(createMissionStoreStub(), {
      getActiveMission: vi.fn().mockResolvedValue(activeMission),
      getIngestEvidenceHealth: vi.fn().mockReturnValue(startupHealth),
      recordIngestRejections: vi.fn(),
      finalizeMission: vi.fn().mockResolvedValue({
        mission: { ...activeMission, status: 'finalized' as const },
        archive: {},
      }),
    })
    const startMissionGovernanceRuntime = vi.fn().mockResolvedValue({})

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(missionStore),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime,
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })
    await vi.waitFor(() => expect(missionStore.getIngestEvidenceHealth).toHaveBeenCalledOnce())
    const governanceStore = startMissionGovernanceRuntime.mock.calls[0]?.[0].missionStore
    await governanceStore.finalizeMission(activeMission.id, ARCHIVE_CUSTODY)

    rejectStartupHealth?.(new Error('health read failed'))
    await startupHealth.catch(() => undefined)
    await Promise.resolve()
    await Promise.resolve()

    expect(useIngestHealthStore.getState().evidenceHealth).toEqual(healthyEvidence())
    await governanceStore.unlockFinalizedMission({
      mission_id: activeMission.id,
      admin_name: 'Duty Admin',
      reason: 'Review correction.',
    })
    expect(useIngestHealthStore.getState().evidenceHealth).toMatchObject({
      state: 'critical', reason: 'evidence_health_unavailable',
    })
  })

  it('publishes startup health rejection while its mission remains active', async () => {
    const activeMission = {
      id: 'mission-active', name: 'Mission active', status: 'active' as const,
      start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
      finish_time: null, paused_seconds: 0, notes: null, schema_version: 10,
    }
    const missionStore = Object.assign(createMissionStoreStub(), {
      getActiveMission: vi.fn().mockResolvedValue(activeMission),
      getIngestEvidenceHealth: vi.fn().mockRejectedValue(new Error('health read failed')),
      recordIngestRejections: vi.fn(),
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(missionStore),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })

    await vi.waitFor(() => expect(useIngestHealthStore.getState().evidenceHealth).toMatchObject({
      state: 'critical', reason: 'evidence_health_unavailable',
    }))
  })

  it('fetches history for every participant even with a saved legacy device list [DON-295]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1',
        name: 'Mission 1',
        status: 'active',
        start_time: '2026-08-08T00:00:00.000Z',
        pause_time: null,
        finish_time: null,
        paused_seconds: 0,
        notes: null,
        schema_version: 1,
      },
    })
    // A 13.4 install may hold the retired Devices "Add" list; it must not narrow anything.
    window.localStorage.setItem('sartracker:active-mission-devices', JSON.stringify({
      state: { activeDeviceIdsByMission: { 'mission-1': ['2'] } },
      version: 0,
    }))
    useParticipantStore.setState({
      activeMissionId: 'mission-1',
      scope: createParticipationScope({
        participants: [{
          id: 'participant-7', mission_id: 'mission-1', kind: 'device',
          traccar_device_id: '7', mission_team_id: null, traccar_group_id: null,
          team_name: null, provenance: 'explicit',
          effective_from: '2026-08-08T00:00:00.000Z',
          added_at: '2026-08-08T00:00:00.000Z', added_by: 'Coordinator',
          removed_at: '2026-08-08T01:00:00.000Z', removed_by: 'Coordinator',
        }],
        membershipEvents: [],
      }),
    })

    const createPollingManager = vi.fn().mockReturnValue({
      start: vi.fn(),
      stop: vi.fn(),
    })
    const onCurrentSnapshot = vi.fn()
    const waitForCurrentEvidenceCapacity = vi.fn()
    const persistHistoryChunks = vi.fn().mockResolvedValue(undefined)
    const persistHistoryRequests = vi.fn()
    const persistJoinableHistoryChunks = vi.fn()
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      input.createPoller({}, {
        onSnapshot: vi.fn(),
        onCurrentSnapshot,
        waitForCurrentEvidenceCapacity,
        onStatusChange: vi.fn(),
        getInitialBreadcrumbs: vi.fn().mockResolvedValue([]),
        getInitialBreadcrumbTotals: vi.fn().mockResolvedValue({}),
        getInitialBreadcrumbSelectionMetadata: vi.fn().mockResolvedValue({}),
        getInitialHistoryCheckpoints: vi.fn().mockResolvedValue({
          '7': {
            historyFrom: '2026-08-08T00:00:00.000Z',
            reconciledUntil: '2026-08-08T02:00:00.000Z',
          },
        }),
        getCanonicalBreadcrumbs: vi.fn().mockResolvedValue({
          positions: [],
          totalObservedByDevice: {},
          selectionMetadataByDevice: {},
        }),
        persistHistoryChunk: vi.fn().mockResolvedValue({ changed: false }),
        persistHistoryChunks,
        persistHistoryRequests,
        persistJoinableHistoryChunks,
        onPollDiagnostic: vi.fn(),
      })
      return vi.fn()
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
    })
    useParticipantStore.setState({
      activeMissionId: 'mission-1',
      scope: createParticipationScope({
        participants: [{
          id: 'participant-7', mission_id: 'mission-1', kind: 'device',
          traccar_device_id: '7', mission_team_id: null, traccar_group_id: null,
          team_name: null, provenance: 'explicit',
          effective_from: '2026-08-08T00:00:00.000Z',
          added_at: '2026-08-08T00:00:00.000Z', added_by: 'Coordinator',
          removed_at: '2026-08-08T01:00:00.000Z', removed_by: 'Coordinator',
        }],
        membershipEvents: [],
      }),
    })

    const pollingOptions = createPollingManager.mock.calls[0]?.[1] as {
      readonly getBreadcrumbDeviceIds?: () => readonly string[]
      readonly getParticipantDeviceIds?: () => readonly string[] | null
      readonly getInitialHistoryCheckpoints?: () => Promise<unknown>
      readonly getCanonicalBreadcrumbs?: (missionId: string) => Promise<unknown>
      readonly persistHistoryChunk?: (input: unknown) => Promise<void>
      readonly persistHistoryChunks?: (inputs: readonly unknown[]) => Promise<void>
      readonly onCurrentSnapshot?: unknown
      readonly waitForCurrentEvidenceCapacity?: unknown
    }
    expect(pollingOptions.onCurrentSnapshot).toBe(onCurrentSnapshot)
    expect(pollingOptions.waitForCurrentEvidenceCapacity).toBe(waitForCurrentEvidenceCapacity)
    expect(pollingOptions.getBreadcrumbDeviceIds).toBeUndefined()
    expect(pollingOptions.getParticipantDeviceIds?.()).toEqual(['7'])
    await expect(pollingOptions.getInitialHistoryCheckpoints?.()).resolves.toEqual({
      '7': {
        historyFrom: '2026-08-08T00:00:00.000Z',
        reconciledUntil: '2026-08-08T02:00:00.000Z',
      },
    })
    expect(pollingOptions.persistHistoryChunk).toEqual(expect.any(Function))
    expect(pollingOptions.persistHistoryChunks).toBe(persistHistoryChunks)
    // Without these the app would save each tracker separately again [audit P1].
    expect(pollingOptions).toMatchObject({ persistHistoryRequests, persistJoinableHistoryChunks })
    await expect(
      pollingOptions.getCanonicalBreadcrumbs?.('mission-1'),
    ).resolves.toEqual({
      positions: [],
      totalObservedByDevice: {},
      selectionMetadataByDevice: {},
    })

  })

  it('forwards the store-agreement hook to the poller, and the storage warning waits for agreement [DON-338 round 11]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-08-22T10:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 8,
      },
    })
    const createPollingManager = vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() })
    const statuses: { readonly warningCodes?: readonly string[] }[] = []
    let storeWriteFails = true
    // The real tracking runtime builds the poller through the app factory;
    // only its outer environment (server, cache, store port) is synthetic.
    const startTrackingRuntime = vi.fn().mockImplementation(async (input: StartTrackingInput) =>
      realStartTrackingRuntime({
        ...input,
        config: { baseUrl: 'http://synthetic.invalid' },
        createClient: vi.fn().mockReturnValue({}),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: {
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          listPositions: vi.fn().mockResolvedValue([]),
          upsertDevice: vi.fn().mockResolvedValue(undefined),
          addPosition: vi.fn().mockRejectedValue(new Error('per-row writer must not be used')),
          persistTrackingPositionsBulk: vi.fn().mockImplementation(async () => {
            if (storeWriteFails) throw new Error('synthetic store failure')
            return { inserted: 0, duplicates: 0, rejected: [], refusedSourceIdentityConflicts: [] }
          }),
        },
        writeCache: false,
        applyStatus: (status) => {
          statuses.push(status)
          input.applyStatus(status)
        },
      }))

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
    })

    // Participant selection for the mission is loaded, so writes may proceed.
    useParticipantStore.setState({
      activeMissionId: 'mission-1',
      loading: false,
      error: null,
      scope: createParticipationScope({ participants: [], membershipEvents: [] }),
    })
    expect(startTrackingRuntime).toHaveBeenCalledTimes(1)
    expect(createPollingManager).toHaveBeenCalledTimes(1)
    const pollerOptions = createPollingManager.mock.calls[0]![1] as {
      readonly onStatusChange: (status: TrackingConnectionStatus) => void
      readonly persistHistoryChunk?: (input: TrackingHistoryChunkPersistenceInput) => Promise<unknown>
      readonly onTrailStoreAgreementChange?: (awaitingAgreement: boolean) => void
    }
    // The poller receives the runtime's hook through the real factory.
    expect(pollerOptions.onTrailStoreAgreementChange).toEqual(expect.any(Function))
    pollerOptions.onStatusChange({
      mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
    })
    const fix = {
      device_id: 'device-1', source_position_id: 'fix-1', lat: 53.1, lon: -6.1,
      accuracy: 5, altitude: null, speed: null, course: null, battery: null,
      timestamp: '2026-08-22T10:05:00.000Z', received_at: '2026-08-22T10:05:01.000Z',
      source: 'traccar' as const,
    }
    const chunk: TrackingHistoryChunkPersistenceInput = {
      phase: 'incremental', expectedMissionId: 'mission-1', deviceId: 'device-1',
      historyFrom: '2026-08-22T10:00:00.000Z', reconciledFrom: '2026-08-22T10:00:00.000Z',
      reconciledUntil: '2026-08-22T10:10:00.000Z', positions: [fix],
    }

    // A write fails; the poller marks the line as awaiting the store.
    await expect(pollerOptions.persistHistoryChunk!(chunk)).rejects.toThrow()
    pollerOptions.onTrailStoreAgreementChange!(true)
    await vi.waitFor(() => expect(statuses.at(-1)?.warningCodes).toContain('mission_storage_failed'))

    // The retry is confirmed, but the line has not been reloaded yet.
    storeWriteFails = false
    await pollerOptions.persistHistoryChunk!(chunk)
    pollerOptions.onStatusChange({
      mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
    })
    expect(statuses.at(-1)?.warningCodes).toContain('mission_storage_failed')

    // Only agreement reported by the poller clears the warning.
    pollerOptions.onTrailStoreAgreementChange!(false)
    pollerOptions.onStatusChange({
      mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
    })
    await vi.waitFor(() => expect(statuses.at(-1)?.warningCodes ?? []).not.toContain('mission_storage_failed'))
  })

  it('registers the service worker on startup', async () => {
    const registerServiceWorker = vi.fn().mockResolvedValue(undefined)

    await startAppRuntime({
      registerServiceWorker,
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      createMissionStore: vi.fn(),
      readRuntimeBootstrapSettings: vi.fn(),
      startMissionAutosave: vi.fn(),
      startMissionRuntime: vi.fn(),
      startMissionGovernanceRuntime: vi.fn(),
      startMarkerRuntime: vi.fn(),
      startDrawingRuntime: vi.fn(),
      startGpxRuntime: vi.fn(),
      startTrackingRuntime: vi.fn(),
    })

    expect(registerServiceWorker).toHaveBeenCalledTimes(1)
  })

  it('keeps tracking in paused last-known mode while mission recovery is awaiting operator action [TRK-001]', async () => {
    useMissionStore.setState({ phase: 'recovery', currentMission: null, recoverableMission: null })
    let getPollingMode: (() => string) | undefined
    const createPollingManager = vi.fn().mockImplementation((_client, options) => {
      getPollingMode = options.getPollingMode
      return { start: vi.fn(), stop: vi.fn() }
    })
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      input.createPoller({}, {
        onSnapshot: vi.fn(), onCurrentSnapshot: vi.fn(),
        waitForCurrentEvidenceCapacity: vi.fn().mockResolvedValue(undefined),
        onStatusChange: vi.fn(),
        getInitialBreadcrumbs: vi.fn().mockResolvedValue([]),
        getInitialBreadcrumbTotals: vi.fn().mockResolvedValue({}),
        getInitialBreadcrumbSelectionMetadata: vi.fn().mockResolvedValue({}),
        getInitialHistoryCheckpoints: vi.fn().mockResolvedValue({}),
        onPollDiagnostic: vi.fn(),
      })
      return vi.fn()
    })
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
    })

    expect(getPollingMode?.()).toBe('paused')
    await runtime?.dispose()
  })

  it('does not start default-on coverage against the unsupported Tauri mission store', async () => {
    coverageFlagState.enabled = true
    const startCoverageRuntime = vi.fn().mockReturnValue(vi.fn())
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(false),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
      startExactBreadcrumbDotRuntime: vi.fn().mockReturnValue(vi.fn()),
      startCoverageRuntime,
    })

    expect(startCoverageRuntime).toHaveBeenCalledWith(expect.anything(), { enabled: false })
    await runtime?.dispose()
  })

  it('starts mission autosave inside the Electron desktop runtime', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const createMissionStore = vi.fn().mockReturnValue(store)
    const startMissionAutosave = vi.fn().mockReturnValue(createAutosaveController())
    const startMissionRuntime = vi.fn().mockResolvedValue({})
    const startMissionGovernanceRuntime = vi.fn().mockResolvedValue({})
    const startMarkerRuntime = vi.fn().mockResolvedValue({})
    const startDrawingRuntime = vi.fn().mockResolvedValue({})
    const startTrackingRuntime = vi.fn().mockResolvedValue(vi.fn())
    const readRuntimeBootstrapSettings = vi.fn().mockResolvedValue({
      autosaveEnabled: true,
      autosaveIntervalMs: 45_000,
      trackingPollIntervalMs: 60_000,
      trackingCacheEnabled: false,
      trackingConfig: {
        baseUrl: 'https://traccar.example.com',
        email: 'ops@example.com',
        password: 'secret',
      },
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore,
      readRuntimeBootstrapSettings,
      startMissionAutosave,
      startMissionRuntime,
      startMissionGovernanceRuntime,
      startMarkerRuntime,
      startDrawingRuntime,
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    expect(createMissionStore).toHaveBeenCalledTimes(1)
    expect(readRuntimeBootstrapSettings).toHaveBeenCalledWith(false)
    expect(startMissionAutosave).toHaveBeenCalledWith(store, {
      intervalMs: 45_000,
    })
    expect(startMissionRuntime).toHaveBeenCalledWith({
      missionStore: store,
      applyRuntime: expect.any(Function),
      requestAutosaveSync: expect.any(Function),
      runMissionFinish: expect.any(Function),
    })
    expect(startMissionGovernanceRuntime).toHaveBeenCalledWith({
      missionStore: store,
      applyRuntime: expect.any(Function),
      requestAutosaveSync: expect.any(Function),
    })
    expect(startMarkerRuntime).toHaveBeenCalledWith({
      markerStore: store,
      attachmentStore: {
        ingest: expect.any(Function),
        openSaved: expect.any(Function),
      },
      applyRuntime: expect.any(Function),
      recordDiagnosticEvent: expect.any(Function),
    })
    expect(startDrawingRuntime).toHaveBeenCalledWith({
      drawingStore: store,
      applyRuntime: expect.any(Function),
      // A new drawing and its layer being shown are one store call [DON-406].
      saveNewDrawing: expect.any(Function),
      reportFailure: expect.any(Function),
      clearFailure: expect.any(Function),
      missionName: expect.any(Function),
    })
    expect(startTrackingRuntime).toHaveBeenCalledTimes(1)
    expect(startTrackingRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ baseUrl: 'https://traccar.example.com' }),
        createClient: expect.any(Function),
        cache: expect.objectContaining({
          read: expect.any(Function),
          write: expect.any(Function),
        }),
      }),
    )
  })

  it('keeps the legacy Tauri-backed Traccar client factory available for retained builds', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    let createClient: ((config: {
      readonly baseUrl: string
      readonly email?: string
      readonly password?: string
      readonly token?: string
    }) => unknown) | null = null
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      createClient = input.createClient
      return vi.fn()
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    expect(createClient).not.toBeNull()
    expect(createClient?.name).toBe('createTauriTraccarClient')
  })

  it('uses Electron mission, tracking, and cache adapters inside an Electron runtime', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const createMissionStore = vi.fn().mockReturnValue(store)
    const bridge = {
      sartrackerElectron: {
        readTrackingCache: vi.fn().mockResolvedValue('cached'),
        writeTrackingCache: vi.fn().mockResolvedValue('written'),
      },
    }
    vi.stubGlobal('window', bridge)
    let createClient: ((config: {
      readonly baseUrl: string
      readonly email?: string
      readonly password?: string
      readonly token?: string
    }) => unknown) | null = null
    let trackingCache: {
      readonly read: () => Promise<string | null>
      readonly write: (contents: string) => Promise<string>
    } | null = null
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      createClient = input.createClient
      trackingCache = input.cache
      return vi.fn()
    })

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore,
      readRuntimeBootstrapSettings: vi
        .fn()
        .mockResolvedValue(createBootstrapSettings({ trackingCacheEnabled: true })),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    expect(createMissionStore).toHaveBeenCalledWith('electron')
    expect(createClient).not.toBeNull()
    expect(createClient?.name).toBe('createElectronTraccarClient')
    expect(await trackingCache?.read()).toBe('cached')
    expect(await trackingCache?.write('next')).toBe('written')
  })

  it('prefers Electron when both desktop runtime markers are present', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const createMissionStore = vi.fn().mockReturnValue(store)

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore,
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })

    expect(createMissionStore).toHaveBeenCalledWith('electron')
  })

  it('does not create the mission store outside a desktop runtime', async () => {
    const createMissionStore = vi.fn()
    const startMissionAutosave = vi.fn()

    await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      createMissionStore,
      readRuntimeBootstrapSettings: vi.fn(),
      startMissionAutosave,
      startMissionRuntime: vi.fn(),
      startMissionGovernanceRuntime: vi.fn(),
      startMarkerRuntime: vi.fn(),
      startDrawingRuntime: vi.fn(),
      startGpxRuntime: vi.fn(),
      startTrackingRuntime: vi.fn(),
    })

    expect(createMissionStore).not.toHaveBeenCalled()
    expect(startMissionAutosave).not.toHaveBeenCalled()
  })

  it('keeps existing services alive when a settings reload fails', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const initialAutosaveStop = vi.fn()
    const initialTrackingStop = vi.fn()
    const startMissionAutosave = vi
      .fn()
      .mockReturnValueOnce(createAutosaveController(initialAutosaveStop))
    const startTrackingRuntime = vi
      .fn()
      .mockResolvedValueOnce(initialTrackingStop)
    const readRuntimeBootstrapSettings = vi
      .fn()
      .mockResolvedValueOnce(createBootstrapSettings())
      .mockRejectedValueOnce(new Error('settings unavailable'))

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave,
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    await expect(runtime?.reloadSettings()).rejects.toThrow('settings unavailable')
    expect(initialAutosaveStop).not.toHaveBeenCalled()
    expect(initialTrackingStop).not.toHaveBeenCalled()
  })

  it('disposes core feature runtimes when initial settings reload fails', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const disposeCoreFeatureRuntimes = vi.fn()
    const readRuntimeBootstrapSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error('settings unavailable'))

    await expect(
      startAppRuntime({
        registerServiceWorker: vi.fn().mockResolvedValue(undefined),
        isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
        createMissionStore: vi.fn().mockReturnValue(store),
        readRuntimeBootstrapSettings,
        startMissionAutosave: vi.fn(),
        startMissionRuntime: vi.fn(),
        startMissionGovernanceRuntime: vi.fn(),
        startMarkerRuntime: vi.fn(),
        startDrawingRuntime: vi.fn(),
        startGpxRuntime: vi.fn(),
        startTrackingRuntime: vi.fn(),
        startCoreFeatureRuntimes: vi
          .fn()
          .mockResolvedValue(createCoreFeatureRuntimeHandles(disposeCoreFeatureRuntimes)),
      }),
    ).rejects.toThrow('settings unavailable')

    expect(disposeCoreFeatureRuntimes).toHaveBeenCalledTimes(1)
  })

  it('applies only the latest overlapping settings reload without starting stale services', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const initialAutosaveStop = vi.fn()
    const initialTrackingStop = vi.fn()
    const latestAutosaveStop = vi.fn()
    const latestTrackingStop = vi.fn()
    const staleAutosaveStop = vi.fn()
    const staleTrackingStop = vi.fn()

    let releaseFirstReload: (() => void) | null = null
    const readRuntimeBootstrapSettings = vi
      .fn()
      .mockResolvedValueOnce(createBootstrapSettings({ autosaveIntervalMs: 10_000 }))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstReload = () =>
              resolve(createBootstrapSettings({ autosaveIntervalMs: 20_000 }))
          }),
      )
      .mockResolvedValueOnce(createBootstrapSettings({ autosaveIntervalMs: 30_000 }))

    const startMissionAutosave = vi
      .fn()
      .mockReturnValueOnce(createAutosaveController(initialAutosaveStop))
      .mockReturnValueOnce(createAutosaveController(latestAutosaveStop))
      .mockReturnValueOnce(createAutosaveController(staleAutosaveStop))

    const startTrackingRuntime = vi
      .fn()
      .mockResolvedValueOnce(initialTrackingStop)
      .mockResolvedValueOnce(latestTrackingStop)
      .mockResolvedValueOnce(staleTrackingStop)

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave,
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    const firstReload = runtime?.reloadSettings()
    const secondReload = runtime?.reloadSettings()
    await Promise.resolve()
    releaseFirstReload?.()
    await Promise.all([firstReload, secondReload])

    expect(initialAutosaveStop).toHaveBeenCalledTimes(1)
    expect(initialTrackingStop).toHaveBeenCalledTimes(1)
    expect(staleAutosaveStop).not.toHaveBeenCalled()
    expect(staleTrackingStop).not.toHaveBeenCalled()
    expect(latestAutosaveStop).not.toHaveBeenCalled()
    expect(latestTrackingStop).not.toHaveBeenCalled()
    expect(startMissionAutosave).toHaveBeenNthCalledWith(2, store, {
      intervalMs: 30_000,
    })
    expect(startMissionAutosave).toHaveBeenCalledTimes(2)
    expect(startTrackingRuntime).toHaveBeenCalledTimes(2)
  })

  it('stops the active tracking runtime before starting its replacement [DON-260]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const lifecycle: string[] = []
    let releaseInitialStop: (() => void) | undefined
    const startTrackingRuntime = vi
      .fn()
      .mockImplementationOnce(async () => {
        lifecycle.push('initial-start')
        return async () => {
          lifecycle.push('initial-stop-started')
          await new Promise<void>((resolve) => {
            releaseInitialStop = resolve
          })
          lifecycle.push('initial-stop-completed')
        }
      })
      .mockImplementationOnce(async () => {
        lifecycle.push('replacement-start')
        return async () => {
          lifecycle.push('replacement-stop')
        }
      })

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })

    const reload = runtime?.reloadSettings()
    await vi.waitFor(() => expect(releaseInitialStop).toBeTypeOf('function'))
    expect(lifecycle).toEqual(['initial-start', 'initial-stop-started'])
    releaseInitialStop?.()
    await reload

    expect(lifecycle).toEqual([
      'initial-start',
      'initial-stop-started',
      'initial-stop-completed',
      'replacement-start',
    ])
  })

  it('publishes the unused mission folder warning at startup and clears it once settings are saved [audit B10]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const notice = 'Backup mission root: /synthetic/usb.'
    const readRuntimeBootstrapSettings = vi.fn()
      .mockResolvedValueOnce({ ...createBootstrapSettings(), unusedMissionRootsNotice: notice })
      .mockRejectedValueOnce(new Error('settings unavailable'))
      .mockResolvedValue(createBootstrapSettings())

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })
    expect(useUnusedMissionRootsStore.getState().notice).toBe(notice)

    // A failed read proves nothing about the saved folder, so the warning stays.
    await expect(runtime!.reloadSettings()).rejects.toThrow('settings unavailable')
    expect(useUnusedMissionRootsStore.getState().notice).toBe(notice)

    await runtime!.reloadSettings()
    expect(useUnusedMissionRootsStore.getState().notice).toBeNull()
  })

  it('keeps a live tracking connection when settings are saved with auto-connect off [DON-352, audit M-67]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const readRuntimeBootstrapSettings = vi.fn(async (forceConnect?: boolean) =>
      forceConnect === true
        ? createBootstrapSettings()
        : { ...createBootstrapSettings(), trackingConfig: null })
    const startTrackingRuntime = vi.fn().mockResolvedValue(vi.fn())

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })
    // Startup respects auto-connect off: no connection yet.
    expect(readRuntimeBootstrapSettings).toHaveBeenLastCalledWith(false)
    expect(runtime!.isTrackingConnected()).toBe(false)

    // The coordinator connects with Save, Connect & Close.
    await runtime!.reloadSettings({ forceConnect: true })
    expect(runtime!.isTrackingConnected()).toBe(true)

    // A later Save & Close must keep that connection instead of tearing it down.
    await runtime!.reloadSettings({ forceConnect: false })
    expect(readRuntimeBootstrapSettings).toHaveBeenLastCalledWith(true)
    expect(runtime!.isTrackingConnected()).toBe(true)
  })

  it('passes Try again to the live tracking session without reconnecting [DON-376]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const readRuntimeBootstrapSettings = vi.fn(async (forceConnect?: boolean) =>
      forceConnect === true
        ? createBootstrapSettings()
        : { ...createBootstrapSettings(), trackingConfig: null })
    const retryParticipantHistoryNow = vi.fn().mockResolvedValue({ kind: 'started', unfetchableDeviceCount: 0 })
    const session = Object.assign(vi.fn(), { reconfigure: vi.fn(), retryParticipantHistoryNow })
    const startTrackingRuntime = vi.fn().mockResolvedValue(session)

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
    })
    await runtime!.reloadSettings({ forceConnect: true })
    expect(await runtime!.retryParticipantHistory()).toEqual({ kind: 'started', unfetchableDeviceCount: 0 })
    expect(retryParticipantHistoryNow).toHaveBeenCalledOnce()
    // Try again never reconnects: no settings reload is started by it.
    expect(readRuntimeBootstrapSettings).toHaveBeenCalledTimes(2)

    await runtime!.dispose()
    expect(await runtime!.retryParticipantHistory()).toEqual({ kind: 'unavailable', reason: 'SAR Tracker is shutting down.' })
  })

  it('reports tracking as not connected after settings that stop tracking are applied [DON-352]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const readRuntimeBootstrapSettings = vi.fn()
      .mockResolvedValueOnce(createBootstrapSettings())
      .mockResolvedValueOnce({ ...createBootstrapSettings(), trackingConfig: null })

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings,
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(vi.fn()),
    })
    expect(runtime!.isTrackingConnected()).toBe(true)

    await runtime!.reloadSettings()

    expect(runtime!.isTrackingConnected()).toBe(false)
  })

  it('stops tracking on disposal but keeps backing up while the window stays open [DON-463]', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const autosave = createAutosaveController()
    const activeTrackingStop = vi.fn()
    const startMissionRuntimeStub = vi.fn().mockResolvedValue({})

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(autosave),
      startMissionRuntime: startMissionRuntimeStub,
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(activeTrackingStop),
    })

    await runtime?.dispose()

    expect(activeTrackingStop).toHaveBeenCalledTimes(1)
    expect(autosave.stop).not.toHaveBeenCalled()
    await startMissionRuntimeStub.mock.calls[0]![0].requestAutosaveSync('mission-finish')
    expect(autosave.requestSync).toHaveBeenCalledWith('mission-finish')
  })

  it('cleans every runtime despite a failed tracking stop and retries only unsettled cleanup [A-R11]', async () => {
    const failure = new Error('tracking stop failed')
    const stopTracking = Object.assign(vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined),
      { reconfigure: vi.fn() })
    const coreDispose = vi.fn()
    const stopCoverage = vi.fn()
    const stopDots = vi.fn()
    const stopAutosave = vi.fn()
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController(stopAutosave)),
      startCoreFeatureRuntimes: vi.fn().mockResolvedValue(createCoreFeatureRuntimeHandles(coreDispose)),
      startExactBreadcrumbDotRuntime: vi.fn().mockReturnValue(stopDots),
      startCoverageRuntime: vi.fn().mockReturnValue(stopCoverage),
      startTrackingRuntime: vi.fn().mockResolvedValue(stopTracking),
    })
    await expect(runtime!.dispose()).rejects.toThrow()
    expect(coreDispose).toHaveBeenCalledOnce()
    expect(stopCoverage).toHaveBeenCalledOnce()
    expect(stopDots).toHaveBeenCalledOnce()
    await runtime!.dispose()
    expect(stopTracking).toHaveBeenCalledTimes(2)
    expect(stopAutosave).not.toHaveBeenCalled()
    expect(coreDispose).toHaveBeenCalledOnce()
  })

  it('blocks Start after a saved server switch until the new server is applied [DON-415]', async () => {
    const missionStore = createMissionStoreStub()
    vi.mocked(missionStore.getRecoverableMission).mockResolvedValue(null)
    vi.mocked(missionStore.createMission).mockResolvedValue({
      id: 'm', name: 'Training', status: 'active', start_time: '2026-04-06T09:00:00Z',
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    })
    const start = await startMissionRuntime({ missionStore, applyRuntime: vi.fn() })
    const tracking = Object.assign(vi.fn(), { reconfigure: vi.fn() })
    const read = vi.fn().mockResolvedValue(createBootstrapSettings())
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn(), isTauriRuntimeAvailable: () => true,
      createMissionStore: () => missionStore, readRuntimeBootstrapSettings: read,
      startMissionAutosave: () => createAutosaveController(),
      startCoreFeatureRuntimes: vi.fn().mockResolvedValue(createCoreFeatureRuntimeHandles(vi.fn())),
      startTrackingRuntime: vi.fn().mockResolvedValue(tracking),
    })
    try {
      const first = createBootstrapSettings().trackingConfig
      const second = { ...first, baseUrl: 'https://second.invalid' }
      const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
      const changed = { ...draft, dataSource: { ...draft.dataSource, providerType: 'traccar_http' as const, ...second } }
      await saveAppSettings(changed)
      const held = Promise.withResolvers<ReturnType<typeof createBootstrapSettings>>()
      read.mockReturnValueOnce(held.promise).mockRejectedValueOnce(new Error('Read failed'))
      const superseded = runtime!.reloadSettings()
      await expect(runtime!.reloadSettings()).rejects.toThrow('Read failed')
      held.resolve({ ...createBootstrapSettings(), trackingConfig: second })
      await superseded
      useSettingsApplyStore.getState().clearFailure()
      await saveAppSettings({ ...changed, missionDefaults: { ...draft.missionDefaults, autoRefreshIntervalSeconds: 30 } })
      await expect(start.startMission({ name: 'Training' })).rejects.toThrow(/Settings → Save & Close/)
      expect(missionStore.createMission).not.toHaveBeenCalled()
      read.mockResolvedValue({ ...createBootstrapSettings(), trackingConfig: second })
      tracking.reconfigure.mockRejectedValueOnce(new Error('Bad configuration'))
      await expect(runtime!.reloadSettings()).rejects.toThrow('Bad configuration')
      await expect(start.startMission({ name: 'Training' })).rejects.toThrow(/server/i)
      await runtime!.reloadSettings({ forceConnect: false })
      await start.startMission({ name: 'Training' })
      expect(missionStore.createMission).toHaveBeenCalledOnce()
      await start.finishMission()
      // Stopping tracking was applied. A mission without live tracking remains allowed.
      await saveAppSettings(draft)
      read.mockResolvedValue({ ...createBootstrapSettings(), trackingConfig: null })
      await runtime!.reloadSettings()
      await start.startMission({ name: 'Offline training' })
      expect(missionStore.createMission).toHaveBeenCalledTimes(2)
    } finally { await runtime!.dispose() }
  })

  it('keeps the working autosave service after tracking reconfiguration throws [A-R13]', async () => {
    const oldAutosave = createAutosaveController()
    const newAutosave = createAutosaveController()
    const tracking = Object.assign(vi.fn().mockResolvedValue(undefined), {
      reconfigure: vi.fn().mockRejectedValue(new Error('invalid replacement')),
    })
    const startCore = vi.fn().mockResolvedValue(createCoreFeatureRuntimeHandles(vi.fn()))
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValueOnce(oldAutosave).mockReturnValue(newAutosave),
      startCoreFeatureRuntimes: startCore,
      startTrackingRuntime: vi.fn().mockResolvedValue(tracking),
    })
    await expect(runtime!.reloadSettings()).rejects.toThrow('invalid replacement')
    expect(oldAutosave.stop).not.toHaveBeenCalled()
    expect(newAutosave.stop).toHaveBeenCalledOnce()
    await startCore.mock.calls[0]![0].requestAutosaveSync('manual')
    expect(oldAutosave.requestSync).toHaveBeenCalledOnce()
    await runtime!.dispose()
  })

  it('joins a held reconfiguration before disposing both service generations [A-R11]', async () => {
    const held = Promise.withResolvers<void>()
    const tracking = Object.assign(vi.fn().mockResolvedValue(undefined), { reconfigure: vi.fn(() => held.promise) })
    const oldAutosave = createAutosaveController()
    const newAutosave = createAutosaveController()
    const coreDispose = vi.fn()
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValueOnce(oldAutosave).mockReturnValue(newAutosave),
      startCoreFeatureRuntimes: vi.fn().mockResolvedValue(createCoreFeatureRuntimeHandles(coreDispose)),
      startTrackingRuntime: vi.fn().mockResolvedValue(tracking),
    })
    const reload = runtime!.reloadSettings()
    await vi.waitFor(() => expect(tracking.reconfigure).toHaveBeenCalledOnce())
    const disposal = runtime!.dispose()
    expect(tracking).not.toHaveBeenCalled()
    expect(coreDispose).not.toHaveBeenCalled()
    held.resolve()
    await reload
    await disposal
    expect(tracking).toHaveBeenCalledOnce()
    // The replacement never took over, so the running backup stays in service.
    expect(oldAutosave.stop).not.toHaveBeenCalled()
    expect(newAutosave.stop).toHaveBeenCalledOnce()
    expect(coreDispose).toHaveBeenCalledOnce()
  })

  it('retains the original startup error while attempting all cleanup after another failure [A-R11]', async () => {
    const original = new Error('tracking startup failed')
    const cleanupFailure = new Error('dot cleanup failed')
    const coreDispose = vi.fn()
    const coverageStop = vi.fn()
    const result = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(createMissionStoreStub()),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startCoreFeatureRuntimes: vi.fn().mockResolvedValue(createCoreFeatureRuntimeHandles(coreDispose)),
      startExactBreadcrumbDotRuntime: vi.fn().mockReturnValue(() => { throw cleanupFailure }),
      startCoverageRuntime: vi.fn().mockReturnValue(coverageStop),
      startTrackingRuntime: vi.fn().mockRejectedValue(original),
    }).catch((error: unknown) => error)
    expect(result).toBeInstanceOf(AggregateError)
    expect((result as AggregateError).cause).toBe(original)
    expect((result as AggregateError).errors).toEqual([original, cleanupFailure])
    expect(coreDispose).toHaveBeenCalledOnce()
    expect(coverageStop).toHaveBeenCalledOnce()
  })

  it('keeps core runtime ownership until pending rejection evidence is drained', async () => {
    let acknowledgeEvidence: ((value: {
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthyEvidence>
    }) => void) | undefined
    const recordIngestRejections = vi.fn((input: {
      readonly rejections: readonly { readonly deliveryId: string }[]
    }) => new Promise<{
      acknowledgedDeliveryIds: string[]
      health: ReturnType<typeof healthyEvidence>
    }>((resolve) => {
      acknowledgeEvidence = () => resolve({
        acknowledgedDeliveryIds: input.rejections.map((entry) => entry.deliveryId),
        health: healthyEvidence(),
      })
    }))
    const store = Object.assign(createMissionStoreStub(), {
      recordIngestRejections,
      recordIngestEvidenceLoss: vi.fn(),
    })
    let rejectionHook: ((rejections: readonly {
      readonly deviceId: string | null
      readonly reason: 'invalid_coordinates'
      readonly rowIndex: number
      readonly anomalyKey: string
      readonly canonicalEvidence: Readonly<Record<string, unknown>>
    }[], context: {
      readonly missionId: string | null
      readonly observedAt: string
    }) => void) | undefined
    const createPollingManager = vi.fn().mockImplementation((_client, options) => {
      rejectionHook = options.onCurrentPositionRejections
      return { start: vi.fn(), stop: vi.fn() }
    })
    const activeTrackingStop = vi.fn()
    const startTrackingRuntime = vi.fn().mockImplementation(async (input) => {
      input.createPoller({}, {
        onSnapshot: vi.fn(), onStatusChange: vi.fn(),
        getInitialBreadcrumbs: vi.fn().mockResolvedValue([]),
        getInitialBreadcrumbTotals: vi.fn().mockResolvedValue({}),
        getInitialBreadcrumbSelectionMetadata: vi.fn().mockResolvedValue({}),
        getInitialHistoryCheckpoints: vi.fn().mockResolvedValue({}),
        onPollDiagnostic: vi.fn(),
      })
      return activeTrackingStop
    })
    const disposeCoreFeatureRuntimes = vi.fn()
    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(false),
      isElectronRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController()),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime,
      createPollingManager,
      startCoreFeatureRuntimes: vi
        .fn()
        .mockResolvedValue(createCoreFeatureRuntimeHandles(disposeCoreFeatureRuntimes)),
    })
    rejectionHook?.([{
      deviceId: 'device-1',
      reason: 'invalid_coordinates',
      rowIndex: 0,
      anomalyKey: 'source:pending-disposal',
      canonicalEvidence: { id: 'pending-disposal' },
    }], {
      missionId: 'mission-1',
      observedAt: '2026-08-22T10:00:01.000Z',
    })
    await vi.waitFor(() => expect(recordIngestRejections).toHaveBeenCalledOnce())

    const disposal = runtime?.dispose()

    await vi.waitFor(() => expect(activeTrackingStop).toHaveBeenCalledOnce())
    expect(disposeCoreFeatureRuntimes).not.toHaveBeenCalled()
    acknowledgeEvidence?.()
    await disposal
    expect(disposeCoreFeatureRuntimes).toHaveBeenCalledOnce()
  })

  it('keeps runtime disposal idempotent when called more than once', async () => {
    const store: MissionStore & AutosaveStore = createMissionStoreStub()
    const activeAutosaveStop = vi.fn()
    const activeTrackingStop = vi.fn()

    const runtime = await startAppRuntime({
      registerServiceWorker: vi.fn().mockResolvedValue(undefined),
      isTauriRuntimeAvailable: vi.fn().mockReturnValue(true),
      createMissionStore: vi.fn().mockReturnValue(store),
      readRuntimeBootstrapSettings: vi.fn().mockResolvedValue(createBootstrapSettings()),
      startMissionAutosave: vi.fn().mockReturnValue(createAutosaveController(activeAutosaveStop)),
      startMissionRuntime: vi.fn().mockResolvedValue({}),
      startMissionGovernanceRuntime: vi.fn().mockResolvedValue({}),
      startMarkerRuntime: vi.fn().mockResolvedValue({}),
      startDrawingRuntime: vi.fn().mockResolvedValue({}),
      startGpxRuntime: vi.fn().mockResolvedValue({}),
      startTrackingRuntime: vi.fn().mockResolvedValue(activeTrackingStop),
    })

    await runtime?.dispose()
    await runtime?.dispose()

    expect(activeAutosaveStop).not.toHaveBeenCalled()
    expect(activeTrackingStop).toHaveBeenCalledTimes(1)
    await expect(runtime?.reloadSettings()).rejects.toThrow('already been disposed')
  })
})

function createMissionStoreStub(): MissionStore & AutosaveStore {
  return {
    info: vi.fn(),
    createMissionArchive: vi.fn(),
    createMission: vi.fn(),
    upsertDevice: vi.fn(),
    getDevice: vi.fn(),
    listDevices: vi.fn(),
    addPosition: vi.fn(),
    listPositions: vi.fn(),
    latestPositions: vi.fn(),
    listMissionEvents: vi.fn(),
    upsertMarker: vi.fn(),
    getMarker: vi.fn(),
    listMarkers: vi.fn(),
    deleteMarker: vi.fn(),
    upsertDrawing: vi.fn(),
    getDrawing: vi.fn(),
    listDrawings: vi.fn(),
    deleteDrawing: vi.fn(),
    upsertHelicopter: vi.fn(),
    listHelicopters: vi.fn(),
    deleteHelicopter: vi.fn(),
    getMission: vi.fn(),
    listMissions: vi.fn(),
    getActiveMission: vi.fn(),
    getRecoverableMission: vi.fn(),
    pauseMission: vi.fn(),
    resumeMission: vi.fn(),
    finishMission: vi.fn(),
    finalizeMission: vi.fn(),
    unlockFinalizedMission: vi.fn(),
    syncBackup: vi.fn(),
    upsertGpxImport: vi.fn(),
    listGpxImports: vi.fn(),
    deleteGpxImport: vi.fn(),
  }
}

function createAutosaveController(stop: () => void = vi.fn()) {
  return {
    stop,
    requestSync: vi.fn().mockResolvedValue(undefined),
  }
}

function createCoreFeatureRuntimeHandles(dispose: () => void): CoreFeatureRuntimeHandles {
  return {
    missionRuntimeController: {},
    missionGovernanceController: {},
    markerRuntimeController: {},
    drawingRuntimeController: {},
    helicopterRuntimeController: {},
    gpxRuntimeController: {},
    dispose,
  } as CoreFeatureRuntimeHandles
}

function createBootstrapSettings(overrides?: Partial<{
  autosaveEnabled: boolean
  autosaveIntervalMs: number
  trackingPollIntervalMs: number
  trackingCacheEnabled: boolean
}>){
  return {
    autosaveEnabled: true,
    autosaveIntervalMs: 45_000,
    trackingPollIntervalMs: 60_000,
    trackingCacheEnabled: false,
    trackingConfig: {
      baseUrl: 'https://traccar.example.com',
      email: 'ops@example.com',
      password: 'secret',
    },
    ...overrides,
  }
}

function healthyEvidence() {
  return {
    state: 'healthy' as const,
    reason: null,
    pendingCount: 0,
    corruptCount: 0,
    conflictCount: 0,
    rejectedCount: 0,
    affectedDeviceCount: 0,
    conflictDeviceIds: [] as string[],
  }
}
