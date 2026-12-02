import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: {
    readonly userDataPath: string
    readonly participantFaultInjection?: { readonly afterMutation?: boolean }
  }) => Store
}
const { registerMissionStartIpcHandlers } = require('../../electron/mission-start-ipc.cjs') as {
  readonly registerMissionStartIpcHandlers: (input: Record<string, unknown>) => void
}

type Basis = { readonly server_url: string; readonly login: string; readonly connection_number: number; readonly selection_version: number }
type Selection = {
  readonly basis: Basis
  readonly groups: readonly { readonly traccar_group_id: string; readonly name: string; readonly member_device_ids: readonly string[] }[]
  readonly devices: readonly { readonly traccar_device_id: string }[]
  readonly selected_by: string
}
type Store = {
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
  readonly noteStartSelectionBasis: (basis: unknown) => Promise<void>
  readonly createMission: (input: { readonly name: string; readonly start_time?: string; readonly initial_participants?: unknown }) => Promise<{ readonly id: string; readonly start_time: string }>
  readonly listMissions: () => Promise<readonly { readonly id: string }[]>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string }[]>
  readonly listMissionParticipants: (missionId: string) => Promise<readonly { readonly kind: string; readonly effective_from: string }[]>
  readonly listParticipantBackfillCheckpoints: (missionId: string) => Promise<readonly { readonly traccar_device_id: string; readonly window_from: string }[]>
  readonly listGroupMembershipEvents: (missionId: string) => Promise<readonly { readonly traccar_device_id: string; readonly change: string }[]>
}

const BASIS: Basis = { server_url: 'https://a.traccar.example', login: 'user:coordinator', connection_number: 2, selection_version: 7 }
const SERVER_CHANGED = 'The tracking connection changed while Start was being pressed (a different server or account, or tracking was disconnected), so no mission was started and nobody was added. Check who is ticked, then press Start again.'
const SELECTION_CHANGED = "Who is ticked, or the tracking server's list behind those ticks, changed while Start was being pressed, so no mission was started and nobody was added. Check who is ticked, then press Start again."

let directory: string | null = null
let store: Store | null = null

afterEach(async () => {
  if (store !== null) {
    await store.prepareClose()
    store.close()
  }
  store = null
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
})

async function openStore(options: { readonly failAfterMutation?: boolean } = {}): Promise<Store> {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-selection-'))
  store = createElectronMissionStore({
    userDataPath: directory,
    ...(options.failAfterMutation === true ? { participantFaultInjection: { afterMutation: true } } : {}),
  })
  return store
}

/** Hill Team with two radios and one radio on its own, captured on `basis`. */
function selection(basis: Basis = BASIS): Selection {
  return {
    basis,
    groups: [{ traccar_group_id: '101', name: 'Hill Team', member_device_ids: ['10', '11'] }],
    devices: [{ traccar_device_id: '20' }],
    selected_by: 'Mission coordinator',
  }
}

