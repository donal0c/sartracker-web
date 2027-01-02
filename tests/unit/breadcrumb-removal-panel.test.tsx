import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import { BreadcrumbRemovalPanel, type BreadcrumbRemovalPanelProps } from '../../src/components/breadcrumb-removal-panel'
import { EMPTY_BREADCRUMB_REMOVALS, type BreadcrumbRemovalController } from '../../src/features/breadcrumb-removals/breadcrumb-removal-controller'

const roots: Root[] = []
afterEach(() => { act(() => { for (const root of roots.splice(0)) root.unmount() }) })

const EMPTY = { missionId: 'm', revision: 0, removals: [], hiddenCount: 0, unreadableCount: 0, devices: [] }
const PREVIEW = {
  missionId: 'm', token: 't', revision: 0, positionCount: 2, alreadyRemovedCount: 0, searchPassCount: 0,
  from: '2026-12-01T08:00:00.000Z', to: '2026-12-01T08:01:00.000Z', xy: Float64Array.of(-9, 52, -9, 52),
  devices: ['a', 'b'].map(deviceId => ({ deviceId, count: 1, from: null, to: null, includesNewest: false })),
} as unknown as NonNullable<BreadcrumbRemovalPanelProps['state']['preview']>

/** Renders the panel with a spied controller. */
function render(patch: object, props: Partial<BreadcrumbRemovalPanelProps> = {}) {
  const controller = Object.fromEntries(['setMission', 'retry', 'setDraft', 'setPicking', 'addSpot', 'setShowRemoved', 'preview',
    'cancelPreview', 'confirm', 'restore', 'refuse', 'dismissProblem'].map(name => [name, vi.fn()])) as unknown as BreadcrumbRemovalController
  const host = document.createElement('div')
  const root = createRoot(host)
  roots.push(root)
  act(() => root.render(<BreadcrumbRemovalPanel controller={controller} areas={[{ id: 'kept', label: 'Kept area' }]}
    people={[{ id: 'a', label: 'Aoife' }, { id: 'b', label: 'Brian' }]} canPick previewPlace="map" {...props}
    state={{ ...EMPTY_BREADCRUMB_REMOVALS, missionId: 'm', record: EMPTY, picking: true, ...patch }} />))
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!
  return { host, controller, button, unmount: () => act(() => root.unmount()) }
}

const draft = (patch: object) => ({ ...EMPTY_BREADCRUMB_REMOVALS.draft, ...patch })

it('shows a chosen area that has left the map, lets it be unticked, and never sends it', () => {
  const view = render({ draft: draft({ areaIds: ['kept', 'gone'] }) })
  const row = [...view.host.querySelectorAll('label')].find(item => /no longer on the map/u.test(item.textContent ?? ''))!
  act(() => view.button('Preview').click())
  expect(view.controller.preview).not.toHaveBeenCalled()
  expect(view.controller.refuse).toHaveBeenCalledWith(expect.stringMatching(/no longer on the map/u))
  act(() => row.querySelector('input')!.click())
  expect(view.controller.setDraft).toHaveBeenCalledWith({ areaIds: ['kept'] })
})

it('lets the last area be unticked when no areas are left', () => {
  const view = render({ draft: draft({ areaIds: ['gone'] }) }, { areas: [] })
  expect(view.host.textContent).toMatch(/no longer on the map/u)
  expect(view.host.textContent).toMatch(/no search areas on the map/u)
})

it('does the same for a chosen person who is no longer listed', () => {
  const view = render({ draft: draft({ areaIds: ['kept'], deviceIds: ['a', 'left'] }) })
  act(() => view.button('Preview').click())
  expect(view.controller.preview).not.toHaveBeenCalled()
  expect(view.controller.refuse).toHaveBeenCalledWith(expect.stringMatching(/no longer listed/u))
  expect(view.host.textContent).toMatch(/left \(no longer listed\)/u)
})

it('cannot be closed while a change is being saved', () => {
  expect(render({ working: 'save', preview: PREVIEW }).button('Close').disabled).toBe(true)
  expect(render({ preview: PREVIEW }).button('Close').disabled).toBe(false)
})

it('stops waiting for map clicks when the panel goes away', () => {
  const view = render({})
  expect(view.controller.setPicking).not.toHaveBeenCalled()
  view.unmount()
  expect(view.controller.setPicking).toHaveBeenCalledWith(false)
  roots.length = 0
})

it('says when one click also chose other people on the same spot', () => {
  expect(render({ preview: PREVIEW, draft: draft({ mode: 'points' }) }).host.textContent).toMatch(/exactly the same spot/u)
  expect(render({ preview: PREVIEW, draft: draft({ areaIds: ['kept'] }) }).host.textContent).not.toMatch(/exactly the same spot/u)
})

it('says the live lines are hidden when the list cannot be read', () => {
  expect(render({ readError: 'Synthetic.' }).host.textContent).toMatch(/trail lines are hidden/u)
  // An old list is never given as the present state.
  const count = (record: object) => render({ readError: 'Synthetic.', record }).host.querySelector('[data-testid="breadcrumb-removals-count"]')!.textContent
  expect(count(EMPTY)).toBe('Removed breadcrumbs are not known. The last list read had none.')
  expect(count({ ...EMPTY, hiddenCount: 2 })).toBe('Removed breadcrumbs are not known. The last list read had 2.')
})
