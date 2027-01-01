import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { longTrail } from '../../scripts/team-smoke/lib/long-trail.mjs'
import { createBreadcrumbAccumulator } from '../../src/features/tracking/breadcrumb-accumulator'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import type { NormalizedTrackingPosition } from '../../src/features/tracking/tracking-types'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { listBreadcrumbPositions } = require('../../electron/breadcrumb-query.cjs')

/** Two winding journeys separated by long spells of noisy stationary fixes. */
function mission(days: number) {
  const leg = 2_880
  const half = days * 8_640
  let state = 17
  const noise = () => (state = state * 16807 % 2147483647) / 2147483647 - 0.5
  return Array.from({ length: 2 * half }, (_, i) => {
    const progress = (i % half - half + leg) / leg
    const moving = progress >= 0
    const fraction = (i < half ? 0 : 1) + (i < half ? 1 : -1) * Math.max(progress, 0)
    return {
      moving,
      ...normalizeTraccarPosition({
        id: i + 1, deviceId: 7,
        latitude: 51.8 + fraction + (moving ? Math.sin(progress * 400) * 0.01 : noise() * 0.004),
        longitude: -9 + fraction * 3 + (moving ? Math.cos(progress * 300) * 0.01 : noise() * 0.006),
        fixTime: new Date(Date.UTC(2026, 0, 1) + i * 5000).toISOString(),
      }, 'live'),
    }
  })
}

/** Measure against the corresponding chord in time order, even on a revisit. */
function errors(raw: ReturnType<typeof mission>, drawn: readonly NormalizedTrackingPosition[]) {
  let moving = 0
  let overall = 0
  let j = 0
  for (const p of raw) {
    while (j + 2 < drawn.length && drawn[j + 1]!.timestamp <= p.timestamp) j++
    const a = drawn[j]!
    const b = drawn[j + 1]!
    const k = 111320 * Math.cos(p.lat * Math.PI / 180)
    const x = (b.lon - a.lon) * k
    const y = (b.lat - a.lat) * 111320
    const u = (p.lon - a.lon) * k
    const v = (p.lat - a.lat) * 111320
    const t = Math.max(0, Math.min(1, (x * u + y * v) / (x * x + y * y) || 0))
    const distance = Math.hypot(u - t * x, v - t * y)
    overall = Math.max(overall, distance)
    if (p.moving) moving = Math.max(moving, distance)
  }
  return { moving, overall }
}

it('keeps bends after days of jitter, including SQLite reload [SAR-FIELD-007]', () => {
  const raw = mission(3)
  const result = createBreadcrumbAccumulator(raw).snapshot()
  const error = errors(raw, result.positions)
  expect.soft(error.moving).toBeLessThanOrEqual(25)
  expect(result.positions.length).toBeLessThanOrEqual(5_000)
  expect(result.metadata.deviceBudgets[0]!.geometryErrorBoundMetres).toBeGreaterThanOrEqual(error.overall)
  expect(result.metadata.deviceBudgets[0]!.targetGeometryErrorSatisfied).toBe(false)
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE positions(mission_id, device_id, source_position_id, timestamp, lat, lon, timestamp_source, accuracy)')
    const insert = db.prepare("INSERT INTO positions VALUES ('m', '7', ?, ?, ?, ?, 'fix', NULL)")
    db.transaction(() => {
      for (const p of raw) insert.run(p.id, p.timestamp, p.lat, p.lon)
    })()
    const reload = listBreadcrumbPositions(db, 'm', 5000)
    expect(reload.positions.map((p: { source_position_id: string }) => p.source_position_id))
      .toEqual(result.positions.map(p => p.id))
    expect(db.prepare('SELECT count(*) AS n FROM positions').get().n).toBe(raw.length)
  } finally {
    db.close()
  }
})

it('preserves turns in the team smoke walking route and a short retrace [SAR-FIELD-007]', () => {
  const raw = longTrail().map(({ lat, lon, walking }, i) => {
    const step = i - 12_400
    // At a switchback a walker goes 60 m north, turns and retraces 60 m.
    const detour = step >= 0 && step <= 20
    return {
      moving: walking,
      ...normalizeTraccarPosition({
        id: i + 1, deviceId: 7,
        latitude: detour ? 52.004 + Math.min(step, 20 - step) * 0.000054 : lat,
        longitude: detour ? -9.742 : lon,
        fixTime: new Date(Date.UTC(2026, 0, 1) + i * 3_000).toISOString(),
      }, 'live'),
    }
  })
  const result = createBreadcrumbAccumulator(raw).snapshot()
  expect(result.metadata.deviceBudgets[0]!.targetGeometryErrorSatisfied).toBe(false)
  expect(errors(raw, result.positions).moving).toBeLessThanOrEqual(25)
})

