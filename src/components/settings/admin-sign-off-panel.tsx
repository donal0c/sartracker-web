import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import type { AdminAccessAction, AdminAccessReply, EnrolledAdmin } from '../../features/admin-sign-off/admin-access-types'
import { abandonAdminApproval, collectAdminApproval, requestAdminAccess } from '../../features/admin-sign-off/admin-approval'
import { describeAdminReply } from '../../features/admin-sign-off/describe-admin-reply'

type Step =
  | { readonly kind: 'list' }
  | { readonly kind: 'name' }
  | { readonly kind: 'add', readonly adminName: string }
  | { readonly kind: 'reset', readonly admin: EnrolledAdmin }
  | { readonly kind: 'recover', readonly admin: EnrolledAdmin }
  | { readonly kind: 'code', readonly ticket: string, readonly recoveryCode: string }

const MIN_PASSPHRASE_CHARACTERS = 12
const BUTTON = 'sar-button px-3 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40'
const LIST: Step = { kind: 'list' }
// Answers after which the change that was started is over and must begin again.
const OVER = new Set(['expired', 'cancelled', 'not_allowed', 'damaged', 'full', 'unknown'])

/**
 * Sets up and recovers each admin's own passphrase. Every admin types their
 * own; typed secrets stay in the inputs and are cleared on every attempt [DON-220].
 */
