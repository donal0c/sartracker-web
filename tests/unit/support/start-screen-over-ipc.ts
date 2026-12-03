import React, { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

import { ParticipantControlsSection } from '../../../src/components/participant-controls-section'
import { applyMissionRuntime, useMissionStore } from '../../../src/features/mission/mission-store'
import { startMissionRuntime } from '../../../src/features/mission/start-mission-runtime'
import {
  useMissionControlViewModel,
  type MissionControlViewModel,
} from '../../../src/features/mission/use-mission-control-view-model'
import {
  applyParticipantRuntime,
  registerParticipantCatalogueSource,
  useParticipantStore,
} from '../../../src/features/participants/participant-store'
import { startParticipantRuntime } from '../../../src/features/participants/start-participant-runtime'
import type { MissionStore } from '../../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: Record<string, unknown>) => MainStore
}
const { createTrackingRosterObserver } = require('../../../electron/tracking-roster-observer.cjs') as {
  readonly createTrackingRosterObserver: () => {
    readonly observe: (request: { readonly method: string; readonly url: string }, reply: { readonly status: number; readonly body: string }) => void
    readonly latest: () => unknown
  }
}
const { registerMissionStartIpcHandlers } = require('../../../electron/mission-start-ipc.cjs') as {
  readonly registerMissionStartIpcHandlers: (input: Record<string, unknown>) => void
}

type MainStore = Record<string, (...args: never[]) => Promise<unknown>> & {
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}
type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

/** A gate a test closes to hold one main-process step, and opens to let it run. */
type Gate = { hold: () => void; release: () => void; readonly waiting: () => boolean; pass: () => Promise<void> }

function createGate(): Gate {
  let held: Promise<void> | null = null
  let open: () => void = () => undefined
  let waiting = false
  return {
    hold: () => { held = new Promise<void>((resolve) => { open = resolve }) },
    release: () => { held = null; open() },
    waiting: () => waiting,
    pass: async () => {
      if (held === null) return
      waiting = true
      await held
      waiting = false
    },
  }
}

export const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
/** Another server's team that happens to use the same Traccar group ID. */
export const VALLEY = { group_id: '101', name: 'Valley Team', parent_group_id: null }
export const SERVER_A = { serverUrl: 'https://a.traccar.example', login: 'user:coordinator' }
export const SERVER_B = { serverUrl: 'https://b.traccar.example', login: 'user:coordinator' }

/** An invented radio in the given group. */
export function radio(deviceId: string, groupId: string | null) {
  return {
    device_id: deviceId, name: `Radio ${deviceId}`, status: 'online' as const, last_seen: '2026-12-02T10:00:00.000Z',
    unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
  }
}

let directory: string | null = null
let mainStore: MainStore | null = null
let root: Root | null = null
let host: HTMLDivElement | null = null

/** Unmounts the screen and closes the SQLite store. */
export async function closeStartScreen(): Promise<void> {
  if (root !== null) act(() => root?.unmount())
  host?.remove()
  root = null
  host = null
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useMissionStore.setState({ phase: 'idle', currentMission: null, controller: null })
  if (mainStore !== null) {
    await mainStore.prepareClose()
    mainStore.close()
  }
  mainStore = null
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
}

/**
 * The Start screen as the packaged app wires it, short of Electron itself:
 * the rendered picker and the real Start handler, over the real mission and
 * participant runtimes, the real preload bridge, the real main-process
 * mission-start IPC handlers and the real SQLite mission store.
 *
 * The transport delivers messages to the main process in the order the
 * renderer sent them, each as its own task, clones every payload, and
 * reports a main-process error the way Electron does. `startWrite` holds the store step that writes the
 * Start selection, as any wait in the main process before the transaction
 * would; `participantRead` holds the participant list read.
 */
