import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createDeviceFeatureCollection } from '../../src/features/tracking/tracking-geojson'
import {
  applyTrackingSnapshot,
  applyTrackingStatus,
  markTrackingStopped,
  useTrackingStore,
} from '../../src/features/tracking/tracking-store'
import { isCriticalTrackingTrustWarning } from '../../src/features/tracking/tracking-trust-warning'
import type { TrackingConnectionStatus, TrackingSnapshot } from '../../src/features/tracking/tracking-types'

// Audit B1: a window whose close, reload or quit failed stays open with its
// tracking runtime gone. What it shows must stay true without any more polls.

const NOW = new Date('2026-08-22T10:00:00.000Z')
const HISTORY = 'Some trail history was left out or could not be checked.'
const STORAGE = 'MISSION STORAGE FAILED'

function status(overrides: Partial<TrackingConnectionStatus> = {}): TrackingConnectionStatus {
  return {
    mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: NOW.toISOString(), warning: null, warningCodes: [], ...overrides,
  }
}

function snapshot(timestamp = NOW.toISOString()): TrackingSnapshot {
  return {
    devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: timestamp, unique_id: null, category: null }],
    positions: [{
      id: 'p1', device_id: 'alpha', lat: 52, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
      timestamp, timestamp_source: 'fix', source: 'osmand', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
    }],
    breadcrumbs: [],
  }
}

const published = () => useTrackingStore.getState()

/** Whether the map draws the device as out of date. */
const drawnStale = () => createDeviceFeatureCollection(published().snapshot).features[0]?.properties?.stale

beforeEach(() => { vi.useFakeTimers({ now: NOW }) })
afterEach(() => {
  useTrackingStore.setState(useTrackingStore.getInitialState(), true)
  vi.useRealTimers()
})

describe('stopped tracking [audit B1]', () => {
  it('keeps the problems reported before tracking stopped', () => {
    applyTrackingStatus(status({ warning: HISTORY, warningCodes: ['history_rows_rejected'] }))
    markTrackingStopped()
    expect(published().status).toMatchObject({ mode: 'offline', warningCodes: ['tracking_stopped', 'history_rows_rejected'] })
    expect(published().status.warning).toContain(HISTORY)
  })

  it('shows a save failure reported while the last poll settles, and never drops it', () => {
    applyTrackingStatus(status({ warning: HISTORY, warningCodes: ['history_rows_rejected'] }))
    markTrackingStopped()
    applyTrackingStatus(status({ warning: STORAGE, warningCodes: ['mission_storage_failed'] }))
    applyTrackingStatus(status())
    markTrackingStopped()

    expect(published().status.mode).toBe('offline')
    expect(published().status.warningCodes).toEqual(['tracking_stopped', 'history_rows_rejected', 'mission_storage_failed'])
    expect(published().status.warning).toContain(HISTORY)
    expect(published().status.warning).toContain(STORAGE)
  })

  it('says a repeated problem once, and keeps a warning that has no code', () => {
    applyTrackingStatus(status({ warning: HISTORY, warningCodes: undefined }))
    markTrackingStopped()
    applyTrackingStatus(status({ warning: `${HISTORY} ${STORAGE}`, warningCodes: ['history_rows_rejected', 'mission_storage_failed'] }))
    expect(published().status.warning?.split(HISTORY)).toHaveLength(2)
    expect(published().status.warningCodes).toContain('unclassified')
  })

  it.each([
    ['history_refresh_failed', 'BREADCRUMB HISTORY REFRESH FAILED — current fixes remain live; exact history will retry.', 'BREADCRUMB HISTORY REFRESH FAILED'],
    ['history_storage_failed', 'Breadcrumb history could not be loaded from mission storage; current fixes remain live.', 'Saved trail history could not be loaded'],
    ['history_incomplete', 'Breadcrumb history incomplete for Alpha; retrying while current fixes remain live.', 'Some trail history is missing'],
    ['cache_update_failed', 'TRACKING FALLBACK CACHE UPDATE FAILED — live fixes remain visible.', 'could not be updated'],
  ] as const)('keeps %s without its promise of live positions or a retry', (code, text, kept) => {
    // Whether it was reported before tracking stopped, or by the last poll while stopping.
    for (const late of [false, true]) {
      useTrackingStore.setState(useTrackingStore.getInitialState(), true)
      if (late) markTrackingStopped()
      applyTrackingStatus(status({ warning: `Breadcrumb history is reconciling for Bravo; current fixes remain live. ${text}`, warningCodes: ['history_reconciling', code] }))
      markTrackingStopped()
      expect(published().status.warningCodes).toEqual(['tracking_stopped', code])
      expect(published().status.warning).toContain(kept)
      expect(published().status.warning).not.toMatch(/\blive\b|retry|remain visible|reconciling/iu)
    }
  })

  it('leaves out connection notices, which no longer apply', () => {
    applyTrackingStatus(status({ warning: 'Tracking connection restored.', warningCodes: ['connection_restored'] }))
    markTrackingStopped()
    expect(published().status.warning).toBe('Tracking has stopped because SAR Tracker was asked to close or reload.')
    expect(published().status.warningCodes).toEqual(['tracking_stopped'])
    expect(isCriticalTrackingTrustWarning(published().status.warning)).toBe(true)
  })

  it('marks a position out of date on the map once it is five minutes old', () => {
    applyTrackingSnapshot(snapshot())
    markTrackingStopped()
    vi.advanceTimersByTime(4 * 60_000)
    expect(drawnStale()).toBe(false)
    vi.advanceTimersByTime(90_000)
    expect(drawnStale()).toBe(true)
  })

  it('ages a snapshot that lands after tracking stopped', () => {
    markTrackingStopped()
    applyTrackingSnapshot(snapshot('2026-08-22T09:50:00.000Z'))
    expect(drawnStale()).toBe(true)
    applyTrackingSnapshot(snapshot())
    expect(drawnStale()).toBe(false)
    vi.advanceTimersByTime(6 * 60_000)
    expect(drawnStale()).toBe(true)
  })
})
