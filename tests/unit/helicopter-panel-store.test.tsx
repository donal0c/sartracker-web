// @vitest-environment jsdom
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { MapDegradedAlert } from '../../src/components/map-degraded-alert'
import { clearDrawingFailure, reportDrawingFailure, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { HelicopterPanel } from '../../src/components/helicopter-panel'
import { applyHelicopterRuntime, useHelicopterStore } from '../../src/features/helicopters/helicopter-store'
import { startHelicopterRuntime } from '../../src/features/helicopters/start-helicopter-runtime'
import { buildMissionReviewSnapshot } from '../../src/features/mission-review/mission-review-model'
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

/** Build the Review event rows from the events actually persisted in SQLite, oldest first. */
async function reviewRows() {
  return buildMissionReviewSnapshot({
    mission: (await store.getMission(missionId))!, info: await store.info(),
    events: await store.listMissionEvents(missionId), helicopters: await store.listHelicopters(missionId),
    markers: [], devices: [], breadcrumbCount: 0, drawings: [], gpxImports: [], layerMetadata: [],
  }).eventRows
}

/** Format a time as Review does. */
function shown(value: string) {
  return new Date(value).toLocaleString('en-IE', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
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
  const controller = await startHelicopterRuntime({
    applyRuntime: applyHelicopterRuntime, helicopterStore: store,
    reportFailure: reportDrawingFailure, clearFailure: clearDrawingFailure, missionName: () => 'Helicopter Panel',
  })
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
  useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState(), true)
  useMissionStore.setState({ currentMission: null })
  vi.restoreAllMocks()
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

it('shows a moved helicopter in Review at its save time, after events recorded in between [audit B6]', async () => {
  vi.setSystemTime(new Date('2026-07-06T12:00:00.000Z'))
  await store.upsertHelicopter({
    mission_id: missionId, slot_key: 'slot_2', call_sign: 'Rescue 115', lat: 52.3, lon: -9.4,
  })
  vi.setSystemTime(new Date(TWO))
  edit('lat', '52.2')
  edit('lon', '-9.3')
  await pressSave()
  expect(await store.listHelicopters(missionId)).toContainEqual(expect.objectContaining({
    slot_key: 'slot_1', lat: 52.2, lon: -9.3, last_update: TWO, updated_at: TWO,
  }))
  const rows = (await reviewRows()).filter((row) => row.eventType.startsWith('helicopter_'))
  expect(rows.map((row) => [row.timestampDisplay, row.description])).toEqual([
    [shown(TEN), `Helicopter saved as Rescue 118. Last Update: ${shown(TEN)}.`],
    [shown('2026-07-06T12:00:00.000Z'), `Helicopter saved as Rescue 115. Last Update: ${shown('2026-07-06T12:00:00.000Z')}.`],
    [shown(TWO), `Helicopter saved as Rescue 118. Last Update: ${shown(TWO)}.`],
  ])
})

it('keeps an impossible historical Last Update and marks it unverified in Review [audit B6]', async () => {
  const recorded = '2026-02-30T14:30:00Z'
  const database = new Database(path.join(directory, 'mission-store.sqlite'))
  database.prepare('UPDATE helicopters SET last_update = ? WHERE mission_id = ?').run(recorded, missionId)
  database.close()
  edit('call-sign', 'Rescue 116')
  await pressSave()
  await expect(store.listHelicopters(missionId)).resolves.toMatchObject([
    { call_sign: 'Rescue 116', last_update: recorded, updated_at: TWO },
  ])
  expect((await reviewRows()).find((row) => row.eventType === 'helicopter_updated')).toMatchObject({
    timestampDisplay: shown(TWO),
    description: `Helicopter saved as Rescue 116. Last Update recorded as "${recorded}" (unverified: not a full, valid date and time with a time zone).`,
  })
})

it('a save the store refuses after the mission was switched is shown on the map, naming the aircraft and its mission [DON-466]', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  let deliver = () => undefined as void
  const held = new Promise<void>((resolve) => { deliver = resolve })
  const controller = await startHelicopterRuntime({
    applyRuntime: applyHelicopterRuntime,
    // The save reaches the real store only after its mission was finished, so the store refuses it.
    helicopterStore: { ...store, upsertHelicopter: async (input) => { await held; return store.upsertHelicopter(input) } },
    reportFailure: reportDrawingFailure,
    clearFailure: clearDrawingFailure,
    missionName: () => 'Helicopter Panel',
  })
  await controller.refreshMission(missionId)
  const before = await store.listHelicopters(missionId)
  const saving = controller.upsertSlot({ slot_key: 'slot_1', call_sign: 'Rescue 118', lat: 52.2, lon: -9.3 })
  await store.finishMission(missionId)
  const next = (await store.createMission({ name: 'Next Mission' })).id
  await controller.refreshMission(next)
  deliver()
  expect(await saving).toBeNull()

  expect(useHelicopterStore.getState()).toMatchObject({ activeMissionId: next, helicopters: [], error: null })
  expect(await store.listHelicopters(missionId)).toEqual(before)
  useMissionStore.setState({ currentMission: { id: next, name: 'Next Mission' } as never })
  const alertHost = document.createElement('div')
  const alertRoot = createRoot(alertHost)
  act(() => alertRoot.render(createElement(MapDegradedAlert, {
    mapHealth: { status: 'ready', message: 'ready' } as never, offlineReadiness: { tone: 'success', label: 'ready' } as never,
  })))
  expect(alertHost.textContent).toContain('A helicopter change may not have been saved.')
  expect(alertHost.textContent).toContain('Save not confirmed: Rescue 118')
  expect(alertHost.textContent).toContain('Cannot write data to finished mission')
  expect(alertHost.textContent).toContain('It was for mission "Helicopter Panel", which is no longer open.')
  act(() => alertRoot.unmount())
})

/** Mount the map alert with this mission open and return what it says, read fresh each time. */
function mountAlert(openMissionId: string) {
  useMissionStore.setState({ currentMission: { id: openMissionId, name: 'Open Mission' } as never })
  const alertHost = document.createElement('div')
  const alertRoot = createRoot(alertHost)
  act(() => alertRoot.render(createElement(MapDegradedAlert, {
    mapHealth: { status: 'ready', message: 'ready' } as never, offlineReadiness: { tone: 'success', label: 'ready' } as never,
  })))
  return { text: () => alertHost.textContent ?? '', unmount: () => act(() => alertRoot.unmount()) }
}

/** Point the panel at the real store with its next save handled by `save`; later saves are ordinary. */
async function failNextSave(save: MissionStore['upsertHelicopter']) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  let next: MissionStore['upsertHelicopter'] | null = save
  const controller = await startHelicopterRuntime({
    applyRuntime: applyHelicopterRuntime,
    helicopterStore: { ...store, upsertHelicopter: (input) => {
      const run = next ?? store.upsertHelicopter
      next = null
      return run(input)
    } },
    reportFailure: reportDrawingFailure, clearFailure: clearDrawingFailure, missionName: () => 'Helicopter Panel',
  })
  await act(async () => { await controller.refreshMission(missionId) })
  act(() => useHelicopterStore.setState({ controller }))
  expand()
  return controller
}

