import { useRef, useState } from 'react'
import { useMissionStore } from '../features/mission/mission-store'
import { useOutingStore } from '../features/outings/outing-store'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'
import { InlineDecisionDialog } from './inline-decision-dialog'
import type { Mission } from '../infrastructure/mission-store/tauri-mission-store'

/** Capture one operator pause and its active outing for the whole decision. */
export default function NewSearchDay({ mission, cancel }: { readonly mission: Mission; readonly cancel: () => void }) {
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [initial] = useState(() => useOutingStore.getState().trailOutings)
  const previous = initial?.find(o => o.ended_at === null) ?? null
  const ready = useOutingStore(s => s.activeMissionId === mission.id && !!s.controller && !!initial &&
    s.trailOutings === initial && !s.saving)

  /** Never replay an unconfirmed transition or close the question on failure. */
  async function submit() {
    if (submitting.current) return
    const state = useMissionStore.getState()
    const outings = useOutingStore.getState()
    if (!mission.pause_event_id || state.currentMission !== mission || !state.controller || !ready ||
      outings.trailOutings !== initial || outings.saving || outings.activeMissionId !== mission.id) {
      setError('The mission or its outings changed. Cancel and check Mission before trying again.')
      return
    }
    if (!name.trim()) {
      setError('Enter a name for the new day.')
      return
    }
    submitting.current = true
    setBusy(true)
    try {
      const resumed = await state.controller.resumeMission({ label: name.trim(), pauseEventId: mission.pause_event_id, previous })
      if (!resumed) throw new Error('Check the current mission and its outings.')
    } catch (reason) {
      setError(`Could not confirm the new day. ${reason instanceof Error ? reason.message : 'Check Mission and Outings.'}`)
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <InlineDecisionDialog labelledBy="new-search-day-title" className="sar-module mb-3 space-y-3 p-3"
    data-testid="new-search-day" busy={busy} onCancel={cancel}>
    <strong id="new-search-day-title">Start a new search day</strong>
    <p>{previous ? <>End <strong className="break-all">{previous.label}</strong> at the pause on {formatOperatorLocalTimestamp(mission.pause_time)}.</>
      : 'Leave earlier records as they are.'} The new day starts when you resume.</p>
    <p>Earlier named trails will be hidden. Bring them back in Layers → Search days. Fixes outside named days stay available.</p>
    <label className="block">New day name
      <input className="sar-input mt-1 w-full" value={name} onChange={e => {
        setName(e.target.value)
        if (error === 'Enter a name for the new day.') setError('')
      }}
        data-testid="new-search-day-name" disabled={busy} maxLength={120} />
    </label>
    {!ready && !busy && <p role="alert">Cancel and check Mission → Outings before starting a new day.</p>}
    {error && <p role="alert" className="sar-inline-alert p-2">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className="sar-button px-3 py-2" onClick={cancel} disabled={busy}>Cancel</button>
      <button type="button" className="sar-button-focus px-3 py-2" data-testid="confirm-new-search-day"
        disabled={!ready || busy} onClick={() => void submit()}>{busy ? 'Starting…' : 'Start day and resume'}</button>
    </div>
  </InlineDecisionDialog>
}
