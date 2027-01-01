import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AutosaveStore } from '../../src/features/persistence/mission-autosave'
import { describeParticipantSection } from '../../src/features/mission/mission-section-summary'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
import type { CoreFeatureRuntimeHandles } from '../../src/features/runtime/start-core-feature-runtimes'
import type { CurrentPositionRejection } from '../../src/features/tracking/ingest-health'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import * as suspectFixes from '../../src/features/tracking/suspect-fixes'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B13: the whole application wiring, from the Traccar reply to the real
// SQLite store and the Finish fence. Only the network, the poller and the
// unrelated feature runtimes are replaced.

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly onCoverageChanged?: (missionId: string, changeSeq: number, projectedRejectionId?: string) => void
    readonly ingestEvidenceFaultInjection?: { failStage?: boolean; failProjection?: boolean }
  }) =>
    MissionStore & AutosaveStore & { readonly close: () => void }
}

const HOUR_MS = 60 * 60 * 1_000
const DEVICE_ID = '1'

const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useMissionStore.setState(useMissionStore.getInitialState())
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useIngestHealthStore.setState(useIngestHealthStore.getInitialState())
  useTrackingStore.setState(useTrackingStore.getInitialState())
})

/** One synthetic Traccar history row; overrides make it unusable. */
function sourceRow(id: number, fixTimeMs: number, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    id, deviceId: Number(DEVICE_ID), latitude: 52, longitude: -9.7, altitude: 100, speed: 0,
    accuracy: 5, valid: true, protocol: 'osmand', attributes: {},
    fixTime: new Date(fixTimeMs).toISOString(),
    deviceTime: new Date(fixTimeMs).toISOString(),
    serverTime: new Date(fixTimeMs).toISOString(),
    ...overrides,
  }
}

/** Two good fixes around one invalid, one 0,0 and one untimed row. */
function mixedHistory(windowFromMs: number): readonly unknown[] {
  return [
    sourceRow(1, windowFromMs + 60_000),
    sourceRow(2, windowFromMs + 120_000, { valid: false }),
    sourceRow(3, windowFromMs + 180_000, { latitude: 0, longitude: 0 }),
    sourceRow(4, windowFromMs + 240_000, { fixTime: null }),
    sourceRow(5, windowFromMs + 300_000, { latitude: 52.0412345, longitude: -9.6587654 }),
  ]
}

