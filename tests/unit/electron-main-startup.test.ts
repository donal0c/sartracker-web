import Module from 'node:module'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import { createPollingManager } from '../../src/features/tracking/polling-manager'
import { createTraccarClient } from '../../src/features/tracking/traccar-client'
import { createElectronTraccarFetch } from '../../src/infrastructure/traccar-http/electron-traccar-fetch'

const require = createRequire(import.meta.url)
const originalLoad = Module._load
const originalPlatform = process.platform
const originalProcessListeners = {
  uncaughtException: new Set(process.listeners('uncaughtException')),
  unhandledRejection: new Set(process.listeners('unhandledRejection')),
}
let testUserDataPathSequence = 0
let testUserDataPath = createTestUserDataPath()
let startupProcessExit: ReturnType<typeof vi.spyOn>
let originalElectronVersion: PropertyDescriptor | undefined

describe('Electron main startup', () => {
  beforeEach(() => {
    originalElectronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron')
    startupProcessExit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    settleErrorReportingReadsImmediately()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    Module._load = originalLoad
    if (originalElectronVersion === undefined) {
      Reflect.deleteProperty(process.versions, 'electron')
    } else {
      Object.defineProperty(process.versions, 'electron', originalElectronVersion)
    }
    vi.useRealTimers()
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
    })
    vi.restoreAllMocks()
    removeTestProcessListeners('uncaughtException')
    removeTestProcessListeners('unhandledRejection')
    rmSync(testUserDataPath, { force: true, recursive: true })
    testUserDataPath = createTestUserDataPath()
    delete process.env.SARTRACKER_ELECTRON_BLOCK_NETWORK
    delete process.env.ELECTRON_RENDERER_URL
    delete require.cache[require.resolve('../../electron/main.cjs')]
  })

  it('selects GNOME libsecret before Electron safeStorage initializes on Linux', () => {
    Object.defineProperty(process, 'platform', {
      value: 'linux',
    })
    const appendSwitch = vi.fn()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return createElectronMock(appendSwitch)
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    expect(appendSwitch).toHaveBeenCalledWith('password-store', 'gnome-libsecret')
  })

  it('applies the remembered software-rendering choice before Electron is ready [DON-288]', () => {
    mkdirSync(testUserDataPath, { recursive: true })
    writeFileSync(
      path.join(testUserDataPath, 'gpu-rendering-preference.json'),
      JSON.stringify({ version: 1, softwareRendering: true, chosenAt: '2026-10-01T12:00:00.000Z' }),
    )
    const appendSwitch = vi.fn()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return createElectronMock(appendSwitch)
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    expect(appendSwitch).toHaveBeenCalledWith('ignore-gpu-blocklist')
  })

  it('leaves the GPU blocklist in force when software rendering was never chosen [DON-288]', () => {
    const appendSwitch = vi.fn()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return createElectronMock(appendSwitch)
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    expect(appendSwitch).not.toHaveBeenCalledWith('ignore-gpu-blocklist')
  })

  it('installs the opt-in network block for packaged offline validation', async () => {
    process.env.SARTRACKER_ELECTRON_BLOCK_NETWORK = '1'
    const session = {
      defaultSession: {
        webRequest: {
          onBeforeRequest: vi.fn(),
        },
      },
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return createElectronMock(vi.fn(), session, true)
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(
      session.defaultSession.webRequest.onBeforeRequest,
    ).toHaveBeenCalled())

    expect(session.defaultSession.webRequest.onBeforeRequest).toHaveBeenCalledWith(
      { urls: ['http://*/*', 'https://*/*'] },
      expect.any(Function),
    )
    const handler = session.defaultSession.webRequest.onBeforeRequest.mock.calls[0][1]
    const callback = vi.fn()
    handler({ url: 'https://tile.openstreetmap.org/1/1/1.png' }, callback)
    expect(callback).toHaveBeenCalledWith({ cancel: true })
  })

  it('injects a cwd-bound Electron utility-process factory into the mission store', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const utility = { pid: 42 }
    electronMock.utilityProcess.fork.mockReturnValue(utility)
    let missionStoreInput: Record<string, unknown> | undefined
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './mission-store.cjs') {
        return {
          createElectronMissionStore: vi.fn((input: Record<string, unknown>) => {
            missionStoreInput = input
            throw new Error('stop after archive correction utility injection')
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(missionStoreInput).toBeDefined())
    const createUtilityProcess = missionStoreInput?.createArchiveCorrectionUtilityProcess as
      ((input: Readonly<Record<string, string>>) => unknown)

    expect(createUtilityProcess({
      modulePath: '/app/electron/archive-correction-worker.cjs',
      cwd: '/profile/database',
      serviceName: 'SAR Tracker archive correction',
    })).toBe(utility)
    expect(electronMock.utilityProcess.fork).toHaveBeenCalledWith(
      '/app/electron/archive-correction-worker.cjs',
      [],
      {
        cwd: '/profile/database',
        serviceName: 'SAR Tracker archive correction',
        stdio: 'ignore',
        allowLoadingUnsignedLibraries: false,
      },
    )
  })

  it('warns about a diagnostic gap and replaces that notice if logging stops again', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    const electron = createElectronMock(vi.fn(), undefined, true)
    const factory = vi.fn(require('../../electron/startup-evidence-service.cjs').createStartupEvidenceService)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electron
      if (request === './startup-evidence-service.cjs') return { createStartupEvidenceService: factory }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electron.BrowserWindow).toHaveBeenCalledOnce())
    const { onInterruption } = factory.mock.calls[0][0] as { onInterruption: (status: string) => void }
    electron.dialog.showMessageBox.mockImplementationOnce(() => new Promise<never>(() => {}))
    void onInterruption('recovered')
    const notice = () => electron.dialog.showMessageBox.mock.calls.at(-1)?.at(-1) as {
      signal: AbortSignal; message: string; detail: string
    }
    const first = notice()
    expect(first.message).toContain('resumed')
    expect(first.detail).toContain('may be missing')
    void onInterruption('unavailable')
    expect(first.signal.aborted).toBe(true)
    expect(notice().message).toContain('unavailable')
    expect(notice().detail).toContain('safe')
    expect(electron.app.exit).not.toHaveBeenCalled()
  })

  it.each(['absent', 'hidden', 'minimised', 'destroyed', 'visible', 'dialog failed'])(
    'keeps the macOS warning asynchronous when the owner is %s',
    async (state) => {
      Object.defineProperty(process, 'platform', { value: 'darwin' })
      process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
      const owner = {
        isDestroyed: () => state === 'destroyed',
        isVisible: () => state !== 'hidden',
        isMinimized: () => state === 'minimised',
      }
      const electron = createElectronMock(vi.fn(), undefined, true)
      const show = vi.fn()
      const close = vi.fn()
      const once = vi.fn()
      const Notification = vi.fn(function () { return { show, close, once } })
      const factory = vi.fn(require('../../electron/startup-evidence-service.cjs').createStartupEvidenceService)
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return { ...electron, Notification }
        if (request === './startup-evidence-service.cjs') return { createStartupEvidenceService: factory }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      await vi.waitFor(() => expect(electron.BrowserWindow).toHaveBeenCalledOnce())
      electron.BrowserWindow.getAllWindows.mockReturnValue(state === 'absent' ? [] : [owner])
      if (state === 'dialog failed') electron.dialog.showMessageBox.mockRejectedValueOnce(new Error('private'))
      const { onInterruption } = factory.mock.calls[0][0] as { onInterruption: (status: string) => Promise<void> }
      await onInterruption('recovered')
      if (state === 'visible' || state === 'dialog failed') {
        expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(owner, expect.objectContaining({
          message: 'Diagnostic logging resumed', signal: expect.any(AbortSignal),
        }))
      } else {
        expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
      }
      if (state === 'visible') {
        expect(show).not.toHaveBeenCalled()
      } else {
        expect(show).toHaveBeenCalledOnce()
        expect(Notification).toHaveBeenCalledWith(expect.objectContaining({ title: 'Diagnostic logging resumed' }))
        await onInterruption('unavailable')
        expect(close).toHaveBeenCalledOnce()
        if (state === 'absent') {
          // A delayed OS dismissal for the first notice cannot clear the second.
          once.mock.calls[0][1]()
          await onInterruption('unavailable')
          expect(close).toHaveBeenCalledTimes(2)
        }
      }
    },
  )

  it.each(['quit', 'failed quit', 'fatal fault', 'startup failure'])(
    'cancels the diagnostic notice and suppresses further notices and restarts on %s',
    async (trigger) => {
      Object.defineProperty(process, 'platform', { value: 'linux' })
      process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
      const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
      let rejectLoad!: (error: Error) => void
      const load = vi.fn(() => trigger === 'startup failure'
        ? new Promise<never>((_, reject) => { rejectLoad = reject })
        : Promise.resolve())
      const electron = createElectronMock(vi.fn(), undefined, true, [], load)
      const teardown = rendererTeardownCoordinatorStub()
      if (trigger === 'failed quit') teardown.ensureUnexpectedRendererLossFenced.mockRejectedValue(new Error('failed'))
      let hooks!: { canRestart: () => boolean; onInterruption: (status: string) => Promise<void> }
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electron
        if (request === './startup-evidence-service.cjs') {
          return { createStartupEvidenceService: (options: typeof hooks) => {
            hooks = options
            return { ...createInMemoryStartupLogs(), ready: Promise.resolve(), close: vi.fn(), terminate: vi.fn() }
          } }
        }
        if (request === './renderer-teardown-coordinator.cjs') {
          return { createRendererTeardownCoordinator: () => teardown }
        }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
      expect(hooks.canRestart()).toBe(true)
      electron.dialog.showMessageBox.mockImplementationOnce(() => new Promise<never>(() => {}))
      void hooks.onInterruption('recovered')
      const notice = electron.dialog.showMessageBox.mock.calls.at(-1)?.at(-1) as { signal: AbortSignal }
      expect(notice.signal.aborted).toBe(false)
      if (trigger === 'startup failure') {
        rejectLoad(new Error('renderer unavailable'))
        await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))
      } else if (trigger === 'fatal fault') {
        const handleFatal = await findFatalHandler(processOn, 'uncaughtException')
        handleFatal(new Error('synthetic fault'))
      } else {
        const quit = electron.app.on.mock.calls.find(([event]) => event === 'before-quit')?.[1]
        quit({ preventDefault: vi.fn() })
      }
      expect(hooks.canRestart()).toBe(false)
      expect(notice.signal.aborted).toBe(true)
      void hooks.onInterruption('unavailable')
      expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
      if (trigger === 'failed quit') {
        await vi.waitFor(() => expect(hooks.canRestart()).toBe(true))
        expect(electron.dialog.showMessageBox).toHaveBeenCalledTimes(2)
        expect(electron.dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
          message: 'Diagnostic logging is unavailable',
        }))
        expect(electron.app.exit).not.toHaveBeenCalled()
        return
      }
      if (trigger !== 'startup failure') await vi.waitFor(() => expect(electron.app.exit).toHaveBeenCalledOnce())
    },
  )

  it('keeps operational window timers active when minimized', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    expect(electronMock.BrowserWindow.mock.calls[0]?.[0].webPreferences.backgroundThrottling).toBe(false)
  })

  it.each([
    { previous: 'a clean quit', activeSession: false, expected: false },
    { previous: 'a crash or power loss', activeSession: true, expected: true },
  ])('reports $previous as the previous session, not the running one [DON-284]', async ({ activeSession, expected }) => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    const crashDir = path.join(testUserDataPath, 'crashes')
    mkdirSync(crashDir, { recursive: true })
    writeFileSync(path.join(crashDir, 'last-clean-exit'), '2026-10-01T10:00:00.000Z')
    if (activeSession) writeFileSync(path.join(crashDir, 'active-session'), '2026-10-01T11:00:00.000Z')
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const handler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:read-crash-recovery-state',
    )?.[1]
    const sender = electronMock.BrowserWindow.mock.results[0]?.value.webContents

    // This session's own start marker exists now; it must not count as a crash.
    expect(readdirSync(crashDir)).toContain('active-session')
    await expect(handler({ sender, senderFrame: { url: 'http://localhost:5173/' } }))
      .resolves.toMatchObject({ uncleanShutdown: expected })
  })

  it('rejects oversized mission creation payloads at the direct main IPC boundary', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const handler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:mission-store:create-mission',
    )?.[1]
    const sender = electronMock.BrowserWindow.mock.results[0]?.value.webContents
    expect(handler).toBeTypeOf('function')

    await expect(handler({ sender, senderFrame: { url: 'http://localhost:5173/' } }, {
      name: 'Bounded direct IPC mission',
      notes: 'x'.repeat(64 * 1024 * 1024),
    })).rejects.toThrow(/notes|invalid|bound/iu)
    await expect(handler({ sender, senderFrame: { url: 'http://localhost:5173/' } }, {
      name: 'Bounded direct IPC mission', first_day: 'é'.repeat(121),
    })).rejects.toThrow(/search day/iu)
    for (const fields of [{ notes: 'hidden\u0000control' }, { start_time: '2026-09-09\u0000' }]) {
      await expect(handler({ sender, senderFrame: { url: 'http://localhost:5173/' } }, {
        name: 'Control check', ...fields,
      })).rejects.toThrow(/notes|start time|invalid/iu)
    }
  })

  it('denies unexpected navigation and renderer-opened windows [DON-236]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(1)
    })

    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    expect(createdWindow.webContents.on).toHaveBeenCalledWith('will-navigate', expect.any(Function))
    expect(createdWindow.webContents.setWindowOpenHandler).toHaveBeenCalledWith(expect.any(Function))

    const navigationHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-navigate',
    )?.[1]
    const navigationEvent = { preventDefault: vi.fn() }
    navigationHandler(navigationEvent, 'https://evil.example/')
    expect(navigationEvent.preventDefault).toHaveBeenCalledTimes(1)

    const openHandler = createdWindow.webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(openHandler({ url: 'https://evil.example/' })).toEqual({ action: 'deny' })
  })

  const manualUrl = pathToFileURL(path.resolve('dist/manual/index.html')).href

  /** Exercise the map's real new-window guard with a controlled native window boundary. */
  async function startWithHelp(loadManual = async () => {}) {
    const load = vi.fn(() => loadManual()).mockResolvedValueOnce(undefined)
    const electron = createElectronMock(vi.fn(), undefined, true, [], load)
    const callbacks: Record<string, (...args: unknown[]) => unknown> = {}
    const factories = new Map([
      ['./mission-store.cjs', 'createElectronMissionStore'],
      ['./official-map-proxy.cjs', 'createElectronOfficialMapProxy'],
      ['./file-system.cjs', 'createElectronFileSystem'],
    ])
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electron
      const original = originalLoad(request, parent, isMain)
      const factory = factories.get(request)
      if (!factory || parent?.filename !== require.resolve('../../electron/main.cjs')) return original
      return {
        ...original,
        [factory](options: typeof callbacks) {
          for (const key of ['getBrowserWindow', 'onCoverageChanged', 'onCoverageRendererFailed', 'onPackagesChanged']) {
            if (options[key]) callbacks[key] = options[key]
          }
          return original[factory](options)
        },
      }
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electron.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function)))
    const map = electron.BrowserWindow.mock.results[0]?.value
    const open = map.webContents.setWindowOpenHandler.mock.calls[0][0]
    return { electron, map, open, callbacks }
  }

  it('opens only the bundled Help in a reusable isolated reader and closes it with the map [DON-442]', async () => {
    const { electron, map, open } = await startWithHelp()
    for (const url of [manualUrl + '?x', manualUrl + '#gpx', manualUrl + '.bak',
      'https://example.org/manual/index.html', 'file:///manual/index.html']) {
      expect(open({ url })).toEqual({ action: 'deny' })
    }
    expect(electron.BrowserWindow).toHaveBeenCalledOnce()
    expect(open({ url: manualUrl, features: 'nodeIntegration=yes' })).toEqual({ action: 'deny' })
    open({ url: manualUrl })
    await vi.waitFor(() => expect(electron.BrowserWindow).toHaveBeenCalledTimes(2))
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    const options = electron.BrowserWindow.mock.calls[1]?.[0]
    expect(options).toMatchObject({
      show: false,
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, partition: 'operator-manual',
      },
    })
    expect(options?.webPreferences).not.toHaveProperty('preload')
    expect(reader.loadURL).toHaveBeenCalledWith(manualUrl)
    expect(reader.webContents.setWindowOpenHandler.mock.calls[0][0]({ url: manualUrl })).toEqual({ action: 'deny' })
    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      const event = { preventDefault: vi.fn() }
      reader.webContents.on.mock.calls.find(([key]) => key === name)[1](event, 'https://example.org/')
      expect(event.preventDefault).toHaveBeenCalledOnce()
    }
    open({ url: manualUrl })
    expect(reader.focus).toHaveBeenCalledOnce()
    expect(map.loadURL).toHaveBeenCalledOnce()
    expect(map.webContents.send).not.toHaveBeenCalled()
    map.destroy()
    expect(reader.destroy).toHaveBeenCalledOnce()
  })

  it('keeps escaped install paths exact and makes web links inert only in Help [DON-442]', async () => {
    const base = pathToFileURL(path.resolve('SAR Team #1 50%/dist/index.html'))
    process.env.ELECTRON_RENDERER_URL = base.href
    const { electron, open } = await startWithHelp()
    open({ url: new URL('./manual/index.html', base).href })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    expect(reader.webContents.insertCSS).toHaveBeenCalledWith(expect.stringContaining('interactivity: inert'))
    expect(reader.webContents.insertCSS).toHaveBeenCalledWith(expect.stringContaining('online only'))
  })

  it('restores inert web links on Help reload and ignores superseded style failures [DON-442]', async () => {
    const { electron, open } = await startWithHelp()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    const contents = reader.webContents
    const reload = contents.on.mock.calls.find(([key]) => key === 'dom-ready')?.[1]
    expect(reload).toBeTypeOf('function')
    const original = contents.insertCSS.mock.calls[0][0]
    let reject!: (error: Error) => void
    contents.insertCSS.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    const previous = reload()
    const navigate = contents.on.mock.calls.find(([key]) => key === 'did-start-navigation')?.[1]
    navigate({ isMainFrame: true, isSameDocument: false })
    reject(new Error('previous document gone'))
    await previous
    await reload()
    expect(contents.insertCSS.mock.calls).toEqual([[original], [original], [original]])
    expect(reader.destroy).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    contents.insertCSS.mockRejectedValueOnce(new Error('style unavailable'))
    await reload()
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce())
    expect(reader.destroy).toHaveBeenCalledOnce()
    expect(electron.app.exit).not.toHaveBeenCalled()
  })

  it('keeps Help through aborted reloads but reports a missing document and permits retry [DON-442]', async () => {
    const { electron, open } = await startWithHelp()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    const handler = (name: string) => reader.webContents.on.mock.calls.find(([key]) => key === name)[1]
    const start = handler('did-start-navigation')
    const fail = handler('did-fail-load')
    start({ isMainFrame: true, isSameDocument: false })
    start({ isMainFrame: true, isSameDocument: false })
    fail({}, -3, '', manualUrl, true)
    await handler('dom-ready')()
    expect(reader.destroy).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(reader.webContents.insertCSS).toHaveBeenCalledTimes(2)
    fail({}, -6, 'missing document', manualUrl, true)
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce())
    expect(reader.destroy).toHaveBeenCalledOnce()
    open({ url: manualUrl })
    await vi.waitFor(() => expect(electron.BrowserWindow.mock.results[2]?.value.show).toHaveBeenCalledOnce())
  })

  it('still reports an aborted initial Help load [DON-442]', async () => {
    const { electron, open } = await startWithHelp(vi.fn().mockRejectedValueOnce(new Error('ERR_ABORTED')))
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    reader.webContents.on.mock.calls.find(([key]) => key === 'did-fail-load')[1]({}, -3, '', manualUrl, true)
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce())
    expect(reader.destroy).toHaveBeenCalledOnce()
    expect(reader.show).not.toHaveBeenCalled()
  })

  it('leaves Help out of focus, file pickers, map broadcasts and activation [DON-442]', async () => {
    const { electron, open, map, callbacks } = await startWithHelp()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    electron.BrowserWindow.getAllWindows.mockReturnValue([reader, map])
    electron.BrowserWindow.getFocusedWindow.mockReturnValue(reader)
    electron.app.on.mock.calls.find(([key]) => key === 'second-instance')?.[1]()
    expect(map.focus).toHaveBeenCalledOnce()
    expect(reader.focus).not.toHaveBeenCalled()
    expect(callbacks.getBrowserWindow()).toBe(map)
    callbacks.onCoverageChanged('test', 1)
    callbacks.onCoverageRendererFailed({})
    callbacks.onPackagesChanged()
    expect(map.webContents.send).toHaveBeenCalledTimes(3)
    expect(reader.webContents.send).not.toHaveBeenCalled()
    electron.BrowserWindow.getAllWindows.mockReturnValue([reader])
    await electron.app.on.mock.calls.find(([key]) => key === 'activate')?.[1]()
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(3)
  })

  it('closes Help with the crashed map and allows Help on the replacement [DON-442]', async () => {
    const { electron, open, map } = await startWithHelp()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    map.webContents.on.mock.calls.find(([key]) => key === 'render-process-gone')[1]({}, { reason: 'crashed' })
    expect(reader.destroy).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(electron.BrowserWindow).toHaveBeenCalledTimes(3))
    const replacement = electron.BrowserWindow.mock.results[2]?.value
    replacement.webContents.setWindowOpenHandler.mock.calls[0][0]({ url: manualUrl })
    await vi.waitFor(() => expect(electron.BrowserWindow.mock.results[3]?.value.show).toHaveBeenCalledOnce())
  })

  it('ignores a clean reader exit and reports a genuine crash once, allowing retry [DON-442]', async () => {
    const { electron, open } = await startWithHelp()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    reader.webContents.on.mock.calls.find(([key]) => key === 'render-process-gone')[1]({}, { reason: 'clean-exit' })
    expect(reader.destroy).not.toHaveBeenCalled()
    reader.close()
    open({ url: manualUrl })
    const next = electron.BrowserWindow.mock.results[2]?.value
    await vi.waitFor(() => expect(next.show).toHaveBeenCalledOnce())
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
    next.webContents.on.mock.calls.find(([key]) => key === 'render-process-gone')[1]({}, { reason: 'crashed' })
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce())
    expect(next.destroy).toHaveBeenCalledOnce()
    open({ url: manualUrl })
    await vi.waitFor(() => expect(electron.BrowserWindow.mock.results[3]?.value.show).toHaveBeenCalledOnce())
  })

  it('ignores a late Help rejection and deadline when the owner closes during load [DON-442]', async () => {
    let reject!: (error: Error) => void
    const pending = new Promise<void>((_, fail) => { reject = fail })
    const { electron, open, map } = await startWithHelp(() => pending)
    vi.useFakeTimers()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    map.destroy()
    expect(reader.destroy).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(15_000)
    reject(new Error('cancelled'))
    await vi.advanceTimersByTimeAsync(0)
    expect(reader.show).not.toHaveBeenCalled()
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it.each(['throws', 'rejects'])('keeps the map alive if the Help notice %s and fallback fails [DON-442]', async (mode) => {
    let reject!: (error: Error) => void
    const pending = new Promise<void>((_, fail) => { reject = fail })
    const { electron, open, map } = await startWithHelp(() => pending)
    const failDialog = () => { throw new Error('dialog unavailable') }
    if (mode === 'throws') electron.dialog.showMessageBox.mockImplementationOnce(failDialog)
    else electron.dialog.showMessageBox.mockRejectedValueOnce(new Error('dialog unavailable'))
    electron.dialog.showErrorBox.mockImplementationOnce(failDialog)
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    const failLoad = reader.webContents.on.mock.calls.find(([key]) => key === 'did-fail-load')[1]
    failLoad({}, -6, 'missing image', manualUrl, false)
    expect(reader.destroy).not.toHaveBeenCalled()
    failLoad({}, -6, 'missing document', manualUrl, true)
    reject(new Error('missing document'))
    await vi.waitFor(() => expect(electron.dialog.showErrorBox).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(
      readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8').match(/operator_manual_failed/g),
    ).toHaveLength(1))
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(reader.destroy).toHaveBeenCalledOnce()
    expect(map.destroy).not.toHaveBeenCalled()
    expect(electron.app.exit).not.toHaveBeenCalled()
    expect(electron.app.relaunch).not.toHaveBeenCalled()
  })

  it('uses the local source manual for the development link and tolerates closing and reopening [DON-442]', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/'
    const { electron, open } = await startWithHelp()
    const url = 'http://localhost:5173/manual/index.html'
    open({ url })
    const reader = electron.BrowserWindow.mock.results[1]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    expect(reader.loadURL).toHaveBeenCalledWith(pathToFileURL(path.resolve('public/manual/index.html')).href)
    reader.close()
    open({ url })
    expect(electron.BrowserWindow).toHaveBeenCalledTimes(3)
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('discards a stalled Help load and ignores its late completion after retry [DON-442]', async () => {
    let finish!: () => void
    const stalled = new Promise<void>((resolve) => { finish = resolve })
    const { electron, open } = await startWithHelp(vi.fn().mockReturnValueOnce(stalled))
    vi.useFakeTimers()
    open({ url: manualUrl })
    const first = electron.BrowserWindow.mock.results[1]?.value
    await vi.advanceTimersByTimeAsync(15_000)
    expect(first.destroy).toHaveBeenCalledOnce()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce()
    open({ url: manualUrl })
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(first.show).not.toHaveBeenCalled()
    expect(electron.BrowserWindow.mock.results[2]?.value.show).toHaveBeenCalledOnce()
  })

  it('reports a failed Help load, allows retry and never asks Help to save a mission [DON-442]', async () => {
    const { electron, map, open } = await startWithHelp(vi.fn().mockRejectedValueOnce(new Error('missing')))
    open({ url: manualUrl })
    await vi.waitFor(() => expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(map,
      expect.objectContaining({ message: expect.stringMatching(/manual/i) })))
    const failed = electron.BrowserWindow.mock.results[1]?.value
    expect(failed.destroy).toHaveBeenCalledOnce()
    expect(failed.show).not.toHaveBeenCalled()
    open({ url: manualUrl })
    const reader = electron.BrowserWindow.mock.results[2]?.value
    await vi.waitFor(() => expect(reader.show).toHaveBeenCalledOnce())
    electron.BrowserWindow.getAllWindows.mockReturnValue([reader, map])
    electron.app.on.mock.calls.find(([name]) => name === 'before-quit')?.[1]({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(map.webContents.send).toHaveBeenCalledOnce())
    const [, request] = map.webContents.send.mock.calls[0]
    electron.ipcMain.on.mock.calls.find(([channel]) => channel === 'sartracker:app-runtime-teardown-ready')?.[1](
      { sender: map.webContents }, { requestId: request.requestId, ok: true },
    )
    await vi.waitFor(() => expect(electron.app.exit).toHaveBeenCalledWith(0))
    expect(reader.webContents.send).not.toHaveBeenCalled()
  })

  it('blocks an allowed renderer reload until the runtime drain is acknowledged', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    createdWindow.webContents.getURL.mockReturnValue('http://localhost:5173/')
    const navigationHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-navigate',
    )?.[1]
    const navigationEvent = { preventDefault: vi.fn() }

    navigationHandler(navigationEvent, 'http://localhost:5173/')

    expect(navigationEvent.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(createdWindow.webContents.send).toHaveBeenCalledOnce())
    expect(createdWindow.loadURL).toHaveBeenCalledOnce()
    const [, request] = createdWindow.webContents.send.mock.calls[0]
    const acknowledgementHandler = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:app-runtime-teardown-ready',
    )?.[1]
    acknowledgementHandler(
      { sender: createdWindow.webContents },
      { requestId: request.requestId, ok: true },
    )
    await vi.waitFor(() => expect(createdWindow.loadURL).toHaveBeenCalledTimes(2))
    expect(createdWindow.loadURL).toHaveBeenLastCalledWith('http://localhost:5173/')
  })

  it('turns an unguarded Electron reload into a drained reload', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const abandon = vi.fn(async () => undefined)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './settings-store.cjs') {
        const real = originalLoad(request, parent, isMain)
        return { createElectronSettingsStore: (options: unknown) => {
          const store = real.createElectronSettingsStore(options)
          return { ...store, mapInstaller: { ...store.mapInstaller, abandon } }
        } }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const unloadHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-prevent-unload',
    )?.[1]
    const firstUnloadEvent = { preventDefault: vi.fn() }

    unloadHandler(firstUnloadEvent)
    expect(firstUnloadEvent.preventDefault).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(createdWindow.webContents.send).toHaveBeenCalledOnce())
    const [, request] = createdWindow.webContents.send.mock.calls[0]
    const acknowledgementHandler = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:app-runtime-teardown-ready',
    )?.[1]
    acknowledgementHandler(
      { sender: createdWindow.webContents },
      { requestId: request.requestId, ok: true },
    )
    await vi.waitFor(() => expect(createdWindow.webContents.reload).toHaveBeenCalledOnce())
    expect(abandon).toHaveBeenCalledOnce()

    const permittedUnloadEvent = { preventDefault: vi.fn() }
    unloadHandler(permittedUnloadEvent)
    expect(permittedUnloadEvent.preventDefault).toHaveBeenCalledOnce()
  })

  it('revokes an unload grant when an allowed navigation replacement fails', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const sessionManager = archiveReviewSessionManagerStub()
    const rendererTeardownCoordinator = rendererTeardownCoordinatorStub()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    createdWindow.webContents.getURL.mockReturnValue('http://localhost:5173/')
    createdWindow.loadURL.mockRejectedValueOnce(new Error('replacement load failed'))
    const navigationHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-navigate',
    )?.[1]
    navigationHandler({ preventDefault: vi.fn() }, 'http://localhost:5173/')
    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalled())

    const unloadHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-prevent-unload',
    )?.[1]
    const laterUnload = { preventDefault: vi.fn() }
    unloadHandler(laterUnload)

    expect(laterUnload.preventDefault).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(rendererTeardownCoordinator.prepare).toHaveBeenCalledTimes(2))
  })

  it('revokes an unload grant when the drained Electron reload call throws', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const sessionManager = archiveReviewSessionManagerStub()
    const rendererTeardownCoordinator = rendererTeardownCoordinatorStub()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    createdWindow.webContents.reload.mockImplementationOnce(() => {
      throw new Error('reload failed')
    })
    const unloadHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-prevent-unload',
    )?.[1]
    unloadHandler({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalled())

    const laterUnload = { preventDefault: vi.fn() }
    unloadHandler(laterUnload)

    expect(laterUnload.preventDefault).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(rendererTeardownCoordinator.prepare).toHaveBeenCalledTimes(2))
  })

  it('closes sender-owned archive review plaintext before allowed navigation replacement [DON-253]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseArchiveCleanup: (() => void) | undefined
    const archiveCleanup = new Promise<void>((resolve) => {
      releaseArchiveCleanup = resolve
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      closeForSender: vi.fn(() => archiveCleanup),
    }
    const rendererTeardownCoordinator = {
      prepare: vi.fn(async () => undefined),
      markRendererUnavailable: vi.fn(async () => undefined),
      markRendererAvailable: vi.fn(async () => undefined),
      ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    createdWindow.webContents.getURL.mockReturnValue('http://localhost:5173/')
    const navigationHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-navigate',
    )?.[1]
    const navigationEvent = { preventDefault: vi.fn() }

    navigationHandler(navigationEvent, 'http://localhost:5173/')

    expect(navigationEvent.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(sessionManager.closeForSender).toHaveBeenCalledWith(1))
    expect(createdWindow.loadURL).toHaveBeenCalledOnce()
    expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledOnce()

    releaseArchiveCleanup?.()
    await vi.waitFor(() => expect(createdWindow.loadURL).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => {
      expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledTimes(2)
    })
  })

  it('blocks and reports a renderer reload when sender archive cleanup fails [DON-253]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      closeForSender: vi.fn().mockRejectedValue(Object.assign(
        new Error('archive cleanup failed'),
        { code: 'ARCHIVE_REVIEW_PLAINTEXT_CLEANUP_FAILED' },
      )),
    }
    const rendererTeardownCoordinator = {
      prepare: vi.fn(async () => undefined),
      markRendererUnavailable: vi.fn(async () => undefined),
      markRendererAvailable: vi.fn(async () => undefined),
      ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const unloadHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-prevent-unload',
    )?.[1]

    unloadHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(sessionManager.closeForSender).toHaveBeenCalledWith(1))
    await vi.waitFor(() => {
      expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
        'SAR Tracker could not close safely',
        expect.stringMatching(/decrypted archive-review working copy.*may remain/iu),
      )
    })
    expect(createdWindow.webContents.reload).not.toHaveBeenCalled()
    expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledOnce()
  })

  it('keeps a renderer-crash replacement unavailable until sender archive cleanup completes [DON-253]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseArchiveCleanup: (() => void) | undefined
    const archiveCleanup = new Promise<void>((resolve) => {
      releaseArchiveCleanup = resolve
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      closeForSender: vi.fn(() => archiveCleanup),
    }
    const rendererTeardownCoordinator = {
      prepare: vi.fn(async () => undefined),
      markRendererUnavailable: vi.fn(async () => undefined),
      markRendererAvailable: vi.fn(async () => undefined),
      ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const rendererGoneHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'render-process-gone',
    )?.[1]

    rendererGoneHandler({}, { reason: 'oom', exitCode: 137 })
    await vi.waitFor(() => expect(sessionManager.closeForSender).toHaveBeenCalledWith(1))
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const activateHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'activate',
    )?.[1]
    const activation = Promise.resolve(activateHandler())
    await Promise.resolve()

    expect(electronMock.BrowserWindow).toHaveBeenCalledOnce()
    expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledOnce()

    releaseArchiveCleanup?.()
    await activation
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
    expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledTimes(2)
  })

  it('destroys a crashed WebContents before its same-window reload can outrun archive cleanup [DON-253]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const logs = createInMemoryStartupLogs()
    let releaseArchiveCleanup: (() => void) | undefined
    const archiveCleanup = new Promise<void>((resolve) => {
      releaseArchiveCleanup = resolve
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      closeForSender: vi.fn(() => archiveCleanup),
    }
    const rendererTeardownCoordinator = rendererTeardownCoordinatorStub()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createCrashLog: () => logs.crashLog }
      }
      if (request === './runtime-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => logs.runtimeLog }
      }
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const rendererGoneHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'render-process-gone',
    )?.[1]

    rendererGoneHandler({}, { reason: 'oom', exitCode: 137 })

    expect(createdWindow.destroy).toHaveBeenCalledOnce()
    expect(createdWindow.loadURL).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(sessionManager.closeForSender).toHaveBeenCalledWith(1))
    expect(createdWindow.webContents.reload).not.toHaveBeenCalled()
    releaseArchiveCleanup?.()
  })

  it('retries transient archive cleanup after renderer crash before opening a replacement [DON-253]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const logs = createInMemoryStartupLogs()
    const cleanupFailure = Object.assign(new Error('archive cleanup audit unavailable'), {
      code: 'ARCHIVE_REVIEW_PLAINTEXT_CLEANUP_FAILED',
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      closeForSender: vi.fn()
        .mockRejectedValueOnce(cleanupFailure)
        .mockResolvedValueOnce(undefined),
    }
    const rendererTeardownCoordinator = {
      prepare: vi.fn(async () => undefined),
      markRendererUnavailable: vi.fn(async () => undefined),
      markRendererAvailable: vi.fn(async () => undefined),
      ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createCrashLog: () => logs.crashLog }
      }
      if (request === './runtime-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => logs.runtimeLog }
      }
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: vi.fn(() => rendererTeardownCoordinator) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const rendererGoneHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'render-process-gone',
    )?.[1]
    rendererGoneHandler({}, { reason: 'oom', exitCode: 137 })
    await vi.waitFor(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalled())

    // The automatic crash recovery [M-45] retries the cleanup before it opens
    // the replacement window.
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
    expect(sessionManager.closeForSender).toHaveBeenCalledTimes(2)
    expect(sessionManager.closeForSender.mock.invocationCallOrder[1])
      .toBeLessThan(rendererTeardownCoordinator.markRendererAvailable.mock.invocationCallOrder[1] ?? Infinity)
    expect(sessionManager.closeForSender).toHaveBeenNthCalledWith(2, 1)
    expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2)
    expect(rendererTeardownCoordinator.markRendererAvailable).toHaveBeenCalledTimes(2)
  })

  it('finishes closing a hung map window once the operator chooses Close now [DON-361]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.dialog.showMessageBox.mockResolvedValue({ response: 1 })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    // The coordinator captures setTimeout when main starts, so fake it first.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      require('../../electron/main.cjs')
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
      const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
      electronMock.BrowserWindow.fromWebContents.mockImplementation(
        (contents: unknown) => (contents === createdWindow.webContents ? createdWindow : null),
      )
      const closeHandler = createdWindow.on.mock.calls.find(
        ([eventName]: [string]) => eventName === 'close',
      )?.[1]
      closeHandler({ preventDefault: vi.fn() })
      await vi.waitFor(() => expect(createdWindow.webContents.send).toHaveBeenCalledOnce())
      // The renderer never acknowledges: alive but stuck.
      await vi.advanceTimersByTimeAsync(15_000)
      await vi.waitFor(() => expect(electronMock.dialog.showMessageBox).toHaveBeenCalledWith(
        createdWindow,
        expect.objectContaining({ title: 'SAR Tracker is not responding' }),
      ))
      await vi.waitFor(() => expect(createdWindow.close).toHaveBeenCalledOnce())
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the window open until the renderer drain is acknowledged without racing a reload', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const closeHandler = createdWindow.on.mock.calls.find(
      ([eventName]) => eventName === 'close',
    )?.[1]
    const closeEvent = { preventDefault: vi.fn() }

    closeHandler(closeEvent)
    expect(closeEvent.preventDefault).toHaveBeenCalledOnce()
    expect(createdWindow.close).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(createdWindow.webContents.send).toHaveBeenCalledOnce())
    const unloadHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'will-prevent-unload',
    )?.[1]
    const blockedUnloadEvent = { preventDefault: vi.fn() }
    unloadHandler(blockedUnloadEvent)
    expect(blockedUnloadEvent.preventDefault).not.toHaveBeenCalled()
    expect(createdWindow.webContents.reload).not.toHaveBeenCalled()
    const [, request] = createdWindow.webContents.send.mock.calls[0]
    const acknowledgementHandler = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:app-runtime-teardown-ready',
    )?.[1]
    acknowledgementHandler(
      { sender: createdWindow.webContents },
      { requestId: request.requestId, ok: true },
    )

    await vi.waitFor(() => expect(createdWindow.close).toHaveBeenCalledOnce())
    expect(createdWindow.webContents.reload).not.toHaveBeenCalled()
    const permittedCloseEvent = { preventDefault: vi.fn() }
    closeHandler(permittedCloseEvent)
    expect(permittedCloseEvent.preventDefault).not.toHaveBeenCalled()
    const permittedUnloadEvent = { preventDefault: vi.fn() }
    unloadHandler(permittedUnloadEvent)
    expect(permittedUnloadEvent.preventDefault).toHaveBeenCalledOnce()
  })

  it('registers sender-owned Mission Review read and cancellation channels [DON-251]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())

    const channels = electronMock.ipcMain.handle.mock.calls.map(([channel]) => channel)
    expect(channels).toContain('sartracker:mission-store:read-mission-review')
    expect(channels).toContain('sartracker:mission-store:cancel-mission-review-read')
  })

  it('sweeps archive-review plaintext before opening the renderer and registers only explicit review channels [DON-252]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseStartupSweep: (() => void) | undefined
    const startupSweep = new Promise<void>((resolve) => {
      releaseStartupSweep = resolve
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      sweepStartup: vi.fn(() => startupSweep),
    }
    const createArchiveReviewSessionManager = vi.fn(() => sessionManager)
    const registerArchiveReviewIpcHandlers = vi.fn()
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => expect(createArchiveReviewSessionManager).toHaveBeenCalledOnce())
    expect(sessionManager.sweepStartup).toHaveBeenCalledOnce()
    expect(electronMock.BrowserWindow).not.toHaveBeenCalled()

    const managerOptions = createArchiveReviewSessionManager.mock.calls[0][0]
    expect(managerOptions).toMatchObject({
      archiveDirectory: path.join(testUserDataPath, 'archives'),
      reviewRoot: path.join(testUserDataPath, 'archive-review'),
      registry: {
        issueReviewTicket: expect.any(Function),
        recordReviewOpened: expect.any(Function),
        recordReviewClosed: expect.any(Function),
        recordReviewMutationDenied: expect.any(Function),
      },
      openRestoredAttachment: expect.any(Function),
    })

    releaseStartupSweep?.()
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    expect(registerArchiveReviewIpcHandlers).toHaveBeenCalledWith({
      ipcMain: { handle: expect.any(Function), on: expect.any(Function) },
      channels: {
        open: 'sartracker:archive-review:open',
        close: 'sartracker:archive-review:close',
        cancel: 'sartracker:archive-review:cancel',
        read: 'sartracker:archive-review:read',
        mutationDenied: 'sartracker:archive-review:mutation-denied',
      },
      sessionManager,
      validateIpcSender: expect.any(Function),
    })
  })

  it('joins and sweeps archive-review sessions before a clean app exit [DON-252]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseReviewClose: (() => void) | undefined
    const reviewClose = new Promise<void>((resolve) => {
      releaseReviewClose = resolve
    })
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      prepareClose: vi.fn(() => reviewClose),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-review-ipc.cjs') {
        return { registerArchiveReviewIpcHandlers: vi.fn() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]

    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(sessionManager.prepareClose).toHaveBeenCalledOnce())
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    releaseReviewClose?.()
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
  })

  it('holds a refused quit, never reopens the session, and exits once the backup settles [DON-331]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const realStore = require('../../electron/mission-store.cjs') as {
      readonly createElectronMissionStore: (options: unknown) => Record<string, unknown> & {
        readonly prepareClose: () => Promise<void>
      }
    }
    let releaseSettle: (() => void) | undefined
    const settled = new Promise<void>((resolve) => { releaseSettle = resolve })
    const refusal = Object.assign(new Error('A mission evidence worker did not exit within the safe shutdown deadline.'), {
      name: 'ShutdownRefusedError', code: 'SHUTDOWN_DEADLINE_EXCEEDED', backupInProgress: true,
    })
    const prepareClose = vi.fn()
    const whenShutdownSettled = vi.fn(() => settled)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './mission-store.cjs') {
        return {
          ...realStore,
          createElectronMissionStore: (options: unknown) => {
            const store = realStore.createElectronMissionStore(options)
            prepareClose
              .mockImplementationOnce(async () => {
                await store.prepareClose()
                throw refusal
              })
              .mockImplementation(() => store.prepareClose())
            return { ...store, prepareClose, whenShutdownSettled }
          },
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const handler = (eventName: string) => electronMock.app.on.mock.calls.find(([name]) => name === eventName)?.[1]

    handler('before-quit')({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(electronMock.dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: 'SAR Tracker is finishing a backup',
      message: expect.stringContaining('will close by itself'),
    })))
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    expect(whenShutdownSettled).toHaveBeenCalledOnce()

    // A second quit or launch must not restart teardown or open a window on the closed session.
    const windowsBefore = electronMock.BrowserWindow.mock.calls.length
    handler('before-quit')({ preventDefault: vi.fn() })
    handler('second-instance')()
    await Promise.resolve()
    expect(prepareClose).toHaveBeenCalledOnce()
    // Each of them repeats why the app is still open.
    expect(electronMock.dialog.showMessageBox).toHaveBeenCalledTimes(3)
    expect(electronMock.BrowserWindow.mock.calls.length).toBe(windowsBefore)
    expect(electronMock.app.exit).not.toHaveBeenCalled()

    releaseSettle?.()
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
    expect(prepareClose).toHaveBeenCalledTimes(2)
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
  })

  describe('a close, reload or quit that fails never leaves tracking silently stopped [audit B1]', () => {
    /** Waits longer than the default second, so a loaded machine cannot fail these. */
    const eventually = (check: () => void) => vi.waitFor(check, { timeout: 4_000 })
    const cleanupFailure = () => Object.assign(new Error('archive cleanup failed'), {
      code: 'ARCHIVE_REVIEW_PLAINTEXT_CLEANUP_FAILED',
    })

    /** Checks the warnings shown, without blocking, for a cleanup that failed while a quit was under way. */
    const expectCleanupWarnings = (app: Awaited<ReturnType<typeof startMain>>, count: number) => {
      const messages = app.electronMock.dialog.showMessageBox.mock.calls
        .map(([options]: unknown[]) => (options as { message: string }).message)
        .filter((message) => /decrypted archive-review working copy/u.test(message))
      expect(messages).toHaveLength(count)
      for (const message of messages) {
        expect(message).toMatch(/^TRACKING HAS STOPPED/u)
        expect(message).toMatch(/is still closing/u)
        expect(message).not.toMatch(/Close SAR Tracker again|kept the current process open/u)
      }
    }

    /** Starts main with a controllable review manager; the coordinator is real unless one is given. */
    async function startMain(options: {
      readonly sessionManager: ReturnType<typeof archiveReviewSessionManagerStub>
      readonly coordinator?: ReturnType<typeof rendererTeardownCoordinatorStub>
      /** Registers the real Archive Review handlers over the given review manager. */
      readonly realArchiveReviewIpc?: boolean
      /** Changes the real mission store, to make one of its shutdown steps fail. */
      readonly adjustStore?: (store: Record<string, (...args: unknown[]) => unknown>) => void
      /** Replaces the crash marker and log writer. */
      readonly evidenceService?: object
    }) {
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        if (request === './archive-review-sessions.cjs') {
          return { createArchiveReviewSessionManager: vi.fn(() => options.sessionManager) }
        }
        if (request === './archive-review-ipc.cjs' && options.realArchiveReviewIpc !== true) {
          return { registerArchiveReviewIpcHandlers: vi.fn() }
        }
        if (request === './startup-evidence-service.cjs' && options.evidenceService !== undefined) {
          return { createStartupEvidenceService: () => options.evidenceService }
        }
        if (request === './mission-store.cjs' && options.adjustStore !== undefined) {
          const original = originalLoad(request, parent, isMain)
          return {
            ...original,
            createElectronMissionStore: (input: unknown) => {
              const store = original.createElectronMissionStore(input)
              options.adjustStore?.(store)
              return store
            },
          }
        }
        if (request === './renderer-teardown-coordinator.cjs' && options.coordinator !== undefined) {
          return { createRendererTeardownCoordinator: vi.fn(() => options.coordinator) }
        }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      await eventually(() => expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function)))
      const window = electronMock.BrowserWindow.mock.results[0]?.value
      electronMock.BrowserWindow.getAllWindows.mockReturnValue([window])
      const appHandler = (name: string) =>
        electronMock.app.on.mock.calls.find(([event]: unknown[]) => event === name)?.[1]
      const sentToTeardown = () => window.webContents.send.mock.calls
        .filter(([channel]: unknown[]) => channel === 'sartracker:app-runtime-teardown-requested') as [string, { reason: string }][]
      /** Sends one page event to the listeners that are still registered. */
      const emit = (event: string, ...args: unknown[]) => {
        const removed = window.webContents.removeListener.mock.calls.map(([, listener]: unknown[]) => listener)
        const listeners = [...window.webContents.on.mock.calls, ...window.webContents.once.mock.calls]
          .filter(([name, listener]: unknown[]) => name === event && !removed.includes(listener))
        for (const [, listener] of listeners) listener(...args)
      }
      /** Drains main waits for, without the notices that only say tracking has stopped. */
      const teardownRequests = () => sentToTeardown().filter(([, { reason }]) => reason !== 'tracking_stopped')
      return {
        electronMock,
        window,
        teardownRequests,
        stopNotices: () => sentToTeardown().filter(([, { reason }]) => reason === 'tracking_stopped'),
        errorMessages: () => electronMock.dialog.showErrorBox.mock.calls.map(([, message]: unknown[]) => String(message)),
        quit: () => appHandler('before-quit')({ preventDefault: vi.fn() }),
        /** Calls one registered handler the way the renderer does. */
        invoke: async (channel: string, ...args: unknown[]) => electronMock.ipcMain.handle.mock.calls
          .find(([name]: unknown[]) => name === channel)?.[1](
            { sender: window.webContents, senderFrame: { url: pathToFileURL(path.resolve('dist/index.html')).href } }, ...args,
          ),
        crash: () => window.webContents.on.mock.calls
          .find(([name]: unknown[]) => name === 'render-process-gone')?.[1]({}, { reason: 'crashed', exitCode: 1 }),
        finishLoad: () => emit('did-finish-load'),
        /** Fails the page load the way Electron reports one: -6 is a missing file, -3 an aborted load. */
        failLoad: (code = -6) => emit('did-fail-load', {}, code, 'ERR', 'file:///index.html', true),
        /** Page-load listeners still waiting for an event. */
        waitingForLoad: () => window.webContents.on.mock.calls.length - window.webContents.removeListener.mock.calls.length,
        secondInstance: () => appHandler('second-instance')(),
        close: () => {
          const event = { preventDefault: vi.fn() }
          window.on.mock.calls.find(([name]: unknown[]) => name === 'close')?.[1](event)
          return event
        },
        reload: () => {
          const event = { preventDefault: vi.fn() }
          window.webContents.on.mock.calls.find(([name]: unknown[]) => name === 'will-prevent-unload')?.[1](event)
          return event
        },
        navigate: () => {
          window.webContents.getURL.mockReturnValue('http://localhost:5173/')
          window.webContents.on.mock.calls.find(([name]: unknown[]) => name === 'will-navigate')?.[1](
            { preventDefault: vi.fn() }, 'http://localhost:5173/',
          )
        },
        /** Answers the latest drain request the way the renderer does, over IPC. */
        acknowledge: async (count: number) => {
          await eventually(() => expect(teardownRequests()).toHaveLength(count))
          const { requestId } = teardownRequests()[count - 1][1] as { requestId: string }
          electronMock.ipcMain.on.mock.calls.find(
            ([channel]: unknown[]) => channel === 'sartracker:app-runtime-teardown-ready',
          )?.[1]({ sender: window.webContents }, { requestId, ok: true })
        },
      }
    }

    it.each(['close', 'reload', 'navigate', 'quit'] as const)(
      'does not stop tracking when Archive Review cleanup fails before a %s',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        sessionManager.closeForSender.mockRejectedValue(cleanupFailure())
        sessionManager.prepareClose.mockRejectedValue(cleanupFailure())
        const app = await startMain({ sessionManager })

        app[trigger]()

        await eventually(() => expect(app.electronMock.dialog.showErrorBox).toHaveBeenCalledOnce())
        expect(app.teardownRequests()).toHaveLength(0)
        expect(app.errorMessages()[0]).toMatch(/did not stop tracking/u)
        expect(app.errorMessages()[0]).not.toMatch(/TRACKING HAS STOPPED/u)
        expect(app.electronMock.app.exit).not.toHaveBeenCalled()
      },
    )

    it.each(['close', 'reload', 'navigate'] as const)(
      'says tracking has stopped when a %s fails after the renderer drained, and lets it be retried',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        sessionManager.closeForSender
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(cleanupFailure())
          // The first step of the retry fails too: tracking is still stopped.
          .mockRejectedValueOnce(cleanupFailure())
        const app = await startMain({ sessionManager })

        app[trigger]()
        await app.acknowledge(1)
        await eventually(() => expect(app.errorMessages()).toHaveLength(1))
        app[trigger]()
        await eventually(() => expect(app.errorMessages()).toHaveLength(2))
        for (const message of app.errorMessages()) {
          expect(message).toMatch(/^TRACKING HAS STOPPED/u)
          expect(message).toMatch(/start it again to resume tracking/u)
          expect(message).toMatch(/decrypted archive-review working copy/u)
        }

        app.close()
        await app.acknowledge(2)
        await eventually(() => expect(app.window.close).toHaveBeenCalledOnce())
      },
    )

    it('reports a later failure as not stopping tracking once a reload has started a fresh page', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      const app = await startMain({ sessionManager, coordinator: rendererTeardownCoordinatorStub() })
      app.reload()
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())
      app.finishLoad()

      sessionManager.closeForSender.mockRejectedValueOnce(cleanupFailure())
      app.close()
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/did not stop tracking/u)
    })

    it('holds a quit that fails after the mission store closed, and completes when it is retried', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.prepareClose
        .mockRejectedValueOnce(cleanupFailure())
        .mockResolvedValue(undefined)
      const app = await startMain({ sessionManager })

      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(sessionManager.closeForSender).toHaveBeenCalledWith(1, 'app_shutdown', { deferActiveCorrection: true })
      expect(app.electronMock.app.exit).not.toHaveBeenCalled()

      // A reload would show a live-looking page over a store that refuses writes.
      expect(app.reload().preventDefault).not.toHaveBeenCalled()
      app.navigate()
      app.secondInstance()
      expect(app.errorMessages()).toHaveLength(4)
      expect(new Set(app.errorMessages()).size).toBe(1)
      expect(app.window.webContents.reload).not.toHaveBeenCalled()
      expect(app.window.loadURL).toHaveBeenCalledOnce()

      // Closing the window retries the quit without a second drain into the closed store.
      expect(app.close().preventDefault).toHaveBeenCalledOnce()
      expect(app.electronMock.app.quit).toHaveBeenCalledOnce()
      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(app.teardownRequests()).toHaveLength(1)
    })

    it('retries a held quit from a second launch when no window is left to close', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
      const app = await startMain({ sessionManager })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))

      app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
      app.secondInstance()
      expect(app.electronMock.app.quit).toHaveBeenCalledOnce()
    })

    it.each(['reload', 'navigate', 'close'] as const)(
      'does not let a %s that was still draining finish once a quit has taken over and failed',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        let releaseAfterDrain: (() => void) | undefined
        sessionManager.closeForSender
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => new Promise<undefined>((resolve) => { releaseAfterDrain = () => resolve(undefined) }))
        sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
        const app = await startMain({ sessionManager })

        app[trigger]()
        await eventually(() => expect(app.teardownRequests()).toHaveLength(1))
        app.quit()
        await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(2))
        // The real coordinator shares this one drain between both.
        await app.acknowledge(1)
        await eventually(() => expect(app.errorMessages()).toHaveLength(1))
        expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)

        await eventually(() => expect(releaseAfterDrain).toBeDefined())
        releaseAfterDrain?.()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(app.window.webContents.reload).not.toHaveBeenCalled()
        expect(app.window.loadURL).toHaveBeenCalledOnce()
        expect(app.window.close).not.toHaveBeenCalled()

        app.quit()
        await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      },
    )

    it('starts no reload, navigation or close of its own while a quit is under way', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      const app = await startMain({ sessionManager })
      app.quit()
      app.reload()
      app.navigate()
      expect(app.close().preventDefault).toHaveBeenCalledOnce()
      await app.acknowledge(1)
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(sessionManager.closeForSender).toHaveBeenCalledOnce()
      expect(app.window.webContents.reload).not.toHaveBeenCalled()
      expect(app.window.loadURL).toHaveBeenCalledOnce()
    })

    it('drains the fresh page, not the old one, when a quit follows a reload that has not loaded yet', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())

      app.quit()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(app.teardownRequests()).toHaveLength(1)
      app.finishLoad()
      await app.acknowledge(2)
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
    })

    /** Asks main for positions the way the page's poller does. */
    const requestPositions = (app: Awaited<ReturnType<typeof startMain>>) =>
      app.invoke('sartracker:traccar-http-request', { url: 'http://127.0.0.1:9/api/positions', method: 'GET', headers: {}, timeoutMs: 1000 })
    const TRACKING_REFUSED = /Tracking has stopped in this window/u

    it('never lets a page that loads after a failed quit stopped waiting for it track', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      const app = await startMain({ sessionManager })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())

      // Shorten only the ten-second wait for the load.
      const realSetTimeout = globalThis.setTimeout
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
        realSetTimeout(run, ms === 10_000 ? 5 : ms)) as typeof setTimeout)
      sessionManager.closeForSender.mockRejectedValueOnce(cleanupFailure())
      app.quit()
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      timers.mockRestore()
      expect(app.window.webContents.stop).toHaveBeenCalledOnce()
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)

      // Stopping a load is best effort: the page arrives anyway.
      const before = app.stopNotices().length
      app.finishLoad()
      expect(app.stopNotices()).toHaveLength(before + 1)
      await expect(requestPositions(app)).rejects.toThrow(TRACKING_REFUSED)
      // It is still reported as stopped, not as a fresh page.
      sessionManager.closeForSender.mockRejectedValueOnce(cleanupFailure())
      app.close()
      await eventually(() => expect(app.errorMessages()).toHaveLength(2))
      expect(app.errorMessages()[1]).toMatch(/^TRACKING HAS STOPPED/u)

      // A reload the operator asks for now does start a page that tracks. The
      // abandoned one left no permission behind to unload without a drain.
      expect(app.reload().preventDefault).not.toHaveBeenCalled()
      await app.acknowledge(2)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledTimes(2))
      const notices = app.stopNotices().length
      app.finishLoad()
      expect(app.stopNotices()).toHaveLength(notices)
      await expect(requestPositions(app)).rejects.not.toThrow(TRACKING_REFUSED)
    })

    it('stops a page that loads after the mission store has closed', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
      const app = await startMain({ sessionManager })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      const before = app.stopNotices().length
      app.finishLoad()
      expect(app.stopNotices()).toHaveLength(before + 1)
    })

    it('leaves nothing behind when the reload itself throws', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      app.window.webContents.reload.mockImplementationOnce(() => { throw new Error('reload refused') })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect([...app.window.webContents.on.mock.calls, ...app.window.webContents.once.mock.calls]
        .map(([name]: unknown[]) => name)).not.toContain('did-fail-load')

      // The quit has no load to wait for, so it drains at once.
      app.quit()
      await app.acknowledge(2)
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(app.window.webContents.stop).not.toHaveBeenCalled()
    })

    it.each(['close', 'quit'] as const)(
      'stops the page even when the request to stop never reached it before a failed %s',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        const app = await startMain({ sessionManager })
        // The operator accepts the loss, then the step after the drain fails.
        app.window.webContents.send.mockImplementationOnce(() => { throw new Error('frame was disposed') })
        sessionManager.closeForSender.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanupFailure())
        sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
        app[trigger]()
        await eventually(() => expect(app.errorMessages().some((text) => /^TRACKING HAS STOPPED/u.test(text))).toBe(true))

        expect(app.stopNotices().length).toBeGreaterThan(0)
        // Refused even if the notice is lost too, so it cannot look live.
        await expect(requestPositions(app)).rejects.toThrow(TRACKING_REFUSED)
      },
    )

    it('does not hand over positions that arrive after the page was stopped', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      seedSettings({
        dataSource: { providerType: 'traccar_http', baseUrl: 'https://traccar.example.test', authMode: 'basic', email: 'operator' },
      })
      const app = await startMain({ sessionManager })
      let answer: ((response: Response) => void) | undefined
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => { answer = resolve }))
      const pending = app.invoke('sartracker:traccar-http-request', {
        url: 'https://traccar.example.test/api/positions', method: 'GET', headers: {}, timeoutMs: 4000,
      })
      await eventually(() => expect(answer).toBeDefined())
      sessionManager.closeForSender.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanupFailure())
      app.close()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      answer?.(new Response('[]'))
      await expect(pending).rejects.toThrow(TRACKING_REFUSED)
    })

    it('refuses to start or resume a mission from a stopped page, but still pauses and finishes one', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      const app = await startMain({ sessionManager })
      const store = (name: string) => `sartracker:mission-store:${name}`
      const mission = await app.invoke(store('create-mission'), { name: 'Failed close' }) as { id: string }
      sessionManager.closeForSender.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanupFailure())
      app.close()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))

      await expect(app.invoke(store('pause-mission'), mission.id)).resolves.toMatchObject({ status: 'paused' })
      for (const change of ['resume-mission', 'resume-recovered-mission', 'create-mission']) {
        await expect(app.invoke(store(change), mission.id), change).rejects.toThrow(TRACKING_REFUSED)
      }
      await expect(app.invoke(store('get-mission'), mission.id)).resolves.toMatchObject({ status: 'paused' })
      await expect(app.invoke(store('finish-mission'), mission.id)).resolves.toMatchObject({ status: 'finished' })
    })

    it.each([
      ['ARCHIVE_REVIEW_CLOSE_AUDIT_FAILED', /An archive record could not be checked or saved/u, 'archive_record_failed'],
      ['ARCHIVE_REVIEW_MUTATION_AUDIT_FAILED', /An archive record could not be checked or saved/u, 'archive_record_failed'],
      // Closing the review source failed, so its decrypted copy was never swept.
      ['EIO', /decrypted archive-review working copy may remain/u, 'archive_review_plaintext_cleanup_blocked'],
    ])('says what Archive Review failed at, not the evidence drain, for %s', async (code, cause, failureClass) => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.closeForSender.mockRejectedValue(Object.assign(new Error('failed'), { code }))
      const app = await startMain({ sessionManager })
      app.close()
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(cause)
      expect(app.errorMessages()[0]).not.toMatch(/evidence could not be drained/u)
      expect(app.errorMessages()[0]).toMatch(/did not stop tracking/u)
      await eventually(() => expect(readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8')).toContain(failureClass))
    })

    it('does not let a reload that finishes loading hide that a newer close stopped tracking', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      const app = await startMain({ sessionManager })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())

      // The close waits for the page being loaded, then drains that page.
      app.close()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(app.teardownRequests()).toHaveLength(1)
      app.finishLoad()
      sessionManager.closeForSender.mockResolvedValueOnce(undefined).mockRejectedValueOnce(cleanupFailure())
      await app.acknowledge(2)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(app.stopNotices().length).toBeGreaterThan(0)
      await expect(requestPositions(app)).rejects.toThrow(TRACKING_REFUSED)
    })

    it('says so and keeps refusing positions when a reload fails to load after a lost stop request', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      const listening = app.waitingForLoad()
      app.window.webContents.send.mockImplementationOnce(() => { throw new Error('frame was disposed') })
      app.reload()
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())
      app.failLoad()

      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(app.errorMessages()[0]).toMatch(/map window could not be reloaded/u)
      expect(app.stopNotices().length).toBeGreaterThan(0)
      await expect(requestPositions(app)).rejects.toThrow(TRACKING_REFUSED)
      expect(app.waitingForLoad()).toBe(listening)
      // The failed reload left no permission to unload without a drain.
      expect(app.reload().preventDefault).not.toHaveBeenCalled()
    })

    it('ignores a failed sub-frame, and a reload aborted only because a newer one replaced it', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      app.window.webContents.isLoadingMainFrame = vi.fn(() => true)
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())
      app.failLoad(-3)
      await new Promise((resolve) => setTimeout(resolve, 20))
      app.finishLoad()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(app.errorMessages()).toHaveLength(0)
      expect(app.stopNotices()).toHaveLength(0)
      await expect(requestPositions(app)).rejects.not.toThrow(TRACKING_REFUSED)
    })

    it('refuses settings, map and new Archive Reviews while a failed quit is held', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
      const app = await startMain({ sessionManager, realArchiveReviewIpc: true })
      const saved = () => readFileSync(path.join(testUserDataPath, 'settings.json'), 'utf8')
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))

      for (const channel of [
        'sartracker:save-app-settings', 'sartracker:import-official-map-package', 'sartracker:save-watched-gpx-folders',
        'sartracker:archive-review:open',
      ]) {
        await expect(app.invoke(channel, {}), channel).rejects.toThrow(/Not saved: SAR Tracker is closing/u)
      }
      expect(saved).toThrow()
      // Reading them still works.
      await expect(app.invoke('sartracker:load-app-settings')).resolves.toBeDefined()
      await expect(app.invoke('sartracker:load-watched-gpx-folders', 'mission-1')).resolves.toMatchObject({ paths: [] })
    })

    it('still records a refused Archive Review change, and lets the review close, while a failed quit is held', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
      sessionManager.hasReviewActivity.mockReturnValue(true)
      const app = await startMain({ sessionManager, realArchiveReviewIpc: true })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))

      const sessionId = '987c24da-d3cf-4cac-84d2-b1df45a0e94c'
      const denied = {
        sender: app.window.webContents,
        senderFrame: { url: pathToFileURL(path.resolve('dist/index.html')).href },
        returnValue: undefined,
      }
      app.electronMock.ipcMain.on.mock.calls
        .find(([name]: unknown[]) => name === 'sartracker:archive-review:mutation-denied')?.[1](
          denied, { sessionId, requestId: 'b7c1f3de-0b5e-4d0a-9c55-0f6f2f1f7a11', attemptedMethod: 'createMarker' },
        )
      // The review manager keeps the audit: it records the denial, or holds it until the review closes.
      expect(sessionManager.recordMutationDenied).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId, attemptedMethod: 'createMarker' }),
      )
      expect(denied.returnValue).toEqual({ ok: true })
      await expect(app.invoke('sartracker:archive-review:close', { sessionId })).resolves.toBe(true)
    })

    it.each([
      ['when a mission store task fails', 'store'],
      ['when Archive Review cannot be closed', 'review'],
    ] as const)('keeps a held quit open until a later window crash is recorded (%s)', async (_label, failure) => {
      const sessionManager = archiveReviewSessionManagerStub()
      if (failure === 'review') sessionManager.prepareClose.mockRejectedValueOnce(cleanupFailure())
      let failShutdown = failure === 'store'
      let failRecord = false
      const recorded = vi.fn()
      const app = await startMain({
        sessionManager,
        adjustStore: (store) => {
          const { prepareClose, resolveRendererEvidenceIncidents } = store as Record<string, (...args: unknown[]) => unknown>
          store.prepareClose = async () => {
            // The real shutdown runs first, so the crash meets a store that has really stopped.
            await prepareClose!()
            if (failShutdown) {
              failShutdown = false
              throw new Error('active store task failed')
            }
          }
          store.resolveRendererEvidenceIncidents = async (input: unknown) => {
            if (failRecord) throw new Error('evidence loss record unavailable')
            const result = await resolveRendererEvidenceIncidents!(input)
            if ((input as { outcome: string }).outcome === 'lost') recorded()
            return result
          }
        },
      })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))

      failRecord = true
      app.crash()
      app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
      const recordFailures = () => app.errorMessages().filter((message) => /evidence could not be drained or marked/u.test(message))
      await eventually(() => expect(app.errorMessages().length).toBeGreaterThan(1))
      const before = recordFailures().length
      app.quit()
      await eventually(() => expect(recordFailures().length).toBe(before + 1))
      expect(app.electronMock.app.exit).not.toHaveBeenCalled()

      failRecord = false
      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(recorded).toHaveBeenCalledOnce()
    })

    it('never says tracking was unaffected when the window crashed during a quit that then fails', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      let failCleanup: ((error: Error) => void) | undefined
      sessionManager.closeForSender.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { failCleanup = reject }))
      const app = await startMain({ sessionManager })
      app.quit()
      await eventually(() => expect(failCleanup).toBeDefined())
      app.crash()
      app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
      failCleanup?.(cleanupFailure())
      await eventually(() => expect(app.errorMessages().length).toBeGreaterThan(0))
      for (const message of app.errorMessages()) {
        expect(message).toMatch(/^TRACKING HAS STOPPED/u)
        // There is no window left to close again.
        expect(message).not.toMatch(/Close SAR Tracker again/u)
      }
    })

    it.each(['close', 'reload', 'navigate', 'crash'] as const)(
      'keeps a quit that is waiting for a backup held when a %s it took over from fails late',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        let failCleanup: ((error: Error) => void) | undefined
        const pendingCleanup = () => new Promise<undefined>((_, reject) => { failCleanup = reject })
        if (trigger !== 'crash') {
          sessionManager.closeForSender
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce(undefined)
            .mockImplementationOnce(pendingCleanup)
        }
        let settle: (() => void) | undefined
        const app = await startMain({
          sessionManager,
          adjustStore: (store) => {
            store.prepareClose = vi.fn()
              .mockRejectedValueOnce(Object.assign(new Error('deadline'), { code: 'SHUTDOWN_DEADLINE_EXCEEDED', backupInProgress: true }))
              .mockResolvedValue(undefined)
            store.whenShutdownSettled = () => new Promise<void>((resolve) => { settle = resolve })
          },
        })
        const notices = () => app.electronMock.dialog.showMessageBox.mock.calls
          .map(([options]: unknown[]) => options as { title: string; message: string })
          .filter(({ message }) => !/working copy/u.test(message))
          .map(({ title }) => title)
        if (trigger !== 'crash') {
          app[trigger]()
          await eventually(() => expect(app.teardownRequests()).toHaveLength(1))
        }
        app.quit()
        await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(trigger === 'crash' ? 1 : 2))
        await app.acknowledge(1)
        await eventually(() => expect(notices()).toHaveLength(1))
        if (trigger === 'crash') {
          sessionManager.closeForSender.mockImplementationOnce(pendingCleanup)
          app.crash()
          app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
        }
        await eventually(() => expect(failCleanup).toBeDefined())

        failCleanup?.(cleanupFailure())
        await eventually(() => expect(readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8'))
          .toContain('renderer_teardown_blocked'))
        // The backup may never finish, so the operator is told now, without blocking the backup.
        expect(app.errorMessages()).toHaveLength(trigger === 'crash' ? 1 : 0)
        expectCleanupWarnings(app, trigger === 'crash' ? 0 : 1)

        // Quitting or launching again still says why the app is open, not nothing at all.
        app.quit()
        app.secondInstance()
        await eventually(() => expect(notices()).toHaveLength(3))
        expect(new Set(notices())).toEqual(new Set(['SAR Tracker is finishing a backup']))

        settle?.()
        await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
        expect(sessionManager.prepareClose).toHaveBeenCalledOnce()
      },
    )

    it('names the lost evidence, not mission storage, when a crash during a quit cannot be recorded', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      let finishReview: (() => void) | undefined
      sessionManager.prepareClose.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finishReview = () => resolve(undefined) }))
      let refuseRecords = false
      const app = await startMain({
        sessionManager,
        adjustStore: (store) => {
          const resolveIncidents = store.resolveRendererEvidenceIncidents
          store.resolveRendererEvidenceIncidents = (...args) => refuseRecords
            ? Promise.reject(new Error('record refused')) : resolveIncidents(...args)
        },
      })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(finishReview).toBeDefined())
      refuseRecords = true
      app.crash()
      app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])

      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(app.errorMessages()[0]).toMatch(/evidence could not be drained or marked/u)
      expect(app.errorMessages()[0]).not.toMatch(/Mission storage/u)
      finishReview?.()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
    })

    it('still reports a cleanup a quit took over when the quit cannot finish it either', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      let failCleanup: ((error: Error) => void) | undefined
      sessionManager.closeForSender
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<undefined>((_, reject) => { failCleanup = reject }))
      let failReview: ((error: Error) => void) | undefined
      sessionManager.prepareClose.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { failReview = reject }))
      const app = await startMain({ sessionManager })
      app.close()
      await eventually(() => expect(app.teardownRequests()).toHaveLength(1))
      app.quit()
      await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(2))
      await app.acknowledge(1)
      await eventually(() => expect(failReview).toBeDefined())
      failCleanup?.(cleanupFailure())
      await eventually(() => expectCleanupWarnings(app, 1))
      expect(app.errorMessages()).toHaveLength(0)

      failReview?.(cleanupFailure())
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(app.errorMessages()[0]).toMatch(/decrypted archive-review working copy/u)
      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
    })

    it.each(['close', 'reload', 'navigate'] as const)(
      'warns at once when a %s a quit took over from fails before the quit misses its deadline',
      async (trigger) => {
        const sessionManager = archiveReviewSessionManagerStub()
        let failCleanup: ((error: Error) => void) | undefined
        sessionManager.closeForSender
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => new Promise<undefined>((_, reject) => { failCleanup = reject }))
        let missDeadline: (() => void) | undefined
        const app = await startMain({
          sessionManager,
          adjustStore: (store) => {
            store.prepareClose = () => new Promise((_, reject) => {
              missDeadline = () => reject(Object.assign(new Error('deadline'), { code: 'SHUTDOWN_DEADLINE_EXCEEDED', backupInProgress: true }))
            })
            // The backup never finishes.
            store.whenShutdownSettled = () => new Promise<void>(() => {})
          },
        })
        app[trigger]()
        await eventually(() => expect(app.teardownRequests()).toHaveLength(1))
        app.quit()
        await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(2))
        await app.acknowledge(1)
        await eventually(() => {
          expect(failCleanup).toBeDefined()
          expect(missDeadline).toBeDefined()
        })
        failCleanup?.(cleanupFailure())
        await eventually(() => expectCleanupWarnings(app, 1))
        missDeadline?.()
        await eventually(() => expect(app.electronMock.dialog.showMessageBox).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'SAR Tracker is finishing a backup' }),
        ))
        expectCleanupWarnings(app, 1)
        expect(app.errorMessages()).toHaveLength(0)
        expect(app.electronMock.app.exit).not.toHaveBeenCalled()
      },
    )

    it('warns about a cleanup a quit took over even when mission storage then fails', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      let failCleanup: ((error: Error) => void) | undefined
      sessionManager.closeForSender
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<undefined>((_, reject) => { failCleanup = reject }))
      let failStore: ((error: Error) => void) | undefined
      const app = await startMain({
        sessionManager,
        adjustStore: (store) => {
          store.prepareClose = vi.fn()
            .mockImplementationOnce(() => new Promise((_, reject) => { failStore = reject }))
            .mockResolvedValue(undefined)
        },
      })
      app.close()
      await eventually(() => expect(app.teardownRequests()).toHaveLength(1))
      app.quit()
      await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(2))
      await app.acknowledge(1)
      await eventually(() => {
        expect(failCleanup).toBeDefined()
        expect(failStore).toBeDefined()
      })
      failCleanup?.(cleanupFailure())
      await eventually(() => expectCleanupWarnings(app, 1))
      failStore?.(new Error('active store task failed'))
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/Mission storage did not shut down cleanly/u)
      // The retry repeats the cleanup before the app can exit.
      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(sessionManager.prepareClose).toHaveBeenCalledOnce()
    })

    it.each([
      ['close', 'before'], ['reload', 'before'], ['navigate', 'before'],
      ['close', 'after'], ['reload', 'after'], ['navigate', 'after'],
    ] as const)('says tracking has stopped when the window crashes during a %s, %s the drain, and cleanup fails', async (trigger, stage) => {
      const sessionManager = archiveReviewSessionManagerStub()
      let failCleanup: ((error: Error) => void) | undefined
      // The real manager gives the crash the cleanup already under way.
      const cleanup = new Promise<undefined>((_, reject) => { failCleanup = reject })
      if (stage === 'after') sessionManager.closeForSender.mockResolvedValueOnce(undefined)
      sessionManager.closeForSender.mockImplementation(() => cleanup)
      const app = await startMain({ sessionManager })
      app[trigger]()
      if (stage === 'after') await app.acknowledge(1)
      await eventually(() => expect(sessionManager.closeForSender).toHaveBeenCalledTimes(stage === 'after' ? 2 : 1))
      app.crash()
      app.electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
      failCleanup?.(cleanupFailure())
      await eventually(() => expect(app.errorMessages().length).toBeGreaterThan(1))
      for (const message of app.errorMessages().filter((text) => /working copy/u.test(text))) {
        expect(message).toMatch(/^TRACKING HAS STOPPED/u)
        expect(message).not.toMatch(/did not stop tracking|Close SAR Tracker again/u)
      }
    })

    it('does not say the app was kept open when a reload fails while a window close waits for it', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())
      app.close()
      app.failLoad()
      await app.acknowledge(2)
      await eventually(() => expect(app.window.close).toHaveBeenCalledOnce())
      expect(app.errorMessages()).toHaveLength(1)
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED.*could not be reloaded/u)
      expect(app.errorMessages()[0]).not.toMatch(/kept the current process open/u)
    })

    it('does not say the app was kept open when a reload fails during a quit that finishes', async () => {
      const app = await startMain({ sessionManager: archiveReviewSessionManagerStub() })
      app.reload()
      await app.acknowledge(1)
      await eventually(() => expect(app.window.webContents.reload).toHaveBeenCalledOnce())
      app.quit()
      app.failLoad()
      await app.acknowledge(2)
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(app.errorMessages()).toHaveLength(0)
      const [[warning]] = app.electronMock.dialog.showMessageBox.mock.calls as unknown as [[{ message: string }]]
      expect(warning.message).toMatch(/could not be reloaded.*is still closing/u)
      expect(warning.message).not.toMatch(/kept the current process open/u)
    })

    it.each([true, false])('says tracking has stopped while a shutdown past its deadline finishes (backup: %s)', async (backupInProgress) => {
      let settle: (() => void) | undefined
      const app = await startMain({
        sessionManager: archiveReviewSessionManagerStub(),
        adjustStore: (store) => {
          store.prepareClose = vi.fn()
            .mockRejectedValueOnce(Object.assign(new Error('deadline'), { code: 'SHUTDOWN_DEADLINE_EXCEEDED', backupInProgress }))
            .mockResolvedValue(undefined)
          store.whenShutdownSettled = () => new Promise<void>((resolve) => { settle = resolve })
        },
      })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.electronMock.dialog.showMessageBox).toHaveBeenCalledOnce())
      const { message } = app.electronMock.dialog.showMessageBox.mock.calls[0]![0] as { message: string }
      expect(message).toMatch(/^TRACKING HAS STOPPED/u)
      expect(message).toMatch(/will close by itself/u)
      // It finishes on its own, so closing it again is not the next step.
      expect(message).not.toMatch(/Close SAR Tracker again/u)
      settle?.()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
    })

    it('says mission storage failed, not the evidence drain, when a store task fails', async () => {
      const app = await startMain({
        sessionManager: archiveReviewSessionManagerStub(),
        adjustStore: (store) => {
          store.prepareClose = vi.fn().mockRejectedValueOnce(new Error('active store task failed')).mockResolvedValue(undefined)
        },
      })
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/Mission storage did not shut down cleanly/u)
      expect(app.errorMessages()[0]).not.toMatch(/evidence could not be drained/u)
    })

    it('says tracking has stopped when a crashed window cannot be cleaned up or replaced', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.closeForSender.mockRejectedValue(cleanupFailure())
      const app = await startMain({ sessionManager })
      app.crash()

      await eventually(() => expect(app.errorMessages().some((message) => /plaintext cleanup/u.test(message))).toBe(true))
      const message = app.errorMessages().find((text) => /plaintext cleanup/u.test(text))
      expect(message).toMatch(/^TRACKING HAS STOPPED/u)
      expect(message).not.toMatch(/did not stop tracking/u)
      // The window is already gone, so it cannot be "closed again".
      expect(message).not.toMatch(/Close SAR Tracker again/u)
      await eventually(() => expect(readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8')).toContain('"trackingStopped":true'))
    })

    it('holds a quit whose mission store task fails, refuses changes, and completes on retry', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      let refused = false
      const app = await startMain({
        sessionManager,
        adjustStore: (store) => {
          const prepareClose = store.prepareClose!
          store.prepareClose = async () => {
            // The real shutdown runs and closes the writer; then a task fails.
            await prepareClose()
            if (!refused) {
              refused = true
              throw new Error('active store task failed')
            }
          }
        },
      })
      const store = (name: string) => `sartracker:mission-store:${name}`
      const mission = await app.invoke(store('create-mission'), { name: 'Held quit' }) as { id: string }

      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/^TRACKING HAS STOPPED/u)
      expect(sessionManager.prepareClose).not.toHaveBeenCalled()

      // Direct writes would still reach SQLite here, without their backup.
      for (const change of [
        'pause-mission', 'finish-mission', 'create-outing', 'upsert-marker', 'upsert-drawing',
        'create-drawing-shown', 'import-gpx-evidence-paths', 'finalize-mission', 'create-mission',
      ]) {
        await expect(app.invoke(store(change), mission.id), change).rejects.toThrow(/Not saved: SAR Tracker is closing/u)
      }
      await expect(app.invoke('sartracker:layer-catalog-store:upsert-metadata', {})).rejects.toThrow(/Not saved/u)
      // The mission can still be read, and shows that nothing changed.
      await expect(app.invoke(store('get-mission'), mission.id)).resolves.toMatchObject({ status: 'active' })

      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(app.teardownRequests()).toHaveLength(1)
    })

    it('marks a clean exit only once the mission store has closed [DON-480]', async () => {
      const app = await startMain({
        sessionManager: archiveReviewSessionManagerStub(),
        adjustStore: (store) => {
          const close = store.close!
          store.close = vi.fn(() => close()).mockImplementationOnce(() => { throw new Error('final store close failed') })
        },
      })
      const crashFile = (name: string) => path.join(testUserDataPath, 'crashes', name)
      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      expect(app.errorMessages()[0]).toMatch(/Mission storage did not shut down cleanly/u)
      // Forced closed here, the next start must still check this session.
      expect(existsSync(crashFile('last-clean-exit'))).toBe(false)
      expect(existsSync(crashFile('active-session'))).toBe(true)

      app.quit()
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(existsSync(crashFile('last-clean-exit'))).toBe(true)
      expect(existsSync(crashFile('active-session'))).toBe(false)
    })

    it('logs a failure to clear photo viewing copies while the log can still be written [DON-480]', async () => {
      const { crashLog, runtimeLog } = createInMemoryStartupLogs()
      let writerClosed = false
      const logged: string[] = []
      runtimeLog.append.mockImplementation((async (input: { event: string }) => {
        if (writerClosed) throw new Error('Startup evidence utility process is not available.')
        logged.push(input.event)
      }) as never)
      const app = await startMain({
        sessionManager: archiveReviewSessionManagerStub(),
        evidenceService: {
          crashLog, runtimeLog, ready: Promise.resolve(),
          close: async () => { writerClosed = true },
          terminate: async () => undefined,
        },
      })
      expect(logged).not.toContain('marker_attachment_view_cleanup_failed')
      // A viewing folder that is not a folder cannot be checked or cleared.
      writeFileSync(path.join(testUserDataPath, '.marker-attachment-views'), 'not a folder')

      app.quit()
      await app.acknowledge(1)
      await eventually(() => expect(app.electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(logged).toContain('marker_attachment_view_cleanup_failed')
      expect(crashLog.markCleanExit).toHaveBeenCalledOnce()
    })

    it('keeps saved photos openable after a quit that failed before tracking stopped', async () => {
      const sessionManager = archiveReviewSessionManagerStub()
      sessionManager.closeForSender.mockRejectedValueOnce(cleanupFailure())
      const app = await startMain({ sessionManager })
      app.quit()
      await eventually(() => expect(app.errorMessages()).toHaveLength(1))
      // No such marker exists, but the viewer still looks for it instead of saying it is closing.
      await expect(app.invoke('sartracker:open-saved-marker-attachment', { missionId: 'none', markerId: 'none' }))
        .rejects.not.toThrow(/clos/iu)
    })
  })

  it('quits immediately when another Electron instance already owns the app lock', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.app.requestSingleInstanceLock.mockReturnValue(false)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()

    expect(electronMock.app.quit).toHaveBeenCalledTimes(1)
    expect(electronMock.app.whenReady).not.toHaveBeenCalled()
    expect(electronMock.BrowserWindow).not.toHaveBeenCalled()
  })

  it('focuses the existing window when a second launch is routed to the running instance', () => {
    const existingWindow = {
      focus: vi.fn(),
      isMinimized: vi.fn(() => true),
      restore: vi.fn(),
    }
    const electronMock = createElectronMock(vi.fn(), undefined, false, [existingWindow])
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    const secondInstanceHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'second-instance',
    )?.[1]
    expect(secondInstanceHandler).toEqual(expect.any(Function))

    secondInstanceHandler()

    expect(existingWindow.restore).toHaveBeenCalledTimes(1)
    expect(existingWindow.focus).toHaveBeenCalledTimes(1)
  })

  it('records renderer diagnostic events without throwing once the app is ready [DON-226]', async () => {
    // Regression: the record-diagnostic-event IPC handler referenced an
    // out-of-scope `runtimeLog`, so every renderer diagnostic event threw
    // `ReferenceError: runtimeLog is not defined` in the packaged main process,
    // silently breaking the DON-226 incident breadcrumbs. The handler must be
    // wired to the real runtime log and append the renderer event.
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    let recordHandlerCall: (typeof electronMock.ipcMain.handle.mock.calls)[number] | undefined
    await vi.waitFor(() => {
      recordHandlerCall = electronMock.ipcMain.handle.mock.calls.find(
        ([channel]) => channel === 'sartracker:record-diagnostic-event',
      )
      expect(recordHandlerCall).toBeDefined()
    })
    const recordHandler = recordHandlerCall?.[1] as (
      event: unknown,
      input: unknown,
    ) => unknown

    const senderEvent = createPackagedSenderEvent()
    let recordResult: unknown
    expect(() => {
      recordResult = recordHandler(senderEvent, {
        level: 'info',
        event: 'basemap_changed',
        category: 'map',
        ts: '2026-06-23T10:00:00.000Z',
        fields: { basemapId: 'osm' },
      })
    }).not.toThrow()

    // The handler appends to the runtime log asynchronously; await it so the
    // file write settles before afterEach removes the shared test userData dir
    // (otherwise rmSync races the in-flight write and throws ENOTEMPTY on CI).
    await expect(Promise.resolve(recordResult)).resolves.toBeUndefined()
  })

  it('rejects IPC from arbitrary file renderers outside the packaged app index [DON-236]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:record-diagnostic-event',
    )?.[1]).toEqual(expect.any(Function)))

    const recordHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:record-diagnostic-event',
    )?.[1]

    expect(() =>
      recordHandler(
        { senderFrame: { url: 'file:///tmp/compromised-index.html' }, sender: {} },
        { event: 'test' },
      ),
    ).toThrow(/Blocked Electron IPC request/)
  })

  it('rejects Traccar proxy requests outside the configured provider origin [DON-236]', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unexpected', { status: 200 }))
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:traccar-http-request',
    )?.[1]).toEqual(expect.any(Function)))

    const traccarHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:traccar-http-request',
    )?.[1]

    await expect(
      traccarHandler(createPackagedSenderEvent(), {
        url: 'https://evil.example/api/devices',
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/configured Traccar provider/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('allows configured Traccar proxy requests and rejects oversized responses [DON-236]', async () => {
    seedSettings({
      dataSource: {
        providerType: 'traccar_http',
        baseUrl: 'https://kmrtsar.eu',
        authMode: 'basic',
        email: 'sean',
      },
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('[]', { status: 200 }))
      .mockResolvedValueOnce(
        new Response('too large', {
          status: 200,
          headers: { 'content-length': String(6 * 1024 * 1024) },
        }),
      )
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:traccar-http-request',
    )?.[1]).toEqual(expect.any(Function)))

    const traccarHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:traccar-http-request',
    )?.[1]

    await expect(
      traccarHandler(createPackagedSenderEvent(), {
        url: 'https://kmrtsar.eu/api/devices',
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
      }),
    ).resolves.toMatchObject({ status: 200, body: '[]' })
    await expect(
      traccarHandler(createPackagedSenderEvent(), {
        url: 'https://kmrtsar.eu/api/positions',
        method: 'GET',
        headers: {},
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/too large/)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  /** Loads main with a configured Traccar provider and returns its proxy handler. */
  async function loadConfiguredTraccarProxy(baseUrl = 'https://traccar.example.test') {
    seedSettings({
      dataSource: {
        providerType: 'traccar_http',
        baseUrl,
        authMode: 'basic',
        email: 'operator',
      },
    })
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:traccar-http-request',
    )?.[1]).toEqual(expect.any(Function)))
    const handler = (name: string) => electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === name,
    )?.[1] as (event: unknown, input: unknown) => Promise<unknown>
    return Object.assign(handler('sartracker:traccar-http-request'), {
      cancel: handler('sartracker:traccar-http-cancel'),
    })
  }

  it('releases all eight busy desktop history slots on a mission change before timeout [DON-447]', async () => {
    const time = '2026-08-27T09:00:00.000Z'
    const devices = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1, name: `Test ${i}`, uniqueId: `test-${i}`, lastUpdate: time, status: 'online',
    }))
    const positions = devices.map(({ id }) => ({
      id, deviceId: id, latitude: 52, longitude: -9, fixTime: time, serverTime: time,
      deviceTime: time, valid: true,
    }))
    let activeMission = 'first'
    const started: string[] = []
    const interrupted: string[] = []
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      if (request.url === '/api/devices') return response.end(JSON.stringify(devices))
      if (request.url === '/api/positions') return response.end(JSON.stringify(positions))
      const owner = activeMission
      started.push(owner)
      response.on('close', () => { if (!response.writableEnded) interrupted.push(owner) })
      response.write('[') // Only cancellation can release a history slot before the timeout.
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    let poller: ReturnType<typeof createPollingManager> | undefined
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Missing local test port.')
      const baseUrl = `http://127.0.0.1:${address.port}`
      const handler = await loadConfiguredTraccarProxy(baseUrl)
      const event = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
      // Only Electron's IPC hop is simulated. Both handlers and HTTP run for real.
      vi.stubGlobal('sartrackerElectron', {
        traccarHttpRequest: (input: unknown) => handler(event, input),
        traccarHttpCancel: (id: string) => handler.cancel(event, id),
      })
      const client = createTraccarClient(
        { baseUrl, token: 'synthetic', maxRetries: 0 },
        createElectronTraccarFetch({ timeoutMs: 10_000 }),
      )
      poller = createPollingManager(client, {
        intervalMs: 60_000, staleThresholdMs: 60_000, now: () => new Date(time),
        getHistoryResetKey: () => activeMission,
        onSnapshot: vi.fn(), onStatusChange: vi.fn(), logger: { warn: vi.fn() },
      })
      poller.start()
      const first = Array<string>(8).fill('first')
      await vi.waitFor(() => expect(started).toEqual(first), { timeout: 2000 })
      activeMission = 'second'
      poller.requestPollNow()
      await vi.waitFor(() => {
        expect(started).toEqual([...first, ...Array<string>(8).fill('second')])
        expect(interrupted).toEqual(first)
      }, { timeout: 2000 })
      await poller.stop()
      await vi.waitFor(() => expect(interrupted).toEqual(started))
      expect(event.sender.listenerCount('destroyed')).toBe(0)
    } finally {
      server.close()
      server.closeAllConnections()
      await poller?.stop()
      vi.unstubAllGlobals()
    }
  })

  it('isolates cancellation by sender, covers settings lookup and releases listeners [DON-447]', async () => {
    const handler = await loadConfiguredTraccarProxy()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]'))
    const event = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
    const input = {
      url: 'https://traccar.example.test/api/positions', method: 'GET', headers: {},
      requestId: crypto.randomUUID(), timeoutMs: 2000,
    }
    const pending = handler(event, input)
    const cancelled = handler.cancel(event, input.requestId)
    await expect(pending).rejects.toThrow(/abort/i)
    await expect(cancelled).resolves.toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    await expect(handler.cancel(event, input.requestId)).resolves.toBe(false)
    expect(event.sender.listenerCount('destroyed')).toBe(0)
    await expect(handler.cancel({ ...event, senderFrame: undefined }, input.requestId))
      .rejects.toThrow(/unknown renderer/)
    await expect(handler.cancel(event, '')).rejects.toThrow(/request id/i)
    await expect(handler(event, input)).resolves.toMatchObject({ body: '[]' })
    expect(event.sender.listenerCount('destroyed')).toBe(0)
  })

  it('interrupts a streaming reply only for its owner and retires outstanding work on destruction [DON-447]', async () => {
    const handler = await loadConfiguredTraccarProxy()
    const signals: AbortSignal[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const signal = init!.signal!
      signals.push(signal)
      const closeOnAbort = signals.length === 1
      return new Response(new ReadableStream({
        start(stream) {
          // Even a parseable prefix is unfinished if an interrupted reader
          // reports EOF instead of throwing on cancellation.
          stream.enqueue(new TextEncoder().encode('[]'))
          signal.addEventListener('abort', () => {
            if (closeOnAbort) stream.close()
            else stream.error(signal.reason)
          })
        },
      }))
    })
    const a = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
    const b = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
    const input = {
      url: 'https://traccar.example.test/api/positions', method: 'GET', headers: {},
      requestId: crypto.randomUUID(), timeoutMs: 2000,
    }
    const first = handler(a, input)
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    await expect(handler(a, input)).rejects.toThrow(/already/)
    const second = handler(b, input)
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    await expect(handler.cancel(a, input.requestId)).resolves.toBe(true)
    await expect(first).rejects.toThrow(/abort/i)
    expect(signals[1].aborted).toBe(false)
    b.sender.emit('destroyed')
    await expect(second).rejects.toThrow(/abort/i)
    expect(a.sender.listenerCount('destroyed')).toBe(0)
    expect(b.sender.listenerCount('destroyed')).toBe(0)
  })

  describe('protected settings at the desktop boundary [DON-219]', () => {
    const passphrase = 'synthetic passphrase one'

    /** Starts the real main process with stubbed map import and returns its request channels. */
    async function startProtected() {
      const importPackage = vi.fn(async () => ({ packagePath: 'synthetic' }))
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        if (request === './file-system.cjs') return { createElectronFileSystem: () => ({ importOfficialMapPackage: importPackage }) }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      const handler = (channel: string) => electronMock.ipcMain.handle.mock.calls.find(([name]) => name === channel)?.[1]
      await vi.waitFor(() => expect(handler('sartracker:load-app-settings')).toEqual(expect.any(Function)))
      const event = { ...createPackagedSenderEvent(), sender: Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false }) }
      const invoke = async (channel: string, ...args: unknown[]) => handler(`sartracker:${channel}`)(event, ...args)
      return { importPackage, invoke, event, handler }
    }
    type App = Awaited<ReturnType<typeof startProtected>>
    const login = { ...DEFAULT_APP_SETTINGS.dataSource, providerType: 'traccar_http', baseUrl: 'https://team.invalid',
      email: 'training', secretInput: 'synthetic-saved', clearSecret: false }
    async function protect(app: App) {
      await app.invoke('save-app-settings', { ...DEFAULT_APP_SETTINGS, dataSource: login })
      const begun = await app.invoke('settings-access', { action: 'beginSetup', passphrase })
      await app.invoke('settings-access', { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
      await app.invoke('settings-access', { action: 'lock' })
    }
    const text = (name: string) => readFileSync(path.join(testUserDataPath, name), 'utf8')

    it('refuses every protected change from a direct request while locked, and leaves files untouched', async () => {
      const app = await startProtected()
      await protect(app)
      const before = [text('settings.json'), text('credentials.json')]
      const saved = await app.invoke('load-app-settings')
      const draft = { ...saved, dataSource: { ...saved.dataSource, secretInput: '', clearSecret: false } }
      for (const change of [
        { missionDefaults: { ...draft.missionDefaults, adminRoster: ['Synthetic Intruder'] } },
        { dataSource: { ...draft.dataSource, baseUrl: 'https://other.invalid', secretInput: 'x' } },
        { dataSource: { ...draft.dataSource, clearSecret: true } },
        {},
      ]) await expect(app.invoke('save-app-settings', { ...draft, ...change })).rejects.toThrow(/settings are locked/iu)
      for (const input of [{ sourcePath: 'synthetic' }, { sourcePath: 'synthetic.tif', preview: true }]) {
        await expect(app.invoke('import-official-map-package', input)).rejects.toThrow(/settings are locked/iu)
      }
      expect(app.importPackage).not.toHaveBeenCalled()
      for (const input of [{ action: 'save', key: 'synthetic-key' }, { action: 'remove' }]) {
        expect(await app.invoke('what3words', input)).toEqual({ code: 'locked' })
      }
      expect([text('settings.json'), text('credentials.json')]).toEqual(before)
    })

    it('keeps ordinary work available while locked', async () => {
      const app = await startProtected()
      await protect(app)
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]'))
      const before = JSON.parse(text('settings.json'))
      const weather = { links: [{ name: 'Forecast', url: 'https://weather.invalid' }] }
      // Only the weather part is taken, whatever else the request carries.
      await app.invoke('save-ordinary-settings', { weather, missionDefaults: { adminRoster: ['Synthetic Intruder'] } })
      expect(JSON.parse(text('settings.json'))).toEqual({ ...before, weather })
      expect(await app.invoke('load-runtime-bootstrap-settings', true)).toMatchObject({ trackingConfig: { baseUrl: 'https://team.invalid' } })
      // A connection test uses the saved connection, never what the form holds.
      expect(await app.invoke('test-tracking-connection', { ...DEFAULT_APP_SETTINGS,
        dataSource: { ...login, baseUrl: 'https://other.invalid', secretInput: 'typed' } })).toMatchObject({ ok: true, message: expect.stringMatching(/^Tested the saved connection/u) })
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(['https://team.invalid/api/session', 'https://team.invalid/api/devices'])
      expect(JSON.stringify(fetch.mock.calls)).not.toContain('typed')
      expect(await app.invoke('what3words', { action: 'session', key: 'synthetic-key' })).toEqual({ code: 'session' })
      expect(await app.invoke('what3words', { action: 'clearSession' })).toEqual({ code: 'cleared' })
      await expect(app.invoke('mission-store:create-mission', { name: 'Synthetic search' })).resolves.toMatchObject({ status: 'active' })
    })

    it('records an unlocked change without names, addresses or secrets in the log', async () => {
      const app = await startProtected()
      await protect(app)
      expect(await app.invoke('settings-access', { action: 'unlock', passphrase })).toMatchObject({ code: 'done' })
      const saved = await app.invoke('load-app-settings')
      await app.invoke('save-app-settings', { ...saved, missionDefaults: { ...saved.missionDefaults, adminRoster: ['Synthetic Admin'] },
        dataSource: { ...saved.dataSource, secretInput: 'synthetic-new', clearSecret: false } })
      expect(JSON.parse(text('settings.json')).protectedChanges).toEqual([
        { recordedAt: expect.any(String), authority: 'local_settings_passphrase', changed: ['rosters', 'tracking_login'] },
      ])
      await app.invoke('import-official-map-package', { sourcePath: 'synthetic' })
      await vi.waitFor(() => expect(text('logs/runtime.log')).toContain('protected_map_import'))
      for (const secret of [passphrase, 'synthetic-new', 'synthetic-saved', 'Synthetic Admin', 'team.invalid']) {
        expect(text('logs/runtime.log')).not.toContain(secret)
      }
    })

    it('accepts a temporary password mid-search while locked, without storing, logging or unlocking anything', async () => {
      const app = await startProtected()
      await protect(app)
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response('[]', {
        status: String(init?.body ?? '').includes('password=synthetic-temporary')
          || JSON.stringify(init?.headers).includes(Buffer.from('training:synthetic-temporary').toString('base64')) ? 200 : 401,
      }))
      expect(await app.invoke('temporary-tracking-login', { password: 'synthetic-temporary' })).toEqual({ code: 'noMission' })
      await app.invoke('mission-store:create-mission', { name: 'Synthetic search' })
      const before = [text('settings.json'), text('credentials.json')]
      expect(await app.invoke('temporary-tracking-login', {
        password: 'synthetic-temporary', baseUrl: 'https://other.invalid', email: 'other',
      })).toEqual({ code: 'active' })
      expect(await app.invoke('load-temporary-tracking-login')).toEqual({ code: 'active' })
      expect((await app.invoke('load-runtime-bootstrap-settings', true)).trackingConfig)
        .toEqual({ baseUrl: 'https://team.invalid', email: 'training', password: 'synthetic-temporary' })
      expect(await app.invoke('load-settings-access')).toMatchObject({ state: 'locked' })
      expect([text('settings.json'), text('credentials.json')]).toEqual(before)
      await vi.waitFor(() => expect(text('logs/runtime.log')).toContain('temporary_tracking_login_started'))
      expect(text('logs/runtime.log')).not.toContain('synthetic-temporary')
      expect(JSON.stringify(await app.invoke('load-app-settings'))).not.toContain('synthetic-temporary')
      // The server stops accepting it: the window's own tracking request reveals that.
      vi.mocked(globalThis.fetch).mockImplementation(async () => new Response('', { status: 401 }))
      await app.invoke('traccar-http-request', { requestId: '00000000-0000-4000-8000-000000000001', url: 'https://team.invalid/api/session', method: 'POST', headers: {},
        body: 'email=training&password=synthetic-temporary', timeoutMs: 1_000 })
      expect((await app.invoke('load-runtime-bootstrap-settings', true)).trackingConfig.password).toBe('synthetic-saved')
      expect(await app.invoke('load-temporary-tracking-login')).toEqual({ code: 'none' })
    })

    it('tells the window that a saved token cannot be replaced by a temporary password', async () => {
      const app = await startProtected()
      await protect(app)
      await app.invoke('settings-access', { action: 'unlock', passphrase })
      expect(await app.invoke('load-temporary-tracking-login')).toEqual({ code: 'none' })
      const saved = await app.invoke('load-app-settings')
      await app.invoke('save-app-settings', { ...saved,
        dataSource: { ...saved.dataSource, authMode: 'bearer', secretInput: 'synthetic-token', clearSecret: false } })
      expect(await app.invoke('load-temporary-tracking-login')).toEqual({ code: 'unavailable' })
    })

    it('ends a temporary password when its window closes', async () => {
      const app = await startProtected()
      await protect(app)
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response('[]', {
        status: /synthetic-saved|dHJhaW5pbmc6c3ludGhldGljLXNhdmVk/u.test(JSON.stringify([String(init?.body ?? ''), init?.headers])) ? 401 : 200,
      }))
      await app.invoke('mission-store:create-mission', { name: 'Synthetic search' })
      expect(await app.invoke('temporary-tracking-login', { password: 'synthetic-temporary' })).toEqual({ code: 'active' })
      app.event.sender.emit('destroyed')
      expect(await app.invoke('load-temporary-tracking-login')).toEqual({ code: 'none' })
    })

    it('checks again just before writing, after slow preparation', async () => {
      const app = await startProtected()
      await protect(app)
      await app.invoke('settings-access', { action: 'unlock', passphrase })
      const saved = await app.invoke('load-app-settings')
      const before = text('settings.json')
      const files = require('node:fs/promises') as typeof import('node:fs/promises')
      // Setup already spies on this, so wrap what it does rather than the spy itself.
      const read = vi.mocked(files.readFile).getMockImplementation() as typeof files.readFile
      vi.spyOn(files, 'readFile').mockImplementation((async (...input: Parameters<typeof read>) => {
        // The page reloads while Save is still reading.
        if (String(input[0]).endsWith('settings.json')) app.event.sender.emit('did-start-navigation', { isMainFrame: true })
        return read(...input)
      }) as typeof read)
      await expect(app.invoke('save-app-settings', { ...saved, missionDefaults: { ...saved.missionDefaults, adminRoster: ['Late'] } }))
        .rejects.toThrow(/settings are locked/iu)
      expect(text('settings.json')).toBe(before)
    })
  })

  it('never follows a tracking redirect to another server with the login [DON-219]', async () => {
    const handler = await loadConfiguredTraccarProxy()
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, {
      status: 307, headers: { location: 'https://other.invalid/api/session' },
    }))
    await expect(handler(createPackagedSenderEvent(), {
      url: 'https://traccar.example.test/api/session', method: 'POST', headers: {},
      body: 'email=training&password=synthetic', timeoutMs: null,
    })).rejects.toThrow(/redirected to a different address/iu)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' })
  })

  it('tells admin sign-off about every request that was not answered, whoever gave up [DON-220]', async () => {
    const authority = require('../../electron/admin-authority.cjs')
    const noteTrackingReply = vi.fn()
    vi.spyOn(authority, 'createAdminAuthority').mockReturnValue({ noteTrackingReply, noteSettingsSaved: vi.fn(), revokeAll: vi.fn() })
    const handler = await loadConfiguredTraccarProxy()
    const url = 'https://traccar.example.test/api/positions'
    const event = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 401 }))
    const send = (extra: object = {}) => handler(event, { url, method: 'GET', headers: {}, timeoutMs: null, ...extra })
    await vi.waitFor(async () => {
      await send()
      expect(noteTrackingReply).toHaveBeenCalledWith(url, 401)
    })
    noteTrackingReply.mockClear()

    fetch.mockRejectedValue(new TypeError('fetch failed'))
    await expect(send()).rejects.toThrow(/fetch failed/u)
    expect(noteTrackingReply.mock.calls).toEqual([[url, 0]])

    fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    await expect(send({ timeoutMs: 20 })).rejects.toThrow(/timed out/u)
    expect(noteTrackingReply.mock.calls).toEqual([[url, 0], [url, 0]])

    const requestId = '00000000-0000-4000-8000-000000000002'
    const calls = fetch.mock.calls.length
    const withdrawn = send({ requestId })
    const refused = expect(withdrawn).rejects.toThrow()
    await vi.waitFor(() => expect(fetch.mock.calls.length).toBe(calls + 1))
    await handler.cancel(event, requestId)
    await refused
    // The window's own timeout arrives as a cancellation, so this is no answer either.
    expect(noteTrackingReply.mock.calls).toEqual([[url, 0], [url, 0], [url, 0]])
  })

  it('hands admin sign-off a 200 only once its whole text is read, and its failure otherwise [DON-220]', async () => {
    const authority = require('../../electron/admin-authority.cjs')
    const noteTrackingReply = vi.fn()
    vi.spyOn(authority, 'createAdminAuthority').mockReturnValue({ noteTrackingReply, noteSettingsSaved: vi.fn(), revokeAll: vi.fn() })
    const handler = await loadConfiguredTraccarProxy()
    const url = 'https://traccar.example.test/api/positions'
    const event = { ...createPackagedSenderEvent(), sender: new EventEmitter() }
    const fetch = vi.spyOn(globalThis, 'fetch')
    /** A reply that starts well, and then ends as told. */
    const starts = (next: (controller: ReadableStreamDefaultController<Uint8Array>) => void, init?: ResponseInit) =>
      fetch.mockImplementation(async (_url, options) => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('[{"id":1'))
          options!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')))
          next(controller)
        },
      }), init))
    const calls = async (extra: object = {}) => {
      noteTrackingReply.mockClear()
      await handler(event, { url, method: 'GET', headers: {}, timeoutMs: null, ...extra }).catch(() => undefined)
      return noteTrackingReply.mock.calls.map(([, ...rest]) => rest)
    }
    starts((controller) => { controller.enqueue(new TextEncoder().encode('}]')); controller.close() })
    await vi.waitFor(async () => expect(await calls()).toEqual([[200], [200, '[{"id":1}]']]))
    // Whatever arrived is handed over as it is. Admin sign-off judges it.
    starts((controller) => controller.close())
    expect(await calls()).toEqual([[200], [200, '[{"id":1']])
    starts((controller) => controller.error(new Error('connection lost')))
    expect(await calls()).toEqual([[200], [0]])
    starts(() => undefined)
    expect(await calls({ timeoutMs: 20 })).toEqual([[200], [0]])
    starts(() => undefined, { headers: { 'content-length': String(1024 ** 3) } })
    expect(await calls()).toEqual([[200], [0]])

    const requestId = '00000000-0000-4000-8000-000000000003'
    starts(() => { setTimeout(() => void handler.cancel(event, requestId), 5) })
    expect(await calls({ requestId })).toEqual([[200], [0]])
  })

  it('stops reading an unsized Traccar reply as soon as it passes the size limit [DON-338]', async () => {
    let pulledChunks = 0
    const megabyte = new Uint8Array(1024 * 1024).fill(0x20)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1
        if (pulledChunks > 50) controller.close()
        else controller.enqueue(megabyte)
      },
    }), { status: 200 }))
    const traccarHandler = await loadConfiguredTraccarProxy()

    await expect(traccarHandler(createPackagedSenderEvent(), {
      url: 'https://traccar.example.test/api/positions',
      method: 'GET',
      headers: {},
      timeoutMs: null,
    })).rejects.toThrow(/Traccar response is too large/)
    // 5 MiB limit: the reader stops within a chunk or two of it, not at 50 MiB.
    expect(pulledChunks).toBeLessThanOrEqual(8)
  })

  it('reports a Traccar proxy timeout in words the history catch-up can act on [DON-338]', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('This operation was aborted', 'AbortError'))
      }, { once: true })
    }))
    const traccarHandler = await loadConfiguredTraccarProxy()

    await expect(traccarHandler(createPackagedSenderEvent(), {
      url: 'https://traccar.example.test/api/positions',
      method: 'GET',
      headers: {},
      timeoutMs: 50,
    })).rejects.toThrow('Traccar request timed out after 50 ms.')
  })

  it('keeps the active map readable while a separate candidate is checked [DON-144]', async () => {
    vi.stubEnv('SARTRACKER_ELECTRON_BLOCK_NETWORK', '1')
    mkdirSync(testUserDataPath, { recursive: true })
    const reportFile = path.join(testUserDataPath, 'error-reporting.json')
    writeFileSync(reportFile, JSON.stringify({ enabled: true, queue: [] }))
    const officialMapProxy = { close: vi.fn(), fetchOfficialMapTile: vi.fn(), invalidateSettings: vi.fn(),
      withPackageMutation: vi.fn((operation: () => Promise<unknown>) => operation()) }
    const importPackage = vi.fn(async () => {
      expect(officialMapProxy.withPackageMutation).not.toHaveBeenCalled()
      throw new Error('Synthetic import failure')
    })
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './official-map-proxy.cjs') return { createElectronOfficialMapProxy: () => officialMapProxy }
      if (request === './file-system.cjs') return { createElectronFileSystem: () => ({ importOfficialMapPackage: importPackage }) }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:import-official-map-package',
    )?.[1]).toEqual(expect.any(Function)))
    const handler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:import-official-map-package',
    )?.[1]
    await expect(handler(createPackagedSenderEvent(), {sourcePath: 'synthetic'})).rejects.toThrow('Synthetic import failure')
    expect(officialMapProxy.withPackageMutation).not.toHaveBeenCalled()
    const reporting = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:error-reporting',
    )?.[1]
    await expect(reporting({ senderFrame: { url: 'https://untrusted.invalid/' } })).rejects.toThrow()
    expect(await reporting(createPackagedSenderEvent())).toBe(true)
    await vi.waitFor(() => expect(readFileSync(reportFile, 'utf8')).toContain('map_preparation_failed'))
    expect(await reporting(createPackagedSenderEvent(), false)).toBe(false)
  })

  it('guards map settings changes without interrupting unrelated saves [DON-7]', async () => {
    const officialMapProxy = {
      close: vi.fn(),
      fetchOfficialMapTile: vi.fn(),
      invalidateSettings: vi.fn(),
      withPackageMutation: vi.fn((operation: () => Promise<unknown>) => operation()),
    }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      if (request === './official-map-proxy.cjs') {
        return { createElectronOfficialMapProxy: vi.fn(() => officialMapProxy) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:save-app-settings',
    )?.[1]).toEqual(expect.any(Function)))

    const saveSettingsHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:save-app-settings',
    )?.[1]
    await saveSettingsHandler(createPackagedSenderEvent(), {
      ...DEFAULT_APP_SETTINGS,
      dataSource: {
        ...DEFAULT_APP_SETTINGS.dataSource,
        providerType: 'none',
      },
    })

    expect(officialMapProxy.withPackageMutation).not.toHaveBeenCalled()
    await saveSettingsHandler(createPackagedSenderEvent(), {
      ...DEFAULT_APP_SETTINGS,
      officialMaps: {
        ...DEFAULT_APP_SETTINGS.officialMaps,
        sourceType: 'mapgenie_file',
        sourcePath: '/synthetic-missing-provider.json',
      },
    })
    expect(officialMapProxy.withPackageMutation).toHaveBeenCalledOnce()
  })

  it('keeps renderer diagnostic fields from overriding app-owned metadata [DON-237]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:record-diagnostic-event',
    )?.[1]).toEqual(expect.any(Function)))

    const recordHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:record-diagnostic-event',
    )?.[1]
    await recordHandler(createPackagedSenderEvent(), {
      event: 'basemap_changed',
      category: 'map',
      ts: '2026-07-06T10:00:00.000Z',
      fields: {
        category: 'spoofed',
        rendererTimestamp: 'spoofed',
        token: 'secret-token',
      },
    })

    const runtimeLog = readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8')
    expect(runtimeLog).toContain('"category":"map"')
    expect(runtimeLog).toContain('"rendererTimestamp":"2026-07-06T10:00:00.000Z"')
    expect(runtimeLog).not.toContain('spoofed')
    expect(runtimeLog).not.toContain('secret-token')
  })

  it('flushes fatal main-process errors before relaunching and exiting [DON-236]', async () => {
    const processOn = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseEvidenceFence: (() => void) | undefined
    const markRendererUnavailable = vi.fn(() => new Promise<void>((resolve) => {
      releaseEvidenceFence = resolve
    }))
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(processOn.mock.calls
      .filter(([eventName]) => eventName === 'uncaughtException')
      .map(([, listener]) => listener)
      .find((listener) => String(listener).includes('handleFatalMainProcessError')),
    ).toEqual(expect.any(Function)))

    const uncaughtHandler = processOn.mock.calls
      .filter(([eventName]) => eventName === 'uncaughtException')
      .map(([, listener]) => listener)
      .find((listener) => String(listener).includes('handleFatalMainProcessError')) as
      | ((error: Error) => Promise<void>)
      | undefined
    expect(uncaughtHandler).toEqual(expect.any(Function))

    void uncaughtHandler?.(new Error('fatal token=secret-token'))
    await vi.waitFor(() => {
      expect(
        readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8'),
      ).toContain('uncaught_exception')
      expect(markRendererUnavailable).toHaveBeenCalledOnce()
    })
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    releaseEvidenceFence?.()
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(1))

    const crashLog = readFileSync(
      path.join(testUserDataPath, 'crashes', 'crash-log.json'),
      'utf8',
    )
    const runtimeLog = readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8')
    expect(crashLog).toContain('uncaughtException')
    expect(crashLog).not.toContain('secret-token')
    expect(runtimeLog).toContain('uncaught_exception')
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker runtime fault',
      expect.stringContaining('fatal runtime fault'),
    )
    expect(electronMock.app.relaunch).toHaveBeenCalledTimes(1)
    expect(electronMock.app.exit).toHaveBeenCalledWith(1)
  })

  it('shows the fatal error and exits when crash evidence recording rejects', async () => {
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
      recordDurably: vi.fn().mockRejectedValue(
        new Error('startup evidence utility process exited'),
      ),
    }
    const runtimeLog = {
      append: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
    }
    const markRendererUnavailable = vi.fn(async () => undefined)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    let unhandledRejectionHandler: ((reason: unknown) => void) | undefined
    await vi.waitFor(() => {
      unhandledRejectionHandler = processOn.mock.calls
        .filter(([eventName]) => eventName === 'unhandledRejection')
        .map(([, listener]) => listener)
        .find((listener) => String(listener).includes('handleFatalMainProcessError')) as
        | ((reason: unknown) => void)
        | undefined
      expect(unhandledRejectionHandler).toBeDefined()
    })

    unhandledRejectionHandler?.(new Error('fatal runtime fault'))

    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker runtime fault',
      expect.stringContaining('fault details may not have been saved'),
    ))
    expect(crashLog.recordDurably).toHaveBeenCalledOnce()
    expect(crashLog.record).not.toHaveBeenCalled()
    expect(markRendererUnavailable).toHaveBeenCalledOnce()
    expect(electronMock.app.relaunch).toHaveBeenCalledOnce()
    expect(electronMock.app.exit).toHaveBeenCalledWith(1)
  })

  it.each([
    { terminationError: null, expectedTitle: 'SAR Tracker runtime fault', relaunches: true },
    {
      interrupted: true,
      terminationError: new Error('recovering writer could not be reaped'),
      expectedTitle: 'SAR Tracker could not restart safely',
      relaunches: false,
    },
    {
      terminationError: new Error('evidence writer could not be reaped'),
      expectedTitle: 'SAR Tracker could not restart safely',
      relaunches: false,
    },
  ])('bounds a stalled or interrupted fatal evidence write and respects writer exit: $expectedTitle', async ({
    interrupted = false,
    terminationError,
    expectedTitle,
    relaunches,
  }) => {
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '42.0.0',
    })
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    let releaseWindowLoad!: () => void
    const windowLoad = new Promise<void>((resolve) => { releaseWindowLoad = resolve })
    const loadWindow = vi.fn(() => windowLoad)
    const electronMock = createElectronMock(vi.fn(), undefined, true, [], loadWindow)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
      recordDurably: vi.fn(() => interrupted ? Promise.reject(new Error('interrupted')) : new Promise<void>(() => {})),
    }
    const runtimeLog = {
      append: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
    }
    const markRendererUnavailable = vi.fn(async () => undefined)
    const startupEvidenceService = {
      interrupted,
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn(async () => {
        if (terminationError !== null) throw terminationError
      }),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    let unhandledRejectionHandler: ((reason: unknown) => void) | undefined
    await vi.waitFor(() => {
      unhandledRejectionHandler = processOn.mock.calls
        .filter(([eventName]) => eventName === 'unhandledRejection')
        .map(([, listener]) => listener)
        .find((listener) => String(listener).includes('handleFatalMainProcessError')) as
        | ((reason: unknown) => void)
        | undefined
      expect(unhandledRejectionHandler).toBeDefined()
    })

    // Crash capture is installed before asynchronous store/window startup finishes.
    // Do not advance the startup watchdog while real filesystem work is pending.
    await vi.waitFor(() => expect(loadWindow).toHaveBeenCalledOnce())
    expect(electronMock.BrowserWindow.mock.results[0]?.value.show).not.toHaveBeenCalled()
    expect(crashLog.recordDurably).not.toHaveBeenCalled()
    releaseWindowLoad()
    await vi.waitFor(() => {
      expect(crashLog.record).not.toHaveBeenCalled()
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
      expect(electronMock.BrowserWindow.mock.results[0]?.value.show).toHaveBeenCalledOnce()
    })
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    vi.useFakeTimers()
    unhandledRejectionHandler?.(new Error('fatal runtime fault'))
    await vi.advanceTimersByTimeAsync(0)
    if (!interrupted) {
      expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(9_999)
      expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
    }

    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      expectedTitle,
      relaunches
        ? expect.stringContaining('fault details may not have been saved')
        : expect.stringContaining('diagnostic writer could not be stopped'),
    ))
    expect(startupEvidenceService.terminate).toHaveBeenCalledOnce()
    expect(markRendererUnavailable).toHaveBeenCalledOnce()
    if (relaunches) {
      expect(electronMock.app.relaunch).toHaveBeenCalledOnce()
      expect(electronMock.app.exit).toHaveBeenCalledWith(1)
    } else {
      expect(electronMock.app.relaunch).not.toHaveBeenCalled()
      expect(electronMock.app.exit).not.toHaveBeenCalled()
    }
  })

  it('does not relaunch a fatal runtime when the durable evidence fence fails', async () => {
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const markRendererUnavailable = vi.fn().mockRejectedValue(
      new Error('mission store unavailable'),
    )
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    let uncaughtHandler: ((error: Error) => void) | undefined
    await vi.waitFor(() => {
      uncaughtHandler = processOn.mock.calls
        .filter(([eventName]) => eventName === 'uncaughtException')
        .map(([, listener]) => listener)
        .find((listener) => String(listener).includes('handleFatalMainProcessError')) as
      | ((error: Error) => void)
      | undefined
      expect(uncaughtHandler).toBeDefined()
    })

    uncaughtHandler?.(new Error('fatal persistence fault'))

    await vi.waitFor(() => {
      expect(markRendererUnavailable).toHaveBeenCalledOnce()
      expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
        'SAR Tracker could not restart safely',
        expect.stringContaining('kept the current process open'),
      )
    })
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
  })

  it('bounds a stalled fatal renderer evidence fence and keeps the process open', async () => {
    vi.useFakeTimers()
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '42.0.0',
    })
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const heldFence = new Promise<void>(() => {})
    const markRendererUnavailable = vi.fn(() => heldFence)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
      recordDurably: vi.fn(async () => undefined),
    }
    const runtimeLog = {
      append: vi.fn(async () => undefined),
      appendDurable: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
    }
    const startupEvidenceService = {
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn(async () => undefined),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: vi.fn(async () => undefined) }) }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(async () => undefined),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    let uncaughtHandler: ((error: Error) => void) | undefined
    await vi.waitFor(() => {
      uncaughtHandler = processOn.mock.calls
        .filter(([eventName]) => eventName === 'uncaughtException')
        .map(([, listener]) => listener)
        .find((listener) => String(listener).includes('handleFatalMainProcessError')) as
        | ((error: Error) => void)
        | undefined
      expect(uncaughtHandler).toBeDefined()
    })
    // Let startup finish first: the 10 s advance below must exercise only the
    // fatal fence bound, not a startup-stage watchdog on a slow runner.
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalled())

    uncaughtHandler?.(new Error('fatal runtime fault'))
    await vi.advanceTimersByTimeAsync(0)
    expect(markRendererUnavailable).toHaveBeenCalledOnce()
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(9_999)
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not restart safely',
      expect.stringContaining('could not be marked safely'),
    ))
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
  })

  it('keeps a withheld fatal relaunch and the held lock when a later fault arrives', async () => {
    vi.useFakeTimers()
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '42.0.0' })
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      markCleanExit: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
      recordDurably: vi.fn(() => new Promise<void>(() => {})),
    }
    const runtimeLog = { append: vi.fn(async () => undefined), readRecent: vi.fn(async () => []) }
    const startupEvidenceService = {
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn().mockRejectedValue(new Error('evidence writer could not be reaped')),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    const fatalHandler = await findFatalHandler(processOn, 'unhandledRejection')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })

    fatalHandler(new Error('first fatal fault'))
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not restart safely',
      expect.stringContaining('diagnostic writer could not be stopped'),
    ))

    // The helper is now mid-terminate: every later write fails immediately.
    crashLog.recordDurably.mockRejectedValue(new Error('Startup evidence utility process is not available.'))
    fatalHandler(new Error('second fatal fault'))
    await vi.advanceTimersByTimeAsync(10_000)

    expect(startupEvidenceService.terminate).toHaveBeenCalledOnce()
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()

    // Neither an ordinary quit nor a second launch may release the held lock.
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    const quitEvent = { preventDefault: vi.fn() }
    beforeQuitHandler(quitEvent)
    await vi.advanceTimersByTimeAsync(0)
    expect(quitEvent.preventDefault).toHaveBeenCalledOnce()
    expect(crashLog.markCleanExit).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    const secondInstanceHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'second-instance',
    )?.[1]
    electronMock.dialog.showErrorBox.mockClear()
    secondInstanceHandler()
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not restart safely',
      expect.stringContaining('diagnostic writer could not be stopped'),
    )
  })

  it('lets the second concurrent crash record finish before exiting [DON-449]', async () => {
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const logs = createInMemoryStartupLogs()
    let release!: () => void
    const held = new Promise<undefined>(resolve => { release = () => resolve(undefined) })
    logs.crashLog.record.mockResolvedValueOnce(undefined).mockImplementationOnce(() => held)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { ...originalLoad(request, parent, isMain), createCrashLog: () => logs.crashLog }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    const fatal = await findFatalHandler(processOn, 'unhandledRejection')
    fatal(new Error('first fatal fault'))
    fatal(new Error('second fatal fault'))
    try {
      await vi.waitFor(() => expect(logs.crashLog.record).toHaveBeenCalledTimes(2))
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(electronMock.app.exit).not.toHaveBeenCalled()
    } finally { release() }
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(1))
    expect(electronMock.app.relaunch).toHaveBeenCalledOnce()
  })

  it('handles concurrent fatal faults with one response and one relaunch', async () => {
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    const fatalHandler = await findFatalHandler(processOn, 'unhandledRejection')

    fatalHandler(new Error('first fatal fault'))
    fatalHandler(new Error('second fatal fault'))
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(1))

    expect(electronMock.app.relaunch).toHaveBeenCalledOnce()
    expect(electronMock.app.exit).toHaveBeenCalledOnce()
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledOnce()
    expect(readFileSync(path.join(testUserDataPath, 'crashes', 'crash-log.json'), 'utf8'))
      .toContain('second fatal fault')
  })

  it('does not mark a session clean when quitting after a withheld fatal relaunch', async () => {
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const coordinator = rendererTeardownCoordinatorStub()
    coordinator.markRendererUnavailable.mockRejectedValue(new Error('mission store unavailable'))
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => coordinator }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    const fatalHandler = await findFatalHandler(processOn, 'uncaughtException')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    fatalHandler(new Error('fatal persistence fault'))
    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not restart safely',
      expect.stringContaining('kept the current process open'),
    ))

    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    expect(() => readFileSync(path.join(testUserDataPath, 'crashes', 'last-clean-exit'), 'utf8'))
      .toThrow(/ENOENT/u)
    expect(readFileSync(path.join(testUserDataPath, 'crashes', 'active-session'), 'utf8'))
      .toMatch(/^\d{4}-\d{2}-\d{2}T/u)
  })

  it('still exits when the clean-exit marker cannot be written, leaving the session unclean', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const { crashLog, runtimeLog } = createInMemoryStartupLogs()
    crashLog.markCleanExit.mockRejectedValue(
      Object.assign(new Error('Startup evidence utility process is not available.'), {
        code: 'ERR_SARTRACKER_EVIDENCE_WORKER',
      }),
    )
    const startupEvidenceService = {
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn(async () => undefined),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
    expect(crashLog.markCleanExit).toHaveBeenCalledOnce()
    expect(runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
      event: 'clean_exit_marker_unavailable',
    }))
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
  })

  it('keeps the process and lock when the evidence writer cannot be stopped at quit', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const { crashLog, runtimeLog } = createInMemoryStartupLogs()
    const startupEvidenceService = {
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn().mockRejectedValue(new Error('Startup evidence utility process could not be reaped.')),
      terminate: vi.fn(async () => undefined),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not close safely',
      expect.stringContaining('diagnostic writer could not be confirmed stopped'),
    ))
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    beforeQuitHandler({ preventDefault: vi.fn() })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(startupEvidenceService.close).toHaveBeenCalledOnce()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    // The mission store has closed by now, so tracking ended too [audit B1].
    expect(electronMock.dialog.showErrorBox).toHaveBeenLastCalledWith(
      'SAR Tracker could not close safely',
      expect.stringMatching(/^TRACKING HAS STOPPED/u),
    )
  })

  it('reports saved crash evidence when only the runtime log write stays pending', async () => {
    vi.useFakeTimers()
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: '42.0.0' })
    const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const startupRuntimeLog = { append: vi.fn(async () => undefined), readRecent: vi.fn(async () => []) }
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
      recordDurably: vi.fn(async () => undefined),
    }
    const startupEvidenceService = {
      crashLog,
      runtimeLog: startupRuntimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn(async () => undefined),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinatorStub() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    const fatalHandler = await findFatalHandler(processOn, 'unhandledRejection')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    startupRuntimeLog.append.mockImplementation(() => new Promise<undefined>(() => {}))

    fatalHandler(new Error('fatal runtime fault'))
    await vi.advanceTimersByTimeAsync(10_000)

    await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker runtime fault',
      expect.stringContaining('Crash evidence was saved'),
    ))
    expect(startupEvidenceService.terminate).toHaveBeenCalledOnce()
    expect(electronMock.app.relaunch).toHaveBeenCalledOnce()
  })

  it('fences every unfinalized mission before opening after an unclean shutdown', async () => {
    mkdirSync(path.join(testUserDataPath, 'crashes'), { recursive: true })
    writeFileSync(
      path.join(testUserDataPath, 'crashes', 'crash-log.json'),
      JSON.stringify([{
        ts: '2026-08-26T14:00:00.000Z',
        kind: 'uncaughtException',
        summary: 'previous fatal runtime',
      }]),
      'utf8',
    )
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseEvidenceFence: (() => void) | undefined
    const markRendererUnavailable = vi.fn(() => new Promise<void>((resolve) => {
      releaseEvidenceFence = resolve
    }))
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => expect(markRendererUnavailable).toHaveBeenCalledOnce())
    expect(electronMock.BrowserWindow).not.toHaveBeenCalled()
    releaseEvidenceFence?.()
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
  })

  it.each([
    ['blocks a mission whose renderer held evidence', true, true, { state: 'critical', reason: 'renderer_pending_evidence_lost' }],
    ['leaves a mission healthy when nothing was held (Eamonn, 13.5)', false, true, { state: 'healthy', reason: null }],
    ['stays conservative for a profile last run by 13.5 (no marker protocol)', false, false, { state: 'critical', reason: 'renderer_pending_evidence_lost' }],
  ] as const)('after an unclean restart, %s [DON-318]', async (_name, held, protocol, expected) => {
    const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
      readonly createElectronMissionStore: (input: { readonly userDataPath: string }) => {
        readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
        readonly setRendererEvidencePending: (input: {
          readonly mission_id: string
          readonly pending: boolean
        }) => Promise<void>
        readonly establishRendererEvidenceProtocol: () => Promise<void>
        readonly close: () => void
      }
    }
    mkdirSync(testUserDataPath, { recursive: true })
    const seedStore = createElectronMissionStore({ userDataPath: testUserDataPath })
    const mission = await seedStore.createMission({ name: 'Unclean restart evidence' })
    if (protocol) await seedStore.establishRendererEvidenceProtocol()
    if (held) await seedStore.setRendererEvidencePending({ mission_id: mission.id, pending: true })
    seedStore.close()
    const { createCrashLog } = require('../../electron/crash-log.cjs') as {
      readonly createCrashLog: (input: { readonly userDataPath: string }) => {
        readonly markSessionStart: () => Promise<void>
      }
    }
    await createCrashLog({ userDataPath: testUserDataPath }).markSessionStart()
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const healthHandler = electronMock.ipcMain.handle.mock.calls.find(
      ([channel]) => channel === 'sartracker:mission-store:get-ingest-evidence-health',
    )?.[1]

    await expect(healthHandler(createPackagedSenderEvent(), mission.id)).resolves.toMatchObject(expected)
  })

  it('reserves interrupted cleanup before review IPC without waiting for row batches', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const order: string[] = []
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = {
      append: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
    }
    const sessionManager = {
      ...archiveReviewSessionManagerStub(),
      sweepStartup: vi.fn(async () => { order.push('plaintext-sweep') }),
    }
    const cleanupCompletion = new Promise<void>(() => undefined)
    const startInterruptedMissionCleanupRecovery = vi.fn(async () => {
      order.push('cleanup-recovery-started')
      return { started: true, count: 1, completion: cleanupCompletion }
    })
    const registerArchiveReviewIpcHandlers = vi.fn(() => {
      order.push('review-ipc-registered')
    })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createCrashLog: () => crashLog }
      }
      if (request === './runtime-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => runtimeLog }
      }
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
      }
      if (request === './archive-cleanup-startup.cjs') {
        return { startInterruptedMissionCleanupRecovery }
      }
      if (request === './archive-review-ipc.cjs') return { registerArchiveReviewIpcHandlers }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())

    expect(startInterruptedMissionCleanupRecovery).toHaveBeenCalledWith(expect.objectContaining({
      missionStore: expect.any(Object),
      sessionManager,
      onFailure: expect.any(Function),
    }))
    expect(order).toEqual([
      'plaintext-sweep',
      'cleanup-recovery-started',
      'review-ipc-registered',
    ])
  })

  it('stops a writable shared profile before session startup, with local recovery guidance [DON-437]', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const createStartupEvidenceService = vi.fn()
    const createElectronMissionStore = vi.fn()
    const temporaryProfile = path.join(testUserDataPath, 'temporary-profile')
    vi.spyOn(require('node:fs'), 'mkdtempSync').mockImplementation(() => {
      mkdirSync(temporaryProfile, { recursive: true })
      return temporaryProfile
    })
    vi.spyOn(require('node:fs'), 'statfsSync').mockReturnValue({ type: 0x6a656a63 })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './profile-writability.cjs') {
        return { ...originalLoad(request, parent, isMain), removeStaleTemporaryProfiles: vi.fn() }
      }
      if (request === './startup-evidence-service.cjs') return { createStartupEvidenceService }
      if (request === './mission-store.cjs') return { createElectronMissionStore }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))
    expect(createStartupEvidenceService).not.toHaveBeenCalled()
    expect(createElectronMissionStore).not.toHaveBeenCalled()
    expectStartupFailureWindow(electronMock, expect.stringContaining('shared folder'))
    expectStartupFailureWindow(electronMock, expect.stringContaining('local disk'))
    expectStartupFailureWindow(electronMock, expect.stringContaining('Preserve'))
    expect(electronMock.app.setPath).toHaveBeenCalledWith('userData', temporaryProfile)
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
  })

  it('explains an unwritable profile instead of exiting silently as a duplicate launch [DON-285]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const setPath = vi.fn()
    Object.assign(electronMock.app, { setPath })
    const createElectronMissionStore = vi.fn()
    // Keep the temporary profile inside this test's own folder.
    const temporaryProfile = path.join(testUserDataPath, 'temporary-profile')
    vi.spyOn(require('node:fs'), 'mkdtempSync').mockImplementation(() => {
      mkdirSync(temporaryProfile, { recursive: true })
      return temporaryProfile
    })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './profile-writability.cjs') {
        const actual = originalLoad(request, parent, isMain)
        return {
          ...actual,
          checkProfileWritable: () => ({ writable: false, code: 'EACCES' }),
          removeStaleTemporaryProfiles: vi.fn(),
        }
      }
      if (request === './mission-store.cjs') return { createElectronMissionStore }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => {
      expectStartupFailureWindow(electronMock, expect.stringContaining('cannot write to its data folder'))
      expect(startupProcessExit).toHaveBeenCalledWith(1)
    })
    expectStartupFailureWindow(electronMock, expect.stringContaining(testUserDataPath))
    // Chromium needs a writable profile even to show the message; the team's
    // profile itself is left untouched.
    expect(setPath).toHaveBeenCalledWith('userData', temporaryProfile)
    expect(electronMock.app.requestSingleInstanceLock).toHaveBeenCalled()
    expect(createElectronMissionStore).not.toHaveBeenCalled()
    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
  })

  it('still explains an unwritable profile when no temporary folder can be made either [DON-285]', () => {
    const electronMock = createElectronMock(vi.fn(), undefined, false)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './profile-writability.cjs') {
        const actual = originalLoad(request, parent, isMain)
        return {
          ...actual,
          checkProfileWritable: () => ({ writable: false, code: 'ENOSPC' }),
          removeStaleTemporaryProfiles: vi.fn(),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load
    vi.spyOn(require('node:fs'), 'mkdtempSync').mockImplementation(() => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
    })

    require('../../electron/main.cjs')

    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker cannot start',
      expect.stringMatching(/disk is full/iu),
    )
    expect(electronMock.app.exit).toHaveBeenCalledWith(1)
    expect(electronMock.app.requestSingleInstanceLock).not.toHaveBeenCalled()
  })

  it('refuses an incompatible mission-store schema without entering a relaunch loop [DON-260]', async () => {
    vi.stubEnv('SARTRACKER_ELECTRON_BLOCK_NETWORK', '1')
    mkdirSync(testUserDataPath, { recursive: true })
    const reportFile = path.join(testUserDataPath, 'error-reporting.json')
    writeFileSync(reportFile, JSON.stringify({ enabled: true, queue: [] }))
    const startupError = new Error(
      'Cannot open mission store created by newer mission store schema 6; this build supports schema 5.',
    )
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      if (request === './mission-store.cjs') {
        return {
          createElectronMissionStore: vi.fn(() => {
            throw startupError
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => {
      expectStartupFailureWindow(electronMock, expect.stringContaining(startupError.message))
      expect(startupProcessExit).toHaveBeenCalledWith(1)
    })

    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    const crashLog = readFileSync(
      path.join(testUserDataPath, 'crashes', 'crash-log.json'),
      'utf8',
    )
    const runtimeLog = readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8')
    expect(crashLog).toContain('"kind": "startupFailure"')
    expect(crashLog).toContain(startupError.message)
    expect(runtimeLog).toContain('"event":"startup_failure"')
    expect(runtimeLog).not.toContain('unhandled_rejection')
    expect(readFileSync(reportFile, 'utf8')).toContain('"code":"startup_failure"')
  })

  it('reports the timed-out startup step when startup diagnostics remain held', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const crashLog = { hadUncleanShutdown: vi.fn(async () => false), record: vi.fn(async () => undefined) }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const createRuntimeLog = vi.fn(() => runtimeLog)
    const createCrashLog = vi.fn(() => crashLog)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: () => held }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(10_000)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/storage diagnostics initialization.*10 seconds.*does not mean the mission data is damaged/iu),
    )
    expect(startupProcessExit).toHaveBeenCalledWith(1)
    expect(createCrashLog).toHaveBeenCalledTimes(1)
    expect(createRuntimeLog).toHaveBeenCalledTimes(1)
  })

  it('waits for dismissal of the startup fault window before exiting', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(vi.fn(), undefined, true, [], undefined, undefined, false)
    const crashLog = { hadUncleanShutdown: vi.fn(async () => false), record: vi.fn(async () => undefined) }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: () => held }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(10_000)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/storage diagnostics initialization.*10 seconds/iu),
    )
    expect(startupProcessExit).not.toHaveBeenCalled()

    const failureWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const closeHandler = failureWindow?.once.mock.calls.find(([eventName]) => eventName === 'closed')?.[1]
    closeHandler?.()
    await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))

    expect(runtimeLog.append).toHaveBeenCalledWith({
      level: 'error',
      event: 'startup_failure_dialog_closed',
      fields: {},
    })
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('routes an app quit request during a startup fault through the dismissal path', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(vi.fn(), undefined, true, [], undefined, undefined, false)
    const crashLog = { hadUncleanShutdown: vi.fn(async () => false), record: vi.fn(async () => undefined) }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: () => held }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(10_000)
    expectStartupFailureWindow(electronMock, expect.stringMatching(/10 seconds/iu))

    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    expect(beforeQuitHandler).toEqual(expect.any(Function))
    const quitEvent = { preventDefault: vi.fn() }
    beforeQuitHandler(quitEvent)

    // Cmd+Q must not skip the evidence wait: it closes the fault window, and
    // the ordinary dismissal path then settles evidence and exits.
    expect(quitEvent.preventDefault).toHaveBeenCalledOnce()
    const failureWindow = electronMock.BrowserWindow.mock.results[0]?.value
    expect(failureWindow.close).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))
    expect(runtimeLog.append).toHaveBeenCalledWith({
      level: 'error',
      event: 'startup_failure_dialog_closed',
      fields: {},
    })
  })

  it('bounds stuck evidence writes after the operator closes the startup fault window', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(vi.fn(), undefined, true, [], undefined, undefined, false)
    const crashLog = { hadUncleanShutdown: vi.fn(async () => false), record: vi.fn(async () => undefined) }
    const runtimeLog = { append: vi.fn(() => held) }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: () => held }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(10_000)
    expectStartupFailureWindow(electronMock, expect.stringMatching(/storage diagnostics initialization/iu))
    expect(startupProcessExit).not.toHaveBeenCalled()

    const faultWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const closeListener = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:startup-failure-close',
    )?.[1]
    closeListener?.({ sender: faultWindow.webContents })
    expect(faultWindow.close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(startupProcessExit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(startupProcessExit).toHaveBeenCalledWith(1)
    expect(electronMock.ipcMain.removeListener).toHaveBeenCalledWith(
      'sartracker:startup-failure-close',
      closeListener,
    )
  })

  it('keeps the single-instance process open when a startup writer cannot be reaped', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(vi.fn(), undefined, true, [], undefined, undefined, false)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      record: vi.fn(() => held),
    }
    const runtimeLog = { append: vi.fn(() => held) }
    const startupEvidenceService = {
      crashLog,
      runtimeLog,
      ready: Promise.resolve(),
      close: vi.fn(async () => undefined),
      terminate: vi.fn().mockRejectedValue(new Error('writer exit was not confirmed')),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-evidence-service.cjs') {
        return { createStartupEvidenceService: () => startupEvidenceService }
      }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: () => held }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(10_000)
    expectStartupFailureWindow(electronMock, expect.stringMatching(/10 seconds/iu))
    expect(startupProcessExit).not.toHaveBeenCalled()

    const failureWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const closeListener = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:startup-failure-close',
    )?.[1]
    closeListener?.({ sender: failureWindow.webContents })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(startupEvidenceService.terminate).not.toHaveBeenCalled()
    expect(startupProcessExit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    await vi.waitFor(() => expect(startupEvidenceService.terminate).toHaveBeenCalledOnce())
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not close safely',
      expect.stringContaining('diagnostic writer could not be confirmed stopped'),
    )
    expect(startupProcessExit).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    expect(electronMock.app.quit).not.toHaveBeenCalled()

    // A second launch routed here must see why nothing opens, not a silent no-op.
    electronMock.dialog.showErrorBox.mockClear()
    const secondInstanceHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'second-instance',
    )?.[1]
    secondInstanceHandler()
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not close safely',
      expect.stringContaining('Do not launch another copy'),
    )
  })

  it('bounds a crash-record write only after it remains pending for the evidence deadline', async () => {
    vi.useFakeTimers()
    const heldCrashWrite = new Promise<never>(() => {})
    const startupError = new Error('mission store could not initialize')
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(() => heldCrashWrite),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: vi.fn(async () => undefined) }) }
      }
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: vi.fn(() => { throw startupError }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(0)
    expectStartupFailureWindow(electronMock, expect.stringMatching(/contact support/iu))
    expect(startupProcessExit).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(9_999)
    expect(startupProcessExit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(crashLog.record).toHaveBeenCalledOnce()
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('uses Electron error reporting for a readiness rejection before application logs exist', async () => {
    const readinessError = new Error(
      'Could not open /home/fieldoperator/profile token=private-startup-token',
    )
    const electronMock = createElectronMock(vi.fn())
    electronMock.app.whenReady.mockRejectedValue(readinessError)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))

    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not start',
      expect.stringMatching(/could not open its operational data safely/iu),
    )
    // Before ready, the profile path is looked up once for the GPU preference
    // [DON-288] and the writability probe [DON-285], which removes its probe
    // file; no application log is created before readiness.
    expect(electronMock.app.getPath.mock.calls).toEqual([['userData']])
    expect(readdirSync(testUserDataPath)).toEqual([])
  })

  it('opens the normal window after a 3.5-second readiness delay without a post-shell timeout', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    let resolveReady: () => void = () => {
      throw new Error('Electron readiness was not released by the test.')
    }
    const readiness = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const electronMock = createElectronMock(
      vi.fn(),
      undefined,
      true,
      [],
      undefined,
      () => { monotonicNow = 10_500 },
    )
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    electronMock.app.whenReady.mockReturnValue(readiness)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(3_500)
    monotonicNow = 3_500
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    resolveReady()
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const window = electronMock.BrowserWindow.mock.results[0]?.value
    expect(window.show).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(electronMock.app.on).toHaveBeenCalledWith(
      'before-quit',
      expect.any(Function),
    ))

    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
  })

  it('starts the 10-second watchdog after readiness, excluding module-load and readiness delay', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    let resolveReady: () => void = () => {
      throw new Error('Electron readiness was not released by the test.')
    }
    const readiness = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const held = new Promise<never>(() => {})
    const initializeDiagnostics = vi.fn(() => held)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.app.whenReady.mockReturnValue(readiness)
    const crashLog = { hadUncleanShutdown: vi.fn(async () => false), record: vi.fn(async () => undefined) }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: initializeDiagnostics }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    monotonicNow = 3_500
    resolveReady()
    await vi.advanceTimersByTimeAsync(0)
    expect(initializeDiagnostics).toHaveBeenCalledOnce()

    monotonicNow = 13_499
    await vi.advanceTimersByTimeAsync(9_999)
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    monotonicNow = 13_500
    await vi.advanceTimersByTimeAsync(1)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/storage diagnostics initialization.*10 seconds/iu),
    )
    expect(runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
      event: 'startup_failure',
      fields: expect.objectContaining({
        stage: 'storage diagnostics initialization',
        timeoutMs: 10_000,
      }),
    }))
    await Promise.resolve()
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('keeps activation and window-close events from bypassing the startup fault response', async () => {
    vi.useFakeTimers()
    const held = new Promise<never>(() => {})
    const initializeDiagnostics = vi.fn(() => held)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: initializeDiagnostics }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(initializeDiagnostics).toHaveBeenCalledOnce())
    const activateHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'activate',
    )?.[1]
    const allWindowsClosedHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'window-all-closed',
    )?.[1]

    await activateHandler()
    allWindowsClosedHandler()

    expect(electronMock.BrowserWindow).not.toHaveBeenCalled()
    expect(electronMock.app.quit).not.toHaveBeenCalled()
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(10_000)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/storage diagnostics initialization.*10 seconds/iu),
    )
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('does not start the pre-window watchdog until Electron is ready', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    let resolveReady: () => void = () => {
      throw new Error('Electron readiness was not released by the test.')
    }
    const readiness = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const startupError = new Error('test startup stopped after readiness')
    const initializeDiagnostics = vi.fn(async () => undefined)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.app.whenReady.mockReturnValue(readiness)
    electronMock.app.isReady.mockReturnValue(false)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: initializeDiagnostics }) }
      }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: vi.fn(() => { throw startupError }) }
      }
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    monotonicNow = 20_000
    await vi.advanceTimersByTimeAsync(20_000)

    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    expect(initializeDiagnostics).not.toHaveBeenCalled()

    monotonicNow = 20_001
    electronMock.app.isReady.mockReturnValue(true)
    resolveReady()
    await vi.advanceTimersByTimeAsync(0)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/could not open its operational data safely/iu),
    )
    expect(initializeDiagnostics).toHaveBeenCalledOnce()
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('starts independent diagnostics and crash-state reads in parallel', async () => {
    vi.useFakeTimers()
    let releaseDiagnostics: (() => void) | undefined
    const diagnosticsInitialization = new Promise<void>((resolve) => {
      releaseDiagnostics = resolve
    })
    const startupError = new Error('stop after startup state inspection')
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const initializeDiagnostics = vi.fn(() => diagnosticsInitialization)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: initializeDiagnostics }) }
      }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: vi.fn(() => { throw startupError }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(0)

    expect(initializeDiagnostics).toHaveBeenCalledOnce()
    expect(crashLog.hadUncleanShutdown).toHaveBeenCalledOnce()
    releaseDiagnostics?.()
    await vi.advanceTimersByTimeAsync(0)
    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/could not open its operational data safely/iu),
    )
  })

  it('attributes a synchronous SQLite store constructor that returns after the shared deadline', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const missionStoreFactory = vi.fn(() => {
      monotonicNow = 10_001
      return {
        info: vi.fn(async () => ({ schema_version: 1 })),
        getActiveMission: vi.fn(async () => null),
      }
    })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({
          initialize: vi.fn(async () => undefined),
          recordRestart: vi.fn(async () => undefined),
        }) }
      }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: missionStoreFactory }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(0)

    expect(missionStoreFactory).toHaveBeenCalledOnce()
    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/mission store open and migration.*10 seconds/iu),
    )
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('applies the same watchdog to a later active-mission read', async () => {
    vi.useFakeTimers()
    let monotonicNow = 0
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    const held = new Promise<never>(() => {})
    const initializeDiagnostics = vi.fn(async () => undefined)
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const createCrashLog = vi.fn(() => crashLog)
    const createRuntimeLog = vi.fn(() => runtimeLog)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './runtime-log.cjs') return { createRuntimeLog }
      if (request === './crash-log.cjs') return { createCrashLog }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: initializeDiagnostics }) }
      }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: () => ({
          info: vi.fn(async () => ({ schema_version: 1 })),
          getActiveMission: vi.fn(() => held),
        }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(0)
    monotonicNow = 10_000
    await vi.advanceTimersByTimeAsync(10_000)

    expect(initializeDiagnostics).toHaveBeenCalledOnce()
    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/active mission lookup.*10 seconds/iu),
    )
    await Promise.resolve()
    expect(startupProcessExit).toHaveBeenCalledWith(1)
    expect(createCrashLog).toHaveBeenCalledTimes(1)
    expect(createRuntimeLog).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['operational window content load', 'load'],
    ['operational renderer availability fence', 'fence'],
    // DON-354: the page loads but its script never mounts the first screen.
    ['map screen start', 'mount'],
  ] as const)('keeps the operational window hidden when %s times out', async (heldStage, heldStep) => {
    const holdLoad = heldStep === 'load'
    vi.useFakeTimers()
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173'
    const held = new Promise<never>(() => {})
    const electronMock = createElectronMock(
      vi.fn(), undefined, true, [], holdLoad ? () => held : undefined,
      undefined, undefined, heldStep !== 'mount',
    )
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const storageDiagnostics = {
      initialize: vi.fn(async () => undefined),
      configurePolling: vi.fn(async () => undefined),
      configureStore: vi.fn(async () => undefined),
      recordRestart: vi.fn(async () => undefined),
      readSupportSnapshot: vi.fn(async () => ({})),
    }
    const missionStore = new Proxy({
      info: vi.fn(async () => ({ schema_version: 1 })),
      getActiveMission: vi.fn(async () => null),
    }, {
      get(target, property) {
        if (property === 'then') return undefined
        if (property in target) return target[property as keyof typeof target]
        return vi.fn(async () => undefined)
      },
    })
    const proxyFactory = () => new Proxy({}, {
      get(_target, property) {
        if (property === 'then') return undefined
        return vi.fn(async () => undefined)
      },
    })
    const settingsStore = {
      loadRuntimeBootstrapSettings: vi.fn(async () => ({ trackingPollIntervalMs: 10_000 })),
      loadAppSettings: vi.fn(async () => ({ missionDefaults: { adminRoster: [] } })),
    }
    const rendererTeardownCoordinator = {
      markRendererUnavailable: vi.fn(async () => undefined),
      markRendererAvailable: heldStep === 'fence' ? vi.fn(() => held) : vi.fn(async () => undefined),
      prepare: vi.fn(async () => undefined),
      ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    const archiveReviewSessionManager = {
      sweepStartup: vi.fn(async () => undefined),
      closeForSender: vi.fn(async () => undefined),
      hasReviewActivity: vi.fn(() => false),
      open: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
      read: vi.fn(async () => undefined),
      recordMutationDenied: vi.fn(async () => undefined),
      acquireCleanupLease: vi.fn(async () => ({ release: vi.fn() })),
      beginCorrectionSnapshotUse: vi.fn(async () => ({ release: vi.fn() })),
      completeCorrectionSnapshot: vi.fn(async () => undefined),
      prepareClose: vi.fn(async () => undefined),
      dispose: vi.fn(),
    }
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './startup-watchdog.cjs') return originalLoad(request, parent, isMain)
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './crash-log.cjs') {
        return { createCrashLog: () => crashLog, isRendererFaultReason: () => false }
      }
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => storageDiagnostics }
      }
      if (request === './settings-store.cjs') {
        return { createElectronSettingsStore: () => settingsStore }
      }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: () => missionStore }
      }
      if (request === './renderer-teardown-coordinator.cjs') {
        return { createRendererTeardownCoordinator: () => rendererTeardownCoordinator }
      }
      if (request === './runtime-files.cjs') {
        return { createElectronRuntimeFiles: proxyFactory }
      }
      if (request === './file-system.cjs') {
        return { createElectronFileSystem: proxyFactory }
      }
      if (request === './archive-review-sessions.cjs') {
        return { createArchiveReviewSessionManager: () => archiveReviewSessionManager }
      }
      if (request === './archive-cleanup-startup.cjs') {
        return { startInterruptedMissionCleanupRecovery: async () => ({ completion: Promise.resolve() }) }
      }
      if (request === './official-map-proxy.cjs') {
        return { createElectronOfficialMapProxy: proxyFactory }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.advanceTimersByTimeAsync(0)
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    expect(electronMock.BrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ show: false }),
    )
    await vi.advanceTimersByTimeAsync(10_000)

    expectStartupFailureWindow(
      electronMock,
      heldStep === 'mount'
        ? expect.stringMatching(/map screen did not start within 10 seconds.*Reinstall SAR Tracker/su)
        : expect.stringMatching(new RegExp(`${heldStage}.*10 seconds`, 'iu')),
    )
    expect(startupProcessExit).toHaveBeenCalledWith(1)
    expect(electronMock.BrowserWindow.mock.results[0]?.value.show).not.toHaveBeenCalled()
  })

  it('keeps the C01 response deadline bounded when the wall clock moves backwards', async () => {
    vi.useFakeTimers()
    let wallClockMovedBackwards = false
    let monotonicNow = 0
    const originalDateNow = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() =>
      originalDateNow() - (wallClockMovedBackwards ? 60_000 : 0),
    )
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicNow)
    const held = new Promise<never>(() => {})
    const crashLog = {
      hadUncleanShutdown: vi.fn(() => held),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({
          initialize: () => new Promise((resolve) => setTimeout(() => {
            monotonicNow = 2_500
            wallClockMovedBackwards = true
            resolve(undefined)
          }, 2_500)),
        }) }
      }
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(2_500)
    expect(crashLog.hadUncleanShutdown).toHaveBeenCalledOnce()
    expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
    monotonicNow = 10_000
    await vi.advanceTimersByTimeAsync(7_500)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/previous crash-state inspection.*10 seconds/iu),
    )
    expect(runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
      event: 'startup_failure',
      fields: expect.objectContaining({
        stage: 'previous crash-state inspection',
        timeoutMs: 10_000,
      }),
    }))
    expect(startupProcessExit).toHaveBeenCalledWith(1)
  })

  it('shows the C01 startup fault before blocked crash and runtime log writes settle', async () => {
    vi.useFakeTimers()
    let releaseHeld: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve
    })
    const crashLog = {
      hadUncleanShutdown: vi.fn(() => held),
      record: vi.fn(() => held),
    }
    const runtimeLog = { append: vi.fn(() => held) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: vi.fn(async () => undefined) }) }
      }
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(crashLog.hadUncleanShutdown).toHaveBeenCalledOnce()
    expect(crashLog.record).toHaveBeenCalledOnce()
    expect(runtimeLog.append).toHaveBeenCalled()
    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/previous crash-state inspection.*10 seconds/iu),
    )
    await vi.advanceTimersByTimeAsync(300)
    expect(startupProcessExit).not.toHaveBeenCalled()
    releaseHeld?.()
    await vi.waitFor(() => expect(startupProcessExit).toHaveBeenCalledWith(1))
  })

  it('exits after the bounded wait when startup failure evidence writes stay held', async () => {
    vi.useFakeTimers()
    const held = new Promise<void>(() => {})
    const startupError = new Error('SQLITE_BUSY: mission store startup lock is held.')
    const crashLog = {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      record: vi.fn(async () => undefined),
    }
    const runtimeLog = { append: vi.fn(() => held) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './storage-diagnostics.cjs') {
        return { createStorageDiagnostics: () => ({ initialize: vi.fn(async () => undefined) }) }
      }
      if (request === './crash-log.cjs') return { createCrashLog: () => crashLog }
      if (request === './runtime-log.cjs') return { createRuntimeLog: () => runtimeLog }
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: vi.fn(() => { throw startupError }) }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(9_999)

    expectStartupFailureWindow(
      electronMock,
      expect.stringMatching(/preserve the profile and contact support/iu),
    )
    expect(crashLog.record).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'startupFailure',
      summary: expect.stringContaining(startupError.message),
    }))
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(startupProcessExit).toHaveBeenCalledWith(1)
    expect(electronMock.app.exit).not.toHaveBeenCalled()
  })

  it('identifies non-regular startup evidence without claiming mission data is corrupt', async () => {
    const startupError = Object.assign(
      new Error('Startup storage evidence path is not a regular file.'),
      { code: 'ERR_SARTRACKER_NON_REGULAR_FILE' },
    )
    const runtimeLog = { append: vi.fn(async () => undefined) }
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './mission-store.cjs') {
        return { createElectronMissionStore: vi.fn(() => { throw startupError }) }
      }
      if (request === './runtime-log.cjs') {
        return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => runtimeLog }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => {
      expectStartupFailureWindow(
        electronMock,
        expect.stringMatching(/startup evidence file safely.*No mission-data corruption was confirmed/iu),
      )
      expect(runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        event: 'startup_failure',
        fields: expect.objectContaining({ code: 'ERR_SARTRACKER_NON_REGULAR_FILE' }),
      }))
      expect(startupProcessExit).toHaveBeenCalledWith(1)
    })
  })

  it('keeps utility-process bootstrap failure visible without main-process crash-log I/O', async () => {
    Object.defineProperty(process.versions, 'electron', {
      configurable: true,
      value: '40.0.0',
    })
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.utilityProcess.fork.mockImplementation(() => {
      throw new Error('could not start utility process')
    })
    const createCrashLog = vi.fn(() => { throw new Error('main-process crash log must not be opened') })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './crash-log.cjs') {
        return { createCrashLog, isRendererFaultReason: vi.fn() }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => {
      expectStartupFailureWindow(
        electronMock,
        expect.stringMatching(/could not safely initialize its isolated startup evidence writer.*No mission-data corruption was confirmed/iu),
      )
      expect(electronMock.app.exit).toHaveBeenCalledWith(1)
    })
    expect(createCrashLog).not.toHaveBeenCalled()
  })

  it('keeps arbitrary startup-failure detail out of the operator dialog [DON-260]', async () => {
    const startupError = new Error(
      'Could not open /home/fieldoperator/mission-store.sqlite token=private-startup-token',
    )
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      if (request === './mission-store.cjs') {
        return {
          createElectronMissionStore: vi.fn(() => {
            throw startupError
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')

    await vi.waitFor(() => {
      expectStartupFailureWindow(
        electronMock,
        'SAR Tracker could not open its operational data safely. Preserve the profile and contact support before retrying. The application will now close.',
      )
      expect(startupProcessExit).toHaveBeenCalledWith(1)
    })

    expect(electronMock.app.relaunch).not.toHaveBeenCalled()
    const crashLog = readFileSync(
      path.join(testUserDataPath, 'crashes', 'crash-log.json'),
      'utf8',
    )
    expect(crashLog).not.toContain('fieldoperator')
    expect(crashLog).not.toContain('private-startup-token')
    expect(crashLog).toContain('[redacted]')
  })

  it('flushes the clean-exit marker before quitting [DON-236]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })

    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    const event = { preventDefault: vi.fn() }
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([createdWindow])
    beforeQuitHandler(event)
    await vi.waitFor(() => expect(createdWindow.webContents.send).toHaveBeenCalledOnce())
    expect(electronMock.app.exit).not.toHaveBeenCalled()
    const [, request] = createdWindow.webContents.send.mock.calls[0]
    const acknowledgementHandler = electronMock.ipcMain.on.mock.calls.find(
      ([channel]) => channel === 'sartracker:app-runtime-teardown-ready',
    )?.[1]
    acknowledgementHandler(
      { sender: createdWindow.webContents },
      { requestId: request.requestId, ok: true },
    )
    await vi.waitFor(() => {
      expect(electronMock.app.exit).toHaveBeenCalledWith(0)
    })

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(
      readFileSync(path.join(testUserDataPath, 'crashes', 'last-clean-exit'), 'utf8'),
    ).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('does not mark a renderer-crash session clean until its evidence fence is durable [DON-276]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseEvidenceFence: (() => void) | undefined
    const evidenceFence = new Promise<void>((resolve) => {
      releaseEvidenceFence = resolve
    })
    const markRendererUnavailable = vi.fn(() => evidenceFence)
    const ensureUnexpectedRendererLossFenced = vi.fn(() => evidenceFence)
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable,
            markRendererAvailable: vi.fn(),
            ensureUnexpectedRendererLossFenced,
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    const rendererGoneHandler = createdWindow.webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'render-process-gone',
    )?.[1]
    rendererGoneHandler({}, { reason: 'oom', exitCode: 137 })
    await vi.waitFor(() => expect(markRendererUnavailable).toHaveBeenCalledOnce())

    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => expect(ensureUnexpectedRendererLossFenced).toHaveBeenCalledOnce())
    expect(electronMock.app.exit).not.toHaveBeenCalledWith(0)
    releaseEvidenceFence?.()
    await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
  })

  it('cancels marker opens and flushes the mission before waiting for viewing-copy cleanup [DON-394]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    let releaseCleanup: () => void = () => undefined
    const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve })
    const order: string[] = []
    const closeViewer = vi.fn(() => {
      order.push('clean up copies')
      return cleanup
    })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      const loaded = originalLoad(request, parent, isMain)
      if (request === './marker-attachment-viewer.cjs') {
        return {
          ...loaded,
          createMarkerAttachmentViewer: () => ({
            prepare: async () => {},
            cancelOpens: () => { order.push('cancel opens') },
            close: closeViewer,
          }),
        }
      }
      if (request === './mission-store.cjs') {
        return {
          ...loaded,
          createElectronMissionStore(options: unknown) {
            const store = loaded.createElectronMissionStore(options)
            return {
              ...store,
              async prepareClose() {
                await store.prepareClose()
                order.push('flush mission')
              },
            }
          },
        }
      }
      return loaded
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    const quit = electronMock.app.on.mock.calls.find(([name]) => name === 'before-quit')?.[1]
    try {
      quit({ preventDefault: vi.fn() })
      await vi.waitFor(() => expect(closeViewer).toHaveBeenCalledOnce())
      expect(order).toEqual(['cancel opens', 'flush mission', 'clean up copies'])
      expect(electronMock.app.exit).not.toHaveBeenCalled()
    } finally {
      releaseCleanup()
      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
    }
  })

  it('refuses app quit when neither renderer drain nor durable fallback succeeds', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    const prepare = vi.fn(async () => {
      throw new Error('database unavailable')
    })
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare,
            markRendererUnavailable: vi.fn(),
            markRendererAvailable: vi.fn(),
            ensureUnexpectedRendererLossFenced: vi.fn(),
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => {
      expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
    })
    const createdWindow = electronMock.BrowserWindow.mock.results[0]?.value
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([createdWindow])
    const beforeQuitHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'before-quit',
    )?.[1]
    beforeQuitHandler({ preventDefault: vi.fn() })

    await vi.waitFor(() => {
      expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
        'SAR Tracker could not close safely',
        expect.stringContaining('kept the current process open'),
      )
    })
    expect(electronMock.app.exit).not.toHaveBeenCalled()
  })

  it('keeps crash and runtime logging wired when macOS activate recreates a window [DON-236]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') {
        return electronMock
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())

    const activateHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'activate',
    )?.[1]
    await activateHandler()

    const recreatedWindow = electronMock.BrowserWindow.mock.results[1]?.value
    expect(recreatedWindow.webContents.on).toHaveBeenCalledWith(
      'render-process-gone',
      expect.any(Function),
    )
  })

  it('refuses macOS renderer recreation when the prior crash fence still cannot become durable [DON-276]', async () => {
    const electronMock = createElectronMock(vi.fn(), undefined, true)
    electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
    const ensureUnexpectedRendererLossFenced = vi.fn().mockRejectedValue(
      new Error('marker storage unavailable'),
    )
    Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
      if (request === 'electron') return electronMock
      if (request === './renderer-teardown-coordinator.cjs') {
        return {
          createRendererTeardownCoordinator: () => ({
            prepare: vi.fn(),
            markRendererUnavailable: vi.fn(),
            markRendererAvailable: vi.fn(),
            ensureUnexpectedRendererLossFenced,
            dispose: vi.fn(),
          }),
        }
      }
      return originalLoad(request, parent, isMain)
    }) as typeof Module._load

    require('../../electron/main.cjs')
    await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledOnce())
    const activateHandler = electronMock.app.on.mock.calls.find(
      ([eventName]) => eventName === 'activate',
    )?.[1]

    await expect(activateHandler()).resolves.toBeUndefined()
    expect(electronMock.BrowserWindow).toHaveBeenCalledOnce()
    expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
      'SAR Tracker could not restore safely',
      expect.stringContaining('kept the replacement window closed'),
    )
    // The refusal schedules its diagnostic asynchronously. Observe that write
    // before teardown removes the profile that owns it.
    await vi.waitFor(() => {
      expect(readFileSync(path.join(testUserDataPath, 'logs', 'runtime.log'), 'utf8'))
        .toContain('renderer_restore_blocked')
    })
  })

  describe('renderer crash recovery [M-45]', () => {
    /** Loads main with in-memory logs and returns the first window's crash handler. */
    async function loadWithRendererCrash(
      platform: NodeJS.Platform,
      sessionManager?: ReturnType<typeof archiveReviewSessionManagerStub>,
    ) {
      Object.defineProperty(process, 'platform', { value: platform })
      const processOn = vi.spyOn(process, 'on')
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      const logs = createInMemoryStartupLogs()
      const coordinator = rendererTeardownCoordinatorStub()
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        if (request === './crash-log.cjs') {
          return { ...originalLoad(request, parent, isMain), createCrashLog: () => logs.crashLog }
        }
        if (request === './runtime-log.cjs') {
          return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => logs.runtimeLog }
        }
        if (request === './renderer-teardown-coordinator.cjs') {
          return { createRendererTeardownCoordinator: () => coordinator }
        }
        if (sessionManager !== undefined && request === './archive-review-sessions.cjs') {
          return { createArchiveReviewSessionManager: vi.fn(() => sessionManager) }
        }
        if (sessionManager !== undefined && request === './archive-review-ipc.cjs') {
          return { registerArchiveReviewIpcHandlers: vi.fn() }
        }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      await vi.waitFor(() => {
        expect(electronMock.app.on).toHaveBeenCalledWith('before-quit', expect.any(Function))
      })
      const handlerFor = (eventName: string) => electronMock.app.on.mock.calls.find(
        ([name]) => name === eventName,
      )?.[1]
      const crashWindow = (index: number) => {
        const window = electronMock.BrowserWindow.mock.results[index]?.value
        return window.webContents.on.mock.calls.find(
          ([eventName]: [string]) => eventName === 'render-process-gone',
        )?.[1] as (event: unknown, details: { reason: string, exitCode: number }) => void
      }
      electronMock.BrowserWindow.getAllWindows.mockReturnValue([])
      return { electronMock, logs, coordinator, handlerFor, crashWindow, processOn }
    }

    /** A promise the test settles by hand, to hold a recovery step open. */
    function deferred() {
      let resolve: () => void = () => undefined
      const promise = new Promise<void>((settle) => { resolve = settle })
      return { promise, resolve }
    }

    /** Counts the "map window reopened" notices shown so far. */
    function reopenNotices(electronMock: ReturnType<typeof createElectronMock>) {
      return electronMock.dialog.showMessageBox.mock.calls.filter(
        (args: Array<{ title?: string }>) => args.some((arg) => arg?.title === 'SAR Tracker map window reopened'),
      ).length
    }

    it('does not reopen the window when a quit starts while recovery waits on its fences [DON-359]', async () => {
      const { electronMock, logs, coordinator, handlerFor, crashWindow } =
        await loadWithRendererCrash('linux')
      const fence = deferred()
      coordinator.ensureUnexpectedRendererLossFenced.mockImplementation(() => fence.promise)

      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => expect(coordinator.ensureUnexpectedRendererLossFenced).toHaveBeenCalled())
      handlerFor('before-quit')({ preventDefault: vi.fn() })
      fence.resolve()

      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
      await new Promise((settle) => setTimeout(settle, 20))
      expect(electronMock.BrowserWindow).toHaveBeenCalledOnce()
      expect(reopenNotices(electronMock)).toBe(0)
      expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        event: 'renderer_window_recovery_cancelled',
      }))
    })

    it('does not reopen the window when a fatal fault starts while recovery waits [DON-359]', async () => {
      const { electronMock, coordinator, crashWindow, processOn } =
        await loadWithRendererCrash('linux')
      const fence = deferred()
      coordinator.ensureUnexpectedRendererLossFenced.mockImplementation(() => fence.promise)

      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => expect(coordinator.ensureUnexpectedRendererLossFenced).toHaveBeenCalled())
      const fatal = await findFatalHandler(processOn, 'uncaughtException')
      fatal(new Error('fatal during recovery'))
      fence.resolve()

      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(1))
      await new Promise((settle) => setTimeout(settle, 20))
      expect(electronMock.BrowserWindow).toHaveBeenCalledOnce()
      expect(reopenNotices(electronMock)).toBe(0)
    })

    it('restores again when the replacement crashes before it is ready, with one notice [DON-359]', async () => {
      const { electronMock, logs, coordinator, crashWindow } = await loadWithRendererCrash('linux')
      const firstReplacementReady = deferred()
      coordinator.markRendererAvailable
        .mockImplementationOnce(() => firstReplacementReady.promise)

      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(coordinator.markRendererAvailable).toHaveBeenCalled())
      crashWindow(1)({}, { reason: 'oom', exitCode: 137 })
      firstReplacementReady.resolve()

      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(3))
      await vi.waitFor(() => expect(reopenNotices(electronMock)).toBe(1))
      await new Promise((settle) => setTimeout(settle, 20))
      expect(reopenNotices(electronMock)).toBe(1)
      const windows = electronMock.BrowserWindow.mock.results.map((result) => result.value)
      expect(windows.filter((window) => !window.isDestroyed())).toHaveLength(1)
      expect(windows[2].isDestroyed()).toBe(false)
      expect(electronMock.dialog.showErrorBox).not.toHaveBeenCalled()
      expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        event: 'renderer_window_recovery_superseded',
      }))
    })

    it('keeps a newer crash\'s archive cleanup fence when an older restore finishes [DON-359]', async () => {
      const secondSenderCleanup = deferred()
      const sessionManager = {
        ...archiveReviewSessionManagerStub(),
        closeForSender: vi.fn((senderId: number) =>
          (senderId === 2 ? secondSenderCleanup.promise : Promise.resolve())),
      }
      const { electronMock, coordinator, crashWindow } = await loadWithRendererCrash('linux', sessionManager)
      const firstReplacementReady = deferred()
      coordinator.markRendererAvailable
        .mockImplementationOnce(() => firstReplacementReady.promise)
      await vi.waitFor(() => expect(crashWindow(0)).toBeTypeOf('function'))

      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
      // Each window has its own renderer, so its archive plaintext has its own sender.
      electronMock.BrowserWindow.mock.results[1]!.value.webContents.id = 2
      await vi.waitFor(() => expect(coordinator.markRendererAvailable).toHaveBeenCalled())
      crashWindow(1)({}, { reason: 'oom', exitCode: 137 })
      expect(sessionManager.closeForSender).toHaveBeenCalledWith(2)
      firstReplacementReady.resolve()

      await new Promise((settle) => setTimeout(settle, 50))
      // The second sender's plaintext is not swept yet: no window may open.
      expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2)
      expect(reopenNotices(electronMock)).toBe(0)

      secondSenderCleanup.resolve()
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(3))
      await vi.waitFor(() => expect(reopenNotices(electronMock)).toBe(1))
    })

    it('reopens the map window on Linux with a notice instead of quitting silently', async () => {
      const { electronMock, logs, coordinator, handlerFor, crashWindow } =
        await loadWithRendererCrash('linux')

      crashWindow(0)({}, { reason: 'oom', exitCode: 137 })
      handlerFor('window-all-closed')()

      expect(electronMock.app.quit).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
      expect(coordinator.ensureUnexpectedRendererLossFenced).toHaveBeenCalled()
      await vi.waitFor(() => expect(electronMock.dialog.showMessageBox).toHaveBeenCalledWith(
        electronMock.BrowserWindow.mock.results[1]?.value,
        expect.objectContaining({
          type: 'warning',
          message: expect.stringContaining('ran out of memory'),
          detail: expect.stringContaining('check that tracking is live'),
        }),
      ))
      expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        event: 'renderer_window_recovered',
        fields: expect.objectContaining({ reason: 'oom' }),
      }))
    })

    it('never records a renderer-crash session as a clean exit, even after recovery', async () => {
      const { electronMock, logs, handlerFor, crashWindow } = await loadWithRendererCrash('linux')

      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
      handlerFor('before-quit')({ preventDefault: vi.fn() })

      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(logs.crashLog.markCleanExit).not.toHaveBeenCalled()
    })

    it('does not reopen a window when the crash happens during an app quit', async () => {
      const { electronMock, logs, handlerFor, crashWindow } = await loadWithRendererCrash('linux')

      handlerFor('before-quit')({ preventDefault: vi.fn() })
      crashWindow(0)({}, { reason: 'crashed', exitCode: 11 })

      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(0))
      expect(electronMock.BrowserWindow).toHaveBeenCalledOnce()
      expect(logs.crashLog.markCleanExit).not.toHaveBeenCalled()
    })

    it('stops reopening after repeated crashes and says so before closing', async () => {
      const { electronMock, logs, crashWindow } = await loadWithRendererCrash('linux')

      for (let attempt = 0; attempt < 3; attempt += 1) {
        crashWindow(attempt)({}, { reason: 'crashed', exitCode: 11 })
        await vi.waitFor(() =>
          expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(attempt + 2))
      }
      crashWindow(3)({}, { reason: 'crashed', exitCode: 11 })

      await vi.waitFor(() => expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
        'SAR Tracker map window keeps crashing',
        expect.stringContaining('Start SAR Tracker again'),
      ))
      expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(4)
      await vi.waitFor(() => expect(electronMock.app.quit).toHaveBeenCalled())
      expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        event: 'renderer_window_recovery_limit_reached',
      }))
    })

    it('also reopens the window on macOS without waiting for a dock click', async () => {
      const { electronMock, crashWindow } = await loadWithRendererCrash('darwin')

      crashWindow(0)({}, { reason: 'killed', exitCode: 9 })

      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(electronMock.dialog.showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ message: expect.stringContaining('was stopped') }),
      ))
    })
  })

  describe('fatal fault relaunch target [M-46]', () => {
    afterEach(() => {
      delete process.env.APPIMAGE
    })

    /** Triggers the fatal handler and waits for the exit decision. */
    async function triggerFatal() {
      const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      const handler = await findFatalHandler(processOn, 'uncaughtException')
      handler(new Error('fatal'))
      await vi.waitFor(() => expect(electronMock.app.exit).toHaveBeenCalledWith(1))
      return electronMock
    }

    it('relaunches the AppImage file itself after a fatal fault', async () => {
      process.env.APPIMAGE = '/home/team/SAR-Tracker.AppImage'

      const electronMock = await triggerFatal()

      expect(electronMock.app.relaunch).toHaveBeenCalledWith({
        execPath: '/home/team/SAR-Tracker.AppImage',
        args: process.argv.slice(1),
      })
    })

    it('writes the relaunch decision to the runtime log before exiting [DON-359]', async () => {
      const processOn = vi.spyOn(process, 'on').mockImplementation(() => process)
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      const logs = createInMemoryStartupLogs()
      const order: string[] = []
      logs.runtimeLog.append.mockImplementation(async (entry: { event: string }) => {
        await Promise.resolve()
        order.push(entry.event)
      })
      electronMock.app.exit.mockImplementation(() => { order.push('exit') })
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        if (request === './runtime-log.cjs') {
          return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => logs.runtimeLog }
        }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      const handler = await findFatalHandler(processOn, 'uncaughtException')
      handler(new Error('fatal'))
      await vi.waitFor(() => expect(order).toContain('exit'))

      expect(order.indexOf('fatal_relaunch_requested')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('fatal_relaunch_requested')).toBeLessThan(order.indexOf('exit'))
    })

    it('relaunches the current executable when not running from an AppImage', async () => {
      delete process.env.APPIMAGE

      const electronMock = await triggerFatal()

      expect(electronMock.app.relaunch).toHaveBeenCalledWith()
    })
  })

  describe('hung renderer escalation [M-48]', () => {
    /** Loads main and returns the escalation hook it gave the teardown coordinator. */
    async function loadWithCapturedEscalation(response: number) {
      const electronMock = createElectronMock(vi.fn(), undefined, true)
      electronMock.dialog.showMessageBox.mockResolvedValue({ response })
      const logs = createInMemoryStartupLogs()
      let dependencies: { onDrainOverdue?: (input: unknown) => Promise<string> } | undefined
      Module._load = ((request: string, parent: NodeJS.Module | null, isMain: boolean) => {
        if (request === 'electron') return electronMock
        if (request === './crash-log.cjs') {
          return { ...originalLoad(request, parent, isMain), createCrashLog: () => logs.crashLog }
        }
        if (request === './runtime-log.cjs') {
          return { ...originalLoad(request, parent, isMain), createRuntimeLog: () => logs.runtimeLog }
        }
        if (request === './renderer-teardown-coordinator.cjs') {
          return {
            createRendererTeardownCoordinator: (input: typeof dependencies) => {
              dependencies = input
              return rendererTeardownCoordinatorStub()
            },
          }
        }
        return originalLoad(request, parent, isMain)
      }) as typeof Module._load
      require('../../electron/main.cjs')
      await vi.waitFor(() => expect(dependencies?.onDrainOverdue).toEqual(expect.any(Function)))
      return { electronMock, logs, onDrainOverdue: dependencies!.onDrainOverdue! }
    }

    it('asks the operator to wait or close now, attached to the map window, and closes now on request', async () => {
      const { electronMock, logs, onDrainOverdue } = await loadWithCapturedEscalation(1)
      const signal = new AbortController().signal
      const owner = { isDestroyed: () => false }
      const webContents = {}
      electronMock.BrowserWindow.fromWebContents.mockImplementation(
        (contents: unknown) => (contents === webContents ? owner : null),
      )

      await expect(onDrainOverdue({ requestId: 'r1', reason: 'app_quit', webContents, signal }))
        .resolves.toBe('abandon')

      // A parent window makes the macOS dialog asynchronous, so the signal can close it [DON-361].
      expect(electronMock.dialog.showMessageBox).toHaveBeenCalledWith(owner, expect.objectContaining({
        type: 'warning',
        title: 'SAR Tracker is not responding',
        buttons: ['Wait', 'Close now'],
        defaultId: 0,
        cancelId: 0,
        signal,
        detail: expect.stringContaining('possibly missing'),
      }))
      await vi.waitFor(() => {
        expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
          event: 'renderer_drain_overdue',
          fields: expect.objectContaining({ reason: 'app_quit' }),
        }))
        expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
          event: 'renderer_drain_abandoned',
        }))
      })
    })

    it('offers Reload now, not Close now, when a reload is waiting [DON-361]', async () => {
      const { electronMock, onDrainOverdue } = await loadWithCapturedEscalation(1)

      await expect(onDrainOverdue({
        requestId: 'r1', reason: 'renderer_reload', webContents: {}, signal: new AbortController().signal,
      })).resolves.toBe('abandon')

      const options = electronMock.dialog.showMessageBox.mock.calls.at(-1)?.at(-1) as {
        message: string, detail: string, buttons: string[]
      }
      expect(options.buttons).toEqual(['Wait', 'Reload now'])
      expect(options.message).toContain('cannot reload yet')
      expect(`${options.message} ${options.detail}`).not.toMatch(/close/iu)
    })

    it('logs a failed question and shows a fallback once, while still blocking the close [DON-361]', async () => {
      const { electronMock, logs, onDrainOverdue } = await loadWithCapturedEscalation(0)
      electronMock.dialog.showMessageBox.mockRejectedValue(new TypeError('dialog unavailable'))
      const input = { requestId: 'r1', reason: 'window_close', webContents: {}, signal: new AbortController().signal }

      await expect(onDrainOverdue(input)).resolves.toBe('wait')
      await expect(onDrainOverdue(input)).resolves.toBe('wait')

      expect(electronMock.dialog.showErrorBox).toHaveBeenCalledOnce()
      expect(electronMock.dialog.showErrorBox).toHaveBeenCalledWith(
        'SAR Tracker is not responding',
        expect.stringContaining('possibly missing'),
      )
      await vi.waitFor(() => expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
        level: 'error',
        event: 'renderer_drain_escalation_failed',
        fields: expect.objectContaining({ requestId: 'r1', name: 'TypeError' }),
      })))
    })

    it('keeps waiting when the operator chooses Wait', async () => {
      const { onDrainOverdue } = await loadWithCapturedEscalation(0)

      await expect(onDrainOverdue({
        requestId: 'r1', reason: 'window_close', webContents: {}, signal: new AbortController().signal,
      })).resolves.toBe('wait')
    })

    it('records when the map window stops and starts responding', async () => {
      const { electronMock, logs } = await loadWithCapturedEscalation(0)
      // Teardown coordination is registered before async desktop setup creates the window.
      await vi.waitFor(() => expect(electronMock.BrowserWindow).toHaveBeenCalled())
      const window = electronMock.BrowserWindow.mock.results[0]?.value
      const handlerFor = (eventName: string) => window.on.mock.calls.find(
        ([name]: [string]) => name === eventName,
      )?.[1] as () => void

      handlerFor('unresponsive')()
      handlerFor('responsive')()

      await vi.waitFor(() => {
        expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
          level: 'warn', event: 'renderer_unresponsive',
        }))
        expect(logs.runtimeLog.append).toHaveBeenCalledWith(expect.objectContaining({
          event: 'renderer_responsive',
        }))
      })
    })
  })
})

