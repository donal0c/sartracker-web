import { describe, expect, it, vi } from 'vitest'

import { startOutingRuntime } from '../../src/features/outings/start-outing-runtime'
import type {
  Outing,
  OutingFixSummary,
} from '../../src/infrastructure/mission-store/tauri-mission-store'

const FIRST_OUTING: Outing = {
  id: 'outing-1',
  mission_id: 'mission-1',
  label: 'Outing 1',
  started_at: '2026-08-23T20:00:00.000Z',
  ended_at: null,
  created_at: '2026-08-23T20:00:00.000Z',
  updated_at: '2026-08-23T20:00:00.000Z',
}

const SUMMARY: OutingFixSummary = {
  outings: [{ outing_id: 'outing-1', accepted_fix_count: 7 }],
  unassigned_accepted_fix_count: 3,
  total_accepted_fix_count: 10,
}

describe('startOutingRuntime [DON-270]', () => {
  it('acknowledges only a verified mission change and retains independent errors [DON-419]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    store.endOuting.mockRejectedValueOnce(new Error("Error invoking remote method 'test': Error: Reply lost"))
    store.listOutings.mockRejectedValueOnce(new Error("Error invoking remote method 'read': Error: Read failed"))
    await runtime.endOuting(FIRST_OUTING.id)
    runtime.acknowledge('mission-1')
    expect(states.at(-1)).toMatchObject({ error: 'Read failed', mutationError: 'Reply lost' })
    store.readOutingFixSummary.mockRejectedValueOnce(new Error('Count failed'))
    await runtime.retry('mission-1')
    runtime.acknowledge('mission-2')
    expect(states.at(-1)).toMatchObject({ error: null, mutationError: 'Reply lost' })
    runtime.acknowledge('mission-1')
    expect(states.at(-1)).toMatchObject({ summaryError: 'Count failed', mutationError: null })
    expect(store.endOuting).toHaveBeenCalledOnce()
  })

  it('ends a day at the moment it was asked for, however long approval takes [DON-220]', async () => {
    vi.useFakeTimers({ now: new Date('2026-08-23T22:00:00.000Z') })
    try {
      const store = createStore()
      store.endOuting.mockImplementationOnce(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        return FIRST_OUTING
      })
      const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: () => undefined })
      await runtime.refreshMission('mission-1')
      await runtime.endOuting(FIRST_OUTING.id)
      expect(store.endOuting).toHaveBeenCalledWith({ mission_id: 'mission-1', outing_id: FIRST_OUTING.id, ended_at: '2026-08-23T22:00:00.000Z' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps verified boundaries on rejected edits but requires a complete reload after failure [DON-400]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    store.endOuting.mockRejectedValueOnce(new Error('End before start'))
    await runtime.endOuting(FIRST_OUTING.id, FIRST_OUTING.started_at)
    expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING], error: null, mutationError: 'End before start' })
    store.listOutings.mockRejectedValueOnce(new Error('Read failed'))
    await runtime.refreshMission('mission-1')
    expect(states.at(-1)).toMatchObject({ trailOutings: null, error: 'Read failed' })
    await runtime.retry('mission-1')
    expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING] })
    await runtime.refreshMission(null)
    expect(states.at(-1)).toMatchObject({ trailOutings: null })
  })

  it('keeps verified times editable during a slow count and after timeout [DON-419]', async () => {
    const store = createStore()
    let failCount!: (error: Error) => void
    store.readOutingFixSummary.mockImplementationOnce(() => new Promise((_resolve, reject) => { failCount = reject }))
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    const pending = runtime.refreshMission('mission-1')
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({
      trailOutings: [FIRST_OUTING], loading: false, fixSummary: null, outings: [FIRST_OUTING],
    }))
    failCount(new Error('Count failed'))
    await pending
    expect(states.at(-1)).toMatchObject({
      trailOutings: [FIRST_OUTING], error: null, summaryError: 'Count failed', loading: false, fixSummary: null, outings: [FIRST_OUTING],
    })
    expect(await runtime.endOuting(FIRST_OUTING.id)).not.toBeNull()
    expect(store.endOuting).toHaveBeenCalledOnce()
    expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING], outings: [FIRST_OUTING], fixSummary: SUMMARY })
  })

  it('retries counts alone without invalidating verified times or clearing an action error [DON-419]', async () => {
    const store = createStore()
    let release!: (outings: Outing[]) => void
    store.listOutings.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    store.readOutingFixSummary.mockRejectedValueOnce(new Error('Count failed'))
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    const pending = runtime.refreshMission('mission-1')
    await Promise.resolve()
    release([FIRST_OUTING])
    await pending
    expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING], summaryError: 'Count failed' })
    store.endOuting.mockRejectedValueOnce(new Error('End failed'))
    store.readOutingFixSummary.mockRejectedValueOnce(new Error('Count still unavailable'))
    await runtime.endOuting(FIRST_OUTING.id)
    expect(states.at(-1)).toMatchObject({ summaryError: 'Count still unavailable', mutationError: 'End failed' })
    await runtime.retry('mission-2')
    expect(store.readOutingFixSummary).toHaveBeenCalledTimes(2)
    await runtime.retry('mission-1')
    expect(store.listOutings).toHaveBeenCalledTimes(2)
    expect(states.at(-1)).toMatchObject({ fixSummary: SUMMARY, summaryError: null, mutationError: 'End failed' })
  })

  it('checks for committed Start and End actions after lost replies without repeating writes [DON-419]', async () => {
    const store = createStore()
    const closed = { ...FIRST_OUTING, ended_at: '2026-08-23T23:00:00.000Z' }
    store.listOutings.mockResolvedValueOnce([]).mockResolvedValueOnce([FIRST_OUTING]).mockResolvedValueOnce([closed])
    store.createOuting.mockRejectedValueOnce(new Error('Start reply lost'))
    store.endOuting.mockRejectedValueOnce(new Error('End reply lost'))
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    await runtime.startOuting()
    expect(states.at(-1)).toMatchObject({ outings: [FIRST_OUTING], mutationError: 'Start reply lost' })
    await runtime.endOuting(FIRST_OUTING.id)
    expect(states.at(-1)).toMatchObject({ outings: [closed], trailOutings: [closed], mutationError: 'End reply lost' })
    expect(store.createOuting).toHaveBeenCalledOnce()
    expect(store.endOuting).toHaveBeenCalledOnce()
  })

  it('finishes saving without waiting for counts and discards late results after a switch [DON-419]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    let release!: (summary: OutingFixSummary) => void
    store.readOutingFixSummary.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    store.listOutings.mockResolvedValueOnce([{ ...FIRST_OUTING, ended_at: '2026-08-23T23:00:00.000Z' }])
    const save = runtime.endOuting(FIRST_OUTING.id)
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ saving: false, loading: false, fixSummary: null }))
    expect(await save).not.toBeNull()
    store.listOutings.mockResolvedValueOnce([])
    store.readOutingFixSummary.mockRejectedValueOnce(new Error('New count failed'))
    await runtime.refreshMission('mission-2')
    release(SUMMARY)
    await Promise.resolve()
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-2', outings: [], fixSummary: null, summaryError: 'New count failed' })
  })

  it('ignores a late list from another mission [DON-400]', async () => {
    const store = createStore()
    let release!: (outings: Outing[]) => void
    store.listOutings.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValueOnce([])
    store.readOutingFixSummary.mockRejectedValueOnce(new Error('Count failed'))
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    const stale = runtime.refreshMission('mission-1')
    await Promise.resolve()
    expect(states.at(-1)).toMatchObject({ trailOutings: null, loading: true })
    await runtime.refreshMission('mission-2')
    release([FIRST_OUTING])
    await stale
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-2', trailOutings: [], error: null })
  })

  it('hydrates outings and the worker-computed Unassigned summary after restart', async () => {
    const states: unknown[] = []
    const runtime = await startOutingRuntime({
      outingStore: createStore(),
      applyRuntime: (state) => states.push(state),
    })

    await runtime.refreshMission('mission-1')

    expect(states.at(-1)).toMatchObject({
      activeMissionId: 'mission-1',
      outings: [FIRST_OUTING],
      fixSummary: SUMMARY,
      loading: false,
      error: null,
    })
  })

  it('returns edit failures to the draft and allows retry without filling omitted times [DON-417]', async () => {
    const store = createStore()
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    await runtime.refreshMission('mission-1')
    store.renameOuting.mockRejectedValueOnce(new Error("Error invoking remote method 'rename': Error: Name write failed"))
    await expect(runtime.renameOuting('outing-1', 'Night')).rejects.toThrow(/^Name write failed$/u)
    const changes = { label: 'Night', ended_at: '2026-08-23T23:00:00.777Z' }
    store.editOutingBoundaries.mockRejectedValueOnce(new Error('Time write failed'))
    await expect(runtime.editOutingBoundaries('outing-1', changes)).rejects.toThrow('Time write failed')
    expect(states.at(-1)).toMatchObject({ error: null, saving: false, outings: [FIRST_OUTING], fixSummary: SUMMARY })
    await runtime.editOutingBoundaries('outing-1', changes)
    expect(store.editOutingBoundaries).toHaveBeenLastCalledWith({
      mission_id: 'mission-1', outing_id: 'outing-1', ...changes,
    })
    expect(store.listOutings).toHaveBeenCalledTimes(2)
  })

  it('uses explicit lifecycle mutations and refreshes derived state', async () => {
    const store = createStore()
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: vi.fn(),
    })
    await runtime.refreshMission('mission-1')

    await runtime.startOuting({ label: 'Night search' })
    await runtime.renameOuting('outing-1', 'Night search A')
    await runtime.editOutingBoundaries('outing-1', {
      started_at: '2026-08-23T19:30:00.000Z',
      ended_at: null,
    })
    await runtime.endOuting('outing-1')

    expect(store.createOuting).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      label: 'Night search',
    })
    expect(store.renameOuting).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      outing_id: 'outing-1',
      label: 'Night search A',
    })
    expect(store.editOutingBoundaries).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      outing_id: 'outing-1',
      started_at: '2026-08-23T19:30:00.000Z',
      ended_at: null,
    })
    expect(store.endOuting).toHaveBeenCalledWith({
      mission_id: 'mission-1',
      outing_id: 'outing-1',
      ended_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u),
    })
  })

  it('cancels a stale summary read when mission context changes', async () => {
    const store = createStore()
    let releaseFirst: (summary: OutingFixSummary) => void = () => undefined
    store.readOutingFixSummary
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve }))
      .mockResolvedValueOnce(SUMMARY)
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: vi.fn(),
    })

    const firstRefresh = runtime.refreshMission('mission-1')
    await Promise.resolve()
    const secondRefresh = runtime.refreshMission('mission-2')
    releaseFirst(SUMMARY)
    await Promise.all([firstRefresh, secondRefresh])

    expect(store.cancelOutingFixSummary).toHaveBeenCalledTimes(1)
    expect(store.cancelOutingFixSummary).toHaveBeenCalledWith(expect.stringMatching(/^outing-summary-/u))
  })

  it('clears prior boundaries before waiting for a same-mission cancellation [DON-400]', async () => {
    const store = createStore()
    let releaseCount!: (summary: OutingFixSummary) => void
    let releaseCancel!: (cancelled: boolean) => void
    store.readOutingFixSummary.mockImplementationOnce(() => new Promise(resolve => { releaseCount = resolve }))
    store.cancelOutingFixSummary.mockImplementationOnce(() => new Promise(resolve => { releaseCancel = resolve }))
    const states: unknown[] = []
    const runtime = await startOutingRuntime({ outingStore: store, applyRuntime: state => states.push(state) })
    const first = runtime.refreshMission('mission-1')
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING] }))
    store.listOutings.mockResolvedValueOnce([])
    const second = runtime.refreshMission('mission-1')
    const during = states.at(-1)
    releaseCount(SUMMARY)
    releaseCancel(true)
    await Promise.all([first, second])
    expect(during).toMatchObject({ trailOutings: null, loading: true })
    expect(states.at(-1)).toMatchObject({ trailOutings: [], loading: false })
  })

  it('does not let a stale clear resume after cancellation and replace a newer mission', async () => {
    let releaseFirstSummary: (summary: OutingFixSummary) => void = () => undefined
    let releaseCancellation: (cancelled: boolean) => void = () => undefined
    const store = createStore()
    store.readOutingFixSummary
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirstSummary = resolve }))
      .mockResolvedValueOnce(SUMMARY)
    store.cancelOutingFixSummary.mockImplementationOnce(() =>
      new Promise((resolve) => { releaseCancellation = resolve }))
    const states: Array<{ readonly activeMissionId: string | null }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })

    const firstRefresh = runtime.refreshMission('mission-a')
    await Promise.resolve()
    const staleClear = runtime.refreshMission(null)
    expect(states.at(-1)).toMatchObject({ trailOutings: null })
    await Promise.resolve()
    await runtime.refreshMission('mission-b')

    expect(states.at(-1)?.activeMissionId).toBe('mission-b')

    releaseCancellation(true)
    releaseFirstSummary(SUMMARY)
    await Promise.all([firstRefresh, staleClear])
    expect(states.at(-1)).toMatchObject({ trailOutings: [FIRST_OUTING] })

    expect(states.at(-1)?.activeMissionId).toBe('mission-b')
  })

  it('clears prior data immediately and loads a new mission without waiting for cancellation', async () => {
    let releaseSecondSummary: (summary: OutingFixSummary) => void = () => undefined
    let releaseCancellation: (cancelled: boolean) => void = () => undefined
    const store = createStore()
    store.listOutings.mockImplementation((missionId) => Promise.resolve(
      missionId === 'mission-a' ? [{ ...FIRST_OUTING, mission_id: 'mission-a' }] : [],
    ))
    store.readOutingFixSummary
      .mockResolvedValueOnce(SUMMARY)
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecondSummary = resolve }))
      .mockResolvedValueOnce(SUMMARY)
    store.cancelOutingFixSummary.mockImplementationOnce(() =>
      new Promise((resolve) => { releaseCancellation = resolve }))
    const states: Array<{
      readonly activeMissionId: string | null
      readonly outings: readonly Outing[]
      readonly fixSummary: OutingFixSummary | null
      readonly loading: boolean
    }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')

    const heldARefresh = runtime.refreshMission('mission-a')
    await Promise.resolve()
    const missionBRefresh = runtime.refreshMission('mission-b')
    const stateDuringCancellation = states.at(-1)

    await missionBRefresh
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-b', loading: false })
    releaseCancellation(true)
    releaseSecondSummary(SUMMARY)
    await Promise.all([heldARefresh, missionBRefresh])

    expect(stateDuringCancellation).toMatchObject({
      activeMissionId: 'mission-b',
      outings: [],
      fixSummary: null,
      loading: true,
    })
  })

  it('does not restore a stale mission after an in-flight mutation completes', async () => {
    let releaseCreate: (outing: Outing) => void = () => undefined
    const store = createStore()
    store.createOuting.mockImplementationOnce(() =>
      new Promise((resolve) => { releaseCreate = resolve }))
    const states: Array<{ readonly activeMissionId: string | null }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-1')

    const pendingCreate = runtime.startOuting()
    await Promise.resolve()
    await runtime.refreshMission('mission-2')
    releaseCreate(FIRST_OUTING)
    const staleResult = await pendingCreate

    expect(staleResult).toBeNull()
    expect(states.at(-1)?.activeMissionId).toBe('mission-2')
    expect(store.listOutings.mock.calls.map(([missionId]) => missionId)).toEqual([
      'mission-1',
      'mission-2',
    ])
  })

  it('does not let an older mission mutation block or clear saving for the current mission', async () => {
    let releaseFirstCreate: (outing: Outing) => void = () => undefined
    let releaseSecondCreate: (outing: Outing) => void = () => undefined
    const store = createStore()
    store.listOutings.mockImplementation((missionId) => Promise.resolve(
      missionId === 'mission-b' ? [] : [{ ...FIRST_OUTING, mission_id: 'mission-a' }],
    ))
    store.createOuting
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirstCreate = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecondCreate = resolve }))
    const states: Array<{
      readonly activeMissionId: string | null
      readonly saving: boolean
    }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')

    const firstCreate = runtime.startOuting()
    await Promise.resolve()
    await runtime.refreshMission('mission-b')
    const secondCreate = runtime.startOuting()
    await Promise.resolve()

    expect(store.createOuting).toHaveBeenCalledTimes(2)
    expect(store.createOuting).toHaveBeenNthCalledWith(2, {
      mission_id: 'mission-b',
      label: 'Outing 1',
    })
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-b', saving: true })

    releaseFirstCreate({ ...FIRST_OUTING, mission_id: 'mission-a' })
    await firstCreate
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-b', saving: true })

    releaseSecondCreate({ ...FIRST_OUTING, mission_id: 'mission-b' })
    await secondCreate
    expect(states.at(-1)).toMatchObject({ activeMissionId: 'mission-b', saving: false })
  })

  it('clears prior mission outings and blocks mutations until hydration completes', async () => {
    let releaseMissionBList!: (outings: Outing[]) => void
    const store = createStore()
    store.listOutings.mockResolvedValueOnce([{ ...FIRST_OUTING, mission_id: 'mission-a' }])
      .mockImplementationOnce(() => new Promise(resolve => { releaseMissionBList = resolve }))
    const states: Array<{
      readonly activeMissionId: string | null
      readonly outings: readonly Outing[]
      readonly fixSummary: OutingFixSummary | null
      readonly loading: boolean
    }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })
    await runtime.refreshMission('mission-a')

    const missionBRefresh = runtime.refreshMission('mission-b')
    await Promise.resolve()
    const stateDuringHydration = states.at(-1)
    const blockedMutation = runtime.startOuting()
    await Promise.resolve()
    const createCallsDuringHydration = store.createOuting.mock.calls.length

    releaseMissionBList([])
    const [, blockedResult] = await Promise.all([missionBRefresh, blockedMutation])

    expect(stateDuringHydration).toMatchObject({
      activeMissionId: 'mission-b',
      outings: [],
      fixSummary: null,
      loading: true,
    })
    expect(createCallsDuringHydration).toBe(0)
    expect(blockedResult).toBeNull()
  })

  it('keeps mutations blocked when mission hydration fails', async () => {
    const store = createStore()
    store.listOutings.mockRejectedValueOnce(new Error('List unavailable'))
    const states: Array<{
      readonly activeMissionId: string | null
      readonly loading: boolean
      readonly error: string | null
    }> = []
    const runtime = await startOutingRuntime({
      outingStore: store,
      applyRuntime: (state) => states.push(state),
    })

    await runtime.refreshMission('mission-b')
    const result = await runtime.startOuting()

    expect(states.at(-1)).toMatchObject({
      activeMissionId: 'mission-b',
      loading: false,
      error: 'List unavailable',
    })
    expect(result).toBeNull()
    expect(store.createOuting).not.toHaveBeenCalled()
  })
})

function createStore() {
  return {
    listOutings: vi.fn().mockResolvedValue([FIRST_OUTING]),
    createOuting: vi.fn().mockResolvedValue(FIRST_OUTING),
    endOuting: vi.fn().mockResolvedValue({ ...FIRST_OUTING, ended_at: '2026-08-23T22:00:00.000Z' }),
    renameOuting: vi.fn().mockResolvedValue(FIRST_OUTING),
    editOutingBoundaries: vi.fn().mockResolvedValue(FIRST_OUTING),
    readOutingFixSummary: vi.fn().mockResolvedValue(SUMMARY),
    cancelOutingFixSummary: vi.fn().mockResolvedValue(true),
  }
}
