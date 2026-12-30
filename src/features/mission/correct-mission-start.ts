import { useParticipantStore } from '../participants/participant-store'
import { getAppRuntimeController } from '../runtime/app-runtime-controller'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'
import { useMissionClockStore } from './mission-clock-store'
import { useMissionStore } from './mission-store'

export const TRACKING_RESTART_FAILED =
  'The correction was saved, but the missing positions are not being fetched yet. Check that tracking is connected, then press Fetch missing positions, or restart SAR Tracker.'

/** People are saved by the first poll after reconnecting, and only then can their history be asked for. */
const FETCH_START_ATTEMPTS = 20
const FETCH_START_WAIT_MS = 500

/**
 * Saves the corrected start, then reloads who is taking part and restarts
 * tracking so every position since the corrected start is fetched from Traccar.
 *
 * @returns a message when the correction was saved but tracking still needs attention
 */
export async function correctMissionStart(input: {
  readonly startTime: string
  readonly correctedBy: string
  /** Set only after the coordinator was told that earlier times would move too. */
  readonly earlierTimesWrong?: boolean
}): Promise<string | null> {
  const controller = useMissionStore.getState().controller
  if (controller === null) throw new Error('The mission is not ready yet. Try again in a moment.')
  const mission = await controller.correctMissionStart(input)
  // Set first and cleared only when a history request is really sent, so no failure can go quiet.
  useMissionClockStore.getState().requireRestart(mission)
  return await fetchPositionsAfterCorrection(mission.id) ? null : TRACKING_RESTART_FAILED
}

/**
 * Reloads who is taking part and restarts tracking after a saved correction.
 * The Tracking alarm stays until a history request is really sent, and offers
 * this again: settings also reload without a connection to fetch over.
 *
 * @returns whether the missing positions are now being fetched
 */
export async function fetchPositionsAfterCorrection(missionId: string): Promise<boolean> {
  const { problem: alarm } = useMissionClockStore.getState()
  let peopleReloaded = false
  try {
    const participants = useParticipantStore.getState().controller
    const runtime = getAppRuntimeController()
    if (participants === null || runtime === null) throw new Error('Tracking is not ready.')
    await participants.refreshMission(missionId)
    // A failed or skipped reload does not reject; tracking would then keep the old times.
    const people = useParticipantStore.getState()
    if (people.activeMissionId !== missionId || !people.boundariesLoaded || people.saving) {
      throw new Error(people.error ?? 'The people taking part could not be reloaded.')
    }
    peopleReloaded = true
    useMissionClockStore.getState().allowRestart(missionId)
    await runtime.reloadSettings({ forceConnect: true })
    if (!runtime.isTrackingConnected()) throw new Error('Tracking is not connected.')
    const waiting = () => {
      const { problem } = useMissionClockStore.getState()
      return problem?.missionId === missionId && problem.state === 'restart'
    }
    let reason = 'Tracking did not ask for the missing positions.'
    for (let attempt = 0; attempt < FETCH_START_ATTEMPTS && waiting(); attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => { setTimeout(resolve, FETCH_START_WAIT_MS) })
      // A request already in flight answers only when it ends, and clears the alarm by itself, so never wait on it for long.
      const outcome = await Promise.race([
        runtime.retryParticipantHistory(),
        new Promise<null>((resolve) => { setTimeout(() => resolve(null), FETCH_START_WAIT_MS) }),
      ])
      if (outcome?.kind === 'unavailable') reason = outcome.reason
      else if (outcome !== null) useMissionClockStore.getState().confirmRestart(missionId)
    }
    if (waiting()) throw new Error(reason)
    return true
  } catch (error) {
    // The poller being replaced can still have sent a request, so the alarm is raised again, not just kept.
    if (alarm?.missionId === missionId && alarm.state === 'restart') {
      useMissionClockStore.getState().requireRestart({ id: missionId, start_time: alarm.startTime })
      // The next request then asks with the corrected people, whoever starts it, and clears the alarm.
      if (peopleReloaded) useMissionClockStore.getState().allowRestart(missionId)
    }
    console.error('Tracking did not restart after the mission start correction.', error)
    return false
  }
}

/** Turns a refused correction into words and local times a volunteer can act on. */
export function describeStartCorrectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.trim() === '') return 'The time was not changed. Try again.'
  return message
    .replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, (time) => formatOperatorLocalTimestamp(time).replace(/ GMT.*$/u, ''))
}
