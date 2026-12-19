import { describe, expect, it } from 'vitest'

import { describeGroupListGap } from '../../src/features/participants/group-list-gap'
import type { NormalizedTrackingDevice } from '../../src/features/tracking/tracking-types'

const HILL = { group_id: '7', name: 'Hill Team', parent_group_id: null }
const VALLEY = { group_id: '9', name: 'Valley Team', parent_group_id: null }

/** An invented roster device in the given Traccar group. */
function device(deviceId: string, groupId: string | null): NormalizedTrackingDevice {
  return {
    device_id: deviceId, name: `Radio ${deviceId}`, status: 'online', last_seen: null,
    unique_id: `radio-${deviceId}`, category: null, group_id: groupId,
  }
}

describe('describeGroupListGap [DON-402]', () => {
  it('names an invisible parent even with no devices in that group [DON-412]', () => {
    expect(describeGroupListGap({
      groups: [{ ...HILL, parent_group_id: '23' }], devices: [],
      rejectedGroupCount: 0, groupsObserved: true, devicesCurrent: true,
    })).toMatch(/Hill Team.*parent.*23.*administrator/iu)
  })

  it('says nothing when every device group is listed and no group row was lost', () => {
    expect(describeGroupListGap({
      groups: [HILL, VALLEY],
      devices: [device('1', '7'), device('2', '9'), device('3', null)],
      rejectedGroupCount: 0,
      groupsObserved: true,
      devicesCurrent: true,
    })).toBeNull()
  })

  it('names the groups devices belong to that the tracking account cannot list', () => {
    const gap = describeGroupListGap({
      groups: [HILL],
      devices: [device('1', '7'), device('2', '9'), device('3', '9'), device('4', '12')],
      rejectedGroupCount: 0,
      groupsObserved: true,
      devicesCurrent: true,
    })
    expect(gap).toContain('3 devices belong to 2 Traccar groups this tracking account cannot list (group IDs 9, 12)')
    expect(gap).toContain('Ask your Traccar administrator')
    expect(gap).toContain('one by one')
  })

  it('says the list may be missing groups when group rows could not be read, without access advice [DON-402]', () => {
    const gap = describeGroupListGap({
      groups: [HILL], devices: [device('1', '9')], rejectedGroupCount: 1, groupsObserved: true, devicesCurrent: true,
    })
    expect(gap).toContain('1 group from the tracking server could not be read, so this list may be missing groups')
    expect(gap).toContain('1 device belongs to a group not listed (group ID 9)')
    expect(gap).toContain('one by one')
    expect(gap).not.toContain('administrator')
    expect(gap).toContain('diagnostics report')
  })

  it('says the device list is last-known when it is not a fresh complete roster [DON-402]', () => {
    const gap = describeGroupListGap({
      groups: [HILL], devices: [device('2', '9')], rejectedGroupCount: 0, groupsObserved: true, devicesCurrent: false,
    })
    expect(gap).toMatch(/^From the last known device list \(it may be out of date or incomplete\), 1 device belongs/u)
  })

  it('says nothing about device groups before any group list has been read [DON-402]', () => {
    expect(describeGroupListGap({
      groups: [], devices: [device('2', '9')], rejectedGroupCount: 0, groupsObserved: false, devicesCurrent: true,
    })).toBeNull()
  })
})
