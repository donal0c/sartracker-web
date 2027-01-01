import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SettingsWorkspace } from '../../src/components/settings-workspace'
import { DEFAULT_APP_SETTINGS, type AppSettings } from '../../src/features/settings/settings-types'

type Status = { state: string, expiresInMs?: number, copyWarning?: boolean }

const passphrase = 'synthetic team phrase'
const code = 'AAAA-BBBB-CCCC'

describe('Settings protection screen [DON-219] [DON-221]', () => {
  let root: Root
  let host: HTMLDivElement
  let status: Status
  let settings: AppSettings & { settingsRecoveryNotice?: string }
  let bridge: Record<string, ReturnType<typeof vi.fn>>
  let onClose: () => void

  beforeEach(() => {
    settings = { ...DEFAULT_APP_SETTINGS }
    status = { state: 'locked', copyWarning: false }
    bridge = {
      loadAppSettings: vi.fn(async () => settings),
      saveAppSettings: vi.fn(async () => settings),
      saveOrdinarySettings: vi.fn(async () => settings),
      testTrackingConnection: vi.fn(async () => ({ ok: true, message: 'Connected.' })),
      loadSettingsAccess: vi.fn(async () => status),
      settingsAccess: vi.fn(async (input: { action: string, passphrase?: string, recoveryCode?: string }) => {
        if (input.action === 'unlock') {
          if (input.passphrase !== passphrase) return { code: 'wrong', ...status }
          status = { state: 'unlocked', expiresInMs: 600_000 }
        }
        if (input.action === 'beginSetup' || input.action === 'beginRecovery') {
          return { code: 'confirm', ticket: 'ticket', recoveryCode: code, ...status }
        }
        if (input.action === 'confirm') {
          if (input.recoveryCode !== code) return { code: 'mismatch', ...status }
          status = { state: 'unlocked', expiresInMs: 600_000 }
        }
        if (input.action === 'lock' && status.state === 'unlocked') status = { state: 'locked' }
        return { code: 'done', ...status }
      }),
    }
    vi.stubGlobal('sartrackerElectron', bridge)
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: bridge })
    onClose = vi.fn()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window, 'sartrackerElectron')
    window.localStorage.clear()
  })

  const find = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)
  const get = <T extends HTMLElement = HTMLElement>(id: string) => {
    const element = find<T>(id)
    if (!element) throw new Error(`${id} is not on screen`)
    return element
  }
  const press = (id: string) => act(async () => get(id).click())
  const type = (id: string, value: string) => act(async () => {
    const field = get<HTMLInputElement>(id)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  /** Lazy screens load over several turns, the first one slowly. */
  const appears = (id: string) => vi.waitFor(async () => {
    await act(async () => undefined)
    get(id)
  }, { timeout: 10_000 })
  const isLocked = (id: string) => get(id).matches(':disabled')
  async function show(open = true) {
    await act(async () => root.render(React.createElement(SettingsWorkspace, { open, onClose })))
    if (open) await appears('settings-access')
  }
  const unlock = async () => {
    await type('settings-access-passphrase', passphrase)
    await press('settings-access-submit')
  }
  const actions = () => bridge.settingsAccess!.mock.calls.map(([input]) => input.action)

  it('locks protected sections and leaves weather and coordinate display open', async () => {
    await show()
    expect(get('settings-access').textContent).toMatch(/locked/iu)
    expect(isLocked('settings-auto-connect')).toBe(true)
    await press('settings-section-mission-defaults')
    expect(isLocked('settings-admin-roster')).toBe(true)
    await press('settings-section-advanced')
    await appears('settings-auto-save-enabled')
    expect(isLocked('settings-auto-save-enabled')).toBe(true)
    await press('settings-section-mapping')
    await appears('official-map-source-path')
    expect(isLocked('official-map-source-path')).toBe(true)
    expect(isLocked('settings-coordinate-display-tm65')).toBe(false)
    await press('settings-section-weather-links')
    expect(isLocked('weather-link-add')).toBe(false)
  })

  it('saves ordinary changes while locked without sending anything protected', async () => {
    await show()
    await press('settings-section-mapping')
    await appears('settings-coordinate-display-tm65')
    await press('settings-coordinate-display-tm65')
    await press('settings-save')
    expect(bridge.saveOrdinarySettings).toHaveBeenCalledWith({ weather: DEFAULT_APP_SETTINGS.weather })
    expect(bridge.saveAppSettings).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('does not let a saved protected value that is now invalid block an ordinary save', async () => {
    settings = { ...settings, dataSource: { ...settings.dataSource, providerType: 'traccar_http', baseUrl: 'not an address' } }
    await show()
    await press('settings-save')
    expect(bridge.saveOrdinarySettings).toHaveBeenCalledOnce()
  })

  it('does not accept default settings after damage when only the coordinate display changed', async () => {
    status = { state: 'unconfigured' }
    settings = { ...settings, settingsRecoveryNotice: 'Saved settings could not be read.' }
    await show()
    await press('settings-section-mapping')
    await appears('settings-coordinate-display-tm65')
    await press('settings-coordinate-display-tm65')
    await press('settings-save')
    expect(bridge.saveOrdinarySettings).toHaveBeenCalledOnce()
    expect(bridge.saveAppSettings).not.toHaveBeenCalled()
  })

  it('keeps protected edits and asks for the passphrase when access has ended', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => root.render(React.createElement(SettingsWorkspace, { open: true, onClose })))
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    await unlock()
    expect(isLocked('settings-auto-connect')).toBe(false)
    const before = get<HTMLInputElement>('settings-auto-connect').checked
    await press('settings-auto-connect')
    status = { state: 'locked' }
    await act(async () => { await vi.advanceTimersByTimeAsync(601_000) })
    expect(isLocked('settings-auto-connect')).toBe(true)
    await press('settings-save')
    expect(get('settings-feedback').textContent).toMatch(/passphrase.*edits are kept/iu)
    expect(bridge.saveAppSettings).not.toHaveBeenCalled()
    expect(bridge.saveOrdinarySettings).not.toHaveBeenCalled()
    await unlock()
    expect(get<HTMLInputElement>('settings-auto-connect').checked).toBe(!before)
    await press('settings-save')
    expect(bridge.saveAppSettings).toHaveBeenCalledOnce()
  })

  it('locks again when the app refuses a save, and shows the reason in plain words', async () => {
    await show()
    await unlock()
    await press('settings-auto-connect')
    status = { state: 'locked' }
    bridge.saveAppSettings!.mockRejectedValue(new Error(
      "Error invoking remote method 'sartracker:save-app-settings': Error: Protected settings are locked. Enter the settings passphrase, then try again."))
    await press('settings-save')
    expect(get('settings-feedback').textContent).toMatch(/^Protected settings are locked/u)
    expect(isLocked('settings-auto-connect')).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('treats an unknown state as locked and lets the operator check again', async () => {
    bridge.loadSettingsAccess!.mockRejectedValueOnce(new Error('no answer'))
    await show()
    expect(get('settings-access').textContent).toMatch(/could not check/iu)
    expect(isLocked('settings-auto-connect')).toBe(true)
    await press('settings-access-retry')
    expect(get('settings-access').textContent).toMatch(/locked/iu)
  })

  it('says plainly when protection is not set up, without blocking anything', async () => {
    status = { state: 'unconfigured' }
    await show()
    expect(get('settings-access').textContent).toMatch(/not set up.*anyone using this computer can change/iu)
    expect(isLocked('settings-auto-connect')).toBe(false)
    await press('settings-save')
    expect(bridge.saveAppSettings).toHaveBeenCalledOnce()
  })

  it('offers no way round damaged protection files', async () => {
    status = { state: 'damaged' }
    await show()
    expect(get('settings-access').textContent).toMatch(/missing or damaged.*team lead must contact SAR Tracker support/iu)
    expect(isLocked('settings-auto-connect')).toBe(true)
    expect(get('settings-access').querySelectorAll('button, input')).toHaveLength(0)
  })

  it('turns protection on only after the recovery code is typed back', async () => {
    status = { state: 'unconfigured' }
    await show()
    await press('settings-access-setup')
    await type('settings-access-new', passphrase)
    await type('settings-access-repeat', 'different phrase')
    await press('settings-access-submit')
    expect(get('settings-access-message').textContent).toMatch(/do not match/iu)
    expect(actions()).not.toContain('beginSetup')
    await type('settings-access-new', passphrase)
    await type('settings-access-repeat', passphrase)
    await press('settings-access-submit')
    expect(get('settings-access-code').textContent).toBe(code)
    expect(get('settings-access').textContent).toMatch(/nothing has changed yet/iu)
    await type('settings-access-code-again', 'wrong')
    await press('settings-access-submit')
    expect(get('settings-access-message').textContent).toMatch(/does not match/iu)
    await type('settings-access-code-again', code)
    await press('settings-access-submit')
    expect(find('settings-access-code')).toBeNull()
    expect(get('settings-access').textContent).toMatch(/unlocked/iu)
  })

  it('replaces the passphrase with the recovery code, then shows a new code', async () => {
    await show()
    await press('settings-access-recover')
    expect(get('settings-access').textContent).toMatch(/code is lost too, your team lead must contact SAR Tracker support/iu)
    await type('settings-access-old-code', 'OLD-CODE')
    await type('settings-access-new', passphrase)
    await type('settings-access-repeat', passphrase)
    await press('settings-access-submit')
    expect(bridge.settingsAccess).toHaveBeenLastCalledWith({ action: 'beginRecovery', passphrase, recoveryCode: 'OLD-CODE' })
    expect(get('settings-access-code').textContent).toBe(code)
  })

  it('clears what was typed after every attempt and explains a wait', async () => {
    await show()
    await type('settings-access-passphrase', 'incorrect phrase')
    await press('settings-access-submit')
    expect(get<HTMLInputElement>('settings-access-passphrase').value).toBe('')
    expect(get('settings-access-message').textContent).toMatch(/not correct/iu)
    bridge.settingsAccess!.mockResolvedValueOnce({ code: 'wait', retryAfterMs: 3_200, ...status })
    await type('settings-access-passphrase', 'incorrect phrase')
    await press('settings-access-submit')
    expect(get('settings-access-message').textContent).toMatch(/4 seconds/iu)
  })

  it('keeps Settings open and says so when the coordinate display cannot be saved', async () => {
    await show()
    await press('settings-section-mapping')
    await appears('settings-coordinate-display-tm65')
    await press('settings-coordinate-display-tm65')
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
    await press('settings-save')
    expect(onClose).not.toHaveBeenCalled()
    expect(get('settings-feedback').getAttribute('role')).toBe('alert')
    expect(get('settings-feedback').textContent).toMatch(/other settings were saved.*coordinate display could not be saved/iu)
    expect(get('settings-coordinate-display-tm65').getAttribute('aria-pressed')).toBe('true')
    setItem.mockRestore()
    await press('settings-save')
    expect(onClose).toHaveBeenCalledOnce()
    expect(window.localStorage.getItem('sartracker.ui.coordinate-display-mode')).toBe('tm65_first')
  })

  it.each(['focus', 'visibilitychange'])('shows the lock after the computer slept, on %s', async (event) => {
    await show()
    await unlock()
    status = { state: 'locked' }
    await act(async () => { (event === 'focus' ? window : document).dispatchEvent(new Event(event)) })
    expect(find('settings-access-passphrase')).not.toBeNull()
    expect(isLocked('settings-auto-connect')).toBe(true)
  })

  it('does not lose an unlock when the window gains focus while it is being checked', async () => {
    await show()
    let answer = () => undefined as void
    bridge.settingsAccess!.mockImplementationOnce(() => new Promise(resolve => {
      answer = () => { status = { state: 'unlocked', expiresInMs: 600_000 }; resolve({ code: 'done', ...status }) }
    }))
    await unlock()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await act(async () => { answer() })
    expect(isLocked('settings-auto-connect')).toBe(false)
  })

  it('asks for the passphrase when a what3words key change is refused', async () => {
    bridge.what3words = vi.fn(async (input: { action: string }) => ({ code: input.action === 'save' ? 'locked' : 'idle' }))
    await show()
    await unlock()
    await press('settings-section-mapping')
    await appears('what3words-key')
    await type('what3words-key', 'synthetic-key')
    status = { state: 'locked' }
    await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Save or replace key')!.click())
    await appears('settings-access-passphrase')
  })

  it('asks for the passphrase when a map import is refused', async () => {
    bridge.chooseOfficialMapPackagePath = vi.fn(async () => '/synthetic/map.mbtiles')
    bridge.importOfficialMapPackage = vi.fn(async () => { throw new Error('Protected settings are locked. Enter the settings passphrase, then try again.') })
    await show()
    await unlock()
    await press('settings-section-mapping')
    await appears('choose-official-map-package')
    status = { state: 'locked' }
    await press('choose-official-map-package')
    await appears('settings-access-passphrase')
  })

  it('locks again when Settings closes', async () => {
    await show()
    await unlock()
    await show(false)
    expect(actions().at(-1)).toBe('lock')
  })
})
