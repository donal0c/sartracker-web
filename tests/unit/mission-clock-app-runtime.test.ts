import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import positionsFixture from '../fixtures/traccar-positions.json'
import { correctMissionStart, fetchPositionsAfterCorrection, TRACKING_RESTART_FAILED } from '../../src/features/mission/correct-mission-start'
import { recordMissionClock, useMissionClockStore } from '../../src/features/mission/mission-clock-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { applyAppRuntimeController, clearAppRuntimeControllerForTest } from '../../src/features/runtime/app-runtime-controller'
import { startAppRuntime } from '../../src/features/runtime/start-app-runtime'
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

const readFixes = (from: Date, to: Date) => FIXES.filter((fix) =>
  fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString())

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

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(day('11:00:00'))
  hold = null
  members = ['20']
  historyRequests.length = 0
  savedWindows.length = 0
  failMembershipReads = false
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
    getCurrentPositions: async () => FIXES.filter((fix) => fix.timestamp <= new Date().toISOString()).slice(-1),
    getBreadcrumbs: async (_deviceId: string, from: Date, to: Date) => {
      historyRequests.push(from.toISOString())
      const answer = readFixes(from, to)
      await hold
      return answer
    },
    getBreadcrumbsWithReport: async (_deviceId: string, from: Date, to: Date) => {
      historyRequests.push(from.toISOString())
      const accepted = readFixes(from, to)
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
      trackingCacheEnabled: false, trackingConfig: { baseUrl: 'http://synthetic.invalid', token: 'synthetic' },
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
})
