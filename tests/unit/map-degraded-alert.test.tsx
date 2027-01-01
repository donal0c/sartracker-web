import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { MapDegradedAlert } from '../../src/components/map-degraded-alert'
import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { describeFailureCount, reportDrawingFailure, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createMapOverlaySyncWarning, type MapHealth } from '../../src/lib/map-health'
import type { OfflineMapReadiness } from '../../src/features/map/offline-map-readiness'

describe('map overlay warning alert', () => {
  it('keeps missing imagery and unchecked coverage together without hiding a grid fault [DON-534]', () => {
    const markup = renderToStaticMarkup(
      <MapDegradedAlert
        mapHealth={{status: 'ready', message: 'Map loaded'} as MapHealth}
        gridStatus="Grid unconfirmed"
        discoveryDetail="Offline imagery missing in places."
        offlineReadiness={{tone: 'warning', status: 'limited', detail: 'Check View', label: 'Offline map installed · Current view not checked'}}
      />,
    )
    expect(markup).toContain('Grid unconfirmed')
    expect(markup).toMatch(/map-coverage-notice.*Offline imagery missing in places.*Current view not checked/u)
    expect(markup).not.toContain('Offline map installed')
  })

  it('shows an overlay-specific alert while basemap health remains independent', () => {
    const warning = createMapOverlaySyncWarning('markers', 'markers')
    const mapHealth = {
      status: 'ready',
      message: 'OpenStreetMap basemap ready',
      overlayWarnings: [warning],
    } as MapHealth

    const markup = renderToStaticMarkup(
      <MapDegradedAlert
        mapHealth={mapHealth}
        offlineReadiness={{ tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness}
      />,
    )

    expect(markup).toContain('data-testid="map-degraded-alert"')
    expect(markup).toContain('role="region"')
    expect(markup).toContain('aria-label="Active map alerts, 1 overlay warning"')
    expect(markup).toContain('tabindex="0"')
    // DON-369: the warnings sit above the coordinate bar, the map scale and any GPX notice, in their own band.
    expect(markup).toContain('max-h-[min(50%,calc(100%-var(--sar-coordinate-bar-height,72px)-var(--sar-map-scale-gap)-var(--sar-map-scale-height)-var(--sar-gpx-notice-reserve,0px)-1.5rem))]')
    expect(markup).toContain('bottom-[calc(var(--sar-coordinate-bar-height,72px)+var(--sar-map-scale-gap)+var(--sar-map-scale-height)+var(--sar-gpx-notice-reserve,0px)+0.5rem)]')
    expect(markup).toContain('overflow-y-auto')
    expect(markup).toContain('data-testid="map-overlay-warning-markers"')
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('Markers overlay may be missing or stale')
    expect(markup).not.toContain('data-testid="map-health-degraded"')
    expect(markup).not.toContain('type="button"')
  })
})

describe('startup map notice [DON-304]', () => {
  it('shows why the stored official map was not restored, even when the basemap is healthy', () => {
    const markup = renderToStaticMarkup(
      <MapDegradedAlert
        mapHealth={{
          status: 'ready',
          message: 'OpenTopoMap basemap ready',
          startupMapNotice: 'Discovery Topo unavailable: its offline package cannot be found — showing OpenTopoMap.',
        } as MapHealth}
        offlineReadiness={{ tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness}
      />,
    )

    expect(markup).toContain('data-testid="map-startup-notice"')
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('Discovery Topo unavailable')
  })
})

describe('drawing errors in the map alerts [DON-381]', () => {
  it('shows a Map Tools drawing error even with nothing else to warn about, and only while it stands', () => {
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()
      act(() => useDrawingStore.setState({ error: 'Search areas require at least three points.' }))
      const error = host.querySelector('[data-testid="drawing-error"]')
      expect(error?.getAttribute('role')).toBe('alert')
      expect(error?.textContent).toBe('Map Tools error: Search areas require at least three points.')
      act(() => useDrawingStore.setState({ error: null }))
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      useDrawingStore.setState({ error: null })
    }
  })
})

describe('saved drawings that did not load [DON-493]', () => {
  it('says so beside any tool error, offers Retry, and holds Retry while it is loading', async () => {
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    // The real runtime rejects when a Retry fails again; the alert already shows why, so the click must not leak it.
    // A plain function: vi.fn handles the promises it returns, which would hide the leak.
    let retries = 0
    const retryLoad = (): Promise<void> => {
      retries += 1
      return Promise.reject(new Error('still failing'))
    }
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      act(() => useDrawingStore.setState({ loadError: 'disk read failed', controller: { retryLoad } as never }))
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      const note = () => host.querySelector('[data-testid="drawing-load-error"]')
      expect(note()?.getAttribute('role')).toBe('alert')
      expect(note()?.textContent).toContain('Saved drawings did not load')
      expect(note()?.textContent).toContain('disk read failed')
      // The note itself can scroll away under a later failure; the pinned line says so whatever is scrolled.
      // Its place on screen is measured in tests/e2e/devices-workspace.spec.ts.
      const pinned = () => [...host.querySelectorAll('.sticky')].map((element) => element.textContent)
      expect(pinned()).toEqual(['Saved drawings missing. '])
      act(() => useDrawingStore.setState({ error: 'Search areas require at least three points.' }))
      expect(host.querySelector('[data-testid="drawing-error"]')).not.toBeNull()
      expect(pinned()).toEqual(['Saved drawings missing. Map Tools error: Search areas require at least three points.'])
      act(() => useDrawingStore.setState({ error: null }))
      expect(note()).not.toBeNull()
      expect(pinned()).toEqual(['Saved drawings missing. '])
      const retry = () => host.querySelector<HTMLButtonElement>('[data-testid="drawing-load-retry"]')!
      act(() => retry().click())
      expect(retries).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
      act(() => useDrawingStore.setState({ loading: true }))
      expect(retry().disabled).toBe(true)
      act(() => useDrawingStore.setState({ loading: false, loadError: null }))
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()
    } finally {
      process.off('unhandledRejection', unhandled)
      act(() => root.unmount())
      host.remove()
      useDrawingStore.setState(useDrawingStore.getInitialState())
    }
  })
})

