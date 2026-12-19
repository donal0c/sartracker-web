import { describe, expect, it, vi } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import type { ParticipantRuntimeState } from '../../src/features/participants/participant-store'
import type {
  ParticipantCatalogue,
  ParticipantCatalogueSource,
} from '../../src/features/participants/participant-catalogue'
import { createParticipantSelectionViewModel } from '../../src/features/participants/use-participant-selection-view-model'

const KMRT = { group_id: 'group-kmrt', name: 'KMRT', parent_group_id: null }
const MISC = { group_id: 'group-misc', name: 'Miscellaneous', parent_group_id: null }

function device(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: `Device ${deviceId}`, status: 'online' as const,
    last_seen: '2026-10-01T11:00:00.000Z', unique_id: `unique-${deviceId}`, category: null, group_id: groupId,
  }
}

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

const KMRT_ONLY: ParticipantCatalogue = {
  groups: [KMRT], devices: [device('k1', KMRT.group_id)], rosterComplete: true,
}
const WITH_MISC: ParticipantCatalogue = {
  groups: [KMRT, MISC], devices: [device('k1', KMRT.group_id), device('m1', MISC.group_id)], rosterComplete: true,
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

async function setup(initialSource: ParticipantCatalogueSource | null, isIdle?: () => boolean) {
  const states: ParticipantRuntimeState[] = []
  const store = createStore()
  let source = initialSource
  const runtime = await startParticipantRuntime({
    participantStore: store,
    ...(isIdle ? { isIdle } : {}),
    applyRuntime: (state) => states.push(state),
    readCatalogueSource: () => source,
  })
  await runtime.applyRoster(KMRT_ONLY.devices, '2026-10-01T11:00:00.000Z')
  runtime.applyGroups(KMRT_ONLY.groups)
  return {
    runtime, store, latest: () => states.at(-1)!,
    setSource: (next: ParticipantCatalogueSource | null) => { source = next },
  }
}

describe('Traccar catalogue refresh [DON-330]', () => {
  it('keeps the live reconnect failure in People and clears it on a successful preload [DON-412]', async () => {
    const { runtime, latest } = await setup(async () => WITH_MISC, () => false)
    await runtime.refreshMission('active')
    runtime.supersedeCatalogue()
    runtime.reportRosterError('Traccar groups could not be read. HTTP 503.')
    expect(latest().rosterError).toContain('HTTP 503')
    await runtime.applyRoster(WITH_MISC.devices!)
    expect(latest().rosterError).toContain('HTTP 503')
    expect(latest().catalogueError).toBeNull()
    runtime.reportRosterError(await runtime.applyCatalogue(WITH_MISC))
    expect(latest().rosterError).toBeNull()
    expect(latest().catalogueError).toBeNull()
  })

  it.each([false, true])('a successful reconnect withdraws Retry after manual retry=%s [DON-412]', async (retry) => {
    const { runtime, latest } = await setup(async () => { throw new Error('HTTP 503') })
    runtime.supersedeCatalogue()
    runtime.reportRosterError('Traccar groups could not be read. HTTP 503.')
    expect(latest().catalogueError).toContain('Retry')
    if (retry) await runtime.refreshCatalogue()
    runtime.supersedeCatalogue()
    runtime.reportRosterError(await runtime.applyCatalogue(WITH_MISC))
    expect(latest().rosterError).toBeNull()
    expect(latest().catalogueError).toBeNull()
  })

  it('offers Retry on reconnect while old devices cannot be selected [DON-412]', async () => {
    const { runtime, latest } = await setup(async () => WITH_MISC)
    runtime.supersedeCatalogue()
    runtime.reportRosterError('Group read failed with HTTP 503. Individual devices remain available.')
    expect(latest().catalogueError).toMatch(/tracking.*refresh/iu)
    expect(latest().rosterError).not.toContain('remain available')
    await runtime.refreshCatalogue()
    expect(latest().catalogueError).toBeNull()
    expect(latest().rosterError).toBeNull()
  })

  it('gives active group recovery advice after starting with a fresh individual on reconnect [DON-412]', async () => {
    let idle = true
    const { runtime, latest, store } = await setup(async () => ({
      groups: [], groupReadError: '503', devices: [device('fresh', null)], rosterComplete: true,
    }), () => idle)
    runtime.supersedeCatalogue()
    await runtime.refreshCatalogue()
    runtime.toggleDraftDevice('fresh')
    const draft = runtime.takeDraftSnapshot()
    idle = false
    store.selectMissionParticipants.mockResolvedValue([{ id: 'fresh' }])
    await runtime.selectInitialParticipants('active', 'Coordinator', draft)
    expect(latest().rosterError).toContain('before adding a group')
  })

  it('uses the live mission phase for review refresh, active outage and recovery [DON-412]', async () => {
    let idle = true
    const { runtime, latest, setSource, store } = await setup(async () => WITH_MISC, () => idle)
    await runtime.refreshMission('finished')
    await runtime.refreshCatalogue()
    expect(latest().availableDevices.map((row) => row.device_id)).toEqual(['k1', 'm1'])
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
    setSource(async () => ({ groups: [], groupReadError: '503', devices: [device('fresh', null)], rosterComplete: true }))
    await runtime.refreshCatalogue()
    runtime.toggleDraftDevice('fresh')
    const draft = runtime.takeDraftSnapshot()
    idle = false
    store.selectMissionParticipants.mockResolvedValue([{ id: 'fresh' }])
    await runtime.selectInitialParticipants('active', 'Coordinator', draft)
    expect(latest().rosterError).toBeNull()
    const input = { kind: 'group' as const, ref: { traccar_group_id: KMRT.group_id, name: KMRT.name }, confirmed_by: 'Coordinator' }
    await runtime.addParticipant(input)
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    setSource(async () => WITH_MISC)
    await runtime.refreshCatalogue({ startStep: true })
    expect(latest().availableDevices.map((row) => row.device_id)).toEqual(['fresh'])
    expect(latest().rosterError).toBeNull()
    await runtime.addParticipant(input)
    expect(store.addMissionParticipant).toHaveBeenCalledOnce()
  })

  it('keeps an empty Start from interrupting a pending settings change [DON-412]', async () => {
    const { runtime } = await setup(null)
    const end = runtime.beginTrackingChange()
    expect(() => runtime.beginStart(runtime.takeDraftSnapshot())).toThrow(/tracking settings/iu)
    end()
    runtime.beginStart(runtime.takeDraftSnapshot())()
  })

  it('keeps listed groups but uses the fresh complete device list after a group outage [DON-412]', async () => {
    const { runtime, latest } = await setup(async () => ({
      groups: [], groupReadError: '503', devices: [device('fresh', KMRT.group_id)], rosterComplete: true,
    }))
    await runtime.refreshCatalogue({ startStep: true })
    expect(latest().availableGroups).toEqual([KMRT])
    expect(latest().availableDevices.map((row) => row.device_id)).toEqual(['fresh'])
    expect(latest().catalogueError).toMatch(/groups.*503/iu)
    runtime.toggleDraftGroup(KMRT.group_id)
    expect(() => runtime.beginStart(runtime.takeDraftSnapshot())).toThrow(/groups.*KMRT/iu)
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.toggleDraftDevice('fresh')
    runtime.beginStart(runtime.takeDraftSnapshot())()
    await runtime.applyCatalogue(WITH_MISC)
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.beginStart(runtime.takeDraftSnapshot())()
  })

  it('does not silently drop a default during a group outage and allows fresh devices after reconnect [DON-412]', async () => {
    const { runtime, latest } = await setup(async () => ({
      groups: [], groupReadError: '503', devices: [device('fresh', KMRT.group_id)], rosterComplete: true,
    }))
    runtime.setDefaultGroup(KMRT.group_id)
    await runtime.refreshCatalogue()
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
    expect(() => runtime.beginStart(runtime.takeDraftSnapshot())).toThrow(/groups.*KMRT/iu)
    runtime.toggleDraftGroup(KMRT.group_id)
    runtime.supersedeCatalogue()
    await runtime.refreshCatalogue()
    runtime.toggleDraftDevice('fresh')
    runtime.beginStart(runtime.takeDraftSnapshot())()
  })

  it('prevents a tracking change and Start from interleaving in either order [DON-412]', async () => {
    const { runtime } = await setup(null)
    runtime.toggleDraftGroup(KMRT.group_id)
    const draft = runtime.takeDraftSnapshot()
    const release = runtime.beginStart(draft)
    expect(() => runtime.beginTrackingChange()).toThrow(/mission is starting/iu)
    release()
    const end = runtime.beginTrackingChange()
    expect(() => runtime.beginStart(draft)).toThrow(/tracking.*KMRT/iu)
    end()
    runtime.beginStart(draft)()
  })

  it('exposes a group added on the server after startup, without selecting or enrolling anything', async () => {
    const { runtime, store, latest } = await setup(async () => WITH_MISC)
    runtime.toggleDraftGroup(KMRT.group_id)

    await runtime.refreshCatalogue()

    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT', 'Miscellaneous'])
    expect(latest().draftGroupIds).toEqual([KMRT.group_id])
    expect(latest().draftDeviceIds).toEqual([])
    expect(latest().catalogueRefreshing).toBe(false)
    expect(latest().catalogueError).toBeNull()
    expect(store.selectMissionParticipants).not.toHaveBeenCalled()
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
  })

  it('selecting the new group explicitly adds only its own members', async () => {
    const { runtime, latest } = await setup(async () => WITH_MISC)
    await runtime.refreshCatalogue()

    runtime.toggleDraftGroup(MISC.group_id)

    const view = createParticipantSelectionViewModel({ ...latest(), controller: runtime })
    expect(view.selectedDeviceCount).toBe(1)
    expect(view.availableDevices.filter((entry) => entry.selected).map((entry) => entry.deviceId)).toEqual(['m1'])
  })

  it('shows a loading state while the refresh is in flight', async () => {
    const pending = deferred<ParticipantCatalogue | null>()
    const { runtime, latest } = await setup(() => pending.promise)

    const refresh = runtime.refreshCatalogue()
    expect(latest().catalogueRefreshing).toBe(true)
    pending.resolve(WITH_MISC)
    await refresh

    expect(latest().catalogueRefreshing).toBe(false)
  })

  it('reports a failed refresh as an error, keeps the existing choices and recovers on retry', async () => {
    const { runtime, latest, setSource } = await setup(async () => { throw new Error('connection refused') })

    await runtime.refreshCatalogue()

    expect(latest().catalogueError).toContain('connection refused')
    expect(latest().catalogueRefreshing).toBe(false)
    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT'])

    setSource(async () => WITH_MISC)
    await runtime.refreshCatalogue()
    expect(latest().catalogueError).toBeNull()
    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT', 'Miscellaneous'])
  })

  it('fails visibly when no tracking connection can supply the catalogue', async () => {
    const { runtime, latest } = await setup(null)

    await runtime.refreshCatalogue()

    expect(latest().catalogueError).toMatch(/tracking/iu)
    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT'])
  })

  it('treats a superseded source answer as a visible error rather than an empty list', async () => {
    const { runtime, latest } = await setup(async () => null)

    await runtime.refreshCatalogue()

    expect(latest().catalogueError).toMatch(/changed/iu)
    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT'])
  })

  it('discards an older response that arrives after a newer refresh', async () => {
    const older = deferred<ParticipantCatalogue | null>()
    const newer = deferred<ParticipantCatalogue | null>()
    const answers = [older, newer]
    const { runtime, latest } = await setup(() => answers.shift()!.promise)

    const first = runtime.refreshCatalogue()
    const second = runtime.refreshCatalogue()
    newer.resolve(WITH_MISC)
    await second
    older.resolve({ groups: [], devices: [], rosterComplete: true })
    await first

    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT', 'Miscellaneous'])
    expect(latest().catalogueRefreshing).toBe(false)
    expect(latest().catalogueError).toBeNull()
  })

  it('discards a response that lands after the mission changed', async () => {
    const pending = deferred<ParticipantCatalogue | null>()
    const { runtime, latest } = await setup(() => pending.promise)

    const refresh = runtime.refreshCatalogue()
    await runtime.refreshMission('mission-2')
    pending.resolve(WITH_MISC)
    await refresh

    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT'])
    expect(latest().catalogueRefreshing).toBe(false)
  })

  it('discards a response from a connection that was replaced during the refresh', async () => {
    const pending = deferred<ParticipantCatalogue | null>()
    const { runtime, latest, setSource } = await setup(() => pending.promise)

    const refresh = runtime.refreshCatalogue()
    setSource(async () => KMRT_ONLY)
    pending.resolve(WITH_MISC)
    await refresh

    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT'])
  })

  it('in a running mission updates group choices only and leaves the roster, participants and draft alone', async () => {
    const { runtime, store, latest } = await setup(async () => WITH_MISC)
    await runtime.refreshMission('mission-1')
    const participantsBefore = latest().participants

    await runtime.refreshCatalogue()

    expect(latest().availableGroups.map((group) => group.name)).toEqual(['KMRT', 'Miscellaneous'])
    expect(latest().availableDevices.map((entry) => entry.device_id)).toEqual(['k1'])
    expect(latest().participants).toBe(participantsBefore)
    expect(store.addMissionParticipant).not.toHaveBeenCalled()
    expect(store.recordGroupMembershipEvents).not.toHaveBeenCalled()
  })
})
