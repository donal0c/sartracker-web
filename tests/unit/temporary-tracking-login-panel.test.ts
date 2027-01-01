import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const reloadSettings = vi.hoisted(() => vi.fn())
vi.mock('../../src/features/runtime/app-runtime-controller', () => ({ getAppRuntimeController: () => ({ reloadSettings }) }))

describe('temporary tracking password panel [DON-221]', () => {
  let root: Root
  let host: HTMLDivElement
  let active: boolean
  let request: ReturnType<typeof vi.fn>
  const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  async function show(loginFailed: boolean) {
    const { TemporaryTrackingLogin } = await import('../../src/components/workspace/temporary-tracking-login')
    await act(async () => root.render(React.createElement(TemporaryTrackingLogin, { loginFailed })))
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
})