it('keeps a slow search sweep through noisy stops and repeated updates [SAR-FIELD-007]', () => {
  // Two metres per three-second fix. Forty 160 m passes, with a 20 m
  // traverse to the next pass. Scatter is ±4 m per axis walking, ±8 m stopped.
  let state = 31
  const jitter = () => (state = state * 16807 % 2147483647) / 2147483647 * 2 - 1
  const raw = Array.from({ length: 20_000 }, (_, i) => {
    const moving = i >= 8_000 && i <= 11_600
    const progress = Math.max(0, Math.min(3_600, i - 8_000))
    const row = Math.floor(progress / 90)
    const step = progress % 90
    const east = 2 * (row % 2 ? 80 - Math.min(80, step) : Math.min(80, step))
    const north = row * 20 + 2 * Math.max(0, step - 80)
    const scatter = moving ? 4 : 8
    return {
      moving,
      ...normalizeTraccarPosition({
        id: i + 1, deviceId: 7,
        latitude: 52 + (north + jitter() * scatter) / 111_320,
        longitude: -9.75 + (east + jitter() * scatter) / 68_500,
        fixTime: new Date(Date.UTC(2026, 0, 1) + i * 3_000).toISOString(),
      }, 'live'),
    }
  })
  const live = createBreadcrumbAccumulator()
  for (let i = 0; i < raw.length; i += 30) {
    live.ingest(raw.slice(i, i + 30))
    live.compact()
  }
  for (const result of [createBreadcrumbAccumulator(raw).snapshot(), live.snapshot()]) {
    expect(result.metadata.totalObserved).toBe(raw.length)
    expect(result.positions.length).toBeLessThanOrEqual(5_000)
    const error = errors(raw, result.positions)
    expect(error.overall).toBeLessThanOrEqual(25)
    // A shortcut across half the spacing between search passes is too far.
    expect(error.moving).toBeLessThan(10)
  }
}, 15_000)

it.each([[4, 2], [10, 0], [50, 4]])(
  'keeps short search legs (%i steps, ±%i m scatter) between very noisy stops [SAR-FIELD-007]',
  (steps, noise) => {
    let state = 31
    const jitter = () => (state = state * 16807 % 2147483647) / 2147483647 * 2 - 1
    const slow = steps === 50
    const stride = slow ? 1 : 10
    const traverse = 20 / stride
    const rowLength = steps + traverse
    const raw = Array.from({ length: 25_000 }, (_, i) => {
      const progress = Math.max(0, Math.min(40 * rowLength, i - 10_000))
      const moving = i >= 10_000 && i <= 10_000 + 40 * rowLength
      const row = Math.floor(progress / rowLength)
      const step = progress % rowLength
      const east = stride * (row % 2 ? steps - Math.min(steps, step) : Math.min(steps, step))
      const north = row * 20 + stride * Math.max(0, step - steps)
      const scatter = moving ? noise : 205
      return {
        moving,
        ...normalizeTraccarPosition({
          id: i + 1, deviceId: 7,
          latitude: 52 + (north + jitter() * scatter) / 111_320,
          longitude: -9.75 + (east + jitter() * scatter) / 68_500,
          fixTime: new Date(Date.UTC(2026, 0, 1) + i * (slow ? 3_000 : 10_000)).toISOString(),
        }, 'live'),
      }
    })
    for (const batch of [raw.length, 720, 30]) {
      const acc = createBreadcrumbAccumulator()
      for (let i = 0; i < raw.length; i += batch) {
        acc.ingest(raw.slice(i, i + batch))
        acc.compact()
      }
      const result = acc.snapshot()
      expect(result.positions.length).toBeLessThanOrEqual(5_000)
      expect(result.metadata.deviceBudgets[0]!.targetGeometryErrorSatisfied).toBe(false)
      expect.soft(errors(raw, result.positions).moving, `batch ${batch}`).toBeLessThan(10)
    }
  }, 15_000,
)

it.each([720, 30])('preserves both journeys across compacted batches of %i [SAR-FIELD-007]', batch => {
  const raw = mission(3)
  const accumulator = createBreadcrumbAccumulator()
  for (let i = 0; i < raw.length; i += batch) {
    accumulator.ingest(raw.slice(i, i + batch))
    accumulator.compact()
  }
  const result = accumulator.snapshot()
  expect(result.metadata.totalObserved).toBe(raw.length)
  expect(result.metadata.deviceBudgets[0]!.geometryErrorBoundMetres).toBeNull()
  expect(result.positions.length).toBeLessThanOrEqual(5_000)
  expect(errors(raw, result.positions).moving).toBeLessThanOrEqual(25)
}, 15_000)
