import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DevicesWorkspace } from '../../src/components/devices-workspace'
import { TrackingStatusPanel } from '../../src/components/tracking-status-panel'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useDeviceWorkspaceStore } from '../../src/features/tracking/device-workspace-store'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import { useTrackingMapUpdateStore } from '../../src/features/tracking/tracking-map-update-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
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