function createPackagedSenderEvent() {
  return {
    senderFrame: { url: pathToFileURL(path.join(process.cwd(), 'dist', 'index.html')).toString() },
    sender: {},
  }
}

function seedSettings(settings: Record<string, unknown>) {
  mkdirSync(testUserDataPath, { recursive: true })
  writeFileSync(path.join(testUserDataPath, 'settings.json'), JSON.stringify(settings), 'utf8')
}

function removeTestProcessListeners(
  eventName: 'uncaughtException' | 'unhandledRejection',
): void {
  for (const listener of process.listeners(eventName)) {
    if (!originalProcessListeners[eventName].has(listener)) {
      process.removeListener(eventName, listener)
    }
  }
}

/** Provides the closed archive-review manager shape used by main lifecycle tests. */
function archiveReviewSessionManagerStub() {
  return {
    acquireCleanupLease: vi.fn(() => ({ missionId: 'mission-1', release: vi.fn() })),
    beginCorrectionSnapshotUse: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn(),
    closeForSender: vi.fn(async () => undefined),
    completeCorrectionSnapshot: vi.fn(),
    open: vi.fn(),
    hasReviewActivity: vi.fn(() => false),
    prepareClose: vi.fn(async () => undefined),
    read: vi.fn(),
    recordMutationDenied: vi.fn(() => true),
    sweepStartup: vi.fn(async () => undefined),
  }
}

