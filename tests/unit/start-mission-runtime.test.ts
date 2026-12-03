import { describe, expect, it, vi } from 'vitest'

import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { startMissionRuntime } from '../../src/features/mission/start-mission-runtime'

const ACTIVE_MISSION: Mission = {
  id: 'mission-active',
  name: 'Active Mission',
  status: 'active',
  start_time: '2026-04-09T10:00:00.000Z',
  pause_time: null,
  finish_time: null,
  paused_seconds: 0,
  notes: null,
  schema_version: 1,
}

const PAUSED_MISSION: Mission = {
  ...ACTIVE_MISSION,
  id: 'mission-paused',
  name: 'Paused Mission',
  status: 'paused',
  pause_time: '2026-04-09T10:30:00.000Z',
}

describe('startMissionRuntime', () => {
  it('treats an active persisted mission as recoverable by placing it on a recovery hold at startup', async () => {
    const pauseMission = vi.fn()
    const holdMissionForRecovery = vi.fn().mockResolvedValue({
      ...ACTIVE_MISSION,
      status: 'paused',
      pause_time: '2026-04-09T11:00:00.000Z',
    })
    const applyRuntime = vi.fn()

    await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        pauseMission,
        holdMissionForRecovery,
      }),
      applyRuntime,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    expect(holdMissionForRecovery).toHaveBeenCalledWith('mission-active')
    expect(pauseMission).not.toHaveBeenCalled()
    expect(applyRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'recovery',
        recoverableMission: expect.objectContaining({ status: 'paused' }),
      }),
    )
  })

  it('resumes a mission that was running before the crash into active runtime state', async () => {
    const applyRuntime = vi.fn()
    const resumeMission = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        resumeMission,
        resumeRecoveredMission: vi.fn().mockResolvedValue({
          ...PAUSED_MISSION,
          status: 'active',
          pause_time: null,
          paused_seconds: 600,
        }),
      }),
      applyRuntime,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.resumeRecoverableMission()

    expect(resumeMission).not.toHaveBeenCalled()
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'active',
        currentMission: expect.objectContaining({ status: 'active' }),
        recoverableMission: null,
      }),
    )
  })

  it('keeps a mission the operator paused before the crash paused after recovery Resume (DON-283)', async () => {
    const applyRuntime = vi.fn()
    const resumeRecoveredMission = vi.fn().mockResolvedValue(PAUSED_MISSION)
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        resumeRecoveredMission,
      }),
      applyRuntime,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await expect(runtime.resumeRecoverableMission()).resolves.toMatchObject({ status: 'paused' })

    expect(resumeRecoveredMission).toHaveBeenCalledWith('mission-paused')
    expect(applyRuntime).toHaveBeenLastCalledWith({
      phase: 'paused',
      currentMission: PAUSED_MISSION,
      recoverableMission: null,
    })
  })

  it('starts fresh by finishing the recoverable mission and returning to idle', async () => {
    const finishMission = vi.fn().mockResolvedValue({
      ...PAUSED_MISSION,
      status: 'finished',
      finish_time: '2026-04-09T11:00:00.000Z',
    })
    const applyRuntime = vi.fn()

    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        finishMission,
      }),
      applyRuntime,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.startFresh()

    expect(finishMission).toHaveBeenCalledWith('mission-paused')
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'idle',
        currentMission: null,
        recoverableMission: null,
      }),
    )
  })

  it('starts a mission with an explicit back-dated start time', async () => {
    const createMission = vi.fn().mockResolvedValue({
      ...ACTIVE_MISSION,
      name: 'Backdated',
      start_time: '2026-04-09T08:00:00.000Z',
    })

    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission,
      }),
      applyRuntime: vi.fn(),
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.startMission({
      name: 'Backdated',
      startTime: '2026-04-09T08:00:00.000Z',
    })

    expect(createMission).toHaveBeenCalledWith({
      name: 'Backdated',
      start_time: '2026-04-09T08:00:00.000Z',
    })
  })

  it('hands the Start selection to the store in the same call that creates the mission [DON-402]', async () => {
    const createMission = vi.fn().mockResolvedValue(ACTIVE_MISSION)
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({ createMission }),
      applyRuntime: vi.fn(),
    })
    const initialParticipants = {
      basis: { server_url: 'https://traccar.example', login: 'user:coordinator', connection_number: 0, selection_version: 4 },
      groups: [{ traccar_group_id: '101', name: 'Hill Team', member_device_ids: ['hill-1'] }],
      devices: [],
      selected_by: 'Mission coordinator',
    }

    await runtime.startMission({ name: 'With participants', initialParticipants })

    expect(createMission).toHaveBeenCalledTimes(1)
    expect(createMission).toHaveBeenCalledWith({ name: 'With participants', initial_participants: initialParticipants })
  })

  it('makes the saved mission the current one and passes on a warning about a follow-up step [DON-402]', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission: vi.fn().mockResolvedValue({ ...ACTIVE_MISSION, start_warning: 'coverage could not be told' }),
      }),
      applyRuntime,
    })

    const started = await runtime.startMission({ name: 'Saved with a warning' })

    expect(started.start_warning).toBe('coverage could not be told')
    expect(applyRuntime).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'active', currentMission: ACTIVE_MISSION }))
  })

  it('allows start times as old as 48 hours', async () => {
    const createMission = vi.fn().mockResolvedValue({
      ...ACTIVE_MISSION,
      name: 'Backdated',
      start_time: '2026-04-07T11:00:00.000Z',
    })

    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission,
      }),
      applyRuntime: vi.fn(),
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.startMission({
      name: 'Backdated',
      startTime: '2026-04-07T11:00:00.000Z',
    })

    expect(createMission).toHaveBeenCalledWith({
      name: 'Backdated',
      start_time: '2026-04-07T11:00:00.000Z',
    })
  })

  it('rejects mission names larger than the cleanup confirmation bound', async () => {
    const createMission = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({ createMission }),
      applyRuntime: vi.fn(),
    })

    await expect(runtime.startMission({ name: 'é'.repeat(513) }))
      .rejects.toThrow(/mission name.*1,?024 UTF-8 bytes/iu)
    expect(createMission).not.toHaveBeenCalled()
  })

  it('rejects a future start time before it reaches the mission store', async () => {
    const createMission = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission,
      }),
      applyRuntime: vi.fn(),
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await expect(
      runtime.startMission({
        name: 'Future Mission',
        startTime: '2026-04-09T11:30:00.000Z',
      }),
    ).rejects.toThrow('Mission start time cannot be in the future.')

    expect(createMission).not.toHaveBeenCalled()
  })

  it('rejects start times older than 48 hours before now', async () => {
    const createMission = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission,
      }),
      applyRuntime: vi.fn(),
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await expect(
      runtime.startMission({
        name: 'Old Mission',
        startTime: '2026-04-07T10:59:59.999Z',
      }),
    ).rejects.toThrow('Mission start time cannot be more than 48 hours in the past.')

    expect(createMission).not.toHaveBeenCalled()
  })

  it('pauses and resumes the current mission through the runtime controller', async () => {
    const applyRuntime = vi.fn()
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        pauseMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        resumeMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
      }),
      applyRuntime,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.startMission({ name: 'Active Mission' })
    await runtime.pauseMission()
    await runtime.resumeMission()

    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'active',
        currentMission: expect.objectContaining({ status: 'active' }),
      }),
    )
  })

  it('requests immediate autosave sync after successful lifecycle transitions', async () => {
    const requestAutosaveSync = vi.fn().mockResolvedValue(undefined)
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        pauseMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        resumeMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        finishMission: vi.fn().mockResolvedValue({
          ...ACTIVE_MISSION,
          status: 'finished',
          finish_time: '2026-04-09T12:00:00.000Z',
        }),
      }),
      applyRuntime: vi.fn(),
      requestAutosaveSync,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.startMission({ name: 'Active Mission' })
    await runtime.pauseMission()
    await runtime.resumeMission()
    await runtime.finishMission()

    expect(requestAutosaveSync).toHaveBeenNthCalledWith(1, 'mission-start')
    expect(requestAutosaveSync).toHaveBeenNthCalledWith(2, 'mission-pause')
    expect(requestAutosaveSync).toHaveBeenNthCalledWith(3, 'mission-resume')
    expect(requestAutosaveSync).toHaveBeenNthCalledWith(4, 'mission-finish')
  })

  it('runs active mission finish through the feature lifecycle fence', async () => {
    const finishMission = vi.fn().mockResolvedValue({
      ...ACTIVE_MISSION,
      status: 'finished',
      finish_time: '2026-04-09T12:00:00.000Z',
    })
    const runMissionFinish = vi.fn(async (
      _missionId: string,
      finish: () => Promise<Mission>,
    ) => finish())
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        createMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        finishMission,
      }),
      applyRuntime: vi.fn(),
      runMissionFinish,
    })
    await runtime.startMission({ name: ACTIVE_MISSION.name })

    await runtime.finishMission()

    expect(runMissionFinish).toHaveBeenCalledWith('mission-active', expect.any(Function))
    expect(finishMission).toHaveBeenCalledWith('mission-active')
  })

  it('does not fail a completed lifecycle transition when the autosave request reports failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const runtime = await startMissionRuntime({
        missionStore: createMissionStoreStub({
          createMission: vi.fn().mockResolvedValue(ACTIVE_MISSION),
        }),
        applyRuntime: vi.fn(),
        requestAutosaveSync: vi.fn().mockRejectedValue(new Error('backup unavailable')),
        now: () => new Date('2026-04-09T11:00:00.000Z'),
      })

      await expect(runtime.startMission({ name: 'Active Mission' })).resolves.toEqual(
        ACTIVE_MISSION,
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('requests immediate autosave sync after recovery lifecycle decisions', async () => {
    const requestAutosaveSync = vi.fn().mockResolvedValue(undefined)
    const resumeRecoveredMission = vi.fn().mockResolvedValue(ACTIVE_MISSION)
    const finishMission = vi.fn().mockResolvedValue({
      ...PAUSED_MISSION,
      status: 'finished',
      finish_time: '2026-04-09T12:00:00.000Z',
    })
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        resumeRecoveredMission,
        finishMission,
      }),
      applyRuntime: vi.fn(),
      requestAutosaveSync,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await runtime.resumeRecoverableMission()

    expect(requestAutosaveSync).toHaveBeenCalledWith('mission-recover-resume')

    const secondRuntime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        getRecoverableMission: vi.fn().mockResolvedValue(PAUSED_MISSION),
        finishMission,
      }),
      applyRuntime: vi.fn(),
      requestAutosaveSync,
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await secondRuntime.startFresh()

    expect(requestAutosaveSync).toHaveBeenCalledWith('mission-start-fresh')
  })

  it('warns when a mission name matches an existing mission', async () => {
    const runtime = await startMissionRuntime({
      missionStore: createMissionStoreStub({
        listMissions: vi.fn().mockResolvedValue([{ id: 'finished-1', name: 'Training Run' }]),
      }),
      applyRuntime: vi.fn(),
      now: () => new Date('2026-04-09T11:00:00.000Z'),
    })

    await expect(runtime.hasMissionNameConflict('training run')).resolves.toBe(true)
    await expect(runtime.hasMissionNameConflict('Night Search')).resolves.toBe(false)
  })
})

function createMissionStoreStub(overrides: Record<string, unknown> = {}) {
  return {
    createMission: vi.fn(),
    listMissions: vi.fn().mockResolvedValue([]),
    getRecoverableMission: vi.fn().mockResolvedValue(null),
    pauseMission: vi.fn(),
    resumeMission: vi.fn(),
    holdMissionForRecovery: vi.fn(),
    resumeRecoveredMission: vi.fn(),
    finishMission: vi.fn(),
    ...overrides,
  }
}
