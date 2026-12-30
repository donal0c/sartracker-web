import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  startMissionReviewRuntime,
  type MissionReviewRuntimeState,
  type StartMissionReviewRuntimeDependencies,
} from '../../src/features/mission-review/start-mission-review-runtime'

const diagnostics = vi.hoisted(() => ({ recordDiagnosticEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../src/features/diagnostics/diagnostic-event-log', () => diagnostics)

const require = createRequire(import.meta.url)
type ReplayOperation = Promise<unknown> & {
  readonly workerExited: Promise<void>
  readonly workerStopFailed: Promise<Error>
}
type ReplayRunner = (input: Readonly<Record<string, unknown>>) => ReplayOperation
type RealStore = StartMissionReviewRuntimeDependencies['missionStore'] & {
  readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly readMissionReplay: (input: Readonly<Record<string, unknown>>, requestId: string) => Promise<unknown>
  readonly cancelMissionReplay: (requestId: string) => Promise<boolean>
  readonly prepareClose: () => Promise<void>
  readonly whenShutdownSettled: () => Promise<void>
  readonly close: () => void
}
const { runMissionReplayInWorker } = require('../../electron/mission-replay-runner.cjs') as {
  readonly runMissionReplayInWorker: ReplayRunner
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Readonly<Record<string, unknown>>) => RealStore
}

/** A worker the runtime cannot stop until the test lets it exit. */
function createStuckWorker(terminate: () => Promise<number>) {
  return Object.assign(new EventEmitter(), { terminate: vi.fn(terminate) })
}

const stopFailures = [
  { name: 'termination rejects', terminate: () => Promise.reject(new Error('terminate failed')) },
  { name: 'the worker never confirms its exit', terminate: () => new Promise<number>(() => undefined) },
] as const
const time = '2026-04-10T08:20:00.000Z'

describe('a Replay worker that cannot be stopped [audit B12]', () => {
  let userDataPath: string | undefined
  let store: RealStore | undefined
  let releaseWorker = (): void => undefined

  afterEach(async () => {
    releaseWorker()
    await store?.prepareClose()
    store?.close()
    if (userDataPath !== undefined) await rm(userDataPath, { recursive: true, force: true })
    store = undefined
    userDataPath = undefined
  })

  /** Opens the real store and runner, replacing only the first physical worker. */
  async function openStoreWithStuckWorker(terminate: () => Promise<number>) {
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-stop-'))
    const stuckWorker = createStuckWorker(terminate)
    releaseWorker = () => { stuckWorker.emit('exit', 1) }
    const runner = vi.fn<ReplayRunner>((input) => runMissionReplayInWorker({
      ...input,
      stopGraceMs: 50,
      ...(runner.mock.calls.length === 1 ? { createWorker: () => stuckWorker } : {}),
    }))
    store = createElectronMissionStore({
      userDataPath, runMissionReplayInWorker: runner, gpxShutdownJoinTimeoutMs: 100,
    })
    const missionA = await store.createMission({ name: 'Mission A' })
    await store.finishMission(missionA.id)
    const missionB = await store.createMission({ name: 'Mission B' })
    return { store, runner, stuckWorker, missionA, missionB }
  }

  for (const { name, terminate } of stopFailures) {
    it(`warns under mission B, refuses its Replay visibly, then recovers when ${name}`, async () => {
      diagnostics.recordDiagnosticEvent.mockClear()
      const { store: realStore, runner, stuckWorker, missionA, missionB } = await openStoreWithStuckWorker(terminate)
      const states: MissionReviewRuntimeState[] = []
      const latest = () => states.at(-1)!
      const runtime = await startMissionReviewRuntime({
        missionStore: realStore,
        layerCatalogStore: { listMetadata: async () => [] },
        applyRuntime: (state) => { states.push(state) },
      })
      await runtime.load(missionA.id)
      const replayA = runtime.seekReplay(time)
      await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce())

      await runtime.selectMission(missionB.id)
      expect(stuckWorker.terminate).toHaveBeenCalledOnce()
      await runtime.seekReplay(time)

      expect(latest()).toMatchObject({
        selectedMissionId: missionB.id,
        replayCancellationFailed: true,
        replay: { loading: false, result: null, error: expect.stringContaining('earlier Replay') },
      })
      expect(diagnostics.recordDiagnosticEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        event: 'replay_cancellation_failed', fields: expect.objectContaining({ stillRunning: true }),
      }))
      // Another attempt while the worker is still alive fails at once and starts no second worker.
      await runtime.seekReplay(time)
      expect(latest().replay).toMatchObject({ loading: false, error: expect.stringContaining('earlier Replay') })
      expect(latest().replay.error).toContain('Do not restart SAR Tracker to clear this')
      expect(runner).toHaveBeenCalledOnce()

      releaseWorker()
      await replayA
      await vi.waitFor(() => expect(latest().replayCancellationFailed).toBe(false))
      await runtime.seekReplay(time)
      expect(latest()).toMatchObject({
        selectedMissionId: missionB.id,
        replay: { loading: false, error: null, result: { missionId: missionB.id } },
      })
      expect(runner).toHaveBeenCalledTimes(2)
    })
  }

  it('keeps the cancelled read pending until its worker exits, then reports a normal cancellation', async () => {
    const { store: realStore, runner, missionA } = await openStoreWithStuckWorker(async () => 1)
    const query = { missionId: missionA.id, selectedTime: time, trackLimit: 1 }
    const outcome = vi.fn()
    const read = realStore.readMissionReplay(query, 'replay-a').catch(outcome)
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce())
    const cancellation = realStore.cancelMissionReplay('replay-a')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(outcome).not.toHaveBeenCalled()

    releaseWorker()
    await expect(cancellation).resolves.toBe(true)
    await read
    expect(outcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'AbortError' }))
  })

  it('refuses to close while the worker is alive, so the Replay error must not advise a restart', async () => {
    const { store: realStore, runner, missionA } = await openStoreWithStuckWorker(
      () => Promise.reject(new Error('terminate failed')),
    )
    const read = realStore.readMissionReplay({ missionId: missionA.id, selectedTime: time, trackLimit: 1 }, 'replay-a')
      .catch(() => undefined)
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce())

    await expect(realStore.prepareClose()).rejects.toMatchObject({ code: 'SHUTDOWN_DEADLINE_EXCEEDED' })
    const settled = vi.fn()
    const shutdown = realStore.whenShutdownSettled().then(settled)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(settled).not.toHaveBeenCalled()

    releaseWorker()
    await shutdown
    await read
    await expect(realStore.prepareClose()).resolves.toBeUndefined()
  })
})
