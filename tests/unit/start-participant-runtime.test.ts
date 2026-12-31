import { describe, expect, it, vi } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import type { ParticipationScope } from '../../src/features/participants/participation-scope'
import type {
  GroupMembershipEvent,
  MissionParticipant,
  ParticipantBackfillCheckpoint,
} from '../../src/infrastructure/mission-store/tauri-mission-store'

const GROUP_PARTICIPANT: MissionParticipant = {
  id: 'participant-group',
  mission_id: 'mission-1',
  kind: 'group',
  traccar_device_id: null,
  mission_team_id: 'team-1',
  traccar_group_id: 'group-1',
  team_name: 'Hill Team',
  provenance: 'explicit',
  effective_from: '2026-08-23T10:00:00.000Z',
  added_at: '2026-08-23T10:00:00.000Z',
  added_by: 'Coordinator',
  removed_at: null,
  removed_by: null,
}

const INITIAL_MEMBERSHIP: GroupMembershipEvent = {
  id: 'membership-1',
  sequence: 1,
  mission_id: 'mission-1',
  mission_team_id: 'team-1',
  traccar_device_id: 'device-1',
  change: 'member',
  observed_at: '2026-08-23T10:00:00.000Z',
}

describe('startParticipantRuntime [DON-271]', () => {
  it('keeps partially filtered history through roster refreshes but rechecks new membership for the same radio [DON-427]', async () => {
    const store = createStore()
    const scopes: ParticipationScope[] = []
    const now = '2026-08-23T11:00:00.000Z'
    const runtime = await startParticipantRuntime({
      participantStore: store, applyRuntime: state => scopes.push(state.scope), now: () => new Date(now),
    })
    await runtime.refreshMission('mission-1')
    const early = position('early', 'device-1', '2026-08-23T09:00:00.000Z')
    const later = position('later', 'device-1', '2026-08-23T10:30:00.000Z')
    const devices = [device('device-1', 'group-1')]
    const snapshot = { devices, positions: [later], breadcrumbs: [early, later] }
    await runtime.applyRoster(devices, now, { complete: true, readStartedAt: 1 })
    const initial = scopes.at(-1)!
    const visible = initial.filterSnapshot(snapshot, now).breadcrumbs
    expect(visible).toEqual([later])
    await runtime.applyRoster(devices, now, { complete: true, readStartedAt: 2 })
    expect(scopes.at(-1)).not.toBe(initial)
    expect(scopes.at(-1)!.filterSnapshot(snapshot, now).breadcrumbs).toBe(visible)
    store.listGroupMembershipEvents.mockResolvedValueOnce([{ ...INITIAL_MEMBERSHIP, observed_at: now }])
    await runtime.refreshMission('mission-1')
    expect(scopes.at(-1)!.filterSnapshot(snapshot, now).breadcrumbs).toEqual([])
  })

  it('discards an old load after changing the selection mission twice [DON-400]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    const old = createDeferred<readonly GroupMembershipEvent[]>()
    store.listGroupMembershipEvents.mockReturnValueOnce(old.promise)
    const stale = runtime.refreshMission('mission-1')
    store.selectMissionParticipants.mockRejectedValue(new Error('Selection failed'))
    for (const id of ['mission-2', 'mission-1']) {
      await expect(runtime.selectInitialParticipants(id, 'Operator')).rejects.toThrow('Selection failed')
    }
    old.resolve([])
    await stale
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-1', boundariesLoaded: false })
  })

  it('refuses a stale Add before the picker has rendered a new catalogue [DON-522]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    runtime.applyGroups([{ group_id: 'g', name: 'Group', parent_group_id: null }])
    await runtime.applyRoster([device('d', null)])
    runtime.applyGroups([])
    await runtime.applyRoster([])
    store.listMissionParticipants.mockClear()
    await runtime.addParticipant({ kind: 'device', ref: 'd', confirmed_by: 'Operator' })
    await runtime.addParticipant({ kind: 'group', ref: { traccar_group_id: 'g', name: 'Group' }, confirmed_by: 'Operator' })
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    expect(store.listMissionParticipants).not.toHaveBeenCalled()
    expect(states.at(-1)).toMatchObject({ changeNotices: [
      expect.stringMatching(/^Cannot add .*Choose again/), expect.stringMatching(/^Cannot add .*Choose again/),
    ] })
    const showRefusal = vi.fn()
    await runtime.addParticipant({ kind: 'device', ref: 'new', confirmed_by: 'Operator' }, showRefusal)
    expect(showRefusal).toHaveBeenCalledWith(expect.stringMatching(/^Cannot add .*Choose again/))
    expect(store.listMissionParticipants).not.toHaveBeenCalled()
    expect(states.at(-1)).toMatchObject({ changeNotices: [
      expect.stringMatching(/^Cannot add .*Choose again/), expect.stringMatching(/^Cannot add .*Choose again/),
    ] })
  })

  it('requires deliberate last-known selection and a current list after reconnect [DON-522]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    const input = { kind: 'device' as const, ref: 'd', confirmed_by: 'Operator' }
    const roster = [device('d', null)]
    await runtime.applyRoster(roster)
    runtime.supersedeCatalogue()
    expect(states.at(-1)).toMatchObject({ rosterLastKnown: true, rosterReconnectPending: true })
    await runtime.addParticipant(input)
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    await runtime.applyRoster(roster)
    expect(states.at(-1)).toMatchObject({ rosterLastKnown: false, rosterReconnectPending: false })
    await runtime.applyRoster(roster, undefined, { complete: true, lastKnown: true })
    await runtime.addParticipant(input)
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    await runtime.addParticipant(input, undefined, true)
    expect(store.addMissionParticipant).toHaveBeenCalledOnce()
  })

  it('distinguishes rejected participant edits from failed or partial boundary reads [DON-400]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster([device('device-1', null)])
    store.addMissionParticipant.mockRejectedValueOnce(new Error('Already active'))
    await runtime.addParticipant({ kind: 'device', ref: 'device-1', confirmed_by: 'Operator',
      effective_from: GROUP_PARTICIPANT.effective_from })
    expect(states.at(-1)).toMatchObject({ boundariesLoaded: true, error: null,
      changeNotices: [expect.stringMatching(/add.*device-1.*Already active/i)] })
    await runtime.applyRoster([])
    expect(states.at(-1)).toMatchObject({ changeNotices: [expect.stringContaining('Already active')] })
    store.listParticipantBackfillCheckpoints.mockRejectedValueOnce(new Error('Unavailable'))
    await expect(runtime.refreshBackfillCheckpoints('mission-1')).rejects.toThrow('Unavailable')
    expect(states.at(-1)).toMatchObject({ boundariesLoaded: false })
    await runtime.refreshBackfillCheckpoints('mission-1')
    expect(states.at(-1)).toMatchObject({ boundariesLoaded: true, error: null })
    store.listGroupMembershipEvents.mockRejectedValueOnce(new Error('Read failed'))
    await runtime.refreshMission('mission-1')
    await runtime.refreshBackfillCheckpoints('mission-1')
    expect(states.at(-1)).toMatchObject({ boundariesLoaded: false, error: 'Read failed', participants: [] })
    await runtime.refreshMission('mission-1')
    expect(states.at(-1)).toMatchObject({ boundariesLoaded: true })
    const old = createDeferred<readonly GroupMembershipEvent[]>()
    store.listGroupMembershipEvents.mockReturnValueOnce(old.promise)
    const stale = runtime.refreshMission('mission-1')
    store.listGroupMembershipEvents.mockRejectedValueOnce(new Error('Unavailable'))
    await runtime.refreshMission('mission-2')
    old.resolve([])
    await stale
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-2', boundariesLoaded: false })
  })

  it('checks uncertain removals, keeps the notice through failed reads and polls, and blocks further edits [DON-420]', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT] })
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    store.removeMissionParticipant.mockRejectedValueOnce(new Error("Error invoking remote method 'sartracker:mission-store:remove-mission-participant': Error: Lost reply"))
    store.listMissionParticipants.mockRejectedValueOnce(new Error("Error invoking remote method 'sartracker:mission-store:list-mission-participants': Error: Read failed"))
    const pending = runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Operator')
    expect(states.at(-1)).toMatchObject({ loading: true })
    await pending
    const changeNotices = ['Could not confirm the request to remove group Hill Team (group-1). Lost reply']
    expect(states.at(-1)).toMatchObject({ changeNotices, error: 'Read failed', boundariesLoaded: false })
    await runtime.addParticipant({ kind: 'device', ref: 'device-2', confirmed_by: 'Operator' })
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    store.listMissionParticipants.mockResolvedValueOnce([])
    await runtime.applyRoster([])
    expect(states.at(-1)).toMatchObject({ changeNotices, participants: [], error: null, boundariesLoaded: true })
    runtime.acknowledgeChangeNotices()
    expect(states.at(-1)).toMatchObject({ changeNotices: [] })
  })

  it('shares a manual retry with an arriving poll and leaves a new mission clear [DON-420]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    store.removeMissionParticipant.mockRejectedValueOnce(new Error('Lost reply'))
    store.listMissionParticipants.mockRejectedValueOnce(new Error('Read failed'))
    await runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Operator')
    const read = createDeferred<readonly MissionParticipant[]>()
    store.listMissionParticipants.mockReturnValueOnce(read.promise)
    const retry = runtime.retryParticipantRead()
    const poll = runtime.applyRoster([])
    expect(store.listMissionParticipants).toHaveBeenCalledTimes(3)
    expect(states.at(-1)).toMatchObject({ loading: true, boundariesLoaded: false, error: 'Read failed' })
    read.resolve([GROUP_PARTICIPANT])
    await Promise.all([retry, poll])
    expect(states.at(-1)).toMatchObject({ error: null, boundariesLoaded: true,
      changeNotices: [expect.stringContaining('Lost reply')] })
    await runtime.refreshMission('mission-2')
    expect(states.at(-1)).toMatchObject({ changeNotices: [] })
  })

  it('does not start a stale read when a poll or bridge arrives before a change reply [DON-420]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    const write = createDeferred<MissionParticipant>()
    store.removeMissionParticipant.mockReturnValueOnce(write.promise)
    const removal = runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Operator')
    store.listParticipantBackfillCheckpoints.mockRejectedValueOnce(new Error('Read failed'))
    await expect(runtime.refreshBackfillCheckpoints('mission-1')).rejects.toThrow('Read failed')
    const reads = store.listMissionParticipants.mock.calls.length
    const poll = runtime.applyRoster([])
    await runtime.refreshMission('mission-1')
    expect(store.listMissionParticipants).toHaveBeenCalledTimes(reads)
    store.listMissionParticipants.mockResolvedValueOnce([])
    write.resolve({ ...GROUP_PARTICIPANT, removed_at: '2026-08-23T12:00:00.000Z' })
    await Promise.all([removal, poll])
    expect(store.listMissionParticipants).toHaveBeenCalledTimes(reads + 1)
    expect(states.at(-1)).toMatchObject({ error: null, boundariesLoaded: true, participants: [] })
  })

  it.each(['add', 'remove'])('holds concurrent rosters until the saved group %s is known [DON-420]', async (action) => {
    const store = createStore({ participants: action === 'add' ? [] : [GROUP_PARTICIPANT] })
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    const first = device('device-1', 'group-1')
    const second = device('device-2', 'group-1')
    await runtime.refreshMission('mission-1')
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([first])
    const reply = createDeferred<MissionParticipant>()
    store.addMissionParticipant.mockReturnValueOnce(reply.promise)
    store.removeMissionParticipant.mockReturnValueOnce(reply.promise)
    const change = action === 'add'
      ? runtime.addParticipant({ kind: 'group', ref: { traccar_group_id: 'group-1', name: 'Hill Team' }, confirmed_by: 'Operator' })
      : runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Operator')
    const during = runtime.applyRoster([first, second], '2026-08-23T12:00:00.000Z')
    expect.soft(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
    store.listMissionParticipants.mockResolvedValueOnce(action === 'add' ? [GROUP_PARTICIPANT] : [])
    const offset = states.length
    reply.resolve(GROUP_PARTICIPANT)
    await Promise.all([during, change])
    const firstReady = states.slice(offset).find(state => !(state as { loading: boolean }).loading)
    if (action === 'add') {
      expect(firstReady).toMatchObject({ membershipEvents: [INITIAL_MEMBERSHIP, expect.objectContaining({
        traccar_device_id: 'device-2', observed_at: '2026-08-23T12:00:00.000Z', change: 'member',
      })] })
    }
    await runtime.applyRoster([first, second], '2026-08-23T12:01:00.000Z')
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(action === 'add' ? 1 : 0)
  })

  it('lets a pending membership write finish before editing and never duplicates its reply [DON-420]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    const write = createDeferred<readonly GroupMembershipEvent[]>()
    store.recordGroupMembershipEvents.mockReturnValueOnce(write.promise)
    const poll = runtime.applyRoster([device('device-1', 'group-1'), device('device-2', 'group-1')])
    const change = runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Operator')
    expect(store.removeMissionParticipant).not.toHaveBeenCalled()
    const join = { ...INITIAL_MEMBERSHIP, sequence: 2, id: 'join', traccar_device_id: 'device-2' }
    store.listGroupMembershipEvents.mockResolvedValueOnce([INITIAL_MEMBERSHIP, join])
    store.listMissionParticipants.mockResolvedValueOnce([])
    write.resolve([join])
    await Promise.all([poll, change])
    expect(store.removeMissionParticipant).toHaveBeenCalledOnce()
    expect(states.at(-1)).toMatchObject({ loading: false, membershipEvents: [INITIAL_MEMBERSHIP, join] })
  })

  it('keeps recovery closed after a failed held join until the original write succeeds [DON-420]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    store.listMissionParticipants.mockRejectedValueOnce(new Error('Read failed'))
    await runtime.refreshMission('mission-1')
    store.recordGroupMembershipEvents.mockRejectedValueOnce(new Error('Write failed'))
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-2', 'group-1')], '2026-08-23T12:00:00.000Z')
    expect(states.at(-1)).toMatchObject({ error: expect.stringContaining('Write failed'), boundariesLoaded: false })
    await runtime.retryParticipantRead()
    expect(states.at(-1)).toMatchObject({ error: null, boundariesLoaded: true, membershipEvents: [
      INITIAL_MEMBERSHIP, expect.objectContaining({ traccar_device_id: 'device-2', observed_at: '2026-08-23T12:00:00.000Z' }),
    ] })
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(2)
  })

  it('rejects incomplete group choices without interrupting recording or reloading the saved list [DON-420]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    states.length = 0
    await runtime.addParticipant({ kind: 'group', ref: { traccar_group_id: '2', name: 'Training' }, confirmed_by: 'Operator' })
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    expect(store.listMissionParticipants).toHaveBeenCalledOnce()
    expect(states).toEqual([expect.objectContaining({ loading: false, changeNotices: [expect.stringContaining('Training')] })])
  })

  it('refreshes backfill checkpoints without entering the participant loading state', async () => {
    const checkpoint: ParticipantBackfillCheckpoint = {
      mission_id: 'mission-1',
      traccar_device_id: 'device-1',
      window_from: '2026-08-23T08:00:00.000Z',
      window_to: '2026-08-23T10:00:00.000Z',
      reconciled_until: '2026-08-23T10:00:00.000Z',
      completed: 1,
      updated_at: '2026-08-23T11:00:00.000Z',
    }
    const store = createStore()
    const refreshedParticipant = {
      ...GROUP_PARTICIPANT,
      backfill_member_count: 1,
      backfill_completed_count: 1,
    }
    store.listMissionParticipants
      .mockResolvedValueOnce([GROUP_PARTICIPANT])
      .mockResolvedValueOnce([refreshedParticipant])
    store.listParticipantBackfillCheckpoints
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([checkpoint])
    const states: Array<{ readonly loading: boolean; readonly backfillCheckpoints: readonly ParticipantBackfillCheckpoint[] }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })

    await runtime.refreshMission('mission-1')
    states.length = 0

    await runtime.refreshBackfillCheckpoints('mission-1')

    expect(states.at(-1)).toMatchObject({ loading: false, backfillCheckpoints: [checkpoint] })
    expect(states.at(-1)?.participants).toEqual([refreshedParticipant])
    expect(store.listMissionParticipants).toHaveBeenCalledTimes(2)
    expect(store.listParticipantBackfillCheckpoints).toHaveBeenCalledTimes(2)
  })

  it('hydrates one immutable participation scope for current and history filtering', async () => {
    const states: Array<{ readonly scope: { includesAt: (id: string, at: string) => boolean } }> = []
    const runtime = await startParticipantRuntime({
      participantStore: createStore(),
      applyRuntime: (state) => states.push(state),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })

    await runtime.refreshMission('mission-1')

    const state = states.at(-1)
    expect(state?.scope.includesAt('device-1', '2026-08-23T10:30:00.000Z')).toBe(true)
    expect(state?.scope.includesAt('device-2', '2026-08-23T10:30:00.000Z')).toBe(false)
  })

  it('records later server-side group changes at observation time without retrospective membership', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })
    await runtime.refreshMission('mission-1')

    await runtime.applyRoster([
      device('device-2', 'group-1'),
    ], '2026-08-23T11:00:00.000Z')

    // A join is recorded at once; a leave waits for a second complete roster
    // and is dated at that confirming roster [DON-300].
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [{
        mission_team_id: 'team-1',
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      }],
    })

    await runtime.applyRoster([
      device('device-2', 'group-1'),
    ], '2026-08-23T11:01:00.000Z')

    expect(store.recordGroupMembershipEvents).toHaveBeenLastCalledWith({
      mission_id: 'mission-1',
      events: [{
        mission_team_id: 'team-1',
        traccar_device_id: 'device-1',
        change: 'left',
        observed_at: '2026-08-23T11:01:00.000Z',
      }],
    })
  })

  it('suppresses negative group deltas from an incomplete normalized roster', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })
    await runtime.refreshMission('mission-1')

    await runtime.applyRoster([
      device('device-2', 'group-1'),
    ], '2026-08-23T11:00:00.000Z', { complete: false })

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [{
        mission_team_id: 'team-1',
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      }],
    })
  })

  it('reconciles deferred group leaves when the same roster becomes complete', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    const acceptedRoster = [device('device-2', 'group-1')]

    await runtime.applyRoster(
      acceptedRoster,
      '2026-08-23T11:00:00.000Z',
      { complete: false },
    )
    await runtime.applyRoster(
      acceptedRoster,
      '2026-08-23T11:01:00.000Z',
      { complete: true },
    )
    // The first complete roster starts the absence; the next confirms it [DON-300].
    await runtime.applyRoster(
      acceptedRoster,
      '2026-08-23T11:02:00.000Z',
      { complete: true },
    )

    expect(store.recordGroupMembershipEvents).toHaveBeenNthCalledWith(2, {
      mission_id: 'mission-1',
      events: [{
        mission_team_id: 'team-1',
        traccar_device_id: 'device-1',
        change: 'left',
        observed_at: '2026-08-23T11:02:00.000Z',
      }],
    })
  })

  it('a second roster cannot bypass a pending retry or restore an old server after a switch [DON-412]', async () => {
    const held = createDeferred<readonly MissionParticipant[]>()
    const store = createStore()
    store.listMissionParticipants.mockRejectedValueOnce(new Error('busy')).mockReturnValueOnce(held.promise)
    const states: Array<{ availableDevices: readonly unknown[] }> = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: (state) => states.push(state) })
    await runtime.refreshMission('mission-1')
    const first = runtime.applyRoster([device('one', 'group-1')])
    const second = runtime.applyRoster([device('two', 'group-1')])
    expect(states.at(-1)?.availableDevices).toEqual([])
    runtime.resetConnection()
    held.resolve([])
    await Promise.all([first, second])
    expect(states.at(-1)?.availableDevices).toEqual([])
  })

  it('replays a held roster before overlapping polls waiting for one retry [DON-412]', async () => {
    const held = createDeferred<readonly MissionParticipant[]>()
    const store = createStore()
    store.listMissionParticipants.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('still busy'))
      .mockReturnValueOnce(held.promise)
    const rosters: string[] = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => {
        const id = state.availableDevices[0]?.device_id
        if (id && id !== rosters.at(-1)) rosters.push(id)
      },
    })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster([device('first', null)])
    const second = runtime.applyRoster([device('second', null)])
    const third = runtime.applyRoster([device('third', null)])
    held.resolve([])
    await Promise.all([second, third])
    expect(rosters).toEqual(['first', 'second', 'third'])
  })

  it.each(['before', 'after'])('a delayed review retry cannot hold the next roster or Finish with bridge %s enrolment [DON-412]', async (timing) => {
    const held = createDeferred<readonly MissionParticipant[]>()
    const store = createStore({ participants: [], membershipEvents: [] })
    store.listMissionParticipants.mockRejectedValueOnce(new Error('busy')).mockReturnValueOnce(held.promise)
    const states: Array<{ availableDevices: readonly { device_id: string }[] }> = []
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: (state) => states.push(state) })
    await runtime.refreshMission('review')
    const old = runtime.applyRoster([device('old', null)])
    if (timing === 'before') await runtime.refreshMission('next')
    await runtime.selectInitialParticipants('next', 'Coordinator')
    if (timing === 'after') await runtime.refreshMission('next')
    const live = runtime.applyRoster([device('current', null)])
    const finish = vi.fn().mockResolvedValue('finished')
    const done = runtime.runWithMembershipFinishFence('next', finish)
    try {
      expect.soft(states.at(-1)?.availableDevices.map((row) => row.device_id)).toEqual(['current'])
      await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce(), { timeout: 500 })
    } finally {
      held.resolve([])
      await Promise.all([old, live, done])
    }
    expect(states.at(-1)?.availableDevices.map((row) => row.device_id)).toEqual(['current'])
  })

  it('retries failed participant hydration on the next roster observation', async () => {
    const store = createStore()
    store.listMissionParticipants
      .mockRejectedValueOnce(new Error('temporary participant read failure'))
      .mockResolvedValue([GROUP_PARTICIPANT])
    const states: Array<{ readonly error: string | null }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })

    await runtime.refreshMission('mission-1')
    expect(states.at(-1)?.error).toMatch(/temporary participant read failure/i)
    await runtime.applyRoster([device('device-1', 'group-1')])

    expect(store.listMissionParticipants).toHaveBeenCalledTimes(2)
    expect(states.at(-1)?.error).toBeNull()
  })

  it('makes a newly observed selected-group member operationally visible before its durable write settles', async () => {
    const membershipWrite = createDeferred<readonly GroupMembershipEvent[]>()
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents.mockReturnValueOnce(membershipWrite.promise)
    const states: Array<{ readonly scope: {
      readonly filterSnapshot: (snapshot: {
        readonly devices: readonly ReturnType<typeof device>[]
        readonly positions: readonly ReturnType<typeof position>[]
        readonly breadcrumbs: readonly ReturnType<typeof position>[]
      }) => { readonly positions: readonly ReturnType<typeof position>[] }
    } }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state as never),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })
    await runtime.refreshMission('mission-1')

    const pending = runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )

    expect(states.at(-1)?.scope.filterSnapshot({
      devices: [device('device-2', 'group-1')],
      positions: [position('current-device-2', 'device-2', '2026-08-23T11:00:00.000Z')],
      breadcrumbs: [],
    }).positions).toEqual([
      expect.objectContaining({ id: 'current-device-2', device_id: 'device-2' }),
    ])
    membershipWrite.resolve([{
      ...INITIAL_MEMBERSHIP,
      id: 'membership-device-2',
      sequence: 1,
      traccar_device_id: 'device-2',
      observed_at: '2026-08-23T11:00:00.000Z',
    }])
    await pending
  })

  it('serializes roster reconciliation and corrects an older write from the latest roster', async () => {
    const firstWrite = createDeferred<readonly GroupMembershipEvent[]>()
    const store = createStore()
    store.recordGroupMembershipEvents
      .mockReturnValueOnce(firstWrite.promise)
      .mockImplementation(async (input) => input.events.map((event, index) => ({
        ...event,
        id: `corrective-${index}`,
        sequence: 3 + index,
        mission_id: input.mission_id,
      })))
    const states: Array<{ readonly scope: { readonly includesAt: (id: string, at: string) => boolean } }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-1')

    // The first absence is held; the second complete roster writes the leave [DON-300].
    await runtime.applyRoster([], '2026-08-23T10:59:00.000Z')
    const older = runtime.applyRoster([], '2026-08-23T11:00:00.000Z')
    await vi.waitFor(() => expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(1))
    const newer = runtime.applyRoster(
      [device('device-1', 'group-1')],
      '2026-08-23T11:01:00.000Z',
    )
    firstWrite.resolve([{
      ...INITIAL_MEMBERSHIP,
      id: 'membership-left',
      sequence: 2,
      change: 'left',
      observed_at: '2026-08-23T11:00:00.000Z',
    }])
    await Promise.all([older, newer])

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(2)
    expect(store.recordGroupMembershipEvents).toHaveBeenLastCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-1',
        change: 'member',
        observed_at: '2026-08-23T11:01:00.000Z',
      })],
    })
    expect(states.at(-1)?.scope.includesAt('device-1', '2026-08-23T11:02:00.000Z')).toBe(true)
  })

  it('retries an identical roster after its durable membership write fails', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents
      .mockRejectedValueOnce(new Error('temporary membership write failure'))
      .mockImplementationOnce(async (input) => input.events.map((event, index) => ({
        ...event,
        id: `retry-${index}`,
        sequence: index + 1,
        mission_id: input.mission_id,
      })))
    const states: Array<{ readonly rosterError: string | null }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-1')
    const roster = [device('device-2', 'group-1')]

    await runtime.applyRoster(roster, '2026-08-23T11:00:00.000Z')
    expect(states.at(-1)?.rosterError).toMatch(/temporary membership write failure/i)
    await runtime.applyRoster(roster, '2026-08-23T11:01:00.000Z')

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(2)
    expect(states.at(-1)?.rosterError).toBeNull()
  })

  it('drops a member awaiting a failed membership write once their group is removed [DON-374]', async () => {
    let participants: readonly MissionParticipant[] = [GROUP_PARTICIPANT]
    const store = createStore({ participants, membershipEvents: [] })
    store.listMissionParticipants.mockImplementation(async () => participants)
    store.selectMissionParticipants.mockImplementation(async () => participants)
    store.recordGroupMembershipEvents.mockRejectedValue(new Error('disk busy'))
    store.removeMissionParticipant.mockImplementation(async () => {
      participants = [{ ...GROUP_PARTICIPANT, removed_at: '2026-08-23T11:05:00.000Z', removed_by: 'Coordinator' }]
    })
    const states: Array<{ readonly scope: { readonly operationalDeviceIdsAt: (at: string) => readonly string[] } }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster([device('device-2', 'group-1')], '2026-08-23T11:00:00.000Z')
    expect(states.at(-1)?.scope.operationalDeviceIdsAt(new Date().toISOString())).toEqual(['device-2'])

    // The group is no longer selected, so only the pending membership write
    // could still keep device-2 on the map.
    await runtime.removeParticipant(GROUP_PARTICIPANT.id, 'Coordinator')

    expect(states.at(-1)?.scope.operationalDeviceIdsAt(new Date().toISOString())).toEqual([])
  })

  it('retries the original membership delta without moving its observation time', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockImplementationOnce(async (input) => input.events.map((event, index) => ({
        ...event,
        id: `retry-${index}`,
        sequence: index + 1,
        mission_id: input.mission_id,
      })))
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    const roster = [device('device-2', 'group-1')]

    await runtime.applyRoster(roster, '2026-08-23T11:00:00.000Z')
    await runtime.applyRoster(roster, '2026-08-23T11:05:00.000Z')

    expect(store.recordGroupMembershipEvents).toHaveBeenNthCalledWith(2, {
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
  })

  it('keeps a failed positive membership delta visible through an incomplete roster', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents.mockRejectedValue(new Error('disk busy'))
    const states: Array<{
      readonly rosterError: string | null
      readonly scope: {
        readonly operationalDeviceIdsAt: (timestamp: string) => readonly string[]
      }
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-1')

    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    await runtime.applyRoster([], '2026-08-23T11:05:00.000Z', { complete: false })

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(2)
    expect(store.recordGroupMembershipEvents).toHaveBeenLastCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
    expect(states.at(-1)?.scope.operationalDeviceIdsAt(
      '2026-08-23T11:05:00.000Z',
    )).toContain('device-2')
    expect(states.at(-1)?.rosterError).toMatch(/disk busy/i)
  })

  it('refuses mission finish until the original membership delta is durably retried', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockImplementationOnce(async (input) => input.events.map((event, index) => ({
        ...event,
        id: `finish-retry-${index}`,
        sequence: index + 1,
        mission_id: input.mission_id,
      })))
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    const finish = vi.fn().mockResolvedValue('finished')

    await expect(runtime.runWithMembershipFinishFence('mission-1', finish))
      .rejects.toThrow(/cannot be finished.*membership|membership.*before finishing/i)
    expect(finish).not.toHaveBeenCalled()

    await expect(runtime.runWithMembershipFinishFence('mission-1', finish))
      .resolves.toBe('finished')
    expect(finish).toHaveBeenCalledTimes(1)
    expect(store.recordGroupMembershipEvents).toHaveBeenNthCalledWith(3, {
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
  })

  it('holds the membership fence across the persisted finish transition', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    const finish = createDeferred<string>()

    const pendingFinish = runtime.runWithMembershipFinishFence(
      'mission-1',
      () => finish.promise,
    )
    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )

    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
    finish.resolve('finished')
    await expect(pendingFinish).resolves.toBe('finished')
  })

  it('replays observations received after the cutoff when persisted finish is refused', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    const states: ParticipantRuntimeState[] = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })
    await runtime.refreshMission('mission-1')
    const finishGate = createDeferred<void>()
    const pendingFinish = runtime.runWithMembershipFinishFence(
      'mission-1',
      async () => {
        await finishGate.promise
        throw new Error('Participant history backfill is incomplete.')
      },
    )
    await Promise.resolve()

    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
    expect(states.at(-1)?.scope.operationalDeviceIdsAt(
      '2026-08-23T11:00:00.000Z',
    )).toContain('device-2')

    finishGate.resolve()
    await expect(pendingFinish).rejects.toThrow(/backfill is incomplete/i)

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
    expect(states.at(-1)?.scope.operationalDeviceIdsAt(
      '2026-08-23T11:00:00.000Z',
    )).toContain('device-2')
  })

  it('forces durable reconciliation when refused-finish replay matches the provisional roster', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster([], '2026-08-23T10:55:00.000Z')
    store.recordGroupMembershipEvents.mockClear()
    const finishGate = createDeferred<void>()
    const pendingFinish = runtime.runWithMembershipFinishFence(
      'mission-1',
      async () => {
        await finishGate.promise
        throw new Error('Participant history backfill is incomplete.')
      },
    )
    await Promise.resolve()

    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    finishGate.resolve()
    await expect(pendingFinish).rejects.toThrow(/backfill is incomplete/i)

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
  })

  it('retains a newer authoritative roster while an older membership retry fails again', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.recordGroupMembershipEvents
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockRejectedValueOnce(new Error('disk still busy'))
      .mockImplementation(async (input) => input.events.map((event, index) => ({
        ...event,
        id: `recovered-${store.recordGroupMembershipEvents.mock.calls.length}-${index}`,
        sequence: store.recordGroupMembershipEvents.mock.calls.length + index,
        mission_id: input.mission_id,
      })))
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')

    await runtime.applyRoster(
      [device('device-a', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    await runtime.applyRoster(
      [device('device-b', 'group-1')],
      '2026-08-23T11:05:00.000Z',
    )
    await runtime.applyRoster(
      [device('device-b', 'group-1')],
      '2026-08-23T11:10:00.000Z',
    )

    // The newer roster is retained: b joins at 11:05, and a's absence first
    // seen at 11:05 is confirmed and dated at 11:10 [DON-300].
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: expect.arrayContaining([expect.objectContaining({
        traccar_device_id: 'device-b',
        change: 'member',
        observed_at: '2026-08-23T11:05:00.000Z',
      })]),
    })
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: expect.arrayContaining([expect.objectContaining({
        traccar_device_id: 'device-a',
        change: 'left',
        observed_at: '2026-08-23T11:10:00.000Z',
      })]),
    })
  })

  it('settles a pre-fence roster observation that is still recovering participant scope', async () => {
    const recoveredParticipants = createDeferred<readonly MissionParticipant[]>()
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.listMissionParticipants
      .mockRejectedValueOnce(new Error('participant scope unavailable'))
      .mockReturnValueOnce(recoveredParticipants.promise)
    let missionFinished = false
    store.recordGroupMembershipEvents.mockImplementation(async (input) => {
      if (missionFinished) {
        throw new Error('Finished and finalized missions are read-only for participant changes.')
      }
      return input.events.map((event, index) => ({
        ...event,
        id: `recovered-membership-${index}`,
        sequence: index + 1,
        mission_id: input.mission_id,
      }))
    })
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')

    const pendingRoster = runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    await vi.waitFor(() => {
      expect(store.listMissionParticipants).toHaveBeenCalledTimes(2)
    })
    const finish = vi.fn().mockImplementation(async () => {
      missionFinished = true
      return 'finished'
    })
    const pendingFinish = runtime.runWithMembershipFinishFence('mission-1', finish)

    await Promise.resolve()
    const finishCallsBeforeRecovery = finish.mock.calls.length
    recoveredParticipants.resolve([GROUP_PARTICIPANT])
    await expect(pendingRoster).resolves.toBeUndefined()
    await expect(pendingFinish).resolves.toBe('finished')

    expect(finishCallsBeforeRecovery).toBe(0)
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
    expect(store.recordGroupMembershipEvents.mock.invocationCallOrder[0])
      .toBeLessThan(finish.mock.invocationCallOrder[0]!)
  })

  it('waits for held participant hydration without starving the event loop', async () => {
    const recoveredParticipants = createDeferred<readonly MissionParticipant[]>()
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.listMissionParticipants
      .mockRejectedValueOnce(new Error('participant scope unavailable'))
      .mockReturnValueOnce(recoveredParticipants.promise)
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    const pendingRoster = runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    await vi.waitFor(() => {
      expect(store.listMissionParticipants).toHaveBeenCalledTimes(2)
    })
    const finish = vi.fn().mockResolvedValue('finished')
    const pendingFinish = runtime.runWithMembershipFinishFence('mission-1', finish)

    setTimeout(() => recoveredParticipants.resolve([GROUP_PARTICIPANT]), 0)

    await expect(pendingRoster).resolves.toBeUndefined()
    await expect(pendingFinish).resolves.toBe('finished')
    expect(finish).toHaveBeenCalledOnce()
  }, 1_000)

  it('refuses finish after repeated hydration failure and retains the exact observation for retry', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.listMissionParticipants
      .mockRejectedValueOnce(new Error('participant scope unavailable'))
      .mockRejectedValueOnce(new Error('participant scope still unavailable'))
      .mockResolvedValue([GROUP_PARTICIPANT])
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:00:00.000Z',
    )
    const finish = vi.fn().mockResolvedValue('finished')

    await expect(runtime.runWithMembershipFinishFence('mission-1', finish))
      .rejects.toThrow(/participant scope|membership.*before finishing/i)
    expect(finish).not.toHaveBeenCalled()

    await runtime.applyRoster(
      [device('device-2', 'group-1')],
      '2026-08-23T11:05:00.000Z',
    )
    expect(store.recordGroupMembershipEvents).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      events: [expect.objectContaining({
        traccar_device_id: 'device-2',
        change: 'member',
        observed_at: '2026-08-23T11:00:00.000Z',
      })],
    })
  })

  it('reconciles an unchanged server roster again after the active mission changes', async () => {
    const store = createStore({ participants: [GROUP_PARTICIPANT], membershipEvents: [] })
    store.listMissionParticipants.mockImplementation(async (missionId: string) => [{
      ...GROUP_PARTICIPANT,
      mission_id: missionId,
      id: `participant-${missionId}`,
      mission_team_id: `team-${missionId}`,
    }])
    store.listGroupMembershipEvents.mockResolvedValue([])
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    const roster = [device('device-1', 'group-1')]

    await runtime.refreshMission('mission-a')
    await runtime.applyRoster(roster, '2026-08-23T11:00:00.000Z')
    await runtime.refreshMission('mission-b')
    await runtime.applyRoster(roster, '2026-08-23T11:01:00.000Z')

    expect(store.recordGroupMembershipEvents).toHaveBeenCalledTimes(2)
    expect(store.recordGroupMembershipEvents).toHaveBeenLastCalledWith({
      mission_id: 'mission-b',
      events: [expect.objectContaining({
        mission_team_id: 'team-mission-b',
        traccar_device_id: 'device-1',
        change: 'member',
      })],
    })
  })

  it('publishes how many group rows the server sent that could not be read, and clears it on a full list [DON-402]', async () => {
    const states: Array<{ readonly availableGroups: readonly unknown[]; readonly groupsRejectedCount: number }> = []
    const runtime = await startParticipantRuntime({
      participantStore: createStore(),
      applyRuntime: (state) => states.push(state),
    })
    const groups = [
      { group_id: 'group-1', name: 'Hill Team', parent_group_id: null },
      { group_id: 'group-2', name: 'Valley Team', parent_group_id: null },
    ]
    runtime.applyGroups(groups, { rejectedCount: 1 })
    expect(states.at(-1)).toMatchObject({ availableGroups: groups, groupsRejectedCount: 1 })

    runtime.applyGroups(groups)
    expect(states.at(-1)).toMatchObject({ availableGroups: groups, groupsRejectedCount: 0 })
  })


  it('selects the start roster with group membership frozen from the observed roster', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([
      device('device-1', 'group-1'),
      device('device-2', null),
    ], '2026-08-23T10:00:00.000Z')
    runtime.toggleDraftGroup('group-1')
    runtime.toggleDraftDevice('device-2')

    await runtime.selectInitialParticipants('mission-1', 'Coordinator')

    expect(store.selectMissionParticipants).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      groups: [{
        traccar_group_id: 'group-1',
        name: 'Hill Team',
        member_device_ids: ['device-1'],
      }],
      devices: [{ traccar_device_id: 'device-2' }],
      selected_by: 'Coordinator',
    })
  })

  it('selects the draft captured at Start even when a mission change refresh clears the live draft', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-earlier')
    await runtime.refreshMission(null)
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-2', null)], '2026-08-23T10:00:00.000Z')
    await runtime.refreshMission('mission-earlier')
    runtime.toggleDraftGroup('group-1')
    runtime.toggleDraftDevice('device-2')
    const draft = runtime.takeDraftSnapshot()

    await runtime.refreshMission('mission-next')
    await runtime.selectInitialParticipants('mission-next', 'Coordinator', draft)

    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: 'mission-next',
      groups: [expect.objectContaining({ traccar_group_id: 'group-1', member_device_ids: ['device-1'] })],
      devices: [{ traccar_device_id: 'device-2' }],
    }))
  })

  it('fails loudly when a non-empty selection records no participants', async () => {
    const store = createStore({ participants: [] })
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.applyRoster([device('device-2', null)])
    runtime.toggleDraftDevice('device-2')

    await expect(runtime.selectInitialParticipants('mission-1', 'Coordinator', runtime.takeDraftSnapshot()))
      .rejects.toThrow(/no participants were recorded/i)
  })

  it('propagates an initial participant write failure and preserves the operator draft', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockRejectedValueOnce(new Error('participant write failed'))
    const states: Array<{ readonly draftDeviceIds: readonly string[]; readonly error: string | null }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.applyRoster([device('device-2', null)])
    runtime.toggleDraftDevice('device-2')

    await expect(runtime.selectInitialParticipants('mission-1', 'Coordinator'))
      .rejects.toThrow(/participant write failed/i)

    expect(states.at(-1)).toMatchObject({
      draftDeviceIds: ['device-2'],
      error: 'participant write failed',
    })
  })

  it('refuses group selection while the normalized roster is incomplete', async () => {
    const store = createStore()
    const states: Array<{ readonly rosterError: string | null; readonly draftGroupIds: readonly string[] }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster(
      [device('device-1', 'group-1')],
      '2026-08-23T10:00:00.000Z',
      { complete: false },
    )
    runtime.toggleDraftGroup('group-1')

    await expect(runtime.selectInitialParticipants('mission-1', 'Coordinator'))
      .rejects.toThrow(/complete.*roster|roster.*complete/i)

    expect(store.selectMissionParticipants).not.toHaveBeenCalled()
    expect(states.at(-1)).toMatchObject({
      draftGroupIds: ['group-1'],
      rosterError: expect.stringMatching(/complete.*roster|roster.*complete/i),
    })
  })

  it('removes a direct draft selection when its group becomes selected', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1')])
    runtime.toggleDraftDevice('device-1')
    runtime.toggleDraftGroup('group-1')

    await runtime.selectInitialParticipants('mission-1', 'Coordinator')

    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      devices: [],
      groups: [expect.objectContaining({ member_device_ids: ['device-1'] })],
    }))
  })

  it('passes the observed group roster into a later group-add duplicate check', async () => {
    const store = createStore({
      participants: [{
        ...GROUP_PARTICIPANT,
        id: 'participant-device',
        kind: 'device',
        mission_team_id: null,
        traccar_group_id: null,
        team_name: null,
        traccar_device_id: 'device-1',
      }],
      membershipEvents: [],
    })
    store.addMissionParticipant.mockRejectedValueOnce(
      new Error('Participant group already covers an active individual device.'),
    )
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1')])

    const result = await runtime.addParticipant({
      kind: 'group',
      ref: { traccar_group_id: 'group-1', name: 'Hill Team' },
      confirmed_by: 'Coordinator',
    })

    expect(result).toBeNull()
    expect(store.addMissionParticipant).toHaveBeenCalledWith(expect.objectContaining({
      mission_id: 'mission-1',
      kind: 'group',
      ref: {
        traccar_group_id: 'group-1',
        name: 'Hill Team',
        member_device_ids: ['device-1'],
      },
    }))
  })

  it('does not republish a semantically unchanged discovery roster [DON-271]', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startParticipantRuntime({
      participantStore: createStore({ participants: [], membershipEvents: [] }),
      applyRuntime,
    })
    const roster = [device('device-1', 'group-1'), device('device-2', null)]

    await runtime.applyRoster(roster)
    expect(applyRuntime).toHaveBeenCalledTimes(2)

    await runtime.applyRoster(roster.map((entry) => ({ ...entry })))
    expect(applyRuntime).toHaveBeenCalledTimes(2)
  })

  it('publishes one scope change when a complete mission roster needs no membership writes', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startParticipantRuntime({
      participantStore: createStore({ participants: [], membershipEvents: [] }),
      applyRuntime,
    })
    await runtime.refreshMission('mission-1')
    applyRuntime.mockClear()

    await runtime.applyRoster([device('device-1', null)])

    expect(applyRuntime).toHaveBeenCalledTimes(1)
  })

  it('warns beyond 100 selected devices without truncating the active scope', async () => {
    const store = createStore({
      participants: Array.from({ length: 101 }, (_, index) => ({
        ...GROUP_PARTICIPANT,
        id: `participant-${index}`,
        kind: 'device' as const,
        mission_team_id: null,
        traccar_group_id: null,
        team_name: null,
        traccar_device_id: `device-${index}`,
      })),
      membershipEvents: [],
    })
    const states: Array<{ readonly envelope: { readonly activeDeviceCount: number; readonly warning: string | null } }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
      now: () => new Date('2026-08-23T11:00:00.000Z'),
    })

    await runtime.refreshMission('mission-1')

    expect(states.at(-1)?.envelope.activeDeviceCount).toBe(101)
    expect(states.at(-1)?.envelope.warning).toContain('all selected devices will still be included')
  })

  it('does not let a completed mutation for mission A replace mission B scope', async () => {
    const mutation = createDeferred<MissionParticipant>()
    const store = createStore({ participants: [], membershipEvents: [] })
    store.addMissionParticipant.mockReturnValueOnce(mutation.promise)
    store.listMissionParticipants.mockImplementation(async (missionId: string) =>
      missionId === 'mission-b'
        ? [{ ...GROUP_PARTICIPANT, id: 'participant-b', mission_id: 'mission-b' }]
        : [])
    const states: Array<{
      readonly activeMissionId: string | null
      readonly participants: readonly MissionParticipant[]
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')
    await runtime.applyRoster([device('device-a', null)])
    const pending = runtime.addParticipant({
      kind: 'device', ref: 'device-a', confirmed_by: 'Coordinator',
    })
    await runtime.refreshMission('mission-b')

    mutation.resolve({
      ...GROUP_PARTICIPANT,
      id: 'participant-a', mission_id: 'mission-a', kind: 'device',
      mission_team_id: null, traccar_group_id: null, team_name: null,
      traccar_device_id: 'device-a',
    })
    await pending

    expect(states.at(-1)?.activeMissionId).toBe('mission-b')
    expect(states.at(-1)?.participants).toEqual([
      expect.objectContaining({ id: 'participant-b', mission_id: 'mission-b' }),
    ])
  })

  it('does not let completed initial selection for mission A replace mission B scope', async () => {
    const selection = createDeferred<readonly MissionParticipant[]>()
    const store = createStore({ participants: [], membershipEvents: [] })
    store.selectMissionParticipants.mockReturnValueOnce(selection.promise)
    store.listMissionParticipants.mockImplementation(async (missionId: string) =>
      missionId === 'mission-b'
        ? [{ ...GROUP_PARTICIPANT, id: 'participant-b', mission_id: 'mission-b' }]
        : [])
    const states: Array<{
      readonly activeMissionId: string | null
      readonly participants: readonly MissionParticipant[]
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })

    const pending = runtime.selectInitialParticipants('mission-a', 'Coordinator')
    await runtime.refreshMission('mission-b')
    selection.resolve([])
    await pending

    expect(states.at(-1)?.activeMissionId).toBe('mission-b')
    expect(states.at(-1)?.participants).toEqual([
      expect.objectContaining({ id: 'participant-b', mission_id: 'mission-b' }),
    ])
  })

  it('publishes a fail-closed loading scope while a new mission selection is pending', async () => {
    const selection = createDeferred<readonly MissionParticipant[]>()
    const store = createStore()
    store.selectMissionParticipants.mockReturnValueOnce(selection.promise)
    const states: Array<{
      readonly activeMissionId: string | null
      readonly loading: boolean
      readonly saving: boolean
      readonly participants: readonly MissionParticipant[]
      readonly scope: { readonly includesAt: (id: string, at: string) => boolean }
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')

    const pending = runtime.selectInitialParticipants('mission-b', 'Coordinator')

    expect(states.at(-1)).toMatchObject({
      activeMissionId: 'mission-b',
      loading: true,
      saving: true,
      participants: [],
    })
    expect(states.at(-1)?.scope.includesAt(
      'device-1',
      '2026-08-23T11:00:00.000Z',
    )).toBe(false)
    selection.resolve([])
    await pending
  })

  it('does not let a stale mission mutation clear the active mission saving guard', async () => {
    const missionAWrite = createDeferred<MissionParticipant>()
    const missionBWrite = createDeferred<MissionParticipant>()
    const store = createStore({ participants: [], membershipEvents: [] })
    store.addMissionParticipant
      .mockReturnValueOnce(missionAWrite.promise)
      .mockReturnValueOnce(missionBWrite.promise)
    const states: Array<{ readonly activeMissionId: string | null; readonly saving: boolean }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')
    await runtime.applyRoster([device('device-a', null)])
    const pendingA = runtime.addParticipant({
      kind: 'device', ref: 'device-a', confirmed_by: 'Coordinator',
    })
    await runtime.refreshMission('mission-b')
    await runtime.applyRoster([device('device-b', null), device('device-c', null)])
    const pendingB = runtime.addParticipant({
      kind: 'device', ref: 'device-b', confirmed_by: 'Coordinator',
    })

    missionAWrite.resolve({
      ...GROUP_PARTICIPANT,
      id: 'participant-a', mission_id: 'mission-a', kind: 'device',
      mission_team_id: null, traccar_group_id: null, team_name: null,
      traccar_device_id: 'device-a',
    })
    await pendingA

    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-b', saving: true })
    await expect(runtime.addParticipant({
      kind: 'device', ref: 'device-c', confirmed_by: 'Coordinator',
    })).resolves.toBeNull()
    expect(store.addMissionParticipant).toHaveBeenCalledTimes(2)

    missionBWrite.resolve({
      ...GROUP_PARTICIPANT,
      id: 'participant-b', mission_id: 'mission-b', kind: 'device',
      mission_team_id: null, traccar_group_id: null, team_name: null,
      traccar_device_id: 'device-b',
    })
    await pendingB
  })
})

