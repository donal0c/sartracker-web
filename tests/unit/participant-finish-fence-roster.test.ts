import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, expect, it } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import type { ParticipantRuntimeState } from '../../src/features/participants/participant-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

type RealStore = Parameters<typeof startParticipantRuntime>[0]['participantStore'] & {
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<{ readonly id: string }>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly upsertParticipantBackfillCheckpoint: (input: unknown) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

let directory: string | null = null
let store: RealStore | null = null
// The latest state the runtime published.
let lastState: ParticipantRuntimeState | null = null

afterEach(async () => {
  if (store !== null) {
    await store.prepareClose()
    store.close()
  }
  store = null
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
})

type StartRuntime = Pick<Awaited<ReturnType<typeof startParticipantRuntime>>, 'captureStartSelection' | 'completeStart'>

/**
 * Starts a mission as the Start handler does: the selection captured now is
 * written with the mission in one store call. Null when Start is refused at the click.
 */
async function start(
  runtime: StartRuntime,
  missionStore: { readonly createMission: (input: never) => Promise<{ readonly id: string }> },
  input: { readonly name: string; readonly start_time: string },
): Promise<{ readonly id: string } | null> {
  const captured = runtime.captureStartSelection('Mission coordinator')
  if ('refusal' in captured) return null
  const mission = await missionStore.createMission({ ...input, initial_participants: captured.selection } as never)
  await runtime.completeStart(mission.id)
  return mission
}

/** An invented radio in the given group. */
function radio(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: `Radio ${deviceId}`, status: 'online' as const, last_seen: '2026-12-02T10:00:00.000Z',
    unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
  }
}

it('a roster discarded by the Finish fence never makes stale radios eligible for the next Start [DON-402]', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-finish-fence-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
  const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: (state) => { lastState = state } })
  runtime.applyGroups([HILL], { readStartedAt: 100 })
  await runtime.applyRoster([radio('old', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })

  runtime.toggleDraftDevice('solo')
  const first = (await start(runtime, store, { name: 'First Mission', start_time: '2026-12-02T09:00:00.000Z' }))!
  // The first mission's history is complete, so it can finish.
  for (const checkpoint of await store.listParticipantBackfillCheckpoints(first.id)) {
    await store.upsertParticipantBackfillCheckpoint({ ...checkpoint, reconciled_until: checkpoint.window_to, completed: true })
  }
  await runtime.runWithMembershipFinishFence(first.id, () => store!.finishMission(first.id))

  // With the finished mission still open: a group refresh whose device read
  // failed, then a complete roster the Finish fence discards.
  runtime.applyGroups([HILL], { readStartedAt: 200, devicesUnread: true })
  await runtime.applyRoster([radio('current', HILL.group_id)], '2026-12-02T10:30:00.000Z', { complete: true, readStartedAt: 300 })

  runtime.toggleDraftGroup(HILL.group_id)
  // Refused at the click: no second mission, and the stale radio is not enrolled.
  expect(await start(runtime, store, { name: 'Second Mission', start_time: '2026-12-02T10:31:00.000Z' })).toBeNull()
  expect(await store.listMissions()).toHaveLength(1)
})

