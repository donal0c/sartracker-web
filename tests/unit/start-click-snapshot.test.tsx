import React, { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ParticipantControlsSection } from '../../src/components/participant-controls-section'
import { useMissionStore } from '../../src/features/mission/mission-store'
import {
  useMissionControlViewModel,
  type MissionControlViewModel,
} from '../../src/features/mission/use-mission-control-view-model'
import { applyParticipantRuntime, useParticipantStore } from '../../src/features/participants/participant-store'
import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({ getAppRuntimeController: () => null }))

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

type RealStore = Parameters<typeof startParticipantRuntime>[0]['participantStore'] & {
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<{ readonly id: string; readonly start_time: string }>
  readonly listMissions: () => Promise<readonly { readonly id: string }[]>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
let directory: string | null = null
let store: RealStore | null = null
let root: Root | null = null
let host: HTMLDivElement | null = null

afterEach(async () => {
  if (root !== null) act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useMissionStore.setState({ phase: 'idle', currentMission: null, controller: null })
  if (store !== null) {
    await store.prepareClose()
    store.close()
  }
  store = null
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
})

/** An invented radio in the given group. */
function radio(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: `Radio ${deviceId}`, status: 'online' as const, last_seen: '2026-12-02T10:00:00.000Z',
    unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
  }
}

/** Renders the Start picker and the real Start handler over a real runtime and SQLite store. */
async function startScreen(options: { readonly holdCreation?: boolean } = {}) {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-click-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const realStore = store
  const runtime = await startParticipantRuntime({ participantStore: realStore, applyRuntime: applyParticipantRuntime })
  useParticipantStore.setState({ controller: runtime })
  runtime.applyGroups([HILL], { readStartedAt: 100 })
  await runtime.applyRoster([radio('hill-1', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })
  runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

  // The mission-name check, and optionally the mission write, are held until released.
  let releaseNameCheck!: () => void
  const nameCheck = new Promise<boolean>((resolve) => { releaseNameCheck = () => resolve(false) })
  let releaseCreation: () => void = () => undefined
  const creation = options.holdCreation === true
    ? new Promise<void>((resolve) => { releaseCreation = resolve })
    : Promise.resolve()
  let creationStarted = false
  const startMission = vi.fn(async (input: { readonly name: string }) => {
    creationStarted = true
    await creation
    return realStore.createMission({ name: input.name, start_time: '2026-12-02T10:00:00.000Z' })
  })
  useMissionStore.setState({
    phase: 'idle',
    controller: { hasMissionNameConflict: () => nameCheck, startMission } as never,
  })

  let model: MissionControlViewModel | null = null
  const onModel = (next: MissionControlViewModel): void => { model = next }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => {
    root?.render(React.createElement(React.Fragment, null,
      React.createElement(ParticipantControlsSection, { phase: 'idle' }),
      React.createElement(ModelProbe, { onModel })))
  })
  act(() => model!.setMissionName('Start Click Mission'))
  const hillBox = () => [...host!.querySelectorAll<HTMLInputElement>('[data-testid="participant-group-picker"] input[type="checkbox"]')]
    .find((box) => box.closest('label')?.textContent?.includes('Hill Team'))
  const deviceBox = (name: string) => [...host!.querySelectorAll<HTMLInputElement>('[data-testid="participant-device-picker"] input[type="checkbox"]')]
    .find((box) => box.closest('label')?.textContent?.includes(name))
  return {
    runtime, realStore, startMission, releaseNameCheck, releaseCreation: () => releaseCreation(),
    creationStarted: () => creationStarted, hillBox, deviceBox, model: () => model!,
    text: () => host!.textContent ?? '',
  }
}

