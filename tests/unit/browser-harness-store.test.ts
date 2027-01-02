import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { approveInBrowser } from './helpers/browser-admin-approval'
import { useAdminApprovalStore } from '../../src/features/admin-sign-off/admin-approval'
import { BROWSER_ADMIN_PASSPHRASE } from '../../src/features/browser-validation/browser-admin-access'
import { installBrowserHarnessApi } from '../../src/features/browser-validation/browser-harness-api'
import {
  browserAdminAccess,
  getBrowserHarnessStore,
  readBrowserHarnessState,
  resetBrowserHarnessStore,
} from '../../src/features/browser-validation/browser-harness-store'

const require = createRequire(import.meta.url)
const { encodeReplayObjectCursor, encodeReplayTrackCursor } = require('../../electron/mission-replay-query.cjs') as {
  readonly encodeReplayObjectCursor: (
    offset: number,
    input: {
      readonly missionId: string
      readonly selectedTime: string
      readonly trackLimit: number
      readonly objectLimit?: number
      readonly replayGeneration: number
      readonly timezone?: string
      readonly deviceIds?: readonly string[]
      readonly outingIds?: readonly string[]
    },
    eligibleObjectCount: number,
  ) => string
  readonly encodeReplayTrackCursor: (
    direction: 'after' | 'before',
    offset: number,
    row: {
      readonly effective_at: string
      readonly recorded_at: string
      readonly source_order: number
      readonly stable_order: string
    },
    replayGeneration: number,
    eligiblePositionCount: number,
    context: {
      readonly missionId: string
      readonly selectedTime: string
      readonly trackLimit: number
      readonly replayGeneration?: number
      readonly timezone?: string
      readonly deviceIds?: readonly string[]
      readonly outingIds?: readonly string[]
    },
    eligibleTrackCount: number,
  ) => string
}

/** Finalizes one browser-harness mission through the encrypted archive custody contract. */
async function finalizeBrowserHarnessMission(
  store: ReturnType<typeof getBrowserHarnessStore>,
  missionId: string,
) {
  const issuance = await store.issueMissionArchiveRecoveryCode(missionId)
  return store.finalizeMission(missionId, {
    operationId: issuance.operationId,
    passphrase: 'Harness archive passphrase 2026',
    recoveryCode: issuance.recoveryCode,
  })
}

describe('browser harness position persistence', () => {
  beforeEach(() => {
    resetBrowserHarnessStore()
  })

  afterEach(() => {
    vi.useRealTimers()
    delete window.__SARTRACKER_BROWSER_HARNESS__
    vi.restoreAllMocks()
  })

  it('changes history revisions on pause and participant removal without a new fix [DON-400]', async () => {
    const store = getBrowserHarnessStore()
    const { id } = await store.createMission({ name: 'History changes' })
    const [first] = await store.selectMissionParticipants({
      mission_id: id, groups: [], devices: [{ traccar_device_id: '20' }, { traccar_device_id: '21' }],
      selected_by: 'Operator',
    })
    const before = await store.readCoverageManifest(id)
    await store.pauseMission(id)
    const paused = await store.readCoverageManifest(id)
    expect(paused.chunks[0]!.contentRev).toBeGreaterThan(before.chunks[0]!.contentRev)
    await store.resumeMission(id)
    const resumed = await store.readCoverageManifest(id)
    expect(resumed.changeSeq).toBeGreaterThan(paused.changeSeq)
    await store.removeMissionParticipant({ mission_id: id, participant_id: first!.id, removed_by: 'Operator' })
    const removed = await store.readCoverageManifest(id)
    expect(removed.chunks.at(-1)!.contentRev).toBeGreaterThan(resumed.chunks.at(-1)!.contentRev)
  })

  it('mirrors adjacent backfill checkpoints when a participant reuses an effective time', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Harness participant re-add',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const [initial] = await store.selectMissionParticipants({
      mission_id: mission.id,
      groups: [],
      devices: [{ traccar_device_id: '20' }],
      selected_by: 'Coordinator A',
    })
    const [initialCheckpoint] = await store.listParticipantBackfillCheckpoints(mission.id)
    await store.upsertParticipantBackfillCheckpoint({
      mission_id: mission.id,
      traccar_device_id: '20',
      window_from: initialCheckpoint!.window_from,
      window_to: initialCheckpoint!.window_to,
      reconciled_until: initialCheckpoint!.window_to,
      completed: true,
    })
    vi.setSystemTime(new Date('2026-08-20T11:00:00.000Z'))
    await store.removeMissionParticipant({
      mission_id: mission.id,
      participant_id: initial!.id,
      removed_by: 'Coordinator A',
    })
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'))
    await store.addMissionParticipant({
      mission_id: mission.id,
      kind: 'device',
      ref: '20',
      effective_from: '2026-08-20T08:00:00.000Z',
      confirmed_by: 'Coordinator A',
    })

    await expect(store.listParticipantBackfillCheckpoints(mission.id)).resolves.toEqual([
      expect.objectContaining({
        window_from: '2026-08-20T08:00:00.000Z',
        window_to: '2026-08-20T10:00:00.000Z',
        completed: 1,
      }),
      expect.objectContaining({
        window_from: '2026-08-20T10:00:00.000Z',
        window_to: '2026-08-20T12:00:00.000Z',
        completed: 0,
      }),
    ])
    expect((await store.listMissionParticipants(mission.id))[1]).toMatchObject({
      backfill_completed: 0,
    })
  })

  it('persists a bulk tracking batch with one bounded storage write', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Bulk Browser Harness Mission',
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    setItem.mockClear()

    const positions = await store.addPositionsBulk({
      mission_id: mission.id,
      positions: Array.from({ length: 3 }, (_, index) => ({
        device_id: 'team-1',
        source_position_id: `source-${index + 1}`,
        lat: 52 + index / 10_000,
        lon: -9 - index / 10_000,
        timestamp: new Date(Date.UTC(2026, 6, 29, 20, 0, index)).toISOString(),
        data_origin: 'live' as const,
      })),
    })

    expect(positions).toHaveLength(3)
    expect(readBrowserHarnessState().positions).toHaveLength(3)
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it('applies the existing tracking retention cap to one large bulk batch', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Bulk Retention Mission',
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    setItem.mockClear()

    const positions = await store.addPositionsBulk({
      mission_id: mission.id,
      positions: Array.from({ length: 2_100 }, (_, index) => ({
        device_id: 'team-1',
        lat: 52 + index / 100_000,
        lon: -9 - index / 100_000,
        timestamp: new Date(Date.UTC(2026, 6, 29, 20, 0, index)).toISOString(),
        data_origin: 'live' as const,
      })),
    })

    const persistedState = readBrowserHarnessState()
    expect(positions).toHaveLength(2_100)
    expect(persistedState.positions).toHaveLength(2_000)
    expect(persistedState.positions[0]?.timestamp).toBe('2026-07-29T20:01:40.000Z')
    expect(persistedState.positions.at(-1)?.timestamp).toBe('2026-07-29T20:34:59.000Z')
    expect(
      persistedState.missionEvents.filter((event) => event.event_type === 'position_recorded'),
    ).toHaveLength(0)
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it('injects a tracking snapshot through the bulk persistence boundary', async () => {
    const store = getBrowserHarnessStore()
    await store.createMission({ name: 'Injected Browser Harness Mission' })
    installBrowserHarnessApi()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    setItem.mockClear()
    const positions = Array.from({ length: 3 }, (_, index) => ({
      id: `tracking-${index + 1}`,
      device_id: 'team-1',
      lat: 52 + index / 10_000,
      lon: -9 - index / 10_000,
      altitude: null,
      speed: null,
      battery: null,
      accuracy: null,
      timestamp: new Date(Date.UTC(2026, 6, 29, 20, 0, index)).toISOString(),
      source: 'traccar',
      data_origin: 'live' as const,
      cache_age_seconds: null,
      device_cache_stale: false,
    }))

    await window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices: [],
      positions: positions.slice(0, 1),
      breadcrumbs: positions.slice(1),
    })

    expect(readBrowserHarnessState().positions).toHaveLength(3)
    expect(setItem).toHaveBeenCalledTimes(1)
  })
})

