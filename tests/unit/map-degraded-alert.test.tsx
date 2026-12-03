import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { MapDegradedAlert } from '../../src/components/map-degraded-alert'
import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import { reportDrawingFailure, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { createMapOverlaySyncWarning, type MapHealth } from '../../src/lib/map-health'
import type { OfflineMapReadiness } from '../../src/features/map/offline-map-readiness'

describe('map overlay warning alert', () => {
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
      expect(host.innerHTML).toBe('')
      act(() => useDrawingStore.setState({ error: 'Search areas require at least three points.' }))
      const error = host.querySelector('[data-testid="drawing-error"]')
      expect(error?.getAttribute('role')).toBe('alert')
      expect(error?.textContent).toBe('Map Tools error: Search areas require at least three points.')
      act(() => useDrawingStore.setState({ error: null }))
      expect(host.innerHTML).toBe('')
    } finally {
      act(() => root.unmount())
      host.remove()
      useDrawingStore.setState({ error: null })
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
      expect(host.innerHTML).toBe('')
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
      // The pinned part holds one fixed line counting them, with Dismiss all, never a note's own text;
      // each note scrolls with the other warnings, so a long note cannot outgrow the pane [DON-406].
      const pinned = () => host.querySelector('[data-testid="map-tools-alerts"]')
      expect(pinned()?.className).toContain('sticky')
      expect(pinned()?.querySelector('[data-testid="map-tools-drawing-failures-summary"] p')?.textContent).toBe('2 drawing changes were not saved. Scroll down for details.')
      expect(pinned()?.querySelector('[data-testid="map-tools-drawing-failures-dismiss-all"]')).not.toBeNull()
      expect(notes().some((note) => pinned()?.contains(note))).toBe(false)
      act(() => notes()[0].querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failure-dismiss"]')!.click())
      expect(notes().map((note) => note.querySelector('p')?.textContent)).toEqual([
        'The new drawing "Late line" could not be saved (not the mission that is running). Nothing was changed. It was for mission "Yesterday", which is no longer open.',
      ])
      // One left: still not pinned; the pinned line says one change was not saved.
      expect(pinned()?.contains(notes()[0])).toBe(false)
      expect(pinned()?.querySelector('[data-testid="map-tools-drawing-failures-summary"] p')?.textContent).toBe('A drawing change was not saved. Scroll down for details.')
      act(() => notes()[0].querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failure-dismiss"]')!.click())
      expect(host.innerHTML).toBe('')

      // Dismiss all clears every note at once.
      act(() => {
        reportDrawingFailure({ key: 'move:a', missionId: 'mission-1', missionName: 'Glen Search', message: 'A could not be moved.' })
        reportDrawingFailure({ key: 'move:b', missionId: 'mission-1', missionName: 'Glen Search', message: 'B could not be moved.' })
      })
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="map-tools-drawing-failures-dismiss-all"]')!.click())
      expect(host.innerHTML).toBe('')
    } finally {
      act(() => root.unmount())
      host.remove()
      useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
      useMissionStore.setState(useMissionStore.getInitialState())
    }
  })
})