describe('Start enrols what was ticked when it was clicked [DON-402]', () => {
  it('enrols the default group shown at the click, with its radios', async () => {
    const screen = await startScreen()
    expect(screen.hillBox()?.checked).toBe(true)

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    screen.releaseNameCheck()
    await act(async () => { await started })

    const [mission] = await screen.realStore.listMissions()
    expect((await screen.realStore.listParticipantBackfillCheckpoints(mission!.id)).map((checkpoint) => checkpoint.traccar_device_id))
      .toEqual(['hill-1'])
  })

  it('holds a refresh that fails its device read during Start, and enrols the default as shown', async () => {
    const screen = await startScreen()

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    act(() => { screen.runtime.applyGroups([HILL], { readStartedAt: 200, devicesUnread: true }) })
    // The picker keeps showing what Start will enrol.
    expect(screen.hillBox()?.checked).toBe(true)
    expect(screen.text()).toContain('Starting…')
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.model().startError).toBeNull()
    const [mission] = await screen.realStore.listMissions()
    expect((await screen.realStore.listParticipantBackfillCheckpoints(mission!.id)).map((checkpoint) => checkpoint.traccar_device_id))
      .toEqual(['hill-1'])
  })

  it('enrols an individually ticked radio that a refresh removes during the name check, exactly as shown [Codex r9 repro 1]', async () => {
    const screen = await startScreen()
    act(() => { screen.deviceBox('Radio solo')?.click() })
    expect(screen.deviceBox('Radio solo')?.checked).toBe(true)

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    await act(async () => {
      await screen.runtime.applyRoster([radio('hill-1', HILL.group_id)], '2026-12-02T09:30:00.000Z', { complete: true, readStartedAt: 150 })
    })
    expect(screen.deviceBox('Radio solo')?.checked).toBe(true)
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.model().startError).toBeNull()
    const [mission] = await screen.realStore.listMissions()
    expect((await screen.realStore.listParticipantBackfillCheckpoints(mission!.id)).map((checkpoint) => checkpoint.traccar_device_id).sort())
      .toEqual(['hill-1', 'solo'])
    // The held refresh is applied once Start has finished.
    expect(useParticipantStore.getState().availableDevices.map((device) => device.device_id)).toEqual(['hill-1'])
  })

  it('refuses Start, creating no mission, when the server is switched during the name check with the same IDs [Codex r9 repro 2]', async () => {
    const screen = await startScreen()

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    await act(async () => {
      screen.runtime.resetConnection()
      screen.runtime.applyGroups([{ group_id: HILL.group_id, name: 'Valley Team', parent_group_id: null }], { readStartedAt: 300 })
      await screen.runtime.applyRoster([radio('hill-1', HILL.group_id)], '2026-12-02T09:40:00.000Z', { complete: true, readStartedAt: 300 })
    })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startMission).not.toHaveBeenCalled()
    expect(await screen.realStore.listMissions()).toEqual([])
    expect(screen.model().startError).toBe('The tracking server or account changed while Start was being pressed, so nobody was added and no mission was started. Check who is ticked, then Start again.')
  })

  it('writes the radios captured at the click when a member changes after the check and before the write, then applies the change [Codex r9 repro 3]', async () => {
    const screen = await startScreen({ holdCreation: true })
    await act(async () => {
      await screen.runtime.applyRoster([radio('10', HILL.group_id), radio('11', HILL.group_id)], '2026-12-02T09:10:00.000Z', { complete: true, readStartedAt: 110 })
    })

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    screen.releaseNameCheck()
    await act(async () => { await vi.waitFor(() => expect(screen.creationStarted()).toBe(true)) })
    await act(async () => {
      await screen.runtime.applyRoster([radio('10', HILL.group_id), radio('12', HILL.group_id)], '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 })
    })
    screen.releaseCreation()
    await act(async () => { await started })

    expect(screen.model().startError).toBeNull()
    const [mission] = await screen.realStore.listMissions()
    const checkpointIds = (await screen.realStore.listParticipantBackfillCheckpoints(mission!.id)).map((checkpoint) => checkpoint.traccar_device_id).sort()
    expect(checkpointIds.slice(0, 2)).toEqual(['10', '11'])
    // The held roster then reaches the mission through the normal path: 12 joins.
    await vi.waitFor(async () => {
      const events = await screen.realStore.listGroupMembershipEvents(mission!.id)
      expect(events.some((event) => event.traccar_device_id === '12' && event.change === 'member')).toBe(true)
    })
  })

  it('starts the mission but adds nobody, and says so, when the server is switched after the mission is created', async () => {
    const screen = await startScreen({ holdCreation: true })

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    screen.releaseNameCheck()
    await act(async () => { await vi.waitFor(() => expect(screen.creationStarted()).toBe(true)) })
    act(() => { screen.runtime.resetConnection() })
    screen.releaseCreation()
    await act(async () => { await started })

    const [mission] = await screen.realStore.listMissions()
    expect(await screen.realStore.listMissionParticipants(mission!.id)).toEqual([])
    expect(screen.model().startError).toBe("The mission started, but nobody was added: the tracking server or account changed while Start was in progress. Add participants under Participants, choosing Change who's taking part and Mission start for their earlier positions.")
  })
})

/** Exposes the real Start handler's model after each render. */
function ModelProbe({ onModel }: { readonly onModel: (model: MissionControlViewModel) => void }): null {
  const model = useMissionControlViewModel()
  useEffect(() => { onModel(model) })
  return null
}
