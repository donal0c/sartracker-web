import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import {
  startMissionReviewRuntime,
  type MissionReviewRuntimeState,
  type StartMissionReviewRuntimeDependencies,
} from '../../src/features/mission-review/start-mission-review-runtime'

const require = createRequire(import.meta.url)
type ReplayRunner = (input: Readonly<Record<string, unknown>>) => Promise<unknown>
type RealStore = StartMissionReviewRuntimeDependencies['missionStore'] & {
  readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}
const { runMissionReplayInWorker } = require('../../electron/mission-replay-runner.cjs') as {
  readonly runMissionReplayInWorker: ReplayRunner
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Readonly<Record<string, unknown>>) => RealStore
}

it('runs mission B Replay once a cancelled mission A worker finishes a long SQLite call [audit B12]', async () => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-replay-slow-'))
  // A worker inside a long native SQLite call only exits when that call returns.
  const slowWorker = Object.assign(new EventEmitter(), {
    terminate: vi.fn(() => new Promise<number>(() => undefined)),
  })
  const runner = vi.fn<ReplayRunner>((input) => runMissionReplayInWorker({
    ...input,
    ...(runner.mock.calls.length === 1 ? { createWorker: () => slowWorker } : {}),
  }))
  const store = createElectronMissionStore({ userDataPath, runMissionReplayInWorker: runner })
  try {
    const missionA = await store.createMission({ name: 'Mission A' })
    await store.finishMission(missionA.id)
    const missionB = await store.createMission({ name: 'Mission B' })
    const states: MissionReviewRuntimeState[] = []
    const runtime = await startMissionReviewRuntime({
      missionStore: store,
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: (state) => { states.push(state) },
    })
    const time = '2026-04-10T08:20:00.000Z'
    await runtime.load(missionA.id)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const replayA = runtime.seekReplay(time)
    while (runner.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve))
    await runtime.selectMission(missionB.id)
    expect(slowWorker.terminate).toHaveBeenCalledOnce()
    const replayB = runtime.seekReplay(time)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(runner).toHaveBeenCalledOnce()
    slowWorker.emit('exit', 1)
    vi.useRealTimers()
    await Promise.all([replayA, replayB])

    expect(states.at(-1)).toMatchObject({
      selectedMissionId: missionB.id,
      replay: { loading: false, error: null, result: { missionId: missionB.id } },
    })
    expect(runner).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
    slowWorker.emit('exit', 1)
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
