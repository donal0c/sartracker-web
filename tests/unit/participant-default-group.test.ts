import { describe, expect, it, vi } from 'vitest'

import { catalogueOptionsForMissionPhase, startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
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
    const { runtime, latest } = await idleRuntime([KMRT, OTHER])
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])

    runtime.applyGroups([OTHER])

    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissing).toBe(true)
    expect(latest().defaultGroupMissingMessage)
      .toContain("Your team's default group 'KMRT' (set in Settings) isn't on the tracking server any more, so nothing was pre-ticked.")

    runtime.toggleDraftDevice('kmrt-1')
    expect(latest().draftDeviceIds).toEqual(['kmrt-1'])
    expect(startCheck(latest)).toBeNull()
    expect(runtime.takeDraftSnapshot()).toMatchObject({ groupIds: [], deviceIds: ['kmrt-1'] })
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
    expect(startCheck(latest)).toBeNull()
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
    expect(latest().draftDeviceIds).toEqual([])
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

    expect(startCheck(latest)).toMatch(/roster is incomplete/iu)
    expect(latest().rosterComplete).toBe(false)
  })

  it('refuses group ticks until the device list was read no earlier than the group list that listed them [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    const NEW = { group_id: 'group-new', name: 'New team', parent_group_id: null }
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:10:00.000Z', { complete: true, readStartedAt: 100 })
    runtime.applyGroups([KMRT, OTHER, NEW], { readStartedAt: 200 })
    runtime.toggleDraftGroup(NEW.group_id)

    const waiting = startCheck(latest)
    expect(waiting).toBe('The device list is older than the group list, so ticked groups cannot be added until a newer device list is read. Individual devices remain available.')
    expect(latest().rosterError).toBe(waiting)

    // A stale device answer that arrives late does not make it startable.
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id)], '2026-10-01T11:11:00.000Z', { complete: true, readStartedAt: 150 })
    expect(startCheck(latest)).toBe(waiting)

    // The same read, or a newer one, does.
    await runtime.applyRoster([device('kmrt-1', KMRT.group_id), device('new-1', NEW.group_id)], '2026-10-01T11:12:00.000Z', { complete: true, readStartedAt: 200 })
    expect(startCheck(latest)).toBeNull()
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
    expect(startCheck(() => states.at(-1)!)).toBeNull()
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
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

  it('keeps the genuine disconnect notice through a second clear in the same outage, and explains on reconnect [DON-402]', async () => {
    const { runtime, latest } = await idleRuntime()
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])

    runtime.clearCatalogue()
    runtime.clearCatalogue()
    expect(latest().defaultGroupMissingMessage).toContain("'KMRT' was unticked because the tracking server can't be reached")

    runtime.toggleDraftDevice('solo-1')
    runtime.applyGroups([KMRT, OTHER])
    expect(latest().draftGroupIds).toEqual([])
    expect(latest().defaultGroupMissingMessage).toContain('is back on the tracking server but is not ticked')
  })

  it('enrols the ticked groups\' radios after the mission is created, the team default included, as on master [DON-402]', async () => {
    const store = createStore()
    store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-kmrt' }, { id: 'participant-solo' }])
    const { runtime } = await idleRuntime([KMRT, OTHER], store)
    runtime.setDefaultGroup(KMRT.group_id, 'KMRT')
    runtime.toggleDraftDevice('solo-1')

    // The Start handler takes the ticks at the click, creates the mission, then enrols.
    const draft = runtime.takeDraftSnapshot()
    expect(draft).toMatchObject({ groupIds: [KMRT.group_id], deviceIds: ['solo-1'] })
    await runtime.selectInitialParticipants('mission-1', 'Mission coordinator', draft)

    expect(store.selectMissionParticipants).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      groups: [{ traccar_group_id: KMRT.group_id, name: 'KMRT', member_device_ids: ['kmrt-1'] }],
      devices: [{ traccar_device_id: 'solo-1' }],
      selected_by: 'Mission coordinator',
    })
  })

  describe('a catalogue refresh is accepted whole or not at all [DON-402]', () => {
    const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
    const VALLEY = { group_id: '102', name: 'Valley Team', parent_group_id: null }
    const radios = [device('hill-1', HILL.group_id), device('valley-1', VALLEY.group_id)]

    /** A runtime whose catalogue source answers with whatever `next` holds. */
    async function refreshableRuntime() {
      const store = createStore()
      store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-hill' }])
      let next: unknown = null
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      next = { groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 100 }
      await runtime.refreshCatalogue({ startStep: true })
      return { runtime, store, latest: () => states.at(-1)!, answer: (catalogue: unknown) => { next = catalogue } }
    }

    /** Starts with the current ticks, as the Start handler does, and returns the radios enrolled. */
    async function startAndEnrolled(runtime: Awaited<ReturnType<typeof refreshableRuntime>>['runtime'], store: ReturnType<typeof createStore>) {
      await runtime.selectInitialParticipants('mission-next', 'Mission coordinator', runtime.takeDraftSnapshot())
      const input = store.selectMissionParticipants.mock.calls.at(-1)?.[0] as { groups: { member_device_ids: string[] }[] }
      return input.groups.flatMap((group) => group.member_device_ids)
    }

    it('keeps the default ticked through a Settings refresh with a finished mission open, and Start enrols its radio', async () => {
      const { runtime, store, latest, answer } = await refreshableRuntime()
      runtime.setDefaultGroup(HILL.group_id, 'Hill Team')
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      await runtime.refreshMission('finished-mission')

      answer({ groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 300 })
      await runtime.refreshCatalogue()

      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(await startAndEnrolled(runtime, store)).toEqual(['hill-1'])
    })

    it('keeps a manual tick through a reply with a malformed group row, and after recovery Start enrols it', async () => {
      const { runtime, store, latest, answer } = await refreshableRuntime()
      runtime.toggleDraftGroup(HILL.group_id)

      answer({ groups: [VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().availableGroups).toEqual([HILL, VALLEY])
      expect(latest().draftNotice ?? '').not.toContain('Hill Team')
      expect(latest().catalogueError).toContain('could not be read completely')

      answer({ groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 300 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().catalogueError).toBeNull()
      expect(await startAndEnrolled(runtime, store)).toEqual(['hill-1'])
    })

    it('keeps the previous catalogue when the group read succeeds and the device read fails, and Start enrols the radio as master does', async () => {
      const { runtime, store, latest, answer } = await refreshableRuntime()
      runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

      answer({ groups: [HILL, VALLEY], devices: null, rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 400, deviceReadError: 'HTTP 500 from /api/devices' })
      await runtime.refreshCatalogue({ startStep: true })

      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().catalogueError).toContain('HTTP 500 from /api/devices')
      expect(await startAndEnrolled(runtime, store)).toEqual(['hill-1'])
    })

    it('keeps the previous catalogue when the device list comes back partial', async () => {
      const { runtime, latest, answer } = await refreshableRuntime()
      runtime.toggleDraftGroup(HILL.group_id)

      answer({ groups: [HILL, VALLEY], devices: [device('valley-1', VALLEY.group_id)], rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 500 })
      await runtime.refreshCatalogue({ startStep: true })

      expect(latest().availableDevices.map((radio) => radio.device_id)).toEqual(['hill-1', 'valley-1'])
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().catalogueError).toContain('could not be read completely')
    })

    it('keeps the startup device list with a finished mission open when the Start screen device read fails, and Start enrols the radio', async () => {
      const store = createStore()
      store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-hill' }])
      let next: unknown = null
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      const latest = () => states.at(-1)!
      runtime.setDefaultGroup(HILL.group_id, 'Hill Team')
      await runtime.refreshMission('finished-mission')

      // The startup read, with the finished mission open and nothing running.
      await runtime.applyCatalogue(
        { groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 100 } as never,
        { startStep: true },
      )
      next = { groups: [HILL, VALLEY], devices: null, rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 200, deviceReadError: 'HTTP 500 from /api/devices' }
      await runtime.refreshCatalogue({ startStep: true })

      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(startCheck(latest)).toBeNull()
      expect(await startAndEnrolled(runtime, store)).toEqual(['hill-1'])
    })

    it('never unticks or calls a group gone on partial replies before any complete reply, and Start enrols it after recovery', async () => {
      const store = createStore()
      store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-hill' }])
      let next: unknown = { groups: [HILL], devices: radios, rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 100 }
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      const latest = () => states.at(-1)!
      await runtime.refreshCatalogue({ startStep: true })
      runtime.toggleDraftGroup(HILL.group_id)
      expect(latest().draftGroupIds).toEqual([HILL.group_id])

      next = { groups: [VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 200 }
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().draftNotice ?? '').not.toContain('Hill Team')
      expect(latest().catalogueError).toContain('could not be read completely')

      next = { groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 300 }
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().catalogueError).toBeNull()
      expect(await startAndEnrolled(runtime, store)).toEqual(['hill-1'])
    })

    it('treats the first partial reply after a reconnect as a first reply: the old radios never fill the new groups, and the error shows', async () => {
      const store = createStore()
      store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-hill' }])
      const next: unknown = { groups: [HILL, VALLEY], devices: [device('radio-10', HILL.group_id)], rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 100 }
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      const latest = () => states.at(-1)!
      runtime.setDefaultGroup(HILL.group_id, 'Hill Team')
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])

      runtime.clearCatalogue()
      // Reconnect: Radio 10 moved to Valley Team, Radio 11 joined Hill Team,
      // and one device row could not be read.
      await runtime.applyCatalogue(
        { groups: [HILL, VALLEY], devices: [device('radio-10', VALLEY.group_id), device('radio-11', HILL.group_id)], rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 200 } as never,
        { startStep: true },
      )

      expect(startCheck(latest)).not.toBeNull()
      let enrolled: string[] = []
      try {
        enrolled = await startAndEnrolled(runtime, store)
      } catch {
        enrolled = []
      }
      expect(enrolled).not.toContain('radio-10')
      expect(startCheck(latest)).not.toBeNull()
    })

    /** A runtime with Hill Team ticked by hand over Radio 10, as before a token change. */
    async function tickedBeforeTokenChange() {
      const store = createStore()
      store.selectMissionParticipants.mockResolvedValue([{ id: 'participant-hill' }])
      let next: unknown = { groups: [HILL, VALLEY], devices: [device('radio-10', HILL.group_id)], rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 100 }
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      const latest = () => states.at(-1)!
      await runtime.refreshCatalogue({ startStep: true })
      runtime.toggleDraftGroup(HILL.group_id)
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      return { runtime, store, latest, answer: (catalogue: unknown) => { next = catalogue } }
    }

    /** Start as the handler does; the radios enrolled, or none when group enrolment is refused. */
    async function enrolledOrRefused(runtime: Awaited<ReturnType<typeof tickedBeforeTokenChange>>['runtime'], store: ReturnType<typeof createStore>): Promise<string[]> {
      try {
        return await startAndEnrolled(runtime, store)
      } catch {
        return []
      }
    }

    it('after a token change, a partial reply never pairs the old radios with the groups, and Start enrols no moved radio', async () => {
      const { runtime, store, latest, answer } = await tickedBeforeTokenChange()

      runtime.supersedeCatalogue()
      answer({ groups: [HILL, VALLEY], devices: [device('radio-10', VALLEY.group_id), device('radio-11', HILL.group_id)], rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })

      expect(startCheck(latest)).not.toBeNull()
      expect(await enrolledOrRefused(runtime, store)).not.toContain('radio-10')
      expect(startCheck(latest)).not.toBeNull()
    })

    it('after a token change, a failed device read leaves the old list unconfirmed, and Start refuses its group radios', async () => {
      const { runtime, store, latest, answer } = await tickedBeforeTokenChange()

      runtime.supersedeCatalogue()
      answer({ groups: [HILL, VALLEY], devices: null, rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 200, deviceReadError: 'HTTP 500 from /api/devices' })
      await runtime.refreshCatalogue({ startStep: true })

      expect(latest().catalogueError).toContain('may be out of date')
      expect(startCheck(latest)).not.toBeNull()
      expect(await enrolledOrRefused(runtime, store)).toEqual([])
    })

    it('after a password change, a malformed row for a ticked group never unticks it, and Start enrols its radio after recovery', async () => {
      const { runtime, store, latest, answer } = await tickedBeforeTokenChange()

      runtime.supersedeCatalogue()
      answer({ groups: [VALLEY], devices: [device('radio-10', VALLEY.group_id), device('radio-11', HILL.group_id)], rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().draftNotice ?? '').not.toContain('any more')
      expect(latest().draftNotice).toContain("'Hill Team' is still ticked but could not be read")

      answer({ groups: [HILL, VALLEY], devices: [device('radio-10', VALLEY.group_id), device('radio-11', HILL.group_id)], rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 300 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().draftNotice).toBeNull()
      expect(await startAndEnrolled(runtime, store)).toEqual(['radio-11'])
    })

    it('a complete, well-formed group list that no longer lists a ticked group unticks it', async () => {
      const { runtime, latest, answer } = await tickedBeforeTokenChange()

      answer({ groups: [VALLEY], devices: [device('radio-10', VALLEY.group_id)], rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([])
      expect(latest().draftNotice).toContain("'Hill Team' isn't on the tracking server any more")
    })

    it('after a token change, a complete reply confirms the list, keeps the tick and Start enrols the new member', async () => {
      const { runtime, store, latest, answer } = await tickedBeforeTokenChange()

      runtime.supersedeCatalogue()
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      answer({ groups: [HILL, VALLEY], devices: [device('radio-10', VALLEY.group_id), device('radio-11', HILL.group_id)], rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })

      expect(startCheck(latest)).toBeNull()
      expect(await startAndEnrolled(runtime, store)).toEqual(['radio-11'])
    })

    it('says a kept list may be out of date whenever a refresh is partial or fails', async () => {
      const { runtime, latest, answer } = await refreshableRuntime()
      answer({ groups: [HILL], devices: radios, rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 200 })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().catalogueError).toContain('may be out of date')

      answer({ groups: [HILL, VALLEY], devices: null, rosterComplete: false, groupsRejectedCount: 0, readStartedAt: 300, deviceReadError: 'HTTP 500 from /api/devices' })
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().catalogueError).toContain('may be out of date')
    })

    it('says nothing about the default being gone when a first, partial reply does not list it', async () => {
      const store = createStore()
      let next: unknown = { groups: [VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 1, readStartedAt: 100 }
      const source = async () => next
      const states: ParticipantRuntimeState[] = []
      const runtime = await startParticipantRuntime({
        participantStore: store,
        applyRuntime: (state) => states.push(state),
        readCatalogueSource: () => source as never,
      })
      const latest = () => states.at(-1)!
      runtime.setDefaultGroup(HILL.group_id, 'Hill Team')
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().defaultGroupMissingMessage ?? '').not.toContain('any more')

      next = { groups: [HILL, VALLEY], devices: radios, rosterComplete: true, groupsRejectedCount: 0, readStartedAt: 200 }
      await runtime.refreshCatalogue({ startStep: true })
      expect(latest().draftGroupIds).toEqual([HILL.group_id])
      expect(latest().defaultGroupMissingMessage).toBeNull()
    })
  })
})

describe('catalogue reads keep their devices whenever no mission is running [DON-402]', () => {
  it('treats only the idle phase (a finished mission may be open) as the next Start', () => {
    expect(catalogueOptionsForMissionPhase('idle')).toEqual({ startStep: true })
    expect(catalogueOptionsForMissionPhase('active')).toEqual({ startStep: false })
    expect(catalogueOptionsForMissionPhase('paused')).toEqual({ startStep: false })
    expect(catalogueOptionsForMissionPhase('recovery')).toEqual({ startStep: false })
  })
})

/** Why ticked groups cannot be started now, as the Start step shows it, or null. */
function startCheck(latest: () => ParticipantRuntimeState): string | null {
  return latest().rosterError
}
