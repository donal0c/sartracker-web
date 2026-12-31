import { afterEach, describe, expect, it, vi } from 'vitest'

import devicesFixture from '../fixtures/traccar-devices.json'
import positionsFixture from '../fixtures/traccar-positions.json'
import {
  normalizeTraccarDevice,
  normalizeTraccarPosition,
} from '../../src/features/tracking/traccar-normalization'
import type { TrackingConnectionStatus, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import {
  createIncomingPositionCacheKeys,
  startTrackingRuntime,
} from '../../src/features/tracking/start-tracking-runtime'
import { persistHistoryChunkGroups } from '../../src/features/tracking/persist-history-chunk-groups'
import type {
  TrackingHistoryChunkPersistenceInput,
  TrackingHistoryChunkPersistenceResult,
  TrackingHistoryRequestInput,
  TrackingHistoryStoreAnswer,
  TrackingMissionEvidenceTransfer,
  TrackingSnapshotContext,
} from '../../src/features/tracking/polling-manager'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { useCoverageStore } from '../../src/features/tracking/coverage-store'
import { buildDeviceWorkspaceRows } from '../../src/features/tracking/device-workspace-model'

const SNAPSHOT: TrackingSnapshot = {
  devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
  positions: positionsFixture.map((position) => normalizeTraccarPosition(position, 'live')),
  breadcrumbs: positionsFixture.map((position) => normalizeTraccarPosition(position, 'live')),
}

const CACHED_SNAPSHOT: TrackingSnapshot = {
  devices: SNAPSHOT.devices,
  positions: positionsFixture.map((position) => normalizeTraccarPosition(position, 'cache')),
  breadcrumbs: positionsFixture.map((position) => normalizeTraccarPosition(position, 'cache')),
}

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolvePromise: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

function setActiveMission(missionId = 'mission-1'): void {
  useMissionStore.setState({
    phase: 'active',
    currentMission: {
      id: missionId,
      name: 'Mission',
      status: 'active',
      start_time: '2026-04-06T09:00:00Z',
      pause_time: null,
      finish_time: null,
      paused_seconds: 0,
      notes: null,
      schema_version: 1,
    },
  })
}

describe('startTrackingRuntime', () => {
  it.each([false, true])('keeps a cache-only contact during a suspect restart, omitted=%s [DON-400]', async omitted => {
    setActiveMission()
    const zeroTime = '2026-04-06T10:35:00.000Z'
    if (omitted) useMissionStore.setState({ currentMission: { ...useMissionStore.getState().currentMission!,
      suspect_fixes: [{ deviceId: SNAPSHOT.devices[0]!.device_id, time: Date.parse(zeroTime) }] } })
    const applySnapshot = vi.fn()
    let hooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const write = vi.fn()
    const upsertDevicesBulk = vi.fn().mockResolvedValue([])
    const addPosition = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://synthetic.invalid' }, createClient: () => ({}),
      createPoller: (_client, input) => { hooks = input; return { start: vi.fn(), stop: vi.fn() } },
      cache: { read: vi.fn().mockResolvedValue(JSON.stringify({ ...CACHED_SNAPSHOT,
        mission_id: 'mission-1', cached_at: '2026-04-06T10:31:00.000Z' })), write },
      missionStore: createMissionStoreStub({ getActiveMission: async () => ({ id: 'mission-1' }), upsertDevicesBulk, addPosition }),
      applySnapshot, applyStatus: vi.fn(), now: () => new Date('2026-04-06T10:40:00Z'),
    })
    try {
      const devices = omitted ? [{ ...SNAPSHOT.devices[0]!, last_seen: zeroTime, status: 'online' as const }]
        : [{ ...SNAPSHOT.devices[0]!, suspect_contact: true as const, last_seen: null, status: 'unknown' as const }]
      await hooks.onSnapshot({ devices, positions: [], breadcrumbs: [] }, { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' })
      expect(JSON.parse(write.mock.calls.at(-1)![0])).toMatchObject({
        devices: [{ last_seen: CACHED_SNAPSHOT.positions[0]!.timestamp }],
        positions: [{ timestamp: CACHED_SNAPSHOT.positions[0]!.timestamp }],
      })
      expect(upsertDevicesBulk).toHaveBeenCalledWith(expect.objectContaining({ devices: [expect.objectContaining({ suspect_contact: true })] }))
      expect(applySnapshot.mock.calls.at(-1)![0]).toMatchObject({
        devices: [{ last_seen: CACHED_SNAPSHOT.positions[0]!.timestamp }],
        positions: [{ timestamp: CACHED_SNAPSHOT.positions[0]!.timestamp, data_origin: 'cache', device_cache_stale: true }],
      })
      expect(addPosition).not.toHaveBeenCalled()
    } finally { await stop() }
  })
  it('keeps a cache-only contact while the laptop clock is behind their start [audit B4a]', async () => {
    setActiveMission()
    const deviceId = SNAPSHOT.devices[0]!.device_id
    const start = '2026-04-06T11:30:00.000Z'
    const scope = createParticipationScope({ membershipEvents: [], participants: [{
      id: 'person', mission_id: 'mission-1', kind: 'device', traccar_device_id: deviceId, mission_team_id: null,
      provenance: 'explicit', effective_from: start, added_at: start, added_by: 'Coordinator',
      removed_at: null, removed_by: null, traccar_group_id: null, team_name: null,
    }] })
    const applySnapshot = vi.fn()
    let hooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://synthetic.invalid' }, createClient: () => ({}),
      createPoller: (_client, input) => { hooks = input; return { start: vi.fn(), stop: vi.fn() } },
      cache: { read: vi.fn().mockResolvedValue(JSON.stringify({ ...CACHED_SNAPSHOT,
        mission_id: 'mission-1', cached_at: '2026-04-06T10:31:00.000Z' })), write: vi.fn() },
      missionStore: createMissionStoreStub({ getActiveMission: async () => ({ id: 'mission-1' }) }),
      missionModelEnabled: true, readParticipationScope: () => scope,
      readParticipationScopeMissionId: () => 'mission-1', readParticipationScopeStatus: () => 'ready',
      applySnapshot, applyStatus: vi.fn(), now: () => new Date('2026-04-06T10:40:00Z'),
    })
    try {
      await hooks.onSnapshot({ devices: [{ ...SNAPSHOT.devices[0]!, suspect_contact: true as const, last_seen: null,
        status: 'unknown' as const }], positions: [], breadcrumbs: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' })
      expect(applySnapshot.mock.calls.at(-1)![0]).toMatchObject({
        positions: [{ timestamp: CACHED_SNAPSHOT.positions[0]!.timestamp, data_origin: 'cache', device_cache_stale: true }],
      })
    } finally { await stop() }
  })
  it('retains request diagnostics on replacement client configuration [A-R21]', async () => {
    const recordDiagnostic = vi.fn()
    const createClient = vi.fn().mockReturnValue({})
    const dependencies = {
      config: { baseUrl: 'http://synthetic.invalid' }, createClient,
      createPoller: () => ({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(), applySnapshot: vi.fn(), applyStatus: vi.fn(),
      recordTrackingPollDiagnostic: recordDiagnostic,
    } satisfies Parameters<typeof startTrackingRuntime>[0]
    const stop = await startTrackingRuntime(dependencies)
    expect(createClient).toHaveBeenLastCalledWith(expect.objectContaining({ recordRequestDiagnostic: recordDiagnostic }))
    const replacementDiagnostic = vi.fn()
    await stop.reconfigure!({ ...dependencies, recordTrackingPollDiagnostic: replacementDiagnostic })
    try {
      expect(createClient).toHaveBeenLastCalledWith(expect.objectContaining({ recordRequestDiagnostic: replacementDiagnostic }))
    } finally { await stop() }
  })

  it('keeps custody open for a held response after a failed stop, then seals it on retry [A-R17]', async () => {
    useMissionStore.setState({ phase: 'active', currentMission: {
      id: 'mission-1', name: 'Mission', status: 'active', start_time: '2026-04-06T09:00:00Z',
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    } })
    let hooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const unregister = vi.fn()
    const persist = vi.fn().mockResolvedValue(undefined)
    const markLoss = vi.fn().mockResolvedValue(undefined)
    const stopPoller = vi.fn().mockRejectedValueOnce(new Error('producer still owns response')).mockResolvedValue(undefined)
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://synthetic.invalid' }, createClient: () => ({}),
      createPoller: (_client, input) => { hooks = input; return { start: vi.fn(), stop: stopPoller } },
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() }, writeCache: false,
      missionStore: createMissionStoreStub({ getActiveMission: async () => ({ id: 'mission-1' }), addPositionsBulk: persist }),
      applySnapshot: vi.fn(), applyStatus: vi.fn(), recordMissionEvidenceLoss: markLoss,
      registerMissionEvidenceSettler: () => unregister,
    })
    await expect(stop()).rejects.toThrow()
    expect(unregister).not.toHaveBeenCalled()
    const observation = { missionId: 'mission-1', complete: vi.fn(), claim: vi.fn() }
    // A current-only evidence transfer must not scan retained trail timestamps [DON-427].
    const readSource = vi.fn(() => 'fix' as const)
    const trail = [{ ...SNAPSHOT.breadcrumbs[0]!, get timestamp_source() { return readSource() } }]
    hooks.onCurrentSnapshot({ ...SNAPSHOT, breadcrumbs: trail },
      { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' }, observation)
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce())
    await stop()
    expect(observation.claim).toHaveBeenCalledOnce()
    expect(observation.complete).toHaveBeenCalledOnce()
    expect(readSource).not.toHaveBeenCalled()
    expect(unregister).toHaveBeenCalledOnce()
    expect(markLoss).not.toHaveBeenCalled()
  })

  it('drains shared custody after a retiring stop fails and permits a failed stop retry [A-R10]', async () => {
    const retiredError = new Error('retired transport failed')
    const retiredStop = vi.fn().mockRejectedValueOnce(retiredError).mockResolvedValue(undefined)
    const selectedStop = vi.fn().mockResolvedValue(undefined)
    const unregister = vi.fn()
    const hooksByPoller: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1][] = []
    const write = createDeferred<string>()
    const cacheWrite = vi.fn(() => write.promise)
    const dependencies = {
      config: { baseUrl: 'http://synthetic.invalid' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn((_client, hooks) => {
        hooksByPoller.push(hooks)
        return { start: vi.fn(), stop: hooksByPoller.length === 1 ? retiredStop : selectedStop }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub(), applySnapshot: vi.fn(), applyStatus: vi.fn(),
      registerMissionEvidenceSettler: vi.fn(() => unregister),
      logger: { warn: vi.fn() },
    } satisfies Parameters<typeof startTrackingRuntime>[0]
    const stop = await startTrackingRuntime(dependencies)
    const publication = hooksByPoller[0]!.onSnapshot(SNAPSHOT)
    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalled())
    await stop.reconfigure!(dependencies)
    await vi.waitFor(() => expect(dependencies.applyStatus.mock.calls.some(([s]) =>
      s.warning?.includes('EVIDENCE UNSETTLED'))).toBe(true))
    let completed = false
    const stopping = stop().catch(() => { completed = true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(completed).toBe(false)
    write.resolve('saved')
    await publication
    await stopping
    await stop()
    expect(unregister).toHaveBeenCalledOnce()
    expect(retiredStop.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(selectedStop).toHaveBeenCalledOnce()
  })

  it('replaces current polling without waiting for retiring work or releasing evidence custody [AUD-13]', async () => {
    const drain = createDeferred<void>()
    const hooksByPoller: Parameters<NonNullable<Parameters<typeof startTrackingRuntime>[0]['createPoller']>>[1][] = []
    const starts = [vi.fn(), vi.fn()]
    const stops = [vi.fn(() => drain.promise), vi.fn().mockResolvedValue(undefined)]
    const register = vi.fn(() => vi.fn())
    const dependencies = {
      config: { baseUrl: 'http://synthetic.invalid' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn((_client, hooks) => {
        const index = hooksByPoller.length
        hooksByPoller.push(hooks)
        return { start: starts[index]!, stop: stops[index]! }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(), applyStatus: vi.fn(),
      registerMissionEvidenceSettler: register,
    } satisfies Parameters<typeof startTrackingRuntime>[0]
    const stop = await startTrackingRuntime(dependencies)
    expect(stop.reconfigure).toBeTypeOf('function')
    await stop.reconfigure!(dependencies)
    expect(starts[1]).toHaveBeenCalledTimes(1)
    expect(stops[0]).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(1)
    dependencies.applyStatus.mockClear()
    hooksByPoller[0]!.onStatusChange({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
    expect(dependencies.applyStatus).not.toHaveBeenCalled()
    let disposed = false
    const disposal = stop().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)
    drain.resolve()
    await disposal
  })

  it('records admission failure without evidence loss and rejects a stopped generation', async () => {
    useCoverageStore.setState({ historyAdmissionFailures: {} })
    let hooks!: { persistHistoryRequest: (input: TrackingHistoryRequestInput) => Promise<void> }
    const persist = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValue({ changedPositionCount: 0, refusedSourceIdentityConflicts: [] })
    const applyStatus = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, value) => { hooks = value; return { start: vi.fn(), stop: vi.fn() } }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({ getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }), persistTrackingPositionsBulk: persist }),
      applySnapshot: vi.fn(), applyStatus, writeCache: false,
    })
    const input = { expectedMissionId: 'mission-1', deviceId: 'alpha', historyFrom: '2026-08-08T08:00:00.000Z', requestedUntil: '2026-08-08T10:00:00.000Z' }
    await expect(hooks.persistHistoryRequest(input)).rejects.toThrow('disk unavailable')
    expect(useCoverageStore.getState().historyAdmissionFailures['mission-1']?.alpha).toBeDefined()
    expect(JSON.stringify(applyStatus.mock.calls)).not.toContain('evidence loss')
    await hooks.persistHistoryRequest(input)
    expect(useCoverageStore.getState().historyAdmissionFailures['mission-1']?.alpha).toBeUndefined()
    stop()
    await expect(hooks.persistHistoryRequest(input)).rejects.toThrow(/stopped|generation/i)
    expect(persist).toHaveBeenCalledTimes(2)
    useCoverageStore.setState({ historyAdmissionFailures: {} })
  })

  it('waits for participant scope hydration before recording history admission', async () => {
    setActiveMission()
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged = () => undefined
    const persist = vi.fn().mockResolvedValue({
      changedPositionCount: 0,
      insertedPositionCount: 0,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const scope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: 'alpha', mission_team_id: null, traccar_group_id: null,
        team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T08:00:00.000Z',
        added_at: '2026-04-06T08:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })
    let hooks!: { persistHistoryRequest: (input: TrackingHistoryRequestInput) => Promise<void> }
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, value) => {
        hooks = value
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk: persist,
      }),
      applySnapshot: vi.fn(), applyStatus: vi.fn(), writeCache: false,
      missionModelEnabled: true,
      readParticipationScope: () => scope,
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
    })
    let settled = false
    const pending = hooks.persistHistoryRequest({
      expectedMissionId: 'mission-1', deviceId: 'alpha',
      historyFrom: '2026-08-08T08:00:00.000Z', requestedUntil: '2026-08-08T10:00:00.000Z',
    }).finally(() => { settled = true })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    expect(persist).not.toHaveBeenCalled()
    scopeStatus = 'ready'
    notifyScopeChanged()
    await pending

    expect(persist).toHaveBeenCalledWith({
      mission_id: 'mission-1', positions: [], checkpoints: [], requests: [{
        device_id: 'alpha', history_from: '2026-08-08T08:00:00.000Z',
        requested_until: '2026-08-08T10:00:00.000Z',
      }],
    })
    await stop()
  })

  it('times out participant scope admission without wedging the shared persistence lane [DON-254]', async () => {
    vi.useFakeTimers()
    try {
      setActiveMission()
      let scopeStatus: 'loading' | 'ready' = 'loading'
      let hooks!: { persistHistoryChunk: (input: TrackingHistoryChunkPersistenceInput) => Promise<{ readonly changed: boolean }> }
      const persistTrackingHistoryBatch = vi.fn().mockResolvedValue([])
      const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
      const scope = createParticipationScope({ participants: [], membershipEvents: [] })
      const stop = await startTrackingRuntime({
        config: { baseUrl: 'http://test:8082' },
        createClient: vi.fn().mockReturnValue({}),
        createPoller: vi.fn().mockImplementation((_client, value) => {
          hooks = value
          return { start: vi.fn(), stop: vi.fn() }
        }),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub({
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          persistTrackingHistoryBatch,
        }),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        missionModelEnabled: true,
        readParticipationScope: () => scope,
        readParticipationScopeMissionId: () => 'mission-1',
        readParticipationScopeStatus: () => scopeStatus,
        subscribeParticipationScope: () => () => undefined,
        participantScopeReadyTimeoutMs: 25,
        recordMissionEvidenceLoss,
      })
      const input: TrackingHistoryChunkPersistenceInput = {
        phase: 'initial',
        expectedMissionId: 'mission-1',
        deviceId: 'device-1',
        historyFrom: '2026-08-23T08:00:00.000Z',
        reconciledUntil: '2026-08-23T10:00:00.000Z',
        positions: [],
      }

      const timedOut = hooks.persistHistoryChunk(input)
      const timeoutExpectation = expect(timedOut).rejects.toThrow('Participant selection is unavailable')
      await Promise.resolve()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(26)
      await timeoutExpectation

      scopeStatus = 'ready'
      await expect(hooks.persistHistoryChunk(input)).resolves.toEqual({ changed: false, keptPositions: [] })
      expect(persistTrackingHistoryBatch).toHaveBeenCalledOnce()
      expect(recordMissionEvidenceLoss).toHaveBeenCalledOnce()
      await stop()
    } finally {
      vi.useRealTimers()
    }
  })

  afterEach(() => {
    useMissionStore.setState(useMissionStore.getInitialState())
  })

  it('keeps persistence cache cardinality independent of sourced tracking history volume', () => {
    const retainedKeys = new Set<string>()
    for (let index = 0; index < 250_000; index += 1) {
      for (const key of createIncomingPositionCacheKeys({
        ...SNAPSHOT.positions[0]!,
        id: `source-${index}`,
      })) {
        retainedKeys.add(key)
      }
    }

    expect(retainedKeys.size).toBe(0)
    expect(createIncomingPositionCacheKeys({
      ...SNAPSHOT.positions[0]!,
      id: '',
    })).toHaveLength(1)
  })

  it('does not start tracking when the runtime config is missing', async () => {
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    const registerMissionEvidenceSettler = vi.fn()

    const stop = await startTrackingRuntime({
      config: null,
      createClient: vi.fn(),
      createPoller: vi.fn(),
      cache: { read: vi.fn(), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus,
      registerMissionEvidenceSettler,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(applySnapshot).not.toHaveBeenCalled()
    expect(applyStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'idle',
      }),
    )
    expect(registerMissionEvidenceSettler).not.toHaveBeenCalled()

    stop()
  })

  it('tags an unreadable saved credential so the top bar can say to re-enter it [DON-353]', async () => {
    const warning = 'Stored Traccar credentials could not be decrypted. Re-enter the password or token in Settings.'
    const idleStatus = vi.fn()
    await startTrackingRuntime({
      config: null, createClient: vi.fn(), createPoller: vi.fn(),
      cache: { read: vi.fn(), write: vi.fn() }, missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(), applyStatus: idleStatus,
      idleWarning: warning, idleWarningCode: 'tracking_credentials_unreadable',
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })
    expect(idleStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: 'idle', warning, warningCodes: ['tracking_credentials_unreadable'],
    }))

    // The same when a Settings reload loses the credential while tracking runs.
    const liveStatus = vi.fn()
    const live = {
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() }, missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(), applyStatus: liveStatus, now: () => new Date('2026-04-06T10:35:00.000Z'),
    }
    const stop = await startTrackingRuntime(live)
    await stop.reconfigure!({ ...live, config: null, idleWarning: warning, idleWarningCode: 'tracking_credentials_unreadable' })
    expect(liveStatus).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'idle', warning, warningCodes: ['tracking_credentials_unreadable'],
    }))
    await stop()
  })

  // Regression for `sartracker-web-el9`: when a non-null tracking config arrives at
  // bootstrap (provider=traccar_http, auto_connect=true, secret present in OS keychain),
  // the runtime must construct AND start the poller. Without this assertion, a regression
  // that builds the poller but forgets to start it would silently produce the same
  // operator-visible "no devices, last success: never" failure mode as the original bug.
  it('starts the poller when the runtime config is present', async () => {
    const start = vi.fn()
    const stop = vi.fn()
    const createPoller = vi.fn().mockReturnValue({ start, stop })
    const applyStatus = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller,
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(createPoller).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledTimes(1)
    expect(applyStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({
        warning: expect.stringMatching(/not configured/i),
      }),
    )
  })

  it('preloads GET-only participant discovery and does not let idle snapshots erase it [DON-271]', async () => {
    const applyParticipantRoster = vi.fn()
    const applyParticipantGroups = vi.fn()
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context?: { readonly participantRosterAuthoritative?: boolean },
          ) => Promise<void>
        }
      | undefined
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue([
        { group_id: '101', name: 'Hill Team', parent_group_id: null },
      ]),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      applyParticipantGroups,
    })

    expect(client.authenticate).toHaveBeenCalledOnce()
    expect(client.getCurrentPositions).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      expect(applyParticipantRoster).toHaveBeenCalledWith(SNAPSHOT.devices)
      expect(applyParticipantGroups).toHaveBeenCalledWith([
        { group_id: '101', name: 'Hill Team', parent_group_id: null },
      ])
    })

    await pollerHooks?.onSnapshot(
      { devices: [], positions: [], breadcrumbs: [], rawBreadcrumbsForPersistence: [] },
      { participantRosterAuthoritative: false },
    )
    expect(applyParticipantRoster).toHaveBeenCalledTimes(1)
  })

  it('passes the startup read on as one catalogue, groups and devices together, with the unreadable group count [DON-402]', async () => {
    const applyParticipantCatalogue = vi.fn().mockResolvedValue(null)
    const groups = [
      { group_id: '101', name: 'Hill Team', parent_group_id: null },
      { group_id: '102', name: 'Valley Team', parent_group_id: null },
    ]
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue(groups),
      getGroupsWithReport: vi.fn().mockResolvedValue({ accepted: groups, rejectedCount: 1 }),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantCatalogue,
    })

    await vi.waitFor(() => {
      expect(applyParticipantCatalogue).toHaveBeenCalledWith({
        groups, groupsRejectedCount: 1, devices: SNAPSHOT.devices, rosterComplete: true, readStartedAt: expect.any(Number),
      })
    })
  })

  it('still applies preloaded groups when the current-position read fails [DON-402]', async () => {
    const applyParticipantGroups = vi.fn()
    const groups = [{ group_id: '101', name: 'Hill Team', parent_group_id: null }]
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue(groups),
      getCurrentPositions: vi.fn().mockRejectedValue(new Error('HTTP 502 from /api/positions')),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantGroups,
    })
    await vi.waitFor(() => expect(applyParticipantGroups).toHaveBeenCalledWith(groups))
  })

  it('does not let an older preload answer overwrite a newer group refresh [DON-402]', async () => {
    type CatalogueSource = () => Promise<{ readonly groups: readonly unknown[] } | null>
    let registered: CatalogueSource | null = null
    const applyParticipantGroups = vi.fn()
    const applyParticipantRoster = vi.fn()
    const partial = { accepted: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }], rejectedCount: 1 }
    const full = {
      accepted: [
        { group_id: '101', name: 'Hill Team', parent_group_id: null },
        { group_id: '102', name: 'Valley Team', parent_group_id: null },
      ],
      rejectedCount: 0,
    }
    const heldPreload = createDeferred<typeof partial>()
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn(),
      getGroupsWithReport: vi.fn()
        .mockImplementationOnce(() => heldPreload.promise)
        .mockResolvedValue(full),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      applyParticipantGroups,
      registerParticipantCatalogueSource: (source: CatalogueSource) => {
        registered = source
        return () => undefined
      },
    } as Parameters<typeof startTrackingRuntime>[0])
    await vi.waitFor(() => expect(client.getGroupsWithReport).toHaveBeenCalledTimes(1))

    const fresh = await (registered as unknown as CatalogueSource)()
    expect(fresh?.groups).toEqual(full.accepted)

    heldPreload.resolve(partial)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(applyParticipantGroups).not.toHaveBeenCalled()
    expect(applyParticipantRoster).not.toHaveBeenCalled()
  })

  it('forgets groups on disconnect, resets the Start draft only for a different server or account [DON-402]', async () => {
    const clearParticipantCatalogue = vi.fn()
    const resetParticipantConnection = vi.fn()
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue([]),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    const dependencies = {
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantGroups: vi.fn(),
      clearParticipantCatalogue,
      resetParticipantConnection,
    }
    const stop = await startTrackingRuntime(dependencies)

    await stop.reconfigure!({ ...dependencies })
    expect(clearParticipantCatalogue).not.toHaveBeenCalled()
    expect(resetParticipantConnection).not.toHaveBeenCalled()

    // Disconnect, then reconnect to the same server and account: groups are
    // forgotten while away, but the Start draft is not reset.
    await stop.reconfigure!({ ...dependencies, config: null })
    expect(clearParticipantCatalogue).toHaveBeenCalledTimes(1)
    await stop.reconfigure!({ ...dependencies })
    expect(resetParticipantConnection).not.toHaveBeenCalled()

    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'http://other:8082' } })
    expect(resetParticipantConnection).toHaveBeenCalledTimes(1)

    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'http://other:8082', email: 'other-account' } })
    expect(resetParticipantConnection).toHaveBeenCalledTimes(2)

    // A password change on the same server and username is the same connection.
    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'http://other:8082', email: 'other-account', password: 'rotated' } })
    expect(resetParticipantConnection).toHaveBeenCalledTimes(2)

    // Away and back to a different server still counts as a change.
    await stop.reconfigure!({ ...dependencies, config: null })
    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'http://third:8082' } })
    expect(resetParticipantConnection).toHaveBeenCalledTimes(3)
  })

  describe('any change to the connection identity ends the kept catalogue [DON-402]', () => {
    const BASIC = { baseUrl: 'http://test:8082', email: 'tracker', password: 'first' }
    const TOKEN = { baseUrl: 'http://test:8082', token: 'first-token' }
    it.each([
      ['server URL', BASIC, { ...BASIC, baseUrl: 'http://other:8082' }],
      ['username', BASIC, { ...BASIC, email: 'another' }],
      ['password', BASIC, { ...BASIC, password: 'rotated' }],
      ['token', TOKEN, { ...TOKEN, token: 'rotated-token' }],
      ['login mode, token to username', TOKEN, BASIC],
      ['login mode, username to token', BASIC, { ...TOKEN, baseUrl: BASIC.baseUrl }],
      ['nothing (a plain reconnect)', BASIC, { ...BASIC }],
    ])('%s', async (_input, before, after) => {
      const resetParticipantConnection = vi.fn()
      const supersedeParticipantCatalogue = vi.fn()
      const client = {
        authenticate: vi.fn().mockResolvedValue(undefined),
        getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
        getGroups: vi.fn().mockResolvedValue([]),
        getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
      }
      const dependencies = {
        config: before,
        createClient: vi.fn().mockReturnValue(client),
        createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub(),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        missionModelEnabled: true,
        applyParticipantRoster: vi.fn(),
        applyParticipantGroups: vi.fn(),
        clearParticipantCatalogue: vi.fn(),
        resetParticipantConnection,
        supersedeParticipantCatalogue,
      }
      const stop = await startTrackingRuntime(dependencies as Parameters<typeof startTrackingRuntime>[0])

      await stop.reconfigure!({ ...dependencies, config: after } as Parameters<typeof startTrackingRuntime>[0])

      expect(resetParticipantConnection.mock.calls.length + supersedeParticipantCatalogue.mock.calls.length).toBe(1)
    })
  })

  describe('a malformed group row after an identity change never unticks a group [DON-402]', () => {
    const BASIC = { baseUrl: 'http://test:8082', email: 'tracker', password: 'first' }
    const TOKEN = { baseUrl: 'http://test:8082', token: 'first-token' }
    const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
    const VALLEY = { group_id: '102', name: 'Valley Team', parent_group_id: null }
    const radio = (id: string, groupId: string) => ({
      device_id: id, name: id, status: 'online' as const, last_seen: '2026-10-01T11:00:00.000Z',
      unique_id: `unique-${id}`, category: null, group_id: groupId,
    })
    // Same login: the Start draft is kept. A different server, username or
    // login mode is a different account: its draft is reset by name, never
    // described as a group gone from the server.
    it.each([
      ['password', BASIC, { ...BASIC, password: 'rotated' }, true],
      ['token', TOKEN, { ...TOKEN, token: 'rotated-token' }, true],
      ['nothing (a plain reconnect)', BASIC, { ...BASIC }, true],
      ['server URL', BASIC, { ...BASIC, baseUrl: 'http://other:8082' }, false],
      ['username', BASIC, { ...BASIC, email: 'another' }, false],
      ['login mode, token to username', TOKEN, BASIC, false],
      ['login mode, username to token', BASIC, { ...TOKEN, baseUrl: BASIC.baseUrl }, false],
    ])('%s', async (_input, before, after, sameLogin) => {
      const { startParticipantRuntime } = await import('../../src/features/participants/start-participant-runtime')
      type Source = () => Promise<unknown>
      let registered: Source | null = null
      const participantStore = {
        selectMissionParticipants: vi.fn().mockResolvedValue([{ id: 'participant-hill' }]),
        addMissionParticipant: vi.fn(),
        removeMissionParticipant: vi.fn(),
        listMissionParticipants: vi.fn().mockResolvedValue([]),
        recordGroupMembershipEvents: vi.fn().mockResolvedValue([]),
        listGroupMembershipEvents: vi.fn().mockResolvedValue([]),
        listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([]),
      }
      const states: { draftGroupIds: readonly string[], draftNotice: string | null }[] = []
      const participants = await startParticipantRuntime({
        participantStore: participantStore as never,
        applyRuntime: (state) => states.push(state as never),
        readCatalogueSource: () => registered as never,
      })
      let groupsReply = { accepted: [HILL, VALLEY], rejectedCount: 0 }
      const devicesReply = { accepted: [radio('radio-10', VALLEY.group_id), radio('radio-11', HILL.group_id)], complete: true }
      const client = {
        authenticate: vi.fn().mockResolvedValue(undefined),
        getDevices: vi.fn(),
        getDevicesWithReport: vi.fn(async () => devicesReply),
        getGroups: vi.fn(),
        getGroupsWithReport: vi.fn(async () => groupsReply),
        getCurrentPositions: vi.fn().mockResolvedValue([]),
      }
      const dependencies = {
        config: before,
        createClient: vi.fn().mockReturnValue(client),
        createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub(),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        missionModelEnabled: true,
        applyParticipantCatalogue: (catalogue: never) => participants.applyCatalogue(catalogue, { startStep: true }),
        clearParticipantCatalogue: () => participants.clearCatalogue(),
        resetParticipantConnection: () => participants.resetConnection(),
        supersedeParticipantCatalogue: () => participants.supersedeCatalogue(),
        registerParticipantCatalogueSource: (source: Source) => {
          registered = source
          return () => undefined
        },
      }
      const stop = await startTrackingRuntime(dependencies as unknown as Parameters<typeof startTrackingRuntime>[0])
      await vi.waitFor(() => expect(states.at(-1)?.draftGroupIds).toBeDefined())
      await vi.waitFor(() => expect(client.getGroupsWithReport).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      participants.toggleDraftGroup(HILL.group_id)
      expect(states.at(-1)?.draftGroupIds).toEqual([HILL.group_id])

      // After the change, Hill Team's row is malformed; the device list is complete.
      groupsReply = { accepted: [VALLEY], rejectedCount: 1 }
      await stop.reconfigure!({ ...dependencies, config: after } as unknown as Parameters<typeof startTrackingRuntime>[0])
      await vi.waitFor(() => expect(client.getGroupsWithReport).toHaveBeenCalledTimes(2))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(states.at(-1)?.draftNotice ?? '').not.toContain('any more')
      expect(states.at(-1)?.draftGroupIds).toEqual(sameLogin ? [HILL.group_id] : [])

      // Recovery: a complete reply lists Hill Team again.
      groupsReply = { accepted: [HILL, VALLEY], rejectedCount: 0 }
      await participants.refreshCatalogue({ startStep: true })
      if (!sameLogin) participants.toggleDraftGroup(HILL.group_id)
      expect(states.at(-1)?.draftGroupIds).toEqual([HILL.group_id])
      await participants.selectInitialParticipants('mission-next', 'Mission coordinator', participants.takeDraftSnapshot())
      const input = participantStore.selectMissionParticipants.mock.calls.at(-1)?.[0] as { groups: { member_device_ids: string[] }[] }
      expect(input.groups.flatMap((group) => group.member_device_ids)).toEqual(['radio-11'])
    })
  })

  it('does not let an older connection\'s startup read clear a newer roster error after its apply settles [DON-402]', async () => {
    const heldApply = createDeferred<void>()
    const applyParticipantCatalogue = vi.fn()
      .mockImplementationOnce(() => heldApply.promise)
      .mockResolvedValue(undefined)
    const applyParticipantRosterError = vi.fn()
    const clientA = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue([]),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    const clientB = {
      ...clientA,
      getDevices: vi.fn().mockRejectedValue(new Error('HTTP 500 from /api/devices')),
    }
    const dependencies = {
      config: { baseUrl: 'http://a:8082' },
      createClient: vi.fn().mockReturnValueOnce(clientA).mockReturnValue(clientB),
      createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantCatalogue,
      applyParticipantRosterError,
    }
    const stop = await startTrackingRuntime(dependencies)
    await vi.waitFor(() => expect(applyParticipantCatalogue).toHaveBeenCalledTimes(1))

    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'http://b:8082' } })
    await vi.waitFor(() => expect(applyParticipantRosterError).toHaveBeenLastCalledWith(expect.stringMatching(/HTTP 500/u)))

    heldApply.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(applyParticipantRosterError).toHaveBeenLastCalledWith(expect.stringMatching(/HTTP 500/u))
  })

  it('says a failed startup group read may leave the group list out of date, never that groups cannot be ticked [DON-402]', async () => {
    const applyParticipantRosterError = vi.fn()
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn(),
      getGroupsWithReport: vi.fn().mockRejectedValue(new Error('HTTP 503 from /api/groups')),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantCatalogue: vi.fn().mockResolvedValue(null),
      applyParticipantRosterError,
    } as Parameters<typeof startTrackingRuntime>[0])

    await vi.waitFor(() => expect(applyParticipantRosterError).toHaveBeenCalledWith(expect.stringMatching(/503/u)))
    const message = applyParticipantRosterError.mock.calls.at(-1)?.[0] as string
    expect(message).toContain('may be out of date')
    expect(message).not.toMatch(/cannot be ticked/u)
  })

  it('keeps older preload groups without overwriting fresh devices during a group outage [DON-412]', async () => {
    type CatalogueSource = () => Promise<unknown>
    let registered: CatalogueSource | null = null
    const applyParticipantCatalogue = vi.fn().mockResolvedValue(null)
    const applyParticipantGroups = vi.fn()
    const partial = { accepted: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }], rejectedCount: 1 }
    const heldPreload = createDeferred<typeof partial>()
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn(),
      getGroupsWithReport: vi.fn()
        .mockImplementationOnce(() => heldPreload.promise)
        .mockRejectedValue(new Error('HTTP 503 from /api/groups')),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantCatalogue,
      applyParticipantGroups,
      registerParticipantCatalogueSource: (source: CatalogueSource) => {
        registered = source
        return () => undefined
      },
    } as Parameters<typeof startTrackingRuntime>[0])
    await vi.waitFor(() => expect(client.getGroupsWithReport).toHaveBeenCalledTimes(1))

    await expect((registered as unknown as CatalogueSource)()).resolves.toMatchObject({
      devices: SNAPSHOT.devices, groupReadError: expect.stringMatching(/503/u),
    })
    heldPreload.resolve(partial)
    await vi.waitFor(() => expect(applyParticipantGroups).toHaveBeenCalledWith(partial.accepted, expect.objectContaining({ rejectedCount: 1 })))
    expect(applyParticipantCatalogue).not.toHaveBeenCalled()
  })

  it('applies nothing from a startup read whose device read fails, as on master, and reports it; the refresh returns no devices [DON-402]', async () => {
    type CatalogueSource = () => Promise<{
      readonly groups: readonly unknown[]
      readonly devices: readonly unknown[] | null
      readonly deviceReadError?: string
      readonly groupsRejectedCount?: number
    } | null>
    let registered: CatalogueSource | null = null
    const applyParticipantGroups = vi.fn()
    const applyParticipantRoster = vi.fn()
    const applyParticipantRosterError = vi.fn()
    const groups = { accepted: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }], rejectedCount: 1 }
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockRejectedValue(new Error('HTTP 500 from /api/devices')),
      getGroups: vi.fn(),
      getGroupsWithReport: vi.fn().mockResolvedValue(groups),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      applyParticipantGroups,
      applyParticipantRosterError,
      registerParticipantCatalogueSource: (source: CatalogueSource) => {
        registered = source
        return () => undefined
      },
    } as Parameters<typeof startTrackingRuntime>[0])

    await vi.waitFor(() => {
      expect(applyParticipantRosterError).toHaveBeenCalledWith(expect.stringMatching(/HTTP 500 from \/api\/devices/u))
    })
    expect(applyParticipantGroups).not.toHaveBeenCalled()
    expect(applyParticipantRoster).not.toHaveBeenCalled()

    await expect((registered as unknown as CatalogueSource)()).resolves.toEqual({
      groups: groups.accepted,
      groupsRejectedCount: 1,
      devices: null,
      rosterComplete: false,
      deviceReadError: 'HTTP 500 from /api/devices',
      readStartedAt: expect.any(Number),
    })
  })

  it('applies an older startup read whole when a newer refresh read groups but not devices [DON-402]', async () => {
    type CatalogueSource = () => Promise<unknown>
    let registered: CatalogueSource | null = null
    const applyParticipantCatalogue = vi.fn().mockResolvedValue(null)
    const applyParticipantRoster = vi.fn()
    const preloadDevices = createDeferred<readonly unknown[]>()
    const groups = { accepted: [{ group_id: '101', name: 'Hill Team', parent_group_id: null }], rejectedCount: 0 }
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn()
        .mockImplementationOnce(() => preloadDevices.promise)
        .mockRejectedValue(new Error('HTTP 500 from /api/devices')),
      getGroups: vi.fn(),
      getGroupsWithReport: vi.fn().mockResolvedValue(groups),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      applyParticipantCatalogue,
      applyParticipantRosterError: vi.fn(),
      registerParticipantCatalogueSource: (source: CatalogueSource) => {
        registered = source
        return () => undefined
      },
    } as Parameters<typeof startTrackingRuntime>[0])
    await vi.waitFor(() => expect(client.getDevices).toHaveBeenCalledTimes(1))

    const refreshed = await (registered as unknown as CatalogueSource)() as { devices: unknown, readStartedAt: number }
    expect(refreshed).toMatchObject({ devices: null })
    preloadDevices.resolve(SNAPSHOT.devices)

    // The newer refresh supplied no catalogue (its devices failed), so the
    // older read is still the newest whole one, and is applied together.
    await vi.waitFor(() => expect(applyParticipantCatalogue).toHaveBeenCalledWith(expect.objectContaining({
      groups: groups.accepted, devices: SNAPSHOT.devices, rosterComplete: true,
    })))
    expect(applyParticipantCatalogue.mock.calls[0]?.[0].readStartedAt).toBeLessThanOrEqual(refreshed.readStartedAt)
    expect(applyParticipantRoster).not.toHaveBeenCalled()
  })

  it('tells the participant runtime when the roster it passes on is last known [DON-402]', async () => {
    const applyParticipantRoster = vi.fn()
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot, context?: Record<string, unknown>) => Promise<void> } | undefined
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
    })
    await pollerHooks?.onSnapshot(
      { ...SNAPSHOT, rawBreadcrumbsForPersistence: [] } as TrackingSnapshot,
      { historyResetKey: null, rosterObservationId: 'roster-1', participantRosterLastKnown: true },
    )
    expect(applyParticipantRoster).toHaveBeenCalledWith(SNAPSHOT.devices, {
      complete: true, rosterObservationId: 'roster-1', lastKnown: true,
    })
    await pollerHooks?.onSnapshot(
      { ...SNAPSHOT, rawBreadcrumbsForPersistence: [] } as TrackingSnapshot,
      { historyResetKey: null, rosterObservationId: 'roster-2', participantRosterReadStartedAt: 1234 },
    )
    expect(applyParticipantRoster).toHaveBeenLastCalledWith(SNAPSHOT.devices, {
      complete: true, rosterObservationId: 'roster-2', readStartedAt: 1234,
    })
  })

  it('offers a fenced Traccar catalogue source that re-reads groups and devices on demand [DON-330]', async () => {
    type CatalogueSource = () => Promise<{
      readonly groups: readonly unknown[]
      readonly devices: readonly unknown[]
      readonly rosterComplete: boolean
    } | null>
    let registered: CatalogueSource | null = null
    const unregister = vi.fn()
    const groups = [{ group_id: '101', name: 'KMRT', parent_group_id: null }]
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockImplementation(async () => groups),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
    }
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantGroups: vi.fn(),
      registerParticipantCatalogueSource: (source: CatalogueSource | null) => {
        registered = source
        return unregister
      },
    } as Parameters<typeof startTrackingRuntime>[0])
    expect(registered).not.toBeNull()
    const source = registered as unknown as CatalogueSource

    groups.push({ group_id: '102', name: 'Miscellaneous', parent_group_id: null })
    const fresh = await source()
    expect(fresh?.groups).toEqual(groups)
    expect(fresh?.devices).toEqual(SNAPSHOT.devices)
    expect(fresh?.rosterComplete).toBe(true)

    const pendingGroups = createDeferred<readonly unknown[]>()
    client.getGroups.mockImplementationOnce(() => pendingGroups.promise)
    const inFlight = source()
    await stop()
    pendingGroups.resolve(groups)
    expect(await inFlight).toBeNull()
    expect(unregister).toHaveBeenCalled()
  })

  it('uses an empty incomplete roster observation to retry failed participant hydration', async () => {
    setActiveMission()
    const applyParticipantRoster = vi.fn()
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context?: {
              readonly historyResetKey?: string | null
              readonly missionEvidenceId?: string | null
              readonly participantRosterAuthoritative?: boolean
            },
          ) => Promise<void>
        }
      | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScopeStatus: () => 'error',
      applyParticipantRoster,
    })

    await pollerHooks?.onSnapshot(
      { devices: [], positions: [], breadcrumbs: [], rawBreadcrumbsForPersistence: [] },
      {
        historyResetKey: 'mission-1',
        missionEvidenceId: null,
        participantRosterAuthoritative: false,
      },
    )

    expect(applyParticipantRoster).toHaveBeenCalledWith([], { complete: false })
    stop()
  })

  it('does not hold the operator shell on a slow participant discovery GET [DON-271]', async () => {
    const roster = createDeferred<readonly TrackingSnapshot['devices'][number][]>()
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockReturnValue(roster.promise),
      getGroups: vi.fn().mockResolvedValue([]),
      getCurrentPositions: vi.fn().mockResolvedValue([]),
    }
    const startPromise = startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn(),
      applyParticipantGroups: vi.fn(),
    })
    let started = false
    void startPromise.then(() => { started = true })

    try {
      await vi.waitFor(() => expect(client.getDevices).toHaveBeenCalledOnce())
      await Promise.resolve()
      expect(started).toBe(true)
    } finally {
      roster.resolve(SNAPSHOT.devices)
      const stop = await startPromise
      stop()
    }
  })

  it('does not turn checkpoint-only scope updates into immediate poll storms [DON-254]', async () => {
    setActiveMission()
    let notifyScope: ((reason?: 'scope' | 'status') => void) | undefined
    const requestPollNow = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => ({
        start: vi.fn(), stop: vi.fn(), requestPollNow: requestPollNow,
        hooks,
      })),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({ participants: [], membershipEvents: [] }),
      readParticipationScopeStatus: () => 'ready',
      subscribeParticipationScope: (listener) => {
        notifyScope = listener
        return () => undefined
      },
    })

    notifyScope?.('scope')
    expect(requestPollNow).not.toHaveBeenCalled()
    notifyScope?.('status')
    expect(requestPollNow).toHaveBeenCalledOnce()
    await stop()
  })

  it('drops a participant discovery response after its runtime stops [DON-271]', async () => {
    const roster = createDeferred<readonly TrackingSnapshot['devices'][number][]>()
    const applyParticipantRoster = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({
        authenticate: vi.fn().mockResolvedValue(undefined),
        getDevices: vi.fn().mockReturnValue(roster.promise),
        getGroups: vi.fn().mockResolvedValue([]),
        getCurrentPositions: vi.fn().mockResolvedValue([]),
      }),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      applyParticipantGroups: vi.fn(),
    })

    stop()
    roster.resolve(SNAPSHOT.devices)
    await roster.promise
    await Promise.resolve()
    await Promise.resolve()
    expect(applyParticipantRoster).not.toHaveBeenCalled()
  })

  it('wakes tracking immediately when a mission becomes active and unsubscribes on stop', async () => {
    useMissionStore.setState({ phase: 'idle', currentMission: null })
    const requestPollNow = vi.fn()
    const stopPoller = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({
        start: vi.fn(),
        stop: stopPoller,
        requestPollNow,
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1',
        name: 'Mission 1',
        status: 'active',
        start_time: '2026-08-09T12:00:00.000Z',
        pause_time: null,
        finish_time: null,
        paused_seconds: 0,
        notes: null,
        schema_version: 1,
      },
    })
    expect(requestPollNow).toHaveBeenCalledTimes(1)

    stop()
    useMissionStore.setState({ phase: 'paused' })
    useMissionStore.setState({ phase: 'active' })
    expect(requestPollNow).toHaveBeenCalledTimes(1)
    expect(stopPoller).toHaveBeenCalledTimes(1)
  })

  it('wires request attempts and poll cycles into the bounded tracking ledger [DON-229]', async () => {
    const recordTrackingPollDiagnostic = vi.fn()
    const createClient = vi.fn().mockReturnValue({})
    const createPoller = vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() })

    await startTrackingRuntime({
      config: { baseUrl: 'https://tracking.example.test' },
      createClient,
      createPoller,
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordTrackingPollDiagnostic,
    })

    const clientConfig = createClient.mock.calls[0]?.[0]
    clientConfig.recordRequestDiagnostic({
      ts: '2026-07-12T09:52:01.000Z',
      kind: 'request_attempt',
      outcome: 'failure',
      phase: 'current_positions',
      durationMs: 10_000,
      attempt: 1,
      maxAttempts: 4,
      failureKind: 'timeout',
      httpStatus: null,
    })
    const hooks = createPoller.mock.calls[0]?.[1]
    hooks.onPollDiagnostic({
      ts: '2026-07-12T09:52:01.000Z',
      kind: 'poll_cycle',
      outcome: 'failure',
      phase: 'current_positions',
      durationMs: 47_000,
      consecutiveFailures: 1,
      retryDelayMs: 1_000,
      failureKind: 'timeout',
    })

    expect(recordTrackingPollDiagnostic).toHaveBeenCalledTimes(2)
  })

  it('hydrates the UI from cache without blocking polling startup', async () => {
    const applySnapshot = vi.fn()
    const createPoller = vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() })

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn(),
      createPoller,
      cache: {
        read: vi.fn().mockResolvedValue(
          JSON.stringify({
            mission_id: null,
            cached_at: '2026-04-06T10:35:00.000Z',
            devices: CACHED_SNAPSHOT.devices,
            positions: CACHED_SNAPSHOT.positions,
            breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
          }),
        ),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await vi.waitFor(() => expect(applySnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        devices: CACHED_SNAPSHOT.devices,
        positions: expect.arrayContaining([
          expect.objectContaining({
            data_origin: 'cache',
            cache_age_seconds: 0,
          }),
        ]),
      }),
    ))
    expect(createPoller).toHaveBeenCalledTimes(1)
  })

  it('starts the current-position path before a slow cache read settles [TRK-001]', async () => {
    const cacheRead = createDeferred<string | null>()
    const start = vi.fn()
    const createPoller = vi.fn().mockReturnValue({ start, stop: vi.fn() })
    const runtimePromise = startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller,
      cache: { read: vi.fn().mockReturnValue(cacheRead.promise), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    cacheRead.resolve(null)
    const stop = await runtimePromise
    await stop()
  })

  it('does not let late cache replace an accepted empty live current snapshot [TRK-001]', async () => {
    setActiveMission()
    const cacheRead = createDeferred<string | null>()
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    let pollerHooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const stopPromise = startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockReturnValue(cacheRead.promise), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus,
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await vi.waitFor(() => expect(pollerHooks).toBeDefined())
    pollerHooks.onStatusChange({
      mode: 'online',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: '2026-04-06T10:35:00.000Z',
      warning: null,
    })
    pollerHooks.onCurrentSnapshot(
      { ...SNAPSHOT, positions: [], breadcrumbs: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: null },
      { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() },
    )
    const liveSnapshotCallCount = applySnapshot.mock.calls.length

    cacheRead.resolve(JSON.stringify({
      mission_id: 'mission-1',
      cached_at: '2026-04-06T10:33:00.000Z',
      devices: CACHED_SNAPSHOT.devices,
      positions: CACHED_SNAPSHOT.positions,
      breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
    }))
    await stopPromise.then(async (stop) => {
      await vi.waitFor(() => expect(applySnapshot).toHaveBeenCalledTimes(liveSnapshotCallCount))
      expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'online' }))
      await stop()
    })
  })

  it('fences late cache after accepted fallback snapshot publication [TRK-001]', async () => {
    setActiveMission()
    const cacheRead = createDeferred<string | null>()
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    let pollerHooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockReturnValue(cacheRead.promise), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus,
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    pollerHooks.onStatusChange({
      mode: 'online',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: '2026-04-06T10:35:00.000Z',
      warning: null,
    })
    await pollerHooks.onSnapshot(
      { ...SNAPSHOT, positions: [], breadcrumbs: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: null },
    )
    const liveSnapshotCallCount = applySnapshot.mock.calls.length

    cacheRead.resolve(JSON.stringify({
      mission_id: 'mission-1',
      cached_at: '2026-04-06T10:33:00.000Z',
      devices: CACHED_SNAPSHOT.devices,
      positions: CACHED_SNAPSHOT.positions,
      breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
    }))
    await vi.waitFor(() => expect(applySnapshot).toHaveBeenCalledTimes(liveSnapshotCallCount))
    expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'online' }))
    await stop()
  })

  it('keeps current positions visible through a bounded participant-scope refresh [TRK-001]', async () => {
    setActiveMission()
    const selectedDeviceId = SNAPSHOT.devices[0]!.device_id
    const selectedScope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })
    const unavailableScope = createParticipationScope({ participants: [], membershipEvents: [] })
    let scopeStatus: 'ready' | 'loading' = 'ready'
    let currentTime = new Date('2026-04-06T10:35:00.000Z')
    let pollerHooks: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const applySnapshot = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => scopeStatus === 'ready' ? selectedScope : unavailableScope,
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: () => () => undefined,
      writeCache: false,
      now: () => currentTime,
    })

    const context = { historyResetKey: 'mission-1', missionEvidenceId: null }
    const oldFix = { ...SNAPSHOT.positions[0]!, id: 'old-current' }
    const freshFix = { ...oldFix, id: 'fresh-current', lat: oldFix.lat + 0.01 }
    const observation = { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() }
    pollerHooks!.onCurrentSnapshot({ ...SNAPSHOT, positions: [oldFix] }, context, observation)
    const firstTrail = applySnapshot.mock.calls.at(-1)?.[0].breadcrumbs
    expect(firstTrail).toEqual(SNAPSHOT.breadcrumbs.filter(fix => fix.device_id === selectedDeviceId))

    scopeStatus = 'loading'
    pollerHooks!.onCurrentSnapshot({
      ...SNAPSHOT,
      positions: [freshFix, SNAPSHOT.positions[1]!],
    }, context, { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() })

    expect(applySnapshot.mock.calls.at(-1)?.[0].breadcrumbs).toBe(firstTrail)
    expect(applySnapshot.mock.calls.at(-1)?.[0].positions).toEqual([
      expect.objectContaining({ id: 'fresh-current', device_id: selectedDeviceId }),
    ])

    currentTime = new Date('2026-04-06T10:35:31.000Z')
    pollerHooks!.onCurrentSnapshot({
      ...SNAPSHOT,
      positions: [freshFix, SNAPSHOT.positions[1]!],
    }, context, { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() })

    expect(applySnapshot.mock.calls.at(-1)?.[0]).toEqual({
      devices: [],
      positions: [],
      breadcrumbs: [],
    })
    await stop()
  })

  it('rejects a late current callback after the mission has finalized [TRK-001]', async () => {
    useMissionStore.setState({
      phase: 'idle',
      currentMission: {
        id: 'mission-finalized', name: 'Finalized', status: 'finalized',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: '2026-04-06T10:00:00.000Z', paused_seconds: 0,
        notes: null, schema_version: 1,
      },
    })
    let pollerHooks: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const applySnapshot = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      writeCache: false,
    })

    pollerHooks!.onCurrentSnapshot(
      SNAPSHOT,
      { historyResetKey: 'mission-finalized', missionEvidenceId: null },
      { missionId: 'mission-finalized', claim: vi.fn(), complete: vi.fn() },
    )

    expect(applySnapshot).not.toHaveBeenCalled()
    await stop()
  })

  it('rejects a current callback from a superseded runtime generation [TRK-001]', async () => {
    setActiveMission()
    const hooksByRuntime: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1][] = []
    const applySnapshot = vi.fn()
    const dependencies = {
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        hooksByRuntime.push(hooks)
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      writeCache: false,
    } satisfies Parameters<typeof startTrackingRuntime>[0]

    const firstStop = await startTrackingRuntime(dependencies)
    const secondStop = await startTrackingRuntime(dependencies)
    hooksByRuntime[0]!.onCurrentSnapshot(
      SNAPSHOT,
      { historyResetKey: 'mission-1', missionEvidenceId: null },
      { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() },
    )

    expect(applySnapshot).not.toHaveBeenCalled()
    await secondStop()
    await firstStop()
  })

  it('rejects a current callback for the wrong mission [TRK-001]', async () => {
    setActiveMission('mission-current')
    let pollerHooks: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const applySnapshot = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      writeCache: false,
    })

    pollerHooks!.onCurrentSnapshot(
      SNAPSHOT,
      { historyResetKey: 'mission-other', missionEvidenceId: null },
      { missionId: 'mission-other', claim: vi.fn(), complete: vi.fn() },
    )

    expect(applySnapshot).not.toHaveBeenCalled()
    await stop()
  })

  it('rejects a current callback after the runtime has been disposed [TRK-001]', async () => {
    setActiveMission()
    let pollerHooks: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const applySnapshot = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await stop()
    pollerHooks!.onCurrentSnapshot(
      SNAPSHOT,
      { historyResetKey: 'mission-1', missionEvidenceId: null },
      { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() },
    )

    expect(applySnapshot).not.toHaveBeenCalled()
  })

  // V1 regression coverage (sartracker-web-8gw):
  // Cold-start-offline must show an unambiguous warning so operators do not silently
  // act on stale cached positions. Before this guard, the runtime hydrated cached
  // tracking but published no status warning, leaving the operator to assume live data.
  it('publishes an offline warning when cold-starting from cache before the first live poll succeeds', async () => {
    const applyStatus = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: {
        read: vi.fn().mockResolvedValue(
          JSON.stringify({
            mission_id: null,
            cached_at: '2026-04-06T10:33:00.000Z',
            devices: CACHED_SNAPSHOT.devices,
            positions: CACHED_SNAPSHOT.positions,
            breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
          }),
        ),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await vi.waitFor(() => expect(applyStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'offline',
        warning: expect.stringMatching(/cache|cached|last known|offline/i),
        lastSuccessAt: '2026-04-06T10:33:00.000Z',
      }),
    ))
  })

  it('defers cached map publication until participant scope hydration then re-filters immediately', async () => {
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged: () => void = () => undefined
    const emptyScope = createParticipationScope({ participants: [], membershipEvents: [] })
    const selectedScope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: SNAPSHOT.devices[0]!.device_id, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({
        start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn(),
      }),
      cache: {
        read: vi.fn().mockResolvedValue(JSON.stringify({
          mission_id: null,
          cached_at: '2026-04-06T10:33:00.000Z',
          devices: CACHED_SNAPSHOT.devices,
          positions: CACHED_SNAPSHOT.positions,
          breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
        })),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus,
      missionModelEnabled: true,
      readParticipationScope: () => scopeStatus === 'ready' ? selectedScope : emptyScope,
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(applySnapshot).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(applyStatus).toHaveBeenCalledWith(expect.objectContaining({
      warning: expect.stringMatching(/participant selection.*loading/i),
    })))

    scopeStatus = 'ready'
    notifyScopeChanged()

    expect(applySnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      devices: [expect.objectContaining({ device_id: SNAPSHOT.devices[0]!.device_id })],
      positions: [expect.objectContaining({ device_id: SNAPSHOT.devices[0]!.device_id })],
    }))
    stop()
  })

  it('starts participant backfill when participant scope becomes ready without waiting for another poll', async () => {
    const checkpoint = {
      mission_id: 'mission-1',
      traccar_device_id: '11',
      window_from: '2026-04-06T08:00:00.000Z',
      window_to: '2026-04-06T10:00:00.000Z',
      reconciled_until: '2026-04-06T08:00:00.000Z',
      completed: 0,
      updated_at: '2026-04-06T10:00:00.000Z',
    }
    const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [], rejected: [] })
    const persistTrackingHistoryBatch = vi.fn().mockResolvedValue([])
    const upsertParticipantBackfillCheckpoint = vi.fn().mockResolvedValue(undefined)
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged: ((reason?: 'scope' | 'status') => void) | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({ getBreadcrumbsWithReport }),
      createPoller: vi.fn().mockReturnValue({
        start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn(),
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([checkpoint]),
        upsertParticipantBackfillCheckpoint,
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({ participants: [], membershipEvents: [] }),
      readParticipationScopeMissionId: () => 'mission-1',
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
    })

    scopeStatus = 'ready'
    notifyScopeChanged?.('status')

    await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledWith(
      '11',
      new Date(checkpoint.reconciled_until),
      new Date(checkpoint.window_to),
      expect.any(AbortSignal),
    ))
    expect(persistTrackingHistoryBatch).toHaveBeenCalledOnce()
    expect(upsertParticipantBackfillCheckpoint).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: checkpoint.mission_id,
      traccar_device_id: checkpoint.traccar_device_id,
      reconciled_until: checkpoint.window_to,
      completed: true,
    }))

    await stop()
  })

  describe('Try again on a refused Finish retries participant history now [DON-376]', () => {
    const checkpoint = {
      mission_id: 'mission-1',
      traccar_device_id: '11',
      window_from: '2026-04-06T08:00:00.000Z',
      window_to: '2026-04-06T10:00:00.000Z',
      reconciled_until: '2026-04-06T08:00:00.000Z',
      completed: 0,
      updated_at: '2026-04-06T10:00:00.000Z',
    }

    async function startWithHistory(overrides: HistoryOverrides) {
      return startTrackingRuntime(historyDependencies(overrides))
    }

    type HistoryOverrides = {
      readonly getBreadcrumbsWithReport: ReturnType<typeof vi.fn>
      readonly config?: { readonly baseUrl: string } | null
      readonly missionModelEnabled?: boolean
      readonly listParticipantBackfillCheckpoints?: ReturnType<typeof vi.fn>
      readonly listDevices?: ReturnType<typeof vi.fn>
    }

    function historyDependencies(overrides: HistoryOverrides) {
      return ({
        config: overrides.config === undefined ? { baseUrl: 'http://test:8082' } : overrides.config,
        createClient: vi.fn().mockReturnValue({ getBreadcrumbsWithReport: overrides.getBreadcrumbsWithReport }),
        createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn() }),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub({
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          listParticipantBackfillCheckpoints: overrides.listParticipantBackfillCheckpoints ?? vi.fn().mockResolvedValue([checkpoint]),
          upsertParticipantBackfillCheckpoint: vi.fn().mockResolvedValue(undefined),
          persistTrackingHistoryBatch: vi.fn().mockResolvedValue([]),
          ...(overrides.listDevices === undefined ? {} : { listDevices: overrides.listDevices }),
        }),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        missionModelEnabled: overrides.missionModelEnabled ?? true,
        logger: { warn: vi.fn() },
        readParticipationScope: () => createParticipationScope({ participants: [], membershipEvents: [] }),
        readParticipationScopeMissionId: () => 'mission-1',
        readParticipationScopeStatus: () => 'ready',
        subscribeParticipationScope: () => () => undefined,
      }) satisfies Parameters<typeof startTrackingRuntime>[0]
    }

    /** Holds the next checkpoint read until released; the read before it passes. */
    function holdNextCheckpointRead() {
      let release: () => void = () => undefined
      let held = false
      let reached: () => void = () => undefined
      const readHeld = new Promise<void>((resolve) => { reached = resolve })
      const listParticipantBackfillCheckpoints = vi.fn(async () => {
        if (held) {
          held = false
          reached()
          await new Promise<void>((resolve) => { release = resolve })
        }
        return [checkpoint]
      })
      return {
        listParticipantBackfillCheckpoints,
        holdNext: () => { held = true },
        readHeld,
        release: () => release(),
      }
    }

    it('says tracking is not connected, and sends nothing, when tracking is turned off during its read', async () => {
      const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [], rejected: [] })
      const read = holdNextCheckpointRead()
      const dependencies = historyDependencies({ getBreadcrumbsWithReport, listParticipantBackfillCheckpoints: read.listParticipantBackfillCheckpoints })
      const stop = await startTrackingRuntime(dependencies)
      await new Promise((resolve) => setTimeout(resolve, 50))
      const requestsBefore = getBreadcrumbsWithReport.mock.calls.length

      read.holdNext()
      const retry = stop.retryParticipantHistoryNow?.()
      await read.readHeld
      await stop.reconfigure!({ ...dependencies, config: null })
      read.release()

      expect(await retry).toEqual({ kind: 'unavailable', reason: 'Tracking is not connected. Check the tracking server in Settings.' })
      expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(requestsBefore)
      await stop()
    })

    it('says tracking is restarting, and sends nothing, when tracking stops during its read', async () => {
      const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [], rejected: [] })
      const read = holdNextCheckpointRead()
      const stop = await startWithHistory({ getBreadcrumbsWithReport, listParticipantBackfillCheckpoints: read.listParticipantBackfillCheckpoints })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const requestsBefore = getBreadcrumbsWithReport.mock.calls.length

      read.holdNext()
      const retry = stop.retryParticipantHistoryNow?.()
      await read.readHeld
      const stopping = stop()
      read.release()

      expect(await retry).toEqual({ kind: 'unavailable', reason: 'Tracking is restarting. Wait a moment, then press Try again.' })
      await stopping
      expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(requestsBefore)
    })

    it('a press while a fetch is already running fetches again as soon as that one fails', async () => {
      let failFirst: (error: Error) => void = () => undefined
      const getBreadcrumbsWithReport = vi.fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject }))
        .mockResolvedValue({ accepted: [], rejected: [] })
      const stop = await startWithHistory({ getBreadcrumbsWithReport })
      await stop.retryParticipantHistoryNow?.()
      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1))

      // Try again lets the running fetch settle, then starts the next one at once.
      const retry = stop.retryParticipantHistoryNow?.()
      failFirst(new Error('network down'))
      expect(await retry).toEqual({ kind: 'started', unfetchableDeviceCount: 0 })

      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(2), { timeout: 300 })
      await stop()
    })

    it('answers from the pass that runs it, so a later failing read cannot make "started" untrue', async () => {
      let readsLeft = Number.POSITIVE_INFINITY
      const listParticipantBackfillCheckpoints = vi.fn(async () => {
        if (readsLeft <= 0) throw new Error('database is locked')
        readsLeft -= 1
        return [checkpoint]
      })
      const getBreadcrumbsWithReport = vi.fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValue({ accepted: [], rejected: [] })
      const stop = await startWithHistory({ getBreadcrumbsWithReport, listParticipantBackfillCheckpoints })
      await stop.retryParticipantHistoryNow?.()
      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 50))

      // Only Try again's own read succeeds; every later read fails.
      readsLeft = 1
      expect(await stop.retryParticipantHistoryNow?.()).toEqual({ kind: 'started', unfetchableDeviceCount: 0 })

      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(2), { timeout: 300 })
      await stop()
    })

    it('while another pass runs, waits for the pass that handles it and reports that pass\'s read failure', async () => {
      let finishFirst: (value: unknown) => void = () => undefined
      let failReads = false
      const listParticipantBackfillCheckpoints = vi.fn(async () => {
        if (failReads) throw new Error('database is locked')
        return [checkpoint]
      })
      const getBreadcrumbsWithReport = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
        .mockResolvedValue({ accepted: [], rejected: [] })
      const stop = await startWithHistory({ getBreadcrumbsWithReport, listParticipantBackfillCheckpoints })
      void stop.retryParticipantHistoryNow?.()
      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1))

      let answered = false
      const retry = stop.retryParticipantHistoryNow?.().finally(() => { answered = true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(answered).toBe(false)

      failReads = true
      finishFirst({ accepted: [], rejected: [] })
      expect(await retry).toEqual({
        kind: 'unavailable',
        reason: 'SAR Tracker could not read which earlier tracks are still missing (database is locked). Press Try again; restart SAR Tracker if this keeps happening.',
      })
      expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1)
      await stop()
    })

    it('says so when the only people left have no saved record and cannot be fetched', async () => {
      const getBreadcrumbsWithReport = vi.fn()
      const stop = await startWithHistory({ getBreadcrumbsWithReport, listDevices: vi.fn().mockResolvedValue([]) })

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({
        kind: 'unavailable',
        reason: 'SAR Tracker has no saved record of device 11 in this mission, so its earlier tracks cannot be fetched. See the PARTICIPANT HISTORY UNAVAILABLE warning.',
      })
      expect(getBreadcrumbsWithReport).not.toHaveBeenCalled()
      await stop()
    })

    it('says so when the mission\'s track progress cannot be read', async () => {
      const stop = await startWithHistory({
        getBreadcrumbsWithReport: vi.fn(),
        listParticipantBackfillCheckpoints: vi.fn().mockRejectedValue(new Error('database is locked')),
      })

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({
        kind: 'unavailable',
        reason: 'SAR Tracker could not read which earlier tracks are still missing (database is locked). Press Try again; restart SAR Tracker if this keeps happening.',
      })
      await stop()
    })

    it('says when every earlier track has already loaded', async () => {
      const stop = await startWithHistory({
        getBreadcrumbsWithReport: vi.fn(),
        listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([{ ...checkpoint, completed: 1 }]),
      })

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({ kind: 'complete' })
      await stop()
    })

    it('skips the backoff of a failed device and fetches its history again straight away', async () => {
      const getBreadcrumbsWithReport = vi.fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValue({ accepted: [], rejected: [] })
      const stop = await startWithHistory({ getBreadcrumbsWithReport })
      await stop.retryParticipantHistoryNow?.()
      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1))
      // The failure backs the device off for a second; nothing retries before then on its own.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(1)

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({ kind: 'started', unfetchableDeviceCount: 0 })

      await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(2), { timeout: 300 })
      await stop()
    })

    it('says it cannot retry when tracking has no connection to fetch history with', async () => {
      const getBreadcrumbsWithReport = vi.fn()
      const stop = await startWithHistory({ getBreadcrumbsWithReport, config: null })

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({
        kind: 'unavailable',
        reason: 'Tracking is not connected. Check the tracking server in Settings.',
      })
      expect(getBreadcrumbsWithReport).not.toHaveBeenCalled()
      await stop()
    })

    it('says it cannot retry when participant history is not in use', async () => {
      const stop = await startWithHistory({ getBreadcrumbsWithReport: vi.fn(), missionModelEnabled: false })

      expect(await stop.retryParticipantHistoryNow?.()).toEqual({
        kind: 'unavailable',
        reason: 'This version is not fetching earlier tracks. Tell your technical lead.',
      })
      await stop()
    })
  })

  it('continues participant backfill through the next fixed chunk without another poll', async () => {
    let checkpoint = {
      mission_id: 'mission-1',
      traccar_device_id: '11',
      window_from: '2026-04-06T08:00:00.000Z',
      window_to: '2026-04-06T10:05:00.000Z',
      reconciled_until: '2026-04-06T08:00:00.000Z',
      completed: 0,
      updated_at: '2026-04-06T10:05:00.000Z',
    }
    const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [], rejected: [] })
    const persistTrackingHistoryBatch = vi.fn().mockResolvedValue([])
    const listParticipantBackfillCheckpoints = vi.fn().mockImplementation(async () => [checkpoint])
    const upsertParticipantBackfillCheckpoint = vi.fn().mockImplementation(async (input) => {
      checkpoint = {
        ...checkpoint,
        reconciled_until: input.reconciled_until,
        completed: input.completed ? 1 : 0,
      }
    })
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged: ((reason?: 'scope' | 'status') => void) | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({ getBreadcrumbsWithReport }),
      createPoller: vi.fn().mockReturnValue({
        start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn(),
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listParticipantBackfillCheckpoints,
        upsertParticipantBackfillCheckpoint,
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({ participants: [], membershipEvents: [] }),
      readParticipationScopeMissionId: () => 'mission-1',
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
    })

    scopeStatus = 'ready'
    notifyScopeChanged?.('status')
    await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledTimes(2))
    expect(getBreadcrumbsWithReport).toHaveBeenNthCalledWith(
      1,
      '11',
      new Date('2026-04-06T08:00:00.000Z'),
      new Date('2026-04-06T10:00:00.000Z'),
      expect.any(AbortSignal),
    )
    expect(getBreadcrumbsWithReport).toHaveBeenNthCalledWith(
      2,
      '11',
      new Date('2026-04-06T10:00:00.000Z'),
      new Date('2026-04-06T10:05:00.000Z'),
      expect.any(AbortSignal),
    )
    expect(upsertParticipantBackfillCheckpoint).toHaveBeenLastCalledWith(expect.objectContaining({
      reconciled_until: checkpoint.window_to,
      completed: true,
    }))

    await stop()
  })

  it('waits for mission devices to be durable before admitting participant backfill', async () => {
    setActiveMission()
    const checkpoint = {
      mission_id: 'mission-1',
      traccar_device_id: '1',
      window_from: '2026-04-06T08:00:00.000Z',
      window_to: '2026-04-06T10:00:00.000Z',
      reconciled_until: '2026-04-06T08:00:00.000Z',
      completed: 0,
      updated_at: '2026-04-06T10:00:00.000Z',
    }
    const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [], rejected: [] })
    const listParticipantBackfillCheckpoints = vi.fn().mockResolvedValue([checkpoint])
    const upsertParticipantBackfillCheckpoint = vi.fn().mockResolvedValue(undefined)
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({ changedPositionCount: 0, refusedSourceIdentityConflicts: [] })
    let devicesDurable = false
    const listDevices = vi.fn().mockImplementation(async () =>
      devicesDurable ? [{ device_id: '1' }] : [])
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged: ((reason?: 'scope' | 'status') => void) | undefined
    let pollerHooks: {
      readonly onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => Promise<void>
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({ getBreadcrumbsWithReport }),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listDevices,
        listParticipantBackfillCheckpoints,
        upsertParticipantBackfillCheckpoint,
        upsertDevicesBulk: vi.fn().mockImplementation(async () => {
          devicesDurable = true
        }),
        persistTrackingPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({
        participants: [{
          id: 'participant-1', mission_id: 'mission-1', kind: 'device',
          traccar_device_id: '1', mission_team_id: null, traccar_group_id: null,
          team_name: null, provenance: 'explicit',
          effective_from: '2026-04-06T08:00:00.000Z',
          added_at: '2026-04-06T08:00:00.000Z', added_by: 'Coordinator',
          removed_at: null,
        }],
        membershipEvents: [],
      }),
      readParticipationScopeMissionId: () => 'mission-1',
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
      writeCache: false,
    })

    scopeStatus = 'ready'
    notifyScopeChanged?.('status')
    await vi.waitFor(() => expect(listDevices).toHaveBeenCalledWith('mission-1'))
    expect(getBreadcrumbsWithReport).not.toHaveBeenCalled()

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })

    await vi.waitFor(() => expect(getBreadcrumbsWithReport).toHaveBeenCalledWith(
      '1',
      new Date(checkpoint.reconciled_until),
      new Date(checkpoint.window_to),
      expect.any(AbortSignal),
    ))
    expect(persistTrackingPositionsBulk).toHaveBeenCalled()
    await stop()
  })

  it('preserves raw tracking cache data and warns when participant scope hydration fails', async () => {
    setActiveMission()
    const cacheWrite = vi.fn().mockImplementation(async (contents: string) => contents)
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    let pollerHooks: {
      readonly onSnapshot: (snapshot: TrackingSnapshot, context?: {
        readonly historyResetKey?: string | null
        readonly missionEvidenceId?: string | null
      }) => Promise<void>
      readonly onStatusChange: (status: TrackingConnectionStatus) => void
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus,
      missionModelEnabled: true,
      readParticipationScope: () =>
        createParticipationScope({ participants: [], membershipEvents: [] }),
      readParticipationScopeStatus: () => 'error',
      subscribeParticipationScope: () => () => undefined,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })
    pollerHooks?.onStatusChange({
      mode: 'offline', consecutiveFailures: 1, recovered: false,
      lastSuccessAt: null, warning: 'OFFLINE MODE — showing last known positions.',
    })

    await expect(pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })).rejects.toThrow('Evidence marker unavailable.')

    expect(applySnapshot).not.toHaveBeenCalled()
    expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      warning: expect.stringMatching(/participant selection.*unavailable/i),
    }))
    const cachedPayload = JSON.parse(String(cacheWrite.mock.calls.at(-1)?.[0])) as {
      readonly devices: readonly unknown[]
      readonly positions: readonly unknown[]
      readonly breadcrumbs: readonly unknown[]
    }
    expect(cachedPayload.devices).toHaveLength(SNAPSHOT.devices.length)
    expect(cachedPayload.positions).toHaveLength(SNAPSHOT.positions.length)
    expect(cachedPayload.breadcrumbs).toHaveLength(SNAPSHOT.breadcrumbs.length)
    stop()
  })

  it.each([false, true])('persists a deferred live snapshot after participant scope hydration (trusted map: %s)', async (trustedMap) => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    let scopeStatus: 'loading' | 'ready' = trustedMap ? 'ready' : 'loading'
    let notifyScopeChanged = () => undefined
    let pollerHooks: {
      readonly onSnapshot: (snapshot: TrackingSnapshot, context?: { missionEvidenceId: string }) => Promise<void>
    } | undefined
    const selectedDeviceId = SNAPSHOT.devices[0]!.device_id
    const selectedScope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn(), requestPollNow: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => selectedScope,
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    if (trustedMap) {
      await pollerHooks?.onSnapshot(SNAPSHOT)
      scopeStatus = 'loading'
    }
    await pollerHooks?.onSnapshot(SNAPSHOT, { missionEvidenceId: 'mission-1' })
    expect(addPositionsBulk).not.toHaveBeenCalled()

    scopeStatus = 'ready'
    notifyScopeChanged()

    await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalled())
    const persisted = addPositionsBulk.mock.calls.flatMap(([input]) => input.positions)
    expect(persisted.every((position) => position.device_id === selectedDeviceId)).toBe(true)
    stop()
  })

  it.each([false, true])('holds deferred fixes until participant-scoped persistence settles (edit during write: %s)', async (editing) => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const firstWrite = createDeferred<void>()
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    if (editing) addPositionsBulk.mockReturnValueOnce(firstWrite.promise)
    const observations: Array<{ complete: ReturnType<typeof vi.fn> }> = []
    let settleMissionEvidence: ((missionId: string) => Promise<void>) | undefined
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged = () => undefined
    let pollerHooks: {
      readonly onSnapshot: (
        snapshot: TrackingSnapshot,
        context?: { readonly missionEvidenceId?: string | null },
      ) => Promise<void>
    } | undefined
    const selectedDeviceId = SNAPSHOT.devices[0]!.device_id
    const selectedScope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })
    const firstFix = {
      ...SNAPSHOT.positions[0]!, id: 'deferred-fix-1', device_id: selectedDeviceId,
    }
    const secondFix = {
      ...SNAPSHOT.positions[0]!, id: 'deferred-fix-2', device_id: selectedDeviceId,
      timestamp: '2026-04-06T10:36:00.000Z',
    }

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => selectedScope,
      readParticipationScopeStatus: () => scopeStatus,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
      beginMissionEvidenceObservation: (missionId) => {
        const observation = { missionId, complete: vi.fn() }
        observations.push(observation)
        return observation
      },
      recordMissionEvidenceLoss,
      registerMissionEvidenceSettler: (settler) => {
        settleMissionEvidence = settler
        return () => undefined
      },
      writeCache: false,
      now: () => new Date('2026-04-06T10:37:00.000Z'),
    })

    await pollerHooks?.onSnapshot({
      devices: [SNAPSHOT.devices[0]!], positions: [firstFix], breadcrumbs: [firstFix],
    }, { missionEvidenceId: 'mission-1' })
    if (editing) {
      scopeStatus = 'ready'
      notifyScopeChanged()
      await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalledOnce())
      scopeStatus = 'loading'
      notifyScopeChanged()
    }
    await pollerHooks?.onSnapshot({
      devices: [SNAPSHOT.devices[0]!], positions: [secondFix], breadcrumbs: [secondFix],
    }, { missionEvidenceId: 'mission-1' })
    firstWrite.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()

    expect(observations).toHaveLength(2)
    expect(observations[0]?.complete).not.toHaveBeenCalled()
    expect(observations[1]?.complete).toHaveBeenCalledOnce()
    await expect(settleMissionEvidence?.('mission-1')).rejects.toThrow(
      /participant scope.*retry Finish/iu,
    )

    scopeStatus = 'ready'
    notifyScopeChanged()
    await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => {
      expect(observations.every((observation) => observation.complete.mock.calls.length === 1))
        .toBe(true)
    })
    const persistedIds = addPositionsBulk.mock.calls.flatMap(([input]) =>
      input.positions.map((position: { readonly source_position_id: string }) =>
        position.source_position_id))
    expect(persistedIds).toEqual(expect.arrayContaining(['deferred-fix-1', 'deferred-fix-2']))
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()
    await stop()
  })

  it('marks deferred accepted evidence before runtime stop releases its mission token', async () => {
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const complete = vi.fn()
    let pollerHooks: {
      readonly onSnapshot: (
        snapshot: TrackingSnapshot,
        context?: { readonly missionEvidenceId?: string | null },
      ) => Promise<void>
    } | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({
        participants: [], membershipEvents: [],
      }),
      readParticipationScopeStatus: () => 'loading',
      subscribeParticipationScope: () => () => undefined,
      beginMissionEvidenceObservation: (missionId) => ({ missionId, complete }),
      registerMissionEvidenceSettler: () => () => undefined,
      recordMissionEvidenceLoss,
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { missionEvidenceId: 'mission-1' })
    await stop()

    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'renderer_pending_evidence_lost',
    )
    expect(recordMissionEvidenceLoss.mock.invocationCallOrder[0])
      .toBeLessThan(complete.mock.invocationCallOrder[0]!)
  })

  it('drains transferred current evidence before runtime stop releases its guardian [DON-252]', async () => {
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const complete = vi.fn()
    const claim = vi.fn()
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({
        participants: [], membershipEvents: [],
      }),
      readParticipationScopeStatus: () => 'loading',
      subscribeParticipationScope: () => () => undefined,
      recordMissionEvidenceLoss,
      writeCache: false,
    })

    pollerHooks!.onCurrentSnapshot(
      { ...SNAPSHOT, rawBreadcrumbsForPersistence: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' },
      { missionId: 'mission-1', complete, claim },
    )
    expect(claim).toHaveBeenCalledOnce()
    expect(complete).not.toHaveBeenCalled()

    await stop()

    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'renderer_pending_evidence_lost',
    )
    expect(recordMissionEvidenceLoss.mock.invocationCallOrder[0])
      .toBeLessThan(complete.mock.invocationCallOrder[0]!)
  })

  it('durably marks an accepted snapshot when Finish closes scope during deferred ownership transfer', async () => {
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    let pollerHooks: {
      readonly onSnapshot: (
        snapshot: TrackingSnapshot,
        context?: { readonly missionEvidenceId?: string | null },
      ) => Promise<void>
    } | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => createParticipationScope({
        participants: [], membershipEvents: [],
      }),
      readParticipationScopeStatus: () => 'loading',
      subscribeParticipationScope: () => () => undefined,
      beginMissionEvidenceObservation: () => ({
        missionId: null,
        complete: vi.fn(),
      }),
      registerMissionEvidenceSettler: () => () => undefined,
      recordMissionEvidenceLoss,
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { missionEvidenceId: 'mission-1' })

    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'mission_persistence_failed',
    )
    await stop()
  })

  it('shows a selected stale current fix without persisting it before the participation window', async () => {
    const applySnapshot = vi.fn()
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    let pollerHooks: { readonly onSnapshot: (snapshot: TrackingSnapshot) => Promise<void> } | undefined
    const selectedDeviceId = SNAPSHOT.devices[0]!.device_id
    const staleCurrentPosition = {
      ...SNAPSHOT.positions[0]!,
      device_id: selectedDeviceId,
      timestamp: '2026-04-06T13:47:00.000Z',
    }
    const scope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T14:00:00.000Z',
        added_at: '2026-04-06T14:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => scope,
      readParticipationScopeStatus: () => 'ready',
      writeCache: false,
      now: () => new Date('2026-04-06T14:00:00.000Z'),
    })

    await pollerHooks?.onSnapshot({
      devices: [SNAPSHOT.devices[0]!],
      positions: [staleCurrentPosition],
      breadcrumbs: [staleCurrentPosition],
      rawBreadcrumbsForPersistence: [staleCurrentPosition],
    })

    expect(applySnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      positions: [expect.objectContaining({ device_id: selectedDeviceId })],
    }))
    expect(addPositionsBulk).not.toHaveBeenCalled()
    stop()
  })

  it('drops a removed participant marker on later polls, even one from before the removal [DON-374]', async () => {
    const applySnapshot = vi.fn()
    let pollerHooks: { readonly onSnapshot: (snapshot: TrackingSnapshot) => Promise<void> } | undefined
    const selectedDevice = SNAPSHOT.devices[0]!
    const selectedDeviceId = selectedDevice.device_id
    const preRemovalFix = {
      ...SNAPSHOT.positions[0]!,
      id: 'pre-removal-fix',
      device_id: selectedDeviceId,
      timestamp: '2026-04-06T10:59:00.000Z',
      device_cache_stale: false,
    }
    const postRemovalFix = {
      ...preRemovalFix,
      id: 'post-removal-fix',
      timestamp: '2026-04-06T11:01:00.000Z',
    }
    const scope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: '2026-04-06T11:00:00.000Z', removed_by: 'Coordinator',
      }],
      membershipEvents: [],
    })
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => scope,
      readParticipationScopeStatus: () => 'ready',
      writeCache: false,
      now: () => new Date('2026-04-06T11:02:00.000Z'),
    })

    await pollerHooks?.onSnapshot({
      devices: [selectedDevice],
      positions: [preRemovalFix],
      breadcrumbs: [preRemovalFix],
      rawBreadcrumbsForPersistence: [preRemovalFix],
    })
    await pollerHooks?.onSnapshot({
      devices: [selectedDevice],
      positions: [postRemovalFix],
      breadcrumbs: [postRemovalFix],
      rawBreadcrumbsForPersistence: [postRemovalFix],
    })

    expect(applySnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
      devices: [], positions: [], breadcrumbs: [],
    }))
    stop()
  })

  it('does not clear a persistence failure while participant scope blocks a later write', async () => {
    setActiveMission()
    const applyStatus = vi.fn()
    const applySnapshot = vi.fn()
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const recordDiagnosticEvent = vi.fn()
    const addPositionsBulk = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValue(1)
    let scopeStatus: 'ready' | 'error' = 'ready'
    let pollerHooks: {
      readonly onSnapshot: (snapshot: TrackingSnapshot, context?: {
        readonly historyResetKey?: string | null
        readonly missionEvidenceId?: string | null
      }) => Promise<void>
      readonly onStatusChange: (status: TrackingConnectionStatus) => void
    } | undefined
    const scope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: SNAPSHOT.devices[0]!.device_id, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus,
      recordMissionEvidenceLoss,
      recordDiagnosticEvent,
      missionModelEnabled: true,
      readParticipationScope: () => scopeStatus === 'ready' ? scope
        : createParticipationScope({ participants: [], membershipEvents: [] }),
      readParticipationScopeStatus: () => scopeStatus,
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })
    pollerHooks?.onStatusChange({
      mode: 'online', consecutiveFailures: 0, recovered: false,
      lastSuccessAt: '2026-04-06T10:35:00.000Z', warning: null,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })
    expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      warning: expect.stringMatching(/mission breadcrumb storage failed/i),
    }))

    scopeStatus = 'error'
    applySnapshot.mockClear()
    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })
    expect(applySnapshot).toHaveBeenCalledWith(expect.objectContaining({ devices: [SNAPSHOT.devices[0]] }))
    expect(addPositionsBulk).toHaveBeenCalledTimes(1)
    expect(recordMissionEvidenceLoss).toHaveBeenCalledTimes(2)
    expect(recordDiagnosticEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      event: 'tracking_mission_persistence_recovered',
    }))
    expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      warning: expect.stringMatching(/mission breadcrumb storage failed.*participant selection unavailable/i),
    }))
    stop()
  })

  it('does not publish an offline warning if no usable cache exists', async () => {
    const applyStatus = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(applyStatus).not.toHaveBeenCalled()
  })

  it('ignores cache snapshots older than the max cache age', async () => {
    const applySnapshot = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn(),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: {
        read: vi.fn().mockResolvedValue(
          JSON.stringify({
            cached_at: '2026-04-06T06:00:00.000Z',
            devices: CACHED_SNAPSHOT.devices,
            positions: CACHED_SNAPSHOT.positions,
            breadcrumbs: CACHED_SNAPSHOT.breadcrumbs,
          }),
        ),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(applySnapshot).not.toHaveBeenCalled()
  })

  it('ignores malformed cache payloads and still starts the poller', async () => {
    const applySnapshot = vi.fn()
    const createPoller = vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() })
    const logger = { warn: vi.fn() }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn(),
      createPoller,
      cache: {
        read: vi.fn().mockResolvedValue('{not-valid-json'),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub(),
      applySnapshot,
      applyStatus: vi.fn(),
      logger,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    expect(applySnapshot).not.toHaveBeenCalled()
    expect(createPoller).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
      'Tracking cache payload was ignored.',
      expect.any(Error),
    ))
  })

  it('persists devices and deduplicated positions into the active mission on snapshot updates', async () => {
    const upsertDevice = vi.fn().mockResolvedValue(undefined)
    const addPosition = vi.fn().mockResolvedValue(undefined)
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([
          {
            source_position_id: SNAPSHOT.positions[0].id,
            device_id: '1',
            timestamp: SNAPSHOT.positions[0].timestamp,
          },
        ]),
        upsertDevice,
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    expect(upsertDevice).toHaveBeenCalledTimes(2)
    expect(addPosition).toHaveBeenCalledTimes(4)
    expect(addPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        mission_id: 'mission-1',
        device_id: '2',
      }),
    )
  })

  it('keeps time-unverified current locations visible but outside mission persistence [DON-267] [SAR-QA-021]', async () => {
    setActiveMission()
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const applySnapshot = vi.fn()
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => Promise<void> } | undefined
    const verifiedCurrent = { ...SNAPSHOT.positions[0]!, id: 'verified-current' }
    const unverifiedCurrent = {
      ...SNAPSHOT.positions[1]!,
      id: 'unverified-current',
      timestamp_source: 'device' as const,
      fix_time_unverified: true,
    }
    const verifiedHistory = { ...SNAPSHOT.breadcrumbs[0]!, id: 'verified-history' }
    const unverifiedHistory = {
      ...SNAPSHOT.breadcrumbs[1]!,
      id: 'unverified-history',
      timestamp_source: 'server' as const,
      fix_time_unverified: true,
    }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: false,
      writeCache: false,
    })

    const operationalSnapshot: TrackingSnapshot = {
      devices: SNAPSHOT.devices,
      positions: [verifiedCurrent, unverifiedCurrent],
      breadcrumbs: [verifiedHistory, unverifiedHistory],
      rawBreadcrumbsForPersistence: [verifiedHistory, unverifiedHistory],
    }
    await pollerHooks?.onSnapshot(operationalSnapshot, { historyResetKey: 'mission-1' })

    expect(applySnapshot).toHaveBeenCalledWith(operationalSnapshot)
    const persistedIds = addPositionsBulk.mock.calls[0]?.[0].positions.map(
      (position: { readonly source_position_id: string }) => position.source_position_id,
    )
    expect(persistedIds).toEqual(['verified-history', 'verified-current'])
  })

  it('batches all device upserts into a single upsertDevicesBulk call when available [DON-240]', async () => {
    // Regression guard for the beta.9 field freeze: at synchronous=FULL, one fsync per commit,
    // a per-device upsert loop meant N fsync'd writes on the main process every poll. With many
    // devices on a slow disk this blocked the event loop for tens of seconds. Persistence must
    // issue ONE batched write, not one per device.
    const upsertDevice = vi.fn().mockResolvedValue(undefined)
    const upsertDevicesBulk = vi.fn().mockResolvedValue(undefined)
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        upsertDevice,
        upsertDevicesBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    // SNAPSHOT has 2 devices; one batched call, zero per-device calls.
    expect(upsertDevicesBulk).toHaveBeenCalledTimes(1)
    expect(upsertDevice).not.toHaveBeenCalled()
    const call = upsertDevicesBulk.mock.calls[0]![0]
    expect(call.mission_id).toBe('mission-1')
    expect(call.devices).toHaveLength(2)
    expect(call.devices.map((device: { device_id: string }) => device.device_id)).toEqual(['1', '2'])
  })

  it('keeps the full roster for participant discovery while applying and persisting only selected mission participants [DON-271]', async () => {
    setActiveMission()
    const applySnapshot = vi.fn()
    const applyParticipantRoster = vi.fn()
    const upsertDevicesBulk = vi.fn().mockResolvedValue(undefined)
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => Promise<void> } | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        upsertDevicesBulk,
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      readParticipationScope: () => ({
        includesAt: (deviceId: string) => deviceId === '1',
        firstEvidenceTimestampAtOrAfter: (_deviceId, from) => from,
        activeDeviceIdsAt: () => ['1'],
        operationalDeviceIdsAt: () => ['1'],
        filterSnapshot: (snapshot: TrackingSnapshot) => ({
          ...snapshot,
          devices: snapshot.devices.filter((device) => device.device_id === '1'),
          positions: snapshot.positions.filter((position) => position.device_id === '1'),
          breadcrumbs: snapshot.breadcrumbs.filter((position) => position.device_id === '1'),
        }),
        filterEvidenceSnapshot: (snapshot: TrackingSnapshot) => ({
          ...snapshot,
          devices: snapshot.devices.filter((device) => device.device_id === '1'),
          positions: snapshot.positions.filter((position) => position.device_id === '1'),
          breadcrumbs: snapshot.breadcrumbs.filter((position) => position.device_id === '1'),
        }),
      }),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    expect(applyParticipantRoster).toHaveBeenCalledWith(SNAPSHOT.devices)
    expect(applySnapshot.mock.calls[0]?.[0].devices.map(
      (device: { readonly device_id: string }) => device.device_id,
    )).toEqual(['1'])
    expect(upsertDevicesBulk.mock.calls[0]?.[0].devices).toHaveLength(1)
    expect(addPositionsBulk.mock.calls[0]?.[0].positions.every(
      (position: { readonly device_id: string }) => position.device_id === '1',
    )).toBe(true)
  })

  it('publishes authorized current positions before participant roster persistence settles', async () => {
    const rosterWrite = createDeferred<void>()
    const applySnapshot = vi.fn()
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => Promise<void> } | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster: vi.fn().mockReturnValue(rosterWrite.promise),
      readParticipationScope: () => ({
        includesAt: () => true,
        firstEvidenceTimestampAtOrAfter: (_deviceId, from) => from,
        activeDeviceIdsAt: () => ['1', '2'],
        operationalDeviceIdsAt: () => ['1', '2'],
        filterSnapshot: (snapshot) => snapshot,
        filterEvidenceSnapshot: (snapshot) => snapshot,
      }),
      writeCache: false,
    })

    const publication = pollerHooks!.onSnapshot(SNAPSHOT)
    await Promise.resolve()
    expect(applySnapshot).toHaveBeenCalledWith(SNAPSHOT)
    rosterWrite.resolve()
    await publication
  })

  it('keeps current-fix rendering live while bounded mission persistence drains FIFO [DON-252]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    const firstPersistence = createDeferred<unknown>()
    const addPositionsBulk = vi.fn()
      .mockReturnValueOnce(firstPersistence.promise)
      .mockResolvedValue(undefined)
    const applySnapshot = vi.fn()
    const observations = Array.from({ length: 10 }, () => ({
      missionId: 'mission-1',
      complete: vi.fn(),
      claim: vi.fn(),
    })) satisfies TrackingMissionEvidenceTransfer[]
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    let settleMissionEvidence: ((missionId: string) => Promise<void>) | undefined
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      registerMissionEvidenceSettler: (settler) => {
        settleMissionEvidence = settler
        return () => undefined
      },
      recordMissionEvidenceLoss,
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    const currentSnapshots = Array.from({ length: 10 }, (_, index) => ({
      ...SNAPSHOT,
      positions: [{
        ...SNAPSHOT.positions[0]!,
        id: index === 1 || index === 2
          ? 'corrected-live-fix'
          : `live-fix-${index + 1}`,
        lat: SNAPSHOT.positions[0]!.lat + index / 1_000,
        timestamp: `2026-04-06T10:35:0${index}.000Z`,
      }],
      // Current polling must not retain the rendered breadcrumb history while
      // one durable write is slow.
      rawBreadcrumbsForPersistence: [],
    })) satisfies TrackingSnapshot[]

    const publicationResults = currentSnapshots.map((snapshot, index) =>
      pollerHooks!.onCurrentSnapshot(
        snapshot,
        { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' },
        observations[index]!,
      ))

    expect(publicationResults).toEqual(currentSnapshots.map(() => undefined))
    expect(applySnapshot.mock.calls.map(([snapshot]) => snapshot.positions[0]?.id))
      .toEqual(currentSnapshots.map((snapshot) => snapshot.positions[0]?.id))
    expect(observations[0]?.complete).not.toHaveBeenCalled()
    expect(observations.slice(1).every(({ complete }) =>
      complete.mock.calls.length === 1)).toBe(true)
    expect(observations.every(({ claim }) => claim.mock.calls.length === 1)).toBe(true)
    await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(recordMissionEvidenceLoss).toHaveBeenCalledOnce())
    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'renderer_pending_capacity_exhausted',
    )

    let finishSettled = false
    const finishSettlement = settleMissionEvidence!('mission-1').then(() => {
      finishSettled = true
    })
    await Promise.resolve()
    expect(finishSettled).toBe(false)

    firstPersistence.resolve(undefined)
    await finishSettlement

    expect(addPositionsBulk.mock.calls.map(([input]) => {
      const position = input.positions[0] as {
        readonly source_position_id: string
        readonly lat: number
      }
      return [position.source_position_id, position.lat]
    })).toEqual(currentSnapshots.slice(0, 8).map((snapshot) => [
      snapshot.positions[0]!.id,
      snapshot.positions[0]!.lat,
    ]))
    expect(addPositionsBulk).toHaveBeenCalledTimes(8)
    expect(observations[0]?.complete).toHaveBeenCalledOnce()
    await stop()
  })

  it('does not exhaust evidence capacity on non-durable health-only changes [DON-252]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    const firstPersistence = createDeferred<unknown>()
    const addPositionsBulk = vi.fn().mockReturnValue(firstPersistence.promise)
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const observations = Array.from({ length: 9 }, () => ({
      missionId: 'mission-1', complete: vi.fn(), claim: vi.fn(),
    })) satisfies TrackingMissionEvidenceTransfer[]
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordMissionEvidenceLoss,
      writeCache: false,
    })

    for (let index = 0; index < observations.length; index += 1) {
      pollerHooks!.onCurrentSnapshot({
        ...SNAPSHOT,
        devices: [{
          ...SNAPSHOT.devices[0]!,
          category: index % 2 === 0 ? 'person' : 'vehicle',
        }],
        positions: [{
          ...SNAPSHOT.positions[0]!,
          cache_age_seconds: index,
          device_cache_stale: index % 2 === 1,
        }],
        rawBreadcrumbsForPersistence: [],
      }, {
        historyResetKey: 'mission-1', missionEvidenceId: 'mission-1',
      }, observations[index]!)
    }

    await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalledOnce())
    await Promise.resolve()
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()
    expect(observations[0]?.complete).not.toHaveBeenCalled()
    expect(observations.slice(1).every(({ complete }) =>
      complete.mock.calls.length === 1)).toBe(true)

    firstPersistence.resolve(undefined)
    await vi.waitFor(() => expect(observations[0]?.complete).toHaveBeenCalledOnce())
    await stop()
    expect(addPositionsBulk).toHaveBeenCalledOnce()
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()
  })

  it('retains raw current fixes until participant hydration can scope them [DON-252]', async () => {
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    const selectedDeviceId = SNAPSHOT.devices[0]!.device_id
    const emptyScope = createParticipationScope({ participants: [], membershipEvents: [] })
    const selectedScope = createParticipationScope({
      participants: [{
        id: 'participant-1', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: selectedDeviceId, mission_team_id: null,
        traccar_group_id: null, team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T09:00:00.000Z',
        added_at: '2026-04-06T09:00:00.000Z', added_by: 'Coordinator',
        removed_at: null, removed_by: null,
      }],
      membershipEvents: [],
    })
    let scopeStatus: 'loading' | 'ready' = 'loading'
    let notifyScopeChanged = (): void => undefined
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const complete = vi.fn()
    const claim = vi.fn()
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScopeStatus: () => scopeStatus,
      readParticipationScope: () => scopeStatus === 'ready' ? selectedScope : emptyScope,
      subscribeParticipationScope: (listener) => {
        notifyScopeChanged = listener
        return () => undefined
      },
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    pollerHooks!.onCurrentSnapshot(
      { ...SNAPSHOT, rawBreadcrumbsForPersistence: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' },
      { missionId: 'mission-1', complete, claim },
    )
    expect(claim).toHaveBeenCalledOnce()
    expect(addPositionsBulk).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()

    scopeStatus = 'ready'
    notifyScopeChanged()
    await vi.waitFor(() => expect(addPositionsBulk).toHaveBeenCalledOnce())
    expect(addPositionsBulk.mock.calls[0]?.[0].positions).toEqual([
      expect.objectContaining({
        source_position_id: SNAPSHOT.positions[0]!.id,
        device_id: selectedDeviceId,
      }),
    ])
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce())
    await stop()
  })

  it('bounds live tracking cache work to one active and one latest pending write [DON-252]', async () => {
    const firstWrite = createDeferred<string>()
    const finalWrite = createDeferred<string>()
    const cacheWrite = vi.fn()
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(finalWrite.promise)
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    const serializedSnapshotIds: string[] = []
    const snapshots = Array.from({ length: 50 }, (_, index) => {
      const id = `cache-fix-${index + 1}`
      return {
        ...SNAPSHOT,
        positions: [{
          ...SNAPSHOT.positions[0]!,
          id,
          timestamp: `2026-04-06T10:${String(35 + index).padStart(2, '0')}:00.000Z`,
          get cache_age_seconds() {
            serializedSnapshotIds.push(id)
            return null
          },
        }],
        rawBreadcrumbsForPersistence: [],
      }
    }) satisfies TrackingSnapshot[]
    const completed = vi.fn()

    for (const snapshot of snapshots) {
      pollerHooks!.onCurrentSnapshot(
        snapshot,
        { historyResetKey: null, missionEvidenceId: null },
        { missionId: null, complete: completed, claim: vi.fn() },
      )
    }

    expect(completed).not.toHaveBeenCalled()
    expect(serializedSnapshotIds).toEqual([])
    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalledOnce())
    expect(serializedSnapshotIds).toEqual(['cache-fix-1'])
    firstWrite.resolve('/tmp/first-cache.json')
    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalledTimes(2))
    expect(cacheWrite).toHaveBeenCalledTimes(2)
    expect(serializedSnapshotIds).toEqual(['cache-fix-1', 'cache-fix-50'])
    const latestPayload = JSON.parse(String(cacheWrite.mock.calls[1]?.[0])) as {
      readonly positions: readonly { readonly id: string }[]
    }
    expect(latestPayload.positions[0]?.id).toBe('cache-fix-50')

    let stopSettled = false
    const stopPromise = stop().then(() => {
      stopSettled = true
    })
    await Promise.resolve()
    expect(stopSettled).toBe(false)
    finalWrite.resolve('/tmp/final-cache.json')
    await stopPromise
    expect(cacheWrite).toHaveBeenCalledTimes(2)
    expect(completed).not.toHaveBeenCalled()
  })

  it('timestamps a pending fallback-cache snapshot when it is observed [DON-252]', async () => {
    const firstWrite = createDeferred<string>()
    const cacheWrite = vi.fn()
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue('/tmp/latest-cache.json')
    let observedAt = new Date('2026-04-06T10:35:00.000Z')
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => observedAt,
    })
    const nullObservation = {
      missionId: null,
      complete: vi.fn(),
      claim: vi.fn(),
    } satisfies TrackingMissionEvidenceTransfer

    pollerHooks!.onCurrentSnapshot(SNAPSHOT, {
      historyResetKey: null, missionEvidenceId: null,
    }, nullObservation)
    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalledOnce())

    observedAt = new Date('2026-04-06T10:36:00.000Z')
    pollerHooks!.onCurrentSnapshot({
      ...SNAPSHOT,
      positions: [{ ...SNAPSHOT.positions[0]!, id: 'latest-fix' }],
    }, {
      historyResetKey: null, missionEvidenceId: null,
    }, nullObservation)
    observedAt = new Date('2026-04-06T11:36:00.000Z')
    firstWrite.resolve('/tmp/first-cache.json')

    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalledTimes(2))
    const latestPayload = JSON.parse(String(cacheWrite.mock.calls[1]?.[0])) as {
      readonly cached_at: string
    }
    expect(latestPayload.cached_at).toBe('2026-04-06T10:36:00.000Z')
    await stop()
  })

  it('keeps fallback-cache breadcrumbs inside one global fair budget [DON-252]', async () => {
    const cacheWrite = vi.fn().mockResolvedValue('/tmp/tracking-cache.json')
    let pollerHooks: {
      readonly onCurrentSnapshot: (
        snapshot: TrackingSnapshot,
        context: TrackingSnapshotContext,
        observation: TrackingMissionEvidenceTransfer,
      ) => void
    } | undefined
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })
    const breadcrumbs = Array.from({ length: 6_000 }, (_, index) => ({
      ...SNAPSHOT.positions[0]!,
      id: `breadcrumb-${index}`,
      device_id: String((index % 2) + 1),
      timestamp: new Date(Date.UTC(2026, 3, 6, 8, 0, index)).toISOString(),
    }))

    pollerHooks!.onCurrentSnapshot({
      ...SNAPSHOT,
      breadcrumbs,
      rawBreadcrumbsForPersistence: [],
    }, {
      historyResetKey: null,
      missionEvidenceId: null,
    }, {
      missionId: null,
      complete: vi.fn(),
      claim: vi.fn(),
    })

    await vi.waitFor(() => expect(cacheWrite).toHaveBeenCalledOnce())
    const cachedPayload = JSON.parse(String(cacheWrite.mock.calls[0]?.[0])) as {
      readonly breadcrumbs: readonly {
        readonly id: string
        readonly device_id: string
      }[]
      readonly breadcrumb_metadata?: {
        readonly deviceBudgets: readonly { readonly deviceId: string, readonly truncated: boolean }[]
      }
    }
    // Each device gets an even share; the live line's selector may keep fewer
    // (a standstill compresses) but never drops a mandatory point [DON-338].
    expect(cachedPayload.breadcrumbs.length).toBeLessThanOrEqual(5_000)
    expect(cachedPayload.breadcrumbs.filter(({ device_id }) => device_id === '1').length)
      .toBeLessThanOrEqual(2_500)
    expect(cachedPayload.breadcrumbs.filter(({ device_id }) => device_id === '2').length)
      .toBeLessThanOrEqual(2_500)
    expect(cachedPayload.breadcrumb_metadata?.deviceBudgets.map(({ deviceId, truncated }) =>
      [deviceId, truncated])).toEqual([['1', true], ['2', true]])
    expect(cachedPayload.breadcrumbs.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['breadcrumb-0', 'breadcrumb-1', 'breadcrumb-5998', 'breadcrumb-5999']),
    )
    await stop()
  })

  it('marks a partially normalized participant roster as non-authoritative', async () => {
    setActiveMission()
    const applyParticipantRoster = vi.fn()
    let pollerHooks: {
      onSnapshot: (
        snapshot: TrackingSnapshot,
        context?: {
          readonly historyResetKey?: string | null
          readonly missionEvidenceId?: string | null
          readonly participantRosterAuthoritative?: boolean
        },
      ) => Promise<void>
    } | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      applyParticipantRoster,
      readParticipationScope: () => ({
        includesAt: () => true,
        firstEvidenceTimestampAtOrAfter: (_deviceId, from) => from,
        activeDeviceIdsAt: () => ['1', '2'],
        operationalDeviceIdsAt: () => ['1', '2'],
        filterSnapshot: (snapshot) => snapshot,
        filterEvidenceSnapshot: (snapshot) => snapshot,
      }),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: null,
      participantRosterAuthoritative: false,
    })

    expect(applyParticipantRoster).toHaveBeenCalledWith(
      SNAPSHOT.devices,
      { complete: false },
    )
  })

  it('publishes selected current positions without waiting for participant backfill [DON-271]', async () => {
    setActiveMission()
    const backfill = createDeferred<{
      readonly accepted: readonly TrackingSnapshot['positions'][number][]
      readonly rejected: readonly never[]
    }>()
    const applySnapshot = vi.fn()
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot) => Promise<void> } | undefined
    const client = {
      authenticate: vi.fn().mockResolvedValue(undefined),
      getDevices: vi.fn().mockResolvedValue(SNAPSHOT.devices),
      getGroups: vi.fn().mockResolvedValue([]),
      getCurrentPositions: vi.fn().mockResolvedValue(SNAPSHOT.positions),
      getBreadcrumbsWithReport: vi.fn().mockReturnValue(backfill.promise),
    }
    const checkpoint = {
      mission_id: 'mission-1',
      traccar_device_id: '1',
      window_from: '2026-04-06T08:00:00.000Z',
      window_to: '2026-04-06T10:00:00.000Z',
      reconciled_until: '2026-04-06T08:00:00.000Z',
      completed: 0,
      updated_at: '2026-04-06T10:00:00.000Z',
    }

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue(client),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([checkpoint]),
        upsertParticipantBackfillCheckpoint: vi.fn(),
        persistTrackingHistoryBatch: vi.fn(),
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => ({
        includesAt: () => true,
        firstEvidenceTimestampAtOrAfter: (_deviceId, from) => from,
        activeDeviceIdsAt: () => ['1', '2'],
        operationalDeviceIdsAt: () => ['1', '2'],
        filterSnapshot: (snapshot) => snapshot,
        filterEvidenceSnapshot: (snapshot) => snapshot,
      }),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    expect(applySnapshot).toHaveBeenCalledWith(SNAPSHOT)
    expect(client.getBreadcrumbsWithReport).toHaveBeenCalled()
    let stopped = false
    const stopping = stop().then(() => { stopped = true })
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
    expect(stopped).toBe(false)
    expect(client.getBreadcrumbsWithReport.mock.calls[0]?.[3]).toMatchObject({
      aborted: false,
    })
    backfill.resolve({ accepted: [], rejected: [] })
    await stopping
    expect(stopped).toBe(true)
  })

  it.each(['both', 'acknowledgement-only', 'legacy-only'] as const)(
    'uses the available participant backfill acknowledgement port (%s) and holds evidence until its checkpoint settles [DON-254]',
    async (ports) => {
      const persistence = createDeferred<void>()
      const checkpointWrite = createDeferred<void>()
      const persistTrackingPositionsBulk = vi.fn(async () => {
        await persistence.promise
        return { changedPositionCount: 1, insertedPositionCount: 1, skippedAmbiguousLegacyAdoptionCount: 0, refusedSourceIdentityConflicts: [] }
      })
      const persistTrackingHistoryBatch = vi.fn(async () => {
        await persistence.promise
        return []
      })
      const upsertParticipantBackfillCheckpoint = vi.fn(() => checkpointWrite.promise)
      const notifyParticipantBackfillChange = vi.fn()
      const complete = vi.fn()
      const beginMissionEvidenceObservation = vi.fn((missionId: string) => ({ missionId, complete }))
      const checkpoint = {
        mission_id: 'mission-1', traccar_device_id: '1',
        window_from: '2026-04-06T08:00:00.000Z', window_to: '2026-04-06T10:00:00.000Z',
        reconciled_until: '2026-04-06T08:00:00.000Z', completed: 0,
        updated_at: '2026-04-06T10:00:00.000Z',
      }
      const position = {
        ...SNAPSHOT.positions[0]!, id: 'participant-source-1', device_id: '1',
        timestamp: '2026-04-06T09:00:00.000Z', timestamp_source: 'fix' as const,
      }
      const getBreadcrumbsWithReport = vi.fn().mockResolvedValue({ accepted: [position], rejected: [] })
      let hooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
      const stop = await startTrackingRuntime({
        config: { baseUrl: 'http://synthetic.invalid' },
        createClient: () => ({ getBreadcrumbsWithReport }),
        createPoller: (_client, input) => { hooks = input; return { start: vi.fn(), stop: vi.fn() } },
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() }, writeCache: false,
        missionStore: createMissionStoreStub({
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([checkpoint]),
          upsertParticipantBackfillCheckpoint,
          ...(ports === 'legacy-only' ? {} : { persistTrackingPositionsBulk }),
          ...(ports === 'acknowledgement-only' ? {} : { persistTrackingHistoryBatch }),
        }),
        applySnapshot: vi.fn(), applyStatus: vi.fn(), missionModelEnabled: true,
        beginMissionEvidenceObservation,
        readParticipationScope: () => ({
          includesAt: () => true,
          firstEvidenceTimestampAtOrAfter: (_deviceId, from) => from,
          activeDeviceIdsAt: () => ['1'], operationalDeviceIdsAt: () => ['1'],
          filterSnapshot: (snapshot) => snapshot, filterEvidenceSnapshot: (snapshot) => snapshot,
        }),
        notifyParticipantBackfillChange,
      })
      try {
        await hooks.onSnapshot({ devices: [], positions: [], breadcrumbs: [] })
        await vi.waitFor(() => expect(
          persistTrackingPositionsBulk.mock.calls.length + persistTrackingHistoryBatch.mock.calls.length,
        ).toBe(1))
        const selectedPersist = ports === 'legacy-only' ? persistTrackingHistoryBatch : persistTrackingPositionsBulk
        expect(selectedPersist).toHaveBeenCalledWith({
          mission_id: 'mission-1', checkpoints: [],
          positions: [{
            source_position_id: position.id, device_id: position.device_id,
            lat: position.lat, lon: position.lon, altitude: position.altitude,
            speed: position.speed, battery: position.battery, accuracy: position.accuracy,
            source: position.source, timestamp: position.timestamp, timestamp_source: 'fix',
            data_origin: position.data_origin,
          }],
        })
        expect(ports === 'legacy-only' ? persistTrackingPositionsBulk : persistTrackingHistoryBatch).not.toHaveBeenCalled()
        expect(beginMissionEvidenceObservation).toHaveBeenCalledWith('mission-1')
        expect(upsertParticipantBackfillCheckpoint).not.toHaveBeenCalled()
        expect(complete).not.toHaveBeenCalled()
        let stopped = false
        const stopping = stop().then(() => { stopped = true })
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
        expect(stopped).toBe(false)
        persistence.resolve()
        await vi.waitFor(() => expect(upsertParticipantBackfillCheckpoint).toHaveBeenCalledWith({
          mission_id: 'mission-1', traccar_device_id: '1',
          window_from: checkpoint.window_from, window_to: checkpoint.window_to,
          reconciled_until: checkpoint.window_to, completed: true,
        }))
        expect(stopped).toBe(false)
        expect(complete).not.toHaveBeenCalled()
        expect(notifyParticipantBackfillChange).not.toHaveBeenCalled()
        expect(getBreadcrumbsWithReport.mock.calls[0]?.[3]).toMatchObject({ aborted: false })
        checkpointWrite.resolve()
        await stopping
        expect(stopped).toBe(true)
        expect(complete).toHaveBeenCalledOnce()
        expect(notifyParticipantBackfillChange).not.toHaveBeenCalled()
      } finally {
        persistence.resolve()
        checkpointWrite.resolve()
        await stop()
      }
    },
  )

  it('grandfathers legacy tracking persistence when the mission model flag is off [DON-271]', async () => {
    const upsertDevicesBulk = vi.fn().mockResolvedValue(undefined)
    let pollerHooks: { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => Promise<void> } | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        upsertDevicesBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: false,
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    expect(upsertDevicesBulk.mock.calls[0]?.[0].participant_provenance).toBe('legacy_auto')
  })

  it('persists same-second distinct Traccar positions when their upstream ids differ [DON-233]', async () => {
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const sameSecondBreadcrumbs = [
      {
        ...SNAPSHOT.breadcrumbs[0]!,
        id: 'traccar-9001',
        device_id: '2',
        lat: 52.001,
        lon: -9.701,
        timestamp: '2026-04-06T10:00:05.000Z',
      },
      {
        ...SNAPSHOT.breadcrumbs[0]!,
        id: 'traccar-9002',
        device_id: '2',
        lat: 52.002,
        lon: -9.702,
        timestamp: '2026-04-06T10:00:05.000Z',
      },
    ] satisfies readonly TrackingSnapshot['breadcrumbs'][number][]
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbs: sameSecondBreadcrumbs,
      rawBreadcrumbsForPersistence: sameSecondBreadcrumbs,
      positions: [],
    }, { historyResetKey: 'mission-1' })

    expect(addPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: expect.arrayContaining([
        expect.objectContaining({ source_position_id: 'traccar-9001' }),
        expect.objectContaining({ source_position_id: 'traccar-9002' }),
      ]),
    })
    expect(addPositionsBulk.mock.calls[0]![0].positions).toHaveLength(2)
  })

  it('uses acknowledgement-only tracking persistence instead of returning changed rows', async () => {
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({
      changedPositionCount: SNAPSHOT.positions.length,
      insertedPositionCount: SNAPSHOT.positions.length,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const addPositionsBulk = vi.fn()
    let pollerHooks:
      | { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void> }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    }, { historyResetKey: 'mission-1' })

    expect(persistTrackingPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: expect.arrayContaining([
        expect.objectContaining({ source_position_id: SNAPSHOT.positions[0]!.id }),
      ]),
      checkpoints: [],
    })
    expect(addPositionsBulk).not.toHaveBeenCalled()
  })

  describe('snapshot persistence pieces [DON-313]', () => {
    /** A restart-sized snapshot: 1,000 breadcrumbs the empty key cache has never seen. */
    function createLargeSnapshot(): TrackingSnapshot {
      const template = SNAPSHOT.breadcrumbs[0]!
      const breadcrumbs = Array.from({ length: 1_000 }, (_, index) => ({
        ...template,
        id: `traccar-large-${index}`,
        lat: template.lat + index * 1e-6,
        timestamp: new Date(Date.parse('2026-04-06T08:00:00.000Z') + index * 1_000).toISOString(),
      }))
      return { ...SNAPSHOT, breadcrumbs, rawBreadcrumbsForPersistence: breadcrumbs }
    }

    /** Starts a runtime whose only store write port is the given acknowledgement-only bulk writer. */
    async function startWithBulkWriter(
      persistTrackingPositionsBulk: ReturnType<typeof vi.fn>,
      recordMissionEvidenceLoss?: ReturnType<typeof vi.fn>,
    ) {
      let pollerHooks:
        | { onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void> }
        | undefined
      await startTrackingRuntime({
        config: { baseUrl: 'http://test:8082' },
        createClient: vi.fn().mockReturnValue({}),
        createPoller: vi.fn().mockImplementation((_client, hooks) => {
          pollerHooks = hooks
          return { start: vi.fn(), stop: vi.fn() }
        }),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub({
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          persistTrackingPositionsBulk,
        }),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        writeCache: false,
        ...(recordMissionEvidenceLoss === undefined ? {} : { recordMissionEvidenceLoss }),
      })
      return (snapshot: TrackingSnapshot) => pollerHooks?.onSnapshot(snapshot, { historyResetKey: 'mission-1' })
    }

    it('writes a large unseen snapshot in store calls of at most 256 fixes, in order', async () => {
      const persistTrackingPositionsBulk = vi.fn().mockImplementation(async (input: { positions: readonly unknown[] }) => ({
        changedPositionCount: input.positions.length,
        insertedPositionCount: input.positions.length,
        skippedAmbiguousLegacyAdoptionCount: 0,
        refusedSourceIdentityConflicts: [],
      }))
      const deliver = await startWithBulkWriter(persistTrackingPositionsBulk)
      const snapshot = createLargeSnapshot()

      const expectedIds = [...snapshot.breadcrumbs, ...snapshot.positions].map((position) => position.id)

      await deliver(snapshot)

      const persistedIds = () => persistTrackingPositionsBulk.mock.calls.flatMap(([input]) =>
        (input as { positions: readonly { source_position_id: string }[] }).positions.map(
          (position) => position.source_position_id,
        ))
      await vi.waitFor(() => expect(persistedIds()).toHaveLength(expectedIds.length))
      const calls = persistTrackingPositionsBulk.mock.calls.map(([input]) => input as {
        positions: readonly { source_position_id: string }[]
        checkpoints: readonly unknown[]
      })
      expect(calls.length).toBeGreaterThan(1)
      for (const call of calls) {
        expect(call.positions.length).toBeLessThanOrEqual(256)
        expect(call.checkpoints).toEqual([])
      }
      expect(persistedIds()).toEqual(expectedIds)
    })

    it('caches no fix from a snapshot whose later piece fails, so the next snapshot retries all of it', async () => {
      let call = 0
      const persistTrackingPositionsBulk = vi.fn().mockImplementation(async (input: { positions: readonly unknown[] }) => {
        call += 1
        if (call === 2) throw new Error('disk busy')
        return {
          changedPositionCount: input.positions.length,
          insertedPositionCount: input.positions.length,
          skippedAmbiguousLegacyAdoptionCount: 0,
          refusedSourceIdentityConflicts: [],
        }
      })
      const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
      const deliver = await startWithBulkWriter(persistTrackingPositionsBulk, recordMissionEvidenceLoss)
      const snapshot = createLargeSnapshot()

      const expectedIds = [...snapshot.breadcrumbs, ...snapshot.positions].map((position) => position.id)
      const persistedIds = () => persistTrackingPositionsBulk.mock.calls.flatMap(([input]) =>
        (input as { positions: readonly { source_position_id: string }[] }).positions.map(
          (position) => position.source_position_id,
        ))

      await deliver(snapshot)
      await vi.waitFor(() => expect(persistTrackingPositionsBulk).toHaveBeenCalledTimes(2))
      // The unstored remainder is real evidence loss until a retry lands, exactly as for a failed whole batch.
      await vi.waitFor(() => expect(recordMissionEvidenceLoss).toHaveBeenCalledOnce())
      persistTrackingPositionsBulk.mockClear()
      await deliver(snapshot)

      await vi.waitFor(() => expect(persistedIds()).toHaveLength(expectedIds.length))
      expect(persistedIds()).toEqual(expectedIds)
    })
  })

  it('forwards a sourced fix to storage when only its exact legacy fallback is cached [DON-260]', async () => {
    const addPositionsBulk = vi.fn().mockResolvedValue([])
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
        }
      | undefined
    const sourceFix = {
      ...SNAPSHOT.breadcrumbs[0]!,
      id: 'traccar-position-1',
      device_id: '2',
      lat: 52.0599,
      lon: -9.5045,
      timestamp: '2026-07-28T10:00:00.000Z',
    }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn(),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listRecentPositions: vi.fn().mockResolvedValue([
          {
            id: 'local-legacy-row',
            source_position_id: null,
            device_id: sourceFix.device_id,
            lat: sourceFix.lat,
            lon: sourceFix.lon,
            timestamp: sourceFix.timestamp,
            data_origin: 'live',
          },
        ]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      positions: [],
      breadcrumbs: [sourceFix],
      rawBreadcrumbsForPersistence: [sourceFix],
    }, { historyResetKey: 'mission-1' })

    expect(addPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: [
        expect.objectContaining({
          source_position_id: 'traccar-position-1',
        }),
      ],
    })
  })

  it('does not let a queued snapshot cross into a different active mission [DON-260]', async () => {
    const addPositionsBulk = vi.fn().mockResolvedValue([])
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const getActiveMission = vi.fn().mockResolvedValue({ id: 'mission-b' })
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context: { readonly historyResetKey: string | null },
          ) => void | Promise<void>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission,
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordMissionEvidenceLoss,
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-a' })

    expect(getActiveMission).toHaveBeenCalled()
    expect(addPositionsBulk).not.toHaveBeenCalled()
    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-a',
      'mission_persistence_failed',
    )
  })

  it('keeps a post-cutoff current fix live without admitting it to mission evidence', async () => {
    setActiveMission()
    const addPositionsBulk = vi.fn().mockResolvedValue([])
    const applySnapshot = vi.fn()
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context: {
              readonly historyResetKey: string | null
              readonly missionEvidenceId: string | null
            },
          ) => void | Promise<void>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        addPositionsBulk,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: null,
    })

    expect(applySnapshot).toHaveBeenCalled()
    expect(addPositionsBulk).not.toHaveBeenCalled()
  })

  it('serializes persistence across replacement runtimes so an older fix cannot win last [DON-260]', async () => {
    let releaseOlderWrite: (() => void) | null = null
    let sharedAddPositionsBulk: ReturnType<typeof vi.fn> | undefined
    const olderWriteStarted = new Promise<void>((resolve) => {
      const addPositionsBulk = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((writeResolve) => {
              releaseOlderWrite = writeResolve
              resolve()
            }),
        )
        .mockResolvedValue(undefined)
      sharedAddPositionsBulk = addPositionsBulk
    })
    let olderHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context: { readonly historyResetKey: string | null },
          ) => void | Promise<void>
        }
      | undefined
    let replacementHooks: typeof olderHooks
    const missionStore = createMissionStoreStub({
      getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
      listRecentPositions: vi.fn().mockResolvedValue([]),
      addPositionsBulk: (...args) => sharedAddPositionsBulk?.(...args),
    })

    const stopOlder = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        olderHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore,
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })

    const olderFix = {
      ...SNAPSHOT.breadcrumbs[0]!,
      id: 'source-1',
      lat: 52.1,
    }
    const olderPersistence = olderHooks?.onSnapshot(
      {
        ...SNAPSHOT,
        devices: [],
        positions: [],
        breadcrumbs: [olderFix],
        rawBreadcrumbsForPersistence: [olderFix],
      },
      { historyResetKey: 'mission-1' },
    )
    await olderWriteStarted
    stopOlder()

    const stopReplacement = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        replacementHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore,
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })
    const correctedFix = { ...olderFix, lat: 52.2 }
    const replacementPersistence = replacementHooks?.onSnapshot(
      {
        ...SNAPSHOT,
        devices: [],
        positions: [],
        breadcrumbs: [correctedFix],
        rawBreadcrumbsForPersistence: [correctedFix],
      },
      { historyResetKey: 'mission-1' },
    )

    for (let flush = 0; flush < 10; flush += 1) {
      await Promise.resolve()
    }
    expect(sharedAddPositionsBulk).toHaveBeenCalledTimes(1)
    releaseOlderWrite?.()
    await Promise.all([olderPersistence, replacementPersistence])
    expect(sharedAddPositionsBulk).toHaveBeenCalledTimes(2)
    expect(sharedAddPositionsBulk).toHaveBeenLastCalledWith({
      mission_id: 'mission-1',
      positions: [expect.objectContaining({ source_position_id: 'source-1', lat: 52.2 })],
    })
    stopReplacement()
  })

  it('records one status breadcrumb for a history catch-up whose device list shrinks [DON-321]', async () => {
    // Box run 5c (2 Oct 2026): 20 identical-looking tracking_status_changed
    // rows in 11 s pushed the share to 74%. The warning named the devices
    // still reconciling; each one finishing changed the text, so each counted
    // as new, while the breadcrumb logged only hasWarning.
    const recordDiagnosticEvent = vi.fn().mockResolvedValue(undefined)
    let pollerHooks: { onStatusChange: (status: TrackingConnectionStatus) => void } | undefined
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json') },
      missionStore: createMissionStoreStub(),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordDiagnosticEvent,
    })
    const online: TrackingConnectionStatus = {
      mode: 'online', consecutiveFailures: 0, recovered: false,
      lastSuccessAt: '2026-10-02T10:00:48.000Z', warning: null,
    }
    const statusEvents = () => recordDiagnosticEvent.mock.calls
      .filter(([event]) => event.event === 'tracking_status_changed').map(([event]) => event)
    const names = Array.from({ length: 20 }, (_, index) => index === 4 ? 'Radio; current fixes remain live. CONNECTION RESTORED' : `Walker ${index + 1}`)

    for (let done = 0; done < names.length; done += 1) {
      pollerHooks?.onStatusChange({
        ...online,
        warning: `Breadcrumb history is reconciling for ${names.slice(done).join(', ')}; current fixes remain live.`,
        warningCodes: ['history_reconciling'],
      })
    }
    expect(statusEvents()).toHaveLength(1)
    // The breadcrumb says which problem it is, without naming anyone.
    expect(statusEvents()[0]?.fields).toMatchObject({
      hasWarning: true,
      warning: 'history_reconciling',
    })
    expect(JSON.stringify(statusEvents())).not.toContain('Walker')

    // A different problem is still new, as is the warning clearing.
    pollerHooks?.onStatusChange({ ...online, warning: 'Breadcrumb history incomplete for Walker 3; retrying while current fixes remain live.', warningCodes: ['history_incomplete'] })
    pollerHooks?.onStatusChange(online)
    expect(statusEvents()).toHaveLength(3)
    expect(statusEvents()[2]?.fields).toMatchObject({ hasWarning: false })
    expect(statusEvents()[2]?.fields).not.toHaveProperty('warning')
  })

  it('records a tracking status or snapshot breadcrumb only when it says something new [DON-321]', async () => {
    const recordDiagnosticEvent = vi.fn().mockResolvedValue(undefined)
    let nowMs = Date.parse('2026-10-01T16:00:00.000Z')
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordDiagnosticEvent,
      now: () => new Date(nowMs),
    })
    const online: TrackingConnectionStatus = {
      mode: 'online', consecutiveFailures: 0, recovered: false,
      lastSuccessAt: '2026-10-01T16:00:00.000Z', warning: null,
    }
    const eventsNamed = (name: string) =>
      recordDiagnosticEvent.mock.calls.filter(([event]) => event.event === name)

    // Eamonn's 13.5 report: three identical online updates per 15 s poll.
    for (let poll = 0; poll < 10; poll += 1) {
      pollerHooks?.onStatusChange({ ...online, lastSuccessAt: new Date(nowMs + poll * 15_000).toISOString() })
    }
    expect(eventsNamed('tracking_status_changed')).toHaveLength(1)
    pollerHooks?.onStatusChange({ ...online, mode: 'offline', consecutiveFailures: 1, warning: 'down' })
    pollerHooks?.onStatusChange(online)
    expect(eventsNamed('tracking_status_changed')).toHaveLength(3)
    expect(eventsNamed('tracking_status_changed')[1]?.[0].fields).toMatchObject({ repeatsSuppressed: 9 })

    // Warning text changing while a warning stays shown is a new problem.
    pollerHooks?.onStatusChange({ ...online, warning: 'Loading breadcrumb history', warningCodes: ['history_loading'] })
    pollerHooks?.onStatusChange({ ...online, warning: 'BREADCRUMB HISTORY REFRESH FAILED', warningCodes: ['history_refresh_failed'] })
    expect(eventsNamed('tracking_status_changed')).toHaveLength(5)
    pollerHooks?.onStatusChange(online)
    // A long outage: failures 1..100 give breadcrumbs at 1, 2, 4, 8, 16, 32, 64.
    const beforeOutage = eventsNamed('tracking_status_changed').length
    for (let failures = 1; failures <= 100; failures += 1) {
      pollerHooks?.onStatusChange({ ...online, mode: 'offline', consecutiveFailures: failures, warning: 'down' })
    }
    expect(eventsNamed('tracking_status_changed').length - beforeOutage).toBe(7)
    pollerHooks?.onStatusChange({ ...online, recovered: true })
    expect(eventsNamed('tracking_status_changed').at(-1)?.[0].fields).toMatchObject({ recovered: true, repeatsSuppressed: 36 })

    for (let poll = 0; poll < 5; poll += 1) await pollerHooks?.onSnapshot(SNAPSHOT)
    expect(eventsNamed('tracking_snapshot_applied')).toHaveLength(1)
    await pollerHooks?.onSnapshot({ ...SNAPSHOT, positions: [] })
    expect(eventsNamed('tracking_snapshot_applied')).toHaveLength(2)
    expect(eventsNamed('tracking_snapshot_applied')[1]?.[0].fields).toMatchObject({ repeatsSuppressed: 4 })
    // Only the growing breadcrumb count changed: no new breadcrumb.
    await pollerHooks?.onSnapshot({ ...SNAPSHOT, positions: [], breadcrumbs: [...SNAPSHOT.breadcrumbs, ...SNAPSHOT.breadcrumbs] })
    expect(eventsNamed('tracking_snapshot_applied')).toHaveLength(2)
    nowMs += 10 * 60_000
    await pollerHooks?.onSnapshot({ ...SNAPSHOT, positions: [] })
    expect(eventsNamed('tracking_snapshot_applied')).toHaveLength(3)
    // A clock moved backwards does not stall the heartbeat.
    nowMs -= 60 * 60_000
    await pollerHooks?.onSnapshot({ ...SNAPSHOT, positions: [] })
    expect(eventsNamed('tracking_snapshot_applied')).toHaveLength(4)
  })

  it('records diagnostic breadcrumbs for tracking status and snapshot summaries [DON-226]', async () => {
    const recordDiagnosticEvent = vi.fn().mockResolvedValue(undefined)
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordDiagnosticEvent,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    pollerHooks?.onStatusChange({
      mode: 'offline',
      consecutiveFailures: 2,
      recovered: false,
      lastSuccessAt: null,
      warning: 'Tracking feed unavailable.',
    })
    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbMetadata: {
        totalObserved: 100,
        totalRetained: 40,
        deviceBudgets: [
          {
            deviceId: '2',
            retained: 40,
            total: 100,
            firstTimestamp: '2026-04-06T09:00:00.000Z',
            lastTimestamp: '2026-04-06T10:30:00.000Z',
            truncated: true,
          },
        ],
      },
    })

    expect(recordDiagnosticEvent).toHaveBeenCalledWith({
      level: 'warn',
      category: 'tracking',
      event: 'tracking_status_changed',
      fields: {
        mode: 'offline',
        consecutiveFailures: 2,
        recovered: false,
        hasWarning: true,
        warning: 'unclassified',
        warningDigest: expect.stringMatching(/^[0-9a-f]{8}$/u),
      },
    })
    expect(recordDiagnosticEvent).toHaveBeenCalledWith({
      level: 'info',
      category: 'tracking',
      event: 'tracking_snapshot_applied',
      fields: {
        deviceCount: SNAPSHOT.devices.length,
        currentPositionCount: SNAPSHOT.positions.length,
        breadcrumbCount: SNAPSHOT.breadcrumbs.length,
        retainedBreadcrumbCount: 40,
        observedBreadcrumbCount: 100,
        truncatedDeviceCount: 1,
        degradedGeometryDeviceCount: 0,
        maximumGeometryErrorBoundMetres: 0,
      },
    })
  })

  it('revalidates sourced fixes for corrections without reading stored history [audit P7]', async () => {
    const listPositions = vi.fn().mockResolvedValue([
      {
        source_position_id: SNAPSHOT.positions[0].id,
        device_id: SNAPSHOT.positions[0].device_id,
        timestamp: SNAPSHOT.positions[0].timestamp,
      },
    ])
    const addPosition = vi.fn().mockResolvedValue(undefined)
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions,
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })
    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })

    expect(listPositions).not.toHaveBeenCalled()
    expect(addPosition).toHaveBeenCalledTimes(8)
  })

  it('forwards a changed sourced fix even when its identity was already persisted [DON-260]', async () => {
    const addPositionsBulk = vi.fn().mockResolvedValue([])
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
        }
      | undefined
    const original = SNAPSHOT.positions[0]!
    const corrected = { ...original, lat: original.lat + 0.01 }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listRecentPositions: vi.fn().mockResolvedValue([
          {
            source_position_id: original.id,
            device_id: original.device_id,
            lat: original.lat,
            lon: original.lon,
            timestamp: original.timestamp,
          },
        ]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbs: [],
      positions: [corrected],
    }, { historyResetKey: 'mission-1' })

    expect(addPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: [
        expect.objectContaining({
          source_position_id: original.id,
          lat: corrected.lat,
        }),
      ],
    })
  })

  it('does not rewrite the tracking cache when the published snapshot payload is unchanged [DON-235]', async () => {
    const cacheWrite = vi.fn().mockResolvedValue('/tmp/tracking-cache.json')
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: cacheWrite,
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot(SNAPSHOT)
    await pollerHooks?.onSnapshot(SNAPSHOT)

    expect(cacheWrite).toHaveBeenCalledTimes(1)
  })

  it('provides persisted mission positions as initial poller breadcrumbs', async () => {
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
          getInitialBreadcrumbs: () => Promise<readonly TrackingSnapshot['breadcrumbs'][number][]>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([
          {
            id: 'pos-1',
            device_id: '1',
            lat: 52.01,
            lon: -9.01,
            altitude: null,
            speed: null,
            battery: null,
            accuracy: null,
            source: 'traccar',
            timestamp: '2026-04-06T10:05:00.000Z',
            timestamp_source: 'fix',
            data_origin: 'live',
          },
          {
            id: 'pos-2',
            device_id: '2',
            lat: 52.02,
            lon: -9.02,
            altitude: null,
            speed: null,
            battery: null,
            accuracy: null,
            source: 'traccar',
            timestamp: '2026-04-06T10:03:00.000Z',
            timestamp_source: 'fix',
            data_origin: 'cache',
          },
        ]),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await expect(
      pollerHooks?.getInitialBreadcrumbs(),
    ).resolves.toEqual([
      expect.objectContaining({
        id: '',
        device_id: '1',
        lat: 52.01,
        lon: -9.01,
        timestamp: '2026-04-06T10:05:00.000Z',
        data_origin: 'live',
      }),
      expect.objectContaining({
        id: '',
        device_id: '2',
        lat: 52.02,
        lon: -9.02,
        timestamp: '2026-04-06T10:03:00.000Z',
        data_origin: 'cache',
      }),
    ])
  })

  it('provides persisted initial-history checkpoints to the poller', async () => {
    let pollerHooks:
      | {
          getInitialHistoryCheckpoints: () => Promise<Readonly<Record<string, {
            readonly historyFrom: string
            readonly reconciledUntil: string
          }>>>
        }
      | undefined
    const listTrackingHistoryCheckpoints = vi.fn().mockResolvedValue([
      {
        mission_id: 'mission-1',
        device_id: '1',
        history_from: '2026-04-06T00:00:00.000Z',
        reconciled_until: '2026-04-06T04:00:00.000Z',
      },
    ])

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listTrackingHistoryCheckpoints,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialHistoryCheckpoints()).resolves.toEqual({
      '1': {
        historyFrom: '2026-04-06T00:00:00.000Z',
        reconciledUntil: '2026-04-06T04:00:00.000Z',
      },
    })
    expect(listTrackingHistoryCheckpoints).toHaveBeenCalledWith('mission-1')
  })

  it('reloads canonical breadcrumbs from mission storage after catch-up', async () => {
    let pollerHooks:
      | {
          getCanonicalBreadcrumbs: (expectedMissionId: string) => Promise<{
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
            readonly totalObservedByDevice: Readonly<Record<string, number>>
          }>
        }
      | undefined
    const listBreadcrumbPositions = vi.fn().mockResolvedValue({
      positions: [{
        source_position_id: 'source-1',
        device_id: '1',
        lat: 52.01,
        lon: -9.01,
        timestamp: '2026-04-06T02:00:00.000Z',
        timestamp_source: 'fix',
        data_origin: 'live',
      }],
      deviceTotals: [{ device_id: '1', total: 7_200 }],
      deviceSelections: [{
        device_id: '1',
        geometryErrorBoundMetres: 20,
        targetGeometryErrorSatisfied: true,
      }],
    })

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(
      pollerHooks?.getCanonicalBreadcrumbs('mission-1'),
    ).resolves.toEqual(expect.objectContaining({
      positions: [expect.objectContaining({ id: 'source-1' })],
      totalObservedByDevice: { '1': 7_200 },
      selectionMetadataByDevice: {
        '1': {
          geometryErrorBoundMetres: 20,
          targetGeometryErrorSatisfied: true,
        },
      },
    }))
    expect(listBreadcrumbPositions).toHaveBeenCalledWith(
      'mission-1',
      5_000,
      expect.stringMatching(/^tracking-breadcrumb-[a-f0-9]{32}-\d+-1$/u),
    )
  })

  it.each([false, true])('publishes mission-bound terminal history state (failure=%s)', async (failed) => {
    let hooks!: { getCanonicalBreadcrumbs: (missionId: string) => Promise<unknown>; onStatusChange: (status: TrackingConnectionStatus) => void }
    let reportProgress!: (value: { receivedPositions: number; totalPositions: number }) => void
    let complete!: () => void
    const pending = new Promise<{ positions: never[]; deviceTotals: never[] }>((resolve, reject) => {
      complete = () => failed ? reject(new Error('Storage read failed')) : resolve({ positions: [], deviceTotals: [] })
    })
    let completeNext!: () => void
    const nextPending = new Promise<{ positions: never[]; deviceTotals: never[] }>((resolve) => {
      completeNext = () => resolve({ positions: [], deviceTotals: [] })
    })
    const listBreadcrumbPositions = vi.fn().mockReturnValueOnce(pending).mockReturnValueOnce(nextPending)
    const applyStatus = vi.fn()
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, value) => { hooks = value; return { start: vi.fn(), stop: vi.fn() } }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({ getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions,
        subscribeBreadcrumbQueryProgress: vi.fn((_id, listener) => { reportProgress = listener; return vi.fn() }),
      }), applySnapshot: vi.fn(), applyStatus,
    })
    hooks.onStatusChange({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
    const query = hooks.getCanonicalBreadcrumbs('mission-1')
    const settled = failed ? expect(query).rejects.toThrow('Storage read failed') : expect(query).resolves.toBeDefined()
    await vi.waitFor(() => expect(reportProgress).toBeDefined())
    reportProgress({ receivedPositions: 0, totalPositions: 0 })
    complete()
    await settled
    expect(applyStatus.mock.lastCall?.[0]).toMatchObject({ warning: null, savedHistoryTransfer: {
      missionId: 'mission-1', state: failed ? 'failed' : 'complete',
    } })
    const nextQuery = hooks.getCanonicalBreadcrumbs('mission-1')
    await vi.waitFor(() => expect(listBreadcrumbPositions).toHaveBeenCalledTimes(2))
    try {
      expect(applyStatus.mock.lastCall?.[0].savedHistoryTransfer).toMatchObject({ missionId: 'mission-1', state: 'loading' })
    } finally {
      completeNext()
      await nextQuery
    }
    await stop()
  })

  it('keeps current tracking status live while showing incomplete saved-history transfer progress', async () => {
    let hooks: { getCanonicalBreadcrumbs: (missionId: string, signal?: AbortSignal) => Promise<unknown>
      onStatusChange: (status: TrackingConnectionStatus) => void } | undefined
    let reportProgress: ((value: { receivedPositions: number; totalPositions: number }) => void) | undefined
    let finishQuery!: (value: { positions: never[]; deviceTotals: never[] }) => void
    const pending = new Promise<{ positions: never[]; deviceTotals: never[] }>((resolve) => { finishQuery = resolve })
    const unsubscribe = vi.fn()
    const applyStatus = vi.fn()
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, value) => { hooks = value; return { start: vi.fn(), stop: vi.fn() } }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({ getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions: vi.fn(() => pending),
        subscribeBreadcrumbQueryProgress: vi.fn((_id, listener) => { reportProgress = listener; return unsubscribe }),
      }),
      applySnapshot: vi.fn(), applyStatus,
    })
    hooks!.onStatusChange({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
    const controller = new AbortController()
    const query = hooks!.getCanonicalBreadcrumbs('mission-1', controller.signal)
    await vi.waitFor(() => expect(reportProgress).toBeDefined())
    reportProgress!({ receivedPositions: 64, totalPositions: 100 })
    expect(applyStatus).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'online', warning: null,
      savedHistoryTransfer: { missionId: 'mission-1', state: 'loading', receivedPositions: 64, totalPositions: 100 } }))
    controller.abort()
    const rejected = expect(query).rejects.toMatchObject({ name: 'AbortError' })
    const calls = applyStatus.mock.calls.length
    reportProgress!({ receivedPositions: 100, totalPositions: 100 })
    expect(applyStatus).toHaveBeenCalledTimes(calls)
    finishQuery({ positions: [], deviceTotals: [] })
    await rejected
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(applyStatus.mock.lastCall?.[0].warning).toBeNull()
  })

  it('does not publish late history progress or cleanup from a superseded runtime', async () => {
    let hooks: { getCanonicalBreadcrumbs: (missionId: string, signal?: AbortSignal) => Promise<unknown>
      onStatusChange: (status: TrackingConnectionStatus) => void } | undefined
    let reportProgress: ((value: { receivedPositions: number; totalPositions: number }) => void) | undefined
    let finishQuery!: (value: { positions: never[]; deviceTotals: never[] }) => void
    const pending = new Promise<{ positions: never[]; deviceTotals: never[] }>((resolve) => { finishQuery = resolve })
    const applyStatus = vi.fn()
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, value) => { hooks = value; return { start: vi.fn(), stop: vi.fn() } }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({ getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions: vi.fn(() => pending),
        subscribeBreadcrumbQueryProgress: vi.fn((_id, listener) => { reportProgress = listener; return vi.fn() }),
      }),
      applySnapshot: vi.fn(), applyStatus,
    })
    hooks!.onStatusChange({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
    const controller = new AbortController()
    const query = hooks!.getCanonicalBreadcrumbs('mission-1', controller.signal)
    await vi.waitFor(() => expect(reportProgress).toBeDefined())
    reportProgress!({ receivedPositions: 32, totalPositions: 100 })
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' }, createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockReturnValue({ start: vi.fn(), stop: vi.fn() }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub(), applySnapshot: vi.fn(), applyStatus,
    })
    expect(applyStatus.mock.lastCall?.[0].savedHistoryTransfer).toBeUndefined()
    applyStatus.mockClear()
    reportProgress!({ receivedPositions: 64, totalPositions: 100 })
    const lateProgressCalls = applyStatus.mock.calls.length
    applyStatus.mockClear()
    controller.abort()
    const rejected = expect(query).rejects.toMatchObject({ name: 'AbortError' })
    finishQuery({ positions: [], deviceTotals: [] })
    await rejected
    expect({ lateProgressCalls, lateCleanupCalls: applyStatus.mock.calls.length })
      .toEqual({ lateProgressCalls: 0, lateCleanupCalls: 0 })
  })

  it('cancels and drains stale canonical storage work before starting the replacement', async () => {
    let pollerHooks:
      | {
          getCanonicalBreadcrumbs: (
            expectedMissionId: string,
            signal?: AbortSignal,
          ) => Promise<unknown>
        }
      | undefined
    let rejectFirstQuery: (error: Error) => void = () => undefined
    const firstQuery = new Promise((_resolve, reject) => {
      rejectFirstQuery = reject
    })
    const listBreadcrumbPositions = vi.fn()
      .mockReturnValueOnce(firstQuery)
      .mockResolvedValue({ positions: [], deviceTotals: [], deviceSelections: [] })
    const cancelBreadcrumbQuery = vi.fn().mockImplementation(async () => {
      rejectFirstQuery(new Error('Error invoking remote method: worker cancelled'))
      return true
    })
    const activeMissionId = { current: 'mission-a' }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockImplementation(
          () => Promise.resolve({ id: activeMissionId.current }),
        ),
        listBreadcrumbPositions,
        cancelBreadcrumbQuery,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    const missionAController = new AbortController()
    const missionAQuery = pollerHooks?.getCanonicalBreadcrumbs(
      'mission-a',
      missionAController.signal,
    )
    await vi.waitFor(() => expect(listBreadcrumbPositions).toHaveBeenCalledOnce())
    missionAController.abort()
    activeMissionId.current = 'mission-b'
    const missionBQuery = pollerHooks?.getCanonicalBreadcrumbs(
      'mission-b',
      new AbortController().signal,
    )

    const requestId = listBreadcrumbPositions.mock.calls[0]?.[2]
    expect(requestId).toMatch(/^tracking-breadcrumb-[a-f0-9]{32}-\d+-1$/u)
    expect(listBreadcrumbPositions).toHaveBeenCalledWith('mission-a', 5_000, requestId)
    expect(cancelBreadcrumbQuery).toHaveBeenCalledWith(requestId)
    expect(listBreadcrumbPositions).toHaveBeenCalledTimes(1)

    await expect(missionAQuery).rejects.toMatchObject({ name: 'AbortError' })
    await expect(missionBQuery).resolves.toEqual(
      expect.objectContaining({ positions: [] }),
    )
    expect(listBreadcrumbPositions).toHaveBeenCalledTimes(2)
  })

  it('cancels and drains a stale restart seed before loading the replacement mission', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: (
            signal?: AbortSignal,
          ) => Promise<readonly TrackingSnapshot['breadcrumbs'][number][]>
        }
      | undefined
    let rejectFirstQuery: (error: Error) => void = () => undefined
    const firstQuery = new Promise((_resolve, reject) => {
      rejectFirstQuery = reject
    })
    const listBreadcrumbPositions = vi.fn()
      .mockReturnValueOnce(firstQuery)
      .mockResolvedValue({ positions: [], deviceTotals: [], deviceSelections: [] })
    const cancelBreadcrumbQuery = vi.fn().mockImplementation(async () => {
      rejectFirstQuery(new Error('Error invoking remote method: worker cancelled'))
      return true
    })
    const activeMissionId = { current: 'mission-a' }

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockImplementation(
          () => Promise.resolve({ id: activeMissionId.current }),
        ),
        listBreadcrumbPositions,
        cancelBreadcrumbQuery,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    const missionAController = new AbortController()
    const missionASeed = pollerHooks?.getInitialBreadcrumbs(
      missionAController.signal,
    )
    await vi.waitFor(() => expect(listBreadcrumbPositions).toHaveBeenCalledOnce())
    missionAController.abort()
    activeMissionId.current = 'mission-b'
    const missionBSeed = pollerHooks?.getInitialBreadcrumbs(
      new AbortController().signal,
    )

    const requestId = listBreadcrumbPositions.mock.calls[0]?.[2]
    expect(requestId).toMatch(/^tracking-breadcrumb-[a-f0-9]{32}-\d+-1$/u)
    expect(cancelBreadcrumbQuery).toHaveBeenCalledWith(requestId)
    expect(listBreadcrumbPositions).toHaveBeenCalledTimes(1)
    await expect(missionASeed).rejects.toMatchObject({ name: 'AbortError' })
    await expect(missionBSeed).resolves.toEqual([])
    expect(listBreadcrumbPositions).toHaveBeenCalledTimes(2)
  })

  it('does not canonicalize from a fallback store that only retains a capped history window', async () => {
    let pollerHooks:
      | {
          getCanonicalBreadcrumbs?: (expectedMissionId: string) => Promise<unknown>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listRecentPositions: vi.fn().mockResolvedValue([]),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    expect(pollerHooks?.getCanonicalBreadcrumbs).toBeUndefined()
  })

  it('filters initial and anti-entropy history at fix time before mission persistence', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (
            input: TrackingHistoryChunkPersistenceInput,
          ) => Promise<TrackingHistoryChunkPersistenceResult>
        }
      | undefined
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({
      changedPositionCount: 1,
      insertedPositionCount: 1,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const scope = createParticipationScope({
      participants: [{
        id: 'participant-window', mission_id: 'mission-1', kind: 'device',
        traccar_device_id: '1', mission_team_id: null, traccar_group_id: null,
        team_name: null, provenance: 'explicit',
        effective_from: '2026-04-06T10:00:00.000Z',
        added_at: '2026-04-06T10:00:00.000Z', added_by: 'Coordinator',
        removed_at: '2026-04-06T11:00:00.000Z', removed_by: 'Coordinator',
      }],
      membershipEvents: [],
    })
    const historyPositions = [
      { ...SNAPSHOT.breadcrumbs[0]!, id: 'pre-effective', device_id: '1', timestamp: '2026-04-06T09:30:00.000Z' },
      { ...SNAPSHOT.breadcrumbs[0]!, id: 'in-window', device_id: '1', timestamp: '2026-04-06T10:30:00.000Z' },
      { ...SNAPSHOT.breadcrumbs[0]!, id: 'post-removal', device_id: '1', timestamp: '2026-04-06T11:30:00.000Z' },
    ]

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      missionModelEnabled: true,
      readParticipationScope: () => scope,
      readParticipationScopeStatus: () => 'ready',
    })

    const baseInput = {
      expectedMissionId: 'mission-1',
      deviceId: '1',
      historyFrom: '2026-04-06T08:00:00.000Z',
      reconciledUntil: '2026-04-06T12:00:00.000Z',
      positions: historyPositions,
    } as const
    const initial = await pollerHooks?.persistHistoryChunk({ ...baseInput, phase: 'initial' })
    const antiEntropy = await pollerHooks?.persistHistoryChunk({ ...baseInput, phase: 'anti_entropy' })
    // Only the observation sent and kept may be held for the live trail; the
    // two outside the participation window were never sent [DON-338 round 10].
    expect(initial?.keptPositions).toEqual([historyPositions[1]])
    expect(initial?.keptPositions[0]).toBe(historyPositions[1])
    expect(antiEntropy?.keptPositions[0]).toBe(historyPositions[1])
    expect(antiEntropy?.keptPositions).toHaveLength(1)

    expect(persistTrackingPositionsBulk).toHaveBeenNthCalledWith(1, {
      mission_id: 'mission-1',
      positions: [expect.objectContaining({ source_position_id: 'in-window' })],
      checkpoints: [{
        device_id: '1',
        history_from: '2026-04-06T10:00:00.000Z',
        reconciled_until: '2026-04-06T12:00:00.000Z',
      }],
    })
    expect(persistTrackingPositionsBulk).toHaveBeenNthCalledWith(2, {
      mission_id: 'mission-1',
      positions: [expect.objectContaining({ source_position_id: 'in-window' })],
      checkpoints: [{ device_id: '1', history_from: '2026-04-06T10:00:00.000Z', reconciled_until: '2026-04-06T12:00:00.000Z' }],
    })
  })

  it('atomically persists an empty initial-history chunk before acknowledging it', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (input: {
            readonly phase: 'initial' | 'anti_entropy'
            readonly expectedMissionId: string | null
            readonly deviceId: string
            readonly historyFrom: string
            readonly reconciledUntil: string
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
          }) => Promise<void>
        }
      | undefined
    const persistTrackingHistoryBatch = vi.fn().mockResolvedValue(undefined)

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.persistHistoryChunk({
      phase: 'initial',
      expectedMissionId: 'mission-1',
      deviceId: '1',
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [],
    })).resolves.toEqual({ changed: false, keptPositions: [] })

    expect(persistTrackingHistoryBatch).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: [],
      checkpoints: [{
        device_id: '1',
        history_from: '2026-04-06T00:00:00.000Z',
        reconciled_until: '2026-04-06T02:00:00.000Z',
      }],
    })
  })

  it('uses the acknowledgement-only tracking contract for atomic history checkpoints', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (input: {
            readonly phase: 'initial' | 'anti_entropy'
            readonly expectedMissionId: string | null
            readonly deviceId: string
            readonly historyFrom: string
            readonly reconciledUntil: string
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
          }) => Promise<{ readonly changed: boolean }>
        }
      | undefined
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({
      changedPositionCount: 1,
      insertedPositionCount: 1,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const persistTrackingHistoryBatch = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    const position = SNAPSHOT.breadcrumbs[0]!
    await expect(pollerHooks?.persistHistoryChunk({
      phase: 'initial',
      expectedMissionId: 'mission-1',
      deviceId: position.device_id,
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [position],
    })).resolves.toEqual({ changed: true, keptPositions: [position] })

    expect(persistTrackingPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: [expect.objectContaining({ source_position_id: position.id })],
      checkpoints: [{
        device_id: position.device_id,
        history_from: '2026-04-06T00:00:00.000Z',
        reconciled_until: '2026-04-06T02:00:00.000Z',
      }],
    })
    expect(persistTrackingHistoryBatch).not.toHaveBeenCalled()
  })

  it('persists a successful initial-history wave in one atomic checkpoint transaction', async () => {
    let pollerHooks:
      | {
          persistHistoryChunks?: (
            inputs: readonly TrackingHistoryChunkPersistenceInput[],
          ) => Promise<void>
        }
      | undefined
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({
      changedPositionCount: 1,
      insertedPositionCount: 1,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const persistTrackingHistoryBatch = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    const position = SNAPSHOT.breadcrumbs[0]!
    const inputs: readonly TrackingHistoryChunkPersistenceInput[] = [
      {
        phase: 'initial',
        expectedMissionId: 'mission-1',
        deviceId: position.device_id,
        historyFrom: '2026-04-06T00:00:00.000Z',
        reconciledUntil: '2026-04-06T02:00:00.000Z',
        positions: [position],
      },
      {
        phase: 'initial',
        expectedMissionId: 'mission-1',
        deviceId: '2',
        historyFrom: '2026-04-06T00:00:00.000Z',
        reconciledUntil: '2026-04-06T02:00:00.000Z',
        positions: [],
      },
    ]

    expect(pollerHooks?.persistHistoryChunks).toBeTypeOf('function')
    await expect(pollerHooks?.persistHistoryChunks?.(inputs)).resolves.toEqual({ keptPositions: [position] })

    expect(persistTrackingPositionsBulk).toHaveBeenCalledOnce()
    expect(persistTrackingPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: [expect.objectContaining({ source_position_id: position.id })],
      checkpoints: [
        {
          device_id: position.device_id,
          history_from: '2026-04-06T00:00:00.000Z',
          reconciled_until: '2026-04-06T02:00:00.000Z',
        },
        {
          device_id: '2',
          history_from: '2026-04-06T00:00:00.000Z',
          reconciled_until: '2026-04-06T02:00:00.000Z',
        },
      ],
    })
    expect(persistTrackingHistoryBatch).not.toHaveBeenCalled()
  })

  it('persists current evidence between history groups and drains both groups before runtime stop [DON-254]', async () => {
    useMissionStore.setState({ phase: 'active', currentMission: {
      id: 'mission-1', name: 'Original mission', status: 'active', start_time: '2026-04-06T00:00:00.000Z',
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    } })
    let hooks!: Parameters<Parameters<typeof startTrackingRuntime>[0]['createPoller']>[1]
    const firstGroup = createDeferred<void>()
    const secondGroup = createDeferred<void>()
    const producer = createDeferred<void>()
    const unregister = vi.fn()
    const durableOrder: string[] = []
    const persistedMissions: string[] = []
    let historyCalls = 0
    const persistTrackingPositionsBulk = vi.fn(async (input: { mission_id: string; checkpoints?: readonly unknown[] }) => {
      persistedMissions.push(input.mission_id)
      if ((input.checkpoints?.length ?? 0) === 0) {
        durableOrder.push('current')
        return { changedPositionCount: 1, insertedPositionCount: 1, skippedAmbiguousLegacyAdoptionCount: 0, refusedSourceIdentityConflicts: [] }
      }
      const group = ++historyCalls
      await (group === 1 ? firstGroup.promise : secondGroup.promise)
      durableOrder.push(`history-${group}`)
      return { changedPositionCount: 1, insertedPositionCount: 1, skippedAmbiguousLegacyAdoptionCount: 0, refusedSourceIdentityConflicts: [] }
    })
    const stopPoller = vi.fn(() => producer.promise)
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://synthetic.invalid' }, createClient: () => ({}),
      createPoller: (_client, input) => { hooks = input; return { start: vi.fn(), stop: stopPoller } },
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() }, writeCache: false,
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
      }),
      applySnapshot: vi.fn(), applyStatus: vi.fn(),
      registerMissionEvidenceSettler: () => unregister,
    })
    const position = SNAPSHOT.breadcrumbs[0]!
    const groups: readonly TrackingHistoryChunkPersistenceInput[][] = [0, 1].map((index) => [{
      phase: 'initial', expectedMissionId: 'mission-1', deviceId: position.device_id,
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: `2026-04-06T0${index + 1}:00:00.000Z`,
      positions: [{ ...position, id: `history-group-${index + 1}` }],
    }])
    // The producer owns the entire response while separately awaiting each runtime admission.
    const history = (async () => {
      try {
        for (const group of groups) await hooks.persistHistoryChunks!(group)
      } finally { producer.resolve() }
    })()
    const observation = { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() }
    let stopping: Promise<void> | undefined
    try {
      await vi.waitFor(() => expect(persistTrackingPositionsBulk).toHaveBeenCalledOnce())
      hooks.onCurrentSnapshot({ ...SNAPSHOT, rawBreadcrumbsForPersistence: [] },
        { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' }, observation)
      // Let the current-evidence guardian enqueue its write while the first durable write is held.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(observation.claim).toHaveBeenCalledOnce()
      expect(persistTrackingPositionsBulk).toHaveBeenCalledOnce()
      let stopped = false
      stopping = stop().then(() => { stopped = true })
      await vi.waitFor(() => expect(stopPoller).toHaveBeenCalledOnce())
      expect(stopped).toBe(false)
      expect(unregister).not.toHaveBeenCalled()

      firstGroup.resolve()
      await vi.waitFor(() => expect(persistTrackingPositionsBulk).toHaveBeenCalledTimes(3))
      expect(durableOrder).toEqual(['history-1', 'current'])
      expect(observation.complete).toHaveBeenCalledOnce()
      expect(stopped).toBe(false)
      expect(unregister).not.toHaveBeenCalled()

      secondGroup.resolve()
      await history
      await stopping
      expect(durableOrder).toEqual(['history-1', 'current', 'history-2'])
      expect(persistedMissions).toEqual(['mission-1', 'mission-1', 'mission-1'])
      expect(persistTrackingPositionsBulk).toHaveBeenNthCalledWith(3, expect.objectContaining({
        checkpoints: [expect.objectContaining({ reconciled_until: '2026-04-06T02:00:00.000Z' })],
        positions: [expect.objectContaining({ source_position_id: 'history-group-2' })],
      }))
      expect(unregister).toHaveBeenCalledOnce()
    } finally {
      firstGroup.resolve(); secondGroup.resolve()
      await history
      await (stopping ?? stop())
    }
  })

  it.each([true, false])('records loss for a failed initial-history group only if its retry fails too: retry works %s [DON-464]', async (retryWorks) => {
    let pollerHooks:
      | {
          persistHistoryChunk: (
            input: TrackingHistoryChunkPersistenceInput,
          ) => Promise<TrackingHistoryChunkPersistenceResult>
          persistHistoryChunks: (
            inputs: readonly TrackingHistoryChunkPersistenceInput[],
          ) => Promise<TrackingHistoryStoreAnswer>
        }
      | undefined
    const marker = createDeferred<void>()
    const recordMissionEvidenceLoss = vi.fn().mockReturnValue(marker.promise)
    const failure = new Error('history write failed')
    const persistTrackingPositionsBulk = vi.fn().mockRejectedValueOnce(failure)
    if (retryWorks) {
      persistTrackingPositionsBulk.mockResolvedValue({
        changedPositionCount: 1, insertedPositionCount: 1,
        skippedAmbiguousLegacyAdoptionCount: 0, refusedSourceIdentityConflicts: [],
      })
    } else {
      persistTrackingPositionsBulk.mockRejectedValue(failure)
    }
    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordMissionEvidenceLoss,
    })

    const position = SNAPSHOT.breadcrumbs[0]!
    const inputs = ['device-a', 'device-b'].map((deviceId) => ({
      phase: 'initial' as const,
      expectedMissionId: 'mission-1',
      deviceId,
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [{ ...position, id: deviceId, device_id: deviceId }],
    }))
    let settled = false
    const saving = persistHistoryChunkGroups({
      inputs,
      persistGroup: pollerHooks!.persistHistoryChunks,
      persistChunk: pollerHooks!.persistHistoryChunk,
      onAcknowledged: vi.fn(),
      yieldBetweenGroups: () => Promise.resolve(),
    }).finally(() => { settled = true })

    if (!retryWorks) {
      await vi.waitFor(() => expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
        'mission-1', 'mission_persistence_failed',
      ))
      // The failed save is not released before its loss is durably recorded.
      expect(settled).toBe(false)
      marker.resolve()
    }
    expect((await saving).map(({ status }) => status))
      .toEqual(Array(2).fill(retryWorks ? 'fulfilled' : 'rejected'))
    expect(persistTrackingPositionsBulk).toHaveBeenCalledTimes(3)
    expect(recordMissionEvidenceLoss).toHaveBeenCalledTimes(retryWorks ? 0 : 2)
  })

  it.each(['initial', 'anti_entropy'] as const)(
    'does not release a failed %s history chunk before its durable loss marker settles',
    async (phase) => {
      let pollerHooks:
        | {
            persistHistoryChunk: (
              input: TrackingHistoryChunkPersistenceInput,
            ) => Promise<{ readonly changed: boolean }>
          }
        | undefined
      const marker = createDeferred<void>()
      const recordMissionEvidenceLoss = vi.fn().mockReturnValue(marker.promise)
      const persistenceFailure = new Error(`${phase} history write failed`)

      await startTrackingRuntime({
        config: { baseUrl: 'http://test:8082' },
        createClient: vi.fn().mockReturnValue({}),
        createPoller: vi.fn().mockImplementation((_client, hooks) => {
          pollerHooks = hooks
          return { start: vi.fn(), stop: vi.fn() }
        }),
        cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
        missionStore: createMissionStoreStub({
          getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
          persistTrackingPositionsBulk: vi.fn().mockRejectedValue(persistenceFailure),
        }),
        applySnapshot: vi.fn(),
        applyStatus: vi.fn(),
        recordMissionEvidenceLoss,
      })

      const position = SNAPSHOT.breadcrumbs[0]!
      let settled = false
      const persistence = pollerHooks?.persistHistoryChunk({
        phase,
        expectedMissionId: 'mission-1',
        deviceId: position.device_id,
        historyFrom: '2026-04-06T00:00:00.000Z',
        reconciledUntil: '2026-04-06T02:00:00.000Z',
        positions: [position],
      }).then(
        () => {
          settled = true
          return null
        },
        (error: unknown) => {
          settled = true
          return error
        },
      )

      await vi.waitFor(() => expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
        'mission-1',
        'mission_persistence_failed',
      ))
      expect(settled).toBe(false)
      marker.resolve()
      await expect(persistence).resolves.toBe(persistenceFailure)
    },
  )

  it('does not re-write anti-entropy rows after acknowledgement-only persistence', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (input: {
            readonly phase: 'initial' | 'anti_entropy'
            readonly expectedMissionId: string | null
            readonly deviceId: string
            readonly historyFrom: string
            readonly reconciledUntil: string
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
          }) => Promise<{ readonly changed: boolean }>
        }
      | undefined
    const persistTrackingPositionsBulk = vi.fn().mockResolvedValue({
      changedPositionCount: 1,
      insertedPositionCount: 0,
      skippedAmbiguousLegacyAdoptionCount: 0,
      refusedSourceIdentityConflicts: [],
    })
    const addPosition = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        persistTrackingPositionsBulk,
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    const position = SNAPSHOT.breadcrumbs[0]!
    await expect(pollerHooks?.persistHistoryChunk({
      phase: 'anti_entropy',
      expectedMissionId: 'mission-1',
      deviceId: position.device_id,
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [position],
    })).resolves.toEqual({ changed: true, keptPositions: [position] })

    expect(persistTrackingPositionsBulk).toHaveBeenCalledOnce()
    expect(addPosition).not.toHaveBeenCalled()
  })

  it('acknowledges a history chunk only after fallback position persistence completes', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (input: {
            readonly phase: 'initial' | 'anti_entropy'
            readonly expectedMissionId: string | null
            readonly deviceId: string
            readonly historyFrom: string
            readonly reconciledUntil: string
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
          }) => Promise<void>
        }
      | undefined
    const persistence = createDeferred<void>()
    const addPositionsBulk = vi.fn().mockReturnValue(persistence.promise)

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    let acknowledged = false
    const acknowledgement = pollerHooks?.persistHistoryChunk({
      phase: 'initial',
      expectedMissionId: 'mission-1',
      deviceId: '1',
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [SNAPSHOT.breadcrumbs[0]!],
    }).then(() => {
      acknowledged = true
    })
    await vi.waitFor(() => {
      expect(addPositionsBulk).toHaveBeenCalledOnce()
    })
    expect(acknowledged).toBe(false)

    persistence.resolve()
    await acknowledgement
    expect(acknowledged).toBe(true)
  })

  it('rejects a stale initial-history write after mission replacement', async () => {
    let pollerHooks:
      | {
          persistHistoryChunk: (input: {
            readonly phase: 'initial' | 'anti_entropy'
            readonly expectedMissionId: string | null
            readonly deviceId: string
            readonly historyFrom: string
            readonly reconciledUntil: string
            readonly positions: readonly TrackingSnapshot['breadcrumbs'][number][]
          }) => Promise<void>
        }
      | undefined
    const persistTrackingHistoryBatch = vi.fn().mockResolvedValue(undefined)
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-b' }),
        persistTrackingHistoryBatch,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      recordMissionEvidenceLoss,
    })

    await expect(pollerHooks?.persistHistoryChunk({
      phase: 'initial',
      expectedMissionId: 'mission-a',
      deviceId: '1',
      historyFrom: '2026-04-06T00:00:00.000Z',
      reconciledUntil: '2026-04-06T02:00:00.000Z',
      positions: [],
    })).rejects.toThrow(/mission changed/iu)
    expect(persistTrackingHistoryBatch).not.toHaveBeenCalled()
    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-a',
      'mission_persistence_failed',
    )
  })

  it('uses the bounded per-device restart query instead of loading full mission history [DON-246]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<readonly TrackingSnapshot['breadcrumbs'][number][]>
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
        }
      | undefined
    const listPositions = vi.fn().mockRejectedValue(new Error('unbounded query must not run'))
    const listRecentPositions = vi.fn().mockResolvedValue([
      {
        id: 'recent-1',
        source_position_id: SNAPSHOT.positions[0]!.id,
        device_id: SNAPSHOT.positions[0]!.device_id,
        lat: SNAPSHOT.positions[0]!.lat,
        lon: SNAPSHOT.positions[0]!.lon,
        timestamp: SNAPSHOT.positions[0]!.timestamp,
        timestamp_source: 'fix',
        data_origin: 'live',
      },
    ])
    const addPosition = vi.fn().mockResolvedValue(undefined)

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions,
        listRecentPositions,
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toHaveLength(1)
    await pollerHooks?.onSnapshot(SNAPSHOT, { historyResetKey: 'mission-1' })
    expect(listRecentPositions).toHaveBeenCalledWith('mission-1', 5_000)
    expect(listPositions).not.toHaveBeenCalled()
    expect(addPosition).toHaveBeenCalledTimes(4)
  })

  it('hydrates restart breadcrumbs from the deterministic whole-route query [DON-260]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<readonly TrackingSnapshot['breadcrumbs'][number][]>
        }
      | undefined
    const listBreadcrumbPositions = vi.fn().mockResolvedValue({
      positions: [
        {
          id: 'local-row-1',
          source_position_id: 'source-1',
          device_id: '1',
          lat: 52.01,
          lon: -9.01,
          timestamp: '2026-04-06T10:05:00.000Z',
          timestamp_source: 'fix',
          data_origin: 'live',
        },
      ],
      deviceTotals: [{ device_id: '1', total: 25_000 }],
    })
    const listRecentPositions = vi.fn().mockRejectedValue(
      new Error('tail query must not run'),
    )

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions,
        listRecentPositions,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toEqual([
      expect.objectContaining({ id: 'source-1' }),
    ])
    expect(listBreadcrumbPositions).toHaveBeenCalledWith(
      'mission-1',
      5_000,
      expect.stringMatching(/^tracking-breadcrumb-[a-f0-9]{32}-\d+-1$/u),
    )
    expect(listRecentPositions).not.toHaveBeenCalled()
  })

  it('keeps malformed legacy breadcrumb drops operator-visible while restoring valid history [DON-260]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<
            readonly TrackingSnapshot['breadcrumbs'][number][]
          >
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined
    const applyStatus = vi.fn()
    const recordDiagnosticEvent = vi.fn()

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions: vi.fn().mockResolvedValue({
          positions: [
            {
              source_position_id: 'source-valid',
              device_id: '1',
              lat: 52.01,
              lon: -9.01,
              timestamp: '2026-02-28T10:05:00.000Z',
              timestamp_source: 'fix',
              data_origin: 'live',
            },
          ],
          deviceTotals: [{ device_id: '1', total: 2 }],
          droppedPositionCount: 1,
        }),
      }),
      applySnapshot: vi.fn(),
      applyStatus,
      recordDiagnosticEvent,
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toHaveLength(1)
    pollerHooks?.onStatusChange({
      mode: 'online',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: '2026-07-28T10:05:00.000Z',
      warning: null,
    })

    expect(applyStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'online',
        warning: expect.stringMatching(/1 unreadable stored breadcrumb fix was ignored/i),
      }),
    )
    expect(recordDiagnosticEvent).toHaveBeenCalledWith({
      level: 'warn',
      category: 'tracking',
      event: 'tracking_breadcrumb_rows_dropped',
      fields: {
        droppedPositionCount: 1,
      },
    })
  })

  it('rejects ambiguous and calendar-invalid persisted breadcrumb timestamps [DON-260]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<readonly TrackingSnapshot['breadcrumbs'][number][]>
        }
      | undefined
    const listBreadcrumbPositions = vi.fn().mockResolvedValue({
      positions: [
        {
          id: 'valid',
          source_position_id: 'source-valid',
          device_id: '1',
          lat: 52.01,
          lon: -9.01,
          timestamp: '2026-02-28T10:05:00.000Z',
          timestamp_source: 'fix',
          data_origin: 'live',
        },
        {
          id: 'impossible-date',
          source_position_id: 'source-impossible',
          device_id: '1',
          lat: 52.02,
          lon: -9.02,
          timestamp: '2026-02-30T10:05:00.000Z',
          data_origin: 'live',
        },
        {
          id: 'date-only',
          source_position_id: 'source-date-only',
          device_id: '1',
          lat: 52.03,
          lon: -9.03,
          timestamp: '2026-02-28',
          data_origin: 'live',
        },
      ],
      deviceTotals: [{ device_id: '1', total: 3 }],
    })

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toEqual([
      expect.objectContaining({
        id: 'source-valid',
        timestamp: '2026-02-28T10:05:00.000Z',
      }),
    ])
  })

  it('reloads persisted breadcrumb seed data when the active mission changes [DON-260]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<
            readonly TrackingSnapshot['breadcrumbs'][number][]
          >
        }
      | undefined
    const activeMissionId = { current: 'mission-a' }
    const getActiveMission = vi.fn().mockImplementation(
      () => Promise.resolve({ id: activeMissionId.current }),
    )
    const listBreadcrumbPositions = vi
      .fn()
      .mockImplementation(async (missionId: string) => ({
        positions: [
          {
            id: `local-${missionId}`,
            source_position_id: `source-${missionId}`,
            device_id: '1',
            lat: 52.01,
            lon: -9.01,
            timestamp: '2026-07-28T10:00:00.000Z',
            timestamp_source: 'fix',
            data_origin: 'live',
          },
        ],
        deviceTotals: [{ device_id: '1', total: 1 }],
      }))

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission,
        listBreadcrumbPositions,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toEqual([
      expect.objectContaining({ id: 'source-mission-a' }),
    ])
    activeMissionId.current = 'mission-b'
    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toEqual([
      expect.objectContaining({ id: 'source-mission-b' }),
    ])
    expect(listBreadcrumbPositions.mock.calls.map(([missionId]) => missionId)).toEqual([
      'mission-a',
      'mission-b',
    ])
  })

  it('retries a transient persisted breadcrumb hydration failure for the same mission [DON-260]', async () => {
    let pollerHooks:
      | {
          getInitialBreadcrumbs: () => Promise<
            readonly TrackingSnapshot['breadcrumbs'][number][]
          >
        }
      | undefined
    const listBreadcrumbPositions = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary worker timeout'))
      .mockResolvedValueOnce({
        positions: [
          {
            id: 'local-row-1',
            source_position_id: 'source-1',
            device_id: '1',
            lat: 52.01,
            lon: -9.01,
            timestamp: '2026-07-28T10:00:00.000Z',
            timestamp_source: 'fix',
            data_origin: 'live',
          },
        ],
        deviceTotals: [{ device_id: '1', total: 1 }],
      })

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listBreadcrumbPositions,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await expect(pollerHooks?.getInitialBreadcrumbs()).rejects.toThrow(
      /temporary worker timeout/iu,
    )
    await expect(pollerHooks?.getInitialBreadcrumbs()).resolves.toEqual([
      expect.objectContaining({ id: 'source-1' }),
    ])
    expect(listBreadcrumbPositions).toHaveBeenCalledTimes(2)
  })

  it('keeps the live snapshot applied and durably marks failed accepted mission evidence', async () => {
    setActiveMission()
    const applySnapshot = vi.fn()
    const applyStatus = vi.fn()
    const logger = { warn: vi.fn() }
    const recordDiagnosticEvent = vi.fn()
    const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const cacheWrite = vi
      .fn()
      .mockRejectedValueOnce(new Error('cache write failed'))
      .mockResolvedValue('/tmp/tracking-cache.json')
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context?: { readonly historyResetKey?: string | null; readonly missionEvidenceId?: string | null },
          ) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: cacheWrite,
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        upsertDevice: vi
          .fn()
          .mockRejectedValueOnce(new Error('device persistence failed'))
          .mockResolvedValue(undefined),
      }),
      applySnapshot,
      applyStatus,
      logger,
      recordDiagnosticEvent,
      recordMissionEvidenceLoss,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    pollerHooks?.onStatusChange({
      mode: 'online',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: '2026-04-06T10:35:00.000Z',
      warning: null,
    })
    await expect(pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })).resolves.toBeUndefined()

    expect(applySnapshot).toHaveBeenCalledWith(SNAPSHOT)
    expect(logger.warn).toHaveBeenCalledWith(
      'Tracking cache update failed.',
      expect.any(Error),
    )
    expect(logger.warn).toHaveBeenCalledWith(
      'Mission persistence failed.',
      expect.any(Error),
    )
    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'mission_persistence_failed',
    )
    expect(applyStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'online',
        warning: expect.stringMatching(
          /tracking fallback cache update failed.*mission breadcrumb storage failed/i,
        ),
      }),
    )

    await expect(pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      missionEvidenceId: 'mission-1',
    })).resolves.toBeUndefined()
    expect(cacheWrite).toHaveBeenCalledTimes(2)
    expect(applyStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: 'online',
        warning: null,
      }),
    )
    expect(recordDiagnosticEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tracking_cache_write_failed' }),
    )
    expect(recordDiagnosticEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tracking_cache_write_recovered' }),
    )
  })

  it('does not settle a failed accepted-fix observation when its loss marker is not durable', async () => {
    const recordDiagnosticEvent = vi.fn()
    const persistenceFailure = Object.assign(new Error('position write failed /private/operator'), { code: 'SQLITE_FULL' })
    useMissionStore.setState({
      phase: 'active',
      currentMission: {
        id: 'mission-1', name: 'Mission 1', status: 'active',
        start_time: '2026-04-06T09:00:00.000Z', pause_time: null,
        finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
      },
    })
    let pollerHooks:
      | {
          onCurrentSnapshot: (
            snapshot: TrackingSnapshot,
            context: TrackingSnapshotContext,
            observation: TrackingMissionEvidenceTransfer,
          ) => void
        }
      | undefined
    let settleMissionEvidence: ((missionId: string) => Promise<void>) | undefined
    const applySnapshot = vi.fn()
    const complete = vi.fn()
    const claim = vi.fn()
    const recordMissionEvidenceLoss = vi.fn()
      .mockRejectedValueOnce(new Error('loss marker unavailable'))
      .mockRejectedValueOnce(new Error('loss marker retry unavailable'))
      .mockResolvedValue(undefined)

    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        upsertDevice: vi.fn().mockRejectedValue(persistenceFailure),
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      recordMissionEvidenceLoss,
      recordDiagnosticEvent,
      registerMissionEvidenceSettler: (settler) => {
        settleMissionEvidence = settler
        return () => undefined
      },
      logger: { warn: vi.fn() },
      writeCache: false,
    })

    expect(pollerHooks?.onCurrentSnapshot(
      { ...SNAPSHOT, rawBreadcrumbsForPersistence: [] },
      { historyResetKey: 'mission-1', missionEvidenceId: 'mission-1' },
      { missionId: 'mission-1', complete, claim },
    )).toBeUndefined()
    expect(applySnapshot).toHaveBeenCalledWith(expect.objectContaining({
      devices: SNAPSHOT.devices,
      positions: SNAPSHOT.positions,
    }))
    expect(claim).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(recordMissionEvidenceLoss).toHaveBeenCalledOnce())
    expect(recordDiagnosticEvent).toHaveBeenCalledWith({
      level: 'warn', category: 'tracking', event: 'tracking_deferred_persistence_failure',
      fields: { failureCode: 'SQLITE_FULL' },
    })
    expect(JSON.stringify(recordDiagnosticEvent.mock.calls)).not.toContain('/private/operator')
    expect(complete).not.toHaveBeenCalled()

    await expect(settleMissionEvidence?.('mission-1')).rejects.toThrow(
      'loss marker retry unavailable',
    )
    expect(complete).not.toHaveBeenCalled()
    await expect(settleMissionEvidence?.('mission-1')).resolves.toBeUndefined()
    expect(complete).toHaveBeenCalledOnce()
    expect(recordMissionEvidenceLoss).toHaveBeenCalledWith(
      'mission-1',
      'mission_persistence_failed',
    )
    expect(recordMissionEvidenceLoss).toHaveBeenCalledTimes(3)
    await stop()
  })

  it('persists catch-up batches without serializing an intermediate tracking cache', async () => {
    setActiveMission()
    const cacheWrite = vi.fn().mockResolvedValue('/tmp/tracking-cache.json')
    let pollerHooks:
      | {
          onSnapshot: (
            snapshot: TrackingSnapshot,
            context?: {
              readonly historyResetKey?: string | null
              readonly suppressTrackingCache?: boolean
            },
          ) => void | Promise<void>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: cacheWrite },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
    })

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      suppressTrackingCache: true,
    })
    expect(cacheWrite).not.toHaveBeenCalled()

    await pollerHooks?.onSnapshot(SNAPSHOT, {
      historyResetKey: 'mission-1',
      suppressTrackingCache: false,
    })
    expect(cacheWrite).toHaveBeenCalledTimes(1)
  })

  it('can cap browser-only mission persistence without trimming the live map snapshot', async () => {
    setActiveMission()
    const applySnapshot = vi.fn()
    const cacheWrite = vi.fn().mockResolvedValue('/tmp/tracking-cache.json')
    const addPosition = vi.fn().mockResolvedValue(undefined)
    const breadcrumbs = Array.from({ length: 5 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `breadcrumb-${index}`,
      timestamp: new Date(Date.UTC(2026, 3, 6, 10, index, 0)).toISOString(),
    }))
    const largeSnapshot = {
      ...SNAPSHOT,
      breadcrumbs,
    } satisfies TrackingSnapshot
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: cacheWrite,
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPosition,
      }),
      applySnapshot,
      applyStatus: vi.fn(),
      maxPersistedPositionsPerSnapshot: SNAPSHOT.positions.length + 2,
      writeCache: false,
      now: () => new Date('2026-04-06T10:35:00.000Z'),
    })

    await pollerHooks?.onSnapshot(largeSnapshot, { historyResetKey: 'mission-1' })

    expect(applySnapshot).toHaveBeenCalledWith(largeSnapshot)
    expect(cacheWrite).not.toHaveBeenCalled()
    expect(addPosition).toHaveBeenCalledTimes(SNAPSHOT.positions.length + 2)
    expect(addPosition.mock.calls.map((call) => call[0].timestamp)).toEqual([
      breadcrumbs[3]!.timestamp,
      breadcrumbs[4]!.timestamp,
      SNAPSHOT.positions[0]!.timestamp,
      SNAPSHOT.positions[1]!.timestamp,
    ])
  })

  it('persists no breadcrumbs when the browser-only cap is consumed by current fixes [DON-260]', async () => {
    const addPosition = vi.fn().mockResolvedValue(undefined)
    const breadcrumbs = Array.from({ length: 3 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `zero-budget-breadcrumb-${index}`,
      timestamp: new Date(Date.UTC(2026, 3, 6, 9, index, 0)).toISOString(),
    }))
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      maxPersistedPositionsPerSnapshot: SNAPSHOT.positions.length,
      writeCache: false,
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbs,
    }, { historyResetKey: 'mission-1' })

    expect(addPosition).toHaveBeenCalledTimes(SNAPSHOT.positions.length)
    expect(addPosition.mock.calls.map((call) => call[0].timestamp)).toEqual(
      SNAPSHOT.positions.map((position) => position.timestamp),
    )
  })

  it('leaves Electron mission persistence uncapped by default [DON-159]', async () => {
    const addPosition = vi.fn().mockResolvedValue(undefined)
    const noisyBreadcrumbs = Array.from({ length: 8 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `noisy-${index}`,
      device_id: '2',
      timestamp: new Date(Date.UTC(2026, 5, 13, 0, 0, index)).toISOString(),
    }))
    const quietBreadcrumbs = Array.from({ length: 3 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `quiet-${index}`,
      device_id: '25',
      timestamp: new Date(Date.UTC(2026, 5, 12, 12, 0, index)).toISOString(),
    }))
    const snapshot = {
      ...SNAPSHOT,
      breadcrumbs: [...quietBreadcrumbs, ...noisyBreadcrumbs],
    } satisfies TrackingSnapshot
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
      now: () => new Date('2026-06-13T21:48:51.654Z'),
    })

    await pollerHooks?.onSnapshot(snapshot, { historyResetKey: 'mission-1' })

    expect(addPosition).toHaveBeenCalledWith(expect.objectContaining({ device_id: '2' }))
    expect(addPosition).toHaveBeenCalledWith(expect.objectContaining({ device_id: '25' }))
    expect(
      addPosition.mock.calls.filter(
        (call) => call[0].device_id === '2' && String(call[0].timestamp).startsWith('2026-06-13'),
      ),
    ).toHaveLength(8)
    expect(
      addPosition.mock.calls.filter(
        (call) => call[0].device_id === '25' && String(call[0].timestamp).startsWith('2026-06-12'),
      ),
    ).toHaveLength(3)
  })

  it('persists raw newly fetched breadcrumbs even when the render snapshot is budgeted [DON-159]', async () => {
    const addPosition = vi.fn().mockResolvedValue(undefined)
    const rawBreadcrumbs = Array.from({ length: 6_001 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `raw-eoc-${index}`,
      device_id: '2',
      timestamp: new Date(Date.UTC(2026, 5, 13, 0, 0, index)).toISOString(),
    }))
    const renderedBreadcrumbs = rawBreadcrumbs.filter((_position, index) => index % 2 === 0).slice(0, 5_000)
    const snapshot = {
      ...SNAPSHOT,
      breadcrumbs: renderedBreadcrumbs,
      rawBreadcrumbsForPersistence: rawBreadcrumbs,
    } satisfies TrackingSnapshot
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPosition,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
      now: () => new Date('2026-06-13T21:48:51.654Z'),
    })

    await pollerHooks?.onSnapshot(snapshot, { historyResetKey: 'mission-1' })

    expect(addPosition).toHaveBeenCalledTimes(rawBreadcrumbs.length + SNAPSHOT.positions.length)
    expect(
      addPosition.mock.calls.filter(
        (call) => call[0].device_id === '2' && String(call[0].timestamp).startsWith('2026-06-13'),
      ),
    ).toHaveLength(rawBreadcrumbs.length)
    expect(addPosition).toHaveBeenCalledWith(
      expect.objectContaining({
        device_id: '2',
        timestamp: rawBreadcrumbs[1]!.timestamp,
      }),
    )
  })

  it('does not re-persist rendered history when the poller marks it durably accepted', async () => {
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const renderedBreadcrumbs = Array.from({ length: 5_000 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `already-durable-${index}`,
      timestamp: new Date(Date.UTC(2026, 5, 13, 0, 0, index)).toISOString(),
    }))
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
    })

    await pollerHooks?.onSnapshot({
      ...SNAPSHOT,
      breadcrumbs: renderedBreadcrumbs,
      rawBreadcrumbsForPersistence: [],
    }, { historyResetKey: 'mission-1' })

    expect(addPositionsBulk).toHaveBeenCalledOnce()
    expect(addPositionsBulk.mock.calls[0]?.[0].positions).toHaveLength(
      SNAPSHOT.positions.length,
    )
    expect(
      addPositionsBulk.mock.calls[0]?.[0].positions.some(
        (position: { readonly source_position_id?: string | null }) =>
          position.source_position_id?.startsWith('already-durable-'),
      ),
    ).toBe(false)
  })

  it('bulk-persists raw tracking positions instead of issuing one SQLite write per position [DON-200]', async () => {
    const addPosition = vi.fn().mockResolvedValue(undefined)
    const addPositionsBulk = vi.fn().mockResolvedValue(undefined)
    const rawBreadcrumbs = Array.from({ length: 6_001 }, (_, index) => ({
      ...SNAPSHOT.breadcrumbs[0]!,
      id: `raw-bulk-${index}`,
      device_id: '2',
      timestamp: new Date(Date.UTC(2026, 5, 13, 0, 0, index)).toISOString(),
    }))
    const renderedBreadcrumbs = rawBreadcrumbs.filter((_position, index) => index % 2 === 0).slice(0, 5_000)
    const snapshot = {
      ...SNAPSHOT,
      breadcrumbs: renderedBreadcrumbs,
      rawBreadcrumbsForPersistence: rawBreadcrumbs,
    } satisfies TrackingSnapshot
    let pollerHooks:
      | {
          onSnapshot: (snapshot: TrackingSnapshot, context?: TrackingSnapshotContext) => void | Promise<void>
          onStatusChange: (status: TrackingConnectionStatus) => void
        }
      | undefined

    await startTrackingRuntime({
      config: { baseUrl: 'http://test:8082' },
      createClient: vi.fn().mockReturnValue({}),
      createPoller: vi.fn().mockImplementation((_client, hooks) => {
        pollerHooks = hooks
        return { start: vi.fn(), stop: vi.fn() }
      }),
      cache: {
        read: vi.fn().mockResolvedValue(null),
        write: vi.fn().mockResolvedValue('/tmp/tracking-cache.json'),
      },
      missionStore: createMissionStoreStub({
        getActiveMission: vi.fn().mockResolvedValue({ id: 'mission-1' }),
        listPositions: vi.fn().mockResolvedValue([]),
        addPosition,
        addPositionsBulk,
      }),
      applySnapshot: vi.fn(),
      applyStatus: vi.fn(),
      writeCache: false,
      now: () => new Date('2026-06-13T21:48:51.654Z'),
    })

    await pollerHooks?.onSnapshot(snapshot, { historyResetKey: 'mission-1' })

    expect(addPosition).not.toHaveBeenCalled()
    expect(addPositionsBulk).toHaveBeenCalledOnce()
    expect(addPositionsBulk).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      positions: expect.arrayContaining([
        expect.objectContaining({
          device_id: '2',
          timestamp: rawBreadcrumbs[1]!.timestamp,
        }),
        expect.objectContaining({
          device_id: SNAPSHOT.positions[0]!.device_id,
          timestamp: SNAPSHOT.positions[0]!.timestamp,
        }),
      ]),
    })
    expect(addPositionsBulk.mock.calls[0]![0].positions).toHaveLength(
      rawBreadcrumbs.length + SNAPSHOT.positions.length,
    )
  })
})

