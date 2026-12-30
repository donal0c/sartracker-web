import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import positionsFixture from '../fixtures/traccar-positions.json'
import { correctMissionStart, fetchPositionsAfterCorrection, TRACKING_RESTART_FAILED } from '../../src/features/mission/correct-mission-start'
import { recordMissionClock, useMissionClockStore } from '../../src/features/mission/mission-clock-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { applyAppRuntimeController, clearAppRuntimeControllerForTest, getAppRuntimeController } from '../../src/features/runtime/app-runtime-controller'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { TrackingPollerClient } from '../../src/features/tracking/polling-manager'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B4 through the production wiring: real app, participant, tracking and
// polling runtimes over the real SQLite store. Only Traccar is a stand-in.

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
const FIXES = Array.from({ length: 9 }, (_, index) => ({
  ...TEMPLATE,
  id: `fix-${index}`,
  device_id: '20',
  lat: 52 + index / 1_000,
  lon: -9.7 - index / 1_000,
  timestamp: new Date(Date.parse(day('10:00:01')) + index * 600_000).toISOString(),
  timestamp_source: 'fix' as const,
}))

const readFixes = (deviceId: string, from: Date, to: Date) => !reporting.includes(deviceId) ? [] : FIXES.filter((fix) =>
  fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString()).map((fix) => forDevice(fix, deviceId))
const forDevice = (fix: (typeof FIXES)[number], deviceId: string) => deviceId === '20' ? fix
  : { ...fix, id: `${fix.id}-${deviceId}`, device_id: deviceId }

let directory: string
let store: RealStore
let stopApp: (() => Promise<void>) | null = null
/** Holds the next history answer until released, so a request can be in flight. */
let hold: Promise<void> | null = null
const historyRequests: string[] = []
/** Devices the server lists in the group at this moment. */
let members = ['20']
/** Runs once, right after the correction is saved and before tracking restarts. */
let afterCorrection: (() => Promise<void>) | null = null
const savedWindows: string[] = []
let failMembershipReads = false
let failClockSave = false
let trackingConfigured = true
/** Devices whose radio is reporting; each has its own copy of the same track. */
let reporting = ['20']

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day('11:00:00'))
  hold = null
  members = ['20']
  historyRequests.length = 0
  savedWindows.length = 0
  failMembershipReads = false
  failClockSave = false
  trackingConfigured = true
  reporting = ['20']
  afterCorrection = null
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-app-'))
  store = createElectronMissionStore({ userDataPath: directory })
  traccar.client = {
    authenticate: async () => undefined,
    getGroups: async () => [{ id: '101', name: 'Team A' }],
    getDevices: async () => members.map((id) => ({
      device_id: id, name: `Tracker ${id}`, status: 'online' as const, last_seen: new Date().toISOString(),
      unique_id: null, category: null, group_id: '101',
    })),
    getCurrentPositions: async () => reporting.flatMap((id) =>
      FIXES.filter((fix) => fix.timestamp <= new Date().toISOString()).slice(-1).map((fix) => forDevice(fix, id))),
    getBreadcrumbs: async (deviceId: string, from: Date, to: Date) => {
      historyRequests.push(from.toISOString())
      const answer = readFixes(deviceId, from, to)
      await hold
      return answer
    },
    getBreadcrumbsWithReport: async (deviceId: string, from: Date, to: Date) => {
      historyRequests.push(from.toISOString())
      const accepted = readFixes(deviceId, from, to)
      await hold
      return { accepted, rejected: [] }
    },
  } as unknown as TrackingPollerClient
})

afterEach(async () => {
  await stopApp?.()
  stopApp = null
  vi.useRealTimers()
  await store.prepareClose()
  store.close()
  await rm(directory, { recursive: true, force: true })
  useMissionStore.setState(useMissionStore.getInitialState())
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useMissionClockStore.setState({ problem: null })
})

