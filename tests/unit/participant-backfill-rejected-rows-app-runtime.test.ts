import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AutosaveStore } from '../../src/features/persistence/mission-autosave'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
import type { CoreFeatureRuntimeHandles } from '../../src/features/runtime/start-core-feature-runtimes'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B13: the whole application wiring, from the Traccar reply to the real
// SQLite store and the Finish fence. Only the network, the poller and the
// unrelated feature runtimes are replaced.

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) =>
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
    sourceRow(5, windowFromMs + 300_000),
  ]
}

/** Starts the application runtime over a real store holding one unfinished history window. */
async function startAppWithUnfinishedHistory(
  overrideStore: (store: MissionStore & AutosaveStore) => Partial<MissionStore> = () => ({}),
) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-backfill-rejected-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const realStore = createElectronMissionStore({ userDataPath })
  cleanups.push(() => realStore.close())
  const windowFromMs = Date.now() - 3 * HOUR_MS
  const mission = await realStore.createMission({
    name: 'Rejected history rows', start_time: new Date(windowFromMs).toISOString(),
  })
  await realStore.upsertDevice({
    mission_id: mission.id, device_id: DEVICE_ID, name: 'Tracker 1', color: '#ff0000', status: 'online',
  })
  await realStore.upsertParticipantBackfillCheckpoint!({
    mission_id: mission.id, traccar_device_id: DEVICE_ID,
    window_from: new Date(windowFromMs).toISOString(),
    window_to: new Date(windowFromMs + HOUR_MS).toISOString(),
    reconciled_until: new Date(windowFromMs).toISOString(),
    completed: false,
  })
  vi.stubGlobal('sartrackerElectron', {
    traccarHttpRequest: vi.fn(async (request: { readonly url: string }) => ({
      status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        new URL(request.url).pathname.endsWith('/positions') ? mixedHistory(windowFromMs) : [],
      ),
    })),
    traccarHttpCancel: vi.fn().mockResolvedValue(undefined),
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  useMissionStore.setState({ phase: 'active', currentMission: mission })

  let publishStatus: ((status: TrackingConnectionStatus) => void) | undefined
  let operatorStore: MissionStore | undefined
  const runtime = await startAppRuntime({
    registerServiceWorker: vi.fn().mockResolvedValue(undefined),
    isTauriRuntimeAvailable: () => false,
    isElectronRuntimeAvailable: () => true,
    createMissionStore: () => ({ ...realStore, ...overrideStore(realStore) }),
    readRuntimeBootstrapSettings: vi.fn().mockResolvedValue({
      autosaveEnabled: false, autosaveIntervalMs: 45_000, trackingPollIntervalMs: 60_000,
      trackingCacheEnabled: false,
      trackingConfig: { baseUrl: 'https://traccar.invalid', token: 'synthetic' },
    }),
    startCoreFeatureRuntimes: vi.fn().mockImplementation(async (input: { readonly missionStore: MissionStore }) => {
      operatorStore = input.missionStore
      return { dispose: vi.fn() } as unknown as CoreFeatureRuntimeHandles
    }),
    startExactBreadcrumbDotRuntime: () => () => undefined,
    startCoverageRuntime: () => () => undefined,
    createPollingManager: vi.fn().mockImplementation((_client, options) => {
      publishStatus = options.onStatusChange
      return { start: vi.fn(), stop: vi.fn().mockResolvedValue(undefined), requestPollNow: vi.fn() }
    }),
  })
  cleanups.push(() => runtime?.dispose())
  publishStatus!({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null })
  useParticipantStore.setState({ activeMissionId: mission.id, loading: false, error: null })

  return {
    missionId: mission.id,
    realStore,
    /** The same store boundary the operator's Finish button uses. */
    finishMission: () => operatorStore!.finishMission(mission.id),
    readCheckpoint: async () =>
      (await realStore.listParticipantBackfillCheckpoints!(mission.id))[0]!,
  }
}

describe('participant history containing unusable Traccar rows, through the app runtime [audit B13]', () => {
  it('keeps the good fixes, records the bad rows as evidence, and lets the mission finish', async () => {
    const app = await startAppWithUnfinishedHistory()

    await vi.waitFor(async () => {
      expect((await app.readCheckpoint()).completed).toBe(1)
    }, { timeout: 3_000 })
    const saved = await app.realStore.listPositions(app.missionId)
    expect(saved.map((position) => position.source_position_id).sort()).toEqual(['1', '5'])
    await expect(app.realStore.getIngestEvidenceHealth!(app.missionId))
      .resolves.toMatchObject({ rejectedCount: 3, pendingCount: 0 })

    await expect(app.finishMission()).resolves.toMatchObject({ status: 'finished' })
  })

  it('still refuses Finish, visibly, while the rejected rows cannot be recorded, then recovers', async () => {
    let evidenceStorageWorks = false
    const app = await startAppWithUnfinishedHistory((store) => ({
      recordIngestRejections: async (input) => {
        if (!evidenceStorageWorks) throw new Error('evidence storage unavailable')
        return store.recordIngestRejections!(input)
      },
    }))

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
