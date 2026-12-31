// @vitest-environment node
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createMissionReplayMapReader } = require('../../electron/mission-replay-map-reader.cjs') as {
  createMissionReplayMapReader(input: Readonly<Record<string, unknown>>): {
    readonly workerExited: Promise<void>
    readonly retired: boolean
    readonly busy: boolean
    readonly failure: Error | null
    retire(): void
    read(input: { readonly query: unknown; readonly kind: string; readonly signal?: AbortSignal }): Promise<unknown>
  }
}
const { normalizeReplayWorkerQuery } = require('../../electron/mission-replay-query.cjs') as {
  normalizeReplayWorkerQuery(input: unknown, kind: string): Record<string, unknown>
}

const query = { missionId: 'mission-1', selectedTime: '2026-08-27T08:00:00.000Z', trackLimit: 1, replayGeneration: 3 }

/** Stands in for the physical worker so every lifetime transition can be driven exactly. */
class FakeWorker extends EventEmitter {
  readonly postMessage = vi.fn((message: { readonly type: string }) => {
    if (message.type === 'close') queueMicrotask(() => this.emit('exit', 0))
  })
  readonly terminate = vi.fn(async () => { this.emit('exit', 1); return 1 })
  /** Answers the outstanding page. */
  reply(result: unknown): void { this.emit('message', { type: 'complete', workerThreadId: 7, result }) }
  /** Lists what the reader asked of this worker. */
  sent(): readonly string[] { return this.postMessage.mock.calls.map(([message]) => message.type) }
}

/** Creates a reader and starts its first page. */
async function startReading(options: Readonly<Record<string, unknown>> = {}, signal?: AbortSignal) {
  const worker = new FakeWorker()
  const createWorker = vi.fn(() => worker)
  const reader = createMissionReplayMapReader({ databasePath: '/unused.sqlite', createWorker, ...options })
  const page = reader.read({ query, kind: 'chunk', ...(signal === undefined ? {} : { signal }) })
  page.catch(() => undefined)
  await vi.advanceTimersByTimeAsync(0)
  return { worker, createWorker, reader, page }
}

describe('mission replay map reader lifetime [audit P3]', () => {
  afterEach(() => vi.useRealTimers())

  it('reuses one worker and releases it when the renderer stops asking', async () => {
    vi.useFakeTimers()
    const { worker, createWorker, reader, page } = await startReading({ idleLimitMs: 2_000 })
    worker.reply({ tracks: [] })
    await expect(page).resolves.toEqual({ tracks: [] })
    const second = reader.read({ query, kind: 'objects' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reader.retired).toBe(false)
    worker.reply({ objects: [] })
    await second
    await vi.advanceTimersByTimeAsync(2_000)
    await reader.workerExited
    expect(worker.sent()).toEqual(['read', 'read', 'close'])
    expect(createWorker).toHaveBeenCalledOnce()
    await expect(reader.read({ query, kind: 'chunk' })).rejects.toThrow('not available')
  })

  it('outlasts slow drawing between pages but leaves soon after its evidence check', async () => {
    vi.useFakeTimers()
    const { worker, reader, page } = await startReading()
    expect(reader.busy).toBe(true)
    worker.reply({ tracks: [] })
    await page
    expect(reader.busy).toBe(false)
    await vi.advanceTimersByTimeAsync(14_000)
    expect(reader.retired).toBe(false)
    const check = reader.read({ query, kind: 'finish' })
    worker.reply({ evidenceChanged: false })
    await check
    await vi.advanceTimersByTimeAsync(1_900)
    expect(reader.retired).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    await reader.workerExited
  })

  it('stops the worker at once when a page is cancelled', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const { worker, reader, page } = await startReading({}, controller.signal)
    controller.abort()
    await expect(page).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker.terminate).toHaveBeenCalledOnce()
    await reader.workerExited
  })

  it('stops a page that never answers', async () => {
    vi.useFakeTimers()
    const { worker, reader, page } = await startReading()
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(page).rejects.toThrow('Mission replay worker timed out.')
    expect(worker.terminate).toHaveBeenCalledOnce()
    await reader.workerExited
  })

  it('lets the current page finish when another read needs the worker slot', async () => {
    vi.useFakeTimers()
    const { worker, reader, page } = await startReading()
    worker.postMessage.mockImplementation(() => undefined)
    reader.retire()
    worker.reply({ tracks: [] })
    await expect(page).resolves.toEqual({ tracks: [] })
    expect(worker.sent()).toEqual(['read', 'close'])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(worker.terminate).toHaveBeenCalledOnce()
    await reader.workerExited
  })

  it('rejects an oversized page and a crashed worker in plain words', async () => {
    vi.useFakeTimers()
    const oversized = await startReading()
    oversized.worker.reply({ tracks: [{}, {}] })
    await expect(oversized.page).rejects.toThrow(/tracks exceed the bounded message limit/u)
    await oversized.reader.workerExited
    const crashed = await startReading()
    crashed.worker.emit('exit', 9)
    await expect(crashed.page).rejects.toThrow('exited with code 9')
    expect(crashed.reader.retired).toBe(true)
  })

  it('keeps and logs a crash between pages, but not an ordinary release', async () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const released = await startReading()
      released.worker.reply({ tracks: [] })
      await released.page
      released.reader.retire()
      await released.reader.workerExited
      expect(released.reader.failure).toBeNull()
      expect(log).not.toHaveBeenCalled()
      const crashed = await startReading()
      crashed.worker.reply({ tracks: [] })
      await crashed.page
      crashed.worker.emit('error', new Error('out of memory'))
      await crashed.reader.workerExited
      expect(crashed.reader.failure?.message).toBe('Mission replay worker failed: out of memory')
      expect(log).toHaveBeenCalledOnce()
    } finally { log.mockRestore() }
  })

  it('settles when the worker cannot start', async () => {
    const failure = new Error('worker unavailable')
    const reader = createMissionReplayMapReader({ databasePath: '/unused.sqlite',
      createWorker: () => { throw failure } })
    await expect(reader.read({ query, kind: 'chunk' })).rejects.toBe(failure)
    await reader.workerExited
  })

  it('admits a shared map page only with the generation it continues', () => {
    expect(normalizeReplayWorkerQuery({ ...query, mapSession: 'seek-1', extra: 'x' }, 'chunk'))
      .toMatchObject({ mapSession: 'seek-1', replayGeneration: 3 })
    expect(normalizeReplayWorkerQuery(query, 'chunk')).not.toHaveProperty('mapSession')
    expect(normalizeReplayWorkerQuery({ ...query, replayGeneration: undefined, mapSession: 'seek-1' }, 'state'))
      .toMatchObject({ mapSession: 'seek-1' })
    for (const [input, kind] of [
      [{ ...query, mapSession: true }, 'chunk'],
      [{ ...query, mapSession: 'seek-1', replayGeneration: undefined }, 'chunk'],
      [{ ...query, mapSession: 'not allowed' }, 'chunk'],
      [{ ...query, totalTrackCount: 1 }, 'finish'],
      [{ ...query, mapSession: 'seek-1', totalTrackCount: 1, replayGeneration: -1 }, 'finish'],
      [{ ...query, mapSession: 'seek-1', totalTrackCount: -1 }, 'finish'],
      [{ ...query, mapSession: 'seek-1', totalTrackCount: undefined }, 'finish'],
      [{ ...query, mapSession: true }, 'state'],
    ] as const) expect(() => normalizeReplayWorkerQuery(input, kind)).toThrow(/Mission replay map/u)
  })
})