/** Provides an immediately acknowledged renderer-teardown coordinator. */
/** Returns the main-process fatal handler registered for one process event. */
async function findFatalHandler(
  processOn: ReturnType<typeof vi.spyOn>,
  eventName: 'uncaughtException' | 'unhandledRejection',
): Promise<(error: unknown) => void> {
  let handler: ((error: unknown) => void) | undefined
  await vi.waitFor(() => {
    handler = processOn.mock.calls
      .filter(([name]: unknown[]) => name === eventName)
      .map(([, listener]: unknown[]) => listener)
      .find((listener: unknown) => String(listener).includes('handleFatalMainProcessError')) as
      | ((error: unknown) => void)
      | undefined
    expect(handler).toBeDefined()
  })
  return handler as (error: unknown) => void
}

function rendererTeardownCoordinatorStub() {
  return {
    prepare: vi.fn(async () => undefined),
    markRendererUnavailable: vi.fn(async () => undefined),
    markRendererAvailable: vi.fn(async () => undefined),
    ensureUnexpectedRendererLossFenced: vi.fn(async () => undefined),
    dispose: vi.fn(),
  }
}

/** Provides in-memory log adapters for renderer-fault cleanup tests. */
function createInMemoryStartupLogs() {
  return {
    crashLog: {
      hadUncleanShutdown: vi.fn(async () => false),
      markSessionStart: vi.fn(async () => undefined),
      markCleanExit: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
      record: vi.fn(async () => undefined),
    },
    runtimeLog: {
      append: vi.fn(async () => undefined),
      readRecent: vi.fn(async () => []),
    },
  }
}

