// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

vi.mock('../../src/features/diagnostics/diagnostic-event-log', () => ({
  recordDiagnosticEvent: vi.fn(async () => undefined),
}))
// As from a damaged or half-replaced install: the panel's code cannot be read.
vi.mock('../../src/components/breadcrumb-removal-panel', () => ({
  get BreadcrumbRemovalPanel(): never { throw new Error('panel code is missing') },
}))

import { LiveBreadcrumbRemovals } from '../../src/components/live-breadcrumb-removals'
import { useBreadcrumbRemovalStore } from '../../src/features/breadcrumb-removals/breadcrumb-removal-runtime'
import { useMissionStore } from '../../src/features/mission/mission-store'

it('says so when breadcrumb removal cannot load, and keeps the rest of Tracking up', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  useMissionStore.setState({ currentMission: { id: 'mission-1' } as never })
  useBreadcrumbRemovalStore.setState({ missionId: 'mission-1', controller: {} as never })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(React.createElement('div', null,
    React.createElement('p', { 'data-testid': 'rest-of-tracking' }),
    React.createElement(LiveBreadcrumbRemovals),
  )))
  await vi.waitFor(async () => {
    await act(async () => undefined)
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Breadcrumb removal could not be loaded/)
  })
  expect(host.querySelector('[data-testid="rest-of-tracking"]')).not.toBeNull()
  act(() => root.unmount())
  vi.restoreAllMocks()
})
