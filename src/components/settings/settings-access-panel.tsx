import { useRef, useState, type FormEvent, type ReactNode } from 'react'

import type { SettingsAccessReply } from '../../features/settings/settings-access-types'
import type { SettingsAccess } from '../../features/settings/use-settings-access'

type Step = 'unlock' | 'setup' | 'recover' | { readonly ticket: string, readonly recoveryCode: string }

const MIN_PASSPHRASE_CHARACTERS = 12

/**
 * Local settings protection: first setup, unlocking and recovery. Typed secrets
 * stay in the inputs, never in React state, and are cleared on every attempt
 * [DON-219, DON-221].
 */
export function SettingsAccessPanel({ status, request }: Pick<SettingsAccess, 'request'> & {
  readonly status: NonNullable<SettingsAccess['status']>
}) {
  const [step, setStep] = useState<Step>('unlock')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const { state } = status

  /** Changes step and drops anything typed or said in the last one. */
  function go(next: Step) {
    form.current?.reset()
    setStep(next)
    setMessage('')
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const read = (name: string) => String(data.get(name) ?? '')
    const passphrase = read('passphrase')
    event.currentTarget.reset()
    if (step === 'setup' || step === 'recover') {
      if (passphrase !== read('repeat')) return setMessage('The two passphrases do not match. Enter both again.')
      if ([...passphrase.normalize('NFC')].length < MIN_PASSPHRASE_CHARACTERS) return setMessage(describe({ state, code: 'weak' }))
    }
    setBusy(true)
    setMessage('')
    const reply = await request(
      step === 'unlock' ? { action: 'unlock', passphrase }
        : step === 'setup' ? { action: 'beginSetup', passphrase }
          : step === 'recover' ? { action: 'beginRecovery', passphrase, recoveryCode: read('code') }
            : { action: 'confirm', ticket: step.ticket, recoveryCode: read('code') })
    setBusy(false)
    if (reply.code === 'confirm' && reply.ticket && reply.recoveryCode) {
      return go({ ticket: reply.ticket, recoveryCode: reply.recoveryCode })
    }
    if (reply.code === 'done') return go('unlock')
    if (reply.code === 'expired' || reply.code === 'exists' || reply.code === 'missing') go('unlock')
    setMessage(describe(reply))
  }

  const note = message === '' ? null : (
    <p className="text-sm font-semibold text-amber-200" data-testid="settings-access-message" role="alert">{message}</p>
  )
  const copyWarning = status.copyWarning ? (
    <p className="text-sm text-amber-200" role="alert">
      Protection works, but its spare copy could not be saved. Check this computer has free disk space. If this stays, contact SAR Tracker support.
    </p>
  ) : null

  if (state === 'damaged') {
    return <Panel tone="warning" title="Protected settings are locked">
      <p>
        The settings protection files on this computer are missing or damaged. Searches, tracking, weather links and
        coordinate display still work. Your team lead must contact SAR Tracker support to set protection up again.
      </p>
    </Panel>
  }
  if (state === 'error') {
    return <Panel tone="warning" title="Could not check settings protection">
      <p>Protected settings stay locked until this check works. Searches and tracking are not affected.</p>
      <button className={BUTTON} data-testid="settings-access-retry" onClick={() => void request()} type="button">Check again</button>
    </Panel>
  }
  if (typeof step === 'object') {
    return <Panel tone="warning" title="Write down the recovery code">
      <p>
        Nothing has changed yet. This code is shown once. Write it down and keep it away from this computer. It works
        once, to choose a new passphrase if the team forgets this one.
      </p>
      <p className="select-all break-all font-mono text-base font-bold text-stone-50" data-testid="settings-access-code">{step.recoveryCode}</p>
      <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
        <Secret label="Type the recovery code to confirm" name="code" plain testId="settings-access-code-again" />
        {note}
        <Actions busy={busy} cancel={() => {
          go('unlock')
          // Also forgets the unconfirmed code in the desktop app.
          void request({ action: 'lock' })
        }} submit="Confirm and finish" />
      </form>
    </Panel>
  }
  if (state === 'unlocked') {
    return <Panel title="Protected settings are unlocked">
      <p>They lock again when you close Settings, or after 10 minutes without use.</p>
      {copyWarning}
      <button className={BUTTON} data-testid="settings-access-lock" onClick={() => void request({ action: 'lock' })} type="button">Lock now</button>
    </Panel>
  }
  if (step === 'setup' || step === 'recover') {
    return <Panel title={step === 'setup' ? 'Set up settings protection' : 'Use the recovery code'}>
      <p>
        {step === 'setup'
          ? 'The team lead should do this. Choose one passphrase for the people who look after this computer.'
          : 'Enter the code your team lead kept, then choose a new passphrase. You will get a new code. If the code is lost too, your team lead must contact SAR Tracker support. There is no other way to unlock these settings.'}
      </p>
      <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
        {step === 'recover' ? <Secret label="Recovery code" name="code" plain testId="settings-access-old-code" /> : null}
        <Secret label="New passphrase (at least 12 characters)" name="passphrase" testId="settings-access-new" />
        <Secret label="Repeat new passphrase" name="repeat" testId="settings-access-repeat" />
        {note}
        <Actions busy={busy} cancel={() => go('unlock')} submit="Continue" />
      </form>
    </Panel>
  }
  if (state === 'unconfigured') {
    return <Panel tone="warning" title="Settings protection is not set up">
      <p>
        Anyone using this computer can change the tracking login, admin names and maps. Your team lead can set a passphrase.
        It protects this computer only. It is not a personal login.
      </p>
      {note}
      <button className={BUTTON} data-testid="settings-access-setup" onClick={() => go('setup')} type="button">Set up protection</button>
    </Panel>
  }
  return <Panel title="Protected settings are locked">
    <p>You can still change weather links and coordinate display. Searches and tracking are not affected.</p>
    {copyWarning}
    <form className="space-y-3" onSubmit={(event) => void submit(event)} ref={form}>
      <Secret label="Settings passphrase" name="passphrase" testId="settings-access-passphrase" />
      {note}
      <div className="flex flex-wrap gap-2">
        <button className={BUTTON} data-testid="settings-access-submit" disabled={busy} type="submit">{busy ? 'Checking…' : 'Unlock'}</button>
        <button className={BUTTON} data-testid="settings-access-recover" disabled={busy} onClick={() => go('recover')} type="button">Forgotten passphrase</button>
      </div>
    </form>
  </Panel>
}