describe('drawing changes that could not be saved show in the map alerts [DON-406 r11]', () => {
  it('shows one note per failed drawing change with nothing else to warn about, names another mission, and Dismiss removes just that one', () => {
    // Codex review of the DON-381 merge: these notes sat inside Map Tools,
    // whose container clips, so a refused label move could go unseen.
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    try {
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()
      act(() => {
        reportDrawingFailure({ key: 'move:label-1', missionId: 'mission-1', missionName: 'Glen Search', message: 'The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.' })
        reportDrawingFailure({ key: 'new:9', missionId: 'mission-0', missionName: 'Yesterday', message: 'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed.' })
      })
      const notes = () => [...host.querySelectorAll('[data-testid="map-tools-drawing-failure"]')]
      expect(notes().map((note) => note.getAttribute('role'))).toEqual(['alert', 'alert'])
      expect(notes().map((note) => note.querySelector('p')?.textContent)).toEqual([
        'The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.',
        'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed. It was for mission "Yesterday", which is no longer open.',
      ])
      // Nothing new is pinned [DON-406]: one line counting them, with Dismiss all, then each note,
      // lead the scrolling list above the other warnings; only the Map Tools error is ever sticky.
      const summary = () => host.querySelector('[data-testid="map-tools-drawing-failures-summary"]')
      expect(host.querySelector('.sticky')).toBeNull()
      expect(summary()?.querySelector('p')?.textContent).toBe('2 drawing changes were not saved.')
      expect(summary()?.querySelector('[data-testid="map-tools-drawing-failures-dismiss-all"]')).not.toBeNull()
      const list = host.querySelector('[data-testid="map-degraded-alert"]')!
      expect([...list.children].slice(0, 3).map((child) => child.getAttribute('data-testid'))).toEqual([
        'map-tools-drawing-failures-summary', 'map-tools-drawing-failure', 'map-tools-drawing-failure',
      ])
      act(() => notes()[0].querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failure-dismiss"]')!.click())
      expect(notes().map((note) => note.querySelector('p')?.textContent)).toEqual([
        'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed. It was for mission "Yesterday", which is no longer open.',
      ])
      // One left: the line says one change was not saved.
      expect(summary()?.querySelector('p')?.textContent).toBe('A drawing change was not saved.')
      act(() => notes()[0].querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failure-dismiss"]')!.click())
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()

      // Dismiss all clears every note at once.
      act(() => {
        reportDrawingFailure({ key: 'move:a', missionId: 'mission-1', missionName: 'Glen Search', message: 'A could not be moved.' })
        reportDrawingFailure({ key: 'move:b', missionId: 'mission-1', missionName: 'Glen Search', message: 'B could not be moved.' })
      })
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failures-dismiss-all"]')!.click())
      expect(host.querySelector('[data-testid="map-degraded-alert"]')).toBeNull()
    } finally {
      act(() => root.unmount())
      host.remove()
      useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
      useMissionStore.setState(useMissionStore.getInitialState())
    }
  })
})

describe('a new drawing-change failure is announced, without taking focus [DON-406 r15]', () => {
  it('says the new failure in an assertive live region that is there before it arrives, and leaves focus where it was', () => {
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    const elsewhere = document.createElement('button')
    document.body.append(host, elsewhere)
    const root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    try {
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      const announcer = () => host.querySelector('[data-testid="map-drawing-failure-announcer"]')
      // Mounted with nothing to say, so a screen reader is listening when a failure arrives.
      expect(announcer()?.getAttribute('aria-live')).toBe('assertive')
      expect(announcer()?.textContent).toBe('')
      elsewhere.focus()

      act(() => reportDrawingFailure({ key: 'move:label-1', missionId: 'mission-1', missionName: 'Glen Search', message: 'The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.' }))
      expect(announcer()?.textContent).toBe('The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.')
      expect(document.activeElement).toBe(elsewhere)

      // Something else changing does not announce the failure again.
      act(() => useDrawingStore.setState({ error: 'Search areas require at least three points.' }))
      expect(announcer()?.textContent).toBe('The text label "Command Post" could not be moved (disk unavailable). It is still where it was saved.')
      expect(document.activeElement).toBe(elsewhere)
    } finally {
      act(() => root.unmount())
      host.remove()
      elsewhere.remove()
      useDrawingStore.setState({ error: null })
      useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
      useMissionStore.setState(useMissionStore.getInitialState())
    }
  })
})

describe('every new drawing-change failure is announced, even with the same words [DON-406 r16]', () => {
  it('announces an identical retry as a new announcement, and goes quiet when the last note is dismissed', () => {
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    const failure = { key: 'move:label-1', missionId: 'mission-1', missionName: 'Glen Search', headline: 'Not moved', subject: 'Command Post', detail: 'The text label could not be moved (disk unavailable). It is still where it was saved.', message: 'Not moved: "Command Post". The text label could not be moved (disk unavailable). It is still where it was saved.' }
    try {
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      const announcer = () => host.querySelector('[data-testid="map-drawing-failure-announcer"]')!
      act(() => reportDrawingFailure({ ...failure }))
      const first = announcer().firstElementChild
      expect(announcer().textContent).toBe(failure.message)
      // The same move refused again: same words, but a new announcement (a fresh node in the live region).
      act(() => reportDrawingFailure({ ...failure }))
      expect(announcer().textContent).toBe(failure.message)
      expect(announcer().firstElementChild).not.toBe(first)
      // The last note dismissed: the live region is cleared.
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failure-dismiss"]')!.click())
      expect(announcer().textContent).toBe('')
    } finally {
      act(() => root.unmount())
      host.remove()
      useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
      useMissionStore.setState(useMissionStore.getInitialState())
    }
  })

  it('opens each note with what failed, then the drawing named on one line, then the reason', () => {
    const ready = { status: 'ready', message: 'OpenTopoMap basemap ready', overlayWarnings: [] } as unknown as MapHealth
    const offline = { tone: 'success', label: 'Offline map ready' } as OfflineMapReadiness
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
    try {
      act(() => root.render(<MapDegradedAlert mapHealth={ready} offlineReadiness={offline} />))
      act(() => reportDrawingFailure({ key: 'retire:d1', missionId: 'mission-0', missionName: 'Yesterday', headline: 'Not retired', subject: 'Sector A', detail: 'It could not be retired (disk unavailable). Nothing was changed.', message: 'Not retired: "Sector A". It could not be retired (disk unavailable). Nothing was changed.' }))
      const headline = host.querySelector('[data-testid="map-tools-drawing-failure-headline"]')!
      expect(headline.textContent).toBe('Not retired: Sector A')
      expect(headline.querySelector('[data-testid="map-tools-drawing-failure-subject"]')?.className).toContain('truncate')
      expect(host.querySelector('[data-testid="map-tools-drawing-failure-detail"]')?.textContent)
        .toBe('It could not be retired (disk unavailable). Nothing was changed. It was for mission "Yesterday", which is no longer open.')
    } finally {
      act(() => root.unmount())
      host.remove()
      useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
      useMissionStore.setState(useMissionStore.getInitialState())
    }
  })
})

it('counts failed helicopter changes apart from drawings only when they are all of one kind [DON-466]', () => {
  const failure = (key: string, kind?: 'helicopter') => ({ key, missionId: 'm', missionName: null, message: key, ...(kind ? { kind } : {}) })
  expect(describeFailureCount([failure('a')])).toBe('A drawing change was not saved.')
  expect(describeFailureCount([failure('a', 'helicopter')])).toBe('A helicopter change may not have been saved.')
  expect(describeFailureCount([failure('a', 'helicopter'), failure('b', 'helicopter')])).toBe('2 helicopter changes may not have been saved.')
  expect(describeFailureCount([failure('a'), failure('b', 'helicopter')])).toBe('2 changes may not have been saved.')
})
