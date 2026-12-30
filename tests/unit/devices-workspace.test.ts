import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { useMapTargetStore } from '../../src/features/map/map-target-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useDeviceWorkspaceStore } from '../../src/features/tracking/device-workspace-store'
import { useTrackingStyleStore } from '../../src/features/tracking/tracking-style-store'
import { markTrackingStopped, useTrackingStore } from '../../src/features/tracking/tracking-store'
import type {
  TrackingConnectionStatus,
  TrackingSnapshot,
} from '../../src/features/tracking/tracking-types'
import { useStationaryAttentionStore } from '../../src/features/tracking/stationary-attention-store'

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({
  getAppRuntimeController: vi.fn(() => null),
}))

const SNAPSHOT: TrackingSnapshot = {
  devices: [
    {
      device_id: 'alpha',
      name: 'Alpha Team',
      status: 'online',
      last_seen: '2026-04-10T17:00:00.000Z',
      unique_id: null,
      category: null,
    },
    {
      device_id: 'bravo',
      name: 'Bravo Team',
      status: 'offline',
      last_seen: '2026-04-10T16:40:00.000Z',
      unique_id: null,
      category: null,
    },
  ],
  positions: [
    {
      id: 'pos-alpha',
      device_id: 'alpha',
      lat: 51.99917,
      lon: -9.74406,
      altitude: null,
      speed: 3.5,
      battery: 82,
      accuracy: 7.5,
      timestamp: '2026-04-10T17:00:00.000Z',
      source: 'osmand',
      data_origin: 'live',
      cache_age_seconds: null,
      device_cache_stale: false,
    },
    {
      id: 'pos-bravo',
      device_id: 'bravo',
      lat: 52.05944,
      lon: -9.50722,
      altitude: null,
      speed: null,
      battery: null,
      accuracy: null,
      timestamp: '2026-04-10T16:40:00.000Z',
      source: 'osmand',
      data_origin: 'cache',
      cache_age_seconds: 1200,
      device_cache_stale: true,
    },
  ],
  breadcrumbs: [],
}

const STATUS: TrackingConnectionStatus = {
  mode: 'offline',
  consecutiveFailures: 1,
  recovered: false,
  lastSuccessAt: '2026-04-10T17:00:00.000Z',
  warning: 'OFFLINE MODE - showing last known positions.',
}

