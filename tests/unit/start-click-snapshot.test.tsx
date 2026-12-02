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
async function startScreen() {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-click-'))
  store = createElectronMissionStore({ userDataPath: directory })
  const realStore = store
  const runtime = await startParticipantRuntime({ participantStore: realStore, applyRuntime: applyParticipantRuntime })
  useParticipantStore.setState({ controller: runtime })
  runtime.applyGroups([HILL], { readStartedAt: 100 })
  await runtime.applyRoster([radio('hill-1', HILL.group_id), radio('solo', null)], '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 })
  runtime.setDefaultGroup(HILL.group_id, 'Hill Team')

  // The mission-name check is held until the test releases it.
  let releaseNameCheck!: () => void
  const nameCheck = new Promise<boolean>((resolve) => { releaseNameCheck = () => resolve(false) })
  const startMission = vi.fn(async (input: { readonly name: string }) =>
    realStore.createMission({ name: input.name, start_time: '2026-12-02T10:00:00.000Z' }))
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
  return { runtime, realStore, startMission, releaseNameCheck, hillBox, model: () => model! }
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

  it('refuses Start, creating no mission, when a refresh during the click makes the ticked default unenrollable', async () => {
    const screen = await startScreen()
    expect(screen.hillBox()?.checked).toBe(true)

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    // While the mission-name check is pending, a group refresh fails its device read.
    act(() => { screen.runtime.applyGroups([HILL], { readStartedAt: 200, devicesUnread: true }) })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startMission).not.toHaveBeenCalled()
    expect(await screen.realStore.listMissions()).toEqual([])
    expect(screen.model().startError).toMatch(/roster is incomplete|changed while/iu)
  })

  it("refuses Start when the ticked group's radios change before the mission is written", async () => {
    const screen = await startScreen()

    let started!: Promise<void>
    act(() => { started = screen.model().startMission() })
    await act(async () => {
      await screen.runtime.applyRoster(
        [radio('hill-1', HILL.group_id), radio('hill-2', HILL.group_id), radio('solo', null)],
        '2026-12-02T09:30:00.000Z',
        { complete: true, readStartedAt: 150 },
      )
    })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startMission).not.toHaveBeenCalled()
    expect(screen.model().startError).toBe("Who is in 'Hill Team' changed while Start was being pressed. Check who is ticked, then Start again.")
  })
})

/** Exposes the real Start handler's model after each render. */
function ModelProbe({ onModel }: { readonly onModel: (model: MissionControlViewModel) => void }): null {
  const model = useMissionControlViewModel()
  useEffect(() => { onModel(model) })
  return null
}