describe('the mission store writes a Start selection with its mission, or neither [DON-402]', () => {
  it('creates the mission and adds exactly the captured selection when its basis is the one last reported', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis(BASIS)

    const mission = await opened.createMission({ name: 'Hill search', start_time: '2026-12-02T10:00:00.000Z', initial_participants: selection() })

    expect((await opened.listMissionParticipants(mission.id)).map((participant) => [participant.kind, participant.effective_from]))
      .toEqual([['group', mission.start_time], ['device', mission.start_time]])
    expect((await opened.listGroupMembershipEvents(mission.id)).map((event) => `${event.traccar_device_id}:${event.change}`))
      .toEqual(['10:member', '11:member'])
    expect((await opened.listParticipantBackfillCheckpoints(mission.id)).map((checkpoint) => checkpoint.traccar_device_id).sort())
      .toEqual(['10', '11', '20'])
    expect((await opened.listMissionEvents(mission.id)).map((event) => event.event_type))
      .toEqual(expect.arrayContaining(['mission_created', 'participants_selected']))
  })

  it.each([
    ['the Start screen has reported nothing in this run', null, SERVER_CHANGED],
    ['the server URL changed', { ...BASIS, server_url: 'https://b.traccar.example' }, SERVER_CHANGED],
    ['the login changed', { ...BASIS, login: 'user:someone-else' }, SERVER_CHANGED],
    ['the connection was replaced, even by the same server and login', { ...BASIS, connection_number: 3 }, SERVER_CHANGED],
    ['the selection version moved on', { ...BASIS, selection_version: 8 }, SELECTION_CHANGED],
    ['an older selection version is now current', { ...BASIS, selection_version: 6 }, SELECTION_CHANGED],
  ])('refuses the whole Start when %s, leaving no mission', async (_label, current, message) => {
    const opened = await openStore()
    if (current !== null) await opened.noteStartSelectionBasis(current)

    await expect(opened.createMission({ name: 'Hill search', initial_participants: selection() })).rejects.toThrow(message)

    expect(await opened.listMissions()).toEqual([])
  })

  it('checks against the basis reported last, however many came before', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis({ ...BASIS, selection_version: 6 })
    await opened.noteStartSelectionBasis(BASIS)
    await opened.noteStartSelectionBasis({ ...BASIS, selection_version: 8 })

    await expect(opened.createMission({ name: 'Hill search', initial_participants: selection() })).rejects.toThrow(SELECTION_CHANGED)
    const mission = await opened.createMission({ name: 'Hill search', initial_participants: selection({ ...BASIS, selection_version: 8 }) })

    expect(await opened.listMissions()).toHaveLength(1)
    expect(await opened.listMissionParticipants(mission.id)).toHaveLength(2)
  })

  it('leaves no mission when the selection itself cannot be written', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis(BASIS)
    // Radio 10 is ticked on its own and is also in the ticked group.
    const overlapping = { ...selection(), devices: [{ traccar_device_id: '10' }] }

    await expect(opened.createMission({ name: 'Hill search', initial_participants: overlapping })).rejects.toThrow()

    expect(await opened.listMissions()).toEqual([])
  })

  it('rolls the mission back with the participants when the write fails part-way', async () => {
    const opened = await openStore({ failAfterMutation: true })
    await opened.noteStartSelectionBasis(BASIS)

    await expect(opened.createMission({ name: 'Hill search', initial_participants: selection() }))
      .rejects.toThrow('Injected participant transaction failure.')

    expect(await opened.listMissions()).toEqual([])
  })

  it('refuses a malformed basis rather than treating it as current', async () => {
    const opened = await openStore()

    await expect(opened.noteStartSelectionBasis({ ...BASIS, selection_version: '7' })).rejects.toThrow('Start selection basis is invalid.')
    await opened.noteStartSelectionBasis(BASIS)
    await expect(opened.createMission({ name: 'Hill search', initial_participants: { ...selection(), basis: { server_url: BASIS.server_url } } }))
      .rejects.toThrow('Start selection basis is invalid.')
    expect(await opened.listMissions()).toEqual([])
  })

  it('still creates a mission with nobody when no Start selection is given', async () => {
    const opened = await openStore()

    const mission = await opened.createMission({ name: 'No participants model' })

    expect(await opened.listMissionParticipants(mission.id)).toEqual([])
  })
})

describe('the mission-start IPC boundary [DON-402]', () => {
  /** The real handlers over a store that records what reached it. */
  function handlers() {
    const reached: unknown[] = []
    const registered = new Map<string, (event: unknown, input: unknown) => unknown>()
    registerMissionStartIpcHandlers({
      ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown) => unknown) => registered.set(channel, handler) },
      channels: { createMission: 'create', noteStartSelectionBasis: 'note' },
      missionStore: {
        createMission: (input: unknown) => { reached.push(input); return { id: 'mission-1' } },
        noteStartSelectionBasis: (basis: unknown) => { reached.push(basis) },
      },
      validateIpcSender: () => undefined,
    })
    return { reached, create: (input: unknown) => registered.get('create')!({}, input), note: (basis: unknown) => registered.get('note')!({}, basis) }
  }

  it('passes a well-formed Start selection to the store, dropping anything it does not name', () => {
    const boundary = handlers()

    boundary.create({ name: 'Hill search', initial_participants: { ...selection(), extra: 'ignored', basis: { ...BASIS, token: 'never' } } })

    expect(boundary.reached).toEqual([{ name: 'Hill search', initial_participants: selection() }])
  })

  it.each([
    ['no basis', { ...selection(), basis: undefined }],
    ['a negative selection version', { ...selection(), basis: { ...BASIS, selection_version: -1 } }],
    ['groups that are not a list', { ...selection(), groups: 'Hill Team' }],
    ['a group without its radios', { ...selection(), groups: [{ traccar_group_id: '101', name: 'Hill Team' }] }],
    ['a radio that is not a string', { ...selection(), devices: [{ traccar_device_id: 20 }] }],
    ['nobody named as selecting', { ...selection(), selected_by: undefined }],
  ])('refuses a Start selection with %s before it reaches the store', (_label, malformed) => {
    const boundary = handlers()

    expect(() => boundary.create({ name: 'Hill search', initial_participants: malformed })).toThrow('Mission start selection is invalid.')
    expect(boundary.reached).toEqual([])
  })

  it('reports the Start selection basis to the store', () => {
    const boundary = handlers()

    boundary.note(BASIS)

    expect(boundary.reached).toEqual([BASIS])
  })
})