async function startApp(): Promise<void> {
  const controller = await startAppRuntime({
    registerServiceWorker: async () => undefined,
    isTauriRuntimeAvailable: () => false,
    isElectronRuntimeAvailable: () => true,
    createMissionStore: () => ({
      ...store,
      listGroupMembershipEvents: async (missionId) => {
        if (failMembershipReads) throw new Error('synthetic read failure')
        return await store.listGroupMembershipEvents(missionId)
      },
      recordMissionClockMovedBack: async (missionId) => {
        if (failClockSave) throw new Error('synthetic disk failure')
        return await store.recordMissionClockMovedBack(missionId)
      },
      correctMissionStartTime: async (input) => {
        const mission = await store.correctMissionStartTime(input)
        await afterCorrection?.()
        return mission
      },
      persistTrackingPositionsBulk: async (input: { readonly checkpoints?: readonly { readonly history_from: string }[] }) => {
        savedWindows.push(...(input.checkpoints ?? []).map((row) => row.history_from))
        return await (store as unknown as { persistTrackingPositionsBulk: (batch: unknown) => Promise<unknown> }).persistTrackingPositionsBulk(input)
      },
    } as RealStore),
    readRuntimeBootstrapSettings: async () => ({
      autosaveEnabled: false, autosaveIntervalMs: 60_000, trackingPollIntervalMs: 50, trackingMinimumPollIntervalMs: 50,
      trackingCacheEnabled: false, trackingConfig: trackingConfigured ? { baseUrl: 'http://synthetic.invalid', token: 'synthetic' } : null,
    }),
  })
  await applyAppRuntimeController(controller!)
  stopApp = clearAppRuntimeControllerForTest
}

/** Creates the mission, then selects the group half a second later, as a real Start does. */
async function startMissionOnFastClock(memberIds: readonly string[] = ['20']): Promise<string> {
  const mission = await useMissionStore.getState().controller!.startMission({ name: 'Fast clock' })
  vi.setSystemTime('2026-08-20T11:00:00.500Z')
  await store.selectMissionParticipants({
    mission_id: mission.id, devices: [], selected_by: 'Coordinator',
    groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: memberIds }],
  })
  await useParticipantStore.getState().controller!.refreshMission(mission.id)
  return mission.id
}

/** What the one-second clock watch in the header does. */
async function checkClock(): Promise<void> {
  const mission = useMissionStore.getState().currentMission
  useMissionClockStore.getState().check(mission, Date.now())
  recordMissionClock(mission, Date.now())
  await vi.waitFor(() => expect(useMissionStore.getState().currentMission?.clock_moved_back ?? null).not.toBeNull())
  useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
}

const savedFixes = async (missionId: string) => (await store.listPositions(missionId))
  .map(({ timestamp, lat, lon }) => ({ timestamp, lat, lon })).sort((a, b) => a.timestamp.localeCompare(b.timestamp))
const expectedFixes = (until: string) => FIXES.filter((fix) => fix.timestamp <= until)
  .map(({ timestamp, lat, lon }) => ({ timestamp, lat, lon }))
const correction = { startTime: day('10:00:00'), correctedBy: 'Coordinator' }

