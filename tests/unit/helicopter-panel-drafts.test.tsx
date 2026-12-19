// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { HelicopterPanel } from '../../src/components/helicopter-panel'
import { applyHelicopterRuntime, useHelicopterStore } from '../../src/features/helicopters/helicopter-store'
import { startHelicopterRuntime } from '../../src/features/helicopters/start-helicopter-runtime'

const assigned = {
  id: 'one', mission_id: 'mission', slot_key: 'slot_1', call_sign: 'Assigned', hex_id: null,
  lat: 52.1, lon: -9.2, altitude: null, speed: null, heading: null,
  created_at: '', updated_at: '', last_update: '',
} as const
let host: HTMLDivElement
let root: Root
const save = vi.fn()
const clear = vi.fn()

/** Find a control in a helicopter slot. */
function control(name: string, slot = 1) {
  return host.querySelector<HTMLInputElement>(`[data-testid="helicopter-${name}-slot_${slot}"]`)!
}

/** Dispatch an input change through React's actual controlled field. */
function edit(value: string, slot = 1) {
  act(() => {
    const field = control('call-sign', slot)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
  const controller = await startHelicopterRuntime({
    applyRuntime: applyHelicopterRuntime,
    helicopterStore: {
      listHelicopters: async (id) => [{ ...assigned, mission_id: id, call_sign: id }],
      upsertHelicopter: save,
      deleteHelicopter: clear,
    },
  })
  await controller.refreshMission('mission')
  useHelicopterStore.setState({ controller })
  act(() => root.render(createElement(HelicopterPanel)))
  act(() => control('toggle').click())
  edit('Draft')
})

afterEach(() => {
  act(() => root.unmount())
  useHelicopterStore.setState(useHelicopterStore.getInitialState(), true)
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('keeps unsaved changes until the mission changes', async () => {
  const controller = useHelicopterStore.getState().controller!
  await act(() => controller.refreshMission('mission'))
  expect(control('call-sign').value).toBe('Draft')
  await act(() => controller.refreshMission('next'))
  if (!control('call-sign')) act(() => control('toggle').click())
  expect(control('call-sign').value).toBe('next')
})

it('keeps unsaved details on a collapsed, assigned aircraft when another is saved', async () => {
  act(() => control('toggle').click())
  const controller = useHelicopterStore.getState().controller!
  const second = { ...assigned, slot_key: 'slot_2', id: 'two' } as const
  save.mockResolvedValueOnce(second)
  await act(async () => { await controller.upsertSlot(second) })
  act(() => control('toggle').click())
  expect(control('call-sign').value).toBe('Draft')
})

it('cannot bring back a deleted aircraft by typing during Clear and revealing the empty slot', async () => {
  let finish!: () => void
  clear.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(true) }))
  act(() => control('clear').click())
  const locked = control('call-sign').matches(':disabled')
  if (!locked) edit('Replacement')
  await act(async () => finish())
  expect(control('call-sign')).toBeNull()
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="helicopter-add-slot"]')!.click())
  expect(control('lat').value).toBe('')
  expect(control('lon').value).toBe('')
  expect(control('call-sign').value).toBe('')
  expect(locked).toBe(true)
  expect(control('call-sign').matches(':disabled')).toBe(false)
})

it('keeps only the clearing slot locked, including after reopening the panel', async () => {
  let finish!: () => void
  clear.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(true) }))
  act(() => control('clear').click())
  act(() => root.render(null))
  act(() => root.render(createElement(HelicopterPanel)))
  act(() => control('toggle').click())
  act(() => host.querySelector<HTMLButtonElement>('[data-testid="helicopter-add-slot"]')!.click())
  act(() => control('toggle', 2).click())
  expect(control('lat').matches(':disabled')).toBe(true)
  expect(control('call-sign', 2).matches(':disabled')).toBe(false)
  edit('Rescue 115', 2)
  await act(async () => finish())
  expect(control('lat').value).toBe('')
  expect(control('call-sign', 2).value).toBe('Rescue 115')
})

it('retains the edit and reports a refused deletion', async () => {
  clear.mockResolvedValueOnce(false)
  await act(async () => control('clear').click())
  expect(control('call-sign').value).toBe('Draft')
  expect(host.textContent).toContain('Could not clear this helicopter')
  expect(control('call-sign').matches(':disabled')).toBe(false)
})

it('keeps later edits when the earlier save completes', async () => {
  let finish!: () => void
  save.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ ...assigned, call_sign: 'Draft' })
  }))
  act(() => control('save').click())
  expect(control('call-sign').matches(':disabled')).toBe(false)
  edit('Newer draft')
  await act(async () => finish())
  expect(control('call-sign').value).toBe('Newer draft')
  expect(useHelicopterStore.getState().helicopters[0]?.call_sign).toBe('Draft')
})

it.each(['save', 'clear'])('shows a failed %s and keeps the edit for retry', async (action) => {
  const operation = action === 'save' ? save : clear
  operation.mockRejectedValueOnce(new Error('Write failed'))
  await act(async () => control(action).click())
  expect(host.textContent).toContain('Write failed')
  expect(control('call-sign').matches(':disabled')).toBe(false)
  expect(control('call-sign').value).toBe('Draft')
  operation.mockResolvedValueOnce(action === 'save' ? { ...assigned, call_sign: 'Saved' } : true)
  await act(async () => control(action).click())
  expect(host.textContent).not.toContain('Write failed')
  if (action === 'save') expect(control('call-sign').value).toBe('Saved')
  else expect(control('call-sign')).toBeNull()
})
