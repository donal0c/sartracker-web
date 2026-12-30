import { useParticipantStore } from '../participants/participant-store'
import { getAppRuntimeController } from '../runtime/app-runtime-controller'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'
import { useMissionClockStore } from './mission-clock-store'
import { useMissionStore } from './mission-store'

export const TRACKING_RESTART_FAILED =
  'The correction was saved, but the missing positions are not being fetched yet. Press Fetch missing positions, or restart SAR Tracker.'

/**
 * Saves the corrected start, then reloads who is taking part and restarts
 * tracking so every position since the corrected start is fetched from Traccar.
 *
 * @returns a message when the correction was saved but tracking still needs attention
 */
export async function correctMissionStart(input: {
  readonly startTime: string
  readonly correctedBy: string
}): Promise<string | null> {
  const controller = useMissionStore.getState().controller
  if (controller === null) throw new Error('The mission is not ready yet. Try again in a moment.')
  const mission = await controller.correctMissionStart(input)
  // Set first and cleared only by a proven restart, so no failure can go quiet.
  useMissionClockStore.getState().requireRestart(mission)
  return await fetchPositionsAfterCorrection(mission.id) ? null : TRACKING_RESTART_FAILED
}

/**
 * Reloads who is taking part and restarts tracking after a saved correction.
 * The Tracking alarm stays until this succeeds, and offers it again.
 *
 * @returns whether the missing positions are now being fetched
 */
export async function fetchPositionsAfterCorrection(missionId: string): Promise<boolean> {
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
    await runtime.reloadSettings({ forceConnect: true })
    useMissionClockStore.getState().confirmRestart(missionId)
    return true
  } catch (error) {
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