describe('correcting a fast clock through the running app [audit B4]', () => {
  it('fetches the lost time with the poller already running, and lets the mission finish', async () => {
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'behind' })
    expect(await store.listPositions(missionId)).toEqual([])

    await expect(correctMissionStart(correction)).resolves.toBeNull()

    await vi.waitFor(async () => expect(await savedFixes(missionId)).toEqual(expectedFixes(day('10:45:00'))), { timeout: 8_000 })
    useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
    expect(useMissionClockStore.getState().problem).toBeNull()
    await vi.waitFor(async () => expect((await store.listParticipantBackfillCheckpoints(missionId)).every((row) => row.completed)).toBe(true), { timeout: 8_000 })
    await stopApp!()
    stopApp = null
    await expect(store.finishMission(missionId)).resolves.toMatchObject({ status: 'finished' })
  }, 25_000)

  it('fetches the lost time when the clock already passed the start and an old request is in flight', async () => {
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    let release = () => undefined as void
    hold = new Promise((resolve) => { release = resolve })
    vi.setSystemTime(day('11:20:30'))
    historyRequests.length = 0
    await vi.waitFor(() => expect(historyRequests.length).toBeGreaterThan(0), { timeout: 8_000 })
    useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'passed' })

    // The answer to the old request is saved after the correction, before the new poller starts.
    afterCorrection = async () => {
      savedWindows.length = 0
      release()
      hold = null
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    await expect(correctMissionStart(correction)).resolves.toBeNull()

    await vi.waitFor(async () => expect(await savedFixes(missionId)).toEqual(expectedFixes(day('11:20:30'))), { timeout: 8_000 })
    await vi.waitFor(async () => {
      // The old window really was saved late, and the earlier start still won.
      expect(savedWindows.filter((from) => from >= day('11:00:00'))).not.toEqual([])
      const [checkpoint] = await store.listTrackingHistoryCheckpoints(missionId)
      expect(checkpoint!.history_from <= day('10:00:01')).toBe(true)
    }, { timeout: 8_000 })
  }, 25_000)

  it('keeps the warning after the app and database are reopened, until it is corrected', async () => {
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    await stopApp!()
    await store.prepareClose()
    store.close()
    vi.setSystemTime(day('11:20:30'))
    store = createElectronMissionStore({ userDataPath: directory })
    useMissionStore.setState(useMissionStore.getInitialState())
    useMissionClockStore.setState({ problem: null })
    await startApp()
    await useMissionStore.getState().controller!.resumeRecoverableMission()
    useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'passed', startTime: day('11:00:00') })

    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => expect(await savedFixes(missionId)).toEqual(expectedFixes(day('11:20:30'))), { timeout: 8_000 })
    useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
    expect(useMissionClockStore.getState().problem).toBeNull()
  }, 25_000)

  it('keeps a member who left and rejoined while the clock was behind', async () => {
    members = ['12', '20']
    await startApp()
    const missionId = await startMissionOnFastClock(['12', '20'])
    const changes = async () => (await store.listGroupMembershipEvents(missionId))
      .filter((event) => event.traccar_device_id === '12').toSorted((a, b) => a.sequence - b.sequence).map((event) => event.change)
    vi.setSystemTime(day('10:05:00'))
    await checkClock()
    members = ['20']
    vi.setSystemTime(day('10:06:00'))
    // A member only counts as gone once a second, later list confirms it.
    await new Promise((resolve) => setTimeout(resolve, 300))
    vi.setSystemTime(day('10:07:00'))
    await vi.waitFor(async () => expect((await changes()).at(-1)).toBe('left'), { timeout: 8_000 })
    members = ['12', '20']
    vi.setSystemTime(day('10:10:00'))
    await vi.waitFor(async () => expect((await changes()).at(-1)).toBe('member'), { timeout: 8_000 })

    vi.setSystemTime(day('10:20:00'))
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    const { scope } = useParticipantStore.getState()
    expect(scope.includesAt('12', day('10:05:00'))).toBe(true)
    expect(scope.includesAt('12', day('10:08:00'))).toBe(false)
    expect(scope.includesAt('12', day('10:15:00'))).toBe(true)
  }, 25_000)

  it('keeps the alarm and a way to fetch when people could not be reloaded after the correction', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    afterCorrection = async () => { failMembershipReads = true }
    await expect(correctMissionStart(correction)).resolves.toBe(TRACKING_RESTART_FAILED)
    const check = () => useMissionClockStore.getState().check(useMissionStore.getState().currentMission, Date.now())
    check()
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'restart', missionId })

    failMembershipReads = false
    await expect(fetchPositionsAfterCorrection(missionId)).resolves.toBe(true)
    check()
    expect(useMissionClockStore.getState().problem).toBeNull()
    await vi.waitFor(async () => expect(await savedFixes(missionId)).toEqual(expectedFixes(day('10:45:00'))), { timeout: 8_000 })
    logged.mockRestore()
  }, 25_000)

  it('recovers every position of a radio added again after the clock moved back, and lets the mission finish', async () => {
    await startApp()
    const { id } = await useMissionStore.getState().controller!.startMission({ name: 'Added twice' })
    const add = () => store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '20', effective_from: day('11:00:00'), confirmed_by: 'Coordinator' })
    const reload = () => useParticipantStore.getState().controller!.refreshMission(id)
    vi.setSystemTime(day('11:01:00'))
    const first = await add()
    vi.setSystemTime(day('11:10:00'))
    await store.removeMissionParticipant({ mission_id: id, participant_id: first.id, removed_by: 'Coordinator' })
    vi.setSystemTime(day('10:15:00'))
    await reload()
    await checkClock()
    vi.setSystemTime(day('11:20:30'))
    await add()
    await reload()
    vi.setSystemTime(day('11:30:00'))

    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    expect(await savedFixes(id)).toEqual(expectedFixes(day('11:30:00')))
  }, 25_000)

  it('recovers the hour before a fast joining time when the kept problem was damaged', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const mission = await store.createMission({ name: 'Damaged note' })
    vi.setSystemTime(day('11:05:00'))
    // Really 10:05.
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime(day('11:30:00'))
    store = createElectronMissionStore({ userDataPath: directory })
    await startApp()
    await useMissionStore.getState().controller!.resumeRecoverableMission()
    await checkClock()
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    expect(await savedFixes(mission.id)).toEqual(expectedFixes(day('11:30:00')))
    logged.mockRestore()
  }, 25_000)

  it('leaves out positions from between leaving and joining again when the kept problem was damaged', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.setSystemTime(day('10:00:00'))
    const { id } = await store.createMission({ name: 'Damaged note' })
    const add = () => store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    vi.setSystemTime(day('10:05:00'))
    const first = await add()
    vi.setSystemTime(day('10:25:00'))
    await store.removeMissionParticipant({ mission_id: id, participant_id: first.id, removed_by: 'Coordinator' })
    vi.setSystemTime(day('11:05:00'))
    await add()
    await store.prepareClose()
    store.close()
    await writeFile(path.join(directory, 'unsaved-clock-problems.json'), '{"broken')
    vi.setSystemTime(day('11:30:00'))
    store = createElectronMissionStore({ userDataPath: directory })
    await startApp()
    await useMissionStore.getState().controller!.resumeRecoverableMission()
    await checkClock()
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    expect((await savedFixes(id)).map((fix) => fix.timestamp)).toEqual(
      ['10:00:01', '10:10:01', '10:20:01', '11:10:01', '11:20:01'].map(day))
    logged.mockRestore()
  }, 25_000)

  it('does not save a position from the exact moment someone left', async () => {
    const { id } = await store.createMission({ name: 'Left on the fast clock' })
    const person = await store.addMissionParticipant({ mission_id: id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    // Really 10:20:01, when Traccar also has a position.
    vi.setSystemTime(day('11:20:01'))
    await store.removeMissionParticipant({ mission_id: id, participant_id: person.id, removed_by: 'Coordinator' })
    vi.setSystemTime(day('10:30:00'))
    await startApp()
    await useMissionStore.getState().controller!.resumeRecoverableMission()
    await checkClock()
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    expect((await savedFixes(id)).map((fix) => fix.timestamp)).toEqual([day('10:00:01'), day('10:10:01')])
  }, 25_000)

  it('clears the recovery alarm by itself once tracking connects again and asks for the positions', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    afterCorrection = async () => { trackingConfigured = false }
    await expect(correctMissionStart(correction)).resolves.toBe(TRACKING_RESTART_FAILED)
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'restart', missionId })
    // Saving working settings reconnects without anyone pressing Fetch missing positions.
    trackingConfigured = true
    await getAppRuntimeController()!.reloadSettings({ forceConnect: true })
    await vi.waitFor(() => expect(useMissionClockStore.getState().problem).toBeNull(), { timeout: 8_000 })
    logged.mockRestore()
  }, 25_000)

  it('refuses to finish until the time is corrected and the missed positions have arrived', async () => {
    await startApp()
    const missionId = await startMissionOnFastClock()
    const finish = () => useMissionStore.getState().controller!.finishMission()
    vi.setSystemTime(day('10:45:00'))
    await expect(finish()).rejects.toThrow(/clock moved back/u)
    await checkClock()
    await expect(finish()).rejects.toThrow(/clock moved back/u)

    let release = () => undefined as void
    hold = new Promise((resolve) => { release = resolve })
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    // Asked of the store: the app's own Finish first waits for the request this test is holding.
    await expect(store.finishMission(missionId)).rejects.toThrow(/history backfill checkpoint\(s\) are incomplete/u)
    await expect(store.getActiveMission()).resolves.toMatchObject({ id: missionId, status: 'active' })

    release()
    hold = null
    await vi.waitFor(async () => { await finish() }, { timeout: 8_000, interval: 200 })
    expect(await savedFixes(missionId)).toEqual(expectedFixes(day('10:45:00')))
  }, 25_000)

  it('keeps a member who left out of People, the map and the record after the clock catches up', async () => {
    members = ['12', '20']
    reporting = ['12', '20']
    await startApp()
    const missionId = await startMissionOnFastClock(['12', '20'])
    vi.setSystemTime(day('10:05:00'))
    await checkClock()
    members = ['20']
    vi.setSystemTime(day('10:06:00'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    vi.setSystemTime(day('10:07:00'))
    await vi.waitFor(async () => expect((await store.listGroupMembershipEvents(missionId)).map((event) => event.change)).toContain('left'), { timeout: 8_000 })

    // Nobody corrects the start before the clock passes 11:00. The radio keeps reporting.
    vi.setSystemTime(day('11:21:00'))
    await vi.waitFor(async () => expect((await store.listPositions(missionId)).filter((fix) => fix.device_id === '20')
      .some((fix) => fix.timestamp === day('11:10:01'))).toBe(true), { timeout: 8_000 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const savedFor12 = async () => (await store.listPositions(missionId)).filter((fix) => fix.device_id === '12').map((fix) => fix.timestamp)
    expect(await savedFor12()).toEqual([])
    const shown = useTrackingStore.getState().snapshot
    expect(shown.positions.map((position) => position.device_id)).toEqual(['20'])
    expect(shown.devices.map((device) => device.device_id)).toEqual(['20'])
    expect(useParticipantStore.getState().scope.operationalDeviceIdsAt(day('11:21:00'))).toEqual(['20'])

    // Corrected at last: only the minutes before they left are recovered.
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => expect(await savedFor12()).toEqual([day('10:00:01')]), { timeout: 8_000 })
  }, 25_000)

  it('keeps the recovery alarm when there is no tracking connection to fetch over', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await startApp()
    const missionId = await startMissionOnFastClock()
    vi.setSystemTime(day('10:45:00'))
    await checkClock()
    afterCorrection = async () => { trackingConfigured = false }
    await expect(correctMissionStart(correction)).resolves.toBe(TRACKING_RESTART_FAILED)
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'restart', missionId })
    await expect(useMissionStore.getState().controller!.finishMission()).rejects.toThrow(/are incomplete/u)

    trackingConfigured = true
    historyRequests.length = 0
    await expect(fetchPositionsAfterCorrection(missionId)).resolves.toBe(true)
    expect(historyRequests.length).toBeGreaterThan(0)
    expect(useMissionClockStore.getState().problem).toBeNull()
    logged.mockRestore()
  }, 25_000)

  it('warns at once about people added on the fast clock when the problem cannot be saved', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    failClockSave = true
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Typed start', startTime: day('09:30:00') })
    await store.addMissionParticipant({ mission_id: mission.id, kind: 'device', ref: '20', confirmed_by: 'Coordinator' })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    vi.setSystemTime(day('10:10:00'))
    const check = () => {
      const current = useMissionStore.getState().currentMission
      useMissionClockStore.getState().check(current, Date.now())
      recordMissionClock(current, Date.now())
    }
    check()
    expect(useMissionClockStore.getState().problem).toEqual({
      state: 'behind', missionId: mission.id, startTime: day('11:00:00'), people: { label: 'device 20' } })
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining('could not be saved'), expect.anything()))
    expect(useMissionStore.getState().currentMission).not.toHaveProperty('clock_moved_back')
    // Still unsaved when the clock catches up: the gap is not forgotten.
    vi.setSystemTime(day('11:20:00'))
    check()
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'passed', people: { label: 'device 20' } })
    logged.mockRestore()
  }, 25_000)

  it('recovers someone who left before any poll had saved a record of their device', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    members = ['12', '20']
    reporting = ['12', '20']
    trackingConfigured = false
    await startApp()
    const missionId = await startMissionOnFastClock(['12', '20'])
    vi.setSystemTime(day('10:05:00'))
    await checkClock()
    vi.setSystemTime(day('10:07:00'))
    const [event] = await store.listGroupMembershipEvents(missionId)
    await store.recordGroupMembershipEvents({ mission_id: missionId, events: [{
      mission_team_id: event!.mission_team_id, traccar_device_id: '12', change: 'left', observed_at: day('10:07:00') }] })
    members = ['20']
    expect(await store.listDevices(missionId)).toEqual([])

    vi.setSystemTime(day('10:45:00'))
    // The server still lists the device, outside the group.
    const client = traccar.client as { getDevices: () => Promise<readonly { readonly group_id: string | null }[]> }
    const listed = client.getDevices
    client.getDevices = async () => {
      const devices = await listed()
      return [...devices, { ...devices[0]!, device_id: '12', name: 'Tracker 12', group_id: null }]
    }
    trackingConfigured = true
    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => expect((await store.listPositions(missionId)).filter((fix) => fix.device_id === '12')
      .map((fix) => fix.timestamp)).toEqual([day('10:00:01')]), { timeout: 8_000 })
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    quiet.mockRestore()
  }, 25_000)

  it('shows someone chosen just after the clock moved back, before any correction', async () => {
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Start race' })
    vi.setSystemTime('2026-08-20T10:00:00.500Z')
    await store.selectMissionParticipants({ mission_id: mission.id, groups: [], devices: [{ traccar_device_id: '20' }], selected_by: 'Coordinator' })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    vi.setSystemTime(day('10:05:00'))
    await vi.waitFor(() => {
      const shown = useTrackingStore.getState().snapshot
      expect(shown.devices.map((device) => device.device_id)).toEqual(['20'])
      expect(shown.positions.map((position) => position.device_id)).toEqual(['20'])
    }, { timeout: 8_000 })
  }, 25_000)

  it('recovers exactly the missed positions of someone who joined an earlier group on the fast clock', async () => {
    reporting = ['12', '20']
    vi.setSystemTime(day('09:00:00'))
    await startApp()
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Late member' })
    await store.selectMissionParticipants({ mission_id: mission.id, devices: [], selected_by: 'Coordinator',
      groups: [{ traccar_group_id: '101', name: 'Team A', member_device_ids: ['20'] }] })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    vi.setSystemTime(day('11:00:00'))
    members = ['12', '20']
    await vi.waitFor(async () => expect((await store.listGroupMembershipEvents(mission.id)).map((event) => event.traccar_device_id)).toContain('12'), { timeout: 8_000 })
    vi.setSystemTime(day('10:15:00'))
    await checkClock()
    expect(useMissionClockStore.getState().problem).toMatchObject({ state: 'behind', people: {} })

    await expect(correctMissionStart(correction)).resolves.toBeNull()
    await vi.waitFor(async () => { await useMissionStore.getState().controller!.finishMission() }, { timeout: 8_000, interval: 200 })
    expect((await store.listPositions(mission.id)).filter((fix) => fix.device_id === '12').map((fix) => fix.timestamp).sort())
      .toEqual([day('10:00:01'), day('10:10:01')])
    expect(await store.getMission(mission.id)).toMatchObject({ start_time: day('09:00:00') })
  }, 25_000)
})
