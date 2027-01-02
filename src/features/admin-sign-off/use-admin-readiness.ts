import { useEffect, useRef, useState } from 'react'

import { useMissionStore } from '../mission/mission-store'
import { useSettingsWorkspaceStore } from '../settings/settings-workspace-store'
import { requestAdminAccess } from './admin-approval'

/** `none` is only ever the desktop app's own answer; a failed check is `error`. */
export type AdminReadiness = 'checking' | 'ready' | 'none' | 'error'

/**
 * Checks that an admin can sign the open question, and offers a way to
 * Settings and back to the same question for the same search [DON-281].
 * Navigation only: the desktop app still checks the passphrase itself.
 */
export function useAdminReadiness({ open, busy, setOpen }: {
  readonly open: boolean
  readonly busy: boolean
  /** Closes or reopens the question without touching what was typed in it. */
  readonly setOpen: (open: boolean) => void
}) {
  const [request, setRequest] = useState({ open: false, id: 0 })
  const [answer, setAnswer] = useState<{ readonly id: number, readonly readiness: AdminReadiness } | null>(null)
  const stopWaiting = useRef<(() => void) | null>(null)
  // Asked again each time the question opens, so an old answer is never shown.
  if (request.open !== open) setRequest({ open, id: request.id + 1 })

  useEffect(() => {
    if (!request.open) return
    let current = true
    void requestAdminAccess({ action: 'status' }).then((reply) => {
      if (!current) return
      setAnswer({ id: request.id, readiness: reply.state === 'damaged' || reply.state === 'error' ? 'error' : reply.admins.length > 0 ? 'ready' : 'none' })
    })
    return () => { current = false }
  }, [request])
  useEffect(() => () => stopWaiting.current?.(), [])

  function openSettings(): void {
    const missionId = useMissionStore.getState().governanceMission?.id ?? null
    if (!open || busy || missionId === null) return
    stopWaiting.current?.()
    const stop = useSettingsWorkspaceStore.subscribe((state) => {
      if (state.open) return
      stop()
      stopWaiting.current = null
      if (useMissionStore.getState().governanceMission?.id === missionId) setOpen(true)
    })
    stopWaiting.current = stop
    setOpen(false)
    // The question has just closed itself and reopens on return, so it is not hidden.
    useSettingsWorkspaceStore.getState().openWorkspace('admin-sign-off', { replacesQuestion: true })
  }

  return {
    adminReadiness: (answer?.id === request.id ? answer.readiness : 'checking') satisfies AdminReadiness as AdminReadiness,
    recheckAdmins: () => setRequest((last) => ({ ...last, id: last.id + 1 })),
    openAdminSettings: openSettings,
  }
}
