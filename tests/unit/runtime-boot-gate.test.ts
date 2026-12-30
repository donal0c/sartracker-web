import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const exportSupportBundleMock = vi.hoisted(() => vi.fn())

vi.mock('../../src/infrastructure/support-report/tauri-support-report-store', () => ({
  exportSupportBundle: exportSupportBundleMock,
}))

import { RuntimeBootGate, RuntimeSafetyBanner } from '../../src/App'
import { useAutosaveStatusStore } from '../../src/features/persistence/autosave-status-store'
import { useUnusedMissionRootsStore } from '../../src/features/settings/unused-mission-roots-store'
import { runtimeFaultReloadTarget } from '../../src/features/runtime/runtime-fault-reload'

describe('RuntimeBootGate', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    exportSupportBundleMock.mockReset()
    useAutosaveStatusStore.getState().reset()
    useUnusedMissionRootsStore.getState().setNotice(null)
  })

  it('surfaces an autosave warning in the safety banner when backup sync is failing [DON-353]', () => {
    useAutosaveStatusStore.getState().markSyncFailed({
      reason: 'mission-finish',
      message: 'disk full',
      now: new Date('2026-05-16T09:00:00.000Z'),
    })

    // The command mast is gone; the safety banner always carries the warning.
    render(React.createElement(RuntimeSafetyBanner, { browserTestingMode: false }))

    const warning = document.querySelector('[data-testid="focus-autosave-warning"]')
    expect(warning).not.toBeNull()
    expect(warning?.textContent).toMatch(/autosave/i)
    expect(warning?.getAttribute('role')).toBe('status')
  })

  it('labels hosted browser mode as session-only testing, never live incidents [DON-353]', () => {
    render(React.createElement(RuntimeSafetyBanner, { browserTestingMode: true }))

    const banner = document.querySelector('[data-testid="hosted-browser-testing-banner"]')
    expect(banner?.textContent).toContain('mission data is stored in this browser session')
    expect(banner?.textContent).toContain('not live incidents')
  })

  it('surfaces lifecycle backup failures as a persistent alert outside the mast', () => {
    useAutosaveStatusStore.getState().markSyncFailed({
      reason: 'mission-finish',
      message: 'backup volume unavailable',
      now: new Date('2026-05-16T09:00:00.000Z'),
    })

    render(
      React.createElement(RuntimeSafetyBanner, {
        browserTestingMode: false,
      }),
    )

    const alert = document.querySelector('[data-testid="lifecycle-backup-failure-banner"]')
    expect(alert).not.toBeNull()
    expect(alert?.getAttribute('role')).toBe('alert')
    expect(alert?.textContent).toContain('Lifecycle backup failed')
    expect(alert?.textContent).toContain('mission finish')
    expect(alert?.textContent).toContain('backup volume unavailable')
    expect(alert?.querySelector('button')).toBeNull()
  })

  it('warns on the main screen about a saved mission folder that never had any effect [audit B10]', () => {
    render(React.createElement(RuntimeSafetyBanner, { browserTestingMode: false }))
    const alert = () => document.querySelector('[data-testid="unused-mission-roots-banner"]')
    expect(alert()).toBeNull()

    act(() => useUnusedMissionRootsStore.getState().setNotice('Backup mission root: /synthetic/usb.'))
    expect(alert()?.textContent).toBe('Backup mission root: /synthetic/usb.')
    expect(alert()?.getAttribute('role')).toBe('alert')

    act(() => useUnusedMissionRootsStore.getState().setNotice(null))
    expect(alert()).toBeNull()
  })

  it('shows a calm preparing state during runtime startup', () => {
    render(
      React.createElement(RuntimeBootGate, {
        phase: 'booting',
        error: null,
        onReload: vi.fn(),
      }),
    )

    expect(document.querySelector('[data-testid="runtime-booting-shell"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Preparing operational runtime')
    expect(document.body.textContent).toContain('Loading mission, tracking, and map services...')
  })

  it('shows the startup fault and reload action when boot fails', () => {
    const onReload = vi.fn()

    render(
      React.createElement(RuntimeBootGate, {
        phase: 'failed',
        error: 'SQLite mission store unavailable.',
        onReload,
      }),
    )

    const button = document.querySelector('button')
    expect(document.querySelector('[data-testid="runtime-failed-shell"]')).not.toBeNull()
    expect(document.body.textContent).toContain('Runtime startup failed')
    expect(document.body.textContent).toContain('SQLite mission store unavailable.')
    expect(document.body.textContent).toContain('copy or screenshot this fault message')
    expect(button?.textContent).toContain('Reload clean runtime')
    expect(document.activeElement).toBe(button)
    expect(document.querySelector('[aria-live="assertive"]')).not.toBeNull()
    button?.click()
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('exports a startup-fault support bundle before the normal diagnostics workspace is available', async () => {
    exportSupportBundleMock.mockResolvedValue('/tmp/browser-harness/diagnostics/startup-fault-support-bundle.txt')

    render(
      React.createElement(RuntimeBootGate, {
        phase: 'failed',
        error: 'SQLite mission store unavailable.',
        onReload: vi.fn(),
      }),
    )

    const exportButton = document.querySelector('[data-testid="runtime-fault-export-support-bundle"]')
    expect(exportButton).not.toBeNull()

    await act(async () => {
      exportButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(exportSupportBundleMock).toHaveBeenCalledTimes(1)
    const [fileName, contents] = exportSupportBundleMock.mock.calls[0]!
    expect(fileName).toMatch(/^startup-fault-support-bundle-.+\.txt$/)
    expect(contents).toContain('Startup Fault Support Bundle')
    expect(contents).toContain('fault message:')
    expect(contents).toContain('SQLite mission store unavailable.')
    expect(document.querySelector('[data-testid="runtime-fault-export-path"]')?.textContent).toContain(
      '/tmp/browser-harness/diagnostics/startup-fault-support-bundle.txt',
    )
  })

  it('builds a clean fault reload URL without browser harness flags', () => {
    expect(
      runtimeFaultReloadTarget(
        'https://sartracker.example/app/?missionHarness=1&liveTracking=1#fault',
      ),
    ).toBe('https://sartracker.example/app/')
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
