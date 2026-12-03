import { describe, expect, it, vi } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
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

    const captured = runtime.captureStartSelection('Coordinator')

    const basis = store.noteStartSelectionBasis.mock.calls.at(-1)?.[0]
    expect(basis).toMatchObject({ server_url: '', login: '', connection_number: 0 })
    expect(captured).toEqual({
      selection: {
        basis,
        groups: [{
          traccar_group_id: 'group-1',
          name: 'Hill Team',
          member_device_ids: ['device-1'],
        }],
        devices: [{ traccar_device_id: 'device-2' }],
        selected_by: 'Coordinator',
      },
    })
  })

  it('gives the Start selection a new version when what it would enrol changes, and only then [DON-402]', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: vi.fn() })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-2', 'group-1'), device('device-3', null)], '2026-08-23T10:00:00.000Z')
    runtime.toggleDraftGroup('group-1')
    const version = () => {
      const captured = runtime.captureStartSelection('Coordinator')
      if ('refusal' in captured) throw new Error(captured.refusal)
      expect(store.noteStartSelectionBasis.mock.calls.at(-1)?.[0]).toEqual(captured.selection.basis)
      return captured.selection.basis.selection_version
    }
    const atClick = version()

    // The same radios re-listed in another order, and a change to someone not ticked.
    await runtime.applyRoster([device('device-2', 'group-1'), device('device-1', 'group-1')], '2026-08-23T10:00:05.000Z')
    expect(version()).toBe(atClick)

    // A ticked group's radios change.
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-4', 'group-1')], '2026-08-23T10:00:10.000Z')
    const afterMemberChange = version()
    expect(afterMemberChange).toBeGreaterThan(atClick)

    // The coordinator changes a tick.
    runtime.toggleDraftGroup('group-1')
    const afterEdit = version()
    expect(afterEdit).toBeGreaterThan(afterMemberChange)

    // The connection is replaced, even if the new server lists the same IDs.
    runtime.resetConnection()
    const captured = runtime.captureStartSelection('Coordinator')
    expect(captured).toMatchObject({ selection: { basis: { connection_number: 1 } } })
  })

  it('keeps the Start selection version when a ticked group is only renamed, or the connection goes with nobody ticked [DON-402]', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: vi.fn() })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-2', null)], '2026-08-23T10:00:00.000Z')
    runtime.toggleDraftGroup('group-1')
    const version = () => {
      const captured = runtime.captureStartSelection('Coordinator')
      if ('refusal' in captured) throw new Error(captured.refusal)
      return captured.selection.basis.selection_version
    }
    const ticked = version()

    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team North', parent_group_id: null }])
    expect(version()).toBe(ticked)
    expect(runtime.captureStartSelection('Coordinator')).toMatchObject({ selection: { groups: [{ name: 'Hill Team North' }] } })

    runtime.toggleDraftGroup('group-1')
    const nobody = version()
    runtime.clearCatalogue()
    expect(version()).toBe(nobody)
    runtime.resetConnection()
    expect(version()).toBe(nobody)
  })

  it('empties the Start ticks and loads the mission once Start has created it', async () => {
    const store = createStore()
    const states: Array<{ readonly activeMissionId: string | null; readonly draftGroupIds: readonly string[]; readonly draftDeviceIds: readonly string[] }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    runtime.applyGroups([{ group_id: 'group-1', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([device('device-1', 'group-1'), device('device-2', null)], '2026-08-23T10:00:00.000Z')
    runtime.toggleDraftGroup('group-1')
    runtime.toggleDraftDevice('device-2')

    await runtime.completeStart('mission-next')

    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-next', draftGroupIds: [], draftDeviceIds: [] })
    expect(store.listMissionParticipants).toHaveBeenCalledWith('mission-next')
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

    expect(runtime.captureStartSelection('Coordinator'))
      .toEqual({ refusal: expect.stringMatching(/complete.*roster|roster.*complete/i) })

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

    expect(runtime.captureStartSelection('Coordinator')).toEqual({
      selection: expect.objectContaining({
        devices: [],
        groups: [expect.objectContaining({ member_device_ids: ['device-1'] })],
      }),
    })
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

  it('does not let a completed Start for mission A replace mission B scope', async () => {
    const selection = createDeferred<readonly MissionParticipant[]>()
    const store = createStore({ participants: [], membershipEvents: [] })
    store.listMissionParticipants.mockImplementation(async (missionId: string) =>
      missionId === 'mission-b'
        ? [{ ...GROUP_PARTICIPANT, id: 'participant-b', mission_id: 'mission-b' }]
        : selection.promise)
    const states: Array<{
      readonly activeMissionId: string | null
      readonly participants: readonly MissionParticipant[]
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })

    const pending = runtime.completeStart('mission-a')
    await runtime.refreshMission('mission-b')
    selection.resolve([])
    await pending

    expect(states.at(-1)?.activeMissionId).toBe('mission-b')
    expect(states.at(-1)?.participants).toEqual([
      expect.objectContaining({ id: 'participant-b', mission_id: 'mission-b' }),
    ])
  })

  it('publishes a fail-closed loading scope while a started mission is loading', async () => {
    const selection = createDeferred<readonly MissionParticipant[]>()
    const store = createStore()
    const states: Array<{
      readonly activeMissionId: string | null
      readonly loading: boolean
      readonly participants: readonly MissionParticipant[]
      readonly scope: { readonly includesAt: (id: string, at: string) => boolean }
    }> = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')
    store.listMissionParticipants.mockReturnValueOnce(selection.promise)

    const pending = runtime.completeStart('mission-b')

    expect(states.at(-1)).toMatchObject({
      activeMissionId: 'mission-b',
      loading: true,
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
    const pendingA = runtime.addParticipant({
      kind: 'device', ref: 'device-a', confirmed_by: 'Coordinator',
    })
    await runtime.refreshMission('mission-b')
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
    noteStartSelectionBasis: vi.fn().mockResolvedValue(undefined),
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
