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
function edit(value: string, slot = 1, name = 'call-sign') {
  act(() => {
    const field = control(name, slot)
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
    reportFailure: () => undefined, clearFailure: () => undefined, missionName: () => null,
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
  act(() => control('confirm-clear').click())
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
  act(() => control('confirm-clear').click())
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
  act(() => control('clear').click())
  await act(async () => control('confirm-clear').click())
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
  if (action === 'clear') act(() => control('clear').click())
  await act(async () => control(action === 'clear' ? 'confirm-clear' : action).click())
  expect(host.textContent).toContain('Write failed')
  expect(control('call-sign').matches(':disabled')).toBe(false)
  expect(control('call-sign').value).toBe('Draft')
  operation.mockResolvedValueOnce(action === 'save' ? { ...assigned, call_sign: 'Saved' } : true)
  if (action === 'clear') act(() => control('clear').click())
  await act(async () => control(action === 'clear' ? 'confirm-clear' : action).click())
  expect(host.textContent).not.toContain('Write failed')
  if (action === 'save') expect(control('call-sign').value).toBe('Saved')
  else expect(control('call-sign')).toBeNull()
})

const TEN = '2026-07-06T10:00:00.000Z'
const TWO = '2026-07-06T14:00:00.000Z'

/** Reopen the panel without a draft, on a slot with this saved observation time. */
function reopenSavedAt(lastUpdate: string) {
  act(() => root.render(null))
  act(() => useHelicopterStore.setState({ helicopters: [{ ...assigned, last_update: lastUpdate }] }))
  act(() => root.render(createElement(HelicopterPanel)))
  act(() => control('toggle').click())
}

it('does not resend an untouched Last Update, and says a moved position will be restamped [audit B6]', async () => {
  reopenSavedAt(TEN)
  expect(control('last-update').value).toBe(TEN)
  expect(host.textContent).not.toContain('Last Update will be set to the time you save')
  edit('52.2', 1, 'lat')
  expect(host.textContent).toContain('Last Update will be set to the time you save')
  save.mockResolvedValueOnce({ ...assigned, lat: 52.2, last_update: TWO })
  await act(async () => control('save').click())
  expect(save.mock.calls[0]![0]).toMatchObject({ lat: 52.2 })
  expect(save.mock.calls[0]![0]).not.toHaveProperty('last_update')
  expect(control('last-update').value).toBe(TWO)
})

it('sends a Last Update the operator entered, and null when they clear it [audit B6]', async () => {
  reopenSavedAt(TEN)
  edit('52.2', 1, 'lat')
  edit(TWO, 1, 'last-update')
  expect(host.textContent).not.toContain('Last Update will be set to the time you save')
  save.mockResolvedValue({ ...assigned, last_update: TWO })
  await act(async () => control('save').click())
  expect(save.mock.calls[0]![0]).toMatchObject({ last_update: TWO })
  edit('', 1, 'last-update')
  await act(async () => control('save').click())
  expect(save.mock.calls[1]![0]).toMatchObject({ last_update: null })
})

it('blocks an unreadable Last Update with an explanation until it is fixed [audit B6]', () => {
  edit('14:30', 1, 'last-update')
  expect(control('save').matches(':disabled')).toBe(true)
  expect(host.textContent).toContain('Last Update must be a full date and time with a time zone')
  edit('2026-07-06T14:30:00+01:00', 1, 'last-update')
  expect(control('save').matches(':disabled')).toBe(false)
})

it('can still save an older row whose stored Last Update is unreadable [audit B6]', () => {
  reopenSavedAt('14:30')
  edit('Rescue 116')
  expect(control('last-update').value).toBe('14:30')
  expect(control('save').matches(':disabled')).toBe(false)
})

it('does not resend an entered time with edits typed while it was saving [audit B6]', async () => {
  let finish!: () => void
  save.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ ...assigned, last_update: TEN })
  }))
  edit('2026-07-06T11:00:00+01:00', 1, 'last-update')
  act(() => control('save').click())
  edit('52.3', 1, 'lat')
  await act(async () => finish())
  expect(control('lat').value).toBe('52.3')
  expect(control('last-update').value).toBe(TEN)
  save.mockResolvedValueOnce({ ...assigned, lat: 52.3, last_update: TWO })
  await act(async () => control('save').click())
  expect(save.mock.calls[1]![0]).not.toHaveProperty('last_update')
})

it('keeps a Last Update the operator re-entered while the same time was saving [audit B6]', async () => {
  let finish!: () => void
  save.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ ...assigned, last_update: TEN })
  }))
  edit(TEN, 1, 'last-update')
  act(() => control('save').click())
  edit('52.3', 1, 'lat')
  edit('', 1, 'last-update')
  edit(TEN, 1, 'last-update')
  await act(async () => finish())
  save.mockResolvedValueOnce({ ...assigned, lat: 52.3, last_update: TEN })
  await act(async () => control('save').click())
  expect(save.mock.calls[1]![0]).toMatchObject({ lat: 52.3, last_update: TEN })
})

it('says when a moved position will be saved with the Last Update shown in the field [audit B6]', () => {
  reopenSavedAt(TEN)
  edit(`${TEN}x`, 1, 'last-update')
  edit(TEN, 1, 'last-update')
  edit('52.2', 1, 'lat')
  expect(host.textContent).toContain('will be saved with the Last Update you entered')
  edit('', 1, 'last-update')
  expect(host.textContent).toContain('Last Update will be set to the time you save')
})

it('does not promise a new Last Update while the coordinates cannot be saved [audit B6]', () => {
  reopenSavedAt(TEN)
  edit('', 1, 'lat')
  expect(host.textContent).toContain('Enter a valid latitude/longitude')
  expect(host.textContent).not.toContain('Last Update will be set to the time you save')
})
