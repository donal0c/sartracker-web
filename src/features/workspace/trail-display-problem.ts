import { useMissionStore } from '../mission/mission-store'
import { useSuspectFixes } from '../tracking/suspect-fixes'
import { useTrailBoundaryStatus } from '../map/use-trail-snapshot'
import { useTrackingStore } from '../tracking/tracking-store'
import { useExactBreadcrumbDotStore } from '../tracking/exact-breadcrumb-dot-store'
import { useTrackingStyleStore } from '../tracking/tracking-style-store'

const LOADING = {
  word: 'Loading dots',
  issue: 'Breadcrumb dots are loading. Trail lines are hidden.',
  advice: 'Wait for dots to load or choose Show solid line.',
}
const SUSPECT = {
  word: 'Trail gap at 0,0 report',
  issue: 'Tracking history includes a rejected 0,0 report. The route across that gap is unknown.',
  advice: 'Check the last good fix time and contact the team. Do not count the gap as searched.',
}
const DRAWING = {
  ...LOADING,
  issue: 'Breadcrumb dots are incomplete while earlier fixes are being drawn.',
}
const FAILED = {
  word: 'Dots unavailable',
  issue: 'Breadcrumb dots are unavailable. Trail lines are hidden.',
  advice: 'Choose Retry dots or Show solid line.',
}

export type TrailDisplayProblem = typeof LOADING

const LINES_LOADING = {
  word: 'Loading trails',
  issue: 'Live trail lines are hidden while outing and participant records load.',
  advice: 'Wait for the mission records to load before following live trails.',
}
const LINES_FAILED = {
  word: 'Live trails unavailable',
  issue: 'Live trail lines are hidden because outing or participant records could not be checked.',
  advice: 'Use recorded dots to check individual fixes. Do not assume the path between them.',
}

/** Keep the map notice, headline and advice in step for the active mission. */
export function useTrailDisplayProblem(missionId: string | null): TrailDisplayProblem | null {
  const dotsOnly = useTrackingStyleStore((state) => state.breadcrumbTrailMode === 'dots')
  const boundaries = useTrailBoundaryStatus(missionId)
  const saved = useMissionStore(state => state.currentMission?.suspect_fixes)
  const live = useSuspectFixes(missionId)
  const warning = saved?.length || live?.length ? SUSPECT : null
  const hasFixes = useTrackingStore(state => state.snapshot.breadcrumbs.length > 0)
  const dotProblem = useExactBreadcrumbDotStore(({ state, historyPending }) => {
    if (!dotsOnly || state.status === 'inactive' || state.missionId !== missionId) return null
    if (state.status === 'unavailable') return FAILED
    if (state.status === 'loading') return LOADING
    return historyPending ? DRAWING : null
  })
  if (dotsOnly || !missionId || !hasFixes) return dotProblem ?? warning
  if (boundaries === 'failed') return LINES_FAILED
  return boundaries === 'loading' ? LINES_LOADING : warning
}