function createElectronMock(
  appendSwitch: ReturnType<typeof vi.fn>,
  session = {
    defaultSession: {
      webRequest: {
        onBeforeRequest: vi.fn(),
      },
    },
  },
  ready = false,
  existingWindows: unknown[] = [],
  windowLoadURL: () => Promise<unknown> = () => Promise.resolve(),
  windowShow: () => void = () => undefined,
  startupFailureWindowClosesOnShow = true,
  rendererMounts = true,
) {
  const BrowserWindow = vi.fn(function MockBrowserWindow(options: { title?: string, webPreferences?: object } = {}) {
    let closeHandler: (() => void) | undefined
    let destroyed = false
    return {
      close: vi.fn(() => closeHandler?.()),
      destroy: vi.fn(() => {
        destroyed = true
        closeHandler?.()
      }),
      focus: vi.fn(),
      isMinimized: vi.fn(() => false),
      isDestroyed: vi.fn(() => destroyed),
      loadURL: vi.fn(() => options.title === 'SAR Tracker could not start'
        ? Promise.resolve()
        : windowLoadURL()),
      on: vi.fn(),
      once: vi.fn((eventName: string, handler: () => void) => {
        if (eventName === 'closed') closeHandler = handler
      }),
      show: vi.fn(() => {
        windowShow()
        if (options.title === 'SAR Tracker could not start' && startupFailureWindowClosesOnShow) {
          closeHandler?.()
        }
      }),
      webContents: {
        getURL: vi.fn(() => ''),
        insertCSS: vi.fn(async () => 'style'),
        id: 1,
        isDestroyed: vi.fn(() => false),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        reload: vi.fn(),
        stop: vi.fn(),
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
      },
    }
  })
  BrowserWindow.getAllWindows = vi.fn(() => existingWindows)
  BrowserWindow.fromWebContents = vi.fn(() => null)
  BrowserWindow.getFocusedWindow = vi.fn(() => null)

  return {
    app: {
      commandLine: { appendSwitch },
      exit: vi.fn(),
      getPath: vi.fn(() => {
        mkdirSync(testUserDataPath, { recursive: true })
        return testUserDataPath
      }),
      getVersion: vi.fn(() => '0.1.0-test'),
      isReady: vi.fn(() => ready),
      on: vi.fn(),
      quit: vi.fn(),
      relaunch: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true),
      setPath: vi.fn(),
      whenReady: vi.fn(() => (ready ? Promise.resolve() : new Promise<never>(() => {}))),
    },
    BrowserWindow,
    crashReporter: { start: vi.fn() },
    dialog: { showErrorBox: vi.fn(), showMessageBox: vi.fn(async () => ({ response: 0 })) },
    ipcMain: {
      handle: vi.fn(),
      // A healthy renderer confirms its first screen mounted [DON-354].
      on: vi.fn((channel: string, handler: (event: { sender: { id: number } }) => void) => {
        if (rendererMounts && channel === 'sartracker:renderer-mounted') {
          queueMicrotask(() => handler({ sender: { id: 1 } }))
        }
      }),
      removeListener: vi.fn(),
    },
    safeStorage: {
      decryptString: vi.fn(),
      encryptString: vi.fn(),
      getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
      isEncryptionAvailable: vi.fn(() => true),
    },
    session,
    shell: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
    },
    utilityProcess: {
      fork: vi.fn(),
    },
  }
}

