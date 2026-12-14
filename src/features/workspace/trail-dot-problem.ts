import { useExactBreadcrumbDotStore } from '../tracking/exact-breadcrumb-dot-store'
import { useTrackingStyleStore } from '../tracking/tracking-style-store'

const LOADING = {
  word: 'Loading dots',
  issue: 'Breadcrumb dots are loading. Trail lines are hidden.',
  advice: 'Wait for dots to load or choose Show solid line.',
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

export type TrailDotProblem = typeof LOADING

/** Keep the map notice, headline and advice in step for the active mission. */
export function useTrailDotProblem(missionId: string | null): TrailDotProblem | null {
  const dotsOnly = useTrackingStyleStore((state) => state.breadcrumbTrailMode === 'dots')
  return useExactBreadcrumbDotStore(({ state, historyPending }) => {
    if (!dotsOnly || state.status === 'inactive' || state.missionId !== missionId) return null
    if (state.status === 'unavailable') return FAILED
    if (state.status === 'loading') return LOADING
    return historyPending ? DRAWING : null
  })
}
