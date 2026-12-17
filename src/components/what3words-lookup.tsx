import { useEffect, useRef, useState } from 'react'
import { convertCoordinates, createCoordinateConverterDraft, type CoordinateConversionResult } from '../features/coordinates/coordinate-tool'
import { requestWords, wordMessages, type WordReply } from '../features/coordinates/what3words'
import { isWithinIreland } from '../lib/coordinates'

/** One explicit request per attempt. Nothing survives an edit, mode change or dismissal. */
export function What3wordsLookup({ onConfirm }: { onConfirm: (position: CoordinateConversionResult) => void }) {
  const [words, setWords] = useState('')
  const [reply, setReply] = useState<WordReply | null>(null)
  const [busy, setBusy] = useState(false)
  const request = useRef({ attempt: 0, pending: false })
  useEffect(() => {
    const state = request.current
    return () => {
      state.attempt++
      if (state.pending) void requestWords({ action: 'cancel' })
    }
  }, [])

  if (!window.sartrackerElectron?.what3words) return <p>{wordMessages.desktop}</p>
  const match = reply?.code === 'found' ? reply : null
  const canPreview = match && isWithinIreland(match.latitude, match.longitude)

  /** Invalidate first so even a response racing cancellation cannot publish a result. */
  function edit(value: string) {
    request.current.attempt++
    if (request.current.pending) void requestWords({ action: 'cancel' })
    request.current.pending = false
    setBusy(false)
    setWords(value)
    setReply(null)
  }

  /** Send only on the explicit online action, never on a keystroke. */
  async function lookup() {
    // Keep focus inside the modal so Escape and Tab work during and after IPC.
    if (request.current.pending) return
    const id = ++request.current.attempt
    request.current.pending = true
    setReply(null)
    setBusy(true)
    const result = await requestWords({ action: 'lookup', words })
    if (id !== request.current.attempt) return
    request.current.pending = false
    setBusy(false)
    setReply(result)
  }

  return (
    <section className="space-y-4">
      <label className="block text-sm">
        what3words address
        <input className="sar-input mt-2 w-full px-3 py-2 font-mono" autoComplete="off"
          autoCorrect="off" autoCapitalize="none" spellCheck={false} placeholder="///word.word.word"
          data-testid="coordinate-input-w3w" value={words} onChange={event => edit(event.target.value)} />
      </label>
      <p className="sar-helper-text">Lookup sends these words and the team key to what3words. Check permission first. A valid address can still be the wrong place.</p>
      <div className="flex flex-wrap gap-3">
        <button className="sar-action-primary px-4 py-2 text-sm aria-disabled:opacity-50" type="button" aria-disabled={busy}
          data-testid="what3words-lookup" onClick={() => void lookup()}>Look up online</button>
        <button className="sar-button px-4 py-2 text-sm" type="button" onClick={() => edit('')}>Reset</button>
      </div>
      <p role="status" data-testid="what3words-status" className="text-sm text-amber-200">
        {busy ? 'Looking up…' : reply?.code === 'found'
          ? canPreview ? 'Exact match. Read the words back and check the area independently.'
            : 'Outside the Irish map area. Check the words with the caller.'
          : reply && wordMessages[reply.code]}
      </p>
      {match && canPreview && (
        <button className="sar-button-focus px-4 py-2 text-sm" type="button" data-testid="what3words-confirm"
          onClick={() => {
            try {
              const position = convertCoordinates({
                ...createCoordinateConverterDraft(), mode: 'dd',
                latitude: String(match.latitude), longitude: String(match.longitude),
              })
              edit('')
              onConfirm(position)
            } catch {
              setReply({ code: 'invalid' })
            }
          }}>Words confirmed · Show coordinates</button>
      )}
    </section>
  )
}
