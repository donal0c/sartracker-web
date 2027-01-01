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
}

/**
 * Follows local settings protection while Settings is in use. The desktop app
 * decides; this only keeps the screen in step with it [DON-219].
 */
export function useSettingsAccess(active: boolean): SettingsAccess {
  const [status, setStatus] = useState<SettingsAccessStatus | null>(null)
  const latest = useRef(0)
  const supported = window.sartrackerElectron?.loadSettingsAccess !== undefined

  const request = useCallback(async (action?: SettingsAccessAction): Promise<SettingsAccessReply> => {
    const id = ++latest.current
    let reply: SettingsAccessReply
    try {
      const bridge = window.sartrackerElectron!
      reply = action ? await bridge.settingsAccess!(action) : await bridge.loadSettingsAccess!()
    } catch {
      // No answer is not permission.
      reply = { code: 'failed', state: 'error' }
    }
    if (id === latest.current) setStatus(reply)
    return reply
  }, [])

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

  return { status, request, locked: supported && status?.state !== 'unconfigured' && status?.state !== 'unlocked' }
}
