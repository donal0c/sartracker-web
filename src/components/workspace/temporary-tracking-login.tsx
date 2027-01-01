import { useEffect, useRef, useState, type FormEvent } from 'react'

import { getAppRuntimeController } from '../../features/runtime/app-runtime-controller'
import type { TemporaryLoginReply } from '../../types/electron-bridge'

const MESSAGES: Record<Exclude<TemporaryLoginReply['code'], 'active' | 'none'>, string> = {
  invalid: 'Enter the password.',
  busy: 'Another check is still running. Try again shortly.',
  noMission: 'A temporary password can only be used during a search.',
  unavailable: 'There is no saved username login to replace. Ask your team lead to open Settings.',
  savedWorks: 'The saved login works again, so SAR Tracker has gone back to it.',
  refused: 'The tracking server refused that password. Check it and try again.',
  unreachable: 'Could not check the password with the tracking server. Check the internet connection and try again.',
  changed: 'The saved login or the search changed during the check. Try again.',
}

/**
 * Lets anyone keep tracking when the server refuses the saved login during a
 * search. The desktop app holds the password and decides; this only asks for
 * it and says while one is in use [DON-221].
 */
export function TemporaryTrackingLogin({ loginFailed }: { readonly loginFailed: boolean }) {
  const [active, setActive] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let current = true
    void window.sartrackerElectron?.temporaryTrackingLogin?.().then(
      (reply) => { if (current) setActive(reply.code === 'active') }, () => undefined)
    return () => { current = false }
  }, [loginFailed])

  async function submit(event: FormEvent) {
    event.preventDefault()
    const request = window.sartrackerElectron?.temporaryTrackingLogin
    if (busy || !input.current || !request) return
    const password = input.current.value
    input.current.value = ''
    setBusy(true)
    setMessage(null)
    try {
      const { code } = await request({ password })
      if (code !== 'active' && code !== 'savedWorks') {
        setMessage(code === 'none' ? MESSAGES.changed : MESSAGES[code])
        return
      }
      setActive(code === 'active')
      try {
        await getAppRuntimeController()?.reloadSettings({ forceConnect: true })
        if (code === 'savedWorks') setMessage(MESSAGES.savedWorks)
      } catch {
        setMessage(`The ${code === 'active' ? 'password was accepted' : 'saved login works again'}, but tracking could not reconnect. Press Reconnect.`)
      }
    } catch {
      setMessage('SAR Tracker could not check the password. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {active ? (
        <p className="sar-inline-alert my-2 p-2 text-sm" data-testid="temporary-login-active" role="status">
          Using a temporary tracking password until SAR Tracker closes. Ask your team lead to save the new password in Settings.
        </p>
      ) : null}
      {loginFailed ? (
        <form className="my-2 space-y-2" data-testid="temporary-login" onSubmit={(event) => void submit(event)}>
          <label className="block text-sm">
            <strong className="block">Temporary tracking password</strong>
            For the same tracking server and account. It is not saved.
            <input autoComplete="off" className="sar-input mt-1 w-full px-3 py-2 text-sm" data-testid="temporary-login-password"
              ref={input} spellCheck={false} type="password" />
          </label>
          <button className="sar-button w-full px-3 py-2 text-sm font-bold" data-testid="temporary-login-submit" disabled={busy} type="submit">
            {busy ? 'Checking…' : 'Use until SAR Tracker closes'}
          </button>
        </form>
      ) : null}
      {message === null ? null : <p className="sar-inline-alert p-2 text-sm" role="alert">{message}</p>}
    </>
  )
}
