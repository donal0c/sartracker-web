import { describe, expect, it, vi } from 'vitest'

import devicesFixture from '../fixtures/traccar-devices.json'
import positionsFixture from '../fixtures/traccar-positions.json'
import {
  limitTrackingCacheBreadcrumbs,
  parseTrackingCachePayload,
  serializeTrackingCachePayload,
} from '../../src/features/tracking/tracking-cache-payload'
import {
  normalizeTraccarDevice,
  normalizeTraccarPosition,
} from '../../src/features/tracking/traccar-normalization'

describe('tracking cache payload', () => {
  it('preserves a suspect observation when reopening a cache written after clock catch-up [DON-523]', () => {
    const fix = { ...normalizeTraccarPosition(positionsFixture[0], 'live'), fix_time_suspect: true as const,
      clock_conflict_received_at: '2026-04-06T09:00:00.000Z' }
    const parsed = parseTrackingCachePayload(serializeTrackingCachePayload({
      cached_at: '2026-04-06T10:30:01.000Z', devices: [], positions: [fix], breadcrumbs: [fix],
    }))
    expect(parsed.positions[0]?.fix_time_suspect).toBe(true)
    expect(parsed.breadcrumbs[0]?.fix_time_suspect).toBe(true)
    expect(parsed.breadcrumbs[0]?.clock_conflict_received_at).toBe(fix.clock_conflict_received_at)
  })

  it.each(['', ' mission-a', 'mission-a '])('rejects invalid mission identity %j before serialization [Claude C3]', (missionId) => {
    expect(() => serializeTrackingCachePayload({ mission_id: missionId,
      cached_at: '2026-04-06T10:34:00.000Z', devices: [], positions: [], breadcrumbs: [],
    })).toThrow(/mission_id/)
  })
  it('shares the global breadcrumb cache budget with cooperative bounded work [DON-252] [DON-338]', async () => {
    const basePosition = normalizeTraccarPosition(positionsFixture[0], 'live')
    const startMs = Date.parse('2026-04-06T08:00:00.000Z')
    const moving = (deviceId: string, prefix: string, index: number) => ({
      ...basePosition,
      id: `${prefix}-${index}`,
      device_id: deviceId,
      lat: 53 + index * 0.001,
      lon: -6,
      timestamp: new Date(startMs + index * 3_000).toISOString(),
    })
    const shortTrail = Array.from({ length: 100 }, (_, index) => moving('short-device', 'short', index))
    const longTrail = Array.from({ length: 5_000 }, (_, index) => moving('long-device', 'long', index))

    const yieldControl = vi.fn().mockResolvedValue(undefined)
    const { breadcrumbs: retained, metadata } = await limitTrackingCacheBreadcrumbs(
      [...shortTrail, ...longTrail],
      { yieldControl },
    )

    expect(yieldControl).toHaveBeenCalled()
    expect(retained.length).toBeLessThanOrEqual(5_000)
    expect(retained.filter(({ device_id }) => device_id === 'short-device'))
      .toHaveLength(100)
    const longRetained = retained.filter(({ device_id }) => device_id === 'long-device').length
    expect(longRetained).toBeLessThanOrEqual(4_900)
    expect(longRetained).toBeGreaterThan(1_000)
    expect(retained.map(({ id }) => id)).toEqual(expect.arrayContaining([
      'short-0',
      'short-99',
      'long-0',
      'long-4999',
    ]))
    expect(metadata?.deviceBudgets.find((budget) => budget.deviceId === 'long-device'))
      .toMatchObject({ truncated: true, total: 5_000, retained: longRetained })
    expect(metadata?.deviceBudgets.find((budget) => budget.deviceId === 'short-device'))
      .toMatchObject({ truncated: false, retained: 100 })
  })

  it('keeps every device trail rather than drop one when there are more trails than budget [DON-252] [DON-338]', async () => {
    const basePosition = normalizeTraccarPosition(positionsFixture[0], 'live')
    const breadcrumbs = Array.from({ length: 6_001 }, (_, index) => ({
      ...basePosition,
      id: `position-${index}`,
      device_id: `device-${index}`,
    }))
    const yieldControl = vi.fn().mockResolvedValue(undefined)

    const { breadcrumbs: retained } = await limitTrackingCacheBreadcrumbs(
      breadcrumbs,
      { yieldControl },
    )

    // A device's first and last fix are mandatory, so the budget is exceeded.
    expect(retained).toHaveLength(6_001)
    expect(retained[0]?.device_id).toBe('device-0')
    expect(retained.at(-1)?.device_id).toBe('device-6000')
    // The large passes still yield: grouping, allocation, thinning, selection.
    expect(yieldControl.mock.calls.length).toBeGreaterThanOrEqual(15)
  })

  it('serializes and parses a normalized tracking snapshot', () => {
    const devices = devicesFixture.map((device, index) =>
      normalizeTraccarDevice({ ...device, groupId: index + 101 }))
    const positions = positionsFixture.map((position) =>
      normalizeTraccarPosition(position, 'live'),
    )

    const serialized = serializeTrackingCachePayload({
      cached_at: '2026-04-06T10:35:00.000Z',
      devices,
      positions,
      breadcrumbs: positions,
    })
    const parsed = parseTrackingCachePayload(serialized)

    expect(parsed.cached_at).toBe('2026-04-06T10:35:00.000Z')
    expect(parsed.devices).toHaveLength(2)
    expect(parsed.devices[0]?.group_id).toBe('101')
    expect(parsed.positions).toHaveLength(2)
    expect(parsed.breadcrumbs).toHaveLength(2)
    expect(parsed.positions[0]?.timestamp_source).toBe('fix')
  })

  it.each([
    ['an active mission', 'mission-a'],
    ['an explicit idle state', null],
  ] as const)('preserves mission_id for %s', (_label, missionId) => {
    const serialized = serializeTrackingCachePayload({
      cached_at: '2026-04-06T10:35:00.000Z',
      devices: [],
      positions: [],
      breadcrumbs: [],
      mission_id: missionId,
    } as Parameters<typeof serializeTrackingCachePayload>[0] & {
      readonly mission_id: string | null
    })

    const parsed = parseTrackingCachePayload(serialized) as ReturnType<typeof parseTrackingCachePayload> & {
      readonly mission_id?: string | null
    }
    expect(parsed.mission_id).toBe(missionId)
    expect(JSON.parse(serialized)).toHaveProperty('mission_id', missionId)
  })

  it('preserves an absent mission_id as legacy unknown', () => {
    const parsed = parseTrackingCachePayload(JSON.stringify({
      cached_at: '2026-04-06T10:35:00.000Z',
      devices: [],
      positions: [],
      breadcrumbs: [],
    }))

    expect((parsed as typeof parsed & { readonly mission_id?: unknown }).mission_id)
      .toBeUndefined()
  })

  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['an object', {}],
    ['an array', []],
    ['an empty string', ''],
    ['a whitespace-only string', '   '],
  ])('rejects malformed mission_id values: %s', (_label, missionId) => {
    expect(() => parseTrackingCachePayload(JSON.stringify({
      cached_at: '2026-04-06T10:35:00.000Z',
      mission_id: missionId,
      devices: [],
      positions: [],
      breadcrumbs: [],
    }))).toThrow(/mission_id/i)
  })

  it('keeps legacy cache locations visible but explicitly time-unverified [DON-267] [SAR-QA-021]', () => {
    const legacyPosition = normalizeTraccarPosition(positionsFixture[0], 'live')
    const withoutProvenance = Object.fromEntries(
      Object.entries(legacyPosition).filter(([key]) => (
        key !== 'timestamp_source' && key !== 'fix_time_unverified'
      )),
    )

    const parsed = parseTrackingCachePayload(JSON.stringify({
      cached_at: '2026-04-06T10:35:00.000Z',
      devices: [],
      positions: [withoutProvenance],
      breadcrumbs: [],
    }))

    expect(parsed.positions).toHaveLength(1)
    expect(parsed.positions[0]?.timestamp_source).toBeUndefined()
    expect(parsed.positions[0]?.fix_time_unverified).toBe(true)
  })

  it('drops malformed entries rather than rejecting the full cache', () => {
    const parsed = parseTrackingCachePayload(
      JSON.stringify({
        cached_at: '2026-04-06T10:35:00.000Z',
        devices: [devicesFixture[0], { id: 'bad-device' }],
        positions: [positionsFixture[0], { id: 1, deviceId: 2, latitude: 999, longitude: 0 }],
        breadcrumbs: [positionsFixture[1]],
      }),
    )

    expect(parsed.devices).toHaveLength(1)
    expect(parsed.positions).toHaveLength(1)
    expect(parsed.breadcrumbs).toHaveLength(1)
  })

  it('reports bounded malformed-entry counts without exposing rejected cache rows [DON-260]', () => {
    const onDroppedEntries = vi.fn()

    parseTrackingCachePayload(
      JSON.stringify({
        cached_at: '2026-04-06T10:35:00.000Z',
        devices: [devicesFixture[0], { id: 'bad-device' }, null],
        positions: [
          positionsFixture[0],
          { id: 1, deviceId: 2, latitude: 999, longitude: 0 },
        ],
        breadcrumbs: [positionsFixture[1]],
      }),
      { onDroppedEntries },
    )

    expect(onDroppedEntries).toHaveBeenCalledTimes(2)
    expect(onDroppedEntries).toHaveBeenNthCalledWith(1, {
      section: 'devices',
      droppedCount: 2,
      totalCount: 3,
    })
    expect(onDroppedEntries).toHaveBeenNthCalledWith(2, {
      section: 'positions',
      droppedCount: 1,
      totalCount: 2,
    })
  })

  it('drops normalized cache rows with coercible missing required fields [DON-260]', () => {
    const validPosition = normalizeTraccarPosition(positionsFixture[0], 'live')
    const parsed = parseTrackingCachePayload(
      JSON.stringify({
        cached_at: '2026-04-06T10:35:00.000Z',
        devices: [],
        positions: [
          { ...validPosition, id: null },
          { ...validPosition, device_id: '' },
          { ...validPosition, lat: null },
          { ...validPosition, lon: '' },
          { ...validPosition, timestamp: undefined },
          validPosition,
        ],
        breadcrumbs: [],
      }),
    )

    expect(parsed.positions).toEqual([
      expect.objectContaining({
        id: validPosition.id,
        device_id: validPosition.device_id,
        lat: validPosition.lat,
        lon: validPosition.lon,
        timestamp: validPosition.timestamp,
      }),
    ])
  })

  it('drops normalized cache rows with non-finite optional numbers [DON-260]', () => {
    const validPosition = normalizeTraccarPosition(positionsFixture[0], 'live')
    const parsed = parseTrackingCachePayload(
      JSON.stringify({
        cached_at: '2026-04-06T10:35:00.000Z',
        devices: [],
        positions: [
          { ...validPosition, accuracy: 'not-a-number' },
          validPosition,
        ],
        breadcrumbs: [],
      }),
    )

    expect(parsed.positions).toHaveLength(1)
    expect(parsed.positions[0]?.id).toBe(validPosition.id)
  })

  it('drops normalized cache devices with invalid identity or last-seen values [DON-260]', () => {
    const validDevice = normalizeTraccarDevice(devicesFixture[0])
    const parsed = parseTrackingCachePayload(
      JSON.stringify({
        cached_at: '2026-04-06T10:35:00.000Z',
        devices: [
          { ...validDevice, device_id: null },
          { ...validDevice, device_id: '' },
          { ...validDevice, last_seen: 'not-a-time' },
          validDevice,
        ],
        positions: [],
        breadcrumbs: [],
      }),
    )

    expect(parsed.devices).toEqual([validDevice])
  })

  it('rejects a coercible non-string cache timestamp [DON-260]', () => {
    expect(() =>
      parseTrackingCachePayload(
        JSON.stringify({
          cached_at: 1_785_236_100_000,
          devices: [],
          positions: [],
          breadcrumbs: [],
        }),
      ),
    ).toThrow(/cached_at/i)
  })

  it('rejects date-only cache timestamps instead of guessing a time [DON-260]', () => {
    expect(() =>
      parseTrackingCachePayload(
        JSON.stringify({
          cached_at: '2026-07-28',
          devices: [],
          positions: [],
          breadcrumbs: [],
        }),
      ),
    ).toThrow(/cached_at/i)
  })

  it('rejects fully invalid cache json', () => {
    expect(() => parseTrackingCachePayload('not-json')).toThrow(/cache/i)
  })
})