/** Asserts the isolated operator window and its escaped startup message. */
function expectStartupFailureWindow(
  electronMock: ReturnType<typeof createElectronMock>,
  expectedMessage: unknown,
) {
  expect(electronMock.BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({
    title: 'SAR Tracker could not start',
    show: false,
    resizable: false,
    webPreferences: expect.objectContaining({ contextIsolation: true, nodeIntegration: false, sandbox: true }),
  }))
  const failureWindow = electronMock.BrowserWindow.mock.results
    .map((result) => result.value)
    .find((window) => window.loadURL.mock.calls.some(([url]) => typeof url === 'string' && url.startsWith('data:text/html')))
  expect(failureWindow).toBeDefined()
  const pageUrl = failureWindow?.loadURL.mock.calls.find(
    ([url]) => typeof url === 'string' && url.startsWith('data:text/html'),
  )?.[0] as string
  const page = decodeURIComponent(pageUrl.slice(pageUrl.indexOf(',') + 1))
  const messageMatches = typeof expectedMessage === 'string'
    ? page.includes(expectedMessage)
    : expectedMessage !== null
      && typeof expectedMessage === 'object'
      && 'asymmetricMatch' in expectedMessage
      && typeof expectedMessage.asymmetricMatch === 'function'
      && expectedMessage.asymmetricMatch(page)
  expect(messageMatches).toBe(true)
}

