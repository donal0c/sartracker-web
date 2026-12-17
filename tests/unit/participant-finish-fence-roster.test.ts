import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, expect, it, vi } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import type { ParticipantRuntimeState } from '../../src/features/participants/participant-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { startTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import positions from '../fixtures/traccar-positions.json'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

type RealStore = Parameters<typeof startParticipantRuntime>[0]['participantStore'] & {
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<NonNullable<ReturnType<typeof useMissionStore.getState>['currentMission']>>
  readonly listPositions: (missionId: string) => Promise<readonly { device_id: string, source_position_id: string }[]>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly upsertParticipantBackfillCheckpoint: (input: unknown) => Promise<unknown>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

let directory: string | null = null
let store: RealStore | null = null

afterEach(async () => {
  if (store !== null) {
    await store.prepareClose()
    store.close()
  }
  store = null
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
})

/** An invented radio in the given group. */
function radio(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: `Radio ${deviceId}`, status: 'online' as const, last_seen: '2026-12-02T10:00:00.000Z',
    unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
  }
}

/** Exercise the real all-or-nothing selection and backfill writes. */
async function prepareStart(readCurrentMissionId?: () => string | null, applyRuntime: (state: ParticipantRuntimeState) => void = () => undefined) {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-'))
  const db = store = createElectronMissionStore({ userDataPath: directory })
  const hill = { group_id: '101', name: 'Hill Team', parent_group_id: null }
  const fresh = [radio('one', hill.group_id), radio('solo', null)]
  const runtime = await startParticipantRuntime({
    participantStore: db, applyRuntime,
    ...(readCurrentMissionId ? { readCurrentMissionId } : {}),
    readCatalogueSource: () => source,
  })
  async function source() {
    return { groups: [hill], devices: [radio('new', hill.group_id)], rosterComplete: true }
  }
  runtime.applyGroups([hill])
  await runtime.applyRoster(fresh)
  runtime.toggleDraftGroup(hill.group_id)
  runtime.toggleDraftDevice('solo')
  const draft = runtime.takeDraftSnapshot()
  const mission = await db.createMission({ name: 'New mission', start_time: '2026-12-02T09:00:00.000Z' })
  return { db, runtime, hill, draft, mission }
}

it.each(['before', 'after'])('records the first poll %s bridge refresh at its observation time, never in the Start roster [DON-412]', async (timing) => {
  let published: string | null = null
  const { db, runtime, mission, hill, draft } = await prepareStart(() => published)
  const release = runtime.beginStart(draft)
  await runtime.applyRoster([radio('pre-start', hill.group_id)], '2026-12-02T10:00:00.000Z')
  published = mission.id
  if (timing === 'after') await runtime.refreshMission(mission.id)
  const observed = '2026-12-02T10:01:00.000Z'
  const roster = [radio('one', hill.group_id), radio('two', hill.group_id), radio('solo', null)]
  await runtime.applyRoster(roster, observed)
  if (timing === 'before') await runtime.refreshMission(mission.id)
  await expect(runtime.runWithMembershipFinishFence(mission.id, () => db.finishMission(mission.id))).rejects.toThrow(/still starting/iu)
  await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
  release()
  await runtime.applyRoster(roster, '2026-12-02T10:02:00.000Z')
  const events = await db.listGroupMembershipEvents(mission.id)
  expect(events.some((row) => row.traccar_device_id === 'pre-start')).toBe(false)
  expect(events.filter((row) => row.traccar_device_id === 'two')).toEqual([
    expect.objectContaining({ change: 'member', observed_at: observed }),
  ])
  const participants = await db.listMissionParticipants(mission.id)
  expect(participants.find((p) => p.kind === 'group')?.starting_member_device_ids_json)
    .toEqual('["one"]')
  const scope = createParticipationScope({ participants, membershipEvents: events })
  expect(scope.includesAt('two', '2026-12-02T10:00:59.999Z')).toBe(false)
  expect(scope.includesAt('two', observed)).toBe(true)
  expect((await db.listParticipantBackfillCheckpoints(mission.id)).map((row) => row.traccar_device_id))
    .not.toContain('two')
})

it.each(['current', 'history'])('retains the first eligible %s fix through Start without a later fetch [DON-412]', async (pathway) => {
  let state: ParticipantRuntimeState
  let notify = () => {}
  const { db, runtime, mission, hill, draft } = await prepareStart(
    () => useMissionStore.getState().currentMission?.id ?? null,
    (value) => { state = value; notify() },
  )
  const release = runtime.beginStart(draft)
  useMissionStore.setState({ phase: 'active', currentMission: mission })
  await runtime.refreshMission(mission.id)
  type Dependencies = Parameters<typeof startTrackingRuntime>[0]
  let poll!: Parameters<Dependencies['createPoller']>[1]
  const observed = '2026-12-02T10:01:00.000Z'
  const stop = await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' }, createClient: vi.fn().mockReturnValue({}),
    createPoller: (_client, hooks) => { poll = hooks; return { start: vi.fn(), stop: vi.fn() } },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: db as unknown as Dependencies['missionStore'],
    applySnapshot: vi.fn(), applyStatus: vi.fn(), missionModelEnabled: true, writeCache: false,
    applyParticipantRoster: (devices, options) => runtime.applyRoster(devices, observed, options),
    readParticipationScope: () => state.scope,
    readParticipationScopeStatus: () => state.loading ? 'loading' : state.error ? 'error' : 'ready',
    subscribeParticipationScope: (listener) => { notify = listener; return () => { notify = () => {} } },
    now: () => new Date(observed),
  })
  try {
    const fix = { ...normalizeTraccarPosition(positions[0]!, 'live'), device_id: 'two', id: '201', timestamp: observed }
    const earlier = { ...fix, id: '200', timestamp: '2026-12-02T10:00:59.000Z' }
    const snapshot = {
      devices: [radio('one', hill.group_id), radio('two', hill.group_id), radio('solo', null)],
      positions: [fix], breadcrumbs: [earlier, fix],
    }
    const context = { historyResetKey: mission.id, missionEvidenceId: mission.id }
    const transfer = { missionId: mission.id, claim: vi.fn(), complete: vi.fn() }
    if (pathway === 'current') {
      poll.onCurrentSnapshot(snapshot, context, transfer)
      expect(transfer.claim).toHaveBeenCalledOnce()
      expect(transfer.complete).not.toHaveBeenCalled()
    } else {
      await poll.onSnapshot(snapshot, context)
    }
    await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
    release()
    await vi.waitFor(async () => {
      expect((await db.listPositions(mission.id)).map((row) => row.source_position_id)).toEqual(['201'])
      if (pathway === 'current') expect(transfer.complete).toHaveBeenCalledOnce()
    })
  } finally {
    await stop()
    useMissionStore.setState({ phase: 'idle', currentMission: null })
  }
})