/** Open the first slot again: the panel starts afresh, with slots closed, whenever its mission is reopened. */
function expand() {
  if (control('save') === null) act(() => control('toggle').click())
}

it('saving the old position again keeps the warning; saving the failed position removes it [DON-466]', async () => {
  let fail = () => undefined as void
  const controller = await failNextSave(() => new Promise((_, reject) => { fail = () => reject(new Error('disk full')) }))
  edit('lat', '52.2')
  edit('lon', '-9.3')
  act(() => control('save').click())
  // The mission closes before the save fails, then opens again; the typed position is gone by then.
  await act(async () => { await controller.refreshMission(null) })
  await act(async () => { fail() })
  await act(async () => { await controller.refreshMission(missionId) })
  const alert = mountAlert(missionId)
  expand()
  expect(control('lat').value).toBe('52.1')

  await pressSave()
  expect(await store.listHelicopters(missionId)).toMatchObject([{ lat: 52.1, lon: -9.2 }])
  expect(alert.text()).toContain('disk full')
  expect(alert.text()).toContain('latitude 52.2, longitude -9.3')

  edit('lat', '52.2')
  edit('lon', '-9.3')
  await pressSave()
  expect(await store.listHelicopters(missionId)).toMatchObject([{ lat: 52.2, lon: -9.3 }])
  expect(alert.text()).not.toContain('disk full')
  alert.unmount()
})

