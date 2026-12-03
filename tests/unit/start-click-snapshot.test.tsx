import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import {
  closeStartScreen, HILL, openStartScreen, radio, SERVER_A, SERVER_B, VALLEY,
} from './support/start-screen-over-ipc'

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({ getAppRuntimeController: () => null }))

const SERVER_CHANGED = 'The tracking connection changed while Start was being pressed (a different server or account, or tracking was disconnected), so no mission was started and nobody was added. Check who is ticked, then press Start again.'
const SELECTION_CHANGED = "Who is ticked, or the tracking server's list behind those ticks, changed while Start was being pressed, so no mission was started and nobody was added. Check who is ticked, then press Start again."

afterEach(closeStartScreen)

/** The Start screen on server A: Hill Team (the team default) with one radio, and one radio in no group. */
async function hillTeamScreen(hillRadios: readonly string[] = ['hill-1']) {
  const screen = await openStartScreen()
  act(() => { screen.runtime.applyGroups([HILL], { readStartedAt: 100 }) })
  await act(async () => {
    await screen.runtime.applyRoster(
      [...hillRadios.map((id) => radio(id, HILL.group_id)), radio('solo', null)],
      '2026-12-02T09:00:00.000Z', { complete: true, readStartedAt: 100 },
    )
  })
  act(() => { screen.runtime.setDefaultGroup(HILL.group_id, 'Hill Team') })
  await screen.settle()
  return screen
}

type Screen = Awaited<ReturnType<typeof openStartScreen>>

/** Presses Start and waits until the store step that writes the selection is being held. */
async function pressStartAndHoldTheWrite(screen: Screen): Promise<{ readonly started: Promise<void> }> {
  screen.startWrite.hold()
  const started = screen.pressStart()
  await screen.settle()
  expect(screen.startWrite.waiting()).toBe(true)
  // Wrapped, so awaiting this helper does not wait for Start itself.
  return { started }
}

/** Moves tracking to server B, whose Valley Team uses Hill Team's group ID. */
async function switchToServerB(screen: Screen, valleyRadios: readonly string[]): Promise<void> {
  await act(async () => {
    screen.runtime.resetConnection()
    screen.connect(SERVER_B)
    screen.runtime.applyGroups([VALLEY], { readStartedAt: 300 })
    await screen.runtime.applyRoster(
      valleyRadios.map((id) => radio(id, VALLEY.group_id)),
      new Date().toISOString(), { complete: true, readStartedAt: 300 },
    )
  })
}