export function AdminSignOffPanel({ settingsState }: { readonly settingsState: string | null }) {
  const [status, setStatus] = useState<AdminAccessReply | null>(null)
  const [step, setStep] = useState<Step>(LIST)
  const [message, setMessage] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  // True while the desktop app holds an approval or an unconfirmed code for this screen.
  const unfinished = useRef(false)
  const asked = useRef<string | null>(null)
  const shown = useRef(false)

  useEffect(() => {
    let current = true
    shown.current = true
    void requestAdminAccess({ action: 'status' }).then((reply) => { if (current) setStatus(reply) })
    return () => {
      current = false
      shown.current = false
      if (asked.current !== null) abandonAdminApproval(asked.current)
      // Also forgets an unconfirmed code and any approval in the desktop app.
      if (unfinished.current) void requestAdminAccess({ action: 'cancel' })
    }
  }, [])

  /** Changes step and drops anything typed or said in the last one. */
  function go(next: Step) {
    form.current?.reset()
    const wasUnfinished = unfinished.current
    unfinished.current = next.kind !== 'list' && next.kind !== 'name'
    if (wasUnfinished && !unfinished.current) void requestAdminAccess({ action: 'cancel' })
    setStep(next)
    setMessage('')
  }

  async function ask(action: AdminAccessAction): Promise<AdminAccessReply> {
    setBusy(true)
    setMessage('')
    setSaved('')
    const reply = await requestAdminAccess(action)
    setBusy(false)
    setStatus(reply)
    return reply
  }

  /** Gets two admins' approval first once the first two are set up. */
  async function approvedFor(action: AdminAccessAction): Promise<boolean> {
    const reply = await ask(action)
    if (reply.code !== 'approval' || reply.approval === undefined) {
      setMessage(describeAdminReply(reply))
      return false
    }
    const { approvalId } = reply.approval
    if (!shown.current) {
      abandonAdminApproval(approvalId)
      return false
    }
    asked.current = approvalId
    const refusal = await collectAdminApproval(approvalId)
    asked.current = null
    if (!shown.current) {
      abandonAdminApproval(approvalId)
      return false
    }
    setMessage(refusal ?? '')
    return refusal === null
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const read = (name: string) => String(data.get(name) ?? '')
    if (step.kind === 'name') {
      const adminName = read('adminName').trim()
      if (adminName === '') return setMessage(describeAdminReply({ ...status!, code: 'name' }))
      if (status?.ready && !await approvedFor({ action: 'askToAdd', adminName })) return
      return go({ kind: 'add', adminName })
    }
    event.currentTarget.reset()
    const passphrase = read('passphrase')
    if (step.kind !== 'code') {
      if (passphrase !== read('repeat')) return setMessage('The two passphrases do not match. Enter both again.')
      if ([...passphrase.normalize('NFC')].length < MIN_PASSPHRASE_CHARACTERS) return setMessage(describeAdminReply({ ...status!, code: 'weak' }))
    }
    if (step.kind === 'list') return
    const reply = await ask(
      step.kind === 'add' ? { action: 'beginEnrolment', adminName: step.adminName, passphrase }
        : step.kind === 'reset' ? { action: 'beginReset', adminId: step.admin.adminId, passphrase }
          : step.kind === 'recover' ? { action: 'beginRecovery', adminId: step.admin.adminId, passphrase, recoveryCode: read('code') }
            : { action: 'confirm', ticket: step.ticket, recoveryCode: read('code') })
    if (reply.code === 'confirm' && reply.ticket && reply.recoveryCode) {
      return go({ kind: 'code', ticket: reply.ticket, recoveryCode: reply.recoveryCode })
    }
    if (reply.code === 'done') {
      unfinished.current = false
      go(LIST)
      return setSaved('Saved. Keep the recovery code away from this computer.')
    }
    if (reply.code === 'exists') go({ kind: 'name' })
    else if (OVER.has(reply.code) || (step.kind === 'code' && (reply.code === 'shared' || reply.code === 'unchecked'))) go(LIST)
    setMessage(describeAdminReply(reply))
  }

  if (status === null) return null
  const note = message === '' ? null : <p className="font-semibold text-amber-200" data-testid="admin-sign-off-message" role="alert">{message}</p>
  const actions = (label: string) => (
    <div className="flex flex-wrap gap-2">
      <button className={BUTTON} data-testid="admin-sign-off-submit" disabled={busy} type="submit">{busy ? 'Checking…' : label}</button>
      <button className={BUTTON} data-testid="admin-sign-off-cancel" disabled={busy} type="button" onClick={() => go(LIST)}>Cancel</button>
    </div>
  )

  if (status.state === 'damaged' || status.state === 'error') {
    return <Panel warning title={status.state === 'damaged' ? 'Admin sign-off is locked' : 'Could not check admin sign-off'}>
      <p>{status.state === 'damaged' ? describeAdminReply({ ...status, code: 'damaged' }) : 'Close Settings and open it again.'} Closed searches stay closed. Running searches and tracking are not affected.</p>
    </Panel>
  }
  if (step.kind === 'code') {
    return <Panel warning title="Write down your recovery code">
      <p>Nothing has changed yet. This code is yours alone and is shown once. It works once, to choose a new passphrase if you forget yours.</p>
      <p className="select-all break-all font-mono text-base font-bold text-stone-50" data-testid="admin-sign-off-code">{step.recoveryCode}</p>
      <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
        <Field label="Type the recovery code to confirm" name="code" testId="admin-sign-off-code-again" />
        {note}
        {actions('Confirm and finish')}
      </form>
    </Panel>
  }
  if (step.kind === 'name') {
    return <Panel title="Add an admin">
      <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
        <Field label="Admin’s full name" name="adminName" testId="admin-sign-off-name" />
        {note}
        {actions('Continue')}
      </form>
    </Panel>
  }
  if (step.kind !== 'list') {
    const name = step.kind === 'add' ? step.adminName : step.admin.adminName
    return <Panel title={`${name}: choose your own passphrase`}>
      <p>Only {name} should type here. Do not share it, and do not use the settings passphrase.</p>
      <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
        {step.kind === 'recover' ? <Field label="Your recovery code" name="code" testId="admin-sign-off-old-code" /> : null}
        <Field label="New passphrase (at least 12 characters)" name="passphrase" secret testId="admin-sign-off-new" />
        <Field label="Repeat new passphrase" name="repeat" secret testId="admin-sign-off-repeat" />
        {note}
        {actions('Continue')}
      </form>
    </Panel>
  }

  const blocked = !status.ready && settingsState !== 'unlocked'
  return <Panel title="Admin sign-off" warning={!status.ready}>
    <p>Two different admins must approve any change to a closed, locked or archived search. Each needs their own passphrase, set up here. One is enough to accept lost evidence, or to finish a search whose tracker history is gone for good.</p>
    {status.ready ? null : (
      <p data-testid="admin-sign-off-setup-note">
        {status.admins.length === 0 ? 'No admins are set up, so closed searches cannot be changed.' : 'One admin is set up. A second is needed before closed searches can be changed.'}
        {' '}The team lead sets up the first two with the settings passphrase. The app cannot check that they are two different people, so both should be here.
      </p>
    )}
    {blocked ? <p className="font-semibold text-amber-200">{settingsState === 'unconfigured' ? 'Set up settings protection above first.' : 'Unlock protected settings above first.'}</p> : null}
    {status.copyWarning ? <p className="text-amber-200" role="alert">Sign-off works, but its spare copy could not be saved. Check this computer has free disk space. If this stays, contact SAR Tracker support.</p> : null}
    {saved === '' ? null : <p className="text-emerald-300" role="status">{saved}</p>}
    <ul className="space-y-2" data-testid="admin-sign-off-list">
      {status.admins.map((admin) => (
        <li className="flex flex-wrap items-center justify-between gap-2" key={admin.adminId}>
          <span className="min-w-0 break-words font-semibold text-stone-50">{admin.adminName}</span>
          <span className="flex flex-wrap gap-2">
            <button aria-label={`Forgotten passphrase for ${admin.adminName}`} className={BUTTON} disabled={busy} onClick={() => go({ kind: 'recover', admin })} type="button">Forgotten passphrase</button>
            <button aria-label={`Lost both for ${admin.adminName}`} className={BUTTON} disabled={busy} type="button" onClick={() => {
              void approvedFor({ action: 'askToReset', adminId: admin.adminId }).then((approved) => { if (approved) go({ kind: 'reset', admin }) })
            }}>Lost both</button>
          </span>
        </li>
      ))}
    </ul>
    {note}
    <button className={BUTTON} data-testid="admin-sign-off-add" disabled={busy || blocked} onClick={() => go({ kind: 'name' })} type="button">Add an admin</button>
    {status.ready ? <p className="text-stone-300">Adding an admin, or helping one who lost both their passphrase and code, needs two other admins to approve. With only two admins, one who loses both needs SAR Tracker support, so set up at least three.</p> : null}
  </Panel>
}

function Panel({ title, warning = false, children }: { readonly title: string, readonly warning?: boolean, readonly children: ReactNode }) {
  return (
    <section aria-label="Admin sign-off" data-testid="admin-sign-off"
      className={`space-y-3 border px-4 py-3 text-sm text-stone-200 ${warning ? 'border-amber-500/50 bg-amber-950/40' : 'border-[var(--sar-line)] bg-[var(--sar-panel-sunken)]'}`}>
      <h3 className="font-semibold text-stone-50">{title}</h3>
      {children}
    </section>
  )
}

/** An input whose value is read on submit and never stored. */
function Field({ label, name, testId, secret = false }: {
  readonly label: string, readonly name: string, readonly testId: string, readonly secret?: boolean
}) {
  return (
    <label className="block space-y-1">
      <span className="sar-section-label">{label}</span>
      <input autoComplete="off" className="sar-input w-full px-3 py-2 text-sm" data-testid={testId} name={name}
        spellCheck={false} type={secret ? 'password' : 'text'} />
    </label>
  )
}
