import { useGpxStore, type GpxActionResult } from '../features/gpx/gpx-store'

/**
 * Compact warning in the awareness strip that a GPX action ended with a problem
 * nobody has seen yet, shown whenever the GPX panel is closed [DON-528]. It
 * stays until the problem is seen in its own mission or dismissed in the panel.
 */
export function GpxProblemIndicator(props: { readonly onOpenGpx: () => void }) {
  const actionResults = useGpxStore((state) => state.actionResults)
  const activeMissionId = useGpxStore((state) => state.activeMissionId)
  const problems = actionResults.filter((entry) => entry.unseen)
  const [first] = problems
  if (first === undefined) return null

  return (
    <button
      aria-live="polite"
      className="sar-status-chip-warning max-w-[32rem] border-l-4 px-3 py-2 text-left text-xs font-bold leading-snug"
      data-testid="gpx-problem-indicator"
      onClick={props.onOpenGpx}
      type="button"
    >
      {problems.length === 1
        ? `GPX PROBLEM in ${describeMission(first, activeMissionId)}.`
        : `GPX PROBLEMS in ${problems.length} missions.`}
      {' '}Open the GPX panel for details.
    </button>
  )
}

/** Says which mission a problem belongs to, as seen from the open one. */
function describeMission(problem: GpxActionResult, activeMissionId: string | null): string {
  if (problem.missionId === activeMissionId) return 'this mission'
  return problem.missionName === null ? 'another mission' : `mission “${problem.missionName}”`
}
