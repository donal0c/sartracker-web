import { EventEmitter, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import Module, { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { bootstrapAppRuntime } from '../../src/features/runtime/bootstrap-app-runtime'
import { installAppRuntimeTeardown } from '../../src/features/runtime/install-app-runtime-teardown'
import { createSettingsDraft, DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import { createElectronArchiveReviewSource } from '../../src/infrastructure/archive-review/electron-archive-review-source'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof import('better-sqlite3')
const originalLoad = Module._load
const SLOW = { timeout: 15_000, interval: 25 }

/** The parts of the preload bridge this test drives. */
type Bridge = {
  readonly saveAppSettings: (input: unknown) => Promise<unknown>
  readonly traccarHttpRequest: (input: unknown) => Promise<unknown>
  readonly missionStore: Readonly<Record<string, (...args: unknown[]) => Promise<unknown>>>
  readonly archiveReview: {
    readonly open: (input: unknown) => Promise<Parameters<typeof createElectronArchiveReviewSource>[0]>
    readonly close: (input: unknown) => Promise<unknown>
  }
}

/**
 * Joins the real main process, teardown handshake, mission store, preload and
 * renderer runtime in one process. Only Electron's own objects are stand-ins,
 * and every message between the two sides is cloned as Electron does.
 */
describe('a failed quit across the real main, store, preload and renderer runtime [audit B1]', () => {
  let userDataPath: string
  let server: Server
  let positionRequests: number
  const listeners = {
    uncaughtException: process.listeners('uncaughtException'),
    unhandledRejection: process.listeners('unhandledRejection'),
  }

  beforeEach(async () => {
    userDataPath = mkdtempSync(path.join(os.tmpdir(), 'sartracker-stopped-integration-'))
    positionRequests = 0
    server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const time = new Date().toISOString()
      if (request.url === '/api/devices') {
        return response.end(JSON.stringify([{ id: 1, name: 'Test', uniqueId: 'test-1', lastUpdate: time, status: 'online' }]))
      }
      if (request.url === '/api/positions') {
        positionRequests += 1
        return response.end(JSON.stringify([{
          id: positionRequests, deviceId: 1, latitude: 52, longitude: -9, fixTime: time, serverTime: time, deviceTime: time, valid: true,
        }]))
      }
      return response.end('[]')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })

  afterEach(async () => {
    Module._load = originalLoad
    delete require.cache[require.resolve('../../electron/main.cjs')]
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    for (const name of ['uncaughtException', 'unhandledRejection'] as const) {
      for (const listener of process.listeners(name)) {
        if (!(listeners[name] as unknown[]).includes(listener)) process.removeListener(name, listener as () => void)
      }
    }
    server.closeAllConnections()
    server.close()
    useTrackingStore.setState(useTrackingStore.getInitialState(), true)
    useParticipantStore.setState(useParticipantStore.getInitialState(), true)
    useMissionStore.setState(useMissionStore.getInitialState(), true)
    rmSync(userDataPath, { force: true, recursive: true })
  })

  /** Starts main with one coverage worker that fails, rather than stopping cleanly, when told to stop. */
  async function start(options: { readonly failArchiveCloseOnCall?: number } = {}) {
    const window = createWindow()
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
    const ipcMain = Object.assign(new EventEmitter(), {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => { handlers.set(channel, handler) },
    })
    // The preload cannot run before main does, so the page's first signal is sent for it.
    window.loadURL.mockImplementation(async () => { ipcMain.emit('sartracker:renderer-mounted', { sender: window.webContents }) })
    const app = Object.assign(new EventEmitter(), {
      commandLine: { appendSwitch: vi.fn() }, exit: vi.fn(), quit: vi.fn(), relaunch: vi.fn(), setPath: vi.fn(),
      getPath: () => userDataPath, getVersion: () => '0.1.0-test', isReady: () => true,
      requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    })
    const showErrorBox = vi.fn()
    const electron = {
      app, ipcMain,
      BrowserWindow: Object.assign(vi.fn(function BrowserWindow() { return window }), {
        getAllWindows: () => [window], fromWebContents: () => window, getFocusedWindow: () => window,
      }),
      crashReporter: { start: vi.fn() },
      dialog: { showErrorBox, showMessageBox: vi.fn(async () => ({ response: 0 })) },
      safeStorage: {
        decryptString: (value: Buffer) => value.toString('utf8'), encryptString: (value: string) => Buffer.from(value),
        getSelectedStorageBackend: () => 'gnome_libsecret', isEncryptionAvailable: () => true,
      },
      session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() } } },
      shell: { openExternal: vi.fn(), openPath: vi.fn() },
      utilityProcess: { fork: vi.fn() },
    }
    const claimStarted = vi.fn()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electron
      const loaded = originalLoad(request, parent, isMain)
      if (request === './archive-review-sessions.cjs') {
        return {
          ...loaded,
          createArchiveReviewSessionManager: (input: object) => {
            const manager = loaded.createArchiveReviewSessionManager(input)
            let calls = 0
            return {
              ...manager,
              closeForSender: async (...args: unknown[]) => {
                calls += 1
                if (calls === options.failArchiveCloseOnCall) throw new Error('review files could not be cleared')
                return manager.closeForSender(...args)
              },
            }
          },
        }
      }
      if (request !== './mission-store.cjs') return loaded
      return {
        ...loaded,
        createElectronMissionStore: (options: object) => loaded.createElectronMissionStore({
          ...options,
          runCoverageQueryInWorker: ({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
            claimStarted()
            signal.addEventListener('abort', () => reject(new Error('coverage worker failed while stopping')))
          }),
        }),
      }
    }) as typeof Module._load
    require('../../electron/main.cjs')

    const sender = {
      sender: window.webContents,
      senderFrame: { url: pathToFileURL(path.resolve('dist/index.html')).href },
    }
    const ipcRenderer = new EventEmitter()
    window.webContents.send.mockImplementation((channel: string, input: unknown) => {
      const message = structuredClone(input)
      queueMicrotask(() => ipcRenderer.emit(channel, {}, message))
    })
    let bridge: Bridge | undefined
    runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
      process: { platform: process.platform },
      TextEncoder,
      window: { addEventListener: vi.fn() },
      require: () => ({
        contextBridge: { exposeInMainWorld: (_name: string, exposed: Bridge) => { bridge = exposed } },
        ipcRenderer: Object.assign(ipcRenderer, {
          invoke: async (channel: string, ...args: unknown[]) => {
            const handler = handlers.get(channel)
            if (handler === undefined) throw new Error(`No handler registered for ${channel}`)
            return structuredClone(await handler(sender, ...structuredClone(args)))
          },
          send: (channel: string, input: unknown) => { ipcMain.emit(channel, sender, structuredClone(input)) },
          sendSync: (channel: string, input: unknown) => {
            const event = { ...sender, returnValue: undefined }
            ipcMain.emit(channel, event, structuredClone(input))
            return structuredClone(event.returnValue)
          },
        }),
      }),
    })
    await vi.waitFor(() => expect(app.listenerCount('before-quit')).toBeGreaterThan(0), SLOW)
    vi.stubGlobal('sartrackerElectron', bridge!)
    return { app, bridge: bridge!, claimStarted, showErrorBox, window }
  }

  it('shows tracking stopped, refuses changes, ages positions and completes on retry', async () => {
    const { app, bridge, claimStarted, showErrorBox } = await start()
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing local test port.')
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    await bridge.saveAppSettings({
      ...draft,
      missionDefaults: { ...draft.missionDefaults, autoRefreshIntervalSeconds: 5 },
      dataSource: {
        ...draft.dataSource, providerType: 'traccar_http', baseUrl: `http://127.0.0.1:${address.port}`,
        authMode: 'bearer', autoConnect: true, secretInput: 'synthetic',
      },
    })
    const bootstrapPromise = bootstrapAppRuntime()
    const uninstall = installAppRuntimeTeardown({ bootstrapPromise })
    await bootstrapPromise
    // The same steps as the Start button, with one device chosen.
    const participants = useParticipantStore.getState().controller!
    await vi.waitFor(() => expect(useParticipantStore.getState().availableDevices).toHaveLength(1), SLOW)
    participants.toggleDraftDevice('1')
    const choice = participants.takeDraftSnapshot()
    const finishStart = participants.beginStart(choice)
    const mission = await useMissionStore.getState().controller!.startMission({ name: 'Held quit' })
    await participants.selectInitialParticipants(mission.id, 'Tester', choice)
    finishStart()
    await vi.waitFor(() => {
      expect(useTrackingStore.getState().status.mode).toBe('online')
      expect(useTrackingStore.getState().snapshot.positions).toHaveLength(1)
    }, SLOW)
    const missionId = mission.id
    const claim = bridge.missionStore.readCoverageClaim({ missionId, selectedKeys: [] }, 'claim-1')
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(claimStarted).toHaveBeenCalledOnce(), SLOW)

    // The page's own ageing clock, so five minutes can pass below.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.now() })
    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(showErrorBox).toHaveBeenCalledOnce(), SLOW)
    // The store's own shutdown rejected with its own task's failure.
    expect(String(await claim)).toMatch(/Coverage history worker failed/u)
    expect(showErrorBox.mock.calls[0]![1]).toMatch(/^TRACKING HAS STOPPED/u)
    expect(showErrorBox.mock.calls[0]![1]).toMatch(/Mission storage did not shut down cleanly/u)
    expect(app.exit).not.toHaveBeenCalled()

    // The renderer says so, keeps the last position, and lets it go out of date.
    const stopped = useTrackingStore.getState()
    expect(stopped.status).toMatchObject({ mode: 'offline' })
    expect(stopped.status.warningCodes).toContain('tracking_stopped')
    expect(stopped.snapshot.positions).toMatchObject([{ device_cache_stale: false }])
    vi.advanceTimersByTime(6 * 60_000)
    expect(useTrackingStore.getState().snapshot.positions).toMatchObject([{ device_cache_stale: true }])
    vi.useRealTimers()
    const polled = positionRequests
    await expect(bridge.traccarHttpRequest({
      url: `http://127.0.0.1:${address.port}/api/positions`, method: 'GET', headers: {}, timeoutMs: 1000,
    })).rejects.toThrow(/Tracking has stopped/u)
    expect(positionRequests).toBe(polled)

    // Nothing the operator does here is taken as saved.
    await expect(useMissionStore.getState().controller!.pauseMission()).rejects.toThrow(/Not saved: SAR Tracker is closing/u)
    await expect(useMissionStore.getState().controller!.startMission({ name: 'Second' })).rejects.toThrow(/Tracking has stopped/u)
    await expect(bridge.missionStore.getMission(missionId)).resolves.toMatchObject({ status: 'active' })

    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0), SLOW)
    expect(showErrorBox).toHaveBeenCalledOnce()
    expect(existsSync(path.join(userDataPath, 'logs', 'runtime.log'))).toBe(true)
    uninstall()
  }, 40_000)

  it('keeps a real Archive Review audited after its quit failed, with one closing record', async () => {
    const { app, bridge, claimStarted, showErrorBox } = await start()
    const bootstrapPromise = bootstrapAppRuntime()
    const uninstall = installAppRuntimeTeardown({ bootstrapPromise })
    await bootstrapPromise
    const mission = await bridge.missionStore.createMission({ name: 'Reviewed' }) as { id: string }
    await bridge.missionStore.finishMission(mission.id)
    const secret = 'Four calm words 2026!'
    const issued = await bridge.missionStore.issueMissionArchiveRecoveryCode(mission.id) as { operationId: string; recoveryCode: string }
    const { archive } = await bridge.missionStore.finalizeMission(mission.id, {
      operationId: issued.operationId, passphrase: secret, recoveryCode: issued.recoveryCode,
    }) as { archive: { id: string } }
    const session = await bridge.archiveReview.open({
      operationId: randomUUID(), archiveId: archive.id, containerVersion: 2, slotType: 'passphrase', secret,
    })
    const review = createElectronArchiveReviewSource(session) as unknown as Record<string, unknown>
    const claim = bridge.missionStore.readCoverageClaim({ missionId: mission.id, selectedKeys: [] }, 'claim-1')
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(claimStarted).toHaveBeenCalledOnce(), SLOW)

    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(showErrorBox).toHaveBeenCalledOnce(), SLOW)
    expect(String(await claim)).toMatch(/Coverage history worker failed/u)
    expect(showErrorBox.mock.calls[0]![1]).toMatch(/Mission storage did not shut down cleanly/u)

    // The review is still on screen, so a change tried there is refused and recorded.
    expect(() => review.upsertMarker).toThrow(/Archive review is read-only/u)
    await expect(bridge.archiveReview.close({ sessionId: session.sessionId })).resolves.toBe(true)
    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0), SLOW)
    uninstall()

    const database = new Database(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    const events = database.prepare(
      "SELECT event_type, details_json FROM mission_events WHERE event_type LIKE 'mission_archive_review_%' ORDER BY rowid",
    ).all() as { event_type: string; details_json: string }[]
    database.close()
    expect(events.map((event) => event.event_type).sort()).toEqual([
      'mission_archive_review_closed', 'mission_archive_review_mutation_denied', 'mission_archive_review_opened',
    ])
    expect(events.find((event) => event.event_type.endsWith('denied'))?.details_json).toContain('upsertMarker')
  }, 60_000)

  it('keeps the backup matching the main record after a close that failed once tracking had stopped [DON-463]', async () => {
    // The second Archive Review sweep runs after the page has drained.
    const { app, bridge, showErrorBox, window } = await start({ failArchiveCloseOnCall: 2 })
    const bootstrapPromise = bootstrapAppRuntime()
    const uninstall = installAppRuntimeTeardown({ bootstrapPromise })
    await bootstrapPromise
    const controller = useMissionStore.getState().controller!
    const mission = await controller.startMission({ name: 'Failed close' })
    await useParticipantStore.getState().controller!.refreshMission(mission.id)
    const statusIn = (file: string) => {
      const database = new Database(path.join(userDataPath, file), { readonly: true })
      try {
        return (database.prepare('SELECT status FROM missions WHERE id = ?').get(mission.id) as { status: string }).status
      } finally {
        database.close()
      }
    }
    expect(statusIn('mission-store.backup.sqlite')).toBe('active')

    window.emit('close', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(showErrorBox).toHaveBeenCalledOnce(), SLOW)
    expect(showErrorBox.mock.calls[0]![1]).toMatch(/^TRACKING HAS STOPPED/u)

    await controller.pauseMission()
    expect(statusIn('mission-store.backup.sqlite')).toBe('paused')
    await controller.finishMission()
    await expect(bridge.missionStore.getMission(mission.id)).resolves.toMatchObject({ status: 'finished' })
    expect(statusIn('mission-store.backup.sqlite')).toBe('finished')

    app.emit('before-quit', { preventDefault: vi.fn() })
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0), SLOW)
    uninstall()
  }, 40_000)

  /** One application window whose page never really loads. */
  function createWindow() {
    const webContents = Object.assign(new EventEmitter(), {
      id: 1, getURL: () => '', insertCSS: vi.fn(async () => 'style'), isDestroyed: () => false,
      reload: vi.fn(), stop: vi.fn(), send: vi.fn(), setWindowOpenHandler: vi.fn(),
    })
    return Object.assign(new EventEmitter(), {
      webContents, close: vi.fn(), destroy: vi.fn(), focus: vi.fn(),
      isDestroyed: () => false, isMinimized: () => false, loadURL: vi.fn(async () => undefined), show: vi.fn(),
    })
  }
})