export async function openStartScreen() {
  directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-ipc-'))
  // As main.cjs wires it: the Traccar proxy shows each device list to the
  // observer, and the mission store reads the latest one at Start.
  const rosterObserver = createTrackingRosterObserver()
  let coverageNotificationFails = false
  mainStore = createElectronMissionStore({
    userDataPath: directory,
    readTrackingRoster: () => rosterObserver.latest(),
    onCoverageChanged: () => {
      if (coverageNotificationFails) throw new Error('coverage window is gone')
    },
  })
  const realStore = mainStore
  const startWrite = createGate()
  const participantRead = createGate()
  const gatedStore: Record<string, unknown> = Object.create(realStore)
  gatedStore.createMission = async (input: { readonly initial_participants?: unknown }) => {
    if (input.initial_participants !== undefined) await startWrite.pass()
    return realStore.createMission!(input as never)
  }
  gatedStore.selectMissionParticipants = async (input: never) => {
    await startWrite.pass()
    return realStore.selectMissionParticipants!(input)
  }
  gatedStore.listMissionParticipants = async (missionId: never) => {
    await participantRead.pass()
    return realStore.listMissionParticipants!(missionId)
  }

  // Main process: the real mission-start handlers, and every other
  // mission-store channel passed straight to the store as main.cjs does.
  const handlers = new Map<string, IpcHandler>()
  const ipcMain = { handle: (channel: string, handler: IpcHandler) => { handlers.set(channel, handler) } }
  const channels = readMissionStoreChannels()
  registerMissionStartIpcHandlers({ ipcMain, channels, missionStore: gatedStore, validateIpcSender: () => undefined })
  for (const [methodName, channel] of Object.entries(channels)) {
    if (handlers.has(channel)) continue
    ipcMain.handle(channel, (_event, ...args) => (gatedStore[methodName] as (...rest: unknown[]) => unknown)(...args))
  }

  // Transport: in-order delivery, cloned payloads, Electron's error wrapper.
  // `transit` stops delivery just before the first message on one channel,
  // so a test can act while that request and everything sent after it are
  // still on their way to the main process, in the order they were sent.
  let delivery = Promise.resolve()
  const transit = createGate()
  let holdBeforeChannel: string | null = null
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => new Promise((resolve, reject) => {
    const payload = structuredClone(args)
    const fail = (error: unknown) => reject(new Error(`Error invoking remote method '${channel}': ${String(error)}`))
    if (channel === holdBeforeChannel) {
      holdBeforeChannel = null
      transit.hold()
      delivery = delivery.then(() => transit.pass())
    }
    // Each message is handled as its own task, as in Electron: a handler's
    // promise continuations run before the next message is handled, so a
    // message queued behind another cannot slip in between its awaits.
    delivery = delivery.then(() => new Promise<void>((next) => setTimeout(next, 0))).then(() => {
      try {
        Promise.resolve(handlers.get(channel)!({ sender: {} }, ...payload))
          .then((result) => resolve(structuredClone(result)), fail)
      } catch (error) {
        fail(error)
      }
    })
  })
  const store = loadPreloadMissionStore(invoke)

  const runtime = await startParticipantRuntime({
    participantStore: store as never,
    applyRuntime: applyParticipantRuntime,
    readCatalogueSource: () => useParticipantStore.getState().catalogueSource,
    readCatalogueConnection: () => useParticipantStore.getState().catalogueConnection,
  } as never)
  useParticipantStore.setState({ controller: runtime })
  const connect = (connection: typeof SERVER_A) => registerParticipantCatalogueSource(async () => null, connection)
  connect(SERVER_A)

  const missionRuntime = await startMissionRuntime({ missionStore: store, applyRuntime: applyMissionRuntime })
  let releaseNameCheck: () => void = () => undefined
  let nameCheck: Promise<void> = Promise.resolve()
  useMissionStore.setState({
    controller: {
      ...missionRuntime,
      hasMissionNameConflict: async (name: string) => {
        await nameCheck
        return missionRuntime.hasMissionNameConflict(name)
      },
    },
  })

  let model: MissionControlViewModel | null = null
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => {
    root?.render(React.createElement(React.Fragment, null,
      React.createElement(ParticipantControlsSection, { phase: 'idle' }),
      React.createElement(ModelProbe, { onModel: (next) => { model = next } })))
  })
  act(() => model!.setMissionName('Start Click Mission'))

  const box = (picker: string, label: string) =>
    [...host!.querySelectorAll<HTMLInputElement>(`[data-testid="${picker}"] input[type="checkbox"]`)]
      .find((candidate) => candidate.closest('label')?.textContent?.includes(label))
  /** Lets every queued message, store call and render finish. */
  const settle = async (): Promise<void> => {
    await act(async () => {
      for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  return {
    runtime,
    /** The main-process store, read directly to check what was saved. */
    saved: realStore as unknown as Required<MissionStore>,
    startWrite,
    participantRead,
    connect,
    /** Holds the Start request, and every message sent after it, on its way to the main process. */
    holdStartRequestInTransit: () => { holdBeforeChannel = channels.createMission! },
    startRequestInTransit: () => transit.waiting(),
    releaseTransit: () => transit.release(),
    /**
     * The tracking server answers a device read: the main-process proxy sees
     * the reply first, then the renderer accepts it as the roster.
     */
    deliverDevices: async (connection: typeof SERVER_A, devices: readonly ReturnType<typeof radio>[], readStartedAt: number): Promise<void> => {
      rosterObserver.observe(
        { method: 'GET', url: `${connection.serverUrl}/api/devices` },
        { status: 200, body: JSON.stringify(devices.map((device) => ({ id: Number(device.device_id), name: device.name, groupId: device.group_id === null ? 0 : Number(device.group_id) }))) },
      )
      await runtime.applyRoster(devices, new Date().toISOString(), { complete: true, readStartedAt })
    },
    /** Makes the coverage notification that follows a saved Start fail. */
    failCoverageNotification: () => { coverageNotificationFails = true },
    settle,
    holdNameCheck: () => { nameCheck = new Promise<void>((resolve) => { releaseNameCheck = resolve }) },
    releaseNameCheck: () => releaseNameCheck(),
    /** Presses Start; the returned promise settles when the handler has finished. */
    pressStart: (): Promise<void> => {
      let started!: Promise<void>
      act(() => { started = model!.startMission() })
      return started
    },
    startError: () => model!.startError,
    groupBox: (label: string) => box('participant-group-picker', label),
    deviceBox: (label: string) => box('participant-device-picker', label),
    text: () => host!.textContent ?? '',
    unmount: () => { act(() => root?.unmount()); root = null },
    /** What one saved mission holds, in the terms the reviews used. */
    savedMission: async (missionId: string) => ({
      participants: (await realStore.listMissionParticipants!(missionId as never) as readonly { kind: string; team_name: string | null; traccar_device_id: string | null }[])
        .map((participant) => `${participant.kind}:${participant.team_name ?? participant.traccar_device_id}`),
      historyCheckpoints: (await realStore.listParticipantBackfillCheckpoints!(missionId as never) as readonly { traccar_device_id: string }[])
        .map((checkpoint) => checkpoint.traccar_device_id).sort(),
      membership: (await realStore.listGroupMembershipEvents!(missionId as never) as readonly { traccar_device_id: string; change: string }[])
        .map((event) => `${event.traccar_device_id}:${event.change}`),
    }),
  }
}

/** Reads the mission-store channel map from the real main-process source. */
function readMissionStoreChannels(): Record<string, string> {
  const source = readFileSync('electron/main.cjs', 'utf8')
  const start = source.indexOf('const MISSION_STORE_CHANNELS = ')
  const end = source.indexOf('\n}', start)
  const block = source.slice(source.indexOf('{', start), end + 2)
  return Object.fromEntries([...block.matchAll(/^\s*(\w+): '([^']+)',?$/gmu)].map((match) => [match[1]!, match[2]!]))
}

/** Runs the real preload and returns the mission store it exposes to the renderer. */
function loadPreloadMissionStore(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>): MissionStore {
  let bridge: { readonly missionStore: MissionStore } | undefined
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    process: { platform: 'linux' },
    TextEncoder,
    require: (specifier: string) => {
      if (specifier !== 'electron') throw new Error(`Unexpected preload require: ${specifier}`)
      return {
        contextBridge: { exposeInMainWorld: (_name: string, exposed: { readonly missionStore: MissionStore }) => { bridge = exposed } },
        ipcRenderer: {
          invoke,
          sendSync: () => ({ ok: true }),
          on: () => undefined,
          removeListener: () => undefined,
          send: () => undefined,
        },
      }
    },
    window: { addEventListener: () => undefined },
  })
  if (bridge === undefined) throw new Error('The preload exposed no bridge.')
  return bridge.missionStore
}

/** Exposes the real Start handler's model after each render. */
function ModelProbe({ onModel }: { readonly onModel: (model: MissionControlViewModel) => void }): null {
  const model = useMissionControlViewModel()
  useEffect(() => { onModel(model) })
  return null
}
