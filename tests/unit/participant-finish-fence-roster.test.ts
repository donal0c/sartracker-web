import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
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
  vi.useRealTimers()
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

it.each(['manual', 'poll', 'delayed add reply'])('replays a held join before recording or Finish on %s recovery [DON-420]', async (recovery) => {
  let state: ParticipantRuntimeState
  let notify = () => {}
  const { db, runtime, mission, hill } = await prepareStart(undefined, value => { state = value; notify() })
  const adding = recovery === 'delayed add reply'
  if (adding) runtime.toggleDraftGroup(hill.group_id)
  await runtime.selectInitialParticipants(mission.id, 'Coordinator', runtime.takeDraftSnapshot())
  useMissionStore.setState({ phase: 'active', currentMission: mission })
  type Dependencies = Parameters<typeof startTrackingRuntime>[0]
  let poll!: Parameters<Dependencies['createPoller']>[1]
  let observed = '2026-12-02T10:01:00.000Z'
  const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
  const reply = Promise.withResolvers<void>()
  let pending: Promise<void> | undefined
  const stop = await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' }, createClient: vi.fn().mockReturnValue({}),
    createPoller: (_client, hooks) => { poll = hooks; return { start: vi.fn(), stop: vi.fn() } },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: db as unknown as Dependencies['missionStore'], recordMissionEvidenceLoss,
    applySnapshot: vi.fn(), applyStatus: vi.fn(), missionModelEnabled: true, writeCache: false,
    applyParticipantRoster: (devices, options) => pending = runtime.applyRoster(devices, observed, options),
    readParticipationScope: () => state.scope,
    readParticipationScopeStatus: () => state.loading ? 'loading' : state.error ? 'error' : 'ready',
    subscribeParticipationScope: listener => { notify = listener; return () => { notify = () => {} } },
    now: () => new Date(observed),
  })
  try {
    let change: ReturnType<typeof runtime.addParticipant> | undefined
    if (adding) {
      const saved = Promise.withResolvers<string>()
      const add = db.addMissionParticipant.bind(db)
      vi.spyOn(db, 'addMissionParticipant').mockImplementationOnce(async input => {
        const row = await add(input)
        saved.resolve(row.added_at)
        await reply.promise
        return row
      })
      change = runtime.addParticipant({ kind: 'group', ref: { traccar_group_id: hill.group_id, name: hill.name }, confirmed_by: 'Coordinator' })
      observed = new Date(Date.parse(await saved.promise) + 30_000).toISOString()
    } else {
      vi.spyOn(db, 'listMissionParticipants').mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'))
      await runtime.refreshMission(mission.id)
    }
    const fix = { ...normalizeTraccarPosition(positions[0]!, 'live'), device_id: 'two', id: '201', timestamp: observed }
    const devices = [radio('one', hill.group_id), radio('two', hill.group_id), radio('solo', null)]
    const transfer = { missionId: mission.id, claim: vi.fn(), complete: vi.fn() }
    poll.onCurrentSnapshot({ devices, positions: [fix], breadcrumbs: [fix] },
      { historyResetKey: mission.id, missionEvidenceId: mission.id }, transfer)
    await pending
    if (adding) {
      expect(state!.loading).toBe(true)
      reply.resolve()
      await change
    } else {
      expect(state!.error).toBe('busy')
      if (recovery === 'manual') await runtime.retryParticipantRead()
      else await runtime.applyRoster(devices, '2026-12-02T10:02:00.000Z')
    }
    await vi.waitFor(() => expect(transfer.complete).toHaveBeenCalledOnce())
    expect((await db.listGroupMembershipEvents(mission.id)).filter(row => row.traccar_device_id === 'two'))
      .toEqual([expect.objectContaining({ observed_at: observed })])
    expect.soft((await db.listPositions(mission.id)).map(row => row.source_position_id)).toEqual(['201'])
    expect.soft(state!.scope.includesAt('two', observed)).toBe(true)
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()
    await expect(runtime.runWithMembershipFinishFence(mission.id, async () => 'checked')).resolves.toBe('checked')
  } finally {
    reply.resolve()
    await stop()
    useMissionStore.setState({ phase: 'idle', currentMission: null })
  }
})

