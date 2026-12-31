import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useStationaryAttentionStore } from '../../src/features/tracking/stationary-attention-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { NormalizedTrackingPosition, TrackingConnectionStatus, TrackingSnapshot } from '../../src/features/tracking/tracking-types'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'

const START = Date.parse('2026-11-26T10:00:00.000Z')
const LINE = 'Not-moving warnings are off for 1 person: their trail is not being recorded'
const online: TrackingConnectionStatus = { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null }

function fix(id: string, minutes: number): NormalizedTrackingPosition {
  return {
    id, device_id: 'one', lat: 52, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: 4,
    timestamp: new Date(START + minutes * 60_000).toISOString(), timestamp_source: 'fix', source: 'osmand',
    data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
  }
}

const device = { device_id: 'one', name: 'one', status: 'online', last_seen: null, unique_id: null, category: null } as const

let root: Root | null = null
let latest: ReturnType<typeof useTrackingHeadline> | null = null

/** Keeps the hook's latest value for the assertions. */
function record(headline: ReturnType<typeof useTrackingHeadline>): null {
  latest = headline
  return null
}

/** Publishes a snapshot the way the runtime does, through the tracking store. */
function publish(kept: readonly NormalizedTrackingPosition[], current: NormalizedTrackingPosition): void {
  const snapshot: TrackingSnapshot = { devices: [device], positions: [current], breadcrumbs: kept }
  act(() => {
    useTrackingStore.setState({ snapshot })
    useStationaryAttentionStore.getState().applySnapshot(snapshot, 'mission-1')
  })
}

/** Renders the headline hook and returns a live view of its latest value. */
function renderHeadline(): { readonly current: ReturnType<typeof useTrackingHeadline> } {
  function Probe() {
    return record(useTrackingHeadline())
  }
  root = createRoot(document.createElement('div'))
  act(() => { root!.render(<Probe />) })
  return { get current() { return latest! } }
}

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

