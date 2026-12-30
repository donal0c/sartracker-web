import { useParticipantStore } from '../participants/participant-store'
import { getAppRuntimeController } from '../runtime/app-runtime-controller'
import { formatOperatorLocalTimestamp } from '../tracking/operator-time'
import { useMissionStore } from './mission-store'

export const TRACKING_RESTART_FAILED =
  'The start time was corrected and saved, but tracking did not restart. Open Tracking and press Reconnect, or restart SAR Tracker, to fetch the missing positions.'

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
  try {
    const participants = useParticipantStore.getState().controller
    const runtime = getAppRuntimeController()
    if (participants === null || runtime === null) return TRACKING_RESTART_FAILED
    await participants.refreshMission(mission.id)
    await runtime.reloadSettings({ forceConnect: true })
    return null
  } catch (error) {
    console.error('Tracking did not restart after the mission start correction.', error)
    return TRACKING_RESTART_FAILED
  }
}

/** Turns a refused correction into words and local times a volunteer can act on. */
export function describeStartCorrectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.trim() === '') return 'The start time was not changed. Try again.'
  return message
    .replace(/^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/u, '')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, (time) => formatOperatorLocalTimestamp(time).replace(/ GMT.*$/u, ''))
}
