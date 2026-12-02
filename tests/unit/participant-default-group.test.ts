import { describe, expect, it, vi } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import type { ParticipantRuntimeState } from '../../src/features/participants/participant-store'

const KMRT = { group_id: 'group-kmrt', name: 'KMRT', parent_group_id: null }
const OTHER = { group_id: 'group-other', name: 'Other team', parent_group_id: null }

/** A store boundary that records the pre-start selection. */
function createStore() {
  return {
    selectMissionParticipants: vi.fn().mockResolvedValue([]),
    addMissionParticipant: vi.fn(),
    removeMissionParticipant: vi.fn(),
    listMissionParticipants: vi.fn().mockResolvedValue([]),
    recordGroupMembershipEvents: vi.fn().mockResolvedValue([]),
    listGroupMembershipEvents: vi.fn().mockResolvedValue([]),
    listParticipantBackfillCheckpoints: vi.fn().mockResolvedValue([]),
  }
}

function device(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: deviceId, status: 'online' as const, last_seen: '2026-10-01T11:00:00.000Z',
    unique_id: `unique-${deviceId}`, category: null, group_id: groupId,
  }
}

/** Starts an idle runtime that has seen a complete roster and the server's groups. */
async function idleRuntime(groups = [KMRT, OTHER], store = createStore()) {
  const states: ParticipantRuntimeState[] = []
  const runtime = await startParticipantRuntime({
    participantStore: store,
    applyRuntime: (state) => states.push(state),
  })
  await runtime.applyRoster([device('kmrt-1', KMRT.group_id), device('solo-1', null)], '2026-10-01T11:00:00.000Z')
  runtime.applyGroups(groups)
  return { runtime, latest: () => states.at(-1)! }
}

