import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import positionsFixture from '../fixtures/traccar-positions.json'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { createPollingManager, type TrackingPollerClient } from '../../src/features/tracking/polling-manager'
import {
  startTrackingRuntime,
  type TrackingRuntimeMissionStore,
} from '../../src/features/tracking/start-tracking-runtime'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import type { TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// Audit B4, end to end: real SQLite store, tracking runtime and poller. Only
// Traccar is a stand-in, and it holds one fix every ten minutes of the lost hour.

type RealStore = TrackingRuntimeMissionStore & Required<Pick<MissionStore,
  | 'createMission' | 'selectMissionParticipants' | 'listMissionParticipants' | 'listGroupMembershipEvents'
  | 'listParticipantBackfillCheckpoints' | 'correctMissionStartTime'>> & { readonly close: () => void }

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

const TEMPLATE = normalizeTraccarPosition(positionsFixture[0]!, 'live')
const TRUE_START = '2026-08-20T10:00:00.000Z'
const FAST_START = '2026-08-20T11:00:00.000Z'
const HOUR_FIXES = [0, 10, 20, 30, 40, 50].map((minute) => ({
  ...TEMPLATE,
  id: `fix-${minute}`,
  device_id: '20',
  lat: 52 + minute / 10_000,
  lon: -9.7,
  timestamp: new Date(Date.parse(TRUE_START) + minute * 60_000 + 1_000).toISOString(),
  timestamp_source: 'fix' as const,
}))

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  useMissionStore.setState({ phase: 'idle', currentMission: null })
  vi.useRealTimers()
})

it('keeps the team visible while the clock is behind, then recovers every fix of the lost hour [audit B4]', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FAST_START)
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-clock-recovery-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const store = createElectronMissionStore({ userDataPath })
  cleanups.push(() => store.close())
  let mission = await store.createMission({ name: 'Fast clock' })
  await store.selectMissionParticipants({
    mission_id: mission.id, groups: [], devices: [{ traccar_device_id: '20' }], selected_by: 'Coordinator',
  })
  // Fifty-five minutes into the search, after the laptop clock was put right.
  vi.setSystemTime('2026-08-20T10:55:00.000Z')

  const now = () => new Date().toISOString()
  const readScope = async () => createParticipationScope({
    participants: await store.listMissionParticipants(mission.id),
    membershipEvents: await store.listGroupMembershipEvents(mission.id),
    backfillCheckpoints: await store.listParticipantBackfillCheckpoints(mission.id),
  })
  let scope = await readScope()
  const latest = HOUR_FIXES.at(-1)!
  const client: TrackingPollerClient = {
    authenticate: async () => undefined,
    getDevices: async () => [{
      device_id: '20', name: 'Tracker 20', status: 'online' as const, last_seen: latest.timestamp,
      unique_id: null, category: null,
    }],
    getCurrentPositions: async () => [latest],
    getBreadcrumbs: async (_deviceId: string, from: Date, to: Date) => HOUR_FIXES.filter((fix) =>
      fix.timestamp >= from.toISOString() && fix.timestamp <= to.toISOString()),
  }
  let shown: TrackingSnapshot | undefined
  const start = async () => {
    useMissionStore.setState({ phase: 'active', currentMission: mission })
    const stop = await startTrackingRuntime({
      config: { baseUrl: 'http://synthetic.invalid' },
      createClient: () => client as never,
      createPoller: (_client, hooks) => createPollingManager(client, {
        intervalMs: 50, minimumIntervalMs: 50, staleThresholdMs: 300_000, maxBackoffMs: 1_000,
        ...hooks,
        getPollingMode: () => 'active',
        getHistoryResetKey: () => mission.id,
        getInitialBreadcrumbFrom: () => new Date(mission.start_time),
        getParticipantDeviceIds: () => scope.historicalDeviceIdsThrough(now()),
        getParticipantHistoryStarts: (deviceIds, from, until) => Object.fromEntries(deviceIds.flatMap((id) => {
          const first = scope.firstEvidenceTimestampAtOrAfter(id, from.toISOString(), until.toISOString())
          return first === null ? [] : [[id, first]]
        })),
      }),
      cache: { read: async () => null, write: vi.fn() },
      missionStore: { ...store, getActiveMission: async () => mission },
      applySnapshot: (snapshot) => { shown = snapshot },
      applyStatus: vi.fn(),
      writeCache: false,
      missionModelEnabled: true,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      readParticipationScope: () => scope,
      readParticipationScopeMissionId: () => mission.id,
      readParticipationScopeStatus: () => 'ready',
      subscribeParticipationScope: () => () => undefined,
    })
    cleanups.push(async () => { await stop() })
    return stop
  }

  const stop = await start()
  await vi.waitFor(() => expect(shown?.positions.map((fix) => fix.id)).toEqual([latest.id]), { timeout: 5_000 })
  expect(await store.listPositions(mission.id)).toEqual([])
  await stop()

  mission = await store.correctMissionStartTime({
    mission_id: mission.id, start_time: TRUE_START, corrected_by: 'Coordinator',
  })
  scope = await readScope()
  await start()

  await vi.waitFor(async () => expect((await store.listPositions(mission.id)).map((fix) => fix.timestamp).sort())
    .toEqual(HOUR_FIXES.map((fix) => fix.timestamp)), { timeout: 5_000 })
  expect(shown?.positions.map((fix) => fix.id)).toEqual([latest.id])
}, 15_000)
