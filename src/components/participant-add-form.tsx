import { useState, type ReactNode } from 'react'

import { useMissionStore } from '../features/mission/mission-store'
import { resolveParticipantEffectiveFrom, type ParticipantHistoryStart } from '../features/participants/participant-history-start'
import { useParticipantStore } from '../features/participants/participant-store'

/** Loads only during a mission. Folding the panel keeps the coordinator’s draft mounted. */
export default function ParticipantAddForm({ simplified, saving, actor, catalogueStatus }: {
  readonly simplified: boolean
  readonly saving: boolean
  readonly actor: string
  readonly catalogueStatus: ReactNode
}) {
  const controller = useParticipantStore((state) => state.controller)
  const availableDevices = useParticipantStore((state) => state.availableDevices)
  const availableGroups = useParticipantStore((state) => state.availableGroups)
  const groupsObserved = useParticipantStore(state => state.groupsObserved)
  const lastKnown = useParticipantStore(state => state.rosterLastKnown)
  const reconnecting = useParticipantStore(state => state.rosterReconnectPending)
  const rosterComplete = useParticipantStore(state => state.rosterComplete && !state.rosterLastKnown)
  const missionStartTime = useMissionStore((state) => state.currentMission?.start_time ?? null)
  const [addKind, setAddKind] = useState<'device' | 'group'>('device')
  const [addRef, setAddRef] = useState('')
  const [choseLastKnown, setChoseLastKnown] = useState(false)
  // A choice made in one outage does not confirm a later outage.
  if (!lastKnown && choseLastKnown) setChoseLastKnown(false)
  const waiting = reconnecting || (lastKnown && addKind === 'group')
  const [effectiveFrom, setEffectiveFrom] = useState('')
  const [historyStart, setHistoryStart] = useState<ParticipantHistoryStart | null>(null)
  const [addError, setAddError] = useState<string | null>(null)

  // A native select falls back to Choose… without firing onChange when its
  // option disappears. Discard that choice even if the same ID later returns.
  const [choiceError, setChoiceError] = useState<string | null>(null)
  const selected = addKind === 'device'
    ? availableDevices.find(device => device.device_id === addRef)
    : availableGroups.find(group => group.group_id === addRef)
  /** Clear just the stale reference. Keep the requested history period. */
  function refuseChoice(message: string) {
    setAddRef('')
    setChoiceError(message)
  }
  if (addRef && (!selected || waiting || (lastKnown && !choseLastKnown))) {
    const confirmed = addKind === 'group' ? groupsObserved : rosterComplete
    refuseChoice(confirmed && !waiting ? 'That choice is no longer listed. Choose again.'
      : 'Check the tracking connection and refresh the list. Choose again.')
  }

  /** Changing the time choice clears any validation message from the old choice. */
  function chooseHistoryStart(choice: ParticipantHistoryStart): void {
    setHistoryStart(choice)
    setAddError(null)
  }

  return (
    <div className="grid gap-2 border-t border-[var(--sar-line)] pt-3 sm:grid-cols-2">
      <select className="sar-input px-2 py-2 text-xs" aria-label="Participant type" data-testid="participant-add-kind" onChange={(event) => {
        const nextKind = event.target.value as 'device' | 'group'
        setAddKind(nextKind)
        setAddRef('')
        setChoiceError(null)
        setAddError(null)
        // Opening Add group re-reads the Traccar groups [DON-330].
        if (nextKind === 'group') void controller?.refreshCatalogue()
      }} value={addKind}>
        <option value="device">{simplified ? 'One person' : 'Individual device'}</option>
        <option value="group">{simplified ? 'A group' : 'Traccar group'}</option>
      </select>
      {addKind === 'group' ? (
        <div className="sm:col-span-2">
          {catalogueStatus}
        </div>
      ) : null}
      {lastKnown && <p className="text-xs text-amber-300 sm:col-span-2" role="status">
        {waiting ? 'Wait for the tracking connection to refresh the list.'
          : 'Last known list. Check the radio ID with the team before adding it.'}
      </p>}
      <select disabled={waiting} className="sar-input px-2 py-2 text-xs" aria-label={addKind === 'device' ? 'Choose a device' : 'Choose a group'} data-testid="participant-add-ref" onChange={(event) => {
        setAddRef(event.target.value)
        setChoseLastKnown(lastKnown)
        setChoiceError(null)
      }} value={addRef}>
        <option value="">Choose…</option>
        {(addKind === 'device' ? availableDevices : availableGroups).map((item) => {
          const id = 'device_id' in item ? item.device_id : item.group_id
          return <option key={id} value={id}>{item.name}{lastKnown ? ` (${id})` : ''}</option>
        })}
      </select>
      <fieldset className="space-y-1 text-[11px] text-stone-300 sm:col-span-2" data-testid="participant-history-start">
        <legend className="font-semibold text-stone-200">{simplified ? 'Show their positions from' : 'History from (required)'}</legend>
        <label className="flex items-center gap-2">
          <input checked={historyStart === 'mission-start'} data-testid="participant-history-start-mission" name="participant-history-start" onChange={() => chooseHistoryStart('mission-start')} type="radio" />
          Mission start{missionStartTime === null ? '' : ` (${new Date(missionStartTime).toLocaleString()})`}
        </label>
        <label className="flex items-center gap-2">
          <input checked={historyStart === 'now'} data-testid="participant-history-start-now" name="participant-history-start" onChange={() => chooseHistoryStart('now')} type="radio" />
          Now (no earlier history)
        </label>
        <div className="flex items-center gap-2">
          <label className="flex shrink-0 items-center gap-2">
            <input checked={historyStart === 'custom'} data-testid="participant-history-start-custom" name="participant-history-start" onChange={() => chooseHistoryStart('custom')} type="radio" />
            Custom
          </label>
          <input aria-label="Custom history start time" className="sar-input min-w-0 flex-1 px-2 py-1 text-xs" data-testid="participant-effective-from" onChange={(event) => {
            setEffectiveFrom(event.target.value)
            chooseHistoryStart('custom')
          }} type="datetime-local" value={effectiveFrom} />
        </div>
      </fieldset>
      {choiceError || addError ? (
        <p className="text-xs text-rose-300 sm:col-span-2" data-testid="participant-add-error">{choiceError ?? addError}</p>
      ) : null}
      <button
        className="sar-action-primary px-3 py-2 text-xs font-bold sm:col-span-2"
        data-testid="participant-add-btn"
        disabled={saving || waiting || !selected || historyStart === null}
        onClick={() => {
          if (!selected) return
          const resolution = resolveParticipantEffectiveFrom({
            choice: historyStart,
            missionStartTime,
            customLocalDateTime: effectiveFrom,
          })
          if (!resolution.ok) {
            setAddError(resolution.message)
            return
          }
          void controller?.addParticipant({
            ...(addKind === 'group'
              ? { kind: 'group', ref: { traccar_group_id: addRef, name: selected.name } } as const
              : { kind: 'device', ref: addRef } as const),
            confirmed_by: actor,
            ...(resolution.effectiveFrom === undefined ? {} : { effective_from: resolution.effectiveFrom }),
          }, refuseChoice, choseLastKnown).then((result) => {
            if (result !== null) {
              setAddRef('')
              setEffectiveFrom('')
              setHistoryStart(null)
            }
          })
        }}
        type="button"
      >
        {simplified ? 'Add' : 'Add participant'}
      </button>
    </div>
  )
}
