import { readFileSync } from 'node:fs'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DevicesWorkspace } from '../../src/components/devices-workspace'
import { TrackingStatusPanel } from '../../src/components/tracking-status-panel'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useDeviceWorkspaceStore } from '../../src/features/tracking/device-workspace-store'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import { useTrackingMapUpdateStore } from '../../src/features/tracking/tracking-map-update-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { useTrackingHeadline } from '../../src/features/workspace/tracking-headline'
import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'

// DON-471: All devices said "Tracking feed healthy." in green while the top bar
// showed the red clock or recording alarm.

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({ getAppRuntimeController: () => null }))

const NOW = Date.parse('2026-08-20T10:00:00.000Z')
let root: Root
let host: HTMLDivElement

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  useDeviceWorkspaceStore.setState({ open: true })
  useTrackingStore.setState({
    snapshot: { devices: [], positions: [], breadcrumbs: [] },
    status: { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null },
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  for (const store of [useDeviceWorkspaceStore, useIngestHealthStore, useMissionStore, useTrackingMapUpdateStore, useTrackingStore]) {
    store.setState(store.getInitialState() as never)
  }
})

/** Runs a mission whose saved start is this many minutes from the laptop's time. */
function runMission(startOffsetMinutes: number): void {
  useMissionStore.setState({ phase: 'active', currentMission: {
    id: 'mission-1', name: 'Search', status: 'active',
    start_time: new Date(NOW + startOffsetMinutes * 60_000).toISOString(),
    pause_time: null, finish_time: null, paused_seconds: 0, notes: null, schema_version: 10,
  } as Mission })
}

const deviceLine = () => document.querySelector('[data-testid="devices-tracking-warning"]')!
const deviceMode = () => document.querySelector('[data-testid="devices-tracking-mode"]')!

describe('All devices agrees with the top bar [DON-471]', () => {
  it('says healthy in green only when the top bar has nothing to report', () => {
    runMission(-60)
    act(() => root.render(<DevicesWorkspace />))
    expect(deviceLine().textContent).toBe('Tracking feed healthy.')
    expect(deviceMode().className).toContain('text-emerald-300')
  })

  it('shows the clock alarm in red', () => {
    runMission(60)
    act(() => root.render(<DevicesWorkspace />))
    expect(deviceLine().textContent).toContain('LAPTOP CLOCK IS BEHIND THE MISSION START')
    expect(deviceLine().textContent).not.toContain('healthy')
    expect(deviceMode().className).toContain('text-rose-300')
  })

  it('shows the recording alarm, and goes back to healthy when it clears', () => {
    runMission(-60)
    const { evidenceHealth } = useIngestHealthStore.getState()
    useIngestHealthStore.setState({ evidenceHealth: { ...evidenceHealth, state: 'critical' } })
    act(() => root.render(<DevicesWorkspace />))
    expect(deviceLine().textContent).toContain('MISSION RECORD NOT FULLY SAVED')
    expect(deviceMode().className).toContain('text-rose-300')
    act(() => useIngestHealthStore.setState({ evidenceHealth }))
    expect(deviceLine().textContent).toBe('Tracking feed healthy.')
  })

  it('keeps the feed problem beside an alarm it does not mention', () => {
    runMission(60)
    useTrackingStore.setState({ status: {
      mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null,
      warning: 'Breadcrumb history incomplete for Alpha.', warningCodes: ['history_incomplete'],
    } })
    act(() => root.render(<DevicesWorkspace />))
    expect(deviceLine().textContent).toContain('LAPTOP CLOCK IS BEHIND')
    expect(deviceLine().textContent).toContain('Breadcrumb history incomplete for Alpha.')
  })

  it('does not call the telemetry stream healthy in the full Tracking panel during the clock alarm', () => {
    runMission(60)
    act(() => root.render(<TrackingStatusPanel />))
    expect(host.textContent).not.toContain('Telemetry stream healthy')
    expect(host.textContent).toContain('LAPTOP CLOCK IS BEHIND THE MISSION START')
    expect(document.querySelector('[data-testid="tracking-mode-chip"]')!.className).toContain('sar-status-chip-alert')
  })
})

