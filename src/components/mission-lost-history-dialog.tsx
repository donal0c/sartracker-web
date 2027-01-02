import { useEffect, useRef, useState, type FormEvent } from 'react'

import { InlineDecisionDialog } from './inline-decision-dialog'
import type { LostHistoryReport, LostHistorySignOff } from '../features/admin-sign-off/admin-access-types'
import { abandonAdminApproval, collectAdminApproval, requestAdminAccess } from '../features/admin-sign-off/admin-approval'
import { describeAdminReply } from '../features/admin-sign-off/describe-admin-reply'
import { describeLostHistoryGap } from '../features/admin-sign-off/describe-lost-history'

const TITLE_ID = 'mission-lost-history-title'
const DESCRIPTION_ID = 'mission-lost-history-description'
// Always within what the desktop app can record, whatever the letters.
const MAX_CHARACTERS = 1_000

/**
 * The exceptional way to finish a search whose tracker history is gone for
 * good. The desktop app decides whether it is allowed at all; one admin states
 * how the loss was confirmed and signs with their own passphrase [DON-220].
 */
export function MissionLostHistoryDialog({ missionId, onCancel, onSigned }: {
  readonly missionId: string
  readonly onCancel: () => void
  /** Finishes with exactly the words that were signed, using that one approval. */
  readonly onSigned: (signOff: LostHistorySignOff, approvalId: string) => void
}) {
  const [report, setReport] = useState<LostHistoryReport | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [reason, setReason] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(true)
  // The search is still recording and nothing has been finished, so this can be stopped.
  const [asking, setAsking] = useState(false)
  // The sign-off window is in front and has its own way out.
  const [signing, setSigning] = useState(false)
  const open = useRef(true)
  const asked = useRef<string | null>(null)
  const actions = useRef<HTMLDivElement>(null)

  async function check() {
    setBusy(true)
    setMessage('')
    const reply = await requestAdminAccess({ action: 'checkLostHistory', missionId })
    if (!open.current) return
    setBusy(false)
    setReport(reply.lostHistory ?? null)
    if (reply.lostHistory === undefined) setMessage('Could not check what is missing. Nothing was changed. Check again.')
  }

  useEffect(() => {
    open.current = true
    void requestAdminAccess({ action: 'checkLostHistory', missionId }).then((reply) => {
      if (!open.current) return
      setBusy(false)
      setReport(reply.lostHistory ?? null)
      if (reply.lostHistory === undefined) setMessage('Could not check what is missing. Nothing was changed. Check again.')
    })
    return () => {
      open.current = false
      // A signature for a question nobody can see any more must not stay usable.
      if (asked.current !== null) abandonAdminApproval(asked.current)
      asked.current = null
    }
  }, [missionId])

  // The answer makes the question taller. Keep its buttons on screen when they are all there is to do.
  useEffect(() => {
    if (report !== null && !report.ready) actions.current?.scrollIntoView?.({ block: 'nearest' })
    if (asking) actions.current?.scrollIntoView?.({ block: 'nearest' })
  }, [report, asking])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const signOff = { confirmation: confirmation.trim(), reason: reason.trim() }
    setBusy(true)
    setMessage('')
    const reply = await requestAdminAccess({ action: 'askLostHistory', missionId, ...signOff })
    if (!open.current) {
      if (reply.approval !== undefined) abandonAdminApproval(reply.approval.approvalId)
      return
    }
    if (reply.approval === undefined) {
      setBusy(false)
      if (reply.lostHistory !== undefined) setReport(reply.lostHistory)
      if (reply.code !== 'not_lost') setMessage(describeAdminReply(reply))
      return
    }
    const { approvalId } = reply.approval
    asked.current = approvalId
    setSigning(true)
    const refusal = await collectAdminApproval(approvalId)
    if (!open.current) return
    setSigning(false)
    if (refusal !== null) {
      asked.current = null
      setBusy(false)
      setMessage(refusal)
      return
    }
    // Before Finish, because Finish stops recording and this can take minutes.
    setAsking(true)
    const confirmed = await requestAdminAccess({ action: 'confirmLostHistory', missionId, ...signOff })
    if (!open.current) return
    setAsking(false)
    setBusy(false)
    if (confirmed.code === 'done') {
      // From here Finish owns it, and ends it whatever happens.
      asked.current = null
      onSigned(signOff, approvalId)
      return
    }
    abandonAdminApproval(approvalId)
    asked.current = null
    if (confirmed.lostHistory !== undefined) setReport(confirmed.lostHistory)
    setMessage(confirmed.code === 'not_lost' ? 'Not finished. The server was asked again and this is no longer allowed. It must be signed off again.' : `Not finished. ${describeAdminReply(confirmed)}`)
  }

  return (
    <InlineDecisionDialog busy={busy && report !== null} canStop={!signing} className="mt-4 border border-amber-500/50 bg-amber-950/60 p-4 text-[13px] text-stone-200 shadow-xl"
      data-testid="mission-lost-history-dialog" describedBy={DESCRIPTION_ID} labelledBy={TITLE_ID} onCancel={onCancel}>
      <p className="font-semibold text-amber-200" id={TITLE_ID}>Finish without tracker history that is gone for good</p>
      <p className="mt-2 leading-relaxed" id={DESCRIPTION_ID}>
        Only for a tracker whose history no longer exists on a server that otherwise works. SAR Tracker cannot prove that: a tracker hidden from this login
        looks the same as a deleted one. First ask whoever runs the server. This search will always show a warning.
      </p>
      {report === null || report.gaps.length === 0 ? null : (
        <ul className="mt-3 max-h-32 space-y-0.5 overflow-y-auto border border-[var(--sar-line)] bg-[var(--sar-panel-sunken)] p-2" data-testid="mission-lost-history-gaps">
          {report.gaps.map((gap, index) => <li className="break-words" key={index}>{describeLostHistoryGap(gap)}</li>)}
        </ul>
      )}
      {report === null && busy ? <p className="mt-3" role="status">Asking the tracking server…</p> : null}
      {report?.blocked ? <p className="mt-3 font-semibold text-amber-200" data-testid="mission-lost-history-blocked" role="status">Not allowed yet. {report.blocked}</p> : null}
      <form className="mt-3 space-y-3" onSubmit={(event) => void submit(event)}>
        {report?.ready ? (
          <>
            <label className="block space-y-1">
              <span className="sar-section-label">How was it confirmed that this history is gone?</span>
              <textarea className="sar-input min-h-16 w-full px-3 py-2 text-sm" data-testid="mission-lost-history-confirmation" maxLength={MAX_CHARACTERS}
                onChange={(event) => setConfirmation(event.target.value)} placeholder="Who you asked, what they checked, and when." value={confirmation} />
            </label>
            <label className="block space-y-1">
              <span className="sar-section-label">Why finish without it?</span>
              <textarea className="sar-input min-h-16 w-full px-3 py-2 text-sm" data-testid="mission-lost-history-reason" maxLength={MAX_CHARACTERS}
                onChange={(event) => setReason(event.target.value)} value={reason} />
            </label>
          </>
        ) : null}
        {asking ? <p data-testid="mission-lost-history-asking" role="status">Signed. Asking the tracking server once more. The search is still recording.</p> : null}
        {message === '' ? null : <p className="font-semibold text-amber-200" data-testid="mission-lost-history-message" role="alert">{message}</p>}
        <div className="flex flex-wrap gap-2" ref={actions}>
          {report?.ready ? (
            <button className="sar-button px-3 py-2 text-[12px] font-bold disabled:opacity-40" data-testid="mission-lost-history-sign"
              disabled={busy || confirmation.trim() === '' || reason.trim() === ''} type="submit">Continue to admin sign-off</button>
          ) : (
            <button className="sar-button px-3 py-2 text-[12px] font-bold disabled:opacity-40" data-testid="mission-lost-history-check" disabled={busy}
              onClick={() => void check()} type="button">{busy ? 'Checking…' : 'Check again'}</button>
          )}
          <button className="sar-button px-3 py-2 text-[12px] font-bold disabled:opacity-40" data-testid="mission-lost-history-cancel" disabled={signing}
            onClick={onCancel} type="button">Keep the search running</button>
        </div>
      </form>
    </InlineDecisionDialog>
  )
}
