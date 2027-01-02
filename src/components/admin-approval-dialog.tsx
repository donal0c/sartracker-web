import { useEffect, useRef, useState, type FormEvent } from 'react'

import type { AdminAccessReply } from '../features/admin-sign-off/admin-access-types'
import { NOT_APPROVED, NOT_SIGNED, requestAdminAccess } from '../features/admin-sign-off/admin-approval'
import { describeAdminReply } from '../features/admin-sign-off/describe-admin-reply'

const BUTTON = 'sar-button px-3 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40'

/**
 * One or two admins, as the desktop app asks, prove themselves at this computer. Typed
 * passphrases stay in the input, never in React state [DON-220].
 */
export function AdminApprovalDialog({ approvalId, settle }: { readonly approvalId: string, readonly settle: (outcome: string | null) => void }) {
  const [reply, setReply] = useState<AdminAccessReply | null>(null)
  const [adminId, setAdminId] = useState('')
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const passphrase = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  const approval = reply?.approval ?? null
  const one = approval?.needed === 1

  function finish(approved: boolean) {
    if (settled.current) return
    settled.current = true
    if (!approved) void requestAdminAccess({ action: 'cancelApproval', approvalId })
    settle(approved ? null : one ? NOT_SIGNED : NOT_APPROVED)
  }
  const latestFinish = useRef(finish)
  useEffect(() => { latestFinish.current = finish })

  // If this window disappears, its approval ends and the next one can open.
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // React may take it away and put it straight back; only really gone counts.
      queueMicrotask(() => { if (!mounted.current) latestFinish.current(false) })
    }
  }, [])

  useEffect(() => {
    let current = true
    // In the browser's top layer, so nothing underneath can be clicked or typed in.
    dialog.current?.showModal?.()
    void requestAdminAccess({ action: 'readApproval', approvalId }).then((answer) => {
      if (!current) return
      setReply(answer)
      if (answer.approval === undefined) setMessage(describeAdminReply(answer))
    })
    return () => { current = false }
  }, [approvalId])

  // Before any question underneath, which would otherwise take these keys.
  useEffect(() => {
    const keep = (event: KeyboardEvent) => {
      if (event.key === 'Tab') return event.stopPropagation()
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      latestFinish.current(false)
    }
    window.addEventListener('keydown', keep, true)
    return () => window.removeEventListener('keydown', keep, true)
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const secret = passphrase.current?.value ?? ''
    if (passphrase.current) passphrase.current.value = ''
    if (busy) return
    if (adminId === '') return setMessage('Choose your name.')
    setBusy(true)
    setMessage('')
    const answer = await requestAdminAccess({ action: 'approve', approvalId, adminId, passphrase: secret, reason })
    setBusy(false)
    if (settled.current) return
    if (answer.code !== 'done' || answer.approval === undefined) return setMessage(describeAdminReply(answer))
    if (answer.approval.approvedBy.length >= answer.approval.needed) return finish(true)
    setReply(answer)
    setAdminId('')
  }

  const first = approval?.approvedBy.length === 0
  return (
    <dialog aria-labelledby="admin-approval-title" data-testid="admin-approval" onCancel={(event) => event.preventDefault()} ref={dialog}
      className="m-auto max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto border border-amber-500/50 bg-stone-900 p-5 text-sm text-stone-200 shadow-xl backdrop:bg-black/60">
      <h2 className="text-base font-semibold text-amber-200" id="admin-approval-title">
        {approval === null ? 'Admin sign-off' : one ? 'One admin must sign this off' : 'Two admins must approve this'}
      </h2>
      {approval === null ? null : (
        <>
          <div className="border border-[var(--sar-line)] bg-[var(--sar-panel-sunken)] p-3" data-testid="admin-approval-change">
            <p className="font-semibold text-stone-50">{approval.title}</p>
            <ul className="mt-1 space-y-0.5">
              {approval.lines.map((line, index) => <li className="break-words" key={index}>{line}</li>)}
            </ul>
            {approval.reason === null ? null : <p className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words">Reason: {approval.reason}</p>}
          </div>
          <p>{one
            ? 'This covers this one action only. The admin chooses their own name and types their own passphrase.'
            : 'This covers this one change only. Each admin chooses their own name and types their own passphrase.'}</p>
          {first ? null : (
            <p className="font-semibold text-emerald-300" data-testid="admin-approval-progress" role="status">
              {approval.approvedBy.join(', ')} approved. A different admin must approve now.
            </p>
          )}
          <form className="space-y-3" onSubmit={(event) => void submit(event)}>
            {approval.reason === null ? (
              <label className="block space-y-1">
                <span className="sar-section-label">Reason for this change</span>
                <textarea className="sar-input min-h-16 w-full px-3 py-2 text-sm" data-testid="admin-approval-reason"
                  onChange={(event) => setReason(event.target.value)} value={reason} />
              </label>
            ) : null}
            <label className="block space-y-1">
              <span className="sar-section-label">{one ? 'Admin' : first ? 'First admin' : 'Second admin'}</span>
              <select className="sar-input w-full px-3 py-2 text-sm" data-testid="admin-approval-admin"
                onChange={(event) => setAdminId(event.target.value)} value={adminId}>
                <option value="">Choose your name</option>
                {(reply?.admins ?? []).filter((admin) => !approval.approvedBy.includes(admin.adminName) && admin.adminId !== approval.excludeAdminId)
                  .map((admin) => <option key={admin.adminId} value={admin.adminId}>{admin.adminName}</option>)}
              </select>
            </label>
            <label className="block space-y-1">
              <span className="sar-section-label">Your own passphrase</span>
              <input autoComplete="off" className="sar-input w-full px-3 py-2 text-sm" data-testid="admin-approval-passphrase"
                ref={passphrase} spellCheck={false} type="password" />
            </label>
            {message === '' ? null : <p className="font-semibold text-amber-200" data-testid="admin-approval-message" role="alert">{message}</p>}
            <div className="flex flex-wrap gap-2">
              <button className={BUTTON} data-testid="admin-approval-submit" disabled={busy} type="submit">{busy ? 'Checking…' : one ? 'Sign off' : 'Approve'}</button>
              <button className={BUTTON} data-testid="admin-approval-cancel" onClick={() => finish(false)} type="button">{one ? 'Do not sign' : 'Do not change it'}</button>
            </div>
          </form>
        </>
      )}
      {approval !== null ? null : (
        <>
          <p className="font-semibold text-amber-200" role="alert">{message === '' ? 'Checking…' : message}</p>
          <button className={BUTTON} data-testid="admin-approval-cancel" onClick={() => finish(false)} type="button">Close</button>
        </>
      )}
    </dialog>
  )
}
