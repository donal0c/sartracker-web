// @vitest-environment jsdom
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { HelicopterPanel } from '../../src/components/helicopter-panel'
import { applyHelicopterRuntime, useHelicopterStore } from '../../src/features/helicopters/helicopter-store'
import { startHelicopterRuntime } from '../../src/features/helicopters/start-helicopter-runtime'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) =>
    MissionStore & { readonly close: () => void }
}

const TEN = '2026-07-06T10:00:00.000Z'
const TWO = '2026-07-06T14:00:00.000Z'
let directory: string
let store: ReturnType<typeof createElectronMissionStore>
let missionId: string
let host: HTMLDivElement
let root: Root

/** Find a control in the first helicopter slot. */
function control(name: string) {
  return host.querySelector<HTMLInputElement>(`[data-testid="helicopter-${name}-slot_1"]`)!
}

/** Type into the actual controlled field. */
function edit(name: string, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control(name), value)
    control(name).dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Press Save slot and wait for the SQLite write and the panel to settle. */
async function pressSave() {
  await act(async () => {
    control('save').click()
    // vi.waitFor would move the fixed clock, so let real I/O turns pass instead.
    while (useHelicopterStore.getState().saving) await new Promise((resolve) => setImmediate(resolve))
  })
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(TEN) })
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-helicopter-panel-'))
  store = createElectronMissionStore({ userDataPath: directory })
  missionId = (await store.createMission({ name: 'Helicopter Panel' })).id
  await store.upsertHelicopter({
    mission_id: missionId, slot_key: 'slot_1', call_sign: 'Rescue 118',
    lat: 52.1, lon: -9.2, altitude: 900, speed: 80, heading: 45,
  })
  vi.setSystemTime(new Date(TWO))
  const controller = await startHelicopterRuntime({ applyRuntime: applyHelicopterRuntime, helicopterStore: store })
  await controller.refreshMission(missionId)
  useHelicopterStore.setState({ controller })
  host = document.createElement('div')
  root = createRoot(host)
  act(() => root.render(createElement(HelicopterPanel)))
  act(() => control('toggle').click())
})

afterEach(async () => {
  act(() => root.unmount())
  useHelicopterStore.setState(useHelicopterStore.getInitialState(), true)
  store.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  await rm(directory, { recursive: true, force: true })
})

it.each([
  ['altitude', '900ft', 'Altitude'],
  ['speed', '80kt', 'Speed'],
  ['heading', 'NE', 'Heading'],
])('refuses unreadable %s without touching the saved position, time or audit [audit B6]', async (field, value, label) => {
  const saved = await store.listHelicopters(missionId)
  const events = await store.listMissionEvents(missionId)
  edit(field, value)
  expect(host.textContent).toContain(`${label} must be a number`)
  expect(host.textContent).not.toContain('Last Update will be set to the time you save')
  await pressSave()
  await expect(store.listHelicopters(missionId)).resolves.toEqual(saved)
  await expect(store.listMissionEvents(missionId)).resolves.toEqual(events)
  expect(control(field).value).toBe(value)

  edit(field, '95')
  expect(host.textContent).not.toContain('must be a number')
  await pressSave()
  await expect(store.listHelicopters(missionId)).resolves.toMatchObject([{ [field]: 95, last_update: TWO }])
})

it('still lets the operator deliberately clear an optional flight detail [audit B6]', async () => {
  edit('altitude', ' ')
  await pressSave()
  await expect(store.listHelicopters(missionId)).resolves.toMatchObject([{ altitude: null, last_update: TWO }])
})
