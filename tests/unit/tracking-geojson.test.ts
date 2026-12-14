import { describe, expect, it, vi } from 'vitest'

import devicesFixture from '../fixtures/traccar-devices.json'
import positionsFixture from '../fixtures/traccar-positions.json'
import {
  accumulateBreadcrumbPositions,
  appendBreadcrumbPositions,
} from '../../src/features/tracking/breadcrumb-accumulator'
import {
  DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
  createBreadcrumbFeatureCollection,
  createDeviceFeatureCollection,
  createTrackingFeatureCollection,
} from '../../src/features/tracking/tracking-geojson'
import * as trackingGeoJsonModule from '../../src/features/tracking/tracking-geojson'
import {
  normalizeTraccarDevice,
  normalizeTraccarPosition,
} from '../../src/features/tracking/traccar-normalization'

describe('tracking geojson', () => {
  it('creates one point feature per device position', () => {
    const collection = createDeviceFeatureCollection({
      devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
      positions: positionsFixture.map((position, index) => ({
        ...normalizeTraccarPosition(position, 'live'),
        device_cache_stale: index === 0,
      })),
      breadcrumbs: [],
    })

    expect(collection.features).toHaveLength(2)
    expect(collection.features[0]?.geometry.type).toBe('Point')
    expect(collection.features[0]?.properties.deviceId).toBe('1')
    expect(collection.features[0]?.properties.name).toBe('Donal Phone')
    expect(collection.features[0]?.properties.featureKind).toBe('device')
    expect(collection.features[0]?.properties.color).toMatch(/^#/)
    expect(collection.features[0]?.properties.stale).toBe(true)
  })

  it('carries the exact upstream identity and fix time on each current-device feature', () => {
    const position = normalizeTraccarPosition(
      {
        id: 8_941,
        deviceId: 7,
        latitude: 52.1234567,
        longitude: -9.7654321,
        fixTime: '2026-08-10T12:34:56.000Z',
      },
      'live',
    )

    const collection = createDeviceFeatureCollection({
      devices: [],
      positions: [position],
      breadcrumbs: [],
    })

    expect(collection.features).toEqual([
      expect.objectContaining({
        id: 'device:7',
        properties: expect.objectContaining({
          deviceId: '7',
          sourcePositionId: '8941',
          timestamp: '2026-08-10T12:34:56.000Z',
        }),
      }),
    ])
  })

  it('adds derived attention presentation without changing current coordinates [DON-269]', () => {
    const snapshot = {
      devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
      positions: positionsFixture.map((position) => normalizeTraccarPosition(position, 'live')),
      breadcrumbs: [],
    }
    const collection = createDeviceFeatureCollection(snapshot, { deviceColors: {} }, {
      '1': { state: 'attention', acknowledged: false },
    })

    expect(collection.features[0]?.geometry.coordinates).toEqual([
      snapshot.positions[0]?.lon, snapshot.positions[0]?.lat,
    ])
    expect(collection.features[0]?.properties.attention).toBe(true)
    expect(collection.features[0]?.properties.attentionAcknowledged).toBe(false)
  })

  it('marks breadcrumb points separately from current device points for dot trails', () => {
    const collection = createTrackingFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [
          normalizeTraccarPosition(
            {
              id: 20,
              deviceId: 1,
              latitude: 52.003,
              longitude: -9.703,
              fixTime: '2026-04-06T10:06:00.000Z',
            },
            'live',
          ),
        ],
        breadcrumbs: [
          normalizeTraccarPosition(
            {
              id: 1,
              deviceId: 1,
              latitude: 52.0,
              longitude: -9.7,
              fixTime: '2026-04-06T10:00:00.000Z',
            },
            'live',
          ),
          normalizeTraccarPosition(
            {
              id: 2,
              deviceId: 1,
              latitude: 52.0002,
              longitude: -9.7002,
              fixTime: '2026-04-06T10:03:00.000Z',
            },
            'live',
          ),
        ],
      },
      5 * 60 * 1000,
      { deviceColors: { '1': '#F97316' }, breadcrumbSize: 6, breadcrumbTrailMode: 'dots' },
    )

    const pointFeatures = collection.features.filter((feature) => feature.geometry.type === 'Point')

    expect(pointFeatures.map((feature) => feature.properties?.featureKind)).toEqual([
      'breadcrumb',
      'breadcrumb',
      'device',
    ])
    expect(pointFeatures[0]?.properties?.color).toBe('#F97316')
  })

  it('renders one breadcrumb dot for every retained Traccar fix [DON-259]', () => {
    const breadcrumbs = [
      {
        id: 101,
        deviceId: 1,
        latitude: 52,
        longitude: -9.7,
        fixTime: '2026-07-19T12:14:00.000Z',
      },
      {
        id: 102,
        deviceId: 1,
        latitude: 52.00001,
        longitude: -9.70001,
        fixTime: '2026-07-19T12:14:05.000Z',
      },
      {
        id: 103,
        deviceId: 1,
        latitude: 52.00002,
        longitude: -9.70002,
        fixTime: '2026-07-19T12:14:10.000Z',
      },
      {
        id: 104,
        deviceId: 1,
        latitude: 52.00003,
        longitude: -9.70003,
        fixTime: '2026-07-19T12:14:15.000Z',
      },
    ].map((position) => normalizeTraccarPosition(position, 'live'))

    const collection = createTrackingFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [],
        breadcrumbs,
      },
      5 * 60 * 1000,
      { deviceColors: { '1': '#F97316' }, breadcrumbSize: 8, breadcrumbTrailMode: 'dots' },
    )

    expect(collection.features).toHaveLength(breadcrumbs.length)
    expect(collection.features.map((feature) => feature.geometry)).toEqual(
      breadcrumbs.map((position) => ({
        type: 'Point',
        coordinates: [position.lon, position.lat],
      })),
    )
  })

  it('carries exact source identity and fix time through breadcrumb-dot GeoJSON', () => {
    const [breadcrumb] = [
      {
        id: 8_941,
        deviceId: 7,
        latitude: 52.1234567,
        longitude: -9.7654321,
        fixTime: '2026-08-10T12:34:56.000Z',
      },
    ].map((position) => normalizeTraccarPosition(position, 'live'))

    const createExactBreadcrumbDotFeatureCollection = (
      trackingGeoJsonModule as typeof trackingGeoJsonModule & {
        readonly createExactBreadcrumbDotFeatureCollection?: (
          positions: readonly NonNullable<typeof breadcrumb>[],
          style: { readonly deviceColors: Readonly<Record<string, string>> },
        ) => ReturnType<typeof createDeviceFeatureCollection>
      }
    ).createExactBreadcrumbDotFeatureCollection
    expect(createExactBreadcrumbDotFeatureCollection).toBeTypeOf('function')
    if (createExactBreadcrumbDotFeatureCollection === undefined) {
      throw new Error('Exact dots require a dedicated GeoJSON feature builder.')
    }

    const collection = createExactBreadcrumbDotFeatureCollection(
      [{
        ...breadcrumb!,
        id: 'persisted-row-uuid',
        source_position_id: '8941',
      }],
      { deviceColors: { '7': '#F97316' } },
    )

    expect(collection.features).toEqual([
      expect.objectContaining({
        id: '7:id:8941',
        geometry: {
          type: 'Point',
          coordinates: [-9.7654321, 52.1234567],
        },
        properties: expect.objectContaining({
          deviceId: '7',
          featureKind: 'breadcrumb',
          sourcePositionId: '8941',
          timestamp: '2026-08-10T12:34:56.000Z',
        }),
      }),
    ])
  })

  it('keeps legacy exact-dot identity stable without calling a local row id a source id', () => {
    const createExactBreadcrumbDotFeatureCollection = (
      trackingGeoJsonModule as typeof trackingGeoJsonModule & {
        readonly createExactBreadcrumbDotFeatureCollection: (
          positions: readonly (ReturnType<typeof normalizeTraccarPosition> & {
            readonly source_position_id: string | null
          })[],
          style: { readonly deviceColors: Readonly<Record<string, string>> },
        ) => ReturnType<typeof createDeviceFeatureCollection>
      }
    ).createExactBreadcrumbDotFeatureCollection
    const createLegacyPosition = () => ({
      ...normalizeTraccarPosition(
        {
          id: 100,
          deviceId: 7,
          latitude: 52.1234567,
          longitude: -9.7654321,
          fixTime: '2026-08-10T12:34:56.000Z',
        },
        'live',
      ),
      id: 'persisted-row-uuid',
      source_position_id: null,
    })

    const beforeRestart = createExactBreadcrumbDotFeatureCollection(
      [createLegacyPosition()],
      { deviceColors: {} },
    ).features[0]
    const afterRestart = createExactBreadcrumbDotFeatureCollection(
      [createLegacyPosition()],
      { deviceColors: {} },
    ).features[0]

    expect(beforeRestart).toEqual(expect.objectContaining({
      id: '7:stored:persisted-row-uuid',
      properties: expect.objectContaining({
        sourcePositionId: null,
      }),
    }))
    expect(afterRestart?.id).toBe(beforeRestart?.id)
  })

  it('segments breadcrumb lines on time gaps and draws a one-point segment as a lone fix [DON-338] [LIV-5]', () => {
    const collection = createBreadcrumbFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [],
        breadcrumbs: [
          normalizeTraccarPosition(
            {
              id: 1,
              deviceId: 1,
              latitude: 52.0,
              longitude: -9.7,
              fixTime: '2026-04-06T10:00:00.000Z',
            },
            'live',
          ),
          normalizeTraccarPosition(
            {
              id: 2,
              deviceId: 1,
              latitude: 52.0002,
              longitude: -9.7002,
              fixTime: '2026-04-06T10:03:00.000Z',
            },
            'live',
          ),
          normalizeTraccarPosition(
            {
              id: 3,
              deviceId: 1,
              latitude: 52.1,
              longitude: -9.8,
              fixTime: '2026-04-06T11:30:00.000Z',
            },
            'live',
          ),
        ],
      },
      5 * 60 * 1000,
    )

    expect(collection.features).toHaveLength(3)
    expect(collection.features[0]?.geometry.type).toBe('LineString')
    expect(collection.features[0]?.properties.deviceId).toBe('1')
    expect(collection.features[1]?.properties.featureKind).toBe('breadcrumbGap')
    expect(collection.features[2]?.geometry).toEqual({ type: 'Point', coordinates: [-9.8, 52.1] })
    expect(collection.features[2]?.properties).toEqual(expect.objectContaining({
      deviceId: '1',
      featureKind: 'breadcrumbLoneFix',
    }))
  })

  it('connects sparse but operational breadcrumb cadence into a readable trail [DON-189]', () => {
    const breadcrumbs = Array.from({ length: 6 }, (_, index) =>
      normalizeTraccarPosition(
        {
          id: index + 1,
          deviceId: 1,
          latitude: 52 + index * 0.004,
          longitude: -9.7 - index * 0.006,
          fixTime: new Date(Date.UTC(2026, 4, 14, 10, index * 6, 0)).toISOString(),
        },
        'live',
      ),
    )

    const collection = createBreadcrumbFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [],
        breadcrumbs,
      },
      DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
    )

    expect(collection.features).toHaveLength(1)
    expect(collection.features[0]?.geometry.type).toBe('LineString')
    expect(collection.features[0]?.geometry.coordinates).toHaveLength(6)
  })

  it('uses operator-configured breadcrumb colours per device', () => {
    const collection = createBreadcrumbFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [],
        breadcrumbs: [
          normalizeTraccarPosition(
            {
              id: 1,
              deviceId: 1,
              latitude: 52.0,
              longitude: -9.7,
              fixTime: '2026-04-06T10:00:00.000Z',
            },
            'live',
          ),
          normalizeTraccarPosition(
            {
              id: 2,
              deviceId: 1,
              latitude: 52.0002,
              longitude: -9.7002,
              fixTime: '2026-04-06T10:03:00.000Z',
            },
            'live',
          ),
        ],
      },
      5 * 60 * 1000,
      { deviceColors: { '1': '#F97316' }, breadcrumbSize: 6 },
    )

    expect(collection.features[0]?.properties.color).toBe('#F97316')
  })

  it('builds a large single-device breadcrumb line without dropping current positions', () => {
    const breadcrumbs = Array.from({ length: 14_500 }, (_, index) =>
      normalizeTraccarPosition(
        {
          id: index + 1,
          deviceId: 2,
          latitude: 52 + index / 1_000_000,
          longitude: -9.7 - index / 1_000_000,
          fixTime: new Date(Date.UTC(2026, 4, 14, 10, 0, index)).toISOString(),
        },
        'live',
      ),
    )

    const collection = createBreadcrumbFeatureCollection(
      {
        devices: devicesFixture.map((device) => normalizeTraccarDevice(device)),
        positions: [
          normalizeTraccarPosition(
            {
              id: 20_000,
              deviceId: 2,
              latitude: 52.1,
              longitude: -9.8,
              fixTime: '2026-05-16T10:30:00.000Z',
            },
            'live',
          ),
        ],
        breadcrumbs,
      },
      5 * 60 * 1000,
    )

    expect(collection.features).toHaveLength(1)
    expect(collection.features[0]?.geometry.type).toBe('LineString')
    expect(collection.features[0]?.geometry.coordinates).toHaveLength(14_500)
  })

  it('does not apply one global render budget across all device breadcrumbs [DON-159]', () => {
    const existing = Array.from({ length: 22_000 }, (_, index) =>
      normalizeTraccarPosition(
        {
          id: index + 1,
          deviceId: (index % 25) + 1,
          latitude: 52 + index / 1_000_000,
          longitude: -9.7 - index / 1_000_000,
          fixTime: new Date(Date.UTC(2026, 4, 14, 10, 0, index)).toISOString(),
        },
        'live',
      ),
    )
    const incoming = Array.from({ length: 3_000 }, (_, index) =>
      normalizeTraccarPosition(
        {
          id: 30_000 + index,
          deviceId: (index % 25) + 1,
          latitude: 52.1 + index / 1_000_000,
          longitude: -9.8 - index / 1_000_000,
          fixTime: new Date(Date.UTC(2026, 4, 14, 16, 0, index)).toISOString(),
        },
        'live',
      ),
    )

    const accumulated = appendBreadcrumbPositions(existing, incoming)

    expect(accumulated).toHaveLength(25_000)
    expect(accumulated[0]?.timestamp).toBe('2026-05-14T10:00:00.000Z')
    expect(accumulated.at(-1)?.timestamp).toBe('2026-05-14T16:49:59.000Z')
  })

  it('keeps worst-case per-device retained trail rendering bounded [DON-159]', () => {
    const breadcrumbs = Array.from({ length: 33 * 6_000 }, (_, index) => {
      const deviceId = (index % 33) + 1
      return normalizeTraccarPosition(
        {
          id: index + 1,
          deviceId,
          latitude: 52 + index / 10_000_000,
          longitude: -9.7 - index / 10_000_000,
          fixTime: new Date(Date.UTC(2026, 5, 13, 0, 0, index)).toISOString(),
        },
        'live',
      )
    })

    const accumulated = accumulateBreadcrumbPositions([], breadcrumbs)
    const collection = createBreadcrumbFeatureCollection(
      {
        devices: [],
        positions: [],
        breadcrumbs: accumulated.positions,
      },
      5 * 60 * 1000,
    )

    expect(accumulated.positions.length).toBe(
      accumulated.metadata.deviceBudgets.reduce(
        (total, budget) => total + budget.retained,
        0,
      ),
    )
    expect(
      accumulated.metadata.deviceBudgets.every(
        (budget) =>
          budget.retained >= 2_500 &&
          budget.retained <= 5_000 &&
          budget.truncated,
      ),
    ).toBe(true)
    expect(collection.features).toHaveLength(33)
  }, 15_000)

  it('reuses breadcrumb line features when only current positions change [DON-212]', () => {
    const breadcrumbs = Array.from({ length: 180 }, (_, index) =>
      normalizeTraccarPosition(
        {
          id: index + 1,
          deviceId: (index % 3) + 1,
          latitude: 52 + index / 1_000_000,
          longitude: -9.7 - index / 1_000_000,
          fixTime: new Date(Date.UTC(2026, 5, 13, 10, 0, index)).toISOString(),
        },
        'live',
      ),
    )
    const devices = devicesFixture.map((device) => normalizeTraccarDevice(device))
    const firstSnapshot = {
      devices,
      positions: [
        normalizeTraccarPosition(
          {
            id: 10_001,
            deviceId: 1,
            latitude: 52.001,
            longitude: -9.701,
            fixTime: '2026-06-13T10:03:00.000Z',
          },
          'live',
        ),
      ],
      breadcrumbs,
    }
    const secondSnapshot = {
      ...firstSnapshot,
      positions: [
        normalizeTraccarPosition(
          {
            id: 10_002,
            deviceId: 1,
            latitude: 52.002,
            longitude: -9.702,
            fixTime: '2026-06-13T10:04:00.000Z',
          },
          'live',
        ),
      ],
    }
    const parseSpy = vi.spyOn(Date, 'parse')

    try {
      createTrackingFeatureCollection(
        firstSnapshot,
        DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
      )
      const parseCallsAfterFirstBuild = parseSpy.mock.calls.length

      createTrackingFeatureCollection(
        secondSnapshot,
        DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS,
      )

      // Only the changed current position may be parsed; breadcrumb history is reused
      // (the marker's newest-known-fix choice parses the position time) [DON-312].
      expect(parseSpy.mock.calls.slice(parseCallsAfterFirstBuild).map(([value]) => value)).toEqual(
        secondSnapshot.positions.map((position) => position.timestamp),
      )
    } finally {
      parseSpy.mockRestore()
    }
  })
})
