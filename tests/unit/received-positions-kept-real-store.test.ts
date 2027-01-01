import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ResumeMissionChoice } from '../../src/components/workspace/resume-mission-choice'

import { useMissionStore } from '../../src/features/mission/mission-store'
import type { Mission, MissionReplayReadResult, MissionStore, PersistTrackingHistoryBatchInput } from '../../src/infrastructure/mission-store/tauri-mission-store'
import {
  createPollingManager,
  type PollingManager,
  type TrackingPollerClient,
} from '../../src/features/tracking/polling-manager'
import { createRejectionEvidenceDelivery } from '../../src/features/tracking/rejection-evidence-delivery'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { resolveParticipantMissionId } from '../../src/features/participants/participant-mission-context'
import { startTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'

// DON-462: history Traccar has already answered is saved to the mission that
// asked for it, even when tracking stops or pauses first. The real poller,
// tracking runtime, evidence custody and SQLite store run together; only the
// Traccar client is scripted.

type BulkInput = { readonly mission_id: string; readonly positions: readonly unknown[] }
type DeliveryStore = Parameters<typeof createRejectionEvidenceDelivery>[0]['missionStore']
type RealStore = Required<Pick<MissionStore, 'addMissionParticipant' | 'removeMissionParticipant' | 'listMissionParticipants'
  | 'listParticipantBackfillCheckpoints' | 'upsertParticipantBackfillCheckpoint'>> & {
  readonly getRecoverableMission: () => Promise<Mission | null>
  readonly holdMissionForRecovery: (id: string) => Promise<Mission>
  readonly resumeRecoveredMission: (id: string) => Promise<Mission>
  readonly finishMission: (id: string) => Promise<Mission>
  readonly readMissionReplay: (input: { missionId: string; selectedTime: string; trackLimit: number }) => Promise<MissionReplayReadResult>
  readonly persistTrackingHistoryBatch: (input: PersistTrackingHistoryBatchInput) => Promise<unknown>
  readonly close: () => void
  readonly prepareClose: () => Promise<void>
  readonly getActiveMission: () => Promise<{ readonly id: string } | null>
  readonly getIngestEvidenceHealth: (missionId: string) => Promise<{ readonly state: string; readonly reason: string | null }>
  readonly recordIngestRejections: DeliveryStore['recordIngestRejections']
  readonly recordIngestEvidenceLoss: NonNullable<DeliveryStore['recordIngestEvidenceLoss']>
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<{ readonly id: string }>
  readonly upsertDevice: (input: Record<string, unknown>) => Promise<unknown>
  readonly persistTrackingPositionsBulk: (input: BulkInput) => Promise<Record<string, unknown>>
  readonly withdrawOpenMissionHistoryClaims: () => Promise<void>
  readonly listTrackingHistoryCheckpoints: (missionId: string) => Promise<readonly {
    readonly device_id: string
    readonly history_from: string
    readonly reconciled_until: string
  }[]>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string }[]>
  readonly listPositions: (missionId: string) => Promise<readonly {
    readonly source_position_id: string | null
    readonly device_id: string
    readonly timestamp: string
  }[]>
}
type SqliteReader = {
  readonly exec: (sql: string) => unknown
  readonly prepare: (sql: string) => { readonly get: (...values: unknown[]) => unknown; readonly all: (...values: unknown[]) => unknown[] }
  readonly close: () => void
}

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}
const { hasUnreconciledCoverageHistory } = require('../../electron/coverage-history-completeness.cjs') as {
  readonly hasUnreconciledCoverageHistory: (database: SqliteReader, missionId: string, deviceIds: readonly string[]) => boolean
}
const { createRendererTeardownCoordinator } = require('../../electron/renderer-teardown-coordinator.cjs') as {
  readonly createRendererTeardownCoordinator: (dependencies: { readonly ipcMain: unknown; readonly missionStore: RealStore }) => {
    readonly markRendererUnavailable: () => Promise<unknown>
    readonly dispose: () => void
  }
}
const Database = require('better-sqlite3') as new (file: string, options: { readonly readonly: boolean }) => SqliteReader

const DEVICES = ['tracker-1', 'tracker-2', 'tracker-3']
const HOUR_MS = 60 * 60 * 1000
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  useMissionStore.setState(useMissionStore.getInitialState())
})

/** Drains background start-up work before closing, as the app does on quit. */
async function closeStore(store: RealStore): Promise<void> {
  await store.prepareClose()
  store.close()
}

function fix(id: string, device_id: string, timestamp: string): NormalizedTrackingPosition {
  return {
    id, device_id, lat: 52.1, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
    timestamp, timestamp_source: 'fix', fix_time_unverified: false, source: 'traccar',
    data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }
}

type HistoryRequest = { readonly deviceId: string; readonly from: Date; readonly to: Date; readonly signal: AbortSignal | undefined }

