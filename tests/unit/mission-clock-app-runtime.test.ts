import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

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
import { assessMissionClock } from '../../src/features/workspace/mission-clock-problem'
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

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day('11:00:00'))
  members = ['12', '20']
  outside = []
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-app-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const between = (deviceId: string, from: Date, to: Date) => fixesFor(deviceId)
    .filter((fix) => fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString())
  traccar.client = {
    authenticate: async () => undefined,
    getGroups: async () => [{ id: '101', name: 'Team A' }],
    getDevices: async () => [...members, ...outside].map((id) => ({
      device_id: id, name: `Tracker ${id}`, status: 'online' as const, last_seen: new Date().toISOString(),
      unique_id: null, category: null, group_id: members.includes(id) ? '101' : null,
    })),
    getCurrentPositions: async () => [...members, ...outside].flatMap((id) =>
      fixesFor(id).filter((fix) => fix.timestamp <= new Date().toISOString()).slice(-1)),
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
    createMissionStore: () => store,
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
})
