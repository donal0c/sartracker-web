import type {
  NormalizedTrackingDevice,
  NormalizedTraccarGroup,
} from '../tracking/tracking-types'

type GroupListGapInput = {
  /** Groups the tracking account listed from `/api/groups`. */
  readonly groups: readonly NormalizedTraccarGroup[]
  /** Devices the tracking account listed, with the group each one is in. */
  readonly devices: readonly NormalizedTrackingDevice[]
  /** Group rows the server sent that could not be read. */
  readonly rejectedGroupCount: number
}

/**
 * Says, in words a coordinator can act on, why the Traccar group list may be
 * incomplete, or returns null when nothing suggests a gap [DON-402].
 *
 * Traccar lists only the groups linked to the signed-in account. A device the
 * account can see whose group is not listed proves the list is short, so
 * people in that group could be left out of a mission by a group pick.
 */
export function describeGroupListGap(input: GroupListGapInput): string | null {
  const listed = new Set(input.groups.map((group) => group.group_id))
  const unlistedGroupIds: string[] = []
  let unlistedDeviceCount = 0
  for (const device of input.devices) {
    const groupId = device.group_id ?? null
    if (groupId === null || listed.has(groupId)) continue
    unlistedDeviceCount += 1
    if (!unlistedGroupIds.includes(groupId)) unlistedGroupIds.push(groupId)
  }

  const sentences: string[] = []
  if (input.rejectedGroupCount > 0) {
    sentences.push(
      `${plural(input.rejectedGroupCount, 'group')} from the tracking server could not be read, so this list may be missing groups.`,
    )
  }
  if (unlistedGroupIds.length > 0) {
    const ids = unlistedGroupIds.join(', ')
    sentences.push(
      `${plural(unlistedDeviceCount, 'device')} ${unlistedDeviceCount === 1 ? 'belongs' : 'belong'} to ${plural(unlistedGroupIds.length, 'Traccar group')} this tracking account cannot list (group ${unlistedGroupIds.length === 1 ? 'ID' : 'IDs'} ${ids}).`,
      'Those people can still be added one by one as devices.',
    )
  }
  if (sentences.length === 0) return null
  sentences.push('Ask your Traccar administrator to give this tracking account access to every team group.')
  return sentences.join(' ')
}

/** "1 group", "2 groups". */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}
