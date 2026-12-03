// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { compareMapToolsPlace } from '../../scripts/team-smoke/lib/map-tools-place.mjs'

const baseline = { dx: 216, dy: 0, mapWidth: 1440, meetsWarnings: false, warnings: [] }
const readable = [{ text: '⚠ Bravo Hill Party Offline', readable: true }]

describe('team-smoke Map Tools place (DON-381)', () => {
  it('passes when Map Tools is where it was and every warning is readable', () => {
    expect(compareMapToolsPlace(baseline, { ...baseline, warnings: readable }, 'closed')).toEqual({ findings: [], notTested: null })
  })

  it('fails when Map Tools moved with the warnings showing, as in the 13.8 report', () => {
    const result = compareMapToolsPlace(baseline, { ...baseline, dy: 204, warnings: readable }, 'closed')
    expect(result.notTested).toBeNull()
    expect(result.findings).toEqual(['closed: Map Tools moved from (216, 0) to (216, 204) px from Maps with the warnings showing (DON-381)'])
  })

  it('fails when Map Tools meets the warnings or a warning is covered', () => {
    const result = compareMapToolsPlace(baseline, { ...baseline, meetsWarnings: true, warnings: [{ text: '⚠ Delta Party', readable: false }] }, 'open')
    expect(result.findings).toEqual([
      'open: Map Tools meets the warnings named on the map (DON-381)',
      'open: the warning "⚠ Delta Party" is covered or off the map (DON-381)',
    ])
  })

  it('is not tested, never a pass, without warnings, with warnings at the baseline, or on a different map width', () => {
    expect(compareMapToolsPlace(baseline, baseline, 'closed')).toEqual({ findings: [], notTested: 'closed: no warnings were named on the map' })
    expect(compareMapToolsPlace({ ...baseline, warnings: readable }, { ...baseline, warnings: readable }, 'closed').notTested)
      .toBe('closed: warnings already showed when the baseline was read')
    expect(compareMapToolsPlace(baseline, { ...baseline, mapWidth: 810, dy: 68, warnings: readable }, 'closed').notTested)
      .toBe('closed: the map was 810 px wide, not 1440 px as at the baseline')
  })
})
