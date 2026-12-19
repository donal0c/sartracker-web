import { describe, expect, it, vi } from 'vitest'

import {
  createDeferredMissionEvidenceQueue,
} from '../../src/features/tracking/deferred-mission-evidence'

function createDeferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolvePromise: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

describe('deferred mission evidence queue [DON-276]', () => {
  it.each(['resume', 'stop'])('holds queued fixes through an edit during a write until %s [DON-420]', async (end) => {
    let loading = false
    const first = createDeferred<void>()
    const persist = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const markEvidenceLoss = vi.fn().mockResolvedValue(undefined)
    const complete = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 3, persist, markEvidenceLoss, isPaused: () => loading,
      beginObservation: missionId => ({ missionId, complete }),
    })
    queue.enqueue('mission-1', 'first')
    queue.requestFlushMission('mission-1')
    loading = true
    queue.enqueue('mission-1', 'second')
    first.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(persist).toHaveBeenCalledTimes(1)
    expect(queue.pendingCount()).toBe(1)
    expect(complete).toHaveBeenCalledOnce()
    if (end === 'resume') {
      loading = false
      await queue.flushMission('mission-1')
      expect(persist).toHaveBeenLastCalledWith('mission-1', 'second')
      expect(markEvidenceLoss).not.toHaveBeenCalled()
    } else {
      await queue.settleForStop(() => false)
      expect(markEvidenceLoss).toHaveBeenCalledWith('mission-1', 'renderer_pending_evidence_lost')
    }
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('does not allow an unreserved enqueue to steal transport capacity [A-R14]', async () => {
    const persist = vi.fn().mockResolvedValue(undefined)
    const queue = createDeferredMissionEvidenceQueue<string>({ capacity: 1,
      beginObservation: (missionId) => ({ missionId, complete: vi.fn() }),
      persist, markEvidenceLoss: vi.fn().mockResolvedValue(undefined) })
    const release = await queue.reserveCapacity()
    queue.enqueue('mission-1', 'unreserved')
    expect(queue.pendingCount()).toBe(0)
    // Conversion from reservation to synchronous admission cannot yield.
    release()
    queue.enqueue('mission-1', 'reserved-fix')
    await queue.flushMission('mission-1')
    expect(persist.mock.calls).toEqual([['mission-1', 'reserved-fix']])
  })
  it('reserves capacity for an in-flight retiring transport [AUD-13]', async () => {
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 1, beginObservation: (missionId) => ({ missionId, complete: vi.fn() }),
      persist: vi.fn().mockResolvedValue(undefined), markEvidenceLoss: vi.fn(),
    })
    expect(queue.reserveCapacity).toBeTypeOf('function')
    const release = await queue.reserveCapacity()
    let acquired = false
    const controller = new AbortController()
    const waiting = queue.reserveCapacity(controller.signal).then(() => { acquired = true })
    await Promise.resolve()
    expect(acquired).toBe(false)
    release()
    queue.enqueue('mission-1', 'old-in-flight-fix')
    await Promise.resolve()
    expect(acquired).toBe(false)
    controller.abort()
    await expect(waiting).rejects.toThrow()
    await queue.flushMission('mission-1')
    const releaseNext = await queue.reserveCapacity()
    releaseNext()
    releaseNext()
  })

  it('reports every discarded payload even when the durable mission loss marker coalesces', async () => {
    const onEvidenceLoss = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 1, beginObservation: (missionId) => ({ missionId, complete: vi.fn() }),
      persist: vi.fn().mockResolvedValue(undefined), markEvidenceLoss: vi.fn().mockResolvedValue(undefined),
      onEvidenceLoss,
    })
    queue.enqueue('mission-1', 'retained')
    queue.enqueue('mission-1', 'lost-a')
    queue.enqueue('mission-1', 'lost-b')
    expect(onEvidenceLoss.mock.calls).toEqual([
      ['mission-1', 'renderer_pending_capacity_exhausted'],
      ['mission-1', 'renderer_pending_capacity_exhausted'],
    ])
    await queue.flushMission('mission-1')
  })

  it('holds the producer at capacity until a retained write settles and permits cancellation of the wait', async () => {
    const write = createDeferred<void>()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 1,
      beginObservation: (missionId) => ({ missionId, complete: vi.fn() }),
      persist: () => write.promise,
      markEvidenceLoss: vi.fn(),
    })
    queue.enqueue('mission-1', 'fix-a')
    queue.requestFlushMission('mission-1')
    const controller = new AbortController()
    const cancelled = vi.fn()
    const available = vi.fn()
    const cancelledWait = queue.waitForCapacity(controller.signal).then(cancelled)
    const capacityWait = queue.waitForCapacity().then(available)
    await Promise.resolve()
    expect(available).not.toHaveBeenCalled()
    controller.abort()
    await cancelledWait
    expect(cancelled).toHaveBeenCalledOnce()
    expect(queue.pendingCount()).toBe(1)
    expect(available).not.toHaveBeenCalled()
    write.resolve()
    await capacityWait
    expect(queue.pendingCount()).toBe(0)
    expect(available).toHaveBeenCalledOnce()
  })

  it('reports each original persistence failure even when its durable loss marker is coalesced', async () => {
    const failures = [
      Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }),
      Object.assign(new Error('writer busy'), { code: 'SQLITE_BUSY' }),
    ]
    const report = vi.fn()
    const marker = vi.fn().mockResolvedValue(undefined)
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 8,
      beginObservation: (missionId) => ({ missionId, complete: vi.fn() }),
      persist: vi.fn().mockRejectedValueOnce(failures[0]).mockRejectedValueOnce(failures[1]),
      markEvidenceLoss: marker,
      onPersistenceFailure: report,
    })
    queue.enqueue('mission-1', 'fix-a')
    queue.enqueue('mission-1', 'fix-b')
    await queue.flushMission('mission-1')
    expect(report.mock.calls).toEqual([
      ['mission-1', failures[0]], ['mission-1', failures[1]],
    ])
    expect(marker).toHaveBeenCalledOnce()
  })

  it('uses one guardian observation for every retained mission payload', async () => {
    const observations: Array<{ missionId: string | null; complete: ReturnType<typeof vi.fn> }> = []
    const persist = vi.fn(async (_missionId: string, payload: string) => payload)
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 8,
      beginObservation: (missionId) => {
        const observation = { missionId, complete: vi.fn() }
        observations.push(observation)
        return observation
      },
      persist,
      markEvidenceLoss: vi.fn(),
    })

    queue.enqueue('mission-1', 'fix-a')
    queue.enqueue('mission-1', 'fix-b')

    expect(queue.pendingCount('mission-1')).toBe(2)
    expect(observations[0]?.complete).not.toHaveBeenCalled()
    expect(observations[1]?.complete).toHaveBeenCalledOnce()

    await queue.flushMission('mission-1')

    expect(persist.mock.calls).toEqual([
      ['mission-1', 'fix-a'],
      ['mission-1', 'fix-b'],
    ])
    expect(observations[0]?.complete).toHaveBeenCalledOnce()
    expect(observations[1]?.complete).toHaveBeenCalledOnce()
    expect(queue.pendingCount('mission-1')).toBe(0)
  })

  it('coalesces only an exact represented payload while retaining its guardian', async () => {
    const firstComplete = vi.fn()
    const duplicateComplete = vi.fn()
    const persist = vi.fn().mockResolvedValue(undefined)
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 2,
      beginObservation: vi.fn(),
      persist,
      markEvidenceLoss: vi.fn(),
      payloadKey: (payload) => payload,
    })

    queue.enqueueOwned('mission-1', 'fix-a', {
      missionId: 'mission-1', complete: firstComplete,
    })
    queue.enqueueOwned('mission-1', 'fix-a', {
      missionId: 'mission-1', complete: duplicateComplete,
    })

    expect(queue.pendingCount()).toBe(1)
    expect(firstComplete).not.toHaveBeenCalled()
    expect(duplicateComplete).toHaveBeenCalledOnce()

    await queue.flushMission('mission-1')
    expect(persist).toHaveBeenCalledOnce()
    expect(firstComplete).toHaveBeenCalledOnce()
  })

  it('applies its capacity globally across missions', async () => {
    const marker = vi.fn().mockResolvedValue(undefined)
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 2,
      beginObservation: vi.fn(),
      persist: vi.fn().mockResolvedValue(undefined),
      markEvidenceLoss: marker,
      payloadKey: (payload) => payload,
    })

    queue.enqueueOwned('mission-a', 'fix-a', {
      missionId: 'mission-a', complete: vi.fn(),
    })
    queue.enqueueOwned('mission-b', 'fix-b', {
      missionId: 'mission-b', complete: vi.fn(),
    })
    queue.enqueueOwned('mission-c', 'fix-c', {
      missionId: 'mission-c', complete: vi.fn(),
    })

    expect(queue.pendingCount()).toBe(2)
    await vi.waitFor(() => expect(marker).toHaveBeenCalledWith(
      'mission-c',
      'renderer_pending_capacity_exhausted',
    ))
    await queue.settleForStop(() => true)
  })

  it('refuses Finish actionably while participant scope is unavailable without discharging tokens', async () => {
    const complete = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 8,
      beginObservation: (missionId) => ({ missionId, complete }),
      persist: vi.fn(),
      markEvidenceLoss: vi.fn(),
    })
    queue.enqueue('mission-1', 'fix-a')

    await expect(queue.settleMissionForFinish('mission-1', false)).rejects.toThrow(
      /participant scope.*retry Finish/iu,
    )
    expect(complete).not.toHaveBeenCalled()
    expect(queue.pendingCount('mission-1')).toBe(1)
  })

  it('refuses ownership when the mission observation scope closed before transfer', () => {
    const complete = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 8,
      beginObservation: () => ({ missionId: null, complete }),
      persist: vi.fn(),
      markEvidenceLoss: vi.fn(),
    })

    expect(queue.enqueue('mission-1', 'fix-a')).toBe(false)
    expect(queue.pendingCount()).toBe(0)
    expect(complete).not.toHaveBeenCalled()
  })

  it('bounds retained payloads and coalesces overflow under one durable loss owner', async () => {
    const completions: Array<ReturnType<typeof vi.fn>> = []
    const marker = vi.fn().mockResolvedValue(undefined)
    const firstPersistence = createDeferred<string>()
    let persistenceCount = 0
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 2,
      beginObservation: (missionId) => {
        const complete = vi.fn()
        completions.push(complete)
        return { missionId, complete }
      },
      persist: vi.fn(async (_missionId, payload) => {
        persistenceCount += 1
        return persistenceCount === 1 ? firstPersistence.promise : payload
      }),
      markEvidenceLoss: marker,
      payloadKey: (payload) => payload,
    })

    queue.enqueue('mission-1', 'fix-a')
    queue.requestFlushMission('mission-1')
    queue.enqueue('mission-1', 'fix-b')
    for (let index = 0; index < 1_000; index += 1) {
      queue.enqueue('mission-1', `overflow-${index}`)
    }
    await vi.waitFor(() => expect(marker).toHaveBeenCalledOnce())

    expect(queue.pendingCount('mission-1')).toBeLessThanOrEqual(2)
    expect(marker).toHaveBeenCalledWith(
      'mission-1',
      'renderer_pending_capacity_exhausted',
    )
    expect(completions[0]).not.toHaveBeenCalled()
    expect(completions.slice(1).every((complete) => complete.mock.calls.length === 1))
      .toBe(true)

    firstPersistence.resolve('fix-a')
    await queue.settleForStop(() => true)

    expect(marker).toHaveBeenCalledOnce()
    expect(completions.every((complete) => complete.mock.calls.length === 1)).toBe(true)
    expect(queue.pendingCount('mission-1')).toBe(0)
  })

  it('retains its guardian when a durable loss marker fails and retries explicitly', async () => {
    const guardian = vi.fn()
    const redundant = vi.fn()
    const marker = vi.fn()
      .mockRejectedValueOnce(new Error('marker unavailable'))
      .mockResolvedValue(undefined)
    const persistence = createDeferred<string>()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 1,
      beginObservation: vi.fn(),
      persist: async () => persistence.promise,
      markEvidenceLoss: marker,
    })

    expect(queue.enqueueOwned(
      'mission-1',
      'fix-a',
      { missionId: 'mission-1', complete: guardian },
    )).toBe(true)
    queue.requestFlushMission('mission-1')
    expect(queue.enqueueOwned(
      'mission-1',
      'fix-b',
      { missionId: 'mission-1', complete: redundant },
    )).toBe(true)
    await vi.waitFor(() => expect(marker).toHaveBeenCalledOnce())
    expect(guardian).not.toHaveBeenCalled()

    persistence.resolve('fix-a')
    queue.requestFlushMission('mission-1')
    await vi.waitFor(() => expect(marker).toHaveBeenCalledTimes(2))
    await expect(queue.flushMission('mission-1')).resolves.toBeUndefined()
    expect(marker).toHaveBeenCalledTimes(2)
    expect(guardian).toHaveBeenCalledOnce()
    expect(redundant).toHaveBeenCalledOnce()
  })

  it('resumes bounded FIFO retention when capacity becomes available after overflow', async () => {
    const firstPersistence = createDeferred<string>()
    const lossMarker = createDeferred<void>()
    const persist = vi.fn()
      .mockReturnValueOnce(firstPersistence.promise)
      .mockResolvedValue('persisted')
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 1,
      beginObservation: vi.fn(),
      persist,
      markEvidenceLoss: vi.fn(() => lossMarker.promise),
      payloadKey: (payload) => payload,
    })

    queue.enqueueOwned('mission-1', 'fix-a', {
      missionId: 'mission-1', complete: vi.fn(),
    })
    queue.requestFlushMission('mission-1')
    queue.enqueueOwned('mission-1', 'overflow-b', {
      missionId: 'mission-1', complete: vi.fn(),
    })
    firstPersistence.resolve('fix-a')
    await vi.waitFor(() => expect(queue.pendingCount('mission-1')).toBe(0))

    queue.enqueueOwned('mission-1', 'fix-c', {
      missionId: 'mission-1', complete: vi.fn(),
    })
    expect(queue.pendingCount('mission-1')).toBe(1)

    lossMarker.resolve()
    await queue.flushMission('mission-1')
    expect(persist.mock.calls.map(([, payload]) => payload)).toEqual([
      'fix-a',
      'fix-c',
    ])
  })

  it('waits every stop obligation, including a state admitted during the stop barrier', async () => {
    const missionAPersistence = createDeferred<string>()
    const missionBLossMarker = createDeferred<void>()
    const missionAGuardian = vi.fn()
    const missionBGuardian = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 2,
      beginObservation: vi.fn(),
      persist: vi.fn((missionId) =>
        missionId === 'mission-a' ? missionAPersistence.promise : Promise.resolve('ok')),
      markEvidenceLoss: vi.fn((missionId) =>
        missionId === 'mission-b' ? missionBLossMarker.promise : Promise.resolve()),
    })

    queue.enqueueOwned('mission-a', 'fix-a', {
      missionId: 'mission-a', complete: missionAGuardian,
    })
    let stopSettled = false
    const stop = queue.settleForStop(() => true).then(() => {
      stopSettled = true
    })
    queue.enqueueOwned('mission-b', 'late-fix-b', {
      missionId: 'mission-b', complete: missionBGuardian,
    })

    missionAPersistence.resolve('fix-a')
    await vi.waitFor(() => expect(missionAGuardian).toHaveBeenCalledOnce())
    expect(stopSettled).toBe(false)
    expect(missionBGuardian).not.toHaveBeenCalled()

    missionBLossMarker.resolve()
    await stop
    expect(missionBGuardian).toHaveBeenCalledOnce()
  })

  it('waits other missions before reporting one failed stop marker', async () => {
    const missionBMarker = createDeferred<void>()
    const missionBGuardian = vi.fn()
    const queue = createDeferredMissionEvidenceQueue<string>({
      capacity: 2,
      beginObservation: vi.fn(),
      persist: vi.fn(),
      markEvidenceLoss: vi.fn((missionId) =>
        missionId === 'mission-a'
          ? Promise.reject(new Error('mission-a marker failed'))
          : missionBMarker.promise),
    })
    queue.enqueueOwned('mission-a', 'fix-a', {
      missionId: 'mission-a', complete: vi.fn(),
    })
    queue.enqueueOwned('mission-b', 'fix-b', {
      missionId: 'mission-b', complete: missionBGuardian,
    })

    let stopRejected = false
    const stop = queue.settleForStop(() => false).catch((error: unknown) => {
      stopRejected = true
      throw error
    })
    await vi.waitFor(() => expect(queue.pendingCount()).toBe(0))
    expect(stopRejected).toBe(false)
    expect(missionBGuardian).not.toHaveBeenCalled()

    missionBMarker.resolve()
    await expect(stop).rejects.toThrow('mission-a marker failed')
    expect(missionBGuardian).toHaveBeenCalledOnce()
  })
})