it.each([
  ['current', 'before enrolment'],
  ['history', 'before enrolment'],
  ['current', 'during the participant read'],
  ['current', 'during the membership write'],
])('retains the first eligible %s fix when the bridge loads %s [DON-412]', async (pathway, timing) => {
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
  const recordMissionEvidenceLoss = vi.fn().mockResolvedValue(undefined)
  const stop = await startTrackingRuntime({
    config: { baseUrl: 'http://synthetic.invalid' }, createClient: vi.fn().mockReturnValue({}),
    createPoller: (_client, hooks) => { poll = hooks; return { start: vi.fn(), stop: vi.fn() } },
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: db as unknown as Dependencies['missionStore'],
    recordMissionEvidenceLoss,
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
    // Let the bridge read real SQLite rows, but delay its reply until after
    // enrolment. A stale event list must never replace a newly recorded join.
    const reply = Promise.withResolvers<void>()
    let bridge: Promise<void> | undefined
    const read = db.listGroupMembershipEvents.bind(db)
    const write = db.recordGroupMembershipEvents.bind(db)
    let bridgeStarted = false
    function runBridge() {
      bridgeStarted = true
      bridge = runtime.refreshMission(mission.id)
    }
    vi.spyOn(db, 'listGroupMembershipEvents').mockImplementation(async (id) => {
      const events = await read(id)
      if (bridgeStarted) await reply.promise
      else if (timing === 'during the participant read') runBridge()
      return events
    })
    vi.spyOn(db, 'recordGroupMembershipEvents').mockImplementation(async (input) => {
      if (timing === 'during the membership write') runBridge()
      return write(input)
    })
    try {
      await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
    } finally {
      release()
      reply.resolve()
      await bridge
    }
    if (timing !== 'before enrolment') expect(bridgeStarted).toBe(true)
    expect(state!).toMatchObject({ error: null, loading: false })
    await vi.waitFor(async () => {
      expect((await db.listPositions(mission.id)).map((row) => row.source_position_id)).toEqual(['201'])
      if (pathway === 'current') expect(transfer.complete).toHaveBeenCalledOnce()
    })
    await runtime.refreshMission(mission.id)
    expect(state!.scope.includesAt('two', observed)).toBe(true)
    expect(recordMissionEvidenceLoss).not.toHaveBeenCalled()
  } finally {
    await stop()
    useMissionStore.setState({ phase: 'idle', currentMission: null })
  }
})

it('keeps evidence buffered for another member seen while Start is recording the first join [DON-412]', async () => {
  const states: ParticipantRuntimeState[] = []
  const { db, runtime, mission, hill, draft } = await prepareStart(undefined, (state) => states.push(state))
  const release = runtime.beginStart(draft)
  await runtime.refreshMission(mission.id)
  const roster = [radio('one', hill.group_id), radio('two', hill.group_id)]
  await runtime.applyRoster(roster, '2026-12-02T10:01:00.000Z')
  const nextTime = '2026-12-02T10:01:10.000Z'
  const write = db.recordGroupMembershipEvents.bind(db)
  let nextPoll: Promise<void> | undefined
  vi.spyOn(db, 'recordGroupMembershipEvents').mockImplementation(async (input) => {
    if (input.events.some((event) => event.traccar_device_id === 'two')) {
      nextPoll = runtime.applyRoster([...roster, radio('three', hill.group_id)], nextTime)
    }
    return write(input)
  })
  states.length = 0
  await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
  release()
  await nextPoll
  const firstReady = states.find((state) => !state.loading)
  expect(firstReady?.scope.includesAt('three', nextTime)).toBe(true)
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

const enrolmentCases = ['before', 'after'].flatMap((timing) => [-1, 0, 1].map((offset) => ({ timing, offset })))
it.each(enrolmentCases)('finishes the next mission at $offset ms with refresh $timing enrolment [DON-412, DON-418]', async ({ timing, offset }) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const enrolment = Date.parse('2026-12-02T11:00:00.000Z')
  vi.setSystemTime(enrolment - 2)
  const states: ParticipantRuntimeState[] = []
  let published: string | null = null
  const { db, runtime, mission, hill } = await prepareStart(() => published, (state) => states.push(state))
  await runtime.refreshMission(mission.id)
  await runtime.runWithMembershipFinishFence(mission.id, () => db.finishMission(mission.id))
  await runtime.refreshCatalogue()
  runtime.clearDraft()
  runtime.toggleDraftGroup(hill.group_id)
  const draft = runtime.takeDraftSnapshot()
  const release = runtime.beginStart(draft)
  const next = await db.createMission({ name: 'Next mission', start_time: '2026-12-02T10:00:00.000Z' })
  published = next.id
  if (timing === 'before') await runtime.refreshMission(next.id)
  const roster = [radio('new', hill.group_id), radio('live', hill.group_id)]
  // A poll can arrive after publication while the selection write is pending.
  if (offset < 0) {
    vi.setSystemTime(enrolment + offset)
    await runtime.applyRoster(roster)
  }
  vi.setSystemTime(enrolment)
  await runtime.selectInitialParticipants(next.id, 'Coordinator', draft)
  release()
  if (timing === 'after') await runtime.refreshMission(next.id)
  const checkpoints = await db.listParticipantBackfillCheckpoints(next.id)
  expect(checkpoints.map((row) => row.traccar_device_id)).toEqual(['new'])
  // The poll owns the roster again. A group refresh must not replace it.
  vi.setSystemTime(enrolment + Math.max(0, offset))
  await runtime.applyRoster(roster)
  await runtime.refreshCatalogue()
  expect.soft(states.at(-1)?.availableDevices.map((row) => row.device_id)).toEqual(['new', 'live'])
  const events = await db.listGroupMembershipEvents(next.id)
  const observed = new Date(enrolment + offset).toISOString()
  expect(events.find((row) => row.traccar_device_id === 'new')?.observed_at).toBe(new Date(enrolment).toISOString())
  expect(events.filter((row) => row.traccar_device_id === 'live')).toEqual([
    expect.objectContaining({ observed_at: observed, change: 'member' }),
  ])
  expect(states.at(-1)?.scope.includesAt('live', new Date(enrolment + offset - 1).toISOString())).toBe(false)
  expect(states.at(-1)?.scope.includesAt('live', observed)).toBe(true)
  expect(await db.listParticipantBackfillCheckpoints(next.id)).toEqual(checkpoints)
  await expect(db.finishMission(next.id)).rejects.toThrow(/incomplete/i)
  for (const checkpoint of checkpoints) {
    await db.upsertParticipantBackfillCheckpoint({ ...checkpoint, reconciled_until: checkpoint.window_to, completed: true })
  }
  expect.soft(await db.listMissionParticipants(next.id)).toMatchObject([{
    starting_member_device_ids_json: '["new"]', backfill_member_count: 1, backfill_completed_count: 1,
  }])
  await expect(runtime.runWithMembershipFinishFence(next.id, () => db.finishMission(next.id)))
    .resolves.toMatchObject({ id: next.id, status: 'finished' })
  expect((await db.listGroupMembershipEvents(next.id)).map((row) => row.traccar_device_id).sort()).toEqual(['live', 'new'])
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

/** A running mission with two joins seen: 'two' could not be saved, so 'three' waits behind it. */
async function prepareQueuedJoin() {
  let state!: ParticipantRuntimeState
  const { db, runtime, mission, hill, draft } = await prepareStart(undefined, (value) => { state = value })
  await runtime.selectInitialParticipants(mission.id, 'Coordinator', draft)
  const twoSeen = '2026-12-02T10:01:00.000Z'
  const threeSeen = '2026-12-02T10:02:00.000Z'
  const withTwo = [radio('one', hill.group_id), radio('two', hill.group_id), radio('solo', null)]
  const withThree = [...withTwo, radio('three', hill.group_id)]
  const write = vi.spyOn(db, 'recordGroupMembershipEvents').mockRejectedValue(new Error('disk busy'))
  await runtime.applyRoster(withTwo, twoSeen)
  await runtime.applyRoster(withThree, threeSeen)
  expect(state.rosterError).toMatch(/could not be recorded/iu)
  /** Every saved join after Start, in the order it was recorded. */
  const joins = async (missionId = mission.id) => (await db.listGroupMembershipEvents(missionId))
    .filter((row) => ['two', 'three'].includes(row.traccar_device_id))
    .map((row) => [row.traccar_device_id, row.change, row.observed_at])
  return {
    db, runtime, mission, withThree, write, joins, readState: () => state,
    expected: [['two', 'member', twoSeen], ['three', 'member', threeSeen]],
  }
}

it.each(['manual', 'poll'])('a refused Finish keeps a queued join and its time while the people list is unread, until %s recovery [DON-497]', async (recovery) => {
  const { db, runtime, mission, withThree, write, joins, readState, expected } = await prepareQueuedJoin()
  vi.spyOn(db, 'listMissionParticipants').mockRejectedValueOnce(new Error('read busy'))
  await runtime.refreshMission(mission.id)
  expect(readState().error).toBe('read busy')
  // Saving works again, but the people list has still not been read.
  write.mockRestore()

  const finish = vi.fn()
  await expect(runtime.runWithMembershipFinishFence(mission.id, finish)).rejects.toThrow(/read busy/u)
  expect(finish).not.toHaveBeenCalled()
  // Let any queue work the refused Finish started run to its end.
  await new Promise((resolve) => setTimeout(resolve, 20))

  if (recovery === 'manual') await runtime.retryParticipantRead()
  else await runtime.applyRoster(withThree, '2026-12-02T10:05:00.000Z')
  await runtime.applyRoster(withThree, '2026-12-02T10:06:00.000Z')
  expect(readState()).toMatchObject({ error: null, rosterError: null, loading: false })
  expect(await joins()).toEqual(expected)
  expect(readState().scope.includesAt('three', '2026-12-02T10:02:00.000Z')).toBe(true)
  await expect(runtime.runWithMembershipFinishFence(mission.id, async () => 'checked')).resolves.toBe('checked')
})

it('keeps the next queued join when the people list fails to reload during a save [DON-497]', async () => {
  const { db, runtime, mission, withThree, write, joins, readState, expected } = await prepareQueuedJoin()
  write.mockRestore()
  const record = db.recordGroupMembershipEvents.bind(db)
  const saving = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  vi.spyOn(db, 'recordGroupMembershipEvents').mockImplementationOnce(async (input) => {
    saving.resolve()
    await reply.promise
    return record(input)
  })
  const poll = runtime.applyRoster(withThree, '2026-12-02T10:03:00.000Z')
  await saving.promise
  // The reload retries the same save, then fails; the first save lands afterwards.
  vi.spyOn(db, 'listMissionParticipants').mockRejectedValueOnce(new Error('read busy'))
  await runtime.refreshMission(mission.id)
  reply.resolve()
  await poll
  await expect(runtime.runWithMembershipFinishFence(mission.id, async () => 'checked')).rejects.toThrow(/read busy/u)

  // No save error is left to prompt the queue: the good read alone must work through it.
  await runtime.retryParticipantRead()
  expect(readState()).toMatchObject({ error: null, rosterError: null })
  expect(await joins()).toEqual(expected)
})

it('discards a join kept for an earlier mission once another mission is open [DON-497]', async () => {
  const { db, runtime, mission, write, joins } = await prepareQueuedJoin()
  vi.spyOn(db, 'listMissionParticipants').mockRejectedValueOnce(new Error('read busy'))
  await runtime.refreshMission(mission.id)
  write.mockRestore()
  for (const row of await db.listParticipantBackfillCheckpoints(mission.id)) {
    await db.upsertParticipantBackfillCheckpoint({ ...row, reconciled_until: row.window_to, completed: true })
  }
  await db.finishMission(mission.id)
  const next = await db.createMission({ name: 'Next mission', start_time: '2026-12-02T11:00:00.000Z' })
  await runtime.refreshMission(next.id)
  await expect(runtime.runWithMembershipFinishFence(next.id, async () => 'checked')).resolves.toBe('checked')
  expect(await joins(next.id)).toEqual([])
})

it.each([
  { recovery: 'succeeds', readError: null },
  { recovery: 'fails again', readError: 'still busy' },
])('Finish stays responsive while a poll re-reads the people list, and settles when the read $recovery [DON-497]', async ({ readError }) => {
  const { db, runtime, mission, withThree, write, joins, readState, expected } = await prepareQueuedJoin()
  const readPeople = db.listMissionParticipants.bind(db)
  const read = vi.spyOn(db, 'listMissionParticipants')
  read.mockRejectedValueOnce(new Error('read busy'))
  await runtime.refreshMission(mission.id)
  write.mockRestore()

  // A freeze would also stop this thread's test timeout, so another thread ends the process.
  const watchdog = new Worker('setTimeout(() => process.kill(process.pid, "SIGKILL"), 10_000)', { eval: true })
  try {
    const started = Promise.withResolvers<void>()
    // The reply needs a later event-loop turn, as a real bridge reply does.
    read.mockImplementationOnce(async (missionId) => {
      started.resolve()
      await new Promise((resolve) => setTimeout(resolve, 20))
      if (readError !== null) throw new Error(readError)
      return readPeople(missionId)
    })
    const poll = runtime.applyRoster(withThree, '2026-12-02T10:05:00.000Z')
    await started.promise
    const finish = runtime.runWithMembershipFinishFence(mission.id, async () => 'checked')
    if (readError === null) await expect(finish).resolves.toBe('checked')
    else await expect(finish).rejects.toThrow(/still busy/u)
    await poll
  } finally {
    await watchdog.terminate()
  }

  if (readError !== null) await runtime.retryParticipantRead()
  expect(readState()).toMatchObject({ error: null, rosterError: null, loading: false })
  expect(await joins()).toEqual(expected)
})
