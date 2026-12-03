import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Record<string, unknown>) => Store
}
const Database = require('better-sqlite3')
const { createTrackingRosterObserver } = require('../../electron/tracking-roster-observer.cjs') as {
  readonly createTrackingRosterObserver: () => {
    readonly observe: (request: unknown, reply: unknown) => void
    readonly latest: () => { readonly origin: string; readonly groupByDevice: ReadonlyMap<string, string | null> } | null
  }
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
  readonly info: () => Promise<{ readonly database_path: string }>
  readonly createMission: (input: { readonly name: string; readonly start_time?: string; readonly initial_participants?: unknown }) => Promise<{ readonly id: string; readonly start_time: string; readonly start_warning?: string }>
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

async function openStore(options: {
  readonly failAfterMutation?: boolean
  readonly readTrackingRoster?: () => unknown
  readonly onCoverageChanged?: () => void
} = {}): Promise<Store> {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-selection-'))
  store = createElectronMissionStore({
    userDataPath: directory,
    ...(options.failAfterMutation === true ? { participantFaultInjection: { afterMutation: true } } : {}),
    ...(options.readTrackingRoster === undefined ? {} : { readTrackingRoster: options.readTrackingRoster }),
    ...(options.onCoverageChanged === undefined ? {} : { onCoverageChanged: options.onCoverageChanged }),
  })
  return store
}

/** The main process's view of one `/api/devices` reply from server A. */
function serverRoster(rows: readonly { readonly id: number | string; readonly groupId?: number | null }[], url = 'https://a.traccar.example/api/devices') {
  const observer = createTrackingRosterObserver()
  observer.observe({ method: 'GET', url }, { status: 200, body: JSON.stringify(rows) })
  return () => observer.latest()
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

  it('starts with nobody whatever happened to the connection since the click, as long as nobody is still what is ticked', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis({ ...BASIS, server_url: '', login: '', connection_number: 5 })
    const nobody = { basis: BASIS, groups: [], devices: [], selected_by: 'Mission coordinator' }

    const mission = await opened.createMission({ name: 'Nobody yet', initial_participants: nobody })

    expect(await opened.listMissionParticipants(mission.id)).toEqual([])
    await opened.noteStartSelectionBasis({ ...BASIS, selection_version: 8 })
    await expect(opened.createMission({ name: 'Someone was ticked since', initial_participants: nobody })).rejects.toThrow(SELECTION_CHANGED)
  })

  it('retries a busy database instead of failing the Start', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis(BASIS)
    const blocker = new Database((await opened.info()).database_path)
    blocker.exec('BEGIN IMMEDIATE')
    try {
      const started = opened.createMission({ name: 'Hill search', initial_participants: selection() })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(await opened.listMissions()).toEqual([])
      blocker.exec('ROLLBACK')

      const mission = await started
      expect(await opened.listMissionParticipants(mission.id)).toHaveLength(2)
    } finally {
      blocker.close()
    }
  })

  it('checks the selection again after waiting for a busy database', async () => {
    const opened = await openStore()
    await opened.noteStartSelectionBasis(BASIS)
    const blocker = new Database((await opened.info()).database_path)
    blocker.exec('BEGIN IMMEDIATE')
    try {
      const started = opened.createMission({ name: 'Hill search', initial_participants: selection() })
      started.catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 60))
      await opened.noteStartSelectionBasis({ ...BASIS, selection_version: 8 })
      blocker.exec('ROLLBACK')

      await expect(started).rejects.toThrow(SELECTION_CHANGED)
      expect(await opened.listMissions()).toEqual([])
    } finally {
      blocker.close()
    }
  })

  it('returns the saved mission with a warning when a step after the commit fails', async () => {
    const opened = await openStore({ onCoverageChanged: () => { throw new Error('coverage window is gone') } })
    await opened.noteStartSelectionBasis(BASIS)

    const mission = await opened.createMission({ name: 'Hill search', initial_participants: selection() })

    expect(mission.start_warning).toBe("The mission started and everyone ticked was added, but the map's search coverage could not be told about them yet. (coverage window is gone)")
    expect(await opened.listMissionParticipants(mission.id)).toHaveLength(2)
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

describe('the store checks a Start selection against the device list the main process last saw [DON-402]', () => {
  // The Start screen's basis is current in every case: only the main process's own view differs.
  async function start(readTrackingRoster: () => unknown, chosen: Selection = selection()) {
    const opened = await openStore({ readTrackingRoster })
    await opened.noteStartSelectionBasis(BASIS)
    return { opened, started: opened.createMission({ name: 'Hill search', initial_participants: chosen }) }
  }
  const AGREES = [{ id: 10, groupId: 101 }, { id: 11, groupId: 101 }, { id: 20, groupId: 0 }, { id: 30, groupId: 102 }]

  it('writes the selection when the server\'s latest device list agrees with it', async () => {
    const { opened, started } = await start(serverRoster(AGREES))

    expect(await opened.listMissionParticipants((await started).id)).toHaveLength(2)
  })

  it.each([
    ['a ticked group has a different radio', [{ id: 10, groupId: 101 }, { id: 12, groupId: 101 }, { id: 20 }], SELECTION_CHANGED],
    ['a ticked group gained a radio', [...AGREES, { id: 12, groupId: 101 }], SELECTION_CHANGED],
    ['a ticked group lost a radio', [{ id: 10, groupId: 101 }, { id: 11, groupId: 0 }, { id: 20 }], SELECTION_CHANGED],
    ['an individually ticked radio is gone', [{ id: 10, groupId: 101 }, { id: 11, groupId: 101 }], SELECTION_CHANGED],
  ])('refuses the whole Start when %s, with no report from the Start screen', async (_label, rows, message) => {
    const { opened, started } = await start(serverRoster(rows))

    await expect(started).rejects.toThrow(message)
    expect(await opened.listMissions()).toEqual([])
  })

  it('refuses the whole Start when the latest device list came from another server', async () => {
    const { opened, started } = await start(serverRoster(AGREES, 'https://b.traccar.example/api/devices'))

    await expect(started).rejects.toThrow(SERVER_CHANGED)
    expect(await opened.listMissions()).toEqual([])
  })

  it.each([
    ['no device list has been seen', () => null],
    ['the latest device list was empty, which the tracker does not adopt either', serverRoster([])],
    ['the latest device list has a row that cannot be read', serverRoster([{ id: 10, groupId: 101 }, { id: 'radio', groupId: 101 }])],
  ])('gives no verdict when %s, leaving it to the Start screen\'s basis', async (_label, readTrackingRoster) => {
    const { opened, started } = await start(readTrackingRoster)

    expect(await opened.listMissionParticipants((await started).id)).toHaveLength(2)
  })

  it('takes a device list only from a successful, whole /api/devices read', () => {
    const observer = createTrackingRosterObserver()
    const body = JSON.stringify(AGREES)
    observer.observe({ method: 'GET', url: 'https://a.traccar.example/api/devices?id=10' }, { status: 200, body })
    observer.observe({ method: 'GET', url: 'https://a.traccar.example/api/groups' }, { status: 200, body })
    observer.observe({ method: 'GET', url: 'https://a.traccar.example/api/devices' }, { status: 503, body })
    observer.observe({ method: 'POST', url: 'https://a.traccar.example/api/devices' }, { status: 200, body })
    observer.observe({ method: 'GET', url: 'not a url' }, { status: 200, body })
    expect(observer.latest()).toBeNull()

    observer.observe({ method: 'GET', url: 'https://a.traccar.example/traccar/api/devices' }, { status: 200, body })
    expect(observer.latest()?.origin).toBe('https://a.traccar.example')
    expect([...observer.latest()!.groupByDevice]).toEqual([['10', '101'], ['11', '101'], ['20', null], ['30', '102']])

    // A later failed read does not replace it.
    observer.observe({ method: 'GET', url: 'https://a.traccar.example/api/devices' }, { status: 500, body: '' })
    expect(observer.latest()?.groupByDevice.size).toBe(4)
  })
})