describe('the not-moving-off line, driven through the stores [DON-384]', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    useTrackingStore.setState({ status: online })
    useMissionStore.setState({ phase: 'active' })
  })
  afterEach(() => {
    act(() => { root?.unmount() })
    root = null
    vi.useRealTimers()
    useMissionStore.setState({ phase: 'idle' })
    useStationaryAttentionStore.setState(useStationaryAttentionStore.getInitialState())
  })

  it('appears after two minutes with one kept fix, even with an unsaved newer live fix, and says it once', () => {
    const result = renderHeadline()
    publish([fix('a', 0)], fix('b', 1))
    advance(119_000)
    expect(result.current.issues).not.toContain(LINE)
    advance(2_000)
    expect(result.current.issues.filter((issue) => issue === LINE)).toHaveLength(1)
    expect(result.current.problems).toContain('1 not-moving off')
  })

  it('clears when a second fix is kept', () => {
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    advance(121_000)
    expect(result.current.issues).toContain(LINE)
    publish([fix('a', 0), fix('b', 1)], fix('b', 1))
    expect(result.current.issues).not.toContain(LINE)
  })

  it('is not delayed when the wall clock is set back', () => {
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    vi.setSystemTime(START - 60 * 60_000)
    advance(121_000)
    expect(result.current.issues).toContain(LINE)
  })

  it('stays quiet while paused, and restarts the wait on resume', () => {
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    act(() => { useMissionStore.setState({ phase: 'paused' }) })
    advance(10 * 60_000)
    expect(result.current.issues).not.toContain(LINE)
    act(() => { useMissionStore.setState({ phase: 'active' }) })
    advance(119_000)
    expect(result.current.issues).not.toContain(LINE)
    advance(2_000)
    expect(result.current.issues).toContain(LINE)
  })

  it('stays quiet while tracking is not connected', () => {
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    act(() => { useTrackingStore.setState({ status: { ...online, mode: 'offline' } }) })
    advance(10 * 60_000)
    expect(result.current.issues).not.toContain(LINE)
  })

  it('waits two refreshes on a five-minute refresh interval', () => {
    useStationaryAttentionStore.getState().setPollInterval(5 * 60_000)
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    advance(9 * 60_000)
    expect(result.current.issues).not.toContain(LINE)
    advance(61_000)
    expect(result.current.issues).toContain(LINE)
  })

  // DON-500: the trail had two or more kept positions, then stopped growing
  // while live positions carried on.
  describe('when an established trail stops being recorded [DON-500]', () => {
    const kept = [fix('a', -1), fix('b', 0)]
    /** A live position well away from the last kept one. */
    const away = (id: string, minutes: number) => ({ ...fix(id, minutes), lat: 52.002 })

    it('says the check is off once someone has moved away and stopped elsewhere', () => {
      const result = renderHeadline()
      publish(kept, fix('b', 0))
      for (let minute = 1; minute <= 2; minute++) {
        publish(kept, away(`live-${minute}`, minute))
        advance(60_000)
      }
      expect(result.current.issues).not.toContain(LINE)
      publish(kept, away('live-3', 3))
      advance(1_000)
      expect(result.current.issues).toContain(LINE)
      // The gap being reported is real: half an hour still in one place raises no warning.
      for (let minute = 4; minute <= 34; minute++) {
        publish(kept, away(`live-${minute}`, minute))
        advance(60_000)
      }
      expect(useStationaryAttentionStore.getState().byDevice.one?.state).toBe('none')
      expect(result.current.issues).toContain(LINE)
    })

    it('names failed saving as the possible cause', () => {
      const result = renderHeadline()
      act(() => { useTrackingStore.setState({ status: { ...online, warning: 'MISSION STORAGE FAILED', warningCodes: ['mission_storage_failed'] } }) })
      for (let minute = 1; minute <= 4; minute++) {
        publish(kept, away(`live-${minute}`, minute))
        advance(60_000)
      }
      expect(result.current.issues).toContain(`${LINE} (possible cause: trail positions are not being saved)`)
    })

    it('stays quiet for a tracker that has not moved, whose warning still fires', () => {
      const result = renderHeadline()
      for (let minute = 1; minute <= 20; minute++) {
        publish(kept, fix(`live-${minute}`, minute))
        advance(60_000)
        expect(result.current.issues).not.toContain(LINE)
      }
      expect(useStationaryAttentionStore.getState().byDevice.one?.state).toBe('attention')
    })

    it('stays quiet for one stray position, whether it is followed by a return or by silence', () => {
      const result = renderHeadline()
      publish(kept, away('stray', 1))
      advance(10 * 60_000)
      // The same unsaved position answered again is still only one position.
      publish(kept, { ...away('stray', 1) })
      advance(10 * 60_000)
      expect(result.current.issues).not.toContain(LINE)
      publish(kept, fix('back', 21))
      publish(kept, away('stray-2', 22))
      advance(10 * 60_000)
      expect(result.current.issues).not.toContain(LINE)
    })

    it('stays quiet while the trail keeps growing one refresh behind someone walking', () => {
      const result = renderHeadline()
      const walk = Array.from({ length: 12 }, (_, minute) => ({ ...fix(`walk-${minute}`, minute), lat: 52 + minute * 0.002 }))
      for (let minute = 2; minute < walk.length; minute++) {
        publish(walk.slice(0, minute), walk[minute]!)
        advance(60_000)
        expect(result.current.issues).not.toContain(LINE)
      }
    })

    it.each([
      ['two kept positions apart', [0, 0.001]],
      ['a longer walk', [0, 0.001, 0.002, 0.003]],
      ['a long stop, then one kept step away', [0, 0, 0.001]],
    ])('says the check is off when the trail stopped part-way through a walk: %s', (_name, offsets) => {
      const walked = offsets.map((offset, index) =>
        ({ ...fix(`walked-${index}`, index === 0 ? -25 : index - offsets.length + 1), lat: 52 + offset }))
      const elsewhere = (minute: number) => ({ ...fix(`live-${minute}`, minute), lat: 52.006 })
      const result = renderHeadline()
      publish(walked, elsewhere(1))
      advance(10 * 60_000)
      // One position away is still not enough, however long it is on show.
      expect(result.current.issues).not.toContain(LINE)
      for (let minute = 11; minute <= 45; minute++) {
        publish(walked, elsewhere(minute))
        advance(60_000)
      }
      expect(useStationaryAttentionStore.getState().byDevice.one?.state).toBe('none')
      expect(result.current.issues).toContain(LINE)
    })

    it('stays quiet when the newest position is beside the last kept step of a walk, and that warning still fires', () => {
      const walked = [fix('a', -1), { ...fix('b', 0), lat: 52.001 }]
      const result = renderHeadline()
      for (let minute = 1; minute <= 20; minute++) {
        publish(walked, { ...fix(`live-${minute}`, minute), lat: 52.001 })
        advance(60_000)
        expect(result.current.issues).not.toContain(LINE)
      }
      expect(useStationaryAttentionStore.getState().byDevice.one?.state).toBe('attention')
    })

    it.each([true, false])('says so for someone who has left an earlier stop that still shows as not moving (noted: %s)', (noted) => {
      const stopped = [fix('a', -25), fix('b', 0)]
      const result = renderHeadline()
      publish(stopped, fix('b', 0))
      if (noted) act(() => { useStationaryAttentionStore.getState().acknowledge('one') })
      // Still at the stop: the warning showing is about where they are now.
      for (let minute = 1; minute <= 4; minute++) {
        publish(stopped, fix(`still-${minute}`, minute))
        advance(60_000)
      }
      expect(result.current.issues).not.toContain(LINE)
      for (let minute = 5; minute <= 40; minute++) {
        publish(stopped, away(`live-${minute}`, minute))
        advance(60_000)
      }
      expect(useStationaryAttentionStore.getState().byDevice.one).toMatchObject({ state: 'attention', acknowledged: noted })
      expect(result.current.issues).toContain(LINE)
    })

    it('clears when the trail is recorded again', () => {
      const result = renderHeadline()
      for (let minute = 1; minute <= 4; minute++) {
        publish(kept, away(`live-${minute}`, minute))
        advance(60_000)
      }
      expect(result.current.issues).toContain(LINE)
      publish([...kept, away('live-4', 4)], away('live-4', 4))
      expect(result.current.issues).not.toContain(LINE)
    })

    it('waits two refreshes when tracking refreshes every ten minutes', () => {
      useStationaryAttentionStore.getState().setPollInterval(10 * 60_000)
      const result = renderHeadline()
      publish(kept, away('live-1', 1))
      advance(10 * 60_000)
      publish(kept, away('live-2', 11))
      advance(9 * 60_000)
      expect(result.current.issues).not.toContain(LINE)
      advance(61_000)
      expect(result.current.issues).toContain(LINE)
    })
  })

  it('says nothing before a mission is running', () => {
    act(() => { useMissionStore.setState({ phase: 'idle' }) })
    const result = renderHeadline()
    publish([fix('a', 0)], fix('a', 0))
    advance(10 * 60_000)
    expect(result.current.issues).not.toContain(LINE)
  })
})
