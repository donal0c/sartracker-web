import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import positionsFixture from '../fixtures/traccar-positions.json'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { applyAppRuntimeController, clearAppRuntimeControllerForTest } from '../../src/features/runtime/app-runtime-controller'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
import type { TrackingPollerClient } from '../../src/features/tracking/polling-manager'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import { assessMissionClock, useMissionClockProblem } from '../../src/features/workspace/mission-clock-problem'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B4a through the production wiring: real app, participant, tracking and
// polling runtimes over the real SQLite store. Only Traccar, its cache and the
// saved settings are stand-ins.

const traccar = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('../../src/infrastructure/traccar-http/electron-traccar-fetch', () => ({
  createElectronTraccarClient: () => traccar.client,
}))
vi.mock('../../src/infrastructure/tracking-cache/electron-tracking-cache', () => ({
  createElectronTrackingCache: () => ({ read: async () => null, write: async () => undefined }),
}))

type RealStore = Required<MissionStore> & { readonly close: () => void; readonly prepareClose: () => Promise<void> }
const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

const TEMPLATE = normalizeTraccarPosition(positionsFixture[0]!, 'live')
const day = (time: string) => `2026-08-20T${time}.000Z`
/** One fix every ten minutes of real time from 10:00:01, for each radio. */
const fixesFor = (deviceId: string) => Array.from({ length: 9 }, (_, index) => ({
  ...TEMPLATE, id: `fix-${deviceId}-${index}`, device_id: deviceId, lat: 52 + index / 1_000, lon: -9.7,
  timestamp: new Date(Date.parse(day('10:00:01')) + index * 600_000).toISOString(), timestamp_source: 'fix' as const,
}))
const wait = { timeout: 8_000 }

let directory: string
let store: RealStore
/** Devices the server lists in the group at this moment. */
let members: readonly string[]
/** Devices still reporting to the server, but outside the group. */
let outside: readonly string[]
/** Devices the server lists in a second group. */
let secondTeam: readonly string[]
/** Whether the app's reads of the participant list, or its saves of group changes, fail at this moment. */
let failing: { read: boolean; save: boolean }
/** How far the laptop clock is ahead of the server and radios. */
let laptopFastMs: number
const realNow = () => new Date(Date.now() - laptopFastMs).toISOString()

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day('11:00:00'))
  members = ['12', '20']
  outside = []
  secondTeam = []
  failing = { read: false, save: false }
  laptopFastMs = 0
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-app-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const between = (deviceId: string, from: Date, to: Date) => fixesFor(deviceId)
    .filter((fix) => fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString() && fix.timestamp <= realNow())
  traccar.client = {
    authenticate: async () => undefined,
    getGroups: async () => [{ id: '101', name: 'Team A' }, { id: '102', name: 'Team B' }],
    getDevices: async () => [...members, ...outside, ...secondTeam].map((id) => ({
      device_id: id, name: `Tracker ${id}`, status: 'online' as const, last_seen: realNow(),
      unique_id: null, category: null, group_id: members.includes(id) ? '101' : secondTeam.includes(id) ? '102' : null,
    })),
    getCurrentPositions: async () => [...members, ...outside, ...secondTeam].flatMap((id) =>
      fixesFor(id).filter((fix) => fix.timestamp <= realNow()).slice(-1)),
    getBreadcrumbs: async (id: string, from: Date, to: Date) => between(id, from, to),
    getBreadcrumbsWithReport: async (id: string, from: Date, to: Date) => ({ accepted: between(id, from, to), rejected: [] }),
  } as unknown as TrackingPollerClient
})

afterEach(async () => {
  await clearAppRuntimeControllerForTest()
  vi.useRealTimers()
  await store.prepareClose()
  store.close()
  await rm(directory, { recursive: true, force: true })
  useMissionStore.setState(useMissionStore.getInitialState())
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useTrackingStore.setState(useTrackingStore.getInitialState())
})

/** Starts the app over the current store, as the desktop shell does. */
async function startApp(): Promise<void> {
  const controller = await startAppRuntime({
    registerServiceWorker: async () => undefined,
    isTauriRuntimeAvailable: () => false,
    isElectronRuntimeAvailable: () => true,
    createMissionStore: () => ({
      ...store,
      listMissionParticipants: async (missionId) => {
        if (failing.read) throw new Error('disk read failed')
        return store.listMissionParticipants(missionId)
      },
      recordGroupMembershipEvents: async (input) => {
        if (failing.save) throw new Error('disk full')
        return store.recordGroupMembershipEvents(input)
      },
    }),
    readRuntimeBootstrapSettings: async () => ({
      autosaveEnabled: false, autosaveIntervalMs: 60_000, trackingPollIntervalMs: 50, trackingMinimumPollIntervalMs: 50,
      trackingCacheEnabled: false, trackingConfig: { baseUrl: 'http://synthetic.invalid', token: 'synthetic' },
    }),
  })
  await applyAppRuntimeController(controller!)
}