/** Runs the real tracking stack over a mission that began `missionHours` ago. */
async function startTracking(options: {
  readonly missionHours: number
  readonly recheckMs?: number
  /** Selects every tracker for the mission and wires the selection as the app does by default. */
  readonly participants?: boolean
  readonly useSavedRoster?: boolean
  readonly providerDevices?: () => readonly string[]
  /** Opens a crashed run's files instead of creating a mission. */
  readonly restart?: { readonly userDataPath: string; readonly missionId: string; readonly historyFrom: Date }
  /** Fixes already saved and drawn when tracking starts, as after a restart. */
  readonly savedEarlier?: readonly NormalizedTrackingPosition[]
  readonly answer: (request: HistoryRequest, historyFrom: Date) => Promise<readonly NormalizedTrackingPosition[]>
}) {
  const userDataPath = options.restart?.userDataPath
    ?? await mkdtemp(path.join(tmpdir(), 'sartracker-received-positions-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const store = createElectronMissionStore({ userDataPath })
  cleanups.push(() => closeStore(store))
  const historyFrom = options.restart?.historyFrom ?? new Date(Date.now() - options.missionHours * HOUR_MS)
  const missionId = options.restart?.missionId ?? (await store.createMission({ name: 'Received positions', start_time: historyFrom.toISOString() })).id
  for (const id of DEVICES) {
    await store.upsertDevice({ mission_id: missionId, device_id: id, name: id, color: '#336699', status: 'online' })
  }
  const savedEarlier = options.savedEarlier ?? []
  if (savedEarlier.length > 0) {
    await store.persistTrackingPositionsBulk({
      mission_id: missionId,
      positions: savedEarlier.map(({ id, ...row }) => ({ ...row, source_position_id: id })),
    })
  }
  /** Sets the mission's phase as the mission panel does. */
  const setPhase = (phase: 'active' | 'paused') => useMissionStore.setState({
    phase,
    currentMission: {
      id: missionId, name: 'Received positions', status: phase, start_time: historyFrom.toISOString(),
      pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
    },
  })
  setPhase('active')
  const custody = createRejectionEvidenceDelivery({ missionStore: store, applyRejections: vi.fn(), applyEvidenceHealth: vi.fn() })
  cleanups.push(() => custody.dispose())
  const recordMissionEvidenceLoss = vi.fn(custody.recordMissionEvidenceLoss)
  const selected = options.useSavedRoster ? createParticipationScope({
    participants: await store.listMissionParticipants(missionId),
    membershipEvents: [],
    backfillCheckpoints: await store.listParticipantBackfillCheckpoints(missionId),
  }) : createParticipationScope({
    participants: DEVICES.map((id) => ({
      id, mission_id: missionId, kind: 'device' as const, traccar_device_id: id, mission_team_id: null,
      traccar_group_id: null, team_name: null, provenance: 'explicit' as const, added_by: 'Synthetic coordinator',
      effective_from: historyFrom.toISOString(), added_at: historyFrom.toISOString(), removed_at: null, removed_by: null,
    })),
    membershipEvents: [],
  })
  const nobody = createParticipationScope({ participants: [], membershipEvents: [] })
  const participantMissionId = () => resolveParticipantMissionId(useMissionStore.getState())
  const saves = {
    beforeFixes: async (): Promise<void> => undefined,
    /** Runs as a save or request record begins, before it reads the participant selection. */
    onTurn: (): void => undefined,
  }
  const snapshots: TrackingSnapshot[] = []
  const statusModes: string[] = []
  let trailReloads = 0
  const client: TrackingPollerClient = {
    authenticate: vi.fn().mockResolvedValue(undefined),
    getDevices: vi.fn(async () => (options.providerDevices?.() ?? DEVICES).map((id) => ({
      device_id: id, name: id, status: 'online' as const, last_seen: new Date().toISOString(), unique_id: id, category: null,
    }))),
    getCurrentPositions: vi.fn().mockResolvedValue([]),
    getBreadcrumbs: vi.fn((deviceId: string, from: Date, to: Date, signal?: AbortSignal) =>
      options.answer({ deviceId, from, to, signal }, historyFrom)),
  }
  let poller!: PollingManager
  const stop = await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' },
    createClient: vi.fn().mockReturnValue(client),
    createPoller: (_client, hooks) => {
      poller = createPollingManager(client, {
        ...hooks,
        onSnapshot: (snapshot, context) => { snapshots.push(snapshot); return hooks.onSnapshot(snapshot, context) },
        intervalMs: 3_600_000,
        historyAntiEntropyIntervalMs: options.recheckMs ?? 3_600_000,
        staleThresholdMs: 3_600_000,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        getHistoryResetKey: () => useMissionStore.getState().currentMission?.id ?? null,
        getPollingMode: () => useMissionStore.getState().phase === 'paused' ? 'paused' : 'active',
        beginMissionEvidenceObservation: custody.beginMissionObservation,
        getInitialBreadcrumbFrom: () => historyFrom,
        ...(options.useSavedRoster ? {
          getParticipantDeviceIds: () => selected.historicalDeviceIdsThrough(new Date().toISOString()),
          getParticipantHistoryStarts: (ids: readonly string[], from: Date, until: Date) => Object.fromEntries(ids.flatMap(id => {
            const start = selected.firstEvidenceTimestampAtOrAfter(id, from.toISOString(), until.toISOString())
            return start === null ? [] : [[id, start]]
          })),
        } : {}),
        getInitialBreadcrumbs: async () => savedEarlier,
        getCanonicalBreadcrumbs: async (id) => {
          trailReloads += 1
          const saved = await store.listPositions(id)
          return {
            positions: saved.map((row) => fix(row.source_position_id!, row.device_id, row.timestamp)),
            totalObservedByDevice: {}, selectionMetadataByDevice: {},
          }
        },
      } as Parameters<typeof createPollingManager>[1])
      return poller
    },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: {
      getActiveMission: (async () => { saves.onTurn(); return store.getActiveMission() }) as never,
      listTrackingHistoryCheckpoints: store.listTrackingHistoryCheckpoints,
      listPositions: vi.fn().mockResolvedValue([]),
      upsertDevice: vi.fn().mockResolvedValue(undefined),
      addPosition: vi.fn().mockRejectedValue(new Error('per-row writer must not be used')),
      persistTrackingPositionsBulk: (async (input: BulkInput) => {
        if (input.positions.length > 0) await saves.beforeFixes()
        return store.persistTrackingPositionsBulk(input)
      }) as never,
    },
    applySnapshot: vi.fn(),
    applyStatus: (status) => { statusModes.push(status.mode) },
    recordMissionEvidenceLoss,
    beginMissionEvidenceObservation: custody.beginMissionObservation,
    registerMissionEvidenceSettler: custody.registerMissionObservationSettler,
    ...(!options.participants && !options.useSavedRoster ? {} : {
      missionModelEnabled: true,
      // The app's participant selection follows the open mission and is empty after leaving it.
      readParticipationScope: () => participantMissionId() === missionId ? selected : nobody,
      readParticipationScopeMissionId: participantMissionId,
      readParticipationScopeStatus: () => 'ready' as const,
      subscribeParticipationScope: () => () => undefined,
    }),
    writeCache: false,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  })
  cleanups.push(() => stop())
  poller.start()
  /** Opens what is on disk in `folder`, as a restarted app would, and asks whether history may be missing. */
  const historyMayBeMissing = (folder = userDataPath): boolean => {
    const reader = new Database(path.join(folder, 'mission-store.sqlite'), { readonly: true })
    try {
      return hasUnreconciledCoverageHistory(reader, missionId, DEVICES)
    } finally {
      reader.close()
    }
  }
  return {
    missionId, historyFrom, store, stop, setPhase, saves, recordMissionEvidenceLoss, snapshots, userDataPath, historyMayBeMissing,
    statusModes,
    trailReloads: () => trailReloads,
    drawnIds: () => (snapshots.at(-1)?.breadcrumbs ?? []).map(({ id }) => id).sort(),
    pollNow: () => poller.requestPollNow(),
    savedIds: async (from: RealStore = store) =>
      (await from.listPositions(missionId)).map(({ source_position_id }) => source_position_id).sort(),
  }
}