function createMissionStoreStub(overrides: Record<string, unknown> = {}) {
  return {
    getActiveMission: vi.fn().mockResolvedValue(null),
    listPositions: vi.fn().mockResolvedValue([]),
    upsertDevice: vi.fn().mockResolvedValue(undefined),
    addPosition: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}
 it.each([false, true])('isolates retired fallback and provider replacement=%s [A-R16]', async (switchProvider) => {
  setActiveMission()
  const hooksByPoller: Parameters<NonNullable<Parameters<typeof startTrackingRuntime>[0]['createPoller']>>[1][] = []
  const drain = createDeferred<void>()
  const selectedDevice = SNAPSHOT.devices[0]!
  const oldFix = { ...SNAPSHOT.positions[0]!, device_id: selectedDevice.device_id,
    id: 'old', timestamp: '2026-04-06T14:00:00.000Z', lat: 52, lon: -9.7 }
  const freshFix = { ...oldFix, id: 'fresh', timestamp: '2026-04-06T14:01:00.000Z', lat: 52.001 }
  const scope = createParticipationScope({ participants: [{
    id: 'participant-1', mission_id: 'mission-1', kind: 'device',
    traccar_device_id: selectedDevice.device_id, mission_team_id: null,
    traccar_group_id: null, team_name: null, provenance: 'explicit',
    effective_from: '2026-04-06T13:00:00.000Z', added_at: '2026-04-06T13:00:00.000Z',
    added_by: 'Coordinator', removed_at: null, removed_by: null,
  }], membershipEvents: [] })
  const dependencies = {
    config: { baseUrl: 'http://synthetic.invalid' }, createClient: () => ({}),
    createPoller: (_client, hooks) => {
      hooksByPoller.push(hooks)
      return { start: () => undefined,
        stop: hooksByPoller.length === 1 ? () => drain.promise : async () => undefined }
    },
    cache: { read: async () => null, write: async () => undefined },
    missionStore: createMissionStoreStub(), applySnapshot: vi.fn(), applyStatus: vi.fn(),
    missionModelEnabled: true, readParticipationScope: () => scope,
    readParticipationScopeStatus: () => 'ready' as const, writeCache: false,
    now: () => new Date('2026-04-06T14:01:01.000Z'),
  } satisfies Parameters<typeof startTrackingRuntime>[0]
  const stop = await startTrackingRuntime(dependencies)
  const context = { historyResetKey: 'mission-1', missionEvidenceId: null }
  const snapshot = (positions: TrackingSnapshot['positions']): TrackingSnapshot => ({
    devices: [selectedDevice], positions, breadcrumbs: [],
  })
  await hooksByPoller[0]!.onSnapshot(snapshot([oldFix]), context)
  // Server replacement is now only allowed between missions [DON-415].
  if (switchProvider) useMissionStore.setState({ phase: 'idle', currentMission: null })
  await stop.reconfigure!({ ...dependencies,
    config: { baseUrl: switchProvider ? 'http://replacement.invalid' : dependencies.config.baseUrl } })
  if (switchProvider) setActiveMission('mission-2')
  const nextContext = switchProvider ? { ...context, historyResetKey: 'mission-2' } : context
  await hooksByPoller[1]!.onSnapshot(snapshot([]), nextContext)
  if (!switchProvider) {
    const retained = dependencies.applySnapshot.mock.calls.at(-1)![0]
    expect(buildDeviceWorkspaceRows(retained, [])[0]).toMatchObject({
      sourceDisplay: 'Last known', status: 'unknown', latitude: oldFix.lat,
    })
  }
  if (!switchProvider) {
    hooksByPoller[0]!.onCurrentSnapshot(snapshot([oldFix]), context, { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() })
    await hooksByPoller[1]!.onSnapshot(snapshot([oldFix]), context)
    expect(buildDeviceWorkspaceRows(dependencies.applySnapshot.mock.calls.at(-1)![0], [])[0]?.sourceDisplay).toBe('Last known')
    hooksByPoller[1]!.onCurrentSnapshot(snapshot([freshFix]), context, { missionId: 'mission-1', claim: vi.fn(), complete: vi.fn() })
    expect(buildDeviceWorkspaceRows(dependencies.applySnapshot.mock.calls.at(-1)![0], [])[0]?.sourceDisplay).toBe('Live')
  }
  await hooksByPoller[0]!.onSnapshot(snapshot([oldFix]), context)
  await hooksByPoller[1]!.onSnapshot(snapshot([]), nextContext)
  try {
    expect(dependencies.applySnapshot.mock.calls.at(-1)![0].positions.map((fix) => fix.id))
      .toEqual(switchProvider ? [] : ['fresh'])
  } finally { drain.resolve(); await stop() }
})