describe('Start creates the mission with exactly what was ticked at the click, or not at all [DON-402]', () => {
  it('adds the default group shown at the click, with its radios, in the same write as the mission', async () => {
    const screen = await hillTeamScreen()
    expect(screen.groupBox('Hill Team')?.checked).toBe(true)

    await act(async () => { await screen.pressStart() })
    await screen.settle()

    expect(screen.startError()).toBeNull()
    const [mission] = await screen.saved.listMissions()
    expect(await screen.savedMission(mission!.id)).toEqual({
      participants: ['group:Hill Team'],
      historyCheckpoints: ['hill-1'],
      membership: ['hill-1:member'],
    })
    // The Start ticks are spent, and the runtime has the new mission.
    expect(useParticipantStore.getState().activeMissionId).toBe(mission!.id)
    expect(useParticipantStore.getState().participants).toHaveLength(1)
  })

  it('starts with nobody when nobody is ticked', async () => {
    const screen = await hillTeamScreen()
    act(() => { screen.groupBox('Hill Team')?.click() })

    await act(async () => { await screen.pressStart() })

    expect(screen.startError()).toBeNull()
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).participants).toEqual([])
  })

  it('refuses the whole Start when a device read fails during the name check and hides the tick [r8 P1]', async () => {
    const screen = await hillTeamScreen()
    screen.holdNameCheck()
    const started = screen.pressStart()
    act(() => { screen.runtime.applyGroups([HILL], { readStartedAt: 200, devicesUnread: true }) })
    // Nothing is held: the picker shows the change at once.
    expect(screen.groupBox('Hill Team')?.checked).toBe(false)
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('refuses the whole Start when an individually ticked radio is removed during the name check [r9 P1 1]', async () => {
    const screen = await hillTeamScreen()
    act(() => { screen.deviceBox('Radio solo')?.click() })
    screen.holdNameCheck()
    const started = screen.pressStart()
    await act(async () => {
      await screen.runtime.applyRoster([radio('hill-1', HILL.group_id)], '2026-12-02T09:30:00.000Z', { complete: true, readStartedAt: 150 })
    })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
    // The picker says which radio went, so the coordinator can check and press Start again.
    expect(screen.text()).toContain("'Radio solo' isn't in the tracking server's device list any more, so it was unticked.")

    await act(async () => { await screen.pressStart() })
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).historyCheckpoints).toEqual(['hill-1'])
  })

  it('refuses the whole Start when the server is switched during the name check, even with the same IDs [r9 P1 2]', async () => {
    const screen = await hillTeamScreen()
    screen.holdNameCheck()
    const started = screen.pressStart()
    await switchToServerB(screen, ['hill-1'])
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SERVER_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('refuses the whole Start when a ticked group\'s radios change after the name check, before the write: the stale version is never written [r9 P1 3]', async () => {
    const screen = await hillTeamScreen(['10', '11'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    await act(async () => {
      await screen.runtime.applyRoster([radio('10', HILL.group_id), radio('12', HILL.group_id), radio('solo', null)], '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 })
    })
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])

    // Pressing Start again adds the radios now shown.
    await act(async () => { await screen.pressStart() })
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).historyCheckpoints).toEqual(['10', '12'])
  })

  it('lets Start through when the same radios are re-listed in another order, or someone not ticked changes', async () => {
    const screen = await hillTeamScreen(['10', '11'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    await act(async () => {
      await screen.runtime.applyRoster(
        [{ ...radio('11', HILL.group_id), status: 'offline' as const }, radio('10', HILL.group_id), radio('newcomer', null)],
        '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 },
      )
    })
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await started })

    expect(screen.startError()).toBeNull()
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).historyCheckpoints).toEqual(['10', '11'])
  })

  it('refuses the whole Start when the server is switched while the write is waiting: no foreign radio reaches mission history [r10 P1 1]', async () => {
    const screen = await hillTeamScreen(['h1'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    await switchToServerB(screen, ['v1'])
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await started })
    // Server B keeps answering.
    await act(async () => { await screen.runtime.applyRoster([radio('v1', VALLEY.group_id)], new Date(Date.now() + 1000).toISOString(), { complete: true, readStartedAt: 500 }) })
    await act(async () => { await screen.runtime.applyRoster([radio('v1', VALLEY.group_id)], new Date(Date.now() + 2000).toISOString(), { complete: true, readStartedAt: 600 }) })

    expect(screen.startError()).toBe(SERVER_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
    expect(useParticipantStore.getState().scope.operationalDeviceIdsAt(new Date(Date.now() + 3000).toISOString())).toEqual([])
  })

  it('refuses the whole Start when a radio joins the ticked group while the write is waiting, then adds it with the rest [r10 P1 3]', async () => {
    const screen = await hillTeamScreen(['a', 'b'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    const joined = [radio('a', HILL.group_id), radio('b', HILL.group_id), radio('c', HILL.group_id), radio('solo', null)]
    await act(async () => { await screen.runtime.applyRoster(joined, new Date().toISOString(), { complete: true, readStartedAt: 400 }) })
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])

    // Start again: c starts with the team, with its history download scheduled like the others.
    await act(async () => { await screen.pressStart() })
    await screen.settle()
    const [mission] = await screen.saved.listMissions()
    expect(await screen.savedMission(mission!.id)).toEqual({
      participants: ['group:Hill Team'],
      historyCheckpoints: ['a', 'b', 'c'],
      membership: ['a:member', 'b:member', 'c:member'],
    })
  })

  it('never records another server\'s radio as joining when the server is switched while the new mission loads [r11 P1 2]', async () => {
    const screen = await hillTeamScreen(['a', 'b'])
    // The mission is written; reading its participants back is held.
    screen.participantRead.hold()
    const started = screen.pressStart()
    await screen.settle()
    expect(screen.participantRead.waiting()).toBe(true)
    const foreign = [radio('90', VALLEY.group_id)]
    let duringLoad!: Promise<void>
    act(() => {
      screen.runtime.resetConnection()
      screen.connect(SERVER_B)
      screen.runtime.applyGroups([VALLEY], { readStartedAt: 300 })
      duringLoad = screen.runtime.applyRoster(foreign, new Date(Date.now() + 1000).toISOString(), { complete: true, readStartedAt: 300 })
    })
    await screen.settle()
    screen.participantRead.release()
    await act(async () => { await started; await duringLoad })
    await act(async () => { await screen.runtime.applyRoster(foreign, new Date(Date.now() + 2000).toISOString(), { complete: true, readStartedAt: 400 }) })

    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).membership).toEqual(['a:member', 'b:member'])
  })

  it('refuses the Start when the server changes a ticked group while the request is on its way, though the report of it is queued behind [r11 P1 1]', async () => {
    const screen = await hillTeamScreen([])
    await act(async () => { await screen.deliverDevices(SERVER_A, [radio('10', HILL.group_id), radio('11', HILL.group_id)], 150) })
    await screen.settle()
    expect(screen.groupBox('Hill Team')?.checked).toBe(true)
    screen.holdStartRequestInTransit()
    const started = screen.pressStart()
    await screen.settle()
    expect(screen.startRequestInTransit()).toBe(true)

    // The request carrying radios 10 and 11 has left the renderer. Now the
    // server answers with 10 and 12: the picker updates, and the renderer's
    // report of the change is sent after the Start request.
    await act(async () => { await screen.deliverDevices(SERVER_A, [radio('10', HILL.group_id), radio('12', HILL.group_id)], 400) })
    expect(screen.text()).toContain('Radio 12')
    screen.releaseTransit()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])

    await act(async () => { await screen.pressStart() })
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).historyCheckpoints).toEqual(['10', '12'])
  })

  it('refuses the Start when an individually ticked radio leaves the server while the request is on its way [r11 P1 1]', async () => {
    const screen = await hillTeamScreen([])
    await act(async () => { await screen.deliverDevices(SERVER_A, [radio('10', HILL.group_id), radio('20', null)], 150) })
    act(() => { screen.groupBox('Hill Team')?.click() })
    act(() => { screen.deviceBox('Radio 20')?.click() })
    screen.holdStartRequestInTransit()
    const started = screen.pressStart()
    await screen.settle()
    await act(async () => { await screen.deliverDevices(SERVER_A, [radio('10', HILL.group_id)], 400) })
    screen.releaseTransit()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('moves to the running mission when a step after the save fails, and says what failed [r11 P1 3]', async () => {
    const screen = await hillTeamScreen()
    screen.failCoverageNotification()

    await act(async () => { await screen.pressStart() })
    await screen.settle()

    const [mission] = await screen.saved.listMissions()
    expect(await screen.savedMission(mission!.id)).toMatchObject({ participants: ['group:Hill Team'], historyCheckpoints: ['hill-1'] })
    // The screen is on the running mission, not an idle Start step.
    expect(useMissionStore.getState()).toMatchObject({ phase: 'active', currentMission: { id: mission!.id } })
    expect(useMissionStore.getState().currentMission).not.toHaveProperty('start_warning')
    expect(useParticipantStore.getState().activeMissionId).toBe(mission!.id)
    expect(screen.startError()).toBe("The mission started and everyone ticked was added, but the map's search coverage could not be told about them yet. (coverage window is gone)")
  })

  it('lets Start through when a ticked group is only renamed [r11 P2]', async () => {
    const screen = await hillTeamScreen()
    screen.holdNameCheck()
    const started = screen.pressStart()
    act(() => { screen.runtime.applyGroups([{ ...HILL, name: 'Hill Team North' }], { readStartedAt: 100 }) })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBeNull()
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).historyCheckpoints).toEqual(['hill-1'])
  })

  it('starts with nobody on the first click when tracking disconnects during Start and nobody is ticked [r11 P2]', async () => {
    const screen = await hillTeamScreen()
    act(() => { screen.groupBox('Hill Team')?.click() })
    screen.holdNameCheck()
    const started = screen.pressStart()
    act(() => {
      useParticipantStore.setState({ catalogueSource: null, catalogueConnection: null })
      screen.runtime.clearCatalogue()
    })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBeNull()
    const [mission] = await screen.saved.listMissions()
    expect((await screen.savedMission(mission!.id)).participants).toEqual([])
  })

  it('still refuses the Start when tracking disconnects during it and a radio is ticked', async () => {
    const screen = await hillTeamScreen()
    act(() => { screen.groupBox('Hill Team')?.click() })
    act(() => { screen.deviceBox('Radio solo')?.click() })
    screen.holdNameCheck()
    const started = screen.pressStart()
    act(() => {
      useParticipantStore.setState({ catalogueSource: null, catalogueConnection: null })
      screen.runtime.clearCatalogue()
    })
    screen.releaseNameCheck()
    await act(async () => { await started })

    expect(screen.startError()).toBe(SERVER_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('holds nothing during Start: the picker and the device list follow every roster as it arrives [r10 P1 2, 5]', async () => {
    const screen = await hillTeamScreen(['a', 'b'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    // b drops out, then is back, while the write waits.
    await act(async () => { await screen.runtime.applyRoster([radio('a', HILL.group_id), radio('solo', null)], '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 }) })
    expect(useParticipantStore.getState().availableDevices.map((device) => device.device_id)).toEqual(['a', 'solo'])
    expect(screen.text()).not.toContain('Starting…')
    await act(async () => { await screen.runtime.applyRoster([radio('a', HILL.group_id), radio('b', HILL.group_id), radio('solo', null)], '2026-12-02T09:50:05.000Z', { complete: true, readStartedAt: 500 }) })
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await started })

    // The newest roster is the one shown; no older one comes back after Start.
    expect(useParticipantStore.getState().availableDevices.map((device) => device.device_id)).toEqual(['a', 'b', 'solo'])
    expect(screen.groupBox('Hill Team')?.disabled).toBe(false)
    // The radios behind the tick changed twice since the click, so Start was refused as a whole.
    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('applies a refresh that answers during Start once, straight away [r10 P1 4]', async () => {
    const screen = await hillTeamScreen(['a'])
    let answer!: (catalogue: unknown) => void
    const source = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    useParticipantStore.setState({ catalogueSource: source as never })
    let refresh!: Promise<void>
    act(() => { refresh = screen.runtime.refreshCatalogue({ startStep: true }) })
    screen.holdNameCheck()
    const started = screen.pressStart()
    await act(async () => {
      answer({ groups: [HILL], devices: [radio('a', HILL.group_id), radio('c', HILL.group_id)], rosterComplete: true, readStartedAt: 400 })
      await refresh
    })

    expect(source).toHaveBeenCalledTimes(1)
    expect(useParticipantStore.getState().availableDevices.map((device) => device.device_id)).toEqual(['a', 'c'])
    screen.releaseNameCheck()
    await act(async () => { await started })
    expect(source).toHaveBeenCalledTimes(1)
    expect(screen.startError()).toBe(SELECTION_CHANGED)
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('keeps taking rosters when Mission Control is unmounted in the middle of Start [r10 P1 6]', async () => {
    const screen = await hillTeamScreen(['a'])
    screen.holdNameCheck()
    const started = screen.pressStart()
    screen.unmount()

    await act(async () => { await screen.runtime.applyRoster([radio('z', null)], '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 }) })
    expect(useParticipantStore.getState().availableDevices.map((device) => device.device_id)).toEqual(['z'])
    screen.releaseNameCheck()
    await act(async () => { await started })
    expect(await screen.saved.listMissions()).toEqual([])
  })

  it('keeps a roster read failure reported during Start on screen afterwards [r10 P2]', async () => {
    const screen = await hillTeamScreen(['a'])
    const { started } = await pressStartAndHoldTheWrite(screen)
    await act(async () => { await screen.runtime.applyRoster([radio('a', HILL.group_id), radio('solo', null)], '2026-12-02T09:50:00.000Z', { complete: true, readStartedAt: 400 }) })
    act(() => { screen.runtime.reportRosterError('The device list could not be read.') })
    screen.startWrite.release()
    await act(async () => { await started })
    await screen.settle()

    expect(useParticipantStore.getState().rosterError).toBe('The device list could not be read.')
  })

  it('refuses a second Start click while the first is being written, and leaves one mission', async () => {
    const screen = await hillTeamScreen()
    const { started: first } = await pressStartAndHoldTheWrite(screen)
    const second = screen.pressStart()
    await screen.settle()
    screen.startWrite.release()
    await act(async () => { await first; await second })

    expect(await screen.saved.listMissions()).toHaveLength(1)
  })
})
