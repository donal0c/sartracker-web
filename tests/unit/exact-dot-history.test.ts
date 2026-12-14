import { afterEach, describe, expect, it } from 'vitest'
import { applyExactBreadcrumbDotState, useExactBreadcrumbDotStore } from '../../src/features/tracking/exact-breadcrumb-dot-store'
import { assembleDotHistory, type DotBlock } from '../../src/features/tracking/exact-dot-history'
import { HISTORY_DOTS_ID, syncDotHistory } from '../../src/features/tracking/sync-dot-history'
import { createDrawingRecorderMap } from '../support/maplibre-drawn-features'

afterEach(() => useExactBreadcrumbDotStore.setState(useExactBreadcrumbDotStore.getInitialState()))

describe('whole-mission dot delivery [SAR-FIELD-007]', () => {
  const large = () => ({
    continuity: {}, beforeCount: 204_800, before: null,
    blocks: Array.from({ length: 100 }, () => ({ device: 'a', before: true, xy: new Float64Array(4096) })),
  })

  it('resets the drawing warning on stop, read failure or a new mission before map sync', () => {
    const history = large()
    const ready = {
      status: 'ready' as const, missionId: 'original', positions: [], history,
      pagePositionCount: 0, totalPositionCount: history.beforeCount, fromTimestamp: null, toTimestamp: null,
      hasEarlier: false, hasLater: false, earlierCursor: null, laterCursor: null,
    }
    for (const next of [
      { status: 'inactive' as const },
      { status: 'unavailable' as const, missionId: 'original', message: 'Unavailable' },
      { status: 'loading' as const, missionId: 'fresh' },
      { ...ready, missionId: 'fresh' },
      { ...ready, history: undefined, totalPositionCount: 0 },
    ]) {
      applyExactBreadcrumbDotState(ready)
      useExactBreadcrumbDotStore.setState({ historyPending: true })
      applyExactBreadcrumbDotState({ ...ready, refreshing: true })
      expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(true)
      applyExactBreadcrumbDotState(next)
      expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(false)
    }
  })

  it('forgets a removed source when the new style needs no history', () => {
    const map = createDrawingRecorderMap()
    syncDotHistory(map as never, large(), {})
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(true)
    map.sourceData.delete(HISTORY_DOTS_ID)
    expect(syncDotHistory(map as never, undefined, {})).toBe(false)
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(false)
  })

  it('warns again when the next mission also needs multiple batches on the same map', () => {
    const map = createDrawingRecorderMap()
    syncDotHistory(map as never, large(), {})
    applyExactBreadcrumbDotState({ status: 'loading', missionId: 'fresh' })
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(false)
    syncDotHistory(map as never, large(), {})
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(true)
  })

  it('finishes a queued no-op without waiting for a second content event', () => {
    const map = createDrawingRecorderMap()
    const history = large()
    syncDotHistory(map as never, history, {})
    const source = map.getSource(HISTORY_DOTS_ID)!
    let loaded = false
    Object.assign(source, { loaded: () => loaded })
    const blocks = history.blocks.slice(0, map.sourceData.get(HISTORY_DOTS_ID)!.length)
    syncDotHistory(map as never, { ...history, blocks }, {})
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(true)
    loaded = true
    source.fire('data', { sourceDataType: 'content' })
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(false)
  })

  it('keeps unchanged blocks when paging changes another device’s block count', () => {
    const make = (device: string) => ({ device, xy: new Float64Array(4096), before: true })
    const previous = { blocks: [make('1'), make('2')], beforeCount: 4096, before: null }
    const next = assembleDotHistory(previous, {
      blocks: [make('2')], reused: 0, count: 2048, beforeCount: 2048,
    }, null, 2048)
    expect(next?.blocks[0]).toBe(previous.blocks[1])
  })

  it('bounds worker messages at 691,200 points, absorbs a poll during loading and clears on close', () => {
    const map = createDrawingRecorderMap()
    const blocks: DotBlock[] = []
    for (let device = 0; device < 40; device++) {
      for (let i = 0; i < 17_280; i += 2048) {
        const xy = new Float64Array(Math.min(2048, 17_280 - i) * 2)
        for (let j = 0; j < xy.length; j += 2) {
          xy[j] = -9 + (i + j / 2) / 100_000
          xy[j + 1] = 52 + device / 100
        }
        blocks.push({ device: String(device), xy, before: true })
      }
    }
    const first = { blocks, beforeCount: 691_200, before: '2026-01-01T10:00:00.000Z', continuity: {} }
    syncDotHistory(map as never, first, {})
    const source = map.getSource(HISTORY_DOTS_ID)!
    let loaded = false
    Object.assign(source, { loaded: () => loaded })
    const count = () => (map.sourceData.get(HISTORY_DOTS_ID) ?? [])
      .reduce((n, f) => n + (f.geometry.coordinates as number[][]).length, 0)
    const initial = count()
    expect(initial).toBeGreaterThan(0)
    expect(initial).toBeLessThanOrEqual(200_000)
    const delta = { blocks: [{ device: '1', xy: new Float64Array([-9, 52]), before: true }],
      reused: 691_200, count: 691_201, beforeCount: 691_201 }
    const next = assembleDotHistory(first, delta, '2026-01-01T10:00:05.000Z', 691_201)
    syncDotHistory(map as never, next, { '1': '#123456' })
    expect(count()).toBe(initial)
    loaded = true
    for (let i = 0; i < 5; i++) {
      const current = count()
      source.fire('data', { sourceDataType: 'content' })
      expect(count() - current).toBeLessThanOrEqual(200_000)
    }
    expect(count()).toBe(691_201)
    expect(useExactBreadcrumbDotStore.getState().historyPending).toBe(false)
    expect(map.sourceData.get(HISTORY_DOTS_ID)?.find((f) => f.properties.deviceId === '1')?.properties.color)
      .toBe('#123456')
    // Simulate a full repartition. A fixed on-map mission must not lose
    // its original batches while a new partition is arriving.
    const changed = { ...next!, blocks: next!.blocks.map((block) => ({ ...block })) }
    syncDotHistory(map as never, changed, { '1': '#123456' })
    for (let i = 0; i < 5; i++) {
      expect(count()).toBeGreaterThanOrEqual(691_201)
      source.fire('data', { sourceDataType: 'content' })
    }
    expect(count()).toBe(691_201)
    syncDotHistory(map as never, undefined, {})
    source.fire('data', { sourceDataType: 'content' })
    expect(count()).toBe(0)
  })

  it('refuses incomplete payloads and mismatched prefixes', () => {
    expect(() => assembleDotHistory(undefined, undefined, null, 1)).toThrow()
    expect(() => assembleDotHistory(undefined, { blocks: [], count: 1, reused: 1, beforeCount: 1 }, null, 1)).toThrow()
  })
})