const shownIds = () => useTrackingStore.getState().snapshot.positions.map((position) => position.device_id).sort()
const problem = () => assessMissionClock(useMissionStore.getState().currentMission!.start_time,
  useParticipantStore.getState().scope, Date.now())

describe('laptop clock put back after Start, through the running app [audit B4a]', () => {
  it('keeps everyone on the map, alarms across a restart, and records again once the clock passes the start', async () => {
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Fast clock' })
    await store.selectMissionParticipants({
      mission_id: mission.id, devices: [], selected_by: 'Coordinator',
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: members }],
    })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    await vi.waitFor(() => expect(shownIds()).toEqual(['12', '20']), wait)
    expect(problem()).toBeNull()

    vi.setSystemTime(day('10:45:00'))
    const showsLatest = () => expect(useTrackingStore.getState().snapshot.positions
      .map(({ device_id, timestamp }) => ({ device_id, timestamp }))).toEqual(expect.arrayContaining([
      { device_id: '12', timestamp: day('10:40:01') }, { device_id: '20', timestamp: day('10:40:01') }]))
    await vi.waitFor(showsLatest, wait)
    expect(problem()).toEqual({ affected: 'mission', until: mission.start_time })
    expect((await store.listPositions(mission.id)).filter((row) => row.timestamp < mission.start_time)).toEqual([])
    const [person] = await store.listMissionParticipants(mission.id)
    await expect(store.removeMissionParticipant({ mission_id: mission.id, participant_id: person!.id, removed_by: 'Coordinator' }))
      .rejects.toThrow("laptop's clock is earlier")

    // Someone who leaves the group goes; if they come back they are shown again.
    members = ['20']
    vi.setSystemTime(day('10:46:00'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    vi.setSystemTime(day('10:47:00'))
    await vi.waitFor(async () => expect((await store.listGroupMembershipEvents(mission.id))
      .some((event) => event.traccar_device_id === '12' && event.change === 'left')).toBe(true), wait)
    await vi.waitFor(() => expect(shownIds()).toEqual(['20']), wait)
    members = ['12', '20']
    await vi.waitFor(showsLatest, wait)

    await clearAppRuntimeControllerForTest()
    await store.prepareClose()
    store.close()
    store = createElectronMissionStore({ userDataPath: directory })
    for (const state of [useMissionStore, useParticipantStore, useTrackingStore] as const) {
      state.setState(state.getInitialState() as never)
    }
    await startApp()
    await useMissionStore.getState().controller!.resumeRecoverableMission()
    await vi.waitFor(showsLatest, wait)
    expect(problem()).toMatchObject({ affected: 'mission' })

    vi.setSystemTime(day('11:20:30'))
    expect(problem()).toBeNull()
    await vi.waitFor(async () => expect((await store.listPositions(mission.id))
      .filter((row) => row.device_id === '20').map((row) => row.timestamp).sort())
      .toEqual([day('11:00:01'), day('11:10:01'), day('11:20:01')]), wait)
  }, 30_000)

  it('takes someone who left twice off the map once the clock catches up, though the second departure is not written', async () => {
    vi.setSystemTime(day('10:00:00'))
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Left twice' })
    members = ['20']
    outside = ['12']
    await store.selectMissionParticipants({
      mission_id: mission.id, devices: [], selected_by: 'Coordinator',
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: members }],
    })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    /** Moves the clock to a time and waits until the server's group list shows on the map. */
    const moveTo = async (time: string, group: readonly string[], shown: readonly string[]) => {
      members = group
      outside = ['12', '20'].filter((id) => !group.includes(id))
      const target = Date.parse(day(time))
      vi.setSystemTime(target - 60_000)
      await new Promise((resolve) => setTimeout(resolve, 300))
      vi.setSystemTime(target)
      await vi.waitFor(() => expect(shownIds()).toEqual(shown), wait)
    }
    await moveTo('11:00:00', ['12', '20'], ['12', '20'])
    await moveTo('11:10:00', ['20'], ['20'])
    await moveTo('10:30:00', ['12', '20'], ['12', '20'])
    // Saved changes still say they are in the group until 11:10, so the existing evidence rule keeps them until then.
    await moveTo('10:40:00', ['20'], ['12', '20'])
    await vi.waitFor(() => expect(useParticipantStore.getState().availableDevices
      .find((device) => device.device_id === '12')?.group_id).toBeNull(), wait)
    expect((await store.listGroupMembershipEvents(mission.id)).filter((event) => event.change === 'left')).toHaveLength(1)
    vi.setSystemTime(day('11:20:30'))
    await vi.waitFor(() => expect(useTrackingStore.getState().snapshot.positions
      .find((position) => position.device_id === '20')?.timestamp).toBe(day('11:20:01')), wait)
    expect(shownIds()).toEqual(['20'])
    expect(problem()).toBeNull()
  }, 30_000)

  it('warns without a break until the current start of someone removed and added again', async () => {
    vi.setSystemTime(day('10:00:00'))
    const mission = await store.createMission({ name: 'Added again' })
    const add = () => store.addMissionParticipant({
      mission_id: mission.id, kind: 'device', ref: '12', confirmed_by: 'Coordinator',
    })
    const first = await add()
    vi.setSystemTime(day('10:30:00'))
    await store.removeMissionParticipant({ mission_id: mission.id, participant_id: first.id, removed_by: 'Coordinator' })
    vi.setSystemTime(day('11:00:00'))
    const again = await add()
    const scope = createParticipationScope({
      participants: await store.listMissionParticipants(mission.id),
      membershipEvents: await store.listGroupMembershipEvents(mission.id),
    })
    const at = (time: string) => assessMissionClock(mission.start_time, scope, Date.parse(day(time)))
    for (const time of ['10:15:00', '10:29:59', '10:30:00', '10:59:59']) {
      expect(at(time)).toEqual({ affected: 'people', count: 1, until: again.effective_from })
    }
    expect(at('11:00:00')).toBeNull()
  })

  it('warns without a break until the group start of someone who came back, though they took part individually before', async () => {
    vi.setSystemTime(day('10:00:00'))
    members = []
    outside = ['12']
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Individual, then group' })
    const alone = await store.addMissionParticipant({
      mission_id: mission.id, kind: 'device', ref: '12', confirmed_by: 'Coordinator',
    })
    vi.setSystemTime(day('10:30:00'))
    await store.removeMissionParticipant({ mission_id: mission.id, participant_id: alone.id, removed_by: 'Coordinator' })
    vi.setSystemTime(day('11:00:00'))
    members = ['12']
    outside = []
    const group = await store.addMissionParticipant({
      mission_id: mission.id, kind: 'group', confirmed_by: 'Coordinator',
      ref: { traccar_group_id: '101', name: 'Team A', member_device_ids: members },
    })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    await vi.waitFor(() => expect(shownIds()).toEqual(['12']), wait)

    members = []
    outside = ['12']
    vi.setSystemTime(day('11:10:00'))
    await vi.waitFor(async () => expect((await store.listGroupMembershipEvents(mission.id))
      .some((event) => event.change === 'left')).toBe(true), wait)
    await vi.waitFor(() => expect(shownIds()).toEqual([]), wait)

    vi.setSystemTime(day('10:15:00'))
    members = ['12']
    outside = []
    await vi.waitFor(() => expect(useParticipantStore.getState().availableDevices
      .find((device) => device.device_id === '12')?.group_id).toBe('101'), wait)
    for (const time of ['10:15:00', '10:29:59', '10:30:00', '10:59:59']) {
      vi.setSystemTime(day(time))
      expect(problem()).toEqual({ affected: 'people', count: 1, until: group.effective_from })
      // Still so after the next roster and position checks at that time.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(problem()).toEqual({ affected: 'people', count: 1, until: group.effective_from })
      expect(shownIds()).toEqual(['12'])
    }
    vi.setSystemTime(day('11:00:00'))
    expect(problem()).toBeNull()
    expect(useParticipantStore.getState().scope.includesAt('12', day('11:00:00'))).toBe(true)
  }, 30_000)

  it('keeps the alarm when the list of people cannot be read, until it is read again', async () => {
    vi.setSystemTime(day('10:00:00'))
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Failed read' })
    const people = useParticipantStore.getState().controller!
    await people.refreshMission(mission.id)
    vi.setSystemTime(day('11:00:00'))
    const added = await people.addParticipant({ kind: 'device', ref: '12', confirmed_by: 'Coordinator' })
    const container = document.createElement('div')
    const root = createRoot(container)
    /** Shows what the alarm is decided from. */
    const Probe = () => createElement('p', null, JSON.stringify(useMissionClockProblem()))
    root.render(createElement(Probe))
    const waiting = JSON.stringify({ affected: 'people', count: 1, until: added!.effective_from })
    try {
      await vi.waitFor(() => expect(container.textContent).toBe('null'), wait)
      vi.setSystemTime(day('10:30:00'))
      await vi.waitFor(() => expect(container.textContent).toBe(waiting), wait)

      failing.read = true
      expect(await people.removeParticipant(added!.id, 'Coordinator')).toBeNull()
      expect(useParticipantStore.getState()).toMatchObject({ participants: [], error: 'disk read failed' })
      // Longer than one check of the clock.
      await new Promise((resolve) => setTimeout(resolve, 1_300))
      expect(useParticipantStore.getState().boundariesLoaded).toBe(false)
      expect(container.textContent).toBe(waiting)

      failing.read = false
      await vi.waitFor(() => expect(useParticipantStore.getState().boundariesLoaded).toBe(true), wait)
      expect(container.textContent).toBe(waiting)
      vi.setSystemTime(day('11:00:00'))
      await vi.waitFor(() => expect(container.textContent).toBe('null'), wait)
    } finally {
      root.unmount()
    }
  }, 30_000)

  it("uses only their own group's start for someone whose joining cannot be saved", async () => {
    vi.setSystemTime(day('10:00:00'))
    members = ['12']
    secondTeam = ['20']
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Two groups' })
    const addGroup = (id: string, name: string, ids: readonly string[]) => store.addMissionParticipant({
      mission_id: mission.id, kind: 'group', confirmed_by: 'Coordinator',
      ref: { traccar_group_id: id, name, member_device_ids: ids },
    })
    vi.setSystemTime(day('11:00:00'))
    const first = await addGroup('101', 'Team A', members)
    vi.setSystemTime(day('12:00:00'))
    const second = await addGroup('102', 'Team B', secondTeam)
    failing.save = true
    vi.setSystemTime(day('10:30:00'))
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    members = ['12', '30']
    await vi.waitFor(() => expect(useParticipantStore.getState().scope.operationalDeviceIdsAt(new Date().toISOString()))
      .toEqual(['12', '20', '30']), wait)
    await vi.waitFor(() => expect(useParticipantStore.getState().rosterError).toContain('disk full'), wait)
    const waitingFor = () => useParticipantStore.getState().scope.waitingForClockAt(new Date().toISOString())
    expect(waitingFor()).toEqual([
      { deviceId: '12', from: first.effective_from }, { deviceId: '20', from: second.effective_from },
      { deviceId: '30', from: first.effective_from }])
    vi.setSystemTime(day('11:30:00'))
    expect(waitingFor()).toEqual([{ deviceId: '20', from: second.effective_from }])
    expect(problem()).toEqual({ affected: 'people', count: 1, until: second.effective_from })
  }, 30_000)
})

