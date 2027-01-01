import { useEffect, useRef, useState } from 'react'
import { requestWords, saveKeyFailure, wordMessages, type WordAction } from '../../features/coordinates/what3words'
import { SettingsGroup } from './settings-fields'

/** Secret entry stays outside the general settings draft, persistence and diagnostics. */
export function What3wordsSettings({ locked, onRefused }: { readonly locked: boolean, readonly onRefused: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [temporary, setTemporary] = useState(false)
  const [message, setMessage] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [entered, setEntered] = useState(false)
  const enabled = !!window.sartrackerElectron?.what3words
  const pending = useRef<{ testId: string | null } | null>(null)

  useEffect(() => {
    if (!enabled) return
    let current = true
    void requestWords({ action: 'status' }).then(reply => {
      if (current && !pending.current) setTemporary(reply.code === 'session')
    })
    return () => {
      current = false
      if (pending.current?.testId) void requestWords({ action: 'cancel', id: pending.current.testId })
      pending.current = null
    }
  }, [enabled])

  /** Clear the masked field before IPC, even on failure. */
  async function run(action: WordAction['action']) {
    if (!input.current || pending.current || action === 'lookup' || action === 'cancel') return
    const operation = { testId: action === 'test' ? crypto.randomUUID() : null }
    pending.current = operation
    const key = input.current.value.trim()
    input.current.value = ''
    setEntered(false)
    setMessage('')
    setBusy(true)
    setConfirm(false)
    const result = await requestWords(action === 'save' || action === 'session' ? { action, key }
      : action === 'test' ? { action, id: operation.testId! } : { action })
    if (result.code === 'locked') onRefused()
    if (pending.current !== operation) return
    const status = await requestWords({ action: 'status' })
    if (pending.current !== operation) return
    pending.current = null
    setTemporary(status.code === 'session')
    const feedback = result.code === 'found' ? wordMessages.invalid : wordMessages[result.code]
    setMessage(action === 'save' && result.code === 'storage' ? saveKeyFailure : feedback)
    setBusy(false)
  }

  if (!enabled) return null
  return (
    <SettingsGroup title="what3words" description="Key changes apply immediately. Check your team’s permissions and limits before testing.">
      <label className="block text-sm">
        Team API key
        <input ref={input} type="password" autoComplete="new-password" spellCheck={false}
          className="sar-input mt-2 w-full px-3 py-2" disabled={busy}
          onChange={event => { setMessage(''); setConfirm(false); setEntered(!!event.target.value.trim()) }}
          data-testid="what3words-key" />
      </label>
      <div className="flex flex-wrap gap-2 text-sm">
        <button type="button" className="sar-button px-3 py-2" disabled={locked || busy || !entered} onClick={() => void run('save')}>Save or replace key</button>
        <button type="button" className="sar-button px-3 py-2" disabled={busy || !entered} onClick={() => void run('session')}>Use until quit</button>
        {temporary && <button type="button" className="sar-button px-3 py-2" disabled={busy} onClick={() => void run('clearSession')}>Clear temporary key</button>}
        <button type="button" className="sar-button px-3 py-2" disabled={locked || busy}
          onClick={() => confirm ? void run('remove') : setConfirm(true)}>
          {confirm ? 'Confirm removal of saved and temporary keys' : 'Remove key'}
        </button>
      </div>
      {locked && <p className="sar-helper-text">Saving or removing the key needs the settings passphrase.</p>}
      {temporary && <p className="sar-helper-text">{wordMessages.session}</p>}
      <p className="sar-helper-text">Testing sends the active key and ///filled.count.soap to what3words and uses one lookup. Save the key or choose Use until quit first.</p>
      <button type="button" className="sar-button px-3 py-2 text-sm" disabled={busy || entered} onClick={() => void run('test')}>Test active key online</button>
      <p role="status" className="text-sm text-amber-200">{busy ? 'Working…' : message === wordMessages.session ? '' : message}</p>
    </SettingsGroup>
  )
}
