import type { StartEnrolmentGap } from '../../infrastructure/mission-store/tauri-mission-store'

export type { SkippedStartGroup, StartEnrolmentGap } from '../../infrastructure/mission-store/tauri-mission-store'

const HOW_TO_ADD = "To add its people, open Participants, choose Change who's taking part, add them one by one, and pick Mission start so their earlier positions are fetched."

/**
 * The after-Start notice: who was not added, why, whether anyone was, and
 * how to add them with their earlier positions [DON-402].
 */
export function describeStartEnrolmentGap(gap: StartEnrolmentGap): string {
  const count = gap.skipped_groups.length
  const names = gap.skipped_groups.map((group) => `'${group.name}'`).join(', ')
  const was = count === 1 ? 'was' : 'were'
  const gone = gap.skipped_groups.every((group) => group.reason === 'not_on_tracking_server')
  if (gap.enrolled_count === 0) {
    return `The mission started with nobody added: ${names} ${gone ? `${was} no longer on the tracking server` : 'could not be checked because the tracking server could not be reached'}. ${HOW_TO_ADD}`
  }
  const why = gone
    ? `${count === 1 ? 'it was' : 'they were'} no longer on the tracking server`
    : 'the tracking server could not be reached to check it'
  return `The mission started, but ${names} ${was} not added: ${why}. Everyone else ticked was added. ${HOW_TO_ADD}`
}
