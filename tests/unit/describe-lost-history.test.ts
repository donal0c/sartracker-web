import { describe, expect, it } from 'vitest'

import { describeLostHistoryGap, showLostHistoryTime } from '../../src/features/admin-sign-off/describe-lost-history'

describe('missing tracker periods in words [DON-220]', () => {
  it('spells the month, so 2 January is never read as 1 February', () => {
    const gap = { deviceId: '5', deviceName: 'Hill Team', savedPositions: 1,
      missingFrom: new Date(2027, 0, 2, 9, 5).toISOString(), missingTo: new Date(2027, 0, 2, 15, 0).toISOString() }
    expect(describeLostHistoryGap(gap)).toBe('Hill Team (5): 2 Jan 2027, 09:05 to 2 Jan 2027, 15:00 (1 position saved in this time)')
    expect(showLostHistoryTime('not a date')).toBe('an unreadable time')
  })
})