it('a returning default is not ticked from a roster held while the open finished mission cannot be read [DON-402]', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-held-roster-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
  const OTHER = { group_id: '102', name: 'Other Team', parent_group_id: null }
  // The participant read for the finished mission fails while this is set.
  let failingMissionId: string | null = null
  const realStore = store
  const flakyStore = {
    ...Object.fromEntries(Object.entries(realStore as unknown as Record<string, unknown>)),
    listMissionParticipants: async (missionId: string) => {
      if (missionId === failingMissionId) throw new Error('disk busy')
      return realStore.listMissionParticipants(missionId)
    },
  } as unknown as RealStore
  const runtime = await startParticipantRuntime({ participantStore: flakyStore, applyRuntime: (state) => { lastState = state } })
  runtime.applyGroups([OTHER], { readStartedAt: 100 })
  await runtime.applyRoster([radio('old', HILL.group_id)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })
  runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

  // A finished mission is open for review, and its participant read fails.
  const finished = await realStore.createMission({ name: 'Finished Mission', start_time: '2026-12-02T09:00:00.000Z' })
  await realStore.finishMission(finished.id)
  failingMissionId = finished.id
  await runtime.refreshMission(finished.id).catch(() => undefined)

  // The default's group returns; a fresh roster arrives while the read still fails.
  runtime.applyGroups([HILL, OTHER], { readStartedAt: 200 })
  await runtime.applyRoster([radio('current', HILL.group_id)], '2026-12-02T10:30:00.000Z', { complete: true, readStartedAt: 200 })

  expect(lastState?.draftGroupIds).toEqual([])

  // Start: the old radio must never be enrolled.
  const next = await start(runtime, realStore, { name: 'Next Mission', start_time: '2026-12-02T10:31:00.000Z' })
  const checkpoints = next === null ? [] : await realStore.listParticipantBackfillCheckpoints(next.id)
  expect(checkpoints.map((checkpoint) => checkpoint.traccar_device_id)).not.toContain('old')
})

it('a refused Finish replays a cached roster whole, so it never looks current or ticks a returning default [DON-402]', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-refused-finish-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const realStore = store
  const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
  const OTHER = { group_id: '102', name: 'Other Team', parent_group_id: null }
  // Controls the participant read of the running mission.
  let participantRead: 'ok' | 'fail' | Promise<void> = 'ok'
  const flakyStore = {
    ...Object.fromEntries(Object.entries(realStore as unknown as Record<string, unknown>)),
    listMissionParticipants: async (missionId: string) => {
      const mode = participantRead
      if (mode === 'fail') throw new Error('disk busy')
      if (mode !== 'ok') await mode
      return realStore.listMissionParticipants(missionId)
    },
  } as unknown as RealStore
  const runtime = await startParticipantRuntime({ participantStore: flakyStore, applyRuntime: (state) => { lastState = state } })
  runtime.applyGroups([OTHER], { readStartedAt: 100 })
  await runtime.applyRoster([radio('old', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })
  runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

  runtime.toggleDraftDevice('solo')
  const mission = (await start(runtime, realStore, { name: 'Running Mission', start_time: '2026-12-02T09:00:00.000Z' }))!

  // The participant read fails, then its retry hangs.
  participantRead = 'fail'
  await runtime.refreshMission(mission.id).catch(() => undefined)
  let releaseRead!: () => void
  participantRead = new Promise<void>((resolve) => { releaseRead = resolve })

  // The default's group returns; a fresh roster is held while the read retries.
  runtime.applyGroups([HILL, OTHER], { readStartedAt: 200 })
  const fresh = runtime.applyRoster([radio('current', HILL.group_id), radio('solo', null)], '2026-12-02T10:00:00.000Z', { complete: true, readStartedAt: 300 })

  // Finish is pending while an older cached roster arrives; then Finish is refused.
  const finishing = runtime.runWithMembershipFinishFence(mission.id, async () => {
    throw new Error('Finish refused')
  }).catch(() => undefined)
  await runtime.applyRoster([radio('old', HILL.group_id), radio('solo', null)], '2026-12-02T10:01:00.000Z', {
    complete: true, readStartedAt: 100, lastKnown: true,
  })
  participantRead = 'ok'
  releaseRead()
  await fresh
  await finishing

  // The coordinator finishes the mission properly this time.
  for (const checkpoint of await realStore.listParticipantBackfillCheckpoints(mission.id)) {
    await realStore.upsertParticipantBackfillCheckpoint({ ...checkpoint, reconciled_until: checkpoint.window_to, completed: true })
  }
  await runtime.runWithMembershipFinishFence(mission.id, () => realStore.finishMission(mission.id))

  // Start the next mission: the cached radio must never be enrolled.
  const next = await start(runtime, realStore, { name: 'Next Mission', start_time: '2026-12-02T10:31:00.000Z' })
  const checkpoints = next === null ? [] : await realStore.listParticipantBackfillCheckpoints(next.id)
  expect(checkpoints.map((checkpoint) => checkpoint.traccar_device_id)).not.toContain('old')
})
