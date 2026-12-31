// Why a participant-history download is still being retried, in plain words.
// The runtime publishes these on a failed try and drops them once that history
// moves again. They are kept in memory only: a restart tries again anyway.

import { classifyTrackingFailure } from '../diagnostics/tracking-poll-ledger'
import { classifyHistoryWindowFailure } from '../tracking/breadcrumb-history-reconciler'

/** Why each device's last history try failed, for one mission. */
export type ParticipantHistoryFailures = {
  readonly missionId: string
  readonly byDeviceId: Readonly<Record<string, string>>
}

/**
 * Puts one failed history try in words a volunteer can act on.
 *
 * @param error what the failed try threw
 * @returns the words that follow "Last try failed:", with no full stop
 */
export function describeParticipantHistoryFailure(error: unknown): string {
  if (error instanceof Error && error.name === 'ParticipantHistoryWrongDeviceError') {
    return 'the tracking server answered with another device\'s positions'
  }
  if (classifyHistoryWindowFailure(error) === 'oversized') return 'the tracking server\'s answer was too large, so less is asked for next time'
  switch (classifyTrackingFailure(error)) {
    case 'authentication': return 'the tracking server refused the login'
    case 'timeout': return 'the tracking server took too long to answer'
    case 'http_5xx': return 'the tracking server reported a fault'
    case 'http_4xx': return 'the tracking server refused the request'
    case 'invalid_response': return 'the tracking server\'s answer could not be read'
    case 'network': return 'the tracking server could not be reached'
    default: {
      const message = (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/u, '')
      return message === '' ? 'the reason is not known' : message
    }
  }
}