const BUTTON = 'sar-button px-3 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40'

function Panel({ title, tone, children }: { readonly title: string, readonly tone?: 'warning', readonly children: ReactNode }) {
  return (
    <section aria-label="Settings protection" data-testid="settings-access"
      className={`space-y-3 border px-4 py-3 text-sm text-stone-200 ${tone ? 'border-amber-500/50 bg-amber-950/40' : 'border-[var(--sar-line)] bg-[var(--sar-panel-sunken)]'}`}>
      <h3 className="font-semibold text-stone-50">{title}</h3>
      {children}
    </section>
  )
}

/** An input whose value is read on submit and never stored. */
function Secret({ label, name, testId, plain = false }: {
  readonly label: string, readonly name: string, readonly testId: string, readonly plain?: boolean
}) {
  return (
    <label className="block space-y-1">
      <span className="sar-section-label">{label}</span>
      <input autoComplete="off" className="sar-input w-full px-3 py-2 text-sm" data-testid={testId} name={name}
        spellCheck={false} type={plain ? 'text' : 'password'} />
    </label>
  )
}

function Actions({ busy, cancel, submit }: { readonly busy: boolean, readonly cancel: () => void, readonly submit: string }) {
  return (
    <div className="flex flex-wrap gap-2">
      <button className={BUTTON} data-testid="settings-access-submit" disabled={busy} type="submit">{busy ? 'Checking…' : submit}</button>
      <button className={BUTTON} data-testid="settings-access-cancel" disabled={busy} onClick={cancel} type="button">Cancel</button>
    </div>
  )
}

/** Says what happened and what to do next. */
function describe(reply: SettingsAccessReply): string {
  switch (reply.code) {
    case 'wrong': return 'That is not correct. Check it and try again.'
    case 'wait': {
      const seconds = Math.ceil((reply.retryAfterMs ?? 1_000) / 1_000)
      return `Too many wrong attempts. Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'}, then try again.`
    }
    case 'weak': return 'Use at least 12 characters. A few unrelated words work well.'
    case 'mismatch': return 'That does not match the code above. Check each character and type it again.'
    case 'expired': return 'This took too long or the protection changed meanwhile. Nothing was saved by this attempt. Start again.'
    case 'exists': return 'Protection is already set up on this computer.'
    case 'missing': return 'Protection is not set up on this computer.'
    case 'busy': return 'Another check is still running. Try again shortly.'
    case 'cancelled': return 'Access ended while this was being checked. Try again.'
    case 'storage': return 'Could not confirm this on disk. Check free disk space, then try again. If a new passphrase was being set, try it first.'
    default: return 'Could not finish this. Close Settings and try again.'
  }
}
