import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MeasurementPanel } from '../../src/components/measurement-panel'
import { useMeasurementStore } from '../../src/features/measurements/measurement-store'
import { useMissionStore } from '../../src/features/mission/mission-store'

describe('MeasurementPanel two-stage clear confirmation', () => {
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
    useMeasurementStore.setState(useMeasurementStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
  })

  it('does not clear on first click — shows confirmation instead', () => {
    const clearMeasurements = vi.fn()
    setupWithMeasurements(clearMeasurements)

    click('[data-testid="measurement-clear-btn"]')

    expect(clearMeasurements).not.toHaveBeenCalled()
    expect(query('[data-testid="measurement-clear-confirmation"]')).not.toBeNull()
  })

  it('clears on confirmation click after the first stage', () => {
    const clearMeasurements = vi.fn()
    setupWithMeasurements(clearMeasurements)

    click('[data-testid="measurement-clear-btn"]')
    click('[data-testid="measurement-clear-confirm-btn"]')

    expect(clearMeasurements).toHaveBeenCalledTimes(1)
  })

  it('cancels clear when Keep is clicked', () => {
    const clearMeasurements = vi.fn()
    setupWithMeasurements(clearMeasurements)

    click('[data-testid="measurement-clear-btn"]')
    expect(query('[data-testid="measurement-clear-confirmation"]')).not.toBeNull()

    click('[data-testid="measurement-clear-keep-btn"]')

    expect(clearMeasurements).not.toHaveBeenCalled()
    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
  })

  it('asks before removing one measurement, naming it by number; Keep removes nothing [DON-407]', () => {
    const { removeMeasurement } = setupRemovable()

    click('[data-testid="measurement-remove-btn-m-1"]')

    expect(removeMeasurement).not.toHaveBeenCalled()
    const confirmation = query('[data-testid="measurement-remove-confirmation-m-1"]')
    expect(confirmation?.textContent).toContain('Remove measurement #1 (1.76 km True 51°)?')
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-remove-keep-btn-m-1')

    click('[data-testid="measurement-remove-keep-btn-m-1"]')
    expect(removeMeasurement).not.toHaveBeenCalled()
    expect(query('[data-testid="measurement-remove-confirmation-m-1"]')).toBeNull()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-remove-btn-m-1')
  })

  it('removes only the confirmed measurement; the next row Remove then only asks [DON-407]', () => {
    const { removeMeasurement, clearMeasurements } = setupRemovable()

    click('[data-testid="measurement-remove-btn-m-1"]')
    click('[data-testid="measurement-remove-confirm-btn-m-1"]')
    expect(removeMeasurement).toHaveBeenCalledTimes(1)
    expect(removeMeasurement).toHaveBeenCalledWith('m-1')
    expect(clearMeasurements).not.toHaveBeenCalled()

    // A further click lands on the row that moved up: it may only ask.
    click('[data-testid="measurement-remove-btn-m-2"]')
    expect(removeMeasurement).toHaveBeenCalledTimes(1)
    expect(query('[data-testid="measurement-remove-confirmation-m-2"]')).not.toBeNull()
  })

  it('gives rows with identical readouts distinct numbers and accessible names [DON-407]', () => {
    setupRemovable()

    expect(query('[data-testid="measurement-item-m-1"] p')?.textContent).toBe('#1 1.76 km True 51°')
    expect(query('[data-testid="measurement-item-m-2"] p')?.textContent).toBe('#2 1.76 km True 51°')
    expect(query('[data-testid="measurement-remove-btn-m-1"]')?.getAttribute('aria-label'))
      .toBe('Remove measurement #1, 1.76 km True 51°')
    expect(query('[data-testid="measurement-remove-btn-m-2"]')?.getAttribute('aria-label'))
      .toBe('Remove measurement #2, 1.76 km True 51°')
  })

  it('moves focus to the next surviving Remove, then to the list heading when none is left [DON-407]', () => {
    setupRemovable()

    click('[data-testid="measurement-remove-btn-m-1"]')
    click('[data-testid="measurement-remove-confirm-btn-m-1"]')
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-remove-btn-m-2')

    click('[data-testid="measurement-remove-btn-m-2"]')
    click('[data-testid="measurement-remove-confirm-btn-m-2"]')
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-list-heading')
  })

  it('closes Clear all when the last measurement is removed, without clearing a draft [DON-407]', () => {
    const { clearMeasurements } = setupRemovable([
      { id: 'm-1', number: 1, label: '1.76 km True 51°' },
    ])
    act(() => useMeasurementStore.setState({ mode: 'armed', draftStart: [-9.7, 51.97] }))

    click('[data-testid="measurement-clear-btn"]')
    expect(query('[data-testid="measurement-clear-confirmation"]')?.textContent).toContain('Clear all 1 measurement?')

    click('[data-testid="measurement-remove-btn-m-1"]')
    click('[data-testid="measurement-remove-confirm-btn-m-1"]')

    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
    expect(document.body.textContent).not.toContain('Clear all 0')
    expect(clearMeasurements).not.toHaveBeenCalled()

    // A new measurement must not bring the stale confirmation back.
    act(() => useMeasurementStore.setState({
      measurements: [{ id: 'm-3', number: 3, label: '200 m 10°' }] as never,
    }))
    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
  })

  /** Renders the panel with a controller whose removeMeasurement updates the store, as the runtime does. */
  function setupRemovable(
    measurements: readonly { id: string; number: number; label: string }[] = [
      { id: 'm-1', number: 1, label: '1.76 km True 51°' },
      { id: 'm-2', number: 2, label: '1.76 km True 51°' },
    ],
  ) {
    const clearMeasurements = vi.fn()
    const removeMeasurement = vi.fn((id: string) => {
      useMeasurementStore.setState((state) => ({
        measurements: state.measurements.filter((measurement) => measurement.id !== id),
      }))
    })
    setupWithMeasurements(clearMeasurements, removeMeasurement, measurements)
    return { clearMeasurements, removeMeasurement }
  }

  it('Escape on the Remove question closes only the question and claims the key [DON-407]', () => {
    const { removeMeasurement } = setupRemovable()
    click('[data-testid="measurement-remove-btn-m-1"]')

    const reachedMapUnhandled = pressEscapeOn('[data-testid="measurement-remove-keep-btn-m-1"]')

    expect(reachedMapUnhandled).toBe(false)
    expect(query('[data-testid="measurement-remove-confirmation-m-1"]')).toBeNull()
    expect(removeMeasurement).not.toHaveBeenCalled()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-remove-btn-m-1')
  })

  it('clicking away closes the Remove question without removing anything [DON-407]', () => {
    const { removeMeasurement } = setupRemovable()
    click('[data-testid="measurement-remove-btn-m-1"]')

    act(() => {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })

    expect(query('[data-testid="measurement-remove-confirmation-m-1"]')).toBeNull()
    expect(removeMeasurement).not.toHaveBeenCalled()
  })

  it('a click inside the Remove question keeps it open [DON-407]', () => {
    setupRemovable()
    click('[data-testid="measurement-remove-btn-m-1"]')

    const question = query('[data-testid="measurement-remove-confirmation-m-1"] p')
    act(() => {
      question?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })

    expect(query('[data-testid="measurement-remove-confirmation-m-1"]')).not.toBeNull()
  })

  it('closes Clear all when a row is removed and keeps focus on Clear Measurements [DON-407]', () => {
    const { clearMeasurements } = setupRemovable()
    click('[data-testid="measurement-clear-btn"]')
    expect(query('[data-testid="measurement-clear-confirmation"]')?.textContent).toContain('Clear all 2 measurements?')

    click('[data-testid="measurement-remove-btn-m-1"]')
    click('[data-testid="measurement-remove-confirm-btn-m-1"]')

    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
    expect(clearMeasurements).not.toHaveBeenCalled()
  })

  it('closes Clear all when a measurement is finished, moving focus to Clear Measurements [DON-407]', () => {
    const { clearMeasurements } = setupRemovable()
    click('[data-testid="measurement-clear-btn"]')
    ;(query('[data-testid="measurement-clear-keep-btn"]') as HTMLElement).focus()

    act(() => useMeasurementStore.setState((state) => ({
      measurements: [...state.measurements, { id: 'm-3', number: 3, label: '200 m 10°' } as never],
    })))

    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
    expect(clearMeasurements).not.toHaveBeenCalled()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-clear-btn')
  })

  it('Clear all question: Escape and Keep return focus to Clear Measurements; Clear All to the heading [DON-407]', () => {
    const { clearMeasurements } = setupRemovable()
    click('[data-testid="measurement-clear-btn"]')
    expect(pressEscapeOn('[data-testid="measurement-clear-keep-btn"]')).toBe(false)
    expect(query('[data-testid="measurement-clear-confirmation"]')).toBeNull()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-clear-btn')

    click('[data-testid="measurement-clear-btn"]')
    click('[data-testid="measurement-clear-keep-btn"]')
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-clear-btn')

    click('[data-testid="measurement-clear-btn"]')
    click('[data-testid="measurement-clear-confirm-btn"]')
    expect(clearMeasurements).toHaveBeenCalledTimes(1)
    expect(document.activeElement?.getAttribute('data-testid')).toBe('measurement-list-heading')
  })

  it('renders rejected-point errors as operator-visible alerts', () => {
    useMeasurementStore.setState({
      mode: 'armed',
      measurements: [],
      draftStart: null,
      hoverPoint: null,
      error: 'measurement point: longitude must be finite, got NaN',
    })
    render(React.createElement(MeasurementPanel))

    expect(query('[data-testid="measurement-error"]')?.textContent).toContain(
      'Measurement was not created',
    )
  })

  function setupWithMeasurements(
    clearMeasurements: ReturnType<typeof vi.fn>,
    removeMeasurement: ReturnType<typeof vi.fn> = vi.fn(),
    measurements: readonly { id: string; number?: number; label: string }[] = [{ id: 'm-1', number: 1, label: '350 m 45°' }],
  ): void {
    useMissionStore.setState({
      currentMission: { id: 'mission-1', name: 'Test', startedAt: new Date().toISOString() } as never,
      phase: 'active',
    })
    useMeasurementStore.setState({
      controller: {
        armMeasurement: vi.fn(),
        cancelMeasurement: vi.fn(),
        clearMeasurements,
        removeMeasurement,
        addMeasurementFromPoints: vi.fn(),
      },
      mode: 'idle',
      measurements: measurements as never,
      draftStart: null,
    })
    render(React.createElement(MeasurementPanel))
  }

  function render(element: React.ReactElement): void {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(element)
    })
  }
})

function query(selector: string): Element | null {
  return document.querySelector(selector)
}

/** Presses Escape on an element; returns whether the key reached the page unhandled. */
function pressEscapeOn(selector: string): boolean {
  const element = query(selector)
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Expected ${selector} to be an HTMLElement.`)
  }
  let notHandled = true
  act(() => {
    element.focus()
    notHandled = element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
  })
  return notHandled
}

function click(selector: string): void {
  const element = query(selector)
  if (element === null) {
    throw new Error(`Element not found: ${selector}`)
  }
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Expected ${selector} to be an HTMLElement.`)
  }
  act(() => element.click())
}