function device(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId,
    name: deviceId,
    status: 'online' as const,
    last_seen: '2026-08-23T11:00:00.000Z',
    unique_id: `unique-${deviceId}`,
    category: null,
    group_id: groupId,
  }
}

function position(id: string, deviceId: string, timestamp: string) {
  return {
    id,
    device_id: deviceId,
    lat: 52,
    lon: -9,
    altitude: null,
    speed: null,
    battery: null,
    accuracy: null,
    timestamp,
    source: 'traccar',
    data_origin: 'live' as const,
    cache_age_seconds: null,
    device_cache_stale: false,
  }
}

function createStore(overrides: {
  readonly participants?: readonly MissionParticipant[]
  readonly membershipEvents?: readonly GroupMembershipEvent[]
} = {}) {
  const participants = overrides.participants ?? [GROUP_PARTICIPANT]
  const membershipEvents = overrides.membershipEvents ?? [INITIAL_MEMBERSHIP]
  return {
    selectMissionParticipants: vi.fn().mockResolvedValue(participants),
    addMissionParticipant: vi.fn(),
    removeMissionParticipant: vi.fn(),
    listMissionParticipants: vi.fn().mockResolvedValue(participants),
    recordGroupMembershipEvents: vi.fn().mockImplementation(async (input) =>
      input.events.map((
        event: Omit<GroupMembershipEvent, 'id' | 'sequence' | 'mission_id'>,
        index: number,
      ) => ({
        ...event,
        id: `new-${index}`,
        sequence: membershipEvents.length + index + 1,
        mission_id: 'mission-1',
      }))),
    listGroupMembershipEvents: vi.fn().mockResolvedValue(membershipEvents),
    listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([]),
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve
  })
  return { promise, resolve }
}
