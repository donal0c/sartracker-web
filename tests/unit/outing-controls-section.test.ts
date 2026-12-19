import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { OutingControlsSection } from '../../src/components/outing-controls-section'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { useOutingStore } from '../../src/features/outings/outing-store'
import type { Mission, Outing } from '../../src/infrastructure/mission-store/tauri-mission-store'

describe('OutingControlsSection mission scope [DON-270]', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useMissionStore.setState({ currentMission: createMission('mission-a'), governanceMission: null })
    useOutingStore.setState({
      activeMissionId: 'mission-a',
      outings: [createOuting('mission-a')],
      fixSummary: null,
      loading: false,
      saving: false,
      error: null,
      controller: createController(),
    })
  })

  afterEach(() => {
    if (root !== null) act(() => root?.unmount())
    host?.remove()
    root = null
    host = null
    vi.unstubAllGlobals()
  })

  const precise = {
    ...createOuting('mission-a'),
    started_at: '2026-11-21T10:15:42.123Z',
    ended_at: '2026-11-21T11:30:12.987Z',
  }

  it('renames without writing either exact time [DON-417]', async () => {
    const controller = await openEditor(precise)
    fill('label', '  New name  ')
    await save()
    expect(controller.renameOuting).toHaveBeenCalledWith('outing-a', 'New name')
    expect(controller.editOutingBoundaries).not.toHaveBeenCalled()
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()
  })

  it('does nothing on unchanged save in the second Dublin hour', async () => {
    const controller = await openEditor({ ...precise, started_at: '2026-10-25T01:30:00.000Z' })
    await save()
    expect(controller.renameOuting).not.toHaveBeenCalled()
    expect(controller.editOutingBoundaries).not.toHaveBeenCalled()
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()
  })

  it('refuses a nonexistent Dublin spring time before either write', async () => {
    const controller = await openEditor(precise)
    fill('label', 'Changed')
    fill('start', '2027-03-28T01:30')
    await save()
    expect(host?.querySelector('[role="alert"]')?.textContent).toContain('does not exist')
    expect(controller.renameOuting).not.toHaveBeenCalled()
    expect(controller.editOutingBoundaries).not.toHaveBeenCalled()
  })

  it('reports a rejected rename and retries without writing times', async () => {
    const controller = await openEditor(precise)
    controller.renameOuting.mockRejectedValueOnce(new Error('Write refused'))
    fill('label', 'Retry this')
    await save()
    expect(host?.querySelector('[role="alert"]')?.textContent).toContain('Write refused')
    await save()
    expect(controller.renameOuting).toHaveBeenLastCalledWith('outing-a', 'Retry this')
    expect(controller.editOutingBoundaries).not.toHaveBeenCalled()
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()
  })

  it.each([
    ['start', '2026-11-21T10:17:00.125', { started_at: '2026-11-21T10:17:00.125Z' }],
    ['end', '2026-11-21T11:29:45.456', { ended_at: '2026-11-21T11:29:45.456Z' }],
    ['end', '', { ended_at: null }],
  ] as const)('sends only the changed %s (%s)', async (field, value, patch) => {
    const controller = await openEditor(precise)
    fill(field, value)
    await save()
    expect(controller.editOutingBoundaries.mock.calls[0]).toStrictEqual(['outing-a', patch])
  })

  it('keeps a failed combined edit open without a separate rename', async () => {
    const controller = await openEditor(precise)
    controller.editOutingBoundaries.mockResolvedValue(null)
    fill('label', 'New name')
    fill('end', '2026-11-21T11:31')
    await save()
    expect(controller.renameOuting).not.toHaveBeenCalled()
    expect(controller.editOutingBoundaries.mock.calls[0]).toStrictEqual([
      'outing-a', { label: 'New name', ended_at: '2026-11-21T11:31:00.000Z' },
    ])
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).not.toBeNull()
  })

  it('never sends the open draft over a newly ended outing on repeat Edit', async () => {
    const controller = await openEditor({ ...precise, ended_at: null })
    act(() => useOutingStore.setState({ outings: [precise] }))
    act(() => click('[data-testid="outing-edit-outing-a"]'))
    await save()
    expect(controller.editOutingBoundaries).not.toHaveBeenCalled()
    expect(controller.renameOuting).not.toHaveBeenCalled()
  })

  it('allows cancelling when writes become unavailable except while saving', async () => {
    await openEditor(precise)
    const cancel = host?.querySelector<HTMLButtonElement>('[data-testid="outing-edit-panel"] button[type="button"]')
    act(() => useOutingStore.setState({ saving: true }))
    expect(cancel?.matches(':disabled')).toBe(true)
    act(() => useOutingStore.setState({ saving: false, loading: true }))
    expect(host?.querySelector('[data-testid="outing-edit-save"]')?.matches(':disabled')).toBe(true)
    expect(cancel?.matches(':disabled')).toBe(false)
    act(() => cancel?.click())
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()
  })

  it('suppresses and clears an edit draft when the UI mission identity changes', async () => {
    await openEditor(createOuting('mission-a'))

    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).not.toBeNull()

    act(() => useMissionStore.setState({ currentMission: createMission('mission-b') }))
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()

    act(() => useOutingStore.setState({
      activeMissionId: 'mission-b',
      outings: [createOuting('mission-b')],
      fixSummary: null,
      loading: false,
      saving: false,
      error: null,
    }))
    expect(host?.querySelector('[data-testid="outing-edit-panel"]')).toBeNull()
  })

  /** Wait for the editor even when it is loaded separately from the map. */
  async function openEditor(outing: Outing) {
    const controller = createController()
    controller.renameOuting.mockResolvedValue(outing)
    controller.editOutingBoundaries.mockResolvedValue(outing)
    useOutingStore.setState({ outings: [outing], controller })
    renderSection()
    act(() => click('[data-testid="outing-edit-outing-a"]'))
    await act(async () => vi.dynamicImportSettled())
    return controller
  }

  /** Drive React through native input events. */
  function fill(field: string, value: string): void {
    const input = host?.querySelector<HTMLInputElement>(`[data-testid="outing-edit-${field}"]`)
    if (!input) throw new Error('Missing input')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  /** Flush async writes before inspecting the model. */
  async function save(): Promise<void> {
    await act(async () => click('[data-testid="outing-edit-save"]'))
  }

  function renderSection(): void {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root?.render(React.createElement(OutingControlsSection)))
  }

  function click(selector: string): void {
    const element = host?.querySelector<HTMLElement>(selector)
    if (element === null || element === undefined) {
      throw new Error(`Expected outing control ${selector} to exist.`)
    }
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }
})

function createMission(id: string): Mission {
  return {
    id,
    name: `Mission ${id}`,
    status: 'active',
    start_time: '2026-08-23T18:00:00.000Z',
    pause_time: null,
    finish_time: null,
    paused_seconds: 0,
    notes: null,
    schema_version: 9,
  }
}

function createOuting(missionId: string): Outing {
  return {
    id: missionId === 'mission-a' ? 'outing-a' : 'outing-b',
    mission_id: missionId,
    label: missionId === 'mission-a' ? 'Alpha outing' : 'Bravo outing',
    started_at: '2026-08-23T20:00:00.000Z',
    ended_at: null,
    created_at: '2026-08-23T20:00:00.000Z',
    updated_at: '2026-08-23T20:00:00.000Z',
  }
}

function createController() {
  return {
    refreshMission: vi.fn(),
    startOuting: vi.fn().mockResolvedValue(null),
    endOuting: vi.fn().mockResolvedValue(null),
    renameOuting: vi.fn().mockResolvedValue(null),
    editOutingBoundaries: vi.fn().mockResolvedValue(null),
    clearError: vi.fn(),
  }
}
