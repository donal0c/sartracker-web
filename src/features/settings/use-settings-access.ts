import { useCallback, useEffect, useRef, useState } from 'react'

import type { SettingsAccessAction, SettingsAccessReply, SettingsAccessStatus } from './settings-access-types'

const TOUCH_INTERVAL_MS = 30_000

/** What this window knows about local settings protection. */
export type SettingsAccess = {
  /** Null while checking, or when this runtime has no protection to offer. */
  readonly status: SettingsAccessStatus | null
  /** True unless the desktop app has said protected settings may be changed. */
  readonly locked: boolean
  /** Runs one action, or with no action reads the current state again. */
  readonly request: (action?: SettingsAccessAction) => Promise<SettingsAccessReply>
  /** Checks again after something outside Settings may have ended access. */
  readonly refresh: () => void
}

/**
 * Follows local settings protection while Settings is in use. The desktop app
 * decides; this only keeps the screen in step with it [DON-219].
 */
export function useSettingsAccess(active: boolean): SettingsAccess {
  const [status, setStatus] = useState<SettingsAccessStatus | null>(null)
  const latest = useRef(0)
  const acting = useRef(0)
  const supported = window.sartrackerElectron?.loadSettingsAccess !== undefined

  const request = useCallback(async (action?: SettingsAccessAction): Promise<SettingsAccessReply> => {
    const id = ++latest.current
    if (action) acting.current += 1
    let reply: SettingsAccessReply
    try {
      const bridge = window.sartrackerElectron!
      reply = action ? await bridge.settingsAccess!(action) : await bridge.loadSettingsAccess!()
    } catch {
      // No answer is not permission.
      reply = { code: 'failed', state: 'error' }
    } finally {
      if (action) acting.current -= 1
    }
    if (id === latest.current) setStatus(reply)
    return reply
  }, [])

  // An action already on its way reports the state it leaves; asking now could
  // only bring back an older answer.
  const refresh = useCallback(() => {
    if (active && supported && acting.current === 0) void request()
  }, [active, supported, request])

  // Sleep and screen lock end access in the desktop app without this window
  // doing anything, and its timers can pause while the computer sleeps.
  useEffect(() => {
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [refresh])

  useEffect(() => {
    if (!active || !supported) return
    let current = true
    queueMicrotask(() => { if (current) void request() })
    return () => {
      current = false
      void request({ action: 'lock' })
      // A late answer must not describe the next visit.
      latest.current += 1
      setStatus(null)
    }
  }, [active, supported, request])

  useEffect(() => {
    if (status?.state !== 'unlocked') return
    const expiry = window.setTimeout(() => void request(), (status.expiresInMs ?? 0) + 50)
    let touched = performance.now()
    const touch = () => {
      if (performance.now() - touched < TOUCH_INTERVAL_MS) return
      touched = performance.now()
      void request({ action: 'touch' })
    }
    window.addEventListener('pointerdown', touch)
    window.addEventListener('keydown', touch)
    return () => {
      window.clearTimeout(expiry)
      window.removeEventListener('pointerdown', touch)
      window.removeEventListener('keydown', touch)
    }
  }, [status, request])

  return { status, request, refresh, locked: supported && status?.state !== 'unconfigured' && status?.state !== 'unlocked' }
}
