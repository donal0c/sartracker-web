import type { SkippedStartGroup, StartEnrolmentGap } from '../../infrastructure/mission-store/tauri-mission-store'

export type { SkippedStartGroup, StartEnrolmentGap } from '../../infrastructure/mission-store/tauri-mission-store'

const HOW_TO_ADD = "To add its people, open Participants, choose Change who's taking part, add them one by one, and pick Mission start so their earlier positions are fetched."

/** Why each kind of skipped group was not added, as a clause after its name. */
const REASON_CLAUSE: Record<SkippedStartGroup['reason'], string> = {
  not_on_tracking_server: 'no longer on the tracking server',
  group_list_unavailable: 'not checked: the tracking server could not be reached',
  no_members_known: 'no radios in the device list SAR Tracker last read',
}

/**
 * The after-Start notice: who was not added, why, whether anyone was, and
 * how to add them with their earlier positions [DON-402].
 */
export function describeStartEnrolmentGap(gap: StartEnrolmentGap): string {
  const count = gap.skipped_groups.length
  const names = gap.skipped_groups.map((group) => `'${group.name}'`).join(', ')
  const was = count === 1 ? 'was' : 'were'
  const reasons = new Set(gap.skipped_groups.map((group) => group.reason))
  const only = reasons.size === 1 ? [...reasons][0] : null
  if (only === null) {
    const each = gap.skipped_groups.map((group) => `'${group.name}' (${REASON_CLAUSE[group.reason]})`).join(', ')
    return gap.enrolled_count === 0
      ? `The mission started with nobody added: ${each}. ${HOW_TO_ADD}`
      : `The mission started, but these groups were not added: ${each}. Everyone else ticked was added. ${HOW_TO_ADD}`
  }
  if (gap.enrolled_count === 0) {
    const why = only === 'not_on_tracking_server' ? `${was} no longer on the tracking server`
      : only === 'group_list_unavailable' ? 'could not be checked because the tracking server could not be reached'
        : `had no radios in the device list SAR Tracker last read`
    return `The mission started with nobody added: ${names} ${why}. ${HOW_TO_ADD}`
  }
  const why = only === 'not_on_tracking_server' ? `${count === 1 ? 'it was' : 'they were'} no longer on the tracking server`
    : only === 'group_list_unavailable' ? 'the tracking server could not be reached to check it'
      : `${count === 1 ? 'it' : 'they'} had no radios in the device list SAR Tracker last read`
  return `The mission started, but ${names} ${was} not added: ${why}. Everyone else ticked was added. ${HOW_TO_ADD}`
}
