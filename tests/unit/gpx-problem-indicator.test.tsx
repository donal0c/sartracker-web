// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GpxProblemIndicator } from '../../src/components/gpx-problem-indicator'
import { FIRST_SCAN } from '../../src/features/gpx/start-gpx-runtime'
import { acknowledgeGpxProblem, beginGpxAction, recordGpxActionResult, useGpxStore } from '../../src/features/gpx/gpx-store'

describe('main-screen GPX problem warning [DON-528]', () => {
  let host: HTMLDivElement
  let root: Root
  const openGpx = vi.fn()
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    openGpx.mockReset()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useGpxStore.setState({ activeMissionId: 'mission-b', actionResults: [], areaScanWarning: null, gpxSourceWarning: null })
    act(() => root.render(createElement(GpxProblemIndicator, { onOpenGpx: openGpx })))
  })
  afterEach(() => { act(() => root.unmount()); host.remove() })

  it('distinguishes simultaneous file and area warnings even with another unseen issue', () => {
    act(() => useGpxStore.setState({ gpxSourceWarning: 'Retired file returned', areaScanWarning: 'Scan incomplete' }))
    record('mission-a', 'First Mission', 'problem')
    expect(warning()?.textContent).toContain('GPX files')
    expect(warning()?.textContent).toContain('area scan')
    expect(warning()?.textContent).toContain('Other GPX problems')
    act(() => useGpxStore.setState({ gpxSourceWarning: null, areaScanWarning: null }))
  })

  it('keeps an incomplete area scan visible across unrelated successes [DON-536]', () => {
    act(() => useGpxStore.setState({ areaScanWarning: FIRST_SCAN }))
    expect(warning()?.textContent).toContain('Checking GPX subfolders')
    act(() => useGpxStore.setState({ areaScanWarning: 'Check the drive' }))
    record('mission-b', 'Second Mission', 'done')
    expect(warning()?.textContent).toContain('GPX area scan')
    act(() => useGpxStore.setState({ areaScanWarning: null }))
    expect(warning()).toBeNull()
  })

  it('names the mission of a failed import, opens the GPX panel, and goes once acknowledged', () => {
    record('mission-a', 'First Mission', 'problem')
    expect(warning()?.textContent).toBe('GPX PROBLEM in mission “First Mission”. Open the GPX panel for details.')
    act(() => warning()!.click())
    expect(openGpx).toHaveBeenCalledOnce()
    // Opening the panel elsewhere does not clear it; only its own mission or Dismiss does.
    expect(warning()).not.toBeNull()
    act(() => acknowledgeGpxProblem('mission-a'))
    expect(warning()).toBeNull()
  })

  it('covers the open mission, an unnamed mission and several at once', () => {
    record('mission-b', 'Second Mission', 'problem')
    expect(warning()?.textContent).toContain('GPX PROBLEM in this mission.')
    act(() => acknowledgeGpxProblem('mission-b'))
    record('mission-c', null, 'problem')
    expect(warning()?.textContent).toContain('GPX PROBLEM in another mission.')
    record('mission-a', 'First Mission', 'problem')
    expect(warning()?.textContent).toContain('GPX PROBLEMS in 2 missions.')
  })

  it('says nothing about an import that worked', () => {
    record('mission-a', 'First Mission', 'done')
    expect(warning()).toBeNull()
  })

  /** Ends one action for a mission. */
  function record(missionId: string, missionName: string | null, tone: 'done' | 'problem'): void {
    act(() => recordGpxActionResult(beginGpxAction(missionId, missionName), { tone, message: 'GPX import ended.' }))
  }
  /** Finds the warning on screen. */
  function warning(): HTMLButtonElement | null { return host.querySelector('[data-testid="gpx-problem-indicator"]') }
})