/** Starts the application runtime over a real store holding one unfinished history window. */
async function startAppWithUnfinishedHistory(setup: {
  readonly overrideStore?: (store: MissionStore & AutosaveStore) => Partial<MissionStore>
  /** The server's reply to one history request, given the mission start and that request's own start. */
  readonly history?: (windowFromMs: number, requestedFromMs: number) => readonly unknown[]
  /** How long ago the mission started; the participant's history runs from then until now. */
  readonly missionAgeMs?: number
  readonly faults?: { failStage?: boolean; failProjection?: boolean }
  /** Runs once the poller exists and before the participant scope lets backfill start. */
  readonly beforeBackfill?: (app: {
    readonly reportPollRejections: (rows: readonly CurrentPositionRejection[]) => void
  }) => void
} = {}) {
  const readHistory = setup.history ?? mixedHistory
  type CoverageListener = (event: {
    readonly missionId: string; readonly changeSeq: number; readonly projectedRejectionId?: string
  }) => void
  const coverageListeners = new Set<CoverageListener>()
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-backfill-rejected-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const realStore = createElectronMissionStore({
    userDataPath,
    ingestEvidenceFaultInjection: setup.faults ?? {},
    onCoverageChanged: (missionId, changeSeq, projectedRejectionId) => {
      for (const listener of coverageListeners) {
        listener({ missionId, changeSeq, ...(projectedRejectionId === undefined ? {} : { projectedRejectionId }) })
      }
    },
  })
  cleanups.push(() => realStore.close())
  const windowFromMs = Date.now() - (setup.missionAgeMs ?? HOUR_MS)
  const mission = await realStore.createMission({
    name: 'Rejected history rows', start_time: new Date(windowFromMs).toISOString(),
  })
  await realStore.upsertDevice({
    mission_id: mission.id, device_id: DEVICE_ID, name: 'Hill Team', color: '#ff0000', status: 'online',
  })
  // A real late selection: Finish then checks this person's own history.
  await realStore.selectMissionParticipants!({
    mission_id: mission.id, groups: [], devices: [{ traccar_device_id: DEVICE_ID }], selected_by: 'Coordinator',
  })
  const traccarHttpRequest = vi.fn(async (request: { readonly url: string }) => ({
    status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      new URL(request.url).pathname.endsWith('/positions')
        ? readHistory(windowFromMs, Date.parse(new URL(request.url).searchParams.get('from') ?? ''))
        : [],
    ),
  }))
  vi.stubGlobal('sartrackerElectron', {
    traccarHttpRequest,
    traccarHttpCancel: vi.fn().mockResolvedValue(undefined),
    onCoverageChanged: (listener: CoverageListener) => {
      coverageListeners.add(listener)
      return () => coverageListeners.delete(listener)
    },
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  useMissionStore.setState({ phase: 'active', currentMission: mission })

  let publishStatus: ((status: TrackingConnectionStatus) => void) | undefined
  let operatorStore: MissionStore | undefined
  let reportPollRejections: ((rows: readonly CurrentPositionRejection[]) => void) | undefined
  let trackingSettings: Readonly<Record<string, unknown>> = {
    trackingConfig: { baseUrl: 'https://traccar.invalid', token: 'synthetic' },
  }
  /** Starts the application over the same store, as a first launch or a restart. */
  const launch = () => startAppRuntime({
    registerServiceWorker: vi.fn().mockResolvedValue(undefined),
    isTauriRuntimeAvailable: () => false,
    isElectronRuntimeAvailable: () => true,
    createMissionStore: () => ({ ...realStore, ...setup.overrideStore?.(realStore) }),
    readRuntimeBootstrapSettings: vi.fn().mockImplementation(async () => ({
      autosaveEnabled: false, autosaveIntervalMs: 45_000, trackingPollIntervalMs: 60_000,
      trackingCacheEnabled: false,
      ...trackingSettings,
    })),
    startCoreFeatureRuntimes: vi.fn().mockImplementation(async (input: { readonly missionStore: MissionStore }) => {
      operatorStore = input.missionStore
      return { dispose: vi.fn() } as unknown as CoreFeatureRuntimeHandles
    }),
    startExactBreadcrumbDotRuntime: () => () => undefined,
    startCoverageRuntime: () => () => undefined,
    createPollingManager: vi.fn().mockImplementation((_client, options) => {
      publishStatus = options.onStatusChange
      reportPollRejections = (rows) => options.onBreadcrumbRejections(rows, {
        missionId: mission.id, observedAt: new Date().toISOString(),
      })
      return { start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined), requestPollNow: vi.fn() }
    }),
  })
  let runtime = await launch()
  cleanups.push(() => runtime?.dispose())
  setup.beforeBackfill?.({ reportPollRejections: reportPollRejections! })
  publishStatus!({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
  useParticipantStore.setState({ activeMissionId: mission.id, loading: false, error: null })

  return {
    missionId: mission.id,
    realStore,
    userDataPath,
    windowFromMs,
    /** Rows an ordinary poll refuses. */
    reportPollRejections: (rows: readonly CurrentPositionRejection[]) => reportPollRejections!(rows),
    /** Closes the application and opens it again on the same active mission. */
    restart: async () => {
      await runtime?.dispose()
      useTrackingStore.setState(useTrackingStore.getInitialState())
      runtime = await launch()
    },
    /** The same, but the saved tracking login can no longer be read. */
    restartWithoutTracking: async (idleWarning: string) => {
      await runtime?.dispose()
      useTrackingStore.setState(useTrackingStore.getInitialState())
      trackingSettings = {
        trackingConfig: null, trackingDisabledReason: idleWarning,
        trackingDisabledCode: 'tracking_credentials_unreadable',
      }
      runtime = await launch()
    },
    /** Saves new tracking settings while the application stays open; null disconnects. */
    applyTrackingConfig: async (trackingConfig: Readonly<Record<string, unknown>> | null) => {
      trackingSettings = { trackingConfig }
      await runtime!.reloadSettings()
    },
    /** Closes the application without opening it again. */
    quit: async () => runtime?.dispose(),
    historyRequestCount: () => vi.mocked(traccarHttpRequest).mock.calls
      .filter(([request]) => new URL(request.url).searchParams.has('from')).length,
    /** The refused-Finish "Try again" button. */
    tryAgain: () => runtime!.retryParticipantHistory(),
    /** The same store boundary the operator's Finish button uses. */
    finishMission: () => operatorStore!.finishMission(mission.id),
    /** What an ordinary successful poll reports. */
    publishCleanStatus: () => publishStatus!({
      mode: 'online', consecutiveFailures: 0, recovered: false,
      lastSuccessAt: new Date().toISOString(), warning: null,
    }),
    readCheckpoint: async () =>
      (await realStore.listParticipantBackfillCheckpoints!(mission.id))[0]!,
  }
}

describe('participant history containing unusable Traccar rows, through the app runtime [audit B13]', () => {
  it('keeps the good fixes, records the bad rows as evidence, and lets the mission finish', async () => {
    const confirmCut = vi.spyOn(suspectFixes, 'confirmSuspectCoverage')
    const app = await startAppWithUnfinishedHistory()

    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 3_000 })
    const saved = await app.realStore.listPositions(app.missionId)
    const exactFixes = [
      { source_position_id: '1', device_id: DEVICE_ID, lat: 52, lon: -9.7,
        timestamp: new Date(app.windowFromMs + 60_000).toISOString() },
      { source_position_id: '5', device_id: DEVICE_ID, lat: 52.0412345, lon: -9.6587654,
        timestamp: new Date(app.windowFromMs + 300_000).toISOString() },
    ]
    const byTime = (left: { readonly timestamp: string }, right: { readonly timestamp: string }) =>
      left.timestamp.localeCompare(right.timestamp)
    expect(saved).toHaveLength(2)
    expect([...saved].sort(byTime)).toMatchObject(exactFixes)
    const anomalies = await app.realStore.listIngestAnomalies!(app.missionId)
    expect(anomalies.map((row) => row.reason_class).sort())
      .toEqual(['invalid_timestamp', 'invalid_validity', 'suspect_zero_pair'])
    // The 0,0 row cuts the trail; its cut is confirmed once the store has it.
    expect(confirmCut).toHaveBeenCalledWith(app.missionId, expect.any(Number),
      [{ deviceId: DEVICE_ID, time: app.windowFromMs + 180_000 }])
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 3, pendingCount: 0 })

    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })

    const reopened = createElectronMissionStore({ userDataPath: app.userDataPath })
    try {
      expect([...await reopened.listPositions(app.missionId)].sort(byTime)).toMatchObject(exactFixes)
    } finally {
      reopened.close()
    }
  })

  it('names the participant in a lasting warning when a whole window was unusable', async () => {
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [1, 2, 3].map((id) => sourceRow(id, fromMs + id * 60_000, { valid: false })),
    })

    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 3_000 })
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warningCodes)
      .toContain('history_rows_rejected'))
    // A clean poll afterwards does not remove it, and nor does healthy evidence.
    app.publishCleanStatus()
    expect(useIngestHealthStore.getState().evidenceHealth.state).toBe('healthy')
    expect(useTrackingStore.getState().status.warning).toMatch(
      /EARLIER POSITIONS LEFT OUT.*Hill Team: 3 rows between .*no usable position/u)
  })

  /** The Mission panel's one-line summary, from the real store and what tracking shared. */
  async function missionPanelSummary(app: Awaited<ReturnType<typeof startAppWithUnfinishedHistory>>) {
    return describeParticipantSection({
      participants: await app.realStore.listMissionParticipants!(app.missionId),
      historyExclusions: useParticipantStore.getState().historyExclusions,
      membershipNotices: [], envelopeWarning: null, rosterError: null, error: null,
    }).summary
  }

  it('does not call history complete in the Mission panel when rows were left out, also after pause and restart [audit S1]', async () => {
    const app = await startAppWithUnfinishedHistory()
    await vi.waitFor(async () => expect(await missionPanelSummary(app))
      .toBe('1 device · earlier positions left out'), { timeout: 3_000 })
    expect((await app.readCheckpoint()).completed).toBe(1)

    useMissionStore.setState({ phase: 'paused' })
    expect(await missionPanelSummary(app)).toBe('1 device · earlier positions left out')
    useMissionStore.setState({ phase: 'active' })

    await app.restart()
    await vi.waitFor(async () => expect(await missionPanelSummary(app))
      .toBe('1 device · earlier positions left out'))
    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })
  })

  it('never calls history complete between saving left-out rows and reading them back [audit S1]', async () => {
    let releaseRead = (): void => undefined
    const heldRead = new Promise<void>((resolve) => { releaseRead = resolve })
    let sharedAsWindowSettles: unknown = 'not reached'
    const app = await startAppWithUnfinishedHistory({
      overrideStore: (store) => ({
        upsertParticipantBackfillCheckpoint: async (input) => {
          const saved = await store.upsertParticipantBackfillCheckpoint!(input)
          sharedAsWindowSettles = useParticipantStore.getState().historyExclusions
          return saved
        },
        listParticipantHistoryExclusions: async (missionId) => {
          const answer = await store.listParticipantHistoryExclusions!(missionId)
          if (answer.length > 0) await heldRead
          return answer
        },
      }),
      // The first check has already answered "nothing left out".
      beforeBackfill: () => {
        useParticipantStore.setState({ historyExclusions: { missionId: useMissionStore.getState().currentMission!.id, devices: [] } })
      },
    })
    await vi.waitFor(async () => expect((await app.readCheckpoint()).completed).toBe(1), { timeout: 3_000 })

    // Another participant change reloads the list now, before the read returns.
    expect(await missionPanelSummary(app)).toBe('1 device · checking earlier positions')
    expect(sharedAsWindowSettles).toBeNull()

    releaseRead()
    await vi.waitFor(async () => expect(await missionPanelSummary(app))
      .toBe('1 device · earlier positions left out'))
  })

  it('still calls history complete when every row was usable [audit S1]', async () => {
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [1, 2, 3].map((id) => sourceRow(id, fromMs + id * 60_000)),
    })
    await vi.waitFor(async () => expect(await missionPanelSummary(app))
      .toBe('1 device · history complete'), { timeout: 3_000 })
  })

  it('still names the participant and period after a restart, without asking the server again', async () => {
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [1, 2, 3].map((id) => sourceRow(id, fromMs + id * 60_000, { valid: false })),
    })
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toContain('EARLIER POSITIONS LEFT OUT'), { timeout: 3_000 })
    const before = useTrackingStore.getState().status.warning
    const requests = app.historyRequestCount()

    await app.restart()
    app.publishCleanStatus()

    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning).toBe(before))
    expect(before).toMatch(/Hill Team: 3 rows between .*no usable position/u)
    expect(app.historyRequestCount()).toBe(requests)
    expect(useIngestHealthStore.getState().evidenceHealth.state).toBe('healthy')
  })

  it('still names the participant after a restart that cannot connect to tracking', async () => {
    const app = await startAppWithUnfinishedHistory()
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toContain('EARLIER POSITIONS LEFT OUT'), { timeout: 3_000 })
    const requests = app.historyRequestCount()

    await app.restartWithoutTracking('Enter the tracking password again.')

    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toMatch(/^Enter the tracking password again\. EARLIER POSITIONS LEFT OUT.*Hill Team: 3 rows between /u))
    expect(useTrackingStore.getState().status).toMatchObject({
      mode: 'idle', warningCodes: ['tracking_credentials_unreadable', 'history_rows_rejected'],
    })
    expect(app.historyRequestCount()).toBe(requests)

    await app.realStore.finishMission(app.missionId)
    useMissionStore.setState({ phase: 'idle', currentMission: null })
    expect(useTrackingStore.getState().status.warning).toBe('Enter the tracking password again.')
  })

  it('refuses Finish, visibly, while the server answers with another device\'s history', async () => {
    let answersForAnotherDevice = true
    const cutTrails = vi.spyOn(suspectFixes, 'interruptRejectedTrails')
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => answersForAnotherDevice
        ? [
            sourceRow(1, fromMs + 60_000, { deviceId: 2 }),
            sourceRow(2, fromMs + 120_000, { deviceId: 2, latitude: 0, longitude: 0 }),
          ]
        : [sourceRow(3, fromMs + 180_000)],
    })

    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toMatch(/PARTICIPANT HISTORY REFUSED.*device 1/u), { timeout: 3_000 })
    expect(useTrackingStore.getState().status.warning).not.toContain('LEFT OUT')
    expect((await app.readCheckpoint()).completed).toBe(0)
    await expect(app.realStore.listPositions(app.missionId)).resolves.toHaveLength(0)
    // The refused reply says nothing about the other device: no evidence, no cut in its trail.
    await expect(app.realStore.listIngestAnomalies!(app.missionId)).resolves.toEqual([])
    expect(cutTrails).toHaveBeenCalledTimes(0)
    await expect(app.finishMission()).rejects.toThrow(/history backfill checkpoint\(s\) are incomplete/u)

    // Disconnected, nothing is being asked, so the app must not say it keeps trying.
    await app.applyTrackingConfig(null)
    expect(useTrackingStore.getState().status.mode).toBe('idle')
    expect(useTrackingStore.getState().status.warning).not.toContain('REFUSED')
    await app.applyTrackingConfig({ baseUrl: 'https://traccar.invalid', token: 'synthetic' })
    expect(useTrackingStore.getState().status.warning).toContain('PARTICIPANT HISTORY REFUSED')

    answersForAnotherDevice = false
    await app.tryAgain()
    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 8_000 })
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning ?? '').not.toContain('REFUSED'))
    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })
  }, 15_000)

  it('shares why the last try failed, and drops it once that history loads [DON-472]', async () => {
    let answersForAnotherDevice = true
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [sourceRow(1, fromMs + 60_000, answersForAnotherDevice ? { deviceId: 2 } : {})],
    })
    await vi.waitFor(() => expect(useParticipantStore.getState().historyFailures).toEqual({
      missionId: app.missionId, byDeviceId: { [DEVICE_ID]: 'the tracking server answered with another device\'s positions' },
    }), { timeout: 3_000 })
    expect((await app.readCheckpoint()).completed).toBe(0)

    answersForAnotherDevice = false
    await app.tryAgain()
    await vi.waitFor(async () => expect((await app.readCheckpoint()).completed).toBe(1), { timeout: 8_000 })
    await vi.waitFor(() => expect(useParticipantStore.getState().historyFailures).toBeNull())
  }, 15_000)

  it('stops sharing a failure when tracking stops [DON-472]', async () => {
    const app = await startAppWithUnfinishedHistory({ history: (fromMs) => [sourceRow(1, fromMs + 60_000, { deviceId: 2 })] })
    await vi.waitFor(() => expect(useParticipantStore.getState().historyFailures).not.toBeNull(), { timeout: 3_000 })
    await app.applyTrackingConfig(null)
    expect(useParticipantStore.getState().historyFailures).toBeNull()
  })

  it('names the participant when the database refuses a downloaded position [DON-472]', async () => {
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [1, 2, 3].map((id) => sourceRow(id, fromMs + id * 60_000)),
      overrideStore: (store) => ({
        // The real store refuses this row itself; the client had accepted it.
        persistTrackingPositionsBulk: (input) => store.persistTrackingPositionsBulk!({
          ...input, positions: input.positions.map((position, index) => index === 1 ? { ...position, lat: 999 } : position),
        }),
      }),
    })
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toMatch(/EARLIER POSITIONS LEFT OUT.*Hill Team: 1 row between /u), { timeout: 3_000 })
    await expect(app.realStore.listPositions(app.missionId)).resolves.toHaveLength(2)
    expect(await missionPanelSummary(app)).toBe('1 device · earlier positions left out')
  })

  it('reports a bad row on a window edge that only arrives with the next window, once', async () => {
    const leftOutAfterBothWindows = async (inFirstWindow: boolean) => {
      const app = await startAppWithUnfinishedHistory({
        missionAgeMs: 3 * HOUR_MS,
        history: (fromMs, requestedFromMs) => requestedFromMs > fromMs || inFirstWindow
          ? [sourceRow(1, fromMs + 2 * HOUR_MS, { valid: false })]
          : [],
      })
      await vi.waitFor(async () => {
        expect((await app.readCheckpoint()).completed).toBe(1)
      }, { timeout: 5_000 })
      await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
        .toMatch(/EARLIER POSITIONS LEFT OUT.*Hill Team: 1 row between /u))
      const reopened = createElectronMissionStore({ userDataPath: app.userDataPath })
      try {
        return await reopened.listParticipantHistoryExclusions!(app.missionId)
      } finally {
        reopened.close()
        await app.quit()
      }
    }

    await expect(leftOutAfterBothWindows(false)).resolves.toMatchObject([{ rejected_count: 1 }])
    await expect(leftOutAfterBothWindows(true)).resolves.toMatchObject([{ rejected_count: 1 }])
  }, 20_000)

  it('keeps every row it already received when the app closes during a long run of bad rows', async () => {
    let releaseFirstWrite = (): void => undefined
    const firstWrite = new Promise<void>((resolve) => { releaseFirstWrite = resolve })
    const written = new Set<string>()
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => [
        ...Array.from({ length: 1_000 }, (_unused, index) =>
          sourceRow(index + 1, fromMs + (index + 1) * 1_000, { valid: false })),
        sourceRow(1_001, fromMs + 1_001_000),
      ],
      // Acknowledged in memory: 1,000 durable writes would take too long here.
      overrideStore: () => ({
        recordIngestRejections: async (input) => {
          await firstWrite
          for (const row of input.rejections) written.add(row.anomalyKey)
          return {
            acknowledgedDeliveryIds: input.rejections.map((row) => row.deliveryId),
            health: { state: 'healthy', reason: null, pendingCount: 0, corruptCount: 0, conflictCount: 0,
              rejectedCount: 0, affectedDeviceCount: 0, conflictDeviceIds: [] },
          }
        },
      }),
    })
    await vi.waitFor(() => expect(app.historyRequestCount()).toBe(1), { timeout: 3_000 })

    const closed = app.quit()
    releaseFirstWrite()
    await closed

    // The server may answer differently next time, so nothing is left to it.
    expect(written.size).toBe(1_000)
    await expect(app.realStore.listPositions(app.missionId)).resolves.toHaveLength(1)
    expect((await app.readCheckpoint()).completed).toBe(1)
    await expect(app.realStore.listParticipantHistoryExclusions!(app.missionId))
      .resolves.toMatchObject([{ rejected_count: 1_000 }])
  })

  it('says so when it cannot read what was left out, and shows it once it can', async () => {
    let readable = true
    const app = await startAppWithUnfinishedHistory({
      overrideStore: (store) => ({
        listParticipantHistoryExclusions: async (missionId) => {
          if (!readable) throw new Error('store unavailable')
          return store.listParticipantHistoryExclusions!(missionId)
        },
      }),
    })
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toContain('EARLIER POSITIONS LEFT OUT'), { timeout: 3_000 })

    readable = false
    await app.restart()
    app.publishCleanStatus()
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toContain('EARLIER POSITIONS CHECK FAILED'))

    readable = true
    await vi.waitFor(() => expect(useTrackingStore.getState().status.warning)
      .toMatch(/EARLIER POSITIONS LEFT OUT.*Hill Team: 3 rows/u), { timeout: 8_000 })
    expect(useTrackingStore.getState().status.warning).not.toContain('CHECK FAILED')
  }, 15_000)

  it('drops the warning when the mission finishes, and does not bring it back after a clean mission', async () => {
    const app = await startAppWithUnfinishedHistory()
    const leftOut = () => useTrackingStore.getState().status.warning ?? ''
    await vi.waitFor(() => expect(leftOut()).toContain('EARLIER POSITIONS LEFT OUT'), { timeout: 3_000 })

    await app.finishMission()
    // What the mission runtime does with a finished mission.
    useMissionStore.setState({ phase: 'idle', currentMission: null })
    expect(leftOut()).not.toContain('EARLIER POSITIONS')

    const clean = await app.realStore.createMission({ name: 'Clean mission' })
    useMissionStore.setState({ phase: 'active', currentMission: clean })
    app.publishCleanStatus()
    expect(leftOut()).not.toContain('EARLIER POSITIONS')
    await app.realStore.finishMission(clean.id)
    useMissionStore.setState({ phase: 'idle', currentMission: null })
    app.publishCleanStatus()
    expect(leftOut()).not.toContain('EARLIER POSITIONS')
  })

  it('refuses Finish when evidence cannot be written to disk, and Try again completes it', async () => {
    const faults = { failStage: true }
    const app = await startAppWithUnfinishedHistory({ faults })

    await vi.waitFor(() => expect(useIngestHealthStore.getState().evidenceHealth)
      .toMatchObject({ state: 'critical', reason: 'outbox_storage_unavailable' }), { timeout: 3_000 })
    expect((await app.readCheckpoint()).completed).toBe(0)
    await expect(app.realStore.listPositions(app.missionId)).resolves.toHaveLength(0)
    await expect(app.finishMission()).rejects.toThrow(/could not be persisted/iu)

    faults.failStage = false
    await expect(app.tryAgain()).resolves.toMatchObject({ kind: 'started' })
    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 8_000 })
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 3, pendingCount: 0 })
    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })
  }, 15_000)

  it('keeps evidence on disk, visibly pending, while the ledger cannot take it', async () => {
    const faults = { failProjection: true }
    const app = await startAppWithUnfinishedHistory({ faults })

    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 3_000 })
    expect(useIngestHealthStore.getState().evidenceHealth)
      .toMatchObject({ state: 'degraded', reason: 'ledger_projection_failed', pendingCount: 3 })
    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })

    faults.failProjection = false
    await vi.waitFor(async () => expect(await app.realStore.getIngestEvidenceHealth!(app.missionId))
      .toMatchObject({ rejectedCount: 3, pendingCount: 0 }))
  }, 15_000)

  it('loses no history row when polling has nearly filled the shared evidence buffer', async () => {
    let storageWorks = false
    const lossMarker = vi.fn()
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => Array.from({ length: 300 }, (_unused, index) =>
        sourceRow(index + 1, fromMs + (index + 1) * 1_000, { valid: false })),
      // Polling rows are acknowledged in memory to keep the test quick;
      // participant-history rows go through the real durable store.
      overrideStore: (store) => ({
        recordIngestEvidenceLoss: async (input) => {
          lossMarker(input.reason)
          return store.recordIngestEvidenceLoss!(input)
        },
        recordIngestRejections: async (input) => {
          if (!storageWorks) throw new Error('evidence storage unavailable')
          const isPollRow = (row: { readonly anomalyKey: string }) => row.anomalyKey.startsWith('poll:')
          const result = await store.recordIngestRejections!({
            ...input, rejections: input.rejections.filter((row) => !isPollRow(row)),
          })
          return {
            ...result,
            acknowledgedDeliveryIds: [
              ...result.acknowledgedDeliveryIds,
              ...input.rejections.filter(isPollRow).map((row) => row.deliveryId),
            ],
          }
        },
      }),
      beforeBackfill: ({ reportPollRejections }) => reportPollRejections(
        Array.from({ length: 4_000 }, (_unused, rowIndex) => ({
          deviceId: DEVICE_ID, reason: 'invalid_validity' as const, rowIndex,
          anomalyKey: `poll:${rowIndex}`, sourcePositionId: null, canonicalEvidence: {},
        }))),
    })
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Participant history backfill failed'), expect.anything()), { timeout: 3_000 })
    expect((await app.readCheckpoint()).completed).toBe(0)

    storageWorks = true
    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 40_000, interval: 200 })
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 300, pendingCount: 0 })
    expect(lossMarker).not.toHaveBeenCalled()
  }, 60_000)

  it('loses no polling row that arrives while history evidence is being written', async () => {
    let releaseFirstWrite = (): void => undefined
    const firstWrite = new Promise<void>((resolve) => { releaseFirstWrite = resolve })
    const firstWriteStarted = vi.fn()
    const lossMarker = vi.fn()
    const pollRowsWritten = new Set<string>()
    const app = await startAppWithUnfinishedHistory({
      history: (fromMs) => Array.from({ length: 256 }, (_unused, index) =>
        sourceRow(index + 1, fromMs + (index + 1) * 1_000, { valid: false })),
      // As above: only the participant-history rows use the real durable store.
      overrideStore: (store) => ({
        recordIngestEvidenceLoss: async (input) => {
          lossMarker(input.reason)
          return store.recordIngestEvidenceLoss!(input)
        },
        recordIngestRejections: async (input) => {
          firstWriteStarted()
          await firstWrite
          const pollRows = input.rejections.filter((row) => row.anomalyKey.startsWith('poll:'))
          for (const row of pollRows) pollRowsWritten.add(row.anomalyKey)
          const result = await store.recordIngestRejections!({
            ...input, rejections: input.rejections.filter((row) => !row.anomalyKey.startsWith('poll:')),
          })
          return {
            ...result,
            acknowledgedDeliveryIds: [
              ...result.acknowledgedDeliveryIds, ...pollRows.map((row) => row.deliveryId),
            ],
          }
        },
      }),
    })
    await vi.waitFor(() => expect(firstWriteStarted).toHaveBeenCalled(), { timeout: 3_000 })
    app.reportPollRejections(Array.from({ length: 4_000 }, (_unused, rowIndex) => ({
      deviceId: DEVICE_ID, reason: 'invalid_validity' as const, rowIndex,
      anomalyKey: `poll:${rowIndex}`, sourcePositionId: null, canonicalEvidence: {},
    })))
    releaseFirstWrite()

    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 40_000, interval: 200 })
    expect(pollRowsWritten.size).toBe(4_000)
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 256, pendingCount: 0 })
    expect(lossMarker).not.toHaveBeenCalled()
  }, 60_000)

  it('still refuses Finish, visibly, while the rejected rows cannot be recorded, then recovers', async () => {
    let evidenceStorageWorks = false
    const app = await startAppWithUnfinishedHistory({ overrideStore: (store) => ({
      recordIngestRejections: async (input) => {
        if (!evidenceStorageWorks) throw new Error('evidence storage unavailable')
        return store.recordIngestRejections!(input)
      },
    }) })

    await vi.waitFor(() => expect(useIngestHealthStore.getState().evidenceHealth)
      .toMatchObject({ state: 'critical', reason: 'evidence_delivery_unavailable' }), { timeout: 3_000 })
    expect((await app.readCheckpoint()).completed).toBe(0)
    await expect(app.realStore.listPositions(app.missionId)).resolves.toHaveLength(0)
    await expect(app.finishMission()).rejects.toThrow(/could not be persisted/iu)

    evidenceStorageWorks = true
    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 8_000 })
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 3 })
    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })
  }, 15_000)
})
