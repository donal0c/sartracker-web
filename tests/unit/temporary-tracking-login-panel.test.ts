import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const reloadSettings = vi.hoisted(() => vi.fn())
vi.mock('../../src/features/runtime/app-runtime-controller', () => ({ getAppRuntimeController: () => ({ reloadSettings }) }))

vi.mock('../../src/components/tracking-status-panel', () => ({ SimplifiedTrackingStatusPanel: () => null }))

import { useMissionStore } from '../../src/features/mission/mission-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import { TrackingDetails } from '../../src/components/workspace/workspace-chrome'

const ONLINE: TrackingConnectionStatus = { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null }
const REFUSED: TrackingConnectionStatus = { ...ONLINE, mode: 'offline', consecutiveFailures: 1, warning: 'Refused', warningCodes: ['auth_failed'] }
const UNREADABLE: TrackingConnectionStatus = { ...ONLINE, mode: 'idle', warning: 'Unreadable', warningCodes: ['tracking_credentials_unreadable'] }

describe('temporary tracking password panel [DON-221]', () => {
  let root: Root
  let host: HTMLDivElement
  let active: boolean
  let request: ReturnType<typeof vi.fn>
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  async function show(loginFailed: boolean) {
    const { TemporaryTrackingLogin } = await import('../../src/components/workspace/temporary-tracking-login')
    await act(async () => root.render(React.createElement(TemporaryTrackingLogin, { loginFailed, searching: true, revision: String(loginFailed) })))
  }
  async function submit(value: string) {
    const field = find('temporary-login-password') as HTMLInputElement
    await act(async () => {
      field.value = value
      ;(find('temporary-login-submit') as HTMLButtonElement).click()
    })
  }
  beforeEach(() => {
    active = false
    request = vi.fn(async (input?: { password: string }) => {
      if (!input) return { code: active ? 'active' : 'none' }
      active = input.password === 'synthetic-temporary'
      return { code: active ? 'active' : 'refused' }
    })
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: { temporaryTrackingLogin: request } })
    reloadSettings.mockReset().mockResolvedValue(undefined)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'sartrackerElectron')
    useMissionStore.setState(useMissionStore.getInitialState())
    useTrackingStore.setState(useTrackingStore.getInitialState())
  })

  it('stays out of the way while the login works', async () => {
    await show(false)
    expect(host.textContent).toBe('')
  })

  it('reconnects with an accepted password, clears the field and says it is temporary', async () => {
    await show(true)
    expect(host.textContent).toMatch(/same.*server and account/iu)
    await submit('synthetic-wrong')
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/refused/iu)
    expect((find('temporary-login-password') as HTMLInputElement).value).toBe('')
    expect(reloadSettings).not.toHaveBeenCalled()
    await submit('synthetic-temporary')
    expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: true })
    await show(false)
    expect(find('temporary-login-active')?.textContent).toMatch(/until SAR Tracker closes/iu)
    expect(host.innerHTML).not.toContain('synthetic-temporary')
  })

  it('goes back to the saved login by itself when that works again', async () => {
    active = true
    await show(true)
    expect(find('temporary-login-active')).not.toBeNull()
    request.mockResolvedValue({ code: 'savedWorks' })
    await submit('synthetic-temporary')
    expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: true })
    expect(find('temporary-login-active')).toBeNull()
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/saved login works again/iu)
  })

  it('never suggests a password when the saved login is a token', async () => {
    request.mockResolvedValue({ code: 'unavailable' })
    await show(true)
    expect(request).toHaveBeenCalledWith()
    expect(host.textContent).toBe('')
  })

  it('does not show the form before it knows, and says so if it cannot find out', async () => {
    let fail: (error: Error) => void = () => undefined
    request.mockReturnValue(new Promise((_resolve, reject) => { fail = reject }))
    await show(true)
    expect(find('temporary-login')).toBeNull()
    await act(async () => fail(new Error('synthetic failure')))
    expect(find('temporary-login')).toBeNull()
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/could not check/iu)
  })

  it('follows a change of saved login while the panel is open', async () => {
    await show(true)
    expect(find('temporary-login')).not.toBeNull()
    request.mockResolvedValue({ code: 'unavailable' })
    await act(async () => { window.dispatchEvent(new Event('sartracker:settings-updated')) })
    expect(find('temporary-login')).toBeNull()
    request.mockResolvedValue({ code: 'none' })
    await act(async () => { window.dispatchEvent(new Event('sartracker:settings-updated')) })
    expect(find('temporary-login')).not.toBeNull()
  })

  it('says so when tracking cannot reconnect', async () => {
    reloadSettings.mockRejectedValue(new Error('synthetic failure'))
    await show(true)
    await submit('synthetic-temporary')
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/could not reconnect.*press reconnect/iu)
  })

  describe('in the Tracking panel', () => {
    const phase = (value: 'active' | 'idle') => act(async () => useMissionStore.setState({ phase: value }))
    const status = (value: TrackingConnectionStatus) => act(async () => useTrackingStore.setState({ status: value }))
    const click = (id: string) => act(async () => find(id)!.click())
    /** The real panel, whose headline offers Reconnect. */
    async function openPanel() {
      await act(async () => root.render(React.createElement(TrackingDetails, {
        headline: { condition: 'lost', tone: 'alert', text: 'Lost', problems: [], detail: '', issues: [] }, onClose: () => undefined,
      })))
      await vi.waitFor(() => expect(request).toHaveBeenCalled())
      await act(async () => undefined)
    }

    it('keeps saying a temporary password is in use after the search finishes, without offering the form', async () => {
      active = true
      await phase('active')
      await status(REFUSED)
      await openPanel()
      await vi.waitFor(() => expect(find('temporary-login')).not.toBeNull())
      await phase('idle')
      expect(find('temporary-login-active')?.textContent).toMatch(/until SAR Tracker closes/iu)
      expect(find('temporary-login')).toBeNull()
      await status(ONLINE)
      expect(find('temporary-login-active')).not.toBeNull()
    })

    it('says so when the panel is first opened after the search', async () => {
      active = true
      await status(ONLINE)
      await openPanel()
      expect(find('temporary-login-active')).not.toBeNull()
      expect(find('temporary-login')).toBeNull()
    })

    it('never offers the form outside a search, even when the login fails', async () => {
      await status(REFUSED)
      await openPanel()
      expect(find('temporary-login')).toBeNull()
      expect(find('temporary-login-active')).toBeNull()
    })

    it('does not carry an old answer into the next search', async () => {
      await phase('active')
      await status(REFUSED)
      await openPanel()
      await submit('synthetic-wrong')
      expect(host.textContent).toMatch(/refused that password/iu)
      await phase('idle')
      expect(host.textContent).not.toMatch(/refused that password/iu)
      await phase('active')
      expect(find('temporary-login')).not.toBeNull()
      expect(host.textContent).not.toMatch(/refused that password/iu)
    })

    it.each<[string, () => Promise<void>]>([
      ['the saved login cannot be read', async () => useTrackingStore.setState({ status: UNREADABLE })],
      ['Reconnect then fails', async () => { throw new Error('synthetic failure') }],
    ])('stops saying one is in use once Reconnect has dropped it, when %s', async (_label, outcome) => {
      active = true
      await phase('active')
      await status(REFUSED)
      await openPanel()
      expect(find('temporary-login-active')).not.toBeNull()
      reloadSettings.mockImplementation(async () => {
        active = false
        await outcome()
      })
      await click('ws-reconnect')
      expect(reloadSettings).toHaveBeenCalledWith({ forceConnect: true })
      expect(find('temporary-login-active')).toBeNull()
      expect(find('temporary-login')).not.toBeNull()
    })

    it('does not check again for a routine update that changes nothing', async () => {
      active = true
      await phase('active')
      await status(ONLINE)
      await openPanel()
      const before = request.mock.calls.length
      await status({ ...ONLINE, lastSuccessAt: '2027-01-01T00:00:00.000Z' })
      expect(request.mock.calls.length).toBe(before)
    })

    it('says so rather than silently dropping the notice when it can no longer check', async () => {
      active = true
      await status(ONLINE)
      await openPanel()
      request.mockRejectedValue(new Error('synthetic failure'))
      await act(async () => { window.dispatchEvent(new Event('sartracker:settings-updated')) })
      expect(find('temporary-login-active')).toBeNull()
      expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/could not check/iu)
    })
  })
})