/** A request that ends only when the poller cancels it. */
const unanswered = (signal: AbortSignal | undefined): Promise<never> => new Promise((_resolve, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
})

/** True for the first catch-up window, which starts at the mission start. */
const isFirstCatchUpWindow = ({ from }: HistoryRequest, historyFrom: Date): boolean => from.getTime() === historyFrom.getTime()

const inWindow = (id: string, { deviceId, from }: HistoryRequest) =>
  fix(id, deviceId, new Date(from.getTime() + 60_000).toISOString())

describe('positions already received from the tracking server [DON-462]', () => {
  /** Two trackers' catch-up replies arrive; the third tracker never answers. */
  async function receiveTwoOfThree() {
    let received = 0
    const tracking = await startTracking({
      missionHours: 3,
      answer: async (request, historyFrom) => {
        if (!isFirstCatchUpWindow(request, historyFrom)) return []
        if (request.deviceId === 'tracker-3') return unanswered(request.signal)
        received += 1
        return [inWindow(`${request.deviceId}-early`, request)]
      },
    })
    await vi.waitFor(() => { expect(received).toBe(2) }, { timeout: 10_000 })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    return tracking
  }

  it('saves them when tracking stops while another tracker is still unanswered', async () => {
    const tracking = await receiveTwoOfThree()
    await tracking.stop()
    // Saved by the time stop resolves, so an app that then closes loses nothing.
    await expect(tracking.savedIds()).resolves.toEqual(['tracker-1-early', 'tracker-2-early'])
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
    // The tracker that never answered still shows as possibly missing history.
    expect(tracking.historyMayBeMissing()).toBe(true)
  }, 30_000)

  it('records a durable loss when they cannot be saved at stop', async () => {
    const tracking = await receiveTwoOfThree()
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
    tracking.saves.beforeFixes = async () => { throw new Error('disk full') }
    await tracking.stop()
    await expect(tracking.savedIds()).resolves.toEqual([])
    expect(tracking.recordMissionEvidenceLoss).toHaveBeenCalledWith(tracking.missionId, 'mission_persistence_failed')
    await expect(tracking.store.getIngestEvidenceHealth(tracking.missionId)).resolves.toMatchObject({
      state: 'critical', reason: 'mission_persistence_failed',
    })
  }, 30_000)

  it('saves a late upload whose re-check reply lands as tracking stops', async () => {
    const startedAt = Date.now()
    let rechecking = false
    const tracking = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      answer: async (request) => {
        if (request.deviceId !== 'tracker-1' || rechecking || Date.now() < startedAt + 1_500) return []
        rechecking = true
        await unanswered(request.signal).catch(() => undefined)
        return [inWindow('late-upload', request)]
      },
    })
    await vi.waitFor(() => { expect(rechecking).toBe(true) }, { timeout: 10_000 })
    await tracking.stop()
    await expect(tracking.savedIds()).resolves.toEqual(['late-upload'])
  }, 30_000)

  it('saves a late upload received during a pause, and draws it after the mission resumes', async () => {
    const startedAt = Date.now()
    let reply: (() => void) | null = null
    const tracking = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      answer: async (request) => {
        if (request.deviceId !== 'tracker-1' || Date.now() < startedAt + 1_500) return []
        if (reply === null) await new Promise<void>((resolve) => { reply = resolve })
        return request.from.getTime() < startedAt - HOUR_MS / 2 ? [inWindow('late-upload', request)] : []
      },
    })
    await vi.waitFor(() => { expect(reply).not.toBeNull() }, { timeout: 10_000 })
    tracking.setPhase('paused')
    reply!()
    await vi.waitFor(async () => { await expect(tracking.savedIds()).resolves.toEqual(['late-upload']) }, { timeout: 5_000 })
    const drawn = () => (tracking.snapshots.at(-1)?.breadcrumbs ?? []).some(({ id }) => id === 'late-upload')
    expect(drawn()).toBe(false)
    tracking.setPhase('active')
    // Well before the next re-check, which would find nothing new to draw.
    await vi.waitFor(() => { expect(drawn()).toBe(true) }, { timeout: 1_000 })
  }, 30_000)

  it('saves a reply to the mission that asked for it after the app has left that mission', async () => {
    const startedAt = Date.now()
    let reply: (() => void) | null = null
    const tracking = await startTracking({
      // Longer than one window, so the held re-check starts after the mission did.
      missionHours: 3,
      recheckMs: 1_500,
      answer: async (request, historyFrom) => {
        if (request.deviceId !== 'tracker-1' || reply !== null || Date.now() < startedAt + 1_500) return []
        expect(request.from.getTime()).toBeGreaterThan(historyFrom.getTime())
        await new Promise<void>((resolve) => { reply = resolve })
        return [inWindow('late-upload', request)]
      },
    })
    await vi.waitFor(() => { expect(reply).not.toBeNull() }, { timeout: 10_000 })
    useMissionStore.setState(useMissionStore.getInitialState())
    tracking.pollNow()
    // Lets the poller drop its history work for the mission first.
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    reply!()
    await vi.waitFor(async () => { await expect(tracking.savedIds()).resolves.toEqual(['late-upload']) }, { timeout: 5_000 })
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalledWith(tracking.missionId, expect.anything())
    const drawn = tracking.snapshots.flatMap(({ breadcrumbs }) => breadcrumbs).map(({ id }) => id)
    expect(drawn).not.toContain('late-upload')
  }, 30_000)

  it.each([
    ['no other mission open', {}],
    ['a finished mission open for review', { governanceMission: { id: 'other-mission' } }],
  ])('records a loss, never an empty save, when the mission has been left with %s', async (_name, opened) => {
    const startedAt = Date.now()
    let reply: (() => void) | null = null
    const tracking = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      participants: true,
      answer: async (request) => {
        if (request.deviceId !== 'tracker-1' || reply !== null || Date.now() < startedAt + 1_500) return []
        await new Promise<void>((resolve) => { reply = resolve })
        return [inWindow('late-upload', request)]
      },
    })
    await vi.waitFor(() => { expect(reply).not.toBeNull() }, { timeout: 10_000 })
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
    useMissionStore.setState({ ...useMissionStore.getInitialState(), ...opened } as never)
    reply!()
    await vi.waitFor(async () => {
      await expect(tracking.store.getIngestEvidenceHealth(tracking.missionId)).resolves.toMatchObject({
        state: 'critical', reason: 'mission_persistence_failed',
      })
    }, { timeout: 5_000 })
    await expect(tracking.savedIds()).resolves.toEqual([])
  }, 30_000)

  it('records no loss when the mission is left while an empty reply waits for another tracker', async () => {
    let answered = 0
    let asked = false
    let reply!: () => void
    const replied = new Promise<void>((resolve) => { reply = resolve })
    const tracking = await startTracking({
      missionHours: 3,
      participants: true,
      answer: async (request, historyFrom) => {
        if (!isFirstCatchUpWindow(request, historyFrom)) return []
        if (request.deviceId === 'tracker-3') { asked = true; await replied } else answered += 1
        return []
      },
    })
    await vi.waitFor(() => { expect(asked).toBe(true); expect(answered).toBeGreaterThanOrEqual(2) }, { timeout: 10_000 })
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    useMissionStore.setState(useMissionStore.getInitialState())
    reply()
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    await tracking.stop()
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
    await expect(tracking.store.getIngestEvidenceHealth(tracking.missionId)).resolves.toMatchObject({ state: 'healthy' })
    // Nothing is claimed as read either.
    expect(tracking.historyMayBeMissing()).toBe(true)
  }, 30_000)

  it('records no loss when the mission is left as the save of an empty reply begins', async () => {
    let answered = 0
    const tracking = await startTracking({
      missionHours: 1,
      participants: true,
      answer: async () => { answered += 1; return [] },
    })
    let left = false
    tracking.saves.onTurn = () => {
      if (answered < DEVICES.length || left) return
      left = true
      useMissionStore.setState(useMissionStore.getInitialState())
    }
    await vi.waitFor(() => { expect(left).toBe(true) }, { timeout: 10_000 })
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    await tracking.stop()
    expect(tracking.recordMissionEvidenceLoss).not.toHaveBeenCalled()
    await expect(tracking.store.getIngestEvidenceHealth(tracking.missionId)).resolves.toMatchObject({ state: 'healthy' })
    expect(tracking.historyMayBeMissing()).toBe(true)
  }, 30_000)

  it('shows that history may be missing after a crash between a reply and its save', async () => {
    const tracking = await startTracking({
      missionHours: 3,
      answer: async (request, historyFrom) => isFirstCatchUpWindow(request, historyFrom)
        ? [inWindow(`${request.deviceId}-early`, request)] : [],
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let saving = false
    tracking.saves.beforeFixes = () => { saving = true; return released }
    await vi.waitFor(() => { expect(saving).toBe(true) }, { timeout: 10_000 })
    // The disk exactly as a crash would leave it: answered, not yet saved.
    const crashed = await mkdtemp(path.join(tmpdir(), 'sartracker-received-crash-'))
    cleanups.push(() => rm(crashed, { recursive: true, force: true }))
    await cp(tracking.userDataPath, crashed, { recursive: true })
    release()

    const restarted = createElectronMissionStore({ userDataPath: crashed })
    cleanups.push(() => closeStore(restarted))
    await expect(tracking.savedIds(restarted)).resolves.toEqual([])
    expect(tracking.historyMayBeMissing(crashed)).toBe(true)
  }, 30_000)

  // A re-check covers history already marked complete, so the stored request
  // target alone shows no gap. Main withdraws the claim when it finds the crash.
  it.each([false, true])('shows history may be missing after a crash in a re-check, until the next run saves it (upgrade=%s)', async (upgrade) => {
    const startedAt = Date.now()
    const tracking = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      answer: async (request) => request.deviceId === 'tracker-1' && Date.now() > startedAt + 1_500
        && request.from.getTime() < startedAt - HOUR_MS / 2 ? [inWindow('late-upload', request)] : [],
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let saving = false
    tracking.saves.beforeFixes = () => { saving = true; return released }
    await vi.waitFor(() => { expect(saving).toBe(true) }, { timeout: 10_000 })
    const crashed = await mkdtemp(path.join(tmpdir(), 'sartracker-received-crash-'))
    cleanups.push(() => rm(crashed, { recursive: true, force: true }))
    await cp(tracking.userDataPath, crashed, { recursive: true })
    release()
    await tracking.stop()
    expect(tracking.historyMayBeMissing(crashed)).toBe(false)

    // What main runs at start-up after an unclean exit, before any window opens.
    const reopened = createElectronMissionStore({ userDataPath: crashed })
    const coordinator = createRendererTeardownCoordinator({ ipcMain: { on: vi.fn(), removeListener: vi.fn() }, missionStore: reopened })
    await coordinator.markRendererUnavailable()
    coordinator.dispose()
    expect(tracking.historyMayBeMissing(crashed)).toBe(true)
    // One audit event, and nothing more to withdraw if the fence runs again.
    await reopened.withdrawOpenMissionHistoryClaims()
    const events = await reopened.listMissionEvents(tracking.missionId)
    expect(events.filter(({ event_type }) => event_type === 'tracking_history_recheck_required')).toHaveLength(1)
    const id = tracking.missionId
    const replay = (store: RealStore) => store.readMissionReplay({ missionId: id, selectedTime: new Date().toISOString(), trackLimit: 100 })
    const mission = await reopened.holdMissionForRecovery(id)
    expect(mission).toMatchObject({ history_recheck_required: true })
    const screen = document.createElement('div')
    screen.innerHTML = renderToStaticMarkup(createElement(ResumeMissionChoice, {
      mission, busy: false, onStartNew: vi.fn(), onResume: vi.fn(),
    }))
    expect(screen.textContent).toMatch(/tracking history may be missing/i)
    expect(screen.querySelector<HTMLButtonElement>('[data-testid=start-screen-start-new-instead]')?.disabled).toBe(true)
    expect(screen.querySelector<HTMLButtonElement>('[data-testid=start-screen-resume-btn]')?.disabled).toBe(false)
    expect((await replay(reopened)).limitations.map(item => item.code)).toContain('history_recheck_required')
    await expect(reopened.finishMission(id)).rejects.toThrow(/tracking history/i)
    await closeStore(reopened)

    if (upgrade) {
      // Earlier builds saved the reset and its matching audit event without the new target.
      const old = new Database(path.join(crashed, 'mission-store.sqlite'), { readonly: false })
      try { old.exec('ALTER TABLE tracking_history_checkpoints DROP COLUMN recheck_until') } finally { old.close() }
    }

    // Neither another cold start nor the act of resuming proves the reply was saved.
    const cold = createElectronMissionStore({ userDataPath: crashed })
    expect(await cold.getRecoverableMission()).toMatchObject({ history_recheck_required: true })
    await cold.resumeRecoveredMission(id)
    await expect(cold.finishMission(id)).rejects.toThrow(/tracking history/i)
    await closeStore(cold)

    const restarted = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      restart: { userDataPath: crashed, missionId: tracking.missionId, historyFrom: tracking.historyFrom },
      answer: async (request) => request.deviceId === 'tracker-1'
        && request.from.getTime() < startedAt - HOUR_MS / 2 ? [inWindow('late-upload', request)] : [],
    })
    await vi.waitFor(async () => { await expect(restarted.savedIds()).resolves.toEqual(['late-upload']) }, { timeout: 10_000 })
    await vi.waitFor(() => { expect(restarted.historyMayBeMissing()).toBe(false) }, { timeout: 10_000 })
    expect((await replay(restarted.store)).limitations.map(item => item.code)).not.toContain('history_recheck_required')
    await expect(restarted.store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  }, 30_000)

  it.each([false, true])('retries a failed reread for a stood-down tracker (restart with radio absent=%s)', async (restart) => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-stood-down-'))
    cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
    const store = createElectronMissionStore({ userDataPath })
    const historyFrom = new Date(Date.now() - HOUR_MS)
    const start = historyFrom.toISOString()
    const joined = new Date(+historyFrom + 600_000).toISOString()
    const { id } = await store.createMission({ name: 'Stood down', start_time: start })
    const device = DEVICES[0]!
    await store.upsertDevice({ mission_id: id, device_id: device, name: device, color: '#336699', status: 'online' })
    const participant = await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: device, effective_from: joined, confirmed_by: 'Exercise' })
    for (const cp of await store.listParticipantBackfillCheckpoints(id)) {
      await store.upsertParticipantBackfillCheckpoint({ ...cp, reconciled_until: cp.window_to, completed: true })
    }
    await store.persistTrackingHistoryBatch({ mission_id: id, positions: [], checkpoints: [
      { device_id: device, history_from: joined, reconciled_from: joined, reconciled_until: new Date().toISOString() },
    ] })
    const removed = await store.removeMissionParticipant({ mission_id: id, participant_id: participant.id, removed_by: 'Exercise' })
    await store.withdrawOpenMissionHistoryClaims()
    await closeStore(store)
    const before = fix('before-removal', device, new Date(+historyFrom + 900_000).toISOString())
    const after = fix('after-removal', device, new Date(Date.parse(removed.removed_at!) + 1).toISOString())
    let failing = true
    let listed = true
    let attempts = 0
    let rosters = 0
    const open = (folder: string) => startTracking({
      missionHours: 1, useSavedRoster: true, restart: { userDataPath: folder, missionId: id, historyFrom },
      providerDevices: () => { rosters++; return listed ? DEVICES : DEVICES.slice(1) },
      answer: async ({ deviceId, from, to }) => {
        if (deviceId !== device) return []
        attempts++
        if (failing) throw new Error('Synthetic history outage')
        return [before, after].filter(row => Date.parse(row.timestamp) >= +from && Date.parse(row.timestamp) <= +to)
      },
    })
    let tracking = await open(userDataPath)
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(0))
    await expect(tracking.store.finishMission(id)).rejects.toThrow(/tracking history/i)
    expect(await tracking.savedIds()).toEqual([])
    const failedRequests = attempts
    if (restart) {
      await tracking.stop()
      const copy = await mkdtemp(path.join(tmpdir(), 'sartracker-still-absent-'))
      await cp(userDataPath, copy, { recursive: true })
      listed = false
      rosters = 0
      tracking = await open(copy)
      await vi.waitFor(() => expect(rosters).toBeGreaterThan(0))
      await expect(tracking.store.finishMission(id)).rejects.toThrow(/tracking history/i)
      listed = true
      tracking.pollNow()
    }
    failing = false
    await vi.waitFor(async () => expect(await tracking.savedIds()).toEqual(['before-removal']), { timeout: 8000 })
    expect(attempts).toBeGreaterThan(failedRequests)
    expect(await tracking.store.getRecoverableMission()).not.toHaveProperty('history_recheck_required')
    expect((await tracking.store.listMissionParticipants(id))[0]?.removed_at).toBe(removed.removed_at)
    await expect(tracking.store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  }, 15_000)

  it.each([false, true])('only an interruption requires the original ranges to be reread (loss=%s)', async (loss) => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-history-resume-'))
    cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
    const store = createElectronMissionStore({ userDataPath })
    cleanups.push(() => closeStore(store))
    const start = new Date(Date.now() - HOUR_MS).toISOString()
    const middle = new Date(Date.now() - 30 * 60_000).toISOString()
    const end = new Date(Date.now() - 10 * 60_000).toISOString()
    const { id } = await store.createMission({ name: 'Interrupted history', start_time: start })
    const devices = ['present', 'away']
    for (const device_id of devices) {
      await store.upsertDevice({ mission_id: id, device_id, name: device_id, color: '#336699', status: 'online' })
    }
    const save = (device_id: string, reconciled_from: string, reconciled_until: string) =>
      store.persistTrackingHistoryBatch({ mission_id: id, positions: [],
        checkpoints: [{ device_id, history_from: start, reconciled_from, reconciled_until }] })
    await save('present', start, end)
    // The second tracker was interrupted even before its first answer.
    await store.persistTrackingHistoryBatch({ mission_id: id, positions: [], checkpoints: [],
      requests: [{ device_id: 'away', history_from: start, requested_until: end }] })
    if (loss) {
      await store.withdrawOpenMissionHistoryClaims()
      await save('present', start, end)
      await save('away', middle, end) // detached suffix
      await store.persistTrackingHistoryBatch({ mission_id: id, positions: [],
        checkpoints: [{ device_id: 'away', history_from: start, reconciled_until: end }] }) // unknown start
      await expect(store.finishMission(id)).rejects.toThrow(/tracking history/i)
      await save('away', start, middle)
      await expect(store.finishMission(id)).rejects.toThrow(/tracking history/i)
      await store.persistTrackingHistoryBatch({ mission_id: id, positions: [], checkpoints: [],
        requests: [{ device_id: 'away', history_from: start, requested_until: new Date().toISOString() }] })
      await save('away', middle, end)
    }
    // Ordinary later requests and the tail before Finish do not extend the recovery hold.
    await expect(store.finishMission(id)).resolves.toMatchObject({ status: 'finished' })
  })

  it.each([
    ['while a background worker is writing', false],
    ['after a failed quit has stopped the store taking writes', true],
  ])('withdraws the history claim %s', async (_name, closing) => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-withdraw-busy-'))
    cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
    const store = createElectronMissionStore({ userDataPath })
    cleanups.push(() => closeStore(store))
    const from = new Date(Date.now() - HOUR_MS).toISOString()
    const until = new Date().toISOString()
    const { id } = await store.createMission({ name: 'Busy store', start_time: from })
    await store.upsertDevice({ mission_id: id, device_id: 'tracker-1', name: 'tracker-1', color: '#336699', status: 'online' })
    await store.persistTrackingPositionsBulk({
      mission_id: id, positions: [], checkpoints: [{ device_id: 'tracker-1', history_from: from, reconciled_until: until }],
    } as BulkInput)
    if (closing) await store.prepareClose()
    // Another connection on another thread holds the write lock, then commits.
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads')
      const db = new (require(workerData.sqlite))(workerData.file)
      db.exec('BEGIN IMMEDIATE')
      db.prepare("INSERT INTO metadata (key, value) VALUES ('synthetic-busy', '1')").run()
      parentPort.postMessage('locked')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
      db.exec('COMMIT')
      db.close()
    `, { eval: true, workerData: { sqlite: require.resolve('better-sqlite3'), file: path.join(userDataPath, 'mission-store.sqlite') } })
    const exited = new Promise((resolve) => { worker.once('exit', resolve) })
    cleanups.push(async () => { await exited })
    await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject) })
    await store.withdrawOpenMissionHistoryClaims()
    const [checkpoint] = await store.listTrackingHistoryCheckpoints(id)
    expect(checkpoint).toMatchObject({ history_from: from, reconciled_until: from })
  }, 30_000)

  it.each([
    ['while the store is open', false],
    ['while a quit is draining the store', true],
  ])('withdraws the history claim after a save queued before it, %s', async (_name, closing) => {
    const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-withdraw-queued-'))
    cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
    const store = createElectronMissionStore({ userDataPath })
    cleanups.push(() => closeStore(store))
    const from = new Date(Date.now() - HOUR_MS).toISOString()
    const until = new Date().toISOString()
    const { id } = await store.createMission({ name: 'Queued save', start_time: from })
    await store.upsertDevice({ mission_id: id, device_id: 'tracker-1', name: 'tracker-1', color: '#336699', status: 'online' })
    // Starts at the history start, so it joins even a checkpoint that was withdrawn.
    const save = () => store.persistTrackingPositionsBulk({
      mission_id: id, positions: [],
      checkpoints: [{ device_id: 'tracker-1', history_from: from, reconciled_until: until, reconciled_from: from }],
    } as BulkInput)
    await save()
    const queued = [save(), save()]
    const closed = closing ? store.prepareClose() : Promise.resolve()
    await store.withdrawOpenMissionHistoryClaims()
    await Promise.all([...queued, closed])
    const [checkpoint] = await store.listTrackingHistoryCheckpoints(id)
    expect(checkpoint).toMatchObject({ history_from: from, reconciled_until: from })
    const reader = new Database(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      expect(hasUnreconciledCoverageHistory(reader, id, ['tracker-1'])).toBe(true)
    } finally {
      reader.close()
    }
  }, 30_000)
})

describe('the live trail after Pause and Resume', () => {
  it('draws fixes a faster tracker saved before a pause cut the refresh short [DON-499]', async () => {
    const startedAt = Date.now()
    const minutesAgo = (minutes: number) => new Date(startedAt - minutes * 60_000).toISOString()
    // Trackers 1 and 2 upload what they buffered; the gap is older than the five-minute overlap.
    const buffered = [
      fix('t1-buffered', 'tracker-1', minutesAgo(20)), fix('t1-newest', 'tracker-1', minutesAgo(1)),
      fix('t2-buffered', 'tracker-2', minutesAgo(18)), fix('t2-newest', 'tracker-2', minutesAgo(1)),
    ]
    let uploaded = false
    let slowAsked = false
    let releaseSlow!: () => void
    const slowAnswered = new Promise<void>((resolve) => { releaseSlow = resolve })
    const tracking = await startTracking({
      missionHours: 1,
      savedEarlier: DEVICES.map((id) => fix(`${id}-first`, id, minutesAgo(25))),
      answer: async ({ deviceId, from, to }) => {
        if (!uploaded) return []
        if (deviceId === 'tracker-3' && !slowAsked) { slowAsked = true; await slowAnswered }
        return buffered.filter((row) => row.device_id === deviceId
          && Date.parse(row.timestamp) >= from.getTime() && Date.parse(row.timestamp) <= to.getTime())
      },
    })
    // The first catch-up finishes with nothing new and reloads the trail once.
    await vi.waitFor(() => { expect(tracking.trailReloads()).toBeGreaterThan(0) }, { timeout: 10_000 })
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    const reloadsBefore = tracking.trailReloads()

    uploaded = true
    tracking.pollNow()
    const everySavedId = [...DEVICES.map((id) => `${id}-first`), ...buffered.map(({ id }) => id)].sort()
    await vi.waitFor(async () => {
      expect(slowAsked).toBe(true)
      await expect(tracking.savedIds()).resolves.toEqual(everySavedId)
    }, { timeout: 10_000 })
    tracking.setPhase('paused')
    await vi.waitFor(() => { expect(tracking.statusModes.at(-1)).toBe('idle') }, { timeout: 2_000 })
    const statusesBeforeAnswer = tracking.statusModes.length
    releaseSlow()
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    expect(tracking.drawnIds()).not.toContain('t1-buffered')
    expect(tracking.statusModes.slice(statusesBeforeAnswer)).not.toContain('online')

    tracking.setPhase('active')
    // The drawn trail holds exactly what the store holds, without a restart.
    await vi.waitFor(() => { expect(tracking.drawnIds()).toEqual(everySavedId) }, { timeout: 2_000 })
    // One store read pays for it; later polls read nothing more.
    for (let poll = 0; poll < 3; poll += 1) {
      tracking.pollNow()
      await new Promise((resolve) => { setTimeout(resolve, 100) })
    }
    expect(tracking.trailReloads()).toBe(reloadsBefore + 1)
  }, 30_000)

  it('draws a late upload whose save was still being written when the mission paused [DON-498]', async () => {
    const startedAt = Date.now()
    const tracking = await startTracking({
      missionHours: 1,
      recheckMs: 1_500,
      answer: async (request) => request.deviceId === 'tracker-1' && Date.now() > startedAt + 1_500
        && request.from.getTime() < startedAt - HOUR_MS / 2 ? [inWindow('late-upload', request)] : [],
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => { release = resolve })
    let saving = false
    tracking.saves.beforeFixes = () => { saving = true; return released }
    await vi.waitFor(() => { expect(saving).toBe(true) }, { timeout: 10_000 })
    tracking.setPhase('paused')
    release()
    await vi.waitFor(async () => { await expect(tracking.savedIds()).resolves.toEqual(['late-upload']) }, { timeout: 5_000 })
    expect(tracking.drawnIds()).toEqual([])
    tracking.setPhase('active')
    // Well before the next re-check, which would find nothing new to draw.
    await vi.waitFor(() => { expect(tracking.drawnIds()).toEqual(['late-upload']) }, { timeout: 1_000 })
  }, 30_000)
})
