import { describe, expect, it, vi } from 'vitest'

import { countTileRequests } from '../../src/features/tracking/tracking-tile-requests'

/** A deferred answer to one tile request. */
function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/**
 * A source whose tile requests answer when told, like MapLibre 5.22's
 * GeoJSONSource. An aborted request never answers.
 */
class FakeTileSource {
  answers: Array<ReturnType<typeof deferred>> = []
  aborted: object[] = []
  unloaded: object[] = []
  loadTile(tile: object): Promise<void> {
    void tile
    const answer = deferred()
    this.answers.push(answer)
    return answer.promise
  }
  abortTile(tile: object): Promise<void> {
    this.aborted.push(tile)
    return Promise.resolve()
  }
  unloadTile(tile: object): Promise<void> {
    this.unloaded.push(tile)
    return Promise.resolve()
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('tracking tile request count [DON-390]', () => {
  it('uses the worker index during recovery and resumes normal reloads afterwards [DON-391]', async () => {
    const tile = { actor: {} }
    const fresh: boolean[] = []
    const source = {
      loadTile(target: typeof tile) {
        fresh.push(!target.actor)
        target.actor = {}
        return Promise.resolve()
      },
    }
    let recovering = false
    countTileRequests(source, vi.fn(), () => recovering)
    await source.loadTile(tile)
    recovering = true
    await source.loadTile(tile)
    recovering = false
    await source.loadTile(tile)
    expect(fresh).toEqual([false, true, false])
  })

  it('keeps overlapping parses independent so a reload cannot strand an older request [DON-391]', async () => {
    const tile = { actor: {} }
    const dependency = deferred()
    let cancelled = false
    let parsing = false
    const source = {
      async loadTile(target: typeof tile) {
        // GeoJSONWorkerSource.reloadTile reuses the worker tile. Starting a
        // second parse there aborts the first parse's pending glyph request.
        if (target.actor && parsing) cancelled = true
        target.actor = {}
        if (parsing) return
        parsing = true
        await dependency.promise
        if (cancelled) await new Promise<void>(() => {})
      },
    }
    const count = countTileRequests(source, vi.fn())!
    void source.loadTile(tile)
    await source.loadTile(tile)
    expect(count.pending()).toBe(true)
    dependency.resolve()
    await flush()
    expect(count.pending()).toBe(false)
    expect(cancelled).toBe(false)
  })

  it('keeps counting a genuinely unanswered request after a newer answer [DON-391]', async () => {
    const source = new FakeTileSource()
    const count = countTileRequests(source, vi.fn())!
    const tile = { actor: {} }
    void source.loadTile(tile)
    const newer = source.loadTile(tile)
    source.answers[1]!.resolve()
    await newer
    expect(count.pending()).toBe(true)
    await source.unloadTile(tile)
    expect(count.pending()).toBe(false)
  })

  it('counts a reload sent beside the first request until both answer, in either order', async () => {
    const source = new FakeTileSource()
    const onSettled = vi.fn()
    const count = countTileRequests(source, onSettled)!
    const tile = {}
    void source.loadTile(tile)
    void source.loadTile(tile)
    expect(count.pending()).toBe(true)

    source.answers[1]!.resolve()
    await flush()
    expect(count.pending()).toBe(true)
    source.answers[0]!.resolve()
    await flush()
    expect(count.pending()).toBe(false)
    expect(onSettled).toHaveBeenCalledTimes(2)
  })

  it('counts a failed request as answered and passes the failure on', async () => {
    const source = new FakeTileSource()
    const count = countTileRequests(source, vi.fn())!
    const answer = source.loadTile({})
    source.answers[0]!.reject(new Error('tile could not be built'))
    await expect(answer).rejects.toThrow('tile could not be built')
    expect(count.pending()).toBe(false)
  })

  it('lowers the count before the map handles the answer', async () => {
    const source = new FakeTileSource()
    const count = countTileRequests(source, vi.fn())!
    let pendingWhenHandled: boolean | null = null
    const handled = source.loadTile({}).then(() => { pendingWhenHandled = count.pending() })
    source.answers[0]!.resolve()
    await handled
    expect(pendingWhenHandled).toBe(false)
  })

  it('stops counting a tile MapLibre aborted, whose request never answers, and says it settled', () => {
    const source = new FakeTileSource()
    const onSettled = vi.fn()
    const count = countTileRequests(source, onSettled)!
    const tile = {}
    void source.loadTile(tile)
    void source.abortTile(tile)
    expect(source.aborted).toEqual([tile])
    expect(count.pending()).toBe(false)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('counts every request sent, answered or not', () => {
    const source = new FakeTileSource()
    const count = countTileRequests(source, vi.fn())!
    const tile = {}
    void source.loadTile(tile)
    void source.loadTile(tile)
    expect(count.sent()).toBe(2)
  })

  it('stops counting a tile that was unloaded, as on cache eviction, and says it settled', () => {
    const source = new FakeTileSource()
    const onSettled = vi.fn()
    const count = countTileRequests(source, onSettled)!
    const kept = {}
    const dropped = {}
    void source.loadTile(kept)
    void source.loadTile(dropped)
    void source.unloadTile(dropped)
    expect(source.unloaded).toEqual([dropped])
    expect(count.pending()).toBe(true)
    expect(onSettled).toHaveBeenCalledTimes(1)
    // Unloading a tile with nothing out changes nothing.
    void source.unloadTile({})
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('puts the source back when stopped', async () => {
    const source = new FakeTileSource()
    const onSettled = vi.fn()
    const count = countTileRequests(source, onSettled)!
    void source.loadTile({})
    count.stop()
    expect(Object.prototype.hasOwnProperty.call(source, 'loadTile')).toBe(false)
    expect(source.loadTile).toBe(FakeTileSource.prototype.loadTile)
    expect(source.abortTile).toBe(FakeTileSource.prototype.abortTile)
    source.answers[0]!.resolve()
    await flush()
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('cannot count a source without tile requests, and says so with null', () => {
    expect(countTileRequests({}, vi.fn())).toBeNull()
  })
})