/**
 * Startup and exit wait for the saved error-reporting choice. A fake clock cannot
 * advance a disk read, so this one file is read synchronously, with its real
 * content and errors. Every other file keeps its normal asynchronous access.
 */
function settleErrorReportingReadsImmediately() {
  const files = require('node:fs/promises') as typeof import('node:fs/promises')
  const { lstat, readFile } = files
  const isReportingFile = (file: unknown) => file === path.join(testUserDataPath, 'error-reporting.json')
  vi.spyOn(files, 'lstat').mockImplementation((async (...input: Parameters<typeof lstat>) =>
    isReportingFile(input[0]) ? lstatSync(input[0]) : lstat(...input)) as typeof lstat)
  vi.spyOn(files, 'readFile').mockImplementation((async (...input: Parameters<typeof readFile>) =>
    isReportingFile(input[0]) ? readFileSync(input[0] as string, input[1] as BufferEncoding) : readFile(...input)) as typeof readFile)
}

/** Returns a distinct profile directory for each startup test invocation. */
function createTestUserDataPath() {
  testUserDataPathSequence += 1
  return path.join(
    os.tmpdir(),
    `sartracker-electron-main-startup-test-${process.pid}-${process.env.VITEST_WORKER_ID ?? '0'}-${testUserDataPathSequence}`,
  )
}