describe('All devices and the top bar on screen together [DON-471]', () => {
  /** Stands in for the top bar: the same hook, drawn by its own component. A click redraws only it. */
  function TopBar() {
    const [, setDraws] = useState(0)
    return <p data-testid="top-bar" onClick={() => setDraws((draws) => draws + 1)}>{useTrackingHeadline().condition}</p>
  }
  /** What each shows: whether it has the clock alarm. */
  const alarms = () => [
    document.querySelector('[data-testid="top-bar"]')!.textContent === 'clock',
    deviceLine().textContent!.includes('LAPTOP CLOCK IS BEHIND'),
  ]
  /** Opens All devices this long after the top bar, with a healthy clock. */
  const openBoth = (apartMs: number) => {
    runMission(-60)
    act(() => root.render(<><TopBar /></>))
    act(() => vi.advanceTimersByTime(apartMs))
    act(() => root.render(<><TopBar /><DevicesWorkspace /></>))
    expect(alarms()).toEqual([false, false])
  }

  it.each([100, 500, 900])('raises and clears the clock alarm on both at once when they opened %i ms apart', (apartMs) => {
    openBoth(apartMs)
    for (const [clock, alarm] of [[NOW - 2 * 3_600_000, true], [NOW, false]] as const) {
      // No tracking update arrives: only the laptop clock changes.
      vi.setSystemTime(clock)
      for (let waited = 0; waited < 1_000; waited += 50) {
        act(() => vi.advanceTimersByTime(50))
        const [topBar, devices] = alarms()
        expect(devices, `${waited + 50} ms after the clock changed`).toBe(topBar)
      }
      expect(alarms()).toEqual([alarm, alarm])
    }
  })

  it('does not let one of them find the alarm early by being redrawn on its own', () => {
    openBoth(500)
    vi.setSystemTime(NOW - 2 * 3_600_000)
    act(() => document.querySelector<HTMLElement>('[data-testid="top-bar"]')!.click())
    const [topBar, devices] = alarms()
    expect(devices).toBe(topBar)
    act(() => vi.advanceTimersByTime(1_000))
    expect(alarms()).toEqual([true, true])
  })

  it('checks the clock afresh when they are opened again', () => {
    openBoth(500)
    act(() => root.render(<></>))
    vi.setSystemTime(NOW - 2 * 3_600_000)
    act(() => root.render(<><TopBar /><DevicesWorkspace /></>))
    expect(alarms()).toEqual([true, true])
  })
})

describe('top bar warning text [DON-471]', () => {
  const css = readFileSync('src/index.css', 'utf8')
  /** One declaration from the rule with exactly this selector. */
  const declared = (selector: string, property: string): string => {
    const rule = css.split('\n').find((line) => line.startsWith(`${selector} {`)) ?? ''
    return new RegExp(`[{;] *${property}: ([^;]+);`, 'u').exec(rule)?.[1] ?? ''
  }

  it('wraps onto a second line without making the bar taller', () => {
    expect(declared('.ws-health-detail', 'white-space')).toBe('normal')
    expect(declared('.ws-health-detail', '-webkit-line-clamp')).toBe('2')
    const px = (selector: string, property: string) => Number.parseFloat(declared(selector, property))
    const time = '.ws-health:has(.ws-health-detail) .ws-health-time'
    const used = px('.ws-health-detail', 'font-size') * px('.ws-health-detail', 'line-height') * 2
      + px('.ws-health-time', 'font-size') * px(time, 'line-height') + 2
    expect(declared('.ws-health:has(.ws-health-detail)', 'padding-block')).toBe('0')
    // The bar's fixed height, less its 0.35rem padding above and below and its 2px edge.
    expect(used).toBeLessThanOrEqual(px('.ws-top-bar', 'min-height') - 2 * 0.35 * 16 - 2)
  })
})