it('a save that was recorded but whose answer was lost is never described as unchanged [DON-466]', async () => {
  await failNextSave(async (input) => {
    await store.upsertHelicopter(input)
    throw new Error('answer lost')
  })
  const events = (await store.listMissionEvents(missionId)).length
  edit('lat', '52.2')
  await pressSave()
  expect(await store.listHelicopters(missionId)).toMatchObject([{ lat: 52.2 }])
  expect(await store.listMissionEvents(missionId)).toHaveLength(events + 1)
  const alert = mountAlert(missionId)
  expect(alert.text()).toContain('answer lost')
  expect(alert.text()).toContain('may or may not have been recorded')
  expect(alert.text()).not.toMatch(/Nothing was changed|Not saved|was not saved|Review/)

  // What the note asks for works: saving the current position is confirmed, and the panel matches the store.
  expect(alert.text()).toContain('With its mission open, save its current position to be sure.')
  await pressSave()
  expect(useHelicopterStore.getState().helicopters).toEqual(await store.listHelicopters(missionId))
  expect(alert.text()).not.toContain('answer lost')
  alert.unmount()
})

it.each([
  ['after opening the mission again', true],
  ['straight away', false],
])('retrying a clear whose answer was lost says what the store answered then, and stays true when the aircraft is saved again %s [DON-466]', async (_when, reopenFirst) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  let lose = true
  const controller = await startHelicopterRuntime({
    applyRuntime: applyHelicopterRuntime,
    helicopterStore: { ...store, deleteHelicopter: async (id) => {
      const deleted = await store.deleteHelicopter(id)
      if (!lose) return deleted
      lose = false
      throw new Error('answer lost')
    } },
    reportFailure: reportDrawingFailure, clearFailure: clearDrawingFailure, missionName: () => 'Helicopter Panel',
  })
  await act(async () => { await controller.refreshMission(missionId) })
  act(() => useHelicopterStore.setState({ controller }))
  expand()
  const alert = mountAlert(missionId)
  const pressClear = () => act(async () => {
    control('clear').click()
    while (useHelicopterStore.getState().saving) await new Promise((resolve) => setImmediate(resolve))
  })
  const deletions = async () => (await store.listMissionEvents(missionId)).filter((event) => event.event_type === 'helicopter_deleted')

  await pressClear()
  expect(await store.listHelicopters(missionId)).toEqual([])
  expect(await deletions()).toHaveLength(1)
  expect(alert.text()).toContain('Clear not confirmed: Rescue 118')
  expect(alert.text()).toContain('may or may not have been recorded')

  await pressClear()
  expect(await deletions()).toHaveLength(1)
  // The aircraft is still drawn, as before this change, so the note says that marker is out of date.
  expect(useHelicopterStore.getState().helicopters).toHaveLength(1)
  expect(alert.text()).toContain('Clear not confirmed: Rescue 118')
  expect(alert.text()).toContain('An earlier clear may already have removed it.')
  expect(alert.text()).toContain('is out of date')
  expect(alert.text()).not.toMatch(/Nothing was changed|Not cleared|Review/)

  const reopen = async () => {
    await act(async () => { await controller.refreshMission(null) })
    await act(async () => { await controller.refreshMission(missionId) })
  }
  if (reopenFirst) {
    await reopen()
    expect(useHelicopterStore.getState().helicopters).toEqual([])
    // Empty slots stay hidden until the operator asks for one.
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="helicopter-add-slot"]')!.click())
    expand()
  }

  // Saved again at a new position: the store and the map's list agree, and the older note must not contradict them.
  edit('call-sign', 'Rescue 118')
  edit('lat', '52.4')
  edit('lon', '-9.5')
  await pressSave()
  const saved = await store.listHelicopters(missionId)
  expect(saved).toMatchObject([{ call_sign: 'Rescue 118', lat: 52.4, lon: -9.5 }])
  expect(useHelicopterStore.getState().helicopters).toEqual(saved)
  expect(alert.text()).toContain('At the time of this clear, it was not in the saved mission.')
  expect(alert.text()).toContain('If it has not been saved again since, a marker still on the map is out of date')
  expect(alert.text()).not.toContain('It is not in the saved mission')
  await reopen()
  expect(useHelicopterStore.getState().helicopters).toEqual(saved)
  alert.unmount()
})
