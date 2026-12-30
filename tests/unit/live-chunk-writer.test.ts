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
  const persistJoined = vi.fn<PersistJoinableHistoryChunks>((takeInputs) => enqueue(
    () => takeInputs().map(({ deviceId }) => deviceId),
    () => ({ keptPositions: takeInputs().flatMap(({ positions }) => positions) }),
  ))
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
  it('shares one write behind a busy disk and never waits behind a save queued later', async () => {
    const { log, enqueue, finishNext, save } = createQueue()
    void enqueue(() => ['running save'], () => undefined)
    const first = save(chunk('a'))
    void enqueue(() => ['later save'], () => undefined)
    const others = [save(chunk('b')), save(chunk('c'))]
    await finishNext()
    expect(log).toEqual([['running save'], ['a', 'b', 'c']])
    // Its turn has come, so a newcomer queues its own write.
    const newcomer = save(chunk('d'))
    await finishNext()
    await Promise.all([first, ...others])
    await finishNext()
    await finishNext()
    await newcomer
    expect(log.slice(2)).toEqual([['later save'], ['d']])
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

  it('saves each chunk of a failed write on its own', async () => {
    const persistChunk = vi.fn(async (input: TrackingHistoryChunkPersistenceInput) => {
      if (input.deviceId === 'bad') throw new Error('not in mission')
      return { changed: true, keptPositions: input.positions }
    })
    let failTurn!: () => void
    const turn = new Promise<void>((resolve) => { failTurn = resolve })
    const persistJoined = vi.fn<PersistJoinableHistoryChunks>(async () => { await turn; throw new Error('rolled back') })
    const save = createLiveChunkWriter({ persistJoined, persistChunk, yieldBetweenPieces: async () => undefined })
    const outcomes = Promise.allSettled([save(chunk('good')), save(chunk('bad'))])
    failTurn()
    expect((await outcomes).map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect(persistJoined).toHaveBeenCalledTimes(1)
    // A write that failed before its turn is closed too, so nothing joins it late.
    await save(chunk('next'))
    expect(persistJoined).toHaveBeenCalledTimes(2)
    expect(persistChunk.mock.calls.map(([input]) => input.deviceId)).toEqual(['good', 'bad', 'next'])
  })
})
