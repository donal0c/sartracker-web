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
  it('says nothing when every device group is listed and no group row was lost', () => {
    expect(describeGroupListGap({
      groups: [HILL, VALLEY],
      devices: [device('1', '7'), device('2', '9'), device('3', null)],
      rejectedGroupCount: 0,
    })).toBeNull()
  })

  it('names the groups devices belong to that the tracking account cannot list', () => {
    const gap = describeGroupListGap({
      groups: [HILL],
      devices: [device('1', '7'), device('2', '9'), device('3', '9'), device('4', '12')],
      rejectedGroupCount: 0,
    })
    expect(gap).toContain('3 devices belong to 2 Traccar groups this tracking account cannot list (group IDs 9, 12)')
    expect(gap).toContain('Ask your Traccar administrator')
    expect(gap).toContain('one by one')
  })

  it('says the list may be missing groups when group rows could not be read', () => {
    const gap = describeGroupListGap({ groups: [HILL], devices: [], rejectedGroupCount: 1 })
    expect(gap).toContain('1 group from the tracking server could not be read')
    expect(gap).toContain('may be missing groups')
  })
})
