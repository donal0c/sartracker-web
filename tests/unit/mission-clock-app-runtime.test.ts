import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createElement, useLayoutEffect } from 'react'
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
/** One fix every ten minutes of real time from 10:00:01, for each radio, unless a test sets another interval. */
const fixesFor = (deviceId: string) => Array.from({ length: 5_400_000 / reportEveryMs }, (_, index) => ({
  ...TEMPLATE, id: `fix-${deviceId}-${index}`, device_id: deviceId, lat: 52 + index / 1_000, lon: -9.7,
  timestamp: new Date(Date.parse(day('10:00:01')) + index * reportEveryMs + fixOffsetMs).toISOString(), timestamp_source: 'fix' as const,
})).filter((fix) => fix.timestamp >= (silentUntil[deviceId] ?? ''))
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
/** Called when the app starts to save a group change, which waits for what it returns. */
let beforeGroupSave: () => Promise<void>
/** How far the laptop clock is ahead of the server and radios. */
let laptopFastMs: number
let reportEveryMs: number
/** How far the server's current-position answer is behind its history answer. */
let currentLagMs: number
/** Moves every fix by this much. */
let fixOffsetMs: number
/** Radios that have never reported before this moment. */
let silentUntil: Readonly<Record<string, string>>
/** The server answers nothing until this settles. */
let answering: Promise<void>
const realNow = () => new Date(Date.now() - laptopFastMs).toISOString()

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day('11:00:00'))
  members = ['12', '20']
  outside = []
  secondTeam = []
  failing = { read: false, save: false }
  beforeGroupSave = async () => undefined
  laptopFastMs = 0
  reportEveryMs = 600_000
  currentLagMs = 0
  silentUntil = {}
  answering = Promise.resolve()
  fixOffsetMs = 0
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-app-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const between = (deviceId: string, from: Date, to: Date) => fixesFor(deviceId)
    .filter((fix) => fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString() && fix.timestamp <= realNow())
  traccar.client = {
    authenticate: async () => undefined,
    getGroups: async () => [{ id: '101', name: 'Team A' }, { id: '102', name: 'Team B' }],
    getDevices: async () => {
      await answering
      return [...members, ...outside, ...secondTeam].map((id) => ({
        device_id: id, name: `Tracker ${id}`, status: 'online' as const, last_seen: realNow(),
        unique_id: null, category: null, group_id: members.includes(id) ? '101' : secondTeam.includes(id) ? '102' : null,
      }))
    },
    getCurrentPositions: async () => {
      await answering
      return [...members, ...outside, ...secondTeam].flatMap((id) =>
        fixesFor(id).filter((fix) => Date.parse(fix.timestamp) <= Date.parse(realNow()) - currentLagMs).slice(-1))
    },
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
        await beforeGroupSave()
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

describe('live positions timed before the recorded start, through the running app [audit S3]', () => {
  let root: ReturnType<typeof createRoot>
  /** Every headline the operator was shown, in order. */
  let shown: string[]
  /** Those drawn while a position was on the map. */
  let withPosition: string[]
  const latest = () => shown.at(-1)
  const ALARM = /notRecorded|NOT BEING RECORDED/u
  /** The amber line while a position from before the start may only be the last one from before it. */
  const NOT_YET = /taken before their recorded start, so not recorded/u

  beforeEach(() => {
    reportEveryMs = 60_000
    shown = []
    withPosition = []
    /** Records each headline once it is on screen. */
    const Probe = () => {
      const { condition, tone, alarm, issues } = useTrackingHeadline()
      const text = `${condition}/${tone}/${alarm ?? issues.find((issue) => NOT_YET.test(issue)) ?? ''}`
      const placed = useTrackingStore((state) => state.snapshot.positions.length > 0)
      useLayoutEffect(() => { shown.push(text) }, [text])
      useLayoutEffect(() => { if (placed) withPosition.push(text) })
      return null
    }
    root = createRoot(document.createElement('div'))
    root.render(createElement(Probe))
  })
  afterEach(() => root.unmount())

  /** Sets real time; the laptop shows it plus however fast it is. */
  const realTime = (time: string) => vi.setSystemTime(Date.parse(day(time)) + laptopFastMs)
  /** Waits until a poll made after this call has been shown, with these newest fixes from the current response. */
  const polled = async (time: string, ids: readonly string[]) => {
    const asked = new Date().toISOString()
    await vi.waitFor(() => {
      const { snapshot, status } = useTrackingStore.getState()
      expect(snapshot.positions.map((row) => [row.device_id, row.timestamp]).sort()).toEqual(ids.map((id) => [id, day(time)]))
      expect(status.mode).toBe('online')
      expect(status.lastSuccessAt! > asked).toBe(true)
    }, wait)
    // Several more polls of the same answer.
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  const start = async (ids: readonly string[]) => {
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Early positions' })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    for (const id of ids) await add(id)
    return mission
  }
  const add = (id: string) => useParticipantStore.getState().controller!.addParticipant({ kind: 'device', ref: id, confirmed_by: 'Coordinator' })
  const saved = async (missionId: string) => (await store.listPositions(missionId)).map((row) => `${row.device_id} ${row.timestamp}`).sort()

  it.each([
    ['4 minutes', 4, /^attention\/warning\/Latest positions of 2 people were taken before their recorded start/u, '11:05:30', '11:05:01'],
    ['8 minutes, so every position also looks out of date', 8, /^attention\/warning\/Latest positions of 2 people were taken before their recorded start/u, '11:09:30', '11:09:01'],
  ])('with the clock fast by %s, alarms on the first new report until positions are saved', async (_name, minutes, before, later, laterFix) => {
    laptopFastMs = minutes * 60_000
    realTime('11:00:30')
    const mission = await start(['12', '20'])
    await polled('11:00:01', ['12', '20'])
    expect(latest()).toMatch(before)

    realTime('11:01:30')
    await polled('11:01:01', ['12', '20'])
    expect(latest()).toMatch(/^notRecorded\/alert\/POSITIONS ARE NOT BEING RECORDED: .*2 people/u)
    expect(await saved(mission.id)).toEqual([])

    realTime(later)
    await polled(laterFix, ['12', '20'])
    await vi.waitFor(async () => expect(await saved(mission.id)).toEqual([`12 ${day(laterFix)}`, `20 ${day(laterFix)}`]), wait)
    expect(latest()).not.toMatch(ALARM)
  }, 30_000)

  it('is amber for the first position of a radio that had none, however long it stays quiet, and alarms on a newer one still before the start', async () => {
    laptopFastMs = 4 * 60_000
    reportEveryMs = 120_000
    silentUntil = { 12: day('11:00:31'), 20: day('12:00:00') }
    // One fix every two minutes, moved so that the first comes 30 seconds after the start.
    fixOffsetMs = 30_000
    realTime('11:00:01')
    const mission = await start(['12', '20'])
    await vi.waitFor(() => {
      expect(useTrackingStore.getState().snapshot.devices.map((device) => device.device_id).sort()).toEqual(['12', '20'])
      expect(useTrackingStore.getState().status.lastSuccessAt! > useParticipantStore.getState().participants.map((row) => row.effective_from).sort().at(-1)!).toBe(true)
    }, wait)
    expect(shownIds()).toEqual([])
    for (const time of ['11:00:31', '11:01:01', '11:01:31', '11:02:21']) {
      realTime(time)
      await polled('11:00:31', ['12'])
      expect(latest()).toMatch(/^attention\/warning\/Latest position of 1 person was taken before their recorded start/u)
      expect(await saved(mission.id)).toEqual([])
    }
    // Every headline drawn with the position on the map was the amber line: never green, never the alarm.
    expect(withPosition.length).toBeGreaterThan(0)
    expect(withPosition.filter((text) => !NOT_YET.test(text))).toEqual([])

    realTime('11:02:32')
    await polled('11:02:31', ['12'])
    expect(latest()).toMatch(/^notRecorded\/alert\/POSITIONS ARE NOT BEING RECORDED: .*1 person/u)
    expect(await saved(mission.id)).toEqual([])
  }, 30_000)

  it('says a first position already in the first answer is not recorded, and keeps saying so once it looks out of date', async () => {
    laptopFastMs = 4 * 60_000
    reportEveryMs = 600_000
    silentUntil = { 12: day('11:00:11') }
    fixOffsetMs = 10_000
    let answer = () => {}
    answering = new Promise((resolve) => { answer = resolve })
    realTime('11:00:01')
    const mission = await start([])
    // The operator needs a listed choice before Add. Supply only discovery,
    // keeping the first poll (and every position) behind the existing gate.
    await useParticipantStore.getState().controller!.applyRoster([{
      device_id: '12', name: 'Tracker 12', status: 'unknown', last_seen: null,
      unique_id: null, category: null, group_id: '101',
    }])
    expect(await add('12')).not.toBeNull()
    realTime('11:00:21')
    answer()
    for (const time of ['11:00:21', '11:01:01', '11:01:51']) {
      realTime(time)
      await polled('11:00:11', ['12'])
      expect(latest()).toMatch(NOT_YET)
      expect(await saved(mission.id)).toEqual([])
    }
    // By the laptop clock the position is now over five minutes old.
    await vi.waitFor(() => expect(useTrackingStore.getState().snapshot.positions[0]?.device_cache_stale).toBe(true), wait)
    expect(latest()).toContain("check this laptop's clock")
    expect(withPosition.length).toBeGreaterThan(0)
    expect(withPosition.filter((text) => !NOT_YET.test(text))).toEqual([])
  }, 30_000)

  it('is amber for the first position of a radio joining a selected group, before and after its joining is saved, and alarms on a newer one', async () => {
    laptopFastMs = 4 * 60_000
    members = []
    outside = ['12']
    realTime('11:00:30')
    const mission = await start([])
    const people = useParticipantStore.getState().controller!
    people.applyGroups([{ group_id: '101', name: 'Team A', parent_group_id: null }])
    expect(await people.addParticipant({
      kind: 'group', confirmed_by: 'Coordinator', ref: { traccar_group_id: '101', name: 'Team A', member_device_ids: [] },
    })).not.toBeNull()
    let saveJoining = () => {}
    let answer = () => {}
    beforeGroupSave = () => {
      // Only the answer that lists the joining holds the first position; the next one waits.
      answering = new Promise((resolve) => { answer = resolve })
      return new Promise((resolve) => { saveJoining = resolve })
    }
    // The group's start is 11:04:30 by the laptop and the radio's own start is 11:10:30, so its position is between the two.
    realTime('11:06:30')
    withPosition = []
    members = ['12']
    outside = []
    await vi.waitFor(() => expect(useTrackingStore.getState().snapshot.positions.map((row) => row.timestamp)).toEqual([day('11:06:01')]), wait)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await store.listGroupMembershipEvents(mission.id)).toEqual([])
    expect(latest()).toMatch(NOT_YET)
    saveJoining()
    await vi.waitFor(() => expect(useParticipantStore.getState().membershipEvents).toHaveLength(1), wait)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(withPosition.length).toBeGreaterThan(0)
    expect(withPosition.filter((text) => !NOT_YET.test(text))).toEqual([])

    realTime('11:07:30')
    answer()
    await polled('11:07:01', ['12'])
    expect(latest()).toMatch(/^notRecorded\/alert\/POSITIONS ARE NOT BEING RECORDED: .*1 person/u)
    expect(await saved(mission.id)).toEqual([])
  }, 30_000)

  it('is amber again for the first position of someone removed and added again while tracking is paused, and alarms on a newer one', async () => {
    laptopFastMs = 4 * 60_000
    realTime('11:00:30')
    const mission = await start(['12', '20'])
    await polled('11:00:01', ['12', '20'])
    expect(latest()).toMatch(NOT_YET)

    const missions = useMissionStore.getState().controller!
    const people = useParticipantStore.getState().controller!
    await missions.pauseMission()
    await vi.waitFor(() => expect(latest()).toMatch(/^paused/u), wait)
    for (const person of useParticipantStore.getState().participants) await people.removeParticipant(person.id, 'Coordinator')
    await vi.waitFor(() => expect(shownIds()).toEqual([]), wait)
    // Their new start is later than the position taken while they were away.
    realTime('11:02:30')
    await add('12')
    withPosition = []
    await missions.resumeMission()
    await polled('11:02:01', ['12'])
    expect(latest()).toMatch(/^attention\/warning\/Latest position of 1 person was taken before their recorded start/u)
    expect(withPosition.filter((text) => ALARM.test(text))).toEqual([])

    realTime('11:03:30')
    await polled('11:03:01', ['12'])
    expect(latest()).toMatch(/^notRecorded\/alert\/POSITIONS ARE NOT BEING RECORDED: .*1 person/u)
    expect(await saved(mission.id)).toEqual([])
  }, 30_000)

  it('says not recorded yet, and never alarms, at a normal start, when the last known positions are older than the start', async () => {
    realTime('11:00:30')
    const mission = await start(['12', '20'])
    await polled('11:00:01', ['12', '20'])
    expect(latest()).toMatch(NOT_YET)
    realTime('11:01:30')
    await polled('11:01:01', ['12', '20'])
    await vi.waitFor(async () => expect(await saved(mission.id)).toHaveLength(2), wait)
    await vi.waitFor(() => expect(latest()).not.toMatch(NOT_YET), wait)
    expect(shown).toContain('ok/ok/')
    expect(shown.filter((text) => ALARM.test(text))).toEqual([])
  }, 30_000)

  it("keeps the alarm for one person while another person's positions are being saved", async () => {
    laptopFastMs = 8 * 60_000
    realTime('11:00:30')
    const mission = await start(['12'])
    realTime('11:04:30')
    await add('20')
    await polled('11:04:01', ['12', '20'])
    realTime('11:05:30')
    await polled('11:05:01', ['12', '20'])
    expect(latest()).toMatch(/2 people/u)
    // 12 was added at 11:08:30 by the laptop, 20 at 11:12:30.
    for (const [time, fix] of [['11:09:30', '11:09:01'], ['11:11:30', '11:11:01']] as const) {
      realTime(time)
      await polled(fix, ['12', '20'])
      await vi.waitFor(async () => expect(await saved(mission.id)).toContain(`12 ${day(fix)}`), wait)
      expect(latest()).toMatch(/^notRecorded\/alert\/.*1 person/u)
      expect((await saved(mission.id)).filter((row) => row.startsWith('20'))).toEqual([])
    }
    realTime('11:13:30')
    await polled('11:13:01', ['12', '20'])
    await vi.waitFor(async () => expect(await saved(mission.id)).toContain(`20 ${day('11:13:01')}`), wait)
    expect(latest()).not.toMatch(ALARM)
  }, 30_000)

  it('does not alarm when the history answer already has a newer position that is saved', async () => {
    laptopFastMs = 4 * 60_000
    currentLagMs = 3 * 60_000
    realTime('11:00:30')
    const mission = await start(['12'])
    await polled('10:57:01', ['12'])
    realTime('11:05:30')
    await polled('11:02:01', ['12'])
    await vi.waitFor(async () => expect(await saved(mission.id)).toContain(`12 ${day('11:05:01')}`), wait)
    await vi.waitFor(() => expect(latest()).not.toMatch(ALARM), wait)
    const settled = shown.length
    // The current answer moves on, still before the start, and history stays ahead of it.
    realTime('11:06:30')
    await polled('11:03:01', ['12'])
    expect(shown.slice(settled).filter((text) => ALARM.test(text))).toEqual([])
    expect(latest()).not.toMatch(ALARM)
  }, 30_000)
})
