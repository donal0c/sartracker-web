// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import { SimplifiedWorkspace } from '../../src/components/workspace/simplified-workspace'
import { beginGpxAction, recordGpxActionResult, useGpxStore } from '../../src/features/gpx/gpx-store'

vi.mock('../../src/components/mission-control-panel', () => ({ MissionControlPanel: () => null }))

afterEach(() => { useGpxStore.setState({ actionResults: [] }); document.body.replaceChildren() })

it('draws a late GPX warning over the map, so no panel or button moves under the pointer [DON-528]', () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(createElement(SimplifiedWorkspace, {
    arrangement: 'right', decisionOpen: false, actionError: null, onActionErrorChange: () => undefined,
    onDecisionOpenChange: () => undefined, map: null, safetyBanner: null, weather: null,
  })))
  act(() => recordGpxActionResult(beginGpxAction('mission-a', 'First Mission'), { tone: 'problem', message: 'Disk full.' }))

  const warning = host.querySelector('[data-testid="gpx-problem-indicator"]')
  expect(warning).not.toBeNull()
  // Inside the map area but outside the alarm slot, whose height moves the map's own buttons.
  expect(warning!.closest('.ws-map-area')).not.toBeNull()
  expect(warning!.closest('.ws-alarm-slot')).toBeNull()
  expect(warning!.classList).toContain('ws-gpx-problem')
  expect(readFileSync('src/index.css', 'utf8')).toMatch(/\.ws-gpx-problem \{ position: absolute;/u)
  act(() => root.unmount())
})