describe('browser harness store', () => {
  let stopApproving = (): void => undefined

  beforeEach(() => {
    resetBrowserHarnessStore(false)
    window.sessionStorage.clear()
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    stopApproving()
    browserAdminAccess.setAdmins([])
  })

  it('persists devices and positions for the active mission', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Harness Mission' })

    await store.upsertDevice({
      mission_id: mission.id,
      device_id: 'alpha',
      name: 'Alpha Team',
      color: '#38bdf8',
      status: 'online',
      last_seen: '2026-04-10T12:00:00.000Z',
    })
    await store.addPosition({
      mission_id: mission.id,
      device_id: 'alpha',
      lat: 52,
      lon: -9.7,
      timestamp: '2026-04-10T12:00:00.000Z',
      data_origin: 'live',
    })
    await store.addPosition({
      mission_id: mission.id,
      device_id: 'alpha',
      lat: 52.0002,
      lon: -9.7003,
      timestamp: '2026-04-10T12:05:00.000Z',
      data_origin: 'live',
    })

    expect(await store.getActiveMission()).toMatchObject({ id: mission.id, status: 'active' })
    expect(await store.listDevices(mission.id)).toHaveLength(1)
    expect(await store.listPositions(mission.id)).toHaveLength(2)

    const persistedState = readBrowserHarnessState()
    expect(persistedState.currentMissionId).toBe(mission.id)
    expect(persistedState.devices).toHaveLength(1)
    expect(persistedState.positions).toHaveLength(2)
    expect(persistedState.missionEvents.map((event) => event.event_type)).toContain('mission_created')
    expect(persistedState.missionEvents.map((event) => event.event_type)).not.toContain(
      'position_recorded',
    )
  })

  it('mirrors the audited half-open outing lifecycle for browser validation', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Outing Harness',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const first = await store.createOuting({
      mission_id: mission.id,
      label: 'Outing 1',
      started_at: '2026-08-20T09:00:00.000Z',
    })
    await store.endOuting({
      mission_id: mission.id,
      outing_id: first.id,
      ended_at: '2026-08-20T11:00:00.000Z',
    })
    await store.createOuting({
      mission_id: mission.id,
      label: 'Outing 2',
      started_at: '2026-08-20T11:00:00.000Z',
    })
    await store.addPosition({
      mission_id: mission.id,
      device_id: 'team-1',
      lat: 52,
      lon: -9,
      timestamp: '2026-08-20T11:00:00.000Z',
    })
    await store.addPosition({
      mission_id: mission.id,
      device_id: 'team-1',
      lat: 52,
      lon: -9,
      timestamp: '2026-08-20T08:30:00.000Z',
    })

    await expect(store.listOutings(mission.id)).resolves.toHaveLength(2)
    await expect(store.readOutingFixSummary({ missionId: mission.id })).resolves.toMatchObject({
      outings: [
        { outing_id: first.id, accepted_fix_count: 0 },
        { accepted_fix_count: 1 },
      ],
      unassigned_accepted_fix_count: 1,
      total_accepted_fix_count: 2,
    })
    expect(readBrowserHarnessState().missionEvents.map((event) => event.event_type)).toEqual(
      expect.arrayContaining(['outing_started', 'outing_ended']),
    )
  })

  it('returns one bounded Mission Review audit page with the exact breadcrumb count', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Review Mission' })
    await store.addPosition({
      mission_id: mission.id,
      device_id: 'alpha',
      lat: 52,
      lon: -9.7,
      timestamp: '2026-08-22T18:00:00.000Z',
      data_origin: 'live',
    })

    await expect(store.readMissionReview({
      missionId: mission.id,
      includeTelemetry: false,
      auditLimit: 1,
    })).resolves.toEqual({
      auditEvents: [expect.objectContaining({ event_type: 'mission_created' })],
      breadcrumbCount: 1,
    })
  })

  it('caps browser-only tracking persistence so large breadcrumb imports do not exceed session storage', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Large Tracking Mission' })

    for (let index = 0; index < 2_100; index += 1) {
      await store.addPosition({
        mission_id: mission.id,
        device_id: 'alpha',
        lat: 52 + index / 100_000,
        lon: -9.7 - index / 100_000,
        timestamp: new Date(Date.UTC(2026, 4, 15, 6, 0, index)).toISOString(),
        data_origin: 'live',
      })
    }

    const persistedState = readBrowserHarnessState()
    const recordedPositionEvents = persistedState.missionEvents.filter(
      (event) => event.event_type === 'position_recorded',
    )

    expect(persistedState.positions).toHaveLength(2_000)
    expect(recordedPositionEvents).toHaveLength(0)
    expect(persistedState.positions[0]?.timestamp).toBe('2026-05-15T06:01:40.000Z')
    expect(persistedState.positions.at(-1)?.timestamp).toBe('2026-05-15T06:34:59.000Z')
  }, 30_000)

  it('change-gates browser-harness device events while preserving last_seen [DON-245]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Device Change Gate Mission' })
    const baseDevice = {
      mission_id: mission.id,
      device_id: 'alpha',
      name: 'Alpha Team',
      color: '#38bdf8',
      status: 'online',
    }

    await store.upsertDevice({ ...baseDevice, last_seen: '2026-07-10T12:00:00.000Z' })
    const lastSeenOnly = await store.upsertDevice({
      ...baseDevice,
      last_seen: '2026-07-10T12:00:05.000Z',
    })
    await store.upsertDevice({
      ...baseDevice,
      status: 'offline',
      last_seen: '2026-07-10T12:00:10.000Z',
    })

    expect(lastSeenOnly.last_seen).toBe('2026-07-10T12:00:05.000Z')
    const eventTypes = (await store.listMissionEvents(mission.id)).map(
      (event) => event.event_type,
    )
    expect(eventTypes.filter((type) => type === 'device_created')).toHaveLength(1)
    expect(eventTypes.filter((type) => type === 'device_updated')).toHaveLength(1)
  })

  it('mirrors participant selection, membership changes, and resumable backfill [DON-271]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Participant Harness Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const participants = await store.selectMissionParticipants({
      mission_id: mission.id,
      groups: [{
        traccar_group_id: '101', name: 'Kerry MRT', member_device_ids: ['11'],
      }],
      devices: [{ traccar_device_id: '20' }],
      selected_by: 'Coordinator A',
    })
    const teamId = participants.find((participant) => participant.kind === 'group')?.mission_team_id
    expect(teamId).toBeTruthy()
    expect((await store.listMissionParticipants(mission.id))
      .find((participant) => participant.kind === 'group')).toMatchObject({
        backfill_member_count: 1,
        backfill_completed_count: 0,
      })
    await store.recordGroupMembershipEvents({
      mission_id: mission.id,
      events: [{
        mission_team_id: teamId ?? '', traccar_device_id: '12',
        change: 'member', observed_at: '2026-08-20T09:00:00.000Z',
      }],
    })
    const directCheckpoint = (await store.listParticipantBackfillCheckpoints(mission.id))
      .find((checkpoint) => checkpoint.traccar_device_id === '20')!
    await store.upsertParticipantBackfillCheckpoint({
      mission_id: mission.id,
      traccar_device_id: '20',
      window_from: directCheckpoint.window_from,
      window_to: directCheckpoint.window_to,
      reconciled_until: directCheckpoint.window_to,
      completed: true,
    })

    await expect(store.listMissionParticipants(mission.id)).resolves.toHaveLength(2)
    await expect(store.listGroupMembershipEvents(mission.id, teamId)).resolves.toEqual([
      expect.objectContaining({ traccar_device_id: '11', sequence: 1 }),
      expect.objectContaining({ traccar_device_id: '12', sequence: 2 }),
    ])
    await expect(store.listParticipantBackfillCheckpoints(mission.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ traccar_device_id: '11' }),
        expect.objectContaining({ traccar_device_id: '20', completed: 1 }),
      ]),
    )

    await expect(store.upsertParticipantBackfillCheckpoint({
      mission_id: mission.id,
      traccar_device_id: '20',
      window_from: directCheckpoint.window_from,
      window_to: directCheckpoint.window_to,
      reconciled_until: directCheckpoint.window_from,
      completed: false,
    })).rejects.toThrow(/completion.*irreversible|cursor.*decrease/i)
  })

  it('mirrors direct-device backfill status, coverage claim, and finish fences', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Browser backfill finish fence',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    await store.selectMissionParticipants({
      mission_id: mission.id,
      groups: [],
      devices: [{ traccar_device_id: '20' }],
      selected_by: 'Coordinator A',
    })

    await expect(store.listMissionParticipants(mission.id)).resolves.toEqual([
      expect.objectContaining({
        kind: 'device', traccar_device_id: '20', backfill_completed: 0,
      }),
    ])
    await store.readCoverageManifest(mission.id)
    await expect(store.readCoverageClaim({ missionId: mission.id, selectedKeys: [] }))
      .resolves.toMatchObject({
        databaseReady: false,
        blockers: expect.arrayContaining(['backfill_incomplete']),
      })
    await expect(store.finishMission(mission.id)).rejects.toThrow(
      /history backfill.*incomplete|complete.*history backfill/i,
    )
    await expect(store.listMissions()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: mission.id, status: 'active' })]),
    )
    const [checkpoint] = await store.listParticipantBackfillCheckpoints(mission.id)
    await store.upsertParticipantBackfillCheckpoint({
      mission_id: mission.id,
      traccar_device_id: checkpoint!.traccar_device_id,
      window_from: checkpoint!.window_from,
      window_to: checkpoint!.window_to,
      reconciled_until: checkpoint!.window_to,
      completed: true,
    })

    await expect(store.readCoverageClaim({ missionId: mission.id, selectedKeys: [] }))
      .resolves.toMatchObject({ databaseReady: true, blockers: [] })
    await expect(store.finishMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
  })

  it('mirrors the active participant uniqueness backstops [DON-271]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Participant Uniqueness Harness Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })

    await expect(store.selectMissionParticipants({
      mission_id: mission.id,
      groups: [{
        traccar_group_id: '101', name: 'Kerry MRT', member_device_ids: ['11'],
      }],
      devices: [{ traccar_device_id: '11' }],
      selected_by: 'Coordinator A',
    })).rejects.toThrow(/device.*group|covered.*group|select.*once/i)
    await expect(store.listMissionParticipants(mission.id)).resolves.toEqual([])

    const directSelection = {
      mission_id: mission.id,
      groups: [],
      devices: [{ traccar_device_id: '20' }],
      selected_by: 'Coordinator A',
    }
    await store.selectMissionParticipants(directSelection)
    const [directParticipant] = await store.listMissionParticipants(mission.id)
    await expect(store.selectMissionParticipants(directSelection)).rejects.toThrow(/already active/i)
    await expect(store.listMissionParticipants(mission.id)).resolves.toHaveLength(1)

    const [checkpoint] = await store.listParticipantBackfillCheckpoints(mission.id)
    await store.upsertParticipantBackfillCheckpoint({
      mission_id: mission.id,
      traccar_device_id: checkpoint!.traccar_device_id,
      window_from: checkpoint!.window_from,
      window_to: checkpoint!.window_to,
      reconciled_until: checkpoint!.window_to,
      completed: true,
    })
    await store.finishMission(mission.id)
    await expect(store.removeMissionParticipant({
      mission_id: mission.id,
      participant_id: directParticipant!.id,
      removed_by: 'Coordinator A',
    })).rejects.toThrow(/finished.*read-only|finished mission/i)
    const groupMission = await store.createMission({
      name: 'Group-covered Harness Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    await store.selectMissionParticipants({
      mission_id: groupMission.id,
      groups: [{
        traccar_group_id: '101', name: 'Kerry MRT', member_device_ids: ['11'],
      }],
      devices: [],
      selected_by: 'Coordinator A',
    })
    await expect(store.addMissionParticipant({
      mission_id: groupMission.id,
      kind: 'device', ref: '11', confirmed_by: 'Coordinator A',
    })).rejects.toThrow(/active.*group|covered.*group/i)

    for (const checkpoint of await store.listParticipantBackfillCheckpoints(groupMission.id)) {
      await store.upsertParticipantBackfillCheckpoint({
        mission_id: checkpoint.mission_id,
        traccar_device_id: checkpoint.traccar_device_id,
        window_from: checkpoint.window_from,
        window_to: checkpoint.window_to,
        reconciled_until: checkpoint.window_to,
        completed: true,
      })
    }
    await store.finishMission(groupMission.id)
    const directBeforeGroupMission = await store.createMission({
      name: 'Direct-before-group Harness Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    await store.selectMissionParticipants({
      mission_id: directBeforeGroupMission.id,
      groups: [],
      devices: [{ traccar_device_id: '11' }],
      selected_by: 'Coordinator A',
    })
    await expect(store.addMissionParticipant({
      mission_id: directBeforeGroupMission.id,
      kind: 'group',
      ref: {
        traccar_group_id: '101',
        name: 'Kerry MRT',
        member_device_ids: ['11'],
      },
      confirmed_by: 'Coordinator A',
    })).rejects.toThrow(/covers.*active.*individual|individual.*active.*group/i)
    await expect(store.listGroupMembershipEvents(directBeforeGroupMission.id)).resolves.toEqual([])
  })

  it('finalizes a mission and unlocks it only after two admins approve', async () => {
    window.localStorage.setItem(
      'sartracker:browser-settings',
      JSON.stringify({
        missionDefaults: {
          adminRoster: ['Ops Lead'],
        },
      }),
    )

    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Governance Mission' })
    await store.finishMission(mission.id)

    const finalized = await finalizeBrowserHarnessMission(store, mission.id)
    expect(finalized.mission.status).toBe('finalized')
    expect(finalized.archive.archive_path).toMatch(/\.sararch$/u)
    expect(finalized.archive.archive_path).not.toMatch(/\.zip$/u)

    await expect(
      store.upsertMarker({
        mission_id: mission.id,
        type: 'clue',
        name: 'Blocked Marker',
        lat: 52,
        lon: -9.7,
        irish_grid_e: 496584,
        irish_grid_n: 591256,
        display_order: 1,
      }),
    ).rejects.toThrow(/Cannot write data to finished mission .* resume the mission or unlock it first/)

    // Being on the roster is no longer enough.
    const reason = 'Need to correct mission notes'
    await expect(store.unlockFinalizedMission({ mission_id: mission.id, reason })).rejects.toThrow(/two are not set up/)
    expect(readBrowserHarnessState().missions[0]?.status).toBe('finalized')

    stopApproving = approveInBrowser('Ops Lead', 'Second Admin')
    const unlocked = await store.unlockFinalizedMission({
      mission_id: mission.id,
      reason: 'Need to correct mission notes',
    })
    expect(unlocked.status).toBe('finished')
    expect(await store.listMissionEvents(mission.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_type: 'mission_finalized' }),
        expect.objectContaining({
          event_type: 'mission_unlocked',
          details_json: expect.stringMatching(/"two_admins".*Ops Lead.*Second Admin/u),
        }),
      ]),
    )
  })

  it('requires one-use typed-back recovery custody before sealing a browser archive', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T08:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Typed-back Custody Mission' })
    await store.finishMission(mission.id)

    const rejectedIssuance = await store.issueMissionArchiveRecoveryCode(mission.id)
    expect(rejectedIssuance).toEqual({
      operationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      ),
      recoveryCode: expect.stringMatching(
        /^[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){7}$/u,
      ),
      expiresAt: '2026-08-30T08:10:00.000Z',
    })
    expect(window.sessionStorage.getItem('sartracker:browser-harness')).not.toContain(
      rejectedIssuance.recoveryCode,
    )

    await expect(store.finalizeMission(mission.id, {
      operationId: rejectedIssuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: '00000-00000-00000-00000-00000-00000-00000-00000',
    })).rejects.toThrow(/recovery-code confirmation is no longer valid/iu)
    await expect(store.finalizeMission(mission.id, {
      operationId: rejectedIssuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: rejectedIssuance.recoveryCode,
    })).rejects.toMatchObject({
      code: 'ARCHIVE_RECOVERY_ISSUANCE_INVALID',
      message: expect.stringMatching(/recovery-code confirmation is no longer valid/iu),
    })

    const acceptedIssuance = await store.issueMissionArchiveRecoveryCode(mission.id)
    await expect(store.finalizeMission(mission.id, {
      operationId: acceptedIssuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: acceptedIssuance.recoveryCode,
    })).resolves.toMatchObject({ mission: { status: 'finalized' } })
  })

  it('invalidates the prior mission issuance and treats the exact expiry instant as expired', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T08:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Bounded Issuance Mission' })
    await store.finishMission(mission.id)

    const superseded = await store.issueMissionArchiveRecoveryCode(mission.id)
    const expiring = await store.issueMissionArchiveRecoveryCode(mission.id)
    await expect(store.finalizeMission(mission.id, {
      operationId: superseded.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: superseded.recoveryCode,
    })).rejects.toThrow(/recovery-code confirmation is no longer valid/iu)

    vi.setSystemTime(new Date(expiring.expiresAt))
    await expect(store.finalizeMission(mission.id, {
      operationId: expiring.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: expiring.recoveryCode,
    })).rejects.toThrow(/recovery-code confirmation is no longer valid/iu)

    const fresh = await store.issueMissionArchiveRecoveryCode(mission.id)
    await expect(store.finalizeMission(mission.id, {
      operationId: fresh.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: fresh.recoveryCode,
    })).resolves.toMatchObject({ mission: { status: 'finalized' } })
  })

  it('mirrors sealed and verified SARARCH2 archive lifecycle operations in browser validation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T09:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'SARARCH2 Harness Mission' })
    await store.finishMission(mission.id)
    const issuance = await store.issueMissionArchiveRecoveryCode(mission.id)

    const result = await store.finalizeMission(mission.id, {
      operationId: issuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: issuance.recoveryCode,
    })
    expect(result.archive).toEqual({
      id: `archive-${issuance.operationId}`,
      mission_id: mission.id,
      protected_finalization_epoch: null,
      archive_kind: 'finalized',
      container_version: 2,
      archive_path: `/tmp/browser-harness/archives/${mission.id}-${issuance.operationId}.sararch`,
      ciphertext_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      size_bytes: expect.any(Number),
      created_at: '2026-08-30T09:00:00.000Z',
      verified_at: '2026-08-30T09:00:00.000Z',
      previous_archive_id: null,
      previous_archive_sha256: null,
      revision_sequence: 1,
      revision_count: 1,
      supplement_authority: null,
      supplement_reason: null,
      supplement_created_at: null,
      status: 'verified',
      availability: 'present',
      availability_reason: null,
      slots: [
        { slotId: 'passphrase-v1', slotType: 'passphrase' },
        { slotId: 'recovery-v1', slotType: 'recovery' },
      ],
      last_non_machine_unwrap_at: '2026-08-30T09:00:00.000Z',
    })
    expect(result.archive.size_bytes).toBeGreaterThan(0)
    expect(result.archive.archive_path).not.toContain('.zip')
    await expect(store.listMissionArchives(mission.id)).resolves.toEqual([result.archive])

    const sealedRetryFixture = await store.prepareArchiveVerificationRetryFixture(
      result.archive.id,
    )
    expect(sealedRetryFixture).toMatchObject({
      id: result.archive.id,
      status: 'sealed',
      verified_at: null,
      last_non_machine_unwrap_at: null,
    })
    await expect(store.listMissionArchives(mission.id)).resolves.toEqual([
      expect.objectContaining({ id: result.archive.id, status: 'sealed', verified_at: null }),
    ])

    vi.setSystemTime(new Date('2026-08-30T09:05:00.000Z'))
    await expect(store.verifyMissionArchive({
      archiveId: result.archive.id,
      operationId: '22222222-2222-4222-8222-222222222222',
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: issuance.recoveryCode,
    })).resolves.toMatchObject({
      id: result.archive.id,
      status: 'verified',
      verified_at: '2026-08-30T09:05:00.000Z',
      last_non_machine_unwrap_at: '2026-08-30T09:05:00.000Z',
    })

    expect((await store.listMissionEvents(mission.id)).map((event) => event.event_type)).toEqual(
      expect.arrayContaining([
        'mission_finalize_requested',
        'mission_archive_sealed_v2',
        'mission_finalized',
        'mission_archive_verified_v2',
      ]),
    )
    const archiveLifecycleEvents = (await store.listMissionEvents(mission.id))
      .map((event) => event.event_type)
      .filter((eventType) => eventType.startsWith('mission_archive_'))
    expect(archiveLifecycleEvents).toEqual([
      'mission_archive_sealed_v2',
      'mission_archive_verified_v2',
    ])

    const cancellableMission = await store.createMission({ name: 'Cancelled Custody Mission' })
    await store.finishMission(cancellableMission.id)
    const cancellable = await store.issueMissionArchiveRecoveryCode(cancellableMission.id)
    await expect(store.cancelMissionArchiveOperation(cancellable.operationId)).resolves.toBe(true)
    await expect(store.cancelMissionArchiveOperation(cancellable.operationId)).resolves.toBe(false)
    await expect(store.finalizeMission(cancellableMission.id, {
      operationId: cancellable.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: cancellable.recoveryCode,
    })).rejects.toThrow(/recovery-code confirmation is no longer valid/iu)
  })

  it('mirrors cleanup eligibility and archived timeline state as UI-only browser evidence', async () => {
    window.localStorage.setItem(
      'sartracker:browser-settings',
      JSON.stringify({ missionDefaults: { adminRoster: ['Ops Lead'] } }),
    )
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Browser Cleanup Mission' })
    await store.finishMission(mission.id)
    const finalized = await finalizeBrowserHarnessMission(store, mission.id)

    await expect(store.getMissionCleanupEligibility({
      missionId: mission.id,
      archiveId: finalized.archive.id,
    })).resolves.toEqual({
      eligible: false,
      startableWithCredential: true,
      preview: { missionId: mission.id, totalRows: expect.any(Number), tables: expect.any(Array) },
      blockers: ['fresh_non_machine_unlock_required'],
      storageState: 'live',
    })
    await expect(store.startMissionCleanup({
      missionId: mission.id,
      archiveId: finalized.archive.id,
      operationId: '33333333-3333-4333-8333-333333333333',
      slotType: 'passphrase',
      secret: 'wrong browser credential 2026',
      confirmation: mission.name,
    })).rejects.toMatchObject({
      code: 'ARCHIVE_CLEANUP_WRONG_KEY',
      message: expect.stringMatching(/credential/iu),
    })
    await expect(store.startMissionCleanup({
      missionId: mission.id,
      archiveId: finalized.archive.id,
      operationId: '44444444-4444-4444-8444-444444444444',
      slotType: 'passphrase',
      secret: 'Harness archive passphrase 2026',
      confirmation: mission.name,
    })).resolves.toMatchObject({
      missionId: mission.id,
      archiveId: finalized.archive.id,
      state: 'completed',
      storageState: 'archived',
      movedRows: expect.any(Number),
    })
    await expect(store.listMissions()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: mission.id, storage_state: 'archived' }),
    ]))
    await expect(store.listMissionArchives(mission.id)).resolves.toHaveLength(1)
    await expect(store.unlockFinalizedMission({
      mission_id: mission.id,
      reason: 'Archived missions must stay read-only.',
    })).rejects.toThrow(/archived.*read-only|read-only.*archived/iu)

    resetBrowserHarnessStore(false)
    await expect(getBrowserHarnessStore().listMissions()).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: mission.id, storage_state: 'archived' }),
    ]))
  })

  it('retains immutable per-revision browser snapshots and chains correction archives', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-30T09:00:00.000Z'))
    window.localStorage.setItem(
      'sartracker:browser-settings',
      JSON.stringify({ missionDefaults: { adminRoster: ['Duty Admin'] } }),
    )
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Browser Correction Chain Mission' })
    await store.finishMission(mission.id)
    const firstIssuance = await store.issueMissionArchiveRecoveryCode(mission.id)
    const first = await store.finalizeMission(mission.id, {
      operationId: firstIssuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: firstIssuance.recoveryCode,
    })
    const firstSnapshot = await store.readMissionArchiveSnapshot?.(first.archive.id)
    expect(firstSnapshot?.missionEvents.map((event) => event.event_type)).toContain('mission_finalized')

    vi.setSystemTime(new Date('2026-08-30T10:00:00.000Z'))
    stopApproving = approveInBrowser('Duty Admin', 'Second Admin')
    await expect(store.unlockFinalizedMission({
      mission_id: mission.id,
      reason: 'Correct the synthetic browser mission.',
    })).resolves.toMatchObject({ status: 'finished' })
    vi.setSystemTime(new Date('2026-08-30T11:00:00.000Z'))
    const secondIssuance = await store.issueMissionArchiveRecoveryCode(mission.id)
    const second = await store.finalizeMission(mission.id, {
      operationId: secondIssuance.operationId,
      passphrase: 'Harness archive passphrase 2026',
      recoveryCode: secondIssuance.recoveryCode,
    })

    expect(second.archive).toMatchObject({
      previous_archive_id: first.archive.id,
      previous_archive_sha256: first.archive.ciphertext_sha256,
      revision_sequence: 2,
      revision_count: 2,
      supplement_authority: 'Duty Admin',
      supplement_reason: 'Correct the synthetic browser mission.',
      supplement_created_at: '2026-08-30T11:00:00.000Z',
    })
    await expect(store.listMissionArchives(mission.id)).resolves.toEqual([
      expect.objectContaining({
        id: first.archive.id,
        status: 'superseded',
        revision_sequence: 1,
        revision_count: 2,
      }),
      expect.objectContaining({
        id: second.archive.id,
        status: 'verified',
        revision_sequence: 2,
        revision_count: 2,
      }),
    ])
    expect(firstSnapshot?.missionEvents.some((event) => {
      if (event.event_type !== 'mission_archive_verified_v2') return false
      return JSON.parse(event.details_json ?? '{}').archive_id === second.archive.id
    })).toBe(false)
    const secondSnapshot = await store.readMissionArchiveSnapshot?.(second.archive.id)
    expect(secondSnapshot?.missionEvents.filter((event) => event.event_type === 'mission_finalized'))
      .toHaveLength(2)

    const persistedState = readBrowserHarnessState()
    window.sessionStorage.setItem('sartracker:browser-harness', JSON.stringify({
      ...persistedState,
      missionArchives: persistedState.missionArchives.map((archive) =>
        archive.id === first.archive.id ? { ...archive, status: 'verified' } : archive),
    }))
    resetBrowserHarnessStore(false)
    const reloadedStore = getBrowserHarnessStore()
    await reloadedStore.startMissionCleanup({
      missionId: mission.id,
      archiveId: second.archive.id,
      operationId: '33333333-3333-4333-8333-333333333333',
      slotType: 'passphrase',
      secret: 'Harness archive passphrase 2026',
      confirmation: mission.name,
    })
    await expect(reloadedStore.restoreMissionForCorrection({
      mission_id: mission.id,
      archiveId: first.archive.id,
      operationId: '44444444-4444-4444-8444-444444444444',
      sessionId: '55555555-5555-4555-8555-555555555555',
      reason: 'A stale predecessor must not authorize correction.',
    })).rejects.toThrow(/current correction predecessor/iu)
  })

  it('needs two fresh approvals each time a GPX track moves in a reopened search [DON-220]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Reopened search' })
    const first = await store.createOuting({ mission_id: mission.id, label: 'Day 1' })
    const track = await store.upsertGpxImport({
      mission_id: mission.id, source_path: '/synthetic/route.gpx', file_name: 'route.gpx', display_name: 'Route',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
    })
    await store.finishMission(mission.id)
    await finalizeBrowserHarnessMission(store, mission.id)
    browserAdminAccess.setAdmins(['Ops Lead', 'Duty Admin'])
    /** Runs one change and has both admins approve it, or fails if nobody was asked. */
    const approved = async <T>(change: () => Promise<T>): Promise<T> => {
      let asked = false
      const result = change().then((value) => { if (!asked) throw new Error('Nobody was asked.'); return value })
      await Promise.race([vi.waitFor(() => expect(useAdminApprovalStore.getState().open).not.toBeNull()), result])
      asked = true
      const { approvalId, settle } = useAdminApprovalStore.getState().open!
      for (const adminId of ['admin-1', 'admin-2']) {
        expect(await browserAdminAccess.port({ action: 'approve', approvalId, adminId, passphrase: BROWSER_ADMIN_PASSPHRASE, reason: 'Synthetic.' })).toMatchObject({ code: 'done' })
      }
      settle(null)
      return result
    }
    await approved(() => store.unlockFinalizedMission({ mission_id: mission.id, reason: 'Synthetic.' }))
    const move = (revision: number) => store.assignGpxImportToOuting({
      import_id: track.id, outing_id: first.id, expected_source_path: track.source_path, expected_revision_sequence: revision,
    })
    await approved(() => move(1))
    await approved(() => move(2))
    const approvals = (await store.listMissionEvents(mission.id)).filter((event) => event.event_type === 'closed_edit_approved')
    expect(approvals).toHaveLength(2)
  })

  it('forgets a cancelled approval to add an admin, as the desktop app does [DON-220]', async () => {
    const { port } = browserAdminAccess
    browserAdminAccess.setAdmins(['Ops Lead', 'Duty Admin'])
    const ask = async () => (await port({ action: 'askToAdd', adminName: 'Third' })).approval!
    const first = await ask()
    for (const adminId of ['admin-1', 'admin-2']) await port({ action: 'approve', approvalId: first.approvalId, adminId, passphrase: BROWSER_ADMIN_PASSPHRASE, reason: '' })
    await port({ action: 'cancel' })
    expect((await port({ action: 'beginEnrolment', adminName: 'Third', passphrase: 'x' })).code).toBe('not_allowed')
    expect(await ask()).toMatchObject({ approvedBy: [] })
    expect((await port({ action: 'askToAdd', adminName: 'ops lead' })).code).toBe('exists')
  })

  it('keeps a browser evidence gap critical while allowing audited closure [DON-276]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Evidence Gap Mission' })
    await store.recordIngestEvidenceLoss({
      mission_id: mission.id,
      reason: 'renderer_pending_evidence_lost',
    })
    await store.finishMission(mission.id)

    await expect(finalizeBrowserHarnessMission(store, mission.id)).rejects.toThrow(/evidence health/iu)
    const input = { mission_id: mission.id, reason: 'Known runtime loss reviewed.' }
    browserAdminAccess.setAdmins([])
    await expect(store.acknowledgeIngestEvidenceLoss(input)).rejects.toThrow(/One admin must sign/u)
    browserAdminAccess.setAdmins(['Ops Lead'])
    const signing = store.acknowledgeIngestEvidenceLoss(input)
    await vi.waitFor(() => expect(useAdminApprovalStore.getState().open).not.toBeNull())
    const { approvalId, settle } = useAdminApprovalStore.getState().open!
    await expect(browserAdminAccess.port({ action: 'approve', approvalId, adminId: 'admin-1', passphrase: BROWSER_ADMIN_PASSPHRASE, reason: '' }))
      .resolves.toMatchObject({ code: 'done', approval: { needed: 1 } })
    settle(null)
    await expect(signing).resolves.toMatchObject({
      state: 'critical',
      acknowledgedLoss: { adminName: 'Ops Lead' },
    })
    await expect(finalizeBrowserHarnessMission(store, mission.id)).resolves.toMatchObject({
      mission: { status: 'finalized' },
    })
    await expect(store.getIngestEvidenceHealth(mission.id)).resolves.toMatchObject({
      state: 'critical',
      reason: 'renderer_pending_evidence_lost',
    })
  })

  it('keeps a retained evidence gap in the browser coverage claim after reload [DON-276]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Reloaded Evidence Gap Mission' })
    await store.recordIngestEvidenceLoss({
      mission_id: mission.id,
      reason: 'renderer_pending_evidence_lost',
    })

    resetBrowserHarnessStore(false)
    const restoredStore = getBrowserHarnessStore()

    await expect(restoredStore.readCoverageClaim({
      missionId: mission.id,
      selectedKeys: [],
    })).resolves.toMatchObject({
      databaseReady: false,
      blockers: expect.arrayContaining(['ingest_health_degraded']),
    })
  })

  it('records opened paths for review workflows', async () => {
    const store = getBrowserHarnessStore()

    await store.openExternalPath('/tmp/review-archive.zip')

    expect(readBrowserHarnessState().openedPaths).toEqual(['/tmp/review-archive.zip'])
  })

  it('marks a same-content file as a duplicate only on its receipt [DON-533]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'GPX duplicate' })
    const input = {
      mission_id: mission.id, source_path: '/ridge.gpx', file_name: 'ridge.gpx', display_name: 'Ridge',
      geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-9,53]]]}',
      content_sha256: 'a'.repeat(64),
    }
    const first = await store.upsertGpxImport(input)
    const receipt = await store.upsertGpxImport({ ...input, source_path: '/copy.gpx', file_name: 'copy.gpx' })
    expect(receipt).toMatchObject({ id: first.id, duplicate: true })
    const page = await store.listGpxImportPage({ missionId: mission.id, limit: 25 })
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]).not.toHaveProperty('duplicate')
  })

  it('keeps the saved GPX colour when a replacement comes from outside the listed page [DON-533]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'GPX colours' })
    const input = {
      mission_id: mission.id, source_path: '/ridge.gpx', file_name: 'ridge.gpx', display_name: 'Ridge',
      geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-9,53]]]}',
    }
    await store.upsertGpxImport({ ...input, content_sha256: 'a'.repeat(64), metadata_json: '{"color":"#123456"}' })
    const changed = await store.upsertGpxImport({ ...input, content_sha256: 'b'.repeat(64),
      metadata_json: '{"color":"#FF0000","positionGapCount":1}' })
    expect(JSON.parse(changed.metadata_json!)).toEqual({ color: '#123456', positionGapCount: 1 })
  })

  it('reports the gaps from the selected GPX revision after a replacement [DON-527]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-10T12:00:00Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'GPX revision' })
    const input = {
      mission_id: mission.id, source_path: '/ridge.gpx', file_name: 'ridge.gpx', display_name: 'Ridge',
      geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-9,53]]]}',
      points: [52, 53].map((lat, index) => ({ segment_index: 0, point_index: index, lat, lon: -9,
        timestamp: '2026-09-10T10:00:00Z', elevation: null, track_name: null })),
    }
    await store.upsertGpxImport({ ...input, content_sha256: 'a'.repeat(64), metadata_json: '{"positionGapCount":1}' })
    vi.setSystemTime(new Date('2026-09-10T12:05:00Z'))
    await store.upsertGpxImport({ ...input, content_sha256: 'b'.repeat(64), metadata_json: '{"positionGapCount":0}' })
    vi.setSystemTime(new Date('2026-09-10T12:10:00Z'))
    await store.upsertGpxImport({ ...input, content_sha256: 'c'.repeat(64), metadata_json: '{"positionGapCount":1}' })
    for (const [selectedTime, warning] of [['2026-09-10T12:02:00Z', true], ['2026-09-10T12:06:00Z', false]] as const) {
      const replay = await store.readMissionReplay({ missionId: mission.id, selectedTime, trackLimit: 100 })
      expect(replay.tracks).toHaveLength(2)
      expect(replay.limitations.some(item => item.code === 'gpx_position_gap')).toBe(warning)
    }
  })

  it('persists GPX imports and audit events for the active mission', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'GPX Mission' })

    await store.upsertGpxImport({
      mission_id: mission.id,
      source_path: '/tracks/alpha.gpx',
      file_name: 'alpha.gpx',
      display_name: 'Alpha Track',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      metadata_json: '{"trackCount":1,"pointCount":2}',
    })

    expect(await store.listGpxImports(mission.id)).toEqual([
      expect.objectContaining({
        source_path: '/tracks/alpha.gpx',
        display_name: 'Alpha Track',
      }),
    ])

    expect(readBrowserHarnessState().missionEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_type: 'gpx_import_created' }),
      ]),
    )
  })

  it('rejects future replay time with the packaged-store contract [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Future Replay Mission' })

    await expect(store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T10:00:00.001Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
    })).rejects.toThrow('Mission replay selected time cannot be in the future.')
  })

  it('reconstructs browser replay lifecycle state from transition provenance [DON-278]', async () => {
    vi.useFakeTimers()
    window.localStorage.setItem(
      'sartracker:browser-settings',
      JSON.stringify({ missionDefaults: { adminRoster: ['Ops Lead'] } }),
    )
    const store = getBrowserHarnessStore()

    vi.setSystemTime(new Date('2026-08-20T08:00:00.000Z'))
    const mission = await store.createMission({
      name: 'Lifecycle Replay Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const readLifecycle = async () => (await store.readMissionReplay({
      missionId: mission.id,
      selectedTime: new Date().toISOString(),
      timezone: 'Europe/Dublin',
      trackLimit: 100,
    })).missionLifecycle

    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'active', event_type: 'mission_created',
    })
    vi.setSystemTime(new Date('2026-08-20T09:00:00.000Z'))
    await store.pauseMission(mission.id)
    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'paused', event_type: 'mission_paused',
    })
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    await store.resumeMission(mission.id)
    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'active', event_type: 'mission_resumed',
    })
    vi.setSystemTime(new Date('2026-08-20T11:00:00.000Z'))
    await store.finishMission(mission.id)
    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'finished', event_type: 'mission_finished',
    })
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'))
    await finalizeBrowserHarnessMission(store, mission.id)
    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'finalized', event_type: 'mission_finalized',
    })
    vi.setSystemTime(new Date('2026-08-20T13:00:00.000Z'))
    stopApproving = approveInBrowser('Ops Lead', 'Second Admin')
    await store.unlockFinalizedMission({
      mission_id: mission.id,
      reason: 'Correct retained mission evidence.',
    })
    await expect(readLifecycle()).resolves.toMatchObject({
      state: 'finished', event_type: 'mission_unlocked',
    })
  })

  it('matches the packaged lifecycle when the clock is put back between Pause and Resume [audit V5]', async () => {
    vi.useFakeTimers()
    const store = getBrowserHarnessStore()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const mission = await store.createMission({ name: 'Clock Put Back' })
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'))
    await store.pauseMission(mission.id)
    vi.setSystemTime(new Date('2026-08-20T11:30:00.000Z'))
    await store.resumeMission(mission.id)
    vi.setSystemTime(new Date('2026-08-20T13:00:00.000Z'))
    const replay = await store.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T12:15:00.000Z', timezone: 'Europe/Dublin', trackLimit: 100,
    })
    expect(replay.missionLifecycle).toMatchObject({ state: 'active', event_type: 'mission_resumed' })
    expect(replay.limitations).toContainEqual(expect.objectContaining({ code: 'mission_clock_put_back' }))
  })

  it('names both states when the first run of a repeated time followed Start [audit V5]', async () => {
    vi.useFakeTimers()
    const store = getBrowserHarnessStore()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const mission = await store.createMission({ name: 'Start Counts' })
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'))
    await store.pauseMission(mission.id)
    vi.setSystemTime(new Date('2026-08-20T12:10:00.000Z'))
    await store.resumeMission(mission.id)
    vi.setSystemTime(new Date('2026-08-20T11:40:00.000Z'))
    await store.pauseMission(mission.id)
    vi.setSystemTime(new Date('2026-08-20T13:00:00.000Z'))
    const replay = await store.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T11:45:00.000Z', timezone: 'Europe/Dublin', trackLimit: 100,
    })
    expect(replay.missionLifecycle).toMatchObject({ state: 'uncertain', possible_states: ['active', 'paused'] })
    expect(replay.limitations).toContainEqual(expect.objectContaining({ code: 'mission_clock_put_back' }))
  })

  it('reads the clock from when a start was saved, never from a typed start time [audit V5]', async () => {
    vi.useFakeTimers()
    const store = getBrowserHarnessStore()
    const readAfterPause = async (startTime: string | undefined, savedAt: string, pausedAt: string) => {
      vi.setSystemTime(new Date(savedAt))
      const mission = await store.createMission({ name: 'Saved Start', ...(startTime === undefined ? {} : { start_time: startTime }) })
      vi.setSystemTime(new Date(pausedAt))
      await store.pauseMission(mission.id)
      vi.setSystemTime(new Date('2026-08-20T15:00:00.000Z'))
      return (await store.readMissionReplay({
        missionId: mission.id, selectedTime: '2026-08-20T14:00:00.000Z', timezone: 'Europe/Dublin', trackLimit: 100,
      })).limitations.some(({ code }) => code === 'mission_clock_put_back')
    }
    expect(await readAfterPause('2026-08-20T09:00:00.000Z', '2026-08-20T12:00:00.000Z', '2026-08-20T11:30:00.000Z')).toBe(true)
    expect(await readAfterPause('2026-08-20T13:00:00.000Z', '2026-08-20T10:00:00.000Z', '2026-08-20T10:30:00.000Z')).toBe(false)
    expect(await readAfterPause(undefined, '2026-08-20T12:00:00.000Z', '2026-08-20T11:30:00.000Z')).toBe(true)
  })

  it('rejects malformed production replay cursors instead of returning NaN progress [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Replay Cursor Mission' })

    await expect(store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
      cursor: 'not-a-production-cursor',
    })).rejects.toThrow('Mission replay cursor is invalid.')
  })

  it('preflights browser Replay inputs with the packaged bounds and timezone contract [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Replay Input Contract Mission' })
    const valid = {
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      trackLimit: 100,
    }

    await expect(store.readMissionReplay({
      ...valid,
      missionId: 'm'.repeat(201),
    })).rejects.toThrow('Mission replay mission ID is invalid.')
    for (const selectedTime of [
      `2026-08-20T09:00:00.000Z${'x'.repeat(40)}`,
      ' 2026-08-20T09:00:00.000Z',
      '2026-02-30T09:00:00.000Z',
    ]) {
      await expect(store.readMissionReplay({
        ...valid,
        selectedTime,
      })).rejects.toThrow('Mission replay selected time is invalid.')
    }
    await expect(store.readMissionReplay({
      ...valid,
      timezone: 'UTC',
    })).rejects.toThrow('Mission replay timezone is invalid.')
    await expect(store.readMissionReplay(valid)).resolves.toMatchObject({
      timezone: 'Europe/Dublin',
    })
  })

  it('rejects cross-mission, cross-time, and equal-count cross-filter Replay cursor reuse [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T08:30:00.000Z'))
    const store = getBrowserHarnessStore()
    const firstMission = await store.createMission({ name: 'First cursor mission' })
    const secondMission = await store.createMission({ name: 'Second cursor mission' })
    for (const missionId of [firstMission.id, secondMission.id]) {
      for (const deviceId of ['device-1', 'device-2']) {
        await store.upsertDevice({
          mission_id: missionId, device_id: deviceId, name: deviceId, color: '#fff', status: 'online',
        })
        for (let index = 0; index < 2; index += 1) {
          await store.addPosition({
            id: `${missionId}-${deviceId}-${index}`, mission_id: missionId, device_id: deviceId,
            lat: 52 + index / 100, lon: -9.7,
            timestamp: `2026-08-20T08:0${index}:00.000Z`, timestamp_source: 'fix',
          })
        }
      }
    }
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const first = await store.readMissionReplay({
      missionId: firstMission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, deviceIds: ['device-1'], outingIds: [],
    })

    for (const context of [
      { missionId: secondMission.id, selectedTime: '2026-08-20T09:00:00.000Z', deviceIds: ['device-1'] },
      { missionId: firstMission.id, selectedTime: '2026-08-20T09:30:00.000Z', deviceIds: ['device-1'] },
      { missionId: firstMission.id, selectedTime: '2026-08-20T09:00:00.000Z', deviceIds: ['device-2'] },
    ]) {
      await expect(store.readMissionReplayTrackChunk?.({
        ...context, timezone: 'Europe/Dublin', trackLimit: 1, outingIds: [], cursor: first.nextCursor,
      })).rejects.toThrow('Mission replay cursor context does not match this request.')
    }

    const objectCursor = encodeReplayObjectCursor(1, {
      missionId: firstMission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, objectLimit: 1, replayGeneration: 0,
      deviceIds: ['device-1'], outingIds: [],
    }, 0)
    await expect(store.readMissionReplayObjectChunk({
      missionId: firstMission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, objectLimit: 1, replayGeneration: 0,
      deviceIds: ['device-1'], outingIds: [], objectCursor,
    })).resolves.toMatchObject({ objectCursor: '1', totalObjectCount: 0 })
    await expect(store.readMissionReplayObjectChunk({
      missionId: secondMission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, objectLimit: 1, replayGeneration: 0,
      deviceIds: ['device-1'], outingIds: [], objectCursor,
    })).rejects.toThrow('Mission replay object cursor context does not match this request.')
  })

  it('does not expose a browser replay device until its exact fix is known by T [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T08:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Replay Device Knowledge Mission' })
    await store.upsertDevice({
      mission_id: mission.id, device_id: 'known-device', name: 'Known',
      color: '#fff', status: 'online',
    })
    await store.addPosition({
      mission_id: mission.id, device_id: 'known-device', lat: 52, lon: -9.7,
      timestamp: '2026-08-20T07:30:00.000Z', timestamp_source: 'fix',
    })
    await store.addPosition({
      mission_id: mission.id, device_id: 'known-device', lat: 52.01, lon: -9.71,
      timestamp: '2026-08-20T07:45:00.000Z', timestamp_source: 'fix',
    })
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    await store.upsertDevice({
      mission_id: mission.id, device_id: 'future-device', name: 'Future',
      color: '#fff', status: 'online',
    })
    await store.addPosition({
      mission_id: mission.id, device_id: 'future-device', lat: 52, lon: -9.7,
      timestamp: '2026-08-20T09:30:00.000Z', timestamp_source: 'fix',
    })

    const firstPage = await store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 1,
    })
    expect(firstPage).toMatchObject({ availableDeviceIds: ['known-device'] })
    expect(firstPage.nextCursor).toEqual(expect.any(String))
    expect(firstPage.nextCursor).not.toMatch(/^\d+$/u)
    await expect(store.readMissionReplayTrackChunk?.({
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 1,
      cursor: firstPage.nextCursor,
    })).resolves.toMatchObject({ trackCursor: '1', totalTrackCount: 2 })
  })

  it('accepts an opaque replay cursor produced by the Electron query contract [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T08:45:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Cross-adapter Cursor Mission' })
    await store.upsertDevice({
      mission_id: mission.id, device_id: 'device-1', name: 'Device 1', color: '#fff', status: 'online',
    })
    await store.addPosition({
      id: 'position-1', mission_id: mission.id, device_id: 'device-1', lat: 52, lon: -9.7,
      timestamp: '2026-08-20T08:00:00.000Z', timestamp_source: 'fix',
    })
    await store.addPosition({
      id: 'position-2', mission_id: mission.id, device_id: 'device-1', lat: 52.01, lon: -9.71,
      timestamp: '2026-08-20T08:30:00.000Z', timestamp_source: 'fix',
    })
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const firstPage = await store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 1,
    })
    const browserEnvelope = JSON.parse(
      Buffer.from(firstPage.nextCursor!, 'base64url').toString('utf8'),
    ) as { readonly replayGeneration: number }
    const electronCursor = encodeReplayTrackCursor('after', 1, {
      effective_at: '2026-08-20T08:00:00.000Z',
      recorded_at: '2026-08-20T08:00:00.000Z',
      source_order: 0,
      stable_order: 'position-1',
    }, browserEnvelope.replayGeneration, 2, {
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z', trackLimit: 1,
      timezone: 'Europe/Dublin',
    }, 2)

    await expect(store.readMissionReplayTrackChunk?.({
      missionId: mission.id,
      selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 1,
      cursor: electronCursor,
    })).resolves.toMatchObject({
      trackCursor: '1',
      totalTrackCount: 2,
      tracks: [{
        track_id: 'device-1',
        effective_at: '2026-08-20T08:30:00.000Z',
      }],
    })
  })

  it('round-trips later then earlier exact pages with the Electron cursor contract [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T08:30:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Bidirectional Cursor Mission' })
    await store.upsertDevice({
      mission_id: mission.id, device_id: 'device-1', name: 'Device 1', color: '#fff', status: 'online',
    })
    for (let index = 0; index < 3; index += 1) {
      await store.addPosition({
        id: `position-${index}`, mission_id: mission.id, device_id: 'device-1',
        lat: 52 + index / 100, lon: -9.7,
        timestamp: `2026-08-20T08:0${index}:00.000Z`, timestamp_source: 'fix',
      })
    }
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))

    const first = await store.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1,
    })
    const second = await store.readMissionReplayTrackChunk?.({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, cursor: first.nextCursor,
    })
    const previous = await store.readMissionReplayTrackChunk?.({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, cursor: second?.previousCursor,
    })

    expect(first).toMatchObject({ trackCursor: '0', tracks: [{ effective_at: '2026-08-20T08:00:00.000Z' }] })
    expect(second).toMatchObject({ trackCursor: '1', tracks: [{ effective_at: '2026-08-20T08:01:00.000Z' }] })
    expect(previous).toMatchObject({ trackCursor: '0', tracks: [{ effective_at: '2026-08-20T08:00:00.000Z' }] })
    const electronBeforeCursor = encodeReplayTrackCursor('before', 1, {
      effective_at: '2026-08-20T08:01:00.000Z',
      recorded_at: '2026-08-20T08:30:00.000Z',
      source_order: 0,
      stable_order: 'position-1',
    }, 0, 3, {
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z', trackLimit: 1,
      timezone: 'Europe/Dublin',
    }, 3)
    await expect(store.readMissionReplayTrackChunk?.({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, cursor: electronBeforeCursor,
    })).resolves.toMatchObject({
      trackCursor: '0', tracks: [{ effective_at: '2026-08-20T08:00:00.000Z' }],
    })
  })

  it('uses the Electron replay limits and cursor offset bounds [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Replay Boundary Mission' })
    await expect(store.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1_000,
    })).resolves.toMatchObject({ trackCursor: '0' })
    for (const trackLimit of [500, 501]) {
      await expect(store.readMissionReplay({
        missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
        timezone: 'Europe/Dublin', trackLimit,
      })).resolves.toMatchObject({ trackCursor: '0' })
    }
    await expect(store.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1_001,
    })).rejects.toThrow(/between 1 and 1000/u)

    const boundaryRow = {
      effective_at: '2026-08-20T08:00:00.000Z',
      recorded_at: '2026-08-20T08:00:00.000Z',
      source_order: 0,
      stable_order: 'position-1',
    }
    const cursorContext = {
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z', trackLimit: 1,
      timezone: 'Europe/Dublin',
    }
    const accepted = encodeReplayTrackCursor('after', 10_000_000, boundaryRow, 0, 0, cursorContext, 0)
    const rejected = encodeReplayTrackCursor('after', 10_000_001, boundaryRow, 0, 0, cursorContext, 0)
    await expect(store.readMissionReplayTrackChunk?.({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, cursor: accepted,
    })).resolves.toMatchObject({ trackCursor: '10000000' })
    await expect(store.readMissionReplayTrackChunk?.({
      missionId: mission.id, selectedTime: '2026-08-20T09:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 1, cursor: rejected,
    })).rejects.toThrow('Mission replay cursor is invalid.')
  })

  it('rejects a GPX identity already owned by another mission [DON-274]', async () => {
    const store = getBrowserHarnessStore()
    const firstMission = await store.createMission({ name: 'First GPX Mission' })
    await store.upsertGpxImport({
      id: 'shared-gpx-id', mission_id: firstMission.id,
      source_path: '/tracks/first.gpx', file_name: 'first.gpx', display_name: 'First',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
    })
    await store.finishMission(firstMission.id)
    const secondMission = await store.createMission({ name: 'Second GPX Mission' })

    await expect(store.upsertGpxImport({
      id: 'shared-gpx-id', mission_id: secondMission.id,
      source_path: '/tracks/second.gpx', file_name: 'second.gpx', display_name: 'Second',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
    })).rejects.toThrow(/Cannot move GPX evidence.*different mission/u)
    await expect(store.listGpxImports(firstMission.id)).resolves.toEqual([
      expect.objectContaining({ id: 'shared-gpx-id', mission_id: firstMission.id }),
    ])
  })

  it('pages browser GPX projections by stable identity without exposing retained bytes [DON-274]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Paged GPX Mission' })
    for (let index = 0; index < 26; index += 1) {
      const suffix = String(index).padStart(2, '0')
      await store.upsertGpxImport({
        id: `gpx-${suffix}`,
        mission_id: mission.id,
        source_path: `/tracks/${suffix}.gpx`,
        file_name: `${suffix}.gpx`,
        display_name: `Track ${suffix}`,
        geometry_json: '{"type":"MultiLineString","coordinates":[]}',
        source_bytes_base64: 'PGdweCAvPg==',
      })
    }

    const first = await store.listGpxImportPage({ missionId: mission.id, limit: 25 })
    expect(first.entries).toHaveLength(25)
    expect(first.nextCursor).not.toBeNull()
    expect(first.entries.every((entry) => entry.source_bytes_base64 === undefined)).toBe(true)

    const second = await store.listGpxImportPage({
      missionId: mission.id,
      cursor: first.nextCursor!,
      limit: 25,
    })
    expect(second).toMatchObject({
      entries: [expect.objectContaining({ id: 'gpx-25' })],
      nextCursor: null,
    })
  })

  it('rejects a browser GPX projection cursor issued for another mission [DON-274]', async () => {
    const store = getBrowserHarnessStore()
    const firstMission = await store.createMission({ name: 'First paged GPX mission' })
    for (let index = 0; index < 2; index += 1) {
      await store.upsertGpxImport({
        id: `first-mission-gpx-${index}`,
        mission_id: firstMission.id,
        source_path: `/tracks/first-${index}.gpx`,
        file_name: `first-${index}.gpx`,
        display_name: `First track ${index}`,
        geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      })
    }
    await store.finishMission(firstMission.id)
    const secondMission = await store.createMission({ name: 'Second paged GPX mission' })
    await store.upsertGpxImport({
      id: 'second-mission-gpx',
      mission_id: secondMission.id,
      source_path: '/tracks/second.gpx',
      file_name: 'second.gpx',
      display_name: 'Second track',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
    })

    const cursor = (await store.listGpxImportPage({
      missionId: firstMission.id,
      limit: 1,
    })).nextCursor
    expect(cursor).toEqual(expect.any(String))
    await expect(store.listGpxImportPage({
      missionId: secondMission.id,
      cursor: cursor ?? undefined,
      limit: 1,
    })).rejects.toThrow('Browser GPX projection cursor is invalid.')
  })

  it('refuses all three choices from an earlier version of the same GPX file [DON-459]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'GPX revisions', start_time: '2026-08-20T08:00:00.000Z' })
    const outing = await store.createOuting({ mission_id: mission.id, label: 'First', started_at: '2026-08-20T09:00:00.000Z' })
    const input = {
      mission_id: mission.id, source_path: '/tracks/test.gpx', file_name: 'test.gpx', display_name: 'Test',
      geometry_json: '{"type":"MultiLineString","coordinates":[[[-9,52],[-9,53]]]}',
    }
    const { id } = await store.upsertGpxImport(input)
    const current = await store.upsertGpxImport({ ...input, id, geometry_json: input.geometry_json.replace('53', '54') })
    expect(current).toMatchObject({ id, revision_sequence: 2 })
    const before = readBrowserHarnessState()
    const stale = { expected_source_path: input.source_path, expected_revision_sequence: 1 }
    await expect(store.assignGpxImportToOuting({ import_id: id, outing_id: outing.id, ...stale })).rejects.toThrow(/choose again/)
    await expect(store.updateGpxImportPresentation({ id, mission_id: mission.id, metadata_json: '{}', ...stale })).rejects.toThrow(/choose again/)
    await expect(store.deleteGpxImport(id, input.source_path, 1)).rejects.toThrow(/choose again/)
    expect(readBrowserHarnessState()).toEqual(before)
    await expect(store.deleteGpxImport(id, input.source_path, 2)).resolves.toBe(true)
  })

  it('filters historical GPX evidence by the outing assigned to its eligible revision [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Historical GPX Outing Mission',
      start_time: '2026-08-20T08:00:00.000Z',
    })
    const first = await store.createOuting({
      mission_id: mission.id,
      label: 'First outing',
      started_at: '2026-08-20T08:30:00.000Z',
    })
    await store.endOuting({
      mission_id: mission.id,
      outing_id: first.id,
      ended_at: '2026-08-20T10:00:00.000Z',
    })
    const second = await store.createOuting({
      mission_id: mission.id,
      label: 'Second outing',
      started_at: '2026-08-20T10:00:00.000Z',
    })
    const imported = await store.upsertGpxImport({
      mission_id: mission.id,
      source_path: '/tracks/historical-outing.gpx',
      file_name: 'historical-outing.gpx',
      display_name: 'Historical outing',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      content_sha256: 'a'.repeat(64),
      source_bytes_base64: 'PGdweCAvPg==',
      timing_class: 'fully_dated',
      outing_id: first.id,
      points: [{
        segment_index: 0,
        point_index: 0,
        track_name: 'Historical outing',
        lat: 52,
        lon: -9.7,
        elevation: null,
        timestamp: '2026-08-20T09:00:00.000Z',
      }],
    })
    vi.setSystemTime(new Date('2026-08-20T11:00:00.000Z'))
    await store.assignGpxImportToOuting({ import_id: imported.id, outing_id: second.id, expected_source_path: imported.source_path, expected_revision_sequence: 1 })

    const firstOutingReplay = await store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T10:30:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
      outingIds: [first.id],
    })
    expect(firstOutingReplay).toMatchObject({
      totalTrackCount: 1,
      availableOutingIds: [first.id],
    })
    await expect(store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T10:30:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
      outingIds: [second.id],
    })).resolves.toMatchObject({ totalTrackCount: 0 })
  })

  it('mirrors bounded searchable Replay outing-choice pages without hiding the 201st outing [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Paged outing choices', start_time: '2026-08-20T08:00:00.000Z',
    })
    const current = readBrowserHarnessState()
    const importedAt = '2026-08-20T10:00:00.000Z'
    const gpxImports = Array.from({ length: 201 }, (_unused, index) => {
      const suffix = String(index).padStart(3, '0')
      return {
        id: `gpx-${suffix}`, mission_id: mission.id,
        source_path: `/tracks/paged-${suffix}.gpx`, file_name: `paged-${suffix}.gpx`,
        display_name: `Paged ${suffix}`,
        geometry_json: '{"type":"MultiLineString","coordinates":[]}', metadata_json: null,
        content_sha256: index.toString(16).padStart(64, '0'),
        source_bytes_base64: 'PGdweCAvPg==', timing_class: 'fully_dated' as const,
        outing_id: `outing-${suffix}`, revision_sequence: 1,
        retired_at: null, retired_by: null, imported_at: importedAt, updated_at: importedAt,
      }
    })
    const gpxEvidencePoints = gpxImports.map((entry) => ({
      importId: entry.id, revisionSequence: 1, outingId: entry.outing_id,
      segmentIndex: 0, pointIndex: 0, trackName: entry.display_name,
      lat: 52, lon: -9.7, elevation: null, timestamp: '2026-08-20T09:00:00.000Z',
      recordedAt: importedAt,
    }))
    window.sessionStorage.setItem('sartracker:browser-harness', JSON.stringify({
      ...current,
      gpxImports: [...current.gpxImports, ...gpxImports],
      gpxEvidencePoints: [...current.gpxEvidencePoints, ...gpxEvidencePoints],
    }))
    resetBrowserHarnessStore(false)
    const reloadedStore = getBrowserHarnessStore()

    const replay = await reloadedStore.readMissionReplay({
      missionId: mission.id, selectedTime: '2026-08-20T10:00:00.000Z',
      timezone: 'Europe/Dublin', trackLimit: 100,
    })
    expect(replay.availableOutingIds).toHaveLength(100)
    expect(replay.availableOutingTotalCount).toBe(201)
    expect(replay.availableOutingNextCursor).toEqual(expect.any(String))
    expect(replay.limitations).toContainEqual(expect.objectContaining({
      code: 'outing_filter_choices_paged', count: 101,
    }))

    const second = await reloadedStore.readMissionReplayFilterPage({
      missionId: mission.id, selectedTime: replay.selectedTime,
      timezone: 'Europe/Dublin', trackLimit: 100, filterKind: 'outing',
      filterCursor: replay.availableOutingNextCursor ?? undefined, filterLimit: 100,
    })
    const third = await reloadedStore.readMissionReplayFilterPage({
      missionId: mission.id, selectedTime: replay.selectedTime,
      timezone: 'Europe/Dublin', trackLimit: 100, filterKind: 'outing',
      filterCursor: second.nextCursor ?? undefined, filterLimit: 100,
    })
    expect(second.entries).toHaveLength(100)
    expect(third.entries).toEqual(['outing-200'])
    expect(third.nextCursor).toBeNull()
    await expect(reloadedStore.readMissionReplayFilterPage({
      missionId: mission.id, selectedTime: replay.selectedTime,
      timezone: 'Europe/Dublin', trackLimit: 100, filterKind: 'outing',
      filterSearch: 'outing-200', filterLimit: 100,
    })).resolves.toMatchObject({ entries: ['outing-200'], totalCount: 1 })
  })

  it('excludes GPX evidence only after its recorded retirement time [DON-278]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-20T10:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Historical GPX Retirement Mission' })
    const imported = await store.upsertGpxImport({
      mission_id: mission.id,
      source_path: '/tracks/retired.gpx',
      file_name: 'retired.gpx',
      display_name: 'Retired evidence',
      geometry_json: '{"type":"MultiLineString","coordinates":[]}',
      content_sha256: 'b'.repeat(64),
      source_bytes_base64: 'PGdweCAvPg==',
      timing_class: 'partially_dated',
      points: [
        {
          segment_index: 0,
          point_index: 0,
          track_name: 'Retired evidence',
          lat: 52,
          lon: -9.7,
          elevation: null,
          timestamp: '2026-08-20T09:00:00.000Z',
        },
        {
          segment_index: 0,
          point_index: 1,
          track_name: 'Retired evidence',
          lat: 52.01,
          lon: -9.71,
          elevation: null,
          timestamp: null,
        },
      ],
    })
    vi.setSystemTime(new Date('2026-08-20T11:00:00.000Z'))
    await store.deleteGpxImport(imported.id, imported.source_path, 1)

    await expect(store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T10:30:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
    })).resolves.toMatchObject({
      totalTrackCount: 1,
      staticGpxPointCount: 1,
      staticGpxEvidence: [expect.objectContaining({ import_id: imported.id })],
    })
    await expect(store.readMissionReplay({
      missionId: mission.id,
      selectedTime: '2026-08-20T11:00:00.000Z',
      timezone: 'Europe/Dublin',
      trackLimit: 100,
    })).resolves.toMatchObject({
      totalTrackCount: 0,
      staticGpxPointCount: 0,
      staticGpxEvidence: [],
    })
  })

  it('mirrors strict timestamp and bounded Search Operations input [DON-279]', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-03T12:00:00.000Z'))
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({
      name: 'Bounded Search Harness Mission',
      start_time: '2026-02-01T00:00:00Z',
    })
    const outing = await store.createOuting({
      mission_id: mission.id,
      label: 'Completed outing',
      started_at: '2026-02-02T00:00:00Z',
    })
    await store.endOuting({
      mission_id: mission.id,
      outing_id: outing.id,
      ended_at: '2026-03-03T10:00:00Z',
    })
    await expect(store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Oversized Area',
      display_order: 0,
      geometry_json: 'g'.repeat(64 * 1_024 * 1_024),
    })).rejects.toThrow(/search area geometry.*524288 characters/i)
    await expect(store.listDrawings(mission.id)).resolves.toEqual([])
    await expect(store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Malformed metadata area',
      display_order: 0,
      geometry_json: '{"type":"Polygon","coordinates":[]}',
      metadata_json: { malformed: true } as never,
    })).rejects.toThrow(/search area metadata.*must be text/i)
    await store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Area Alpha',
      display_order: 0,
      geometry_json: '{"type":"Polygon","coordinates":[]}',
    })
    const [area] = await store.listSearchAreas(mission.id)
    const assignment = await store.upsertSearchAssignment({
      mission_id: mission.id,
      search_area_id: area!.id,
      outing_id: outing.id,
      team_id: 'team-1',
      participant_ids: [],
      updated_by: 'Coordinator One',
    })
    await expect(store.upsertSearchAssignment({
      mission_id: mission.id,
      search_area_id: area!.id,
      outing_id: outing.id,
      team_id: 'team-1',
      participant_ids: [],
      notes: { malformed: true },
      updated_by: 'Coordinator One',
    })).rejects.toThrow(/assignment notes.*must be text/i)
    await expect(store.listSearchAreas('m'.repeat(201)))
      .rejects.toThrow(/search area mission.*200 characters/i)
    const validPass = {
      mission_id: mission.id,
      search_area_id: area!.id,
      assignment_id: assignment.id,
      started_at: '2026-03-02T08:00:00Z',
      ended_at: '2026-03-02T09:00:00Z',
      outcome: 'partial',
      coordinator_name: 'Coordinator One',
      participant_ids: [],
      clue_ids: [],
      track_evidence_ids: [],
    }
    await expect(store.upsertSearchPass({
      ...validPass,
      started_at: '2026-02-30T08:00:00Z',
    })).rejects.toThrow(/pass start.*valid ISO8601/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      started_at: '2026-03-02T08:00:00',
    })).rejects.toThrow(/pass start.*valid ISO8601/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      started_at: `2026-03-02T08:00:00.${'1'.repeat(1_024 * 1_024)}Z`,
    })).rejects.toThrow(/pass start.*64 characters/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      notes: 'n'.repeat(2_001),
    })).rejects.toThrow(/notes.*2000 characters/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      notes: { malformed: true },
    })).rejects.toThrow(/pass notes.*must be text/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      participant_ids: Array.from({ length: 201 }, (_, index) => `participant-${index}`),
    })).rejects.toThrow(/participant links.*at most 200/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      advisory_coverage_json: { malformed: true },
    })).rejects.toThrow(/advisory coverage.*must be text/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      advisory_coverage_json: '{not-json}',
    })).rejects.toThrow(/advisory coverage.*valid JSON/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      advisory_coverage_json: 'c'.repeat(512 * 1_024 + 1),
    })).rejects.toThrow(/advisory coverage.*524288 characters/i)
    await expect(store.upsertSearchPass({
      ...validPass,
      advisory_coverage_json: '{"source":"advisory"}',
    })).resolves.toMatchObject({ advisory_coverage_json: '{"source":"advisory"}' })
  })

  it('invalidates browser Search Operations continuations when retained evidence changes [DON-279]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Search generation harness mission' })
    await store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Alpha',
      display_order: 0,
      geometry_json: '{"type":"Polygon","coordinates":[]}',
    })
    await store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Bravo',
      display_order: 1,
      geometry_json: '{"type":"Polygon","coordinates":[]}',
    })
    const first = await store.listSearchOperationPage({
      missionId: mission.id, kind: 'areas', limit: 1,
    })
    expect(first.nextCursor).toEqual(expect.any(String))

    await store.upsertDrawing({
      mission_id: mission.id,
      type: 'search_area',
      name: 'Aardvark',
      display_order: 2,
      geometry_json: '{"type":"Polygon","coordinates":[]}',
    })

    await expect(store.listSearchOperationPage({
      missionId: mission.id,
      kind: 'areas',
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    })).rejects.toThrow(/Search Operations page changed; return to the first page/i)
  })

  it('mirrors packaged marker and ordinary-drawing mutation bounds [DON-277]', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Bounded Mutable Harness Mission' })

    const treatment = 'Accumulated treatment evidence.\n\n'.repeat(500)
    const casualty = await store.upsertMarker({
      mission_id: mission.id,
      type: 'casualty',
      name: 'Casualty Alpha',
      condition: 'Stable',
      treatment,
      evacuation_priority: 'Priority 2',
      lat: 52,
      lon: -9.7,
      irish_grid_e: 480000,
      irish_grid_n: 580000,
      display_order: 0,
    })
    expect(casualty.treatment).toBe(treatment.trim())
    await expect(store.upsertMarker({
      ...casualty,
      treatment: 'x'.repeat(512 * 1_024 + 1),
    })).rejects.toThrow(/marker treatment.*524288 UTF-8 bytes/i)

    await expect(store.upsertMarker({
      mission_id: mission.id,
      type: 'clue',
      name: 'Oversized marker',
      description: 'x'.repeat(2_001),
      lat: 52,
      lon: -9.7,
      irish_grid_e: 480000,
      irish_grid_n: 580000,
      display_order: 0,
    })).rejects.toThrow(/marker description.*2000/i)
    await expect(store.upsertDrawing({
      mission_id: mission.id,
      type: 'line',
      name: 'Oversized line',
      description: 'x'.repeat(2_001),
      display_order: 0,
      geometry_json: '{"type":"LineString","coordinates":[]}',
    })).rejects.toThrow(/drawing description.*2000/i)
    await expect(store.upsertDrawing({
      mission_id: mission.id,
      type: 'line',
      name: 'Oversized geometry',
      display_order: 0,
      geometry_json: 'g'.repeat(512 * 1_024 + 1),
    })).rejects.toThrow(/drawing geometry.*524288/i)
    await expect(store.upsertMarker({
      mission_id: mission.id,
      type: 'clue',
      name: 'UTF-8 bounded marker',
      description: '🛡️'.repeat(1_000),
      lat: 52,
      lon: -9.7,
      irish_grid_e: 480000,
      irish_grid_n: 580000,
      display_order: 0,
    })).rejects.toThrow(/marker description.*2000 UTF-8 bytes/i)
    await expect(store.deleteMarker('m'.repeat(201)))
      .rejects.toThrow(/marker identity.*200/i)
    await expect(store.listMarkers(mission.id)).resolves.toEqual([casualty])
    await expect(store.listDrawings(mission.id)).resolves.toEqual([])
  })

  it('applies the desktop Last Update rules to helicopter saves [audit B6]', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-07-06T10:00:00.000Z'))
      const store = getBrowserHarnessStore()
      const mission = await store.createMission({ name: 'Helicopter Times' })
      const input = { mission_id: mission.id, slot_key: 'slot_1', call_sign: 'Rescue 118', lat: 52, lon: -9 } as const
      const saved = await store.upsertHelicopter(input)
      vi.setSystemTime(new Date('2026-07-06T14:00:00.000Z'))
      const corrected = await store.upsertHelicopter({ ...input, expected: saved, id: saved.id, call_sign: 'Rescue 116' })
      expect(corrected.last_update).toBe(saved.last_update)
      expect((await store.upsertHelicopter({ ...input, expected: corrected, id: saved.id, lat: 52.1 })).last_update).toBe('2026-07-06T14:00:00.000Z')
      const before = await store.listHelicopters(mission.id)
      for (const last_update of ['14:30', 5 as unknown as string]) {
        await expect(store.upsertHelicopter({ ...input, expected: before[0], id: saved.id, last_update })).rejects.toThrow(/Last Update must be/)
      }
      await expect(store.upsertHelicopter({ ...input, altitude: Number.NaN }))
        .rejects.toThrow(/Helicopter altitude must be a finite number/)
      await expect(store.listHelicopters(mission.id)).resolves.toEqual(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists helicopters per slot and records audit events', async () => {
    const store = getBrowserHarnessStore()
    const mission = await store.createMission({ name: 'Helicopter Mission' })

    await store.upsertHelicopter({
      mission_id: mission.id,
      slot_key: 'slot_4',
      call_sign: 'Air Corps 2',
      hex_id: '4CAE44',
      lat: 52.2,
      lon: -9.8,
      altitude: 1800,
      speed: 120,
      heading: 45,
      last_update: '2026-04-11T12:05:00.000Z',
    })

    expect(await store.listHelicopters(mission.id)).toEqual([
      expect.objectContaining({
        slot_key: 'slot_4',
        call_sign: 'Air Corps 2',
      }),
    ])

    expect(readBrowserHarnessState().missionEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event_type: 'helicopter_created' }),
      ]),
    )
  })
})
