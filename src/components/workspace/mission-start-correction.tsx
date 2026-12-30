import { useState } from 'react'

import { correctMissionStart, describeStartCorrectionError } from '../../features/mission/correct-mission-start'

/**
 * Asks for the real mission start when the laptop clock is behind the recorded
 * one. The time is never pre-filled: only the coordinator knows it.
 */
export function MissionStartCorrection(props: { readonly needed: boolean }) {
  const [startTime, setStartTime] = useState('')
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const startMs = Date.parse(startTime)
  const canSave = !saving && Number.isFinite(startMs) && name.trim() !== ''

  return (
    <>
      {props.needed ? (
        <fieldset className="sar-readout my-2 space-y-2 p-3" data-testid="mission-start-correction" disabled={saving}>
          <legend className="text-sm font-bold">Correct the mission start time</legend>
          <p className="text-sm">First check that this laptop&apos;s date and time are right. Then enter when the mission really started. If you are not sure, choose the earlier time.</p>
          <label className="block text-sm">Real start time
            <input className="sar-input block w-full" data-testid="mission-start-correction-time" onChange={(event) => setStartTime(event.target.value)} type="datetime-local" value={startTime} />
          </label>
          <label className="block text-sm">Your name
            <input className="sar-input block w-full" data-testid="mission-start-correction-name" onChange={(event) => setName(event.target.value)} value={name} />
          </label>
          <button
            className="sar-button w-full px-3 py-2 text-sm font-bold"
            data-testid="mission-start-correction-save"
            disabled={!canSave}
            onClick={() => {
              setSaving(true)
              setError(null)
              correctMissionStart({ startTime: new Date(startMs).toISOString(), correctedBy: name.trim() })
                .then(setError)
                .catch((reason: unknown) => setError(describeStartCorrectionError(reason)))
                .finally(() => setSaving(false))
            }}
            type="button"
          >
            {saving ? 'Correcting…' : 'Correct start time'}
          </button>
        </fieldset>
      ) : null}
      {error === null ? null : <p className="sar-inline-alert p-2 text-sm" role="alert">{error}</p>}
    </>
  )
}
