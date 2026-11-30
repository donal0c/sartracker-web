import { describe, expect, it } from 'vitest'

import { drawnTrackingPositionsAreCurrent } from '../../src/features/tracking/tracking-drawn-positions'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'

/** One live fix for one person. */
function fix(id: string, deviceId: string, minute: number): NormalizedTrackingPosition {
  return {
    id,
    device_id: deviceId,
    lat: 52.1,
    lon: -9.7,
    altitude: null,
    speed: null,
    battery: null,
    accuracy: 4,
    timestamp: new Date(Date.UTC(2026, 10, 30, 8, minute)).toISOString(),
    source: 'osmand',
    data_origin: 'live',
    cache_age_seconds: null,
    device_cache_stale: false,
  }
}

/** A snapshot holding these current positions and trail fixes. */
function sent(positions: NormalizedTrackingPosition[], breadcrumbs: NormalizedTrackingPosition[] = []): TrackingSnapshot {
  return { devices: [], positions, breadcrumbs }
}

/** A device feature as the loaded tiles hold it. */
function drawnDevice(deviceId: string, positionId: string) {
  return { properties: { featureKind: 'device', deviceId, sourcePositionId: positionId } }
}

describe('drawn tracking positions are current [DON-390]', () => {
  it('is current when every drawn person shows the newest fix sent', () => {
    expect(drawnTrackingPositionsAreCurrent(
      [drawnDevice('alpha', 'alpha-3'), drawnDevice('bravo', 'bravo-1')],
      sent([fix('alpha-3', 'alpha', 3), fix('bravo-1', 'bravo', 1)]),
    )).toBe(true)
  })

  it('is not current while a tile still shows a fix since replaced', () => {
    expect(drawnTrackingPositionsAreCurrent(
      [drawnDevice('alpha', 'alpha-2'), drawnDevice('bravo', 'bravo-1')],
      sent([fix('alpha-3', 'alpha', 3), fix('bravo-1', 'bravo', 1)]),
    )).toBe(false)
  })

  it('is not current while a tile still shows a person no longer sent', () => {
    expect(drawnTrackingPositionsAreCurrent(
      [drawnDevice('alpha', 'alpha-3'), drawnDevice('charlie', 'charlie-1')],
      sent([fix('alpha-3', 'alpha', 3)]),
    )).toBe(false)
  })

  it('takes a newer trail fix as the newest, as the marker does', () => {
    const snapshot = sent([fix('alpha-2', 'alpha', 2)], [fix('alpha-4', 'alpha', 4)])
    expect(drawnTrackingPositionsAreCurrent([drawnDevice('alpha', 'alpha-4')], snapshot)).toBe(true)
    expect(drawnTrackingPositionsAreCurrent([drawnDevice('alpha', 'alpha-2')], snapshot)).toBe(false)
  })

  it('ignores trail features and people outside the loaded tiles', () => {
    expect(drawnTrackingPositionsAreCurrent(
      [{ properties: { featureKind: 'breadcrumbLine', deviceId: 'alpha' } }, { properties: null }],
      sent([fix('alpha-3', 'alpha', 3), fix('bravo-1', 'bravo', 1)]),
    )).toBe(true)
  })
})
