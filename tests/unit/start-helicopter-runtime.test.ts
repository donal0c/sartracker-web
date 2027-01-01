import { afterEach, describe, expect, it, vi } from 'vitest'

import { startHelicopterRuntime as startRuntime } from '../../src/features/helicopters/start-helicopter-runtime'

type RuntimeDependencies = Parameters<typeof startRuntime>[0]
type FailureNotes = Pick<RuntimeDependencies, 'reportFailure' | 'clearFailure' | 'missionName'>
/** Cases that are not about failure notes leave them out. */
const startHelicopterRuntime = (dependencies: Omit<RuntimeDependencies, keyof FailureNotes> & Partial<FailureNotes>) =>
  startRuntime({ reportFailure: () => undefined, clearFailure: () => undefined, missionName: () => null, ...dependencies })

describe('startHelicopterRuntime', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('refuses writes while reloading a mission with an assigned slot', async () => {
    const first = createHelicopter('heli-1', 'slot_1', 'Rescue 118')
    const helicopterStore = {
      listHelicopters: vi.fn().mockResolvedValue([first]),
      upsertHelicopter: vi.fn(),
      deleteHelicopter: vi.fn(),
    }
    const controller = await startHelicopterRuntime({ helicopterStore, applyRuntime: vi.fn() })
    await controller.refreshMission('mission-1')
    const loading = controller.refreshMission('mission-1')
    const save = controller.upsertSlot(first)
    const clear = controller.clearSlot('slot_1')
    await loading
    expect(await save).toBeNull()
    expect(await clear).toBe(false)
    expect(helicopterStore.upsertHelicopter).not.toHaveBeenCalled()
    expect(helicopterStore.deleteHelicopter).not.toHaveBeenCalled()
  })

  it.each(['save', 'clear'])('does not refresh the same mission during %s', async (action) => {
    const first = createHelicopter('heli-1', 'slot_1', 'Rescue 118')
    const updated = { ...first, call_sign: 'New name' }
    const listHelicopters = vi.fn().mockResolvedValue([first])
    const applyRuntime = vi.fn()
    const controller = await startHelicopterRuntime({
      helicopterStore: {
        listHelicopters,
        upsertHelicopter: vi.fn().mockResolvedValue(updated),
        deleteHelicopter: vi.fn().mockResolvedValue(true),
      },
      applyRuntime,
    })
    await controller.refreshMission('mission-1')
    const write = action === 'save' ? controller.upsertSlot(updated) : controller.clearSlot('slot_1')
    await controller.refreshMission('mission-1')
    await write
    expect(listHelicopters).toHaveBeenCalledTimes(1)
    expect(applyRuntime.mock.lastCall?.[0]).toMatchObject({
      saving: false, helicopters: action === 'save' ? [updated] : [],
    })
  })

  it.each(['save', 'clear'] as const)('ignores a late %s after switching missions', async (action) => {
    const applyRuntime = vi.fn()
    const first = createHelicopter('heli-1', 'slot_1', 'Rescue 118')
    const second = { ...first, mission_id: 'mission-2', id: 'heli-2', call_sign: 'New aircraft' }
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const controller = await startHelicopterRuntime({
      helicopterStore: {
        listHelicopters: vi.fn().mockResolvedValueOnce([first]).mockResolvedValueOnce([second]),
        upsertHelicopter: async () => { await pending; return first },
        deleteHelicopter: async () => { await pending; throw new Error('Old mission error') },
      },
      applyRuntime,
    })
    await controller.refreshMission('mission-1')
    const result = action === 'save' ? controller.upsertSlot(first) : controller.clearSlot('slot_1')
    await controller.refreshMission('mission-2')
    const before = applyRuntime.mock.lastCall?.[0]
    finish()
    expect(await result).toBe(action === 'save' ? null : false)
    expect(before).toMatchObject({ saving: false, helicopters: [second] })
    expect(applyRuntime.mock.lastCall?.[0]).toBe(before)
  })

  describe('a failed save or clear is always reported, naming the aircraft and its mission [DON-466]', () => {
    /** A runtime with Rescue 118 loaded in mission-1 and its next write held. */
    async function withHeldWrite() {
      const first = createHelicopter('heli-1', 'slot_1', 'Rescue 118')
      let resolve!: (value: never) => void
      let reject!: (error: Error) => void
      const write = vi.fn(() => new Promise<never>((yes, no) => { resolve = yes; reject = no }))
      const reportFailure = vi.fn()
      const clearFailure = vi.fn()
      const applyRuntime = vi.fn()
      const controller = await startHelicopterRuntime({
        helicopterStore: {
          listHelicopters: vi.fn(async (missionId: string) => missionId === 'mission-1' ? [first] : []),
          upsertHelicopter: write,
          deleteHelicopter: write,
        },
        applyRuntime,
        reportFailure,
        clearFailure,
        missionName: (missionId) => missionId === 'mission-1' ? 'Glen Search' : 'Next Mission',
      })
      await controller.refreshMission('mission-1')
      return {
        controller, first, reportFailure, clearFailure, state: () => applyRuntime.mock.lastCall?.[0],
        resolve: (value: unknown) => resolve(value as never), reject: (error: Error) => reject(error),
      }
    }

    it.each([
      ['save', 'mission-2'], ['clear', 'mission-2'], ['save', null], ['clear', null],
      ['save', 'back'], ['clear', 'back'], ['save', 'stay'], ['clear', 'stay'],
    ] as const)('reports a failed %s when the operator has moved to %s', async (action, destination) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const app = await withHeldWrite()
      const result = action === 'save' ? app.controller.upsertSlot(app.first) : app.controller.clearSlot('slot_1')
      if (destination === 'back') await app.controller.refreshMission('mission-2')
      if (destination !== 'stay') await app.controller.refreshMission(destination === 'back' ? 'mission-1' : destination)
      const before = app.state()
      app.reject(new Error('disk full'))
      expect(await result).toBe(action === 'save' ? null : false)
      expect(app.reportFailure).toHaveBeenCalledTimes(1)
      expect(app.reportFailure).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'helicopter', missionId: 'mission-1', missionName: 'Glen Search', subject: 'Rescue 118',
        headline: action === 'save' ? 'Save not confirmed' : 'Clear not confirmed',
        message: expect.stringContaining('disk full'),
      }))
      if (destination === 'stay') expect(app.state()).toMatchObject({ saving: false, error: 'disk full' })
      else if (destination === 'back') {
        expect(before.loading).toBe(true)
        expect(app.state()).toMatchObject({ loading: false, helicopters: [app.first] })
      } else expect(app.state()).toBe(before)
    })

    it('a late success removes no warning: a newer change to the same aircraft may have failed since', async () => {
      const app = await withHeldWrite()
      const saving = app.controller.upsertSlot(app.first)
      await app.controller.refreshMission('mission-2')
      await app.controller.refreshMission('mission-1')
      app.resolve(app.first)
      expect(await saving).toBeNull()
      expect(app.clearFailure).not.toHaveBeenCalled()
      expect(app.reportFailure).not.toHaveBeenCalled()
    })

    it('reports a late clear the store did not carry out', async () => {
      const app = await withHeldWrite()
      const result = app.controller.clearSlot('slot_1')
      await app.controller.refreshMission('mission-2')
      app.resolve(false)
      expect(await result).toBe(false)
      expect(app.reportFailure).toHaveBeenCalledWith(expect.objectContaining({
        headline: 'Clear not confirmed', subject: 'Rescue 118',
        detail: expect.stringContaining('not in the saved mission'),
      }))
    })

    it('a save that leaves the sighting time alone and one that resets it are different changes', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const app = await withHeldWrite()
      const reset = app.controller.upsertSlot({ ...app.first, last_update: null })
      app.reject(new Error('disk full'))
      await reset
      const untouched = app.controller.upsertSlot({ ...app.first, last_update: undefined })
      app.resolve(app.first)
      await untouched
      expect(app.clearFailure).not.toHaveBeenCalledWith(app.reportFailure.mock.calls[0]![0].key)
    })

    it('a later success removes only the warning for the same aircraft, slot, action and details', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const app = await withHeldWrite()
      const failing = app.controller.upsertSlot(app.first)
      app.reject(new Error('disk full'))
      await failing
      const key = app.reportFailure.mock.calls[0]![0].key as string
      const other = app.controller.upsertSlot({ ...app.first, call_sign: 'Rescue 115' })
      app.resolve({ ...app.first, call_sign: 'Rescue 115' })
      await other
      expect(app.clearFailure).not.toHaveBeenCalledWith(key)
      // A changed detail, or a deliberately reset sighting time, is a different change.
      for (const change of [{ lat: 52.9 }, { heading: null }, { speed: 1 }, { hex_id: 'ABC123' }, { last_update: null }, { last_update: undefined }]) {
        const different = app.controller.upsertSlot({ ...app.first, ...change })
        app.resolve(app.first)
        await different
        expect(app.clearFailure).not.toHaveBeenCalledWith(key)
      }
      const retry = app.controller.upsertSlot(app.first)
      app.resolve(app.first)
      await retry
      expect(app.clearFailure).toHaveBeenLastCalledWith(key)
    })
  })

  it('loads persisted helicopter slots for the selected mission', async () => {
    const applyRuntime = vi.fn()
    const controller = await startHelicopterRuntime({
      helicopterStore: {
        listHelicopters: vi.fn().mockResolvedValue([
          createHelicopter('heli-1', 'slot_1', 'Rescue 118'),
        ]),
        upsertHelicopter: vi.fn(),
        deleteHelicopter: vi.fn(),
      },
      applyRuntime,
    })

    await controller.refreshMission('mission-1')

    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        activeMissionId: 'mission-1',
        helicopters: [expect.objectContaining({ call_sign: 'Rescue 118' })],
      }),
    )
  })

  it('upserts a helicopter slot and replaces an existing slot record', async () => {
    const applyRuntime = vi.fn()
    const upsertHelicopter = vi
      .fn()
      .mockResolvedValueOnce(createHelicopter('heli-1', 'slot_1', 'Rescue 118'))
      .mockResolvedValueOnce(createHelicopter('heli-2', 'slot_1', 'Rescue 118B'))

    const controller = await startHelicopterRuntime({
      helicopterStore: {
        listHelicopters: vi.fn().mockResolvedValue([]),
        upsertHelicopter,
        deleteHelicopter: vi.fn(),
      },
      applyRuntime,
    })

    await controller.refreshMission('mission-1')
    await controller.upsertSlot({
      slot_key: 'slot_1',
      call_sign: 'Rescue 118',
      lat: 52.01,
      lon: -9.7,
    })
    await controller.upsertSlot({
      slot_key: 'slot_1',
      call_sign: 'Rescue 118B',
      lat: 52.02,
      lon: -9.71,
    })

    expect(upsertHelicopter).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mission_id: 'mission-1',
        slot_key: 'slot_1',
        call_sign: 'Rescue 118B',
      }),
    )
    expect(applyRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({
        helicopters: [expect.objectContaining({ id: 'heli-2', call_sign: 'Rescue 118B' })],
      }),
    )
  })
})

function createHelicopter(id: string, slotKey: 'slot_1' | 'slot_2' | 'slot_3' | 'slot_4', callSign: string) {
  return {
    id,
    mission_id: 'mission-1',
    slot_key: slotKey,
    call_sign: callSign,
    hex_id: null,
    lat: 52.05,
    lon: -9.51,
    altitude: 1200,
    speed: 95,
    heading: 180,
    last_update: '2026-04-11T10:05:00.000Z',
    created_at: '2026-04-11T10:00:00.000Z',
    updated_at: '2026-04-11T10:05:00.000Z',
  }
}
