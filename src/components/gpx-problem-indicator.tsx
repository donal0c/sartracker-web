import { useGpxStore, type GpxActionResult } from '../features/gpx/gpx-store'
import { FIRST_SCAN } from '../features/gpx/start-gpx-runtime'

/**
 * One-line warning at the top of the map that a GPX action ended with a problem
 * nobody has seen yet, shown whenever the GPX panel is closed [DON-528]. It
 * stays until the problem is seen in its own mission or dismissed in the panel.
 * A long mission name is cut short, never the rest; the panel has the full text.
 */
export function GpxProblemIndicator(props: { readonly onOpenGpx: () => void }) {
  const actionResults = useGpxStore((state) => state.actionResults)
  const activeMissionId = useGpxStore((state) => state.activeMissionId)
  const areaWarning = useGpxStore(state => state.areaScanWarning)
  const sourceWarning = useGpxStore(state => state.gpxSourceWarning)
  const problems = actionResults.filter((entry) => entry.unseen)
  const [first] = problems
  if (first === undefined && !areaWarning && !sourceWarning) return null

  const where = areaWarning === FIRST_SCAN && !first && !sourceWarning ? 'Checking GPX subfolders. Tracks may be missing.'
    : areaWarning || sourceWarning ? (sourceWarning ? areaWarning ? 'GPX files and area scan need attention.' : 'GPX files need attention.'
      : 'GPX area scan needs attention.') + (first ? ' Other GPX problems.' : '') : first && problems.length === 1
    ? `GPX PROBLEM in ${describeMission(first, activeMissionId)}.`
    : `GPX PROBLEMS in ${problems.length} missions.`
  return (
    <button
      aria-live="polite"
      className="ws-gpx-problem"
      data-map-interaction-boundary="true"
      data-testid="gpx-problem-indicator"
      onClick={props.onOpenGpx}
      title={where}
      type="button"
    >
      <span className="min-w-0 truncate">{where}</span>
      <span className="shrink-0">{' '}Open the GPX panel for details.</span>
    </button>
  )
}

/** Says which mission a problem belongs to, as seen from the open one. */
function describeMission(problem: GpxActionResult, activeMissionId: string | null): string {
  if (problem.missionId === activeMissionId) return 'this mission'
  return problem.missionName === null ? 'another mission' : `mission “${problem.missionName}”`
}