describe('DevicesWorkspace', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    vi.clearAllMocks()
    useDeviceWorkspaceStore.setState(useDeviceWorkspaceStore.getInitialState())
    useTrackingStore.setState(useTrackingStore.getInitialState())
    window.localStorage.clear()
    useTrackingStyleStore.setState(useTrackingStyleStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
    useLayerVisibilityStore.setState(useLayerVisibilityStore.getInitialState())
    useMapTargetStore.setState(useMapTargetStore.getInitialState())
    useStationaryAttentionStore.setState(useStationaryAttentionStore.getInitialState())
  })

  it('explains why Reconnect cannot work once this window has stopped tracking [audit B1]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useDeviceWorkspaceStore.setState({ open: true })
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    markTrackingStopped()
    render(React.createElement(DevicesWorkspace))
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="devices-refresh-btn"]')?.click()
    })
    expect(document.querySelector('[data-testid="devices-refresh-error"]')?.textContent)
      .toMatch(/cannot reconnect in this window\. Close SAR Tracker, then start it again/u)
  })

  it('does not derive device rows from tracking updates while the workspace is closed [DON-213]', async () => {
    const model = await import('../../src/features/tracking/device-workspace-model')
    const buildRows = vi.spyOn(model, 'buildDeviceWorkspaceRows')
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')

    useDeviceWorkspaceStore.setState({ open: false })
    render(React.createElement(DevicesWorkspace))

    act(() => {
      useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    })

    expect(buildRows).not.toHaveBeenCalled()
  })

  it('only treats missing fixes as a mission warning during a running or paused mission [DON-345]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({
      snapshot: { ...SNAPSHOT, positions: [] },
      status: { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null },
    })
    useDeviceWorkspaceStore.setState({ open: true })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')
    const headline = () => getText('[data-testid="devices-tracking-warning"]')
    for (const phase of ['idle', 'active', 'paused', 'recovery', 'idle'] as const) {
      act(() => useMissionStore.setState({ phase }))
      if (phase === 'active' || phase === 'paused') expect(headline()).toContain('Awaiting positions')
      else expect(headline()).not.toContain('Awaiting positions')
    }
  })

  it('selects a device when non-control status, time, or source cells are clicked', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')
    expect(getText('[data-testid="devices-inspector-title"]')).toContain('Alpha Team')
    expect(getElement('[data-testid="device-row-alpha"]').className).toContain('sar-selected-row')

    click('[data-testid="device-status-bravo"]')
    click('[data-testid="device-last-seen-bravo"]')
    click('[data-testid="device-source-bravo"]')

    expect(useDeviceWorkspaceStore.getState().selectedDeviceId).toBe('bravo')
    expect(getText('[data-testid="devices-inspector-title"]')).toContain('Bravo Team')
  })

  it('marks a stale row with an unverified fix time in the stale colour, and does not show its status in green [M-21]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({
      snapshot: { ...SNAPSHOT, positions: SNAPSHOT.positions.map((position) => position.device_id === 'alpha'
        ? { ...position, fix_time_unverified: true, device_cache_stale: true }
        : position) },
      status: { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null },
    })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')
    expect(getText('[data-testid="device-source-alpha"]')).toContain('Stale')
    expect(getElement('[data-testid="device-source-alpha"]').className).toContain('text-rose-300')
    expect(getElement('[data-testid="device-status-alpha"]').className).not.toContain('text-emerald-300')
    // The header no longer calls the feed healthy in green [M-20].
    expect(getText('[data-testid="devices-tracking-warning"]')).not.toContain('Tracking feed healthy')
    expect(getElement('[data-testid="devices-tracking-mode"]').className).not.toContain('text-emerald-300')
  })

  it('shows the authoritative fix time and supplied GPS accuracy in the inspector [DON-260]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    const inspectorText = getText('[data-testid="devices-inspector"]')
    expect(inspectorText).toContain('Position Time')
    expect(inspectorText).not.toContain('Fix Time')
    expect(inspectorText).toContain('GPS Accuracy')
    expect(inspectorText).toContain('7.5 m')
  })

  it('shows and acknowledges stationary attention without erasing it [DON-269]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useStationaryAttentionStore.setState({ byDevice: {
      alpha: { state: 'attention', acknowledged: false, elapsedMs: 1_200_000, sinceTimestamp: '2026-04-10T16:40:00.000Z', movementThresholdM: 15 },
    } })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    expect(getText('[data-testid="device-attention-alpha"]')).toContain('Attention')
    click('[data-testid="acknowledge-stationary-attention"]')
    expect(useStationaryAttentionStore.getState().byDevice.alpha).toMatchObject({ state: 'attention', acknowledged: true })
    expect(getText('[data-testid="device-attention-alpha"]')).toContain('Acknowledged')
  })

  it('surfaces an uncorroborated latest fix without clearing stationary attention', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useStationaryAttentionStore.setState({ byDevice: {
      alpha: {
        state: 'attention',
        acknowledged: false,
        elapsedMs: 1_200_000,
        sinceTimestamp: '2026-04-10T16:40:00.000Z',
        movementThresholdM: 15,
        latestFixUnreliable: true,
      },
    } })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    expect(getText('[data-testid="device-attention-alpha"]')).toContain('latest fix uncorroborated')
  })

  it('offers no control that narrows the mission participants [DON-295]', async () => {
    // A 13.4 install may hold the retired Devices "Add" list; it must not narrow the roster.
    window.localStorage.setItem('sartracker:active-mission-devices', JSON.stringify({
      state: { activeDeviceIdsByMission: { 'mission-1': ['bravo'] } },
      version: 0,
    }))
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useMissionStore.setState({
      currentMission: {
        id: 'mission-1',
        name: 'Devices Mission',
        status: 'active',
        start_time: '2026-04-10T17:00:00.000Z',
        pause_time: null,
        finish_time: null,
        paused_seconds: 0,
        notes: null,
        schema_version: 1,
      },
      phase: 'active',
    })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    expect(document.querySelector('[data-testid="device-row-alpha"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="device-row-bravo"]')).not.toBeNull()
    expect(document.querySelector('[data-testid^="device-active-toggle-"]')).toBeNull()
    expect(document.querySelector('[data-testid="device-filter-active"]')).toBeNull()
  })

  it('names the search scope without repeating "devices" [DON-300]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: { ...STATUS, mode: 'online' } })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: null })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    const search = () => document.querySelector<HTMLInputElement>('[data-testid="device-list-search"]')?.placeholder
    expect(search()).toBe('Search all devices')
    click('[data-testid="device-filter-online"]')
    expect(search()).toBe('Search online devices')
  })

  it('keeps selected device and search scoped to the current filter list [DON-190]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: { ...STATUS, mode: 'online' } })
    useMissionStore.setState({
      currentMission: {
        id: 'mission-1',
        name: 'Devices Mission',
        status: 'active',
        start_time: '2026-04-10T17:00:00.000Z',
        pause_time: null,
        finish_time: null,
        paused_seconds: 0,
        notes: null,
        schema_version: 1,
      },
      phase: 'active',
    })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'bravo' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    click('[data-testid="device-filter-online"]')

    expect(useDeviceWorkspaceStore.getState().selectedDeviceId).toBe('alpha')
    expect(getText('[data-testid="devices-inspector-title"]')).toContain('Alpha Team')
    expect(document.querySelector('[data-testid="device-row-bravo"]')).toBeNull()

    changeInput('[data-testid="device-list-search"]', 'Bravo')

    expect(document.querySelector('[data-testid="device-row-alpha"]')).toBeNull()
    expect(document.querySelector('[data-testid="device-row-bravo"]')).toBeNull()
    expect(getText('[data-testid="device-filter-empty-state"]')).toContain(
      'No devices match Bravo in Online',
    )
    expect(useDeviceWorkspaceStore.getState().selectedDeviceId).toBeNull()
  })

  it('updates per-device breadcrumb colour via palette swatch and global breadcrumb size', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    click('[data-testid="device-breadcrumb-color-alpha"]')
    await waitForElement('[data-testid="device-color-popover-alpha"]')
    click('[data-testid="device-color-option-FF7A00"]')

    changeInput('[data-testid="breadcrumb-size-control"]', '7')

    expect(useTrackingStyleStore.getState().deviceColors.alpha).toBe('#FF7A00')
    expect(useTrackingStyleStore.getState().breadcrumbSize).toBe(7)
  })

  it('sets the global trail mode and makes the size control label match that mode', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    expect(getText('[data-testid="breadcrumb-size-label"]')).toContain('trail width')

    click('[data-testid="breadcrumb-mode-dots"]')

    expect(useTrackingStyleStore.getState().breadcrumbTrailMode).toBe('dots')
    expect(getText('[data-testid="breadcrumb-size-label"]')).toContain('dot diameter')
    expect(getText('[data-testid="breadcrumb-mode-description"]')).toBe(
      'Dots hide the live and history lines. Dots mark exact recorded fixes across the mission. Earlier and Later in Tracking change the inspection range only.',
    )

    click('[data-testid="breadcrumb-mode-line"]')

    expect(useTrackingStyleStore.getState().breadcrumbTrailMode).toBe('line')
    expect(getText('[data-testid="breadcrumb-size-label"]')).toContain('trail width')
    expect(getText('[data-testid="breadcrumb-mode-description"]')).toBe(
      'Solid line hides breadcrumb dots. Isolated fixes appear as small circles. Dashes mark an unknown route. Do not count it as searched ground.',
    )
  })

  it('docks narrow on Zoom so the device is not centred under the window, and goes back to full width on request [DON-368]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')
    const dialog = () => getElement('[role="dialog"][aria-labelledby="devices-workspace-title"]')
    expect(dialog().getAttribute('aria-modal')).toBe('true')

    click('[data-testid="device-zoom-alpha"]')

    expect(useMapTargetStore.getState().activeTarget).not.toBeNull()
    expect(useDeviceWorkspaceStore.getState().docked).toBe(true)
    // Docked, as Review does: no modal backdrop over the map, and narrow.
    expect(dialog().getAttribute('aria-modal')).toBeNull()
    expect(dialog().className).toContain('max-w-md')
    expect(document.querySelector('[aria-label="Close workspace"]')).toBeNull()

    click('[data-testid="devices-full-width"]')
    expect(useDeviceWorkspaceStore.getState().docked).toBe(false)
    expect(dialog().getAttribute('aria-modal')).toBe('true')
  })

  it('opens full width again after a docked window is closed [DON-368]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    click('[data-testid="devices-inspector-zoom"]')
    expect(useDeviceWorkspaceStore.getState().docked).toBe(true)
    act(() => useDeviceWorkspaceStore.getState().closeWorkspace())
    act(() => useDeviceWorkspaceStore.getState().openWorkspace())
    expect(useDeviceWorkspaceStore.getState().docked).toBe(false)
  })

  it('uses plain words: no NoFix, Fix time or Workspace on screen [DON-368]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })
    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="devices-workspace"]')

    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/NoFix|Fix time|Fix Time|Workspace/)
    expect(getText('[data-testid="device-filter-nofix"]')).toContain('No position')
  })

  it('writes the selected device position as Irish Grid first with lat/lon beneath [DON-377]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    useTrackingStore.setState({ snapshot: SNAPSHOT, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="device-inspector-position-alpha"]')

    expect(getText('[data-testid="device-inspector-grid-alpha"]')).toBe('V 80269 84392')
    expect(getText('[data-testid="device-inspector-latlon-alpha"]')).toBe('51.99917, -9.74406')
    const position = getText('[data-testid="device-inspector-position-alpha"]')
    expect(position.indexOf('V 80269 84392')).toBeLessThan(position.indexOf('51.99917'))
    // A screen reader hears which value is which, not two bare numbers.
    expect(position).toContain('Irish Grid V 80269 84392')
    expect(position).toContain('Latitude, longitude 51.99917, -9.74406')
  })

  it('says Outside Ireland, not a grid reference, for a selected device off Ireland [DON-377]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    const abroad: TrackingSnapshot = {
      ...SNAPSHOT,
      positions: SNAPSHOT.positions.map((position) =>
        position.device_id === 'alpha' ? { ...position, lat: 48.8566, lon: 2.3522 } : position,
      ),
    }
    useTrackingStore.setState({ snapshot: abroad, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="device-inspector-position-alpha"]')

    expect(getText('[data-testid="device-inspector-grid-alpha"]')).toBe('Outside Ireland')
    expect(getText('[data-testid="device-inspector-latlon-alpha"]')).toBe('48.85660, 2.35220')
  })

  it('says No position and shows no lat/lon for a selected device without a position [DON-377]', async () => {
    const { DevicesWorkspace } = await import('../../src/components/devices-workspace')
    const noFix: TrackingSnapshot = {
      ...SNAPSHOT,
      positions: SNAPSHOT.positions.filter((position) => position.device_id !== 'alpha'),
    }
    useTrackingStore.setState({ snapshot: noFix, status: STATUS })
    useDeviceWorkspaceStore.setState({ open: true, selectedDeviceId: 'alpha' })

    render(React.createElement(DevicesWorkspace))
    await waitForElement('[data-testid="device-inspector-position-alpha"]')

    expect(getText('[data-testid="device-inspector-grid-alpha"]')).toBe('No position')
    expect(document.querySelector('[data-testid="device-inspector-latlon-alpha"]')).toBeNull()
  })

  function render(element: React.ReactElement): void {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(element)
    })
  }
})

async function waitForElement(selector: string): Promise<Element> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const element = document.querySelector(selector)
    if (element !== null) {
      return element
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  throw new Error(`Timed out waiting for ${selector}.`)
}

function click(selector: string): void {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Expected ${selector} to be an HTML element.`)
  }
  act(() => element.click())
}

function changeInput(selector: string, value: string): void {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLInputElement)) {
    throw new Error(`Expected ${selector} to be an input element.`)
  }

  act(() => {
    element.value = value
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function getText(selector: string): string {
  return getElement(selector).textContent ?? ''
}

function getElement(selector: string): Element {
  const element = document.querySelector(selector)
  if (element === null) {
    throw new Error(`Expected ${selector} to exist.`)
  }
  return element
}
