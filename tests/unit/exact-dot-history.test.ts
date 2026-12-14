import { afterEach, describe, expect, it } from 'vitest'
import { useExactBreadcrumbDotStore } from '../../src/features/tracking/exact-breadcrumb-dot-store'
import { assembleDotHistory, type DotBlock } from '../../src/features/tracking/exact-dot-history'
import { HISTORY_DOTS_ID, syncDotHistory } from '../../src/features/tracking/sync-dot-history'
import { createDrawingRecorderMap } from '../support/maplibre-drawn-features'

afterEach(() => useExactBreadcrumbDotStore.setState(useExactBreadcrumbDotStore.getInitialState()))

describe('whole-mission dot delivery [SAR-FIELD-007]', () => {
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
    const first = { blocks, beforeCount: 691_200, before: '2026-01-01T10:00:00.000Z' }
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
    syncDotHistory(map as never, undefined, {})
    source.fire('data', { sourceDataType: 'content' })
    expect(count()).toBe(0)
  })

  it('refuses incomplete payloads and mismatched prefixes', () => {
    expect(() => assembleDotHistory(undefined, undefined, null, 1)).toThrow()
    expect(() => assembleDotHistory(undefined, { blocks: [], count: 1, reused: 1, beforeCount: 1 }, null, 1)).toThrow()
  })
})
