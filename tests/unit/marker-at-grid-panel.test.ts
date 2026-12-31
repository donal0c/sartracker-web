import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { useMarkerStore } from '../../src/features/markers/marker-store'
import { MarkerAtGridPanel } from '../../src/components/marker-at-grid-panel'
import { MarkerDialog } from '../../src/components/marker-dialog'
import { MarkerStatusBanner } from '../../src/components/marker-status-banner'
import { MarkerRuntimeBridge } from '../../src/features/markers/marker-runtime-bridge'
import { createMarkerDialogRuntime } from './marker-dialog-runtime-fixture'
import { useMissionStore } from '../../src/features/mission/mission-store'

describe('MarkerAtGridPanel', () => {
  let root: Root
  let host: HTMLDivElement
  let runtime: Awaited<ReturnType<typeof createMarkerDialogRuntime>>
  const grid = '[data-testid="marker-at-grid-reference-input"]'
  const create = '[data-testid="marker-at-grid-create-btn"]'

  beforeEach(async () => {
    runtime = await createMarkerDialogRuntime()
    useMissionStore.setState({ phase: 'active', currentMission: createMission('mission-1') })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await renderPanel(true)
    runtime.listMarkers.mockClear()
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useMarkerStore.setState(useMarkerStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
  })

  it('never opens an earlier grid after a correction during mission loading [DON-521]', async () => {
    const pending = Promise.withResolvers<[]>()
    runtime.listMarkers.mockReturnValueOnce(pending.promise)
    act(() => { void runtime.controller.refreshMission('mission-1') })
    setInputValue(grid, 'V 80245 84452')
    act(() => getButton(create).click())
    setInputValue(grid, 'V 90245 8445')
    act(() => getButton(create).click())
    await act(async () => pending.resolve([]))
    expect(useMarkerStore.getState().dialog).toBeNull()
    act(() => getButton(create).click())
    expect(host.querySelector('[data-testid="marker-at-grid-error"]')?.textContent).toMatch(/precision/i)
    expect(runtime.listMarkers).toHaveBeenCalledOnce()
    expect(runtime.upsertMarker).not.toHaveBeenCalled()

    setInputValue(grid, 'V 90245 84452')
    act(() => {
      const type = host.querySelector<HTMLSelectElement>('[data-testid="marker-at-grid-type-input"]')!
      type.value = 'casualty'
      type.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => getButton(create).click())
    expect(useMarkerStore.getState().dialog?.draft.type).toBe('casualty')
    act(() => runtime.controller.updateDraft({
      name: 'Synthetic', condition: 'Medical Emergency', evacuationPriority: 'Urgent', updatedBy: 'Coordinator',
    }))
    expect(runtime.upsertMarker).not.toHaveBeenCalled()
    await act(async () => getButton('[data-testid="marker-save-btn"]').click())
    expect(runtime.upsertMarker).toHaveBeenCalledOnce()
    expect(runtime.upsertMarker.mock.calls[0]?.[0]).toMatchObject({
      mission_id: 'mission-1', type: 'casualty', entered_irish_grid_ref: 'V 90245 84452',
    })
  })

  it('opens the current grid without another read and never replaces an open form', async () => {
    setInputValue(grid, 'V 80 84')
    await act(async () => getButton(create).click())
    expect(useMarkerStore.getState().dialog?.draft.coordinates.tm65GridRef).toBe('V 80 84')
    setInputValue('[data-testid="marker-name-input"]', 'Entered details')
    await act(async () => getButton(create).click())
    expect(useMarkerStore.getState().dialog?.draft.name).toBe('Entered details')
    expect(runtime.listMarkers).not.toHaveBeenCalled()
    expect(runtime.upsertMarker).not.toHaveBeenCalled()
  })

  it('forgets the old entry across mission changes, failure, retry and pane closure', async () => {
    setInputValue(grid, 'V 80245 84452')
    runtime.listMarkers.mockRejectedValueOnce(new Error('Read failed'))
    await act(async () => useMissionStore.setState({ currentMission: createMission('mission-2') }))
    expect(host.querySelector<HTMLInputElement>(grid)?.value).toBe('')
    expect(host.textContent).toContain('Read failed')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Mission markers failed to load')
    expect(getButton(create).disabled).toBe(true)
    const pending = Promise.withResolvers<[]>()
    runtime.listMarkers.mockReturnValueOnce(pending.promise)
    act(() => getButton('[data-testid="marker-status-retry-btn"]').click())
    expect(getButton(create).disabled).toBe(true)
    await renderPanel(false)
    await act(async () => useMissionStore.setState({ currentMission: createMission('mission-1') }))
    await renderPanel(true)
    setInputValue(grid, 'V 90245 84452')
    act(() => getButton(create).click())
    await act(async () => pending.resolve([]))
    expect(useMarkerStore.getState().dialog?.draft.coordinates.tm65GridRef).toBe('V 90245 84452')
    expect(runtime.upsertMarker).not.toHaveBeenCalled()
  })

  /** Keep the mission bridge and modal alive when Map Tools closes the pane. */
  async function renderPanel(open: boolean) {
    await act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(MarkerRuntimeBridge),
      open ? React.createElement(MarkerAtGridPanel) : null,
      React.createElement(MarkerDialog),
      React.createElement(MarkerStatusBanner),
    )))
  }
})

function createMission(id: string): Mission {
  return {
    id,
    name: 'Grid Marker Mission',
    status: 'active',
    start_time: '2026-05-16T10:00:00.000Z',
    pause_time: null,
    end_time: null,
    created_at: '2026-05-16T10:00:00.000Z',
    updated_at: '2026-05-16T10:00:00.000Z',
  }
}

function setInputValue(selector: string, value: string): void {
  const input = document.querySelector(selector)
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`Expected ${selector} to be an input.`)
  }

  act(() => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function getButton(selector: string): HTMLButtonElement {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`Expected ${selector} to be a button.`)
  }
  return element
}