describe('laptop clock fast at Start and never put right, through the running app [audit S3]', () => {
  it.each([['4 minutes', '11:04:30'], ['8 minutes, so every position also looks out of date', '11:08:30']])(
    'alarms from the first poll until positions are saved: %s', async (_name, start) => {
      vi.setSystemTime(day(start))
      laptopFastMs = Date.parse(day(start)) - Date.parse(day('11:00:30'))
      await startApp()
      const mission = await useMissionStore.getState().controller!.startMission({ name: 'Clock stays fast' })
      await store.selectMissionParticipants({
        mission_id: mission.id, devices: [], selected_by: 'Coordinator',
        groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: members }],
      })
      await useParticipantStore.getState().controller!.refreshMission(mission.id)
      const container = document.createElement('div')
      const root = createRoot(container)
      /** Shows the headline the operator reads. */
      const Probe = () => {
        const { condition, tone, alarm } = useTrackingHeadline()
        return createElement('p', null, `${condition}/${tone}/${alarm ?? ''}`)
      }
      root.render(createElement(Probe))
      try {
        await vi.waitFor(() => expect(shownIds()).toEqual(['12', '20']), wait)
        await vi.waitFor(() => expect(container.textContent).toMatch(/^notRecorded\/alert\/POSITIONS ARE NOT BEING RECORDED: .*2 people/u), wait)
        expect(await store.listPositions(mission.id)).toEqual([])

        // The next report is timed after the recorded start, though the clock is still fast.
        vi.setSystemTime(Date.parse(day('11:10:30')) + laptopFastMs)
        await vi.waitFor(async () => expect((await store.listPositions(mission.id)).map((row) => row.timestamp))
          .toEqual([day('11:10:01'), day('11:10:01')]), wait)
        await vi.waitFor(() => expect(container.textContent).not.toMatch(/notRecorded|NOT BEING RECORDED/u), wait)
      } finally {
        root.unmount()
      }
    }, 30_000)
})