describe('team default group pre-ticked at Start [DON-296]', () => {
  it('pre-ticks the configured default group in the Start step', async () => {
    const { runtime, latest } = await idleRuntime()

    runtime.setDefaultGroup(KMRT.group_id)

    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
    expect(latest().defaultGroupId).toBe(KMRT.group_id)
    expect(latest().defaultGroupMissing).toBe(false)
  })

  it('keeps the default unticked once the coordinator unticks it', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id)

    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.applyGroups([KMRT, OTHER])
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:01:00.000Z')

    expect(latest().draftGroupIds).toEqual([])
  })

  it('does not pre-tick while the roster is incomplete, because Start would refuse a group', async () => {
    const states: ParticipantRuntimeState[] = []
    const runtime = await startParticipantRuntime({ participantStore: createStore(), applyRuntime: (state) => states.push(state) })
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:00:00.000Z', { complete: false })
    runtime.applyGroups([KMRT])

    runtime.setDefaultGroup(KMRT.group_id)
    expect(states.at(-1)!.draftGroupIds).toEqual([])

    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:01:00.000Z', { complete: true })
    expect(states.at(-1)!.draftGroupIds).toEqual([KMRT.group_id])
  })

  it('says so when the default group is not on the tracking server, and ticks nothing', async () => {
    const { runtime, latest } = await idleRuntime([OTHER])

    runtime.setDefaultGroup(KMRT.group_id)

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissing).toBe(true)
  })

  it('pre-ticks again for the next mission after the previous one started', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id)
    runtime.toggleDraftGroup(KMRT.group_id)

    runtime.clearDraft()

    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
  })

  it('never enrols anyone in a running mission; the default only shapes the next Start draft', async () => {
    const store = createStore()
    const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: () => undefined })
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:00:00.000Z')
    runtime.applyGroups([KMRT])
    await runtime.refreshMission('mission-1')

    runtime.setDefaultGroup(KMRT.group_id)

    expect(store.selectMissionParticipants).not.toHaveBeenCalled()
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
  })

  it('replaces the automatic tick when Settings changes the default', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id)

    runtime.setDefaultGroup(OTHER.group_id)
    expect(latest().draftGroupIds).toEqual([OTHER.group_id])

    runtime.setDefaultGroup(null)
    expect(latest().draftGroupIds).toEqual([])
  })

  it('keeps a group the coordinator ticked themselves when the default changes', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id)
    runtime.toggleDraftGroup(OTHER.group_id)

    runtime.setDefaultGroup(null)

    expect(latest().draftGroupIds).toEqual([KMRT.group_id, OTHER.group_id])
  })

  it('pre-ticks the default for the next mission after the previous one finished', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id)
    // Start and Finish leave the runtime pointed at the finished mission while
    // the next Start step is shown.
    await runtime.refreshMission('mission-1')
    await runtime.refreshMission('mission-1-finished-view')

    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
  })

  it('drops a pre-ticked default group the server stops listing, says so by name, and lets its people be ticked one by one [DON-402]', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-kmrt-1' }])
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])

    runtime.applyGroups([OTHER])

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissing).toBe(true)
    expect(latest().defaultGroupMissingMessage)
      .toContain("Your team's default group 'KMRT' (set in Settings) isn't on the tracking server any more, so nothing was pre-ticked.")

    runtime.toggleDraftDevice('kmrt-1')
    expect(latest().draftDeviceIds).toEqual(['kmrt-1'])
    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toBeNull()

    await runtime.selectInitialParticipants('mission-1', 'Coordinator', runtime.takeDraftSnapshot())
    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      groups: [],
      devices: [{ traccar_device_id: 'kmrt-1' }],
    }))
  })

  it('unticks a group the coordinator chose when the server stops listing it, and names it [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.toggleDraftGroup(OTHER.group_id)

    runtime.applyGroups([KMRT])

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().draftNotice).toBe("'Other team' isn't on the tracking server any more, so it was unticked.")
  })

  it('names the saved default by ID when it was never listed and Settings gave no name [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime([OTHER])
    runtime.setDefaultGroup(KMRT.group_id)
    expect(latest().defaultGroupMissingMessage).toContain("'Traccar group group-kmrt'")
  })

  it('refuses a Start draft before the mission exists when a ticked group is no longer listed [DON-402]', async () => {
    const { runtime } = await idleRuntime()
    runtime.toggleDraftGroup(OTHER.group_id)
    const snapshot = runtime.takeDraftSnapshot()

    runtime.applyGroups([KMRT])

    expect(runtime.checkDraftStartable(snapshot))
      .toBe("'Other team' isn't on the tracking server any more. Check who is ticked, then Start again.")
  })

  it('refuses a Start draft with groups before the mission exists while the roster is incomplete [DON-402]', async () => {
    const { runtime } = await idleRuntime()
    runtime.toggleDraftGroup(OTHER.group_id)
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:02:00.000Z', { complete: false })

    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toMatch(/complete.*roster|roster.*complete/i)
  })

  it('drops a manual group tick when the group list is cleared, names it, and frees its devices [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.applyGroups([KMRT, OTHER], { rejectedCount: 1 })

    runtime.clearCatalogue()

    expect(latest()).toMatchObject({
      availableGroups: [], groupsObserved: false, groupsRejectedCount: 0, draftGroupIds: [],
      defaultGroupMissing: false, defaultGroupMissingMessage: null,
      draftNotice: "'KMRT' was unticked because the tracking server can't be reached. Add people one at a time, or start with nobody and add them later.",
    })
    runtime.toggleDraftDevice('kmrt-1')
    expect(latest().draftDeviceIds).toEqual(['kmrt-1'])
    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toBeNull()
  })

  it('drops an automatic default tick when the list is cleared and ticks it again when the same server answers [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')

    runtime.clearCatalogue()
    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissingMessage).toContain("'KMRT' was unticked because the tracking server can't be reached")

    runtime.applyGroups([KMRT, OTHER])
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
  })

  it('clears every Start tick from the old connection when the server or account changes, and never carries one across by ID [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.toggleDraftDevice('solo-1')

    runtime.resetConnection()

    expect(latest()).toMatchObject({
      draftGroupIds: [], draftDeviceIds: [], availableGroups: [], availableDevices: [], groupsObserved: false,
      draftNotice: "The tracking server or account changed, so the Start ticks from the old one were cleared ('KMRT' and 1 device). Tick who is taking part again.",
    })

    // The new server reuses the numeric ID for a different team.
    runtime.applyGroups([{ group_id: KMRT.group_id, name: 'Other Team B', parent_group_id: null }])
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:05:00.000Z')
    expect(latest().draftGroupIds).toEqual([])
    expect(latest().draftDeviceIds).toEqual([])
  })

  it('enrols every still-valid participant when a group vanishes between the check and enrolment, and says what was skipped [DON-402]', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-solo-1' }])
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.toggleDraftDevice('solo-1')
    const snapshot = runtime.takeDraftSnapshot()
    expect(runtime.checkDraftStartable(snapshot)).toBeNull()

    runtime.applyGroups([OTHER])
    await runtime.selectInitialParticipants('mission-1', 'Coordinator', snapshot)

    expect(store.selectMissionParticipants).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      groups: [],
      devices: [{ traccar_device_id: 'solo-1' }],
      selected_by: 'Coordinator',
      skipped_groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', reason: 'not_on_tracking_server' }],
    })
    expect(latest().error).toBeNull()
    expect(latest().enrolmentNotice).toBe(
      "The mission started, but 'KMRT' was not added: it was no longer on the tracking server. "
        + "Everyone else ticked was added. To add its people, open Participants, choose Change who's taking part, add them one by one, and pick Mission start so their earlier positions are fetched.",
    )
  })

  it('says nobody was added when the only ticked group vanished before enrolment, and still records the skip [DON-402]', async () => {
    const store = createStore()
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    runtime.toggleDraftGroup(KMRT.group_id)
    const snapshot = runtime.takeDraftSnapshot()

    runtime.applyGroups([OTHER])
    await runtime.selectInitialParticipants('mission-1', 'Coordinator', snapshot)

    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      groups: [], devices: [], skipped_groups: [expect.objectContaining({ traccar_group_id: KMRT.group_id })],
    }))
    expect(latest().enrolmentNotice).toBe(
      "The mission started with nobody added: 'KMRT' was no longer on the tracking server. "
        + "To add its people, open Participants, choose Change who's taking part, add them one by one, and pick Mission start so their earlier positions are fetched.",
    )
  })

  it('says the default group is back but not ticked when the coordinator had changed the selection [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    runtime.toggleDraftDevice('solo-1')

    runtime.applyGroups([OTHER])
    runtime.applyGroups([KMRT, OTHER])

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissingMessage)
      .toBe("Your team's default group 'KMRT' is back on the tracking server but is not ticked, because who is taking part was changed. Tick it if your team is taking part.")

    runtime.toggleDraftGroup(KMRT.group_id)
    expect(latest().defaultGroupMissingMessage).toBeNull()
  })

  it('publishes that the device list is last known when the tracker says so [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id), device('solo-1', null)], '2026-10-01T11:06:00.000Z', {
      complete: true, rosterObservationId: 'roster-1', lastKnown: true,
    })
    expect(latest().rosterLastKnown).toBe(true)
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id), device('solo-1', null)], '2026-10-01T11:07:00.000Z', {
      complete: true, rosterObservationId: 'roster-2',
    })
    expect(latest().rosterLastKnown).toBe(false)
  })

  it('never auto-ticks a default chosen on another server or account, and asks for it to be chosen again [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'Hill Team', { chosenOnOtherConnection: true })

    expect(latest().draftGroupIds).toEqual([])
    // Not labelled "team default" in the picker: the ID belongs to this server's group.
    expect(latest().defaultGroupId).toBeNull()
    expect(latest().defaultGroupMissing).toBe(false)
    expect(latest().defaultGroupMissingMessage).toBe(
      "Your team's default group 'Hill Team' was chosen for a different tracking server or account, so nothing was pre-ticked. Choose the team default again in Settings → Tracking sources.",
    )
  })

  it('says the default is waiting for the server, not unticked, while disconnected, and drops that once it is ticked again [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')

    runtime.clearCatalogue()
    expect(latest().draftNotice).toBeNull()
    expect(latest().defaultGroupMissingMessage).toBe(
      "Your team's default group 'KMRT' was unticked because the tracking server can't be reached. It will be ticked again when the server answers, unless you change who is taking part.",
    )

    runtime.applyGroups([KMRT, OTHER])
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
    expect(latest().draftNotice).toBeNull()
    expect(latest().defaultGroupMissingMessage).toBeNull()
  })

  it('unticks a radio that a complete roster no longer lists, and names it [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.toggleDraftDevice('solo-1')

    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:08:00.000Z')

    expect(latest().draftDeviceIds).toEqual([])
    expect(latest().draftNotice).toBe("'solo-1' isn't in the tracking server's device list any more, so it was unticked.")
    expect(runtime.takeDraftSnapshot().deviceIds).toEqual([])
  })

  it('keeps a ticked radio missing from an incomplete roster visible so it can be unticked [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.toggleDraftDevice('solo-1')

    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:08:00.000Z', { complete: false })

    expect(latest().draftDeviceIds).toEqual(['solo-1'])
    expect(latest().unlistedDraftDevices).toEqual([{ deviceId: 'solo-1', name: 'solo-1' }])
    runtime.toggleDraftDevice('solo-1')
    expect(latest().draftDeviceIds).toEqual([])
    expect(latest().unlistedDraftDevices).toEqual([])
  })

  it('refuses group ticks when a refresh could not read the devices, so a group never starts with unknown members [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    const NEW = { group_id: 'group-new', name: 'New team', parent_group_id: null }

    runtime.applyGroups([KMRT, OTHER, NEW], { devicesUnread: true })
    runtime.toggleDraftGroup(NEW.group_id)

    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toMatch(/roster is incomplete/iu)
    expect(latest().rosterComplete).toBe(false)
  })

  it('records a group skipped while no list could be read as unavailable, not as gone from the server [DON-402]', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-solo-1' }])
    const { runtime } = await idleRuntime([KMRT, OTHER], store)
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.toggleDraftDevice('solo-1')
    const snapshot = runtime.takeDraftSnapshot()

    runtime.clearCatalogue()
    await runtime.selectInitialParticipants('mission-1', 'Coordinator', snapshot)

    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      groups: [],
      devices: [{ traccar_device_id: 'solo-1' }],
      skipped_groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', reason: 'group_list_unavailable' }],
    }))
  })

  it('keeps the after-Start notice and says so when its acknowledgement cannot be saved [DON-402]', async () => {
    const store = {
      ...createStore(),
      readStartEnrolmentGap: vi.fn().mockResolvedValue({
        selection_event_id: 'event-1',
        skipped_groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', reason: 'not_on_tracking_server' }],
        enrolled_count: 0,
      }),
      acknowledgeStartEnrolmentGap: vi.fn().mockRejectedValue(new Error('disk busy')),
    }
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    await runtime.refreshMission('mission-1')
    expect(latest().enrolmentNotice).toContain("The mission started with nobody added: 'KMRT'")

    await runtime.dismissEnrolmentNotice()

    expect(store.acknowledgeStartEnrolmentGap).toHaveBeenCalledWith({
      mission_id: 'mission-1', selection_event_id: 'event-1', acknowledged_by: 'Mission coordinator',
    })
    expect(latest().enrolmentNotice).toContain("'KMRT'")
    expect(latest().error).toContain('could not be marked as seen, so it stays')
  })

  it('refuses group ticks until the device list was read no earlier than the group list that listed them [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    const NEW = { group_id: 'group-new', name: 'New team', parent_group_id: null }
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:10:00.000Z', { complete: true, readStartedAt: 100 })
    runtime.applyGroups([KMRT, OTHER, NEW], { readStartedAt: 200 })
    runtime.toggleDraftGroup(NEW.group_id)

    const waiting = runtime.checkDraftStartable(runtime.takeDraftSnapshot())
    expect(waiting).toBe('The device list is older than the group list, so ticked groups cannot be added until a newer device list is read. Individual devices remain available.')
    expect(latest().rosterError).toBe(waiting)

    // A stale device answer that arrives late does not make it startable.
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:11:00.000Z', { complete: true, readStartedAt: 150 })
    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toBe(waiting)

    // The same read, or a newer one, does.
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id), device('new-1', NEW.group_id)], '2026-10-01T11:12:00.000Z', { complete: true, readStartedAt: 200 })
    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toBeNull()
  })

  it('refreshes the device list for the Start step while a finished mission is open, without touching its membership [DON-402]', async () => {
    const store = createStore()
    const NEW = { group_id: 'group-new', name: 'New team', parent_group_id: null }
    const catalogue = {
      groups: [KMRT, OTHER, NEW],
      devices: [device('kmrt-1', KMRT.group_id), device('new-1', NEW.group_id)],
      rosterComplete: true,
      readStartedAt: 500,
    }
    const source = async () => catalogue
    const states: ParticipantRuntimeState[] = []
    const runtime = await startParticipantRuntime({
      participantStore: store,
      applyRuntime: (state) => states.push(state),
      readCatalogueSource: () => source,
    })
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:00:00.000Z', { complete: true, readStartedAt: 100 })
    await runtime.refreshMission('finished-mission')

    await runtime.refreshCatalogue({ startStep: true })

    expect(states.at(-1)!.availableDevices.map((radio) => radio.device_id)).toEqual(['kmrt-1', 'new-1'])
    runtime.toggleDraftGroup(NEW.group_id)
    expect(runtime.checkDraftStartable(runtime.takeDraftSnapshot())).toBeNull()
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
  })

  it('skips a ticked group with no known radios at enrolment and says so, rather than adding an empty group [DON-402]', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-solo-1' }])
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    runtime.toggleDraftGroup(OTHER.group_id)
    runtime.toggleDraftDevice('solo-1')

    await runtime.selectInitialParticipants('mission-1', 'Coordinator', runtime.takeDraftSnapshot())

    expect(store.selectMissionParticipants).toHaveBeenCalledWith(expect.objectContaining({
      groups: [],
      devices: [{ traccar_device_id: 'solo-1' }],
      skipped_groups: [{ traccar_group_id: OTHER.group_id, name: 'Other team', reason: 'no_members_known' }],
    }))
    expect(latest().enrolmentNotice).toContain("'Other team' was not added: it had no radios in the device list SAR Tracker last read")
  })

  it('does not bring the notice back when a refresh that began before Got it finishes after it [DON-402]', async () => {
    const pendingRead = createDeferredGap()
    const gap = {
      selection_event_id: 'event-1',
      skipped_groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', reason: 'not_on_tracking_server' as const }],
      enrolled_count: 0,
    }
    const store = {
      ...createStore(),
      readStartEnrolmentGap: vi.fn().mockResolvedValueOnce(gap).mockImplementationOnce(() => pendingRead.promise),
      acknowledgeStartEnrolmentGap: vi.fn().mockResolvedValue(undefined),
    }
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    await runtime.refreshMission('mission-1')
    expect(latest().enrolmentNotice).not.toBeNull()

    const refreshing = runtime.refreshMission('mission-1')
    await runtime.dismissEnrolmentNotice()
    pendingRead.resolve(gap)
    await refreshing

    expect(latest().enrolmentNotice).toBeNull()
  })

  it('clears the earlier failure message when a retried acknowledgement succeeds [DON-402]', async () => {
    const store = {
      ...createStore(),
      readStartEnrolmentGap: vi.fn().mockResolvedValue({
        selection_event_id: 'event-1',
        skipped_groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', reason: 'not_on_tracking_server' }],
        enrolled_count: 0,
      }),
      acknowledgeStartEnrolmentGap: vi.fn().mockRejectedValueOnce(new Error('disk busy')).mockResolvedValue(undefined),
    }
    const { runtime, latest } = await idleRuntime([KMRT, OTHER], store)
    await runtime.refreshMission('mission-1')
    await runtime.dismissEnrolmentNotice()
    expect(latest().error).toContain('could not be marked as seen')

    await runtime.dismissEnrolmentNotice()
    expect(latest().error).toBeNull()
    expect(latest().enrolmentNotice).toBeNull()
  })

  it('never ticks or labels the default for a token login, and says to tick the group at Start [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])

    runtime.setDefaultGroup(KMRT.group_id, 'KMRT', { tokenLogin: true })
    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupId).toBeNull()
    expect(latest().defaultGroupMissingMessage)
      .toBe("The team default group only applies to username logins. With a token login, tick your team's group here at Start.")

    runtime.setDefaultGroup(null, null, { tokenLogin: true })
    expect(latest().defaultGroupMissingMessage).toContain('only applies to username logins')
  })

  it('ticks a returning default again when an unchanged roster from the same read arrives, as before the age check [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    const radios = [device('kmrt-1', KMRT.group_id), device('solo-1', null)]
    await runtime.applyRoster(radios, '2026-10-01T11:20:00.000Z', { complete: true, readStartedAt: 100 })
    runtime.applyGroups([OTHER], { readStartedAt: 100 })
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().defaultGroupMissing).toBe(true)

    runtime.applyGroups([KMRT, OTHER], { readStartedAt: 200 })
    await runtime.applyRoster(radios, '2026-10-01T11:21:00.000Z', { complete: true, readStartedAt: 200 })

    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
  })

  it('never says the selection was changed when only a refresh hid a returning default [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    const radios = [device('kmrt-1', KMRT.group_id), device('solo-1', null)]
    await runtime.applyRoster(radios, '2026-10-01T11:30:00.000Z', { complete: true, readStartedAt: 100 })
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    runtime.applyGroups([OTHER], { readStartedAt: 100 })
    expect(latest().defaultGroupMissing).toBe(true)
    runtime.applyGroups([KMRT, OTHER], { readStartedAt: 100 })
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])

    // Groups refreshed ahead of the devices: the default is not offered, but nobody edited.
    runtime.applyGroups([KMRT, OTHER], { readStartedAt: 300 })

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissingMessage ?? '').not.toContain('who is taking part was changed')
  })

  it('says nothing about unticking on disconnect when the default was never showing [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime([OTHER])
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().draftGroupIds).toEqual([])

    runtime.clearCatalogue()

    expect(latest().defaultGroupMissingMessage ?? '').not.toContain('was unticked')
    expect(latest().draftNotice ?? '').not.toContain('KMRT')
  })
})

/** A deferred Start-gap read. */
function createDeferredGap() {
  let resolve!: (value: unknown) => void
  const promise = new Promise((next) => { resolve = next })
  return { promise, resolve }
}
