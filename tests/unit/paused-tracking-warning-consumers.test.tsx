import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { TrackingAlarm, TrackingDetails, WorkspaceTopBar } from '../../src/components/workspace/workspace-chrome'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import { countPeopleNeedingAttention } from '../../src/features/workspace/people-model'
import { usePeopleRows } from '../../src/features/workspace/use-people-rows'
import { applyTrackingSnapshot, markTrackingStopped, useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'

// Audit M-34 follow-up: while a mission is paused, the routine pause notice is
// left out of the warnings, but any other warning sent with it must still reach
// the top bar and Tracking details.

const PAUSE_NOTICE = 'Live refresh suspended while mission is paused.'
const HISTORY_WARNING =
  'PARTICIPANT HISTORY UNAVAILABLE — Traccar device 3 has no saved record in this mission, so earlier history cannot be downloaded and Finish stays blocked.'

const BASE = {
  positions: [], ingestRejected: 0, evidenceState: 'healthy', evidenceLossAcknowledged: false, conflictCount: 0,
  stationaryCount: 0, notedCount: 0, coverage: { status: 'inactive' } as const, hiddenLocationCount: 0, allLocationsHidden: false, mapUpdateFailed: false,
} as const

function pausedHeadline(warning: string, warningCodes: TrackingConnectionStatus['warningCodes']) {
  return describeTrackingHeadline({
    ...BASE,
    phase: 'paused',
    status: { mode: 'idle', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning, warningCodes },
  })
}

function happenedSection(markup: string): string {
  const match = /<dd data-testid="ws-tracking-happened">([\s\S]*?)<\/dd>/u.exec(markup)
  expect(match).not.toBeNull()
  return match![1]!
}

const noop = () => undefined

describe('paused mission keeps unrelated tracking warnings visible [M-34]', () => {
  it('shows the history warning in the top bar and Tracking details, without the pause notice', () => {
    const headline = pausedHeadline(`${PAUSE_NOTICE} ${HISTORY_WARNING}`, ['mission_paused', 'participant_history_unavailable'])

    expect(headline.condition).toBe('paused')
    expect(headline.problems).toEqual(['MISSION PAUSED', 'History unavailable'])
    expect(headline.issues).toEqual([HISTORY_WARNING])

    const topBar = renderToStaticMarkup(
      <WorkspaceTopBar
        headline={headline}
        missionAttention={false}
        missionOpen={false}
        onOpenTracking={noop}
        onToggleMission={noop}
        panelButtons={null}
        weather={null}
      />,
    )
    expect(topBar).toContain('MISSION PAUSED')
    expect(topBar).toContain('History unavailable')

    const happened = happenedSection(renderToStaticMarkup(<TrackingDetails headline={headline} onClose={noop} />))
    expect(happened).toContain('PARTICIPANT HISTORY UNAVAILABLE')
    expect(happened).not.toContain('Live refresh suspended')
  })

  it('keeps the record-not-saving warning, which also says live refresh is suspended', () => {
    const backpressure = 'LIVE REFRESH SUSPENDED — new positions are not being saved to the mission record, so the map is no longer updating. Treat team positions as old until this clears.'
    const headline = pausedHeadline(`${PAUSE_NOTICE} ${backpressure}`, ['mission_paused', 'evidence_backpressure'])

    expect(headline.issues).toEqual([backpressure])
    expect(headline.problems).toEqual(['MISSION PAUSED', 'Record behind'])
    const happened = happenedSection(renderToStaticMarkup(<TrackingDetails headline={headline} onClose={noop} />))
    expect(happened).toContain('new positions are not being saved')
  })

  it('still leaves a pause notice on its own out of the warnings', () => {
    const headline = pausedHeadline(PAUSE_NOTICE, ['mission_paused'])

    expect(headline.problems).toEqual(['MISSION PAUSED'])
    expect(headline.issues).toEqual([])
    const happened = happenedSection(renderToStaticMarkup(<TrackingDetails headline={headline} onClose={noop} />))
    expect(happened).not.toContain('<li>')
  })
})

describe('stopped tracking offers only what can work [audit B1]', () => {
  it('counts everyone as needing a look once a paused window has stopped for good', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    const root = createRoot(container)
    const Count = () => <>{countPeopleNeedingAttention(usePeopleRows())}</>
    const timestamp = new Date().toISOString()
    useMissionStore.setState({ phase: 'paused' })
    applyTrackingSnapshot({
      devices: [{ device_id: 'alpha', name: 'Alpha', status: 'online', last_seen: timestamp, unique_id: null, category: null }],
      positions: [{
        id: 'p1', device_id: 'alpha', lat: 52, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
        timestamp, timestamp_source: 'fix', source: 'osmand', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
      }],
      breadcrumbs: [],
    })
    try {
      act(() => { root.render(<Count />) })
      expect(container.textContent).toBe('0')
      act(() => { markTrackingStopped() })
      expect(container.textContent).toBe('1')
    } finally {
      act(() => { root.unmount() })
      useMissionStore.setState({ phase: 'idle' })
      useTrackingStore.setState(useTrackingStore.getInitialState(), true)
      vi.unstubAllGlobals()
    }
  })

  it('tells the operator to restart, with no Resume or Reconnect button', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    const root = createRoot(container)
    useMissionStore.setState({ phase: 'paused' })
    try {
      const headline = describeTrackingHeadline({
        ...BASE,
        phase: 'paused',
        status: {
          mode: 'offline', consecutiveFailures: 0, recovered: false, lastSuccessAt: null,
          warning: 'Tracking has stopped because SAR Tracker was asked to close or reload.', warningCodes: ['tracking_stopped'],
        },
      })
      // The alarm reads the live mission phase, which static markup would not see.
      const pausedAlarm = pausedHeadline(PAUSE_NOTICE, ['mission_paused'])
      act(() => { root.render(<TrackingAlarm headline={pausedAlarm} onOpenTracking={noop} />) })
      expect(container.textContent).toContain('Resume mission')
      act(() => { root.render(<TrackingAlarm headline={headline} onOpenTracking={noop} />) })
      expect(container.textContent).toContain('TRACKING STOPPED')
      expect(container.textContent).not.toContain('Resume mission')
      const details = renderToStaticMarkup(<TrackingDetails headline={headline} onClose={noop} />)
      expect(details).toContain('Close SAR Tracker, then start it again to resume tracking.')
      expect(details).not.toContain('data-testid="ws-reconnect"')
    } finally {
      act(() => { root.unmount() })
      useMissionStore.setState({ phase: 'idle' })
      vi.unstubAllGlobals()
    }
  })
})
