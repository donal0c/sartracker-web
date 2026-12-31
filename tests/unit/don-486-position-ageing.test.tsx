import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useStationaryAttentionStore } from '../../src/features/tracking/stationary-attention-store'
import { createDeviceFeatureCollection } from '../../src/features/tracking/tracking-geojson'
import { applyTrackingSnapshot, applyTrackingStatus, useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { NormalizedTrackingPosition, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import type { PersonRow } from '../../src/features/workspace/people-model'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import { usePeopleRows } from '../../src/features/workspace/use-people-rows'

// DON-486: with a refresh interval over five minutes nothing re-checked how old
// a position was between polls. Nothing is published here after the one poll,
// so neither a poll nor a history update can correct the display.

const NOW = new Date('2026-12-31T10:00:00.000Z')
const MINUTE = 60_000

function fix(overrides: Partial<NormalizedTrackingPosition> = {}): NormalizedTrackingPosition {
  return {
    id: 'p1', device_id: 'alpha', lat: 52, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: 5,
    timestamp: NOW.toISOString(), timestamp_source: 'fix', source: 'osmand', data_origin: 'live',
    cache_age_seconds: null, device_cache_stale: false, fix_time_unverified: false, ...overrides,
  }
}

function snapshot(position = fix()): TrackingSnapshot {
  return {
    devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: position.timestamp, unique_id: null, category: null }],
    positions: [position],
    // Two kept trail positions, so the not-moving check itself is on.
    breadcrumbs: [fix({ id: 'p0', timestamp: new Date(Date.parse(position.timestamp) - MINUTE).toISOString() }), { ...position, fix_time_unverified: false, timestamp_source: 'fix' }],
  }
}

let root: Root | null = null
let people: readonly PersonRow[] = []
let headline: ReturnType<typeof useTrackingHeadline> | null = null

/** Keeps what the two hooks last returned for the assertions. */
function record(rows: readonly PersonRow[], next: ReturnType<typeof useTrackingHeadline>): null {
  people = rows
  headline = next
  return null
}

function Probe() { return record(usePeopleRows(), useTrackingHeadline()) }

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const drawnStale = () => createDeviceFeatureCollection(useTrackingStore.getState().snapshot).features[0]?.properties?.stale

/** Publishes one successful poll and renders the People list and headline. */
function poll(next = snapshot()): void {
  act(() => {
    applyTrackingSnapshot(next, 'mission-1')
    applyTrackingStatus({ mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: new Date().toISOString(), warning: null, warningCodes: [] })
  })
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  useMissionStore.setState({ phase: 'active' })
  root = createRoot(document.createElement('div'))
  act(() => { root!.render(<Probe />) })
})
afterEach(() => {
  act(() => { root?.unmount() })
  root = null
  useTrackingStore.setState(useTrackingStore.getInitialState(), true)
  useStationaryAttentionStore.setState(useStationaryAttentionStore.getInitialState(), true)
  useMissionStore.setState({ phase: 'idle' })
  vi.useRealTimers()
})

describe('positions go out of date between polls [DON-486]', () => {
  it('changes the row, card, headline and map together at five minutes', () => {
    poll()
    advance(5 * MINUTE)
    expect(people[0]).toMatchObject({ tone: 'ok', cardWarning: false })
    expect(headline).toMatchObject({ condition: 'ok', text: 'Tracking OK' })
    expect(drawnStale()).toBe(false)

    advance(1_000)
    expect(people[0]).toMatchObject({ tone: 'attention', statusText: 'Out of date, position 5 min ago', cardWarning: true })
    expect(headline?.condition).toBe('attention')
    expect(headline?.issues).toContain('1 position out of date')
    expect(headline?.problems).toContain('1 stale')
    expect(drawnStale()).toBe(true)
  })

  it('does not let a snapshot assessed earlier make an old position fresh again; a newer one does', () => {
    poll()
    advance(6 * MINUTE)
    poll()
    expect(drawnStale()).toBe(true)
    poll(snapshot(fix({ id: 'p2', timestamp: new Date().toISOString() })))
    expect(drawnStale()).toBe(false)
    expect(headline?.condition).toBe('ok')
  })

  it('keeps the warning for an unverified position time as well as the age warning', () => {
    poll(snapshot(fix({ timestamp_source: 'server', fix_time_unverified: true })))
    expect(headline?.issues).toEqual(['1 position time not verified'])
    advance(6 * MINUTE)
    expect(headline?.issues).toEqual(['1 position out of date', '1 position time not verified'])
    expect(people[0]?.statusText).toContain('position time not verified')
  })

  it('names a position left ahead of the laptop clock as that, not as an old position', () => {
    poll()
    // The laptop clock is corrected backwards, with no poll since.
    vi.setSystemTime(NOW.getTime() - 10 * MINUTE)
    advance(16_000)
    expect(headline?.issues).toEqual(['1 position time ahead of laptop clock'])
  })

  it('still leads with the pause while positions age', () => {
    poll()
    act(() => { useMissionStore.setState({ phase: 'paused' }) })
    advance(6 * MINUTE)
    expect(headline?.condition).toBe('paused')
    expect(people[0]).toMatchObject({ statusText: 'Last known position 6 min ago', onlyPaused: true })
  })

  it('ages each person at their own five minutes', () => {
    const older = fix({ id: 'q1', device_id: 'bravo', timestamp: new Date(NOW.getTime() - 2 * MINUTE).toISOString() })
    const first = snapshot()
    poll({
      ...first,
      devices: [...first.devices, { ...first.devices[0]!, device_id: 'bravo', name: 'Bravo' }],
      positions: [...first.positions, older],
    })
    advance(3 * MINUTE + 1_000)
    expect(headline?.issues).toContain('1 position out of date')
    advance(2 * MINUTE)
    expect(headline?.issues).toContain('2 positions out of date')
  })

  it('publishes once when a position expires, and does not touch the not-moving check', () => {
    poll()
    const attention = useStationaryAttentionStore.getState()
    let publications = 0
    const unsubscribe = useTrackingStore.subscribe(() => { publications += 1 })
    advance(60 * MINUTE)
    unsubscribe()
    expect(publications).toBe(1)
    const after = useStationaryAttentionStore.getState()
    expect(after.byDevice).toBe(attention.byDevice)
    expect(after.checkOffSinceByDevice).toBe(attention.checkOffSinceByDevice)
  })
})
