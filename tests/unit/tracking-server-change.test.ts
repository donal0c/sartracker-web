import { afterEach, expect, it, vi } from 'vitest'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { startTrackingRuntime } from '../../src/features/tracking/start-tracking-runtime'

afterEach(() => useMissionStore.setState(useMissionStore.getInitialState(), true))

const mission = {
  id: 'm', name: 'Training', status: 'active', start_time: '2026-04-06T09:00:00Z',
  pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 1,
} as const

it.each(['active', 'paused', 'recovery'] as const)('protects the original server during %s', async (phase) => {
  useMissionStore.setState({
    phase,
    currentMission: phase === 'recovery' ? null : { ...mission, status: phase },
    recoverableMission: phase === 'recovery' ? mission : null,
  })
  const dependencies = {
    config: { baseUrl: 'https://one.invalid' },
    createClient: vi.fn().mockReturnValue({}),
    createPoller: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })),
    cache: { read: vi.fn().mockResolvedValue(null), write: vi.fn() },
    missionStore: {
      getActiveMission: vi.fn().mockResolvedValue(mission), listPositions: vi.fn().mockResolvedValue([]),
      upsertDevice: vi.fn(), addPosition: vi.fn(),
    },
    applySnapshot: vi.fn(), applyStatus: vi.fn(), missionModelEnabled: true,
  } satisfies Parameters<typeof startTrackingRuntime>[0]
  const stop = await startTrackingRuntime(dependencies)
  try {
    const change = () => stop.reconfigure!({ ...dependencies, config: { baseUrl: 'https://two.invalid' } })
    await expect(change()).rejects.toThrow(/server/i)
    expect(dependencies.createClient).toHaveBeenCalledTimes(1)
    expect(dependencies.createPoller).toHaveBeenCalledTimes(1)
    await stop.reconfigure!({ ...dependencies, config: null })
    await expect(change()).rejects.toThrow(/server/i)
    await stop.reconfigure!({ ...dependencies, config: { baseUrl: 'https://one.invalid/', token: 'new' } })
    expect(dependencies.createClient).toHaveBeenCalledTimes(2)
  } finally { await stop() }
})
