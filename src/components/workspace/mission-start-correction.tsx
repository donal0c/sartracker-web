import { useState } from 'react'

import {
  correctMissionStart,
  describeStartCorrectionError,
  fetchPositionsAfterCorrection,
  TRACKING_RESTART_FAILED,
} from '../../features/mission/correct-mission-start'
import type { MissionClockProblem } from '../../features/mission/mission-clock-store'
import { EARLIER_TIMES_QUESTION } from '../../../shared/mission-start-correction.mjs'
import { formatOperatorLocalTimestamp } from '../../features/tracking/operator-time'

/**
 * Asks for the real time of the first moment saved by a laptop clock that was
 * ahead. The time is never pre-filled: only the coordinator knows it. After a
 * saved correction whose restart failed, offers only to fetch the positions.
 */
export function MissionStartCorrection(props: { readonly problem: MissionClockProblem | undefined }) {
  const [startTime, setStartTime] = useState('')
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const startMs = Date.parse(startTime)
  const canSave = !saving && Number.isFinite(startMs) && name.trim() !== ''
  const { problem } = props
  const run = (work: () => Promise<string | null>) => {
    setSaving(true)
    setError(null)
    work().then(setError)
      .catch((reason: unknown) => setError(describeStartCorrectionError(reason)))
      .finally(() => setSaving(false))
  }
  const who = problem?.people === undefined ? null : problem.people.label ?? 'the first person'
  const recorded = problem === undefined ? '' : formatOperatorLocalTimestamp(problem.startTime).replace(/ GMT.*$/u, '')

  return (
    <>
      {problem?.state === 'restart' ? (
        <button
          className="sar-button my-2 w-full px-3 py-2 text-sm font-bold"
          data-testid="mission-start-correction-fetch"
          disabled={saving}
          onClick={() => run(async () => await fetchPositionsAfterCorrection(problem.missionId) ? null : TRACKING_RESTART_FAILED)}
          type="button"
        >
          {saving ? 'Fetching…' : 'Fetch missing positions'}
        </button>
      ) : problem !== undefined ? (
        <fieldset className="sar-readout my-2 space-y-2 p-3" data-testid="mission-start-correction" disabled={saving}>
          <legend className="text-sm font-bold">{who === null ? 'Correct the mission start time' : 'Correct when people were added'}</legend>
          <p className="text-sm">First check that this laptop&apos;s date and time are right. {who === null
            ? 'Then enter when the mission really started.'
            : `Then enter when ${who} was really added; the clock then said ${recorded}. Everyone else added on the wrong clock moves with it.`} If you are not sure, choose the earlier time.</p>
          <label className="block text-sm">{who === null ? 'Real start time' : `Real time ${who} was added`}
            <input className="sar-input block w-full" data-testid="mission-start-correction-time" onChange={(event) => { setStartTime(event.target.value); setError(null) }} step={1} type="datetime-local" value={startTime} />
          </label>
          <label className="block text-sm">Your name
            <input className="sar-input block w-full" data-testid="mission-start-correction-name" onChange={(event) => setName(event.target.value)} value={name} />
          </label>
          <button
            className="sar-button w-full px-3 py-2 text-sm font-bold"
            data-testid="mission-start-correction-save"
            disabled={!canSave}
            onClick={() => run(() => correctMissionStart({ startTime: new Date(startMs).toISOString(), correctedBy: name.trim() }))}
            type="button"
          >
            {saving ? 'Correcting…' : who === null ? 'Correct start time' : 'Correct time'}
          </button>
          {error?.startsWith(EARLIER_TIMES_QUESTION) === true ? (
            <button
              className="sar-button w-full px-3 py-2 text-sm font-bold"
              data-testid="mission-start-correction-earlier"
              disabled={!canSave}
              onClick={() => run(() => correctMissionStart({
                startTime: new Date(startMs).toISOString(), correctedBy: name.trim(), earlierTimesWrong: true }))}
              type="button"
            >
              Move earlier times too
            </button>
          ) : null}
          {problem.state === 'passed' ? <>
            <p className="text-sm">If the recorded time, {recorded}, was right and the clock was only wrong for a while afterwards, enter your name and confirm it instead.</p>
            <button
              className="sar-button w-full px-3 py-2 text-sm font-bold"
              data-testid="mission-start-correction-confirm"
              disabled={saving || name.trim() === ''}
              onClick={() => run(() => correctMissionStart({ startTime: problem.startTime, correctedBy: name.trim() }))}
              type="button"
            >
              The recorded time was right
            </button>
          </> : null}
        </fieldset>
      ) : null}
      {/* A message must not outlive the problem it was about. */}
      {error === null || problem === undefined ? null : <p className="sar-inline-alert p-2 text-sm" role="alert">{error}</p>}
    </>
  )
}