it('never resolves old ticks against reused IDs on another server [DON-412]', async () => {
  const { db, runtime, hill, draft, mission } = await prepareStart()
  runtime.resetConnection()
  runtime.applyGroups([{ ...hill, name: 'Other Team' }])
  await runtime.applyRoster([radio('other', hill.group_id), radio('solo', null)])
  await expect(runtime.selectInitialParticipants(mission.id, 'Coordinator', draft))
    .rejects.toThrow(/server.*Hill Team.*Radio solo.*add/iu)
  expect(await db.listMissionParticipants(mission.id)).toEqual([])
})

it.each(['partial', 'overlap', 'replacement'])('enrols exactly the radios shown at Start after a %s roster arrives [DON-412]', async (change) => {
  const { db, runtime, hill, draft, mission } = await prepareStart()
  await runtime.applyRoster(change === 'partial' ? [] : [
    radio(change === 'replacement' ? 'other' : 'one', hill.group_id), radio('solo', change === 'overlap' ? hill.group_id : null),
  ], undefined, { complete: change !== 'partial' })
  await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
  expect((await db.listParticipantBackfillCheckpoints(mission.id)).map((row) => row.traccar_device_id).sort())
    .toEqual(['one', 'solo'])
})

it('accepts a changed roster on refresh while the finished mission remains open for review [DON-412]', async () => {
  const { db, runtime, mission, hill } = await prepareStart()
  await runtime.refreshMission(mission.id)
  await runtime.runWithMembershipFinishFence(mission.id, () => db.finishMission(mission.id))
  await runtime.refreshCatalogue()
  runtime.clearDraft()
  runtime.toggleDraftGroup(hill.group_id)
  const next = await db.createMission({ name: 'Next mission', start_time: '2026-12-02T10:00:00.000Z' })
  await runtime.selectInitialParticipants(next.id, 'Coordinator', runtime.takeDraftSnapshot())
  expect((await db.listParticipantBackfillCheckpoints(next.id)).map((row) => row.traccar_device_id)).toEqual(['new'])
  expect(await db.listGroupMembershipEvents(mission.id)).toEqual([])
})

it('a roster discarded by the Finish fence never makes stale radios eligible for the next Start [DON-402]', async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-finish-fence-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
  const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: () => undefined })
  runtime.applyGroups([HILL], { readStartedAt: 100 })
  await runtime.applyRoster([radio('old', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })

  const first = await store.createMission({ name: 'First Mission', start_time: '2026-12-02T09:00:00.000Z' })
  runtime.toggleDraftDevice('solo')
  await runtime.selectInitialParticipants(first.id, 'Mission coordinator', runtime.takeDraftSnapshot())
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

  const second = await store.createMission({ name: 'Second Mission', start_time: '2026-12-02T10:31:00.000Z' })
  await expect(runtime.selectInitialParticipants(second.id, 'Mission coordinator', runtime.takeDraftSnapshot()))
    .rejects.toThrow()
  expect(await store.listParticipantBackfillCheckpoints(second.id)).toEqual([])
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
  const runtime = await startParticipantRuntime({ participantStore: flakyStore, applyRuntime: () => undefined })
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

  expect(runtime.takeDraftSnapshot().groupIds).toEqual([])

  // Start: the old radio must never be enrolled.
  const next = await realStore.createMission({ name: 'Next Mission', start_time: '2026-12-02T10:31:00.000Z' })
  await runtime.selectInitialParticipants(next.id, 'Mission coordinator', runtime.takeDraftSnapshot()).catch(() => undefined)
  const checkpoints = await realStore.listParticipantBackfillCheckpoints(next.id)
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
  const runtime = await startParticipantRuntime({ participantStore: flakyStore, applyRuntime: () => undefined })
  runtime.applyGroups([OTHER], { readStartedAt: 100 })
  await runtime.applyRoster([radio('old', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })
  runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

  const mission = await realStore.createMission({ name: 'Running Mission', start_time: '2026-12-02T09:00:00.000Z' })
  runtime.toggleDraftDevice('solo')
  await runtime.selectInitialParticipants(mission.id, 'Mission coordinator', runtime.takeDraftSnapshot())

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
  const snapshot = runtime.takeDraftSnapshot()
  const next = await realStore.createMission({ name: 'Next Mission', start_time: '2026-12-02T10:31:00.000Z' })
  await runtime.selectInitialParticipants(next.id, 'Mission coordinator', snapshot).catch(() => undefined)
  const checkpoints = await realStore.listParticipantBackfillCheckpoints(next.id)
  expect(checkpoints.map((checkpoint) => checkpoint.traccar_device_id)).not.toContain('old')
})
