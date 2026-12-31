import { describe, expect, it, vi } from 'vitest'

import { createLiveChunkWriter, type PersistJoinableHistoryChunks } from '../../src/features/tracking/live-chunk-writer'
import type { TrackingHistoryChunkPersistenceInput } from '../../src/features/tracking/polling-manager'
import type { NormalizedTrackingPosition } from '../../src/features/tracking/tracking-types'

const AT = '2026-12-30T10:00:00.000Z'

/** One device's live chunk holding `rows` fixes one second apart. */
function chunk(deviceId: string, rows = 1): TrackingHistoryChunkPersistenceInput {
  const positions = Array.from({ length: rows }, (_, index): NormalizedTrackingPosition => ({
    id: `${deviceId}-${index}`, device_id: deviceId, lat: 52.1, lon: -9.7, altitude: null, speed: null, battery: null,
    accuracy: null, timestamp: new Date(Date.parse(AT) + index * 1_000).toISOString(), timestamp_source: 'fix',
    fix_time_unverified: false, source: 'traccar', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }))
  return {
    phase: 'incremental', expectedMissionId: 'mission-a', deviceId, historyFrom: AT, reconciledFrom: AT,
    reconciledUntil: new Date(Date.parse(AT) + rows * 1_000).toISOString(), positions,
  }
}

/** A one-at-a-time save queue like the app's; each write waits for `finishNext`. */
function createQueue() {
  const log: string[][] = []
  const finishers: (() => void)[] = []
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <Result>(names: () => string[], result: () => Result): Promise<Result> => {
    const run = tail.then(async () => {
      log.push(names())
      await new Promise<void>((resolve) => { finishers.push(resolve) })
      return result()
    })
    tail = run.catch(() => undefined)
    return run
  }
  const persistJoined = vi.fn<PersistJoinableHistoryChunks>((takeInputs) => {
    const answers = enqueue(
      () => takeInputs().map(({ deviceId }) => deviceId),
      () => takeInputs().map(({ deviceId, positions }) => deviceId === 'bad'
        ? Promise.reject(new Error('not in mission')) : Promise.resolve({ keptPositions: positions })),
    )
    const queuedAs = tail
    return { isLastQueued: () => tail === queuedAs, answers }
  })
  const persistChunk = vi.fn((input: TrackingHistoryChunkPersistenceInput) => enqueue(
    () => [`alone ${input.deviceId}`], () => ({ changed: true, keptPositions: input.positions }),
  ))
  /** Finishes the write now running and lets the next one start. */
  const finishNext = async () => {
    await vi.waitFor(() => { expect(finishers.length).toBeGreaterThan(0) })
    finishers.shift()!()
    await new Promise((resolve) => { setTimeout(resolve, 0) })
  }
  const save = createLiveChunkWriter({ persistJoined, persistChunk, yieldBetweenPieces: async () => undefined })
  return { log, enqueue, persistJoined, persistChunk, finishNext, save }
}

describe('live chunk writer [audit P1]', () => {
  it('shares one write behind a busy disk until its turn comes', async () => {
    const { log, enqueue, finishNext, save } = createQueue()
    void enqueue(() => ['running save'], () => undefined)
    const saves = [save(chunk('a')), save(chunk('b')), save(chunk('c'))]
    await finishNext()
    // Its turn has come, so a newcomer queues its own write.
    saves.push(save(chunk('d')))
    await finishNext()
    await finishNext()
    await Promise.all(saves)
    expect(log).toEqual([['running save'], ['a', 'b', 'c'], ['d']])
  })

  it('never lets a chunk pass a save queued before it', async () => {
    const { log, enqueue, finishNext, save } = createQueue()
    void enqueue(() => ['running save'], () => undefined)
    const saves = [save(chunk('a'))]
    void enqueue(() => ['later save'], () => undefined)
    saves.push(save(chunk('b')), save(chunk('big', 300)), save(chunk('c')))
    for (let index = 0; index < 7; index += 1) await finishNext()
    await Promise.all(saves)
    // As on their own, a large chunk's later pieces queue behind newer saves.
    expect(log).toEqual([['running save'], ['a'], ['later save'], ['b'], ['alone big'], ['c'], ['alone big']])
  })

  it('starts another write when a queued one has no room, and saves an oversized chunk in pieces', async () => {
    const { log, enqueue, finishNext, save, persistChunk } = createQueue()
    void enqueue(() => ['running save'], () => undefined)
    const saves = [save(chunk('a', 200)), save(chunk('b', 100)), save(chunk('c', 100))]
    const oversized = save(chunk('big', 300))
    for (let index = 0; index < 5; index += 1) await finishNext()
    await Promise.all([...saves, oversized])
    expect(log).toEqual([['running save'], ['a'], ['b', 'c'], ['alone big'], ['alone big']])
    expect(persistChunk.mock.calls.map(([input]) => input.positions.length)).toEqual([256, 44])
  })

  it('gives each chunk of a shared write its own answer', async () => {
    const { log, enqueue, finishNext, save } = createQueue()
    void enqueue(() => ['running save'], () => undefined)
    const good = chunk('good')
    const outcomes = Promise.allSettled([save(good), save(chunk('bad'))])
    await finishNext()
    await finishNext()
    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: { keptPositions: good.positions } },
      { status: 'rejected', reason: new Error('not in mission') },
    ])
    expect(log).toEqual([['running save'], ['good', 'bad']])
  })
})
