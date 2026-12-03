import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import { DefaultParticipantGroupField } from '../../src/components/default-participant-group-field'

const GROUPS = [
  { group_id: '7', name: 'KMRT', parent_group_id: null },
  { group_id: '9', name: 'Other team', parent_group_id: null },
]
let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.() })

/** Renders the field and returns its select element. */
function mount(props: React.ComponentProps<typeof DefaultParticipantGroupField>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove() }
  act(() => root.render(<DefaultParticipantGroupField {...props} />))
  return host
}

it('offers None and each Traccar group, and saves the chosen group with its name [DON-296]', () => {
  const onChange = vi.fn()
  const host = mount({ value: null, groups: GROUPS, gap: null, onChange })
  const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-default-participant-group"]')!
  expect([...select.options].map((option) => option.textContent)).toEqual(['None (nothing pre-ticked)', 'KMRT', 'Other team'])

  act(() => {
    select.value = '7'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onChange).toHaveBeenLastCalledWith({ groupId: '7', name: 'KMRT' })

  act(() => {
    select.value = ''
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onChange).toHaveBeenLastCalledWith(null)
})

it('keeps a saved group the server no longer lists, and says so [DON-296]', () => {
  const host = mount({ value: { groupId: '3', name: 'Old team' }, groups: GROUPS, gap: null, onChange: vi.fn() })
  const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-default-participant-group"]')!
  expect(select.value).toBe('3')
  expect(host.textContent).toContain('Old team (not on the tracking server now)')
})

it('explains how to choose when no groups have been read yet [DON-296]', () => {
  const host = mount({ value: null, groups: [], gap: null, onChange: vi.fn() })
  expect(host.textContent).toContain('Connect to Traccar to list its groups')
})

it('lists three server groups and warns visibly when the list is known to be incomplete [DON-402]', () => {
  const groups = [...GROUPS, { group_id: '11', name: 'Dog unit', parent_group_id: '9' }]
  const host = mount({
    value: null,
    groups,
    gap: '2 devices belong to 1 Traccar group this tracking account cannot list (group ID 12).',
    onChange: vi.fn(),
  })
  const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-default-participant-group"]')!
  expect([...select.options].map((option) => option.textContent)).toEqual(['None (nothing pre-ticked)', 'KMRT', 'Other team', 'Dog unit'])
  const warning = host.querySelector('[data-testid="settings-default-group-list-gap"]')
  expect(warning?.getAttribute('role')).toBe('alert')
  expect(warning?.textContent).toContain('group ID 12')
})

it('shows no warning when the list is complete [DON-402]', () => {
  const host = mount({ value: null, groups: GROUPS, gap: null, onChange: vi.fn() })
  expect(host.querySelector('[data-testid="settings-default-group-list-gap"]')).toBeNull()
})

it('says when the group list is being re-read, and when the re-read failed [DON-402]', () => {
  const host = mount({
    value: null, groups: GROUPS, gap: null, refreshing: true,
    refreshError: 'Traccar groups could not be refreshed. The groups already listed are unchanged. Retry.',
    onChange: vi.fn(),
  })
  expect(host.querySelector('[data-testid="settings-default-group-refreshing"]')?.textContent).toContain('Checking the tracking server')
  expect(host.querySelector('[data-testid="settings-default-group-refresh-error"]')?.getAttribute('role')).toBe('alert')
})

it('saves a chosen default with the current connection, and asks again for one chosen elsewhere [DON-402]', () => {
  const current = { baseUrl: 'https://a.example.test', authMode: 'basic' as const, account: 'coordinator' }
  const onChange = vi.fn()
  const host = mount({
    value: { groupId: '7', name: 'KMRT', connection: { ...current, baseUrl: 'https://b.example.test' } },
    groups: GROUPS, gap: null, currentConnection: current, onChange,
  })
  const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-default-participant-group"]')!
  expect(select.value).toBe('')
  expect(host.querySelector('[data-testid="settings-default-group-other-connection"]')?.textContent)
    .toContain("'KMRT' was chosen for a different tracking server or account")
  act(() => {
    select.value = '9'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onChange).toHaveBeenLastCalledWith({ groupId: '9', name: 'Other team', connection: current })
})

it('says the team default only applies to username logins, and cannot be chosen, with a token login [DON-402]', () => {
  const host = mount({
    value: { groupId: '7', name: 'KMRT' }, groups: GROUPS, gap: null,
    currentConnection: { baseUrl: 'https://a.example.test', authMode: 'bearer', account: '' }, onChange: vi.fn(),
  })
  const select = host.querySelector<HTMLSelectElement>('[data-testid="settings-default-participant-group"]')!
  expect(select.disabled).toBe(true)
  expect(select.value).toBe('')
  expect(host.querySelector('[data-testid="settings-default-group-token-login"]')?.textContent)
    .toContain('only applies to username logins')
  expect(host.querySelector('[data-testid="settings-default-group-other-connection"]')).toBeNull()
  // One consistent message: nothing says it is ticked for every mission.
  expect(host.textContent).not.toContain('ticked at Start for every new mission')
})
