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
  /** False before any group list was read (or after a disconnect). */
  readonly groupsObserved: boolean
  /** False when the device list is last-known or partial, not a fresh complete roster. */
  readonly devicesCurrent: boolean
}

/**
 * Says, in words a coordinator can act on, why the Traccar group list may be
 * incomplete, or returns null when nothing suggests a gap [DON-402].
 *
 * Traccar lists only the groups linked to the signed-in account. A device the
 * account can see whose group is not listed proves the list is short, so
 * people in that group could be left out of a mission by a group pick. When
 * group rows could not be read, that, not account access, is the likely
 * cause, so no access advice is given.
 */
export function describeGroupListGap(input: GroupListGapInput): string | null {
  if (!input.groupsObserved) return null
  const listed = new Set(input.groups.map((group) => group.group_id))
  const unlistedGroupIds: string[] = []
  let unlistedDeviceCount = 0
  for (const device of input.devices) {
    const groupId = device.group_id ?? null
    if (groupId === null || listed.has(groupId)) continue
    unlistedDeviceCount += 1
    if (!unlistedGroupIds.includes(groupId)) unlistedGroupIds.push(groupId)
  }
  const unreadable = input.rejectedGroupCount > 0
  const orphaned = input.groups.filter((group) =>
    group.parent_group_id != null && group.parent_group_id !== '' && !listed.has(group.parent_group_id))
  if (!unreadable && unlistedGroupIds.length === 0 && orphaned.length === 0) return null

  const sentences: string[] = []
  for (const group of orphaned) {
    sentences.push(`The parent group of '${group.name}' is missing (parent group ID ${group.parent_group_id}).`)
  }
  if (unreadable) {
    sentences.push(
      `${plural(input.rejectedGroupCount, 'group')} from the tracking server could not be read, so this list may be missing groups.`,
    )
  }
  if (unlistedGroupIds.length > 0) {
    const source = input.devicesCurrent
      ? ''
      : 'From the last known device list (it may be out of date or incomplete), '
    const verb = unlistedDeviceCount === 1 ? 'belongs' : 'belong'
    const ids = `(group ${unlistedGroupIds.length === 1 ? 'ID' : 'IDs'} ${unlistedGroupIds.join(', ')})`
    const where = unreadable
      ? `to ${unlistedGroupIds.length === 1 ? 'a group' : 'groups'} not listed ${ids}.`
      : `to ${plural(unlistedGroupIds.length, 'Traccar group')} this tracking account cannot list ${ids}.`
    sentences.push(
      capitalise(`${source}${plural(unlistedDeviceCount, 'device')} ${verb} ${where}`),
      'Those people can still be added one by one as devices.',
    )
  }
  sentences.push(unreadable
    ? 'If this keeps happening, export a diagnostics report and send it to whoever supports SAR Tracker for your team.'
    : 'Ask your Traccar administrator to give this tracking account access to every team group.')
  return sentences.join(' ')
}

/** "1 group", "2 groups". */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** Upper-cases the first letter of a sentence. */
function capitalise(sentence: string): string {
  return sentence.charAt(0).toUpperCase() + sentence.slice(1)
}
