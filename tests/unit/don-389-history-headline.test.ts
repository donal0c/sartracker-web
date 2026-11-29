import { describe, expect, it } from 'vitest'

import type { CoverageState } from '../../src/features/tracking/coverage-controller'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'

const online: TrackingConnectionStatus = { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null }

/** Coverage state as the controller publishes it between a poll and the redraw it triggers. */
function coverage(overrides: Partial<Extract<CoverageState, { missionId: string }>>): CoverageState {
  return {
    status: 'partial', missionId: 'mission-1', rendererGeneration: 'r1', changeSeq: 4, latestObservedChangeSeq: 5,
    manifest: null, tileCatalog: null, delivered: {}, deliveredFixCount: 900, totalFixCount: 903, drawnFixCount: 900,
    blockers: [], updating: true, stalled: false, ...overrides,
  }
}

function headlineFor(state: CoverageState) {
  return describeTrackingHeadline({
    status: online, phase: 'active', positions: [], ingestRejected: 0, evidenceState: 'healthy',
    evidenceLossAcknowledged: false, conflictCount: 0, stationaryCount: 0, notedCount: 0,
    coverage: state, hiddenLocationCount: 0, allLocationsHidden: false, mapUpdateFailed: false,
  })
}

describe('the top bar does not cry "History incomplete" while the history line catches up after a poll [DON-389]', () => {
  it('stays quiet while the newest poll is being added to the line', () => {
    const headline = headlineFor(coverage({}))
    expect(headline.problems).not.toContain('History incomplete')
    expect(headline.issues).not.toContain('Mission history not complete yet')
    expect(headline.condition).toBe('ok')
  })

  it('stays quiet while the line is first loading and work is under way', () => {
    const headline = headlineFor(coverage({ status: 'loading', drawnFixCount: 0, deliveredFixCount: 0 }))
    expect(headline.problems).not.toContain('History incomplete')
    expect(headline.condition).toBe('ok')
  })

  it('warns when the line has stopped redrawing', () => {
    const headline = headlineFor(coverage({ stalled: true }))
    expect(headline.problems).toContain('History incomplete')
    expect(headline.issues).toContain('Mission history not complete yet')
    expect(headline.condition).toBe('attention')
  })

  it('warns when the line is behind and nothing is working on it', () => {
    const headline = headlineFor(coverage({ updating: false }))
    expect(headline.problems).toContain('History incomplete')
  })

  it('warns when history cannot be trusted until storage recovers', () => {
    const headline = headlineFor(coverage({ blockers: ['ingest_health_degraded'] }))
    expect(headline.problems).toContain('History incomplete')
  })

  it('still names a failed load', () => {
    const headline = headlineFor(coverage({ status: 'error' }))
    expect(headline.problems).toContain('History not loaded')
    expect(headline.issues).toContain('Mission history could not be fully loaded')
  })
})
