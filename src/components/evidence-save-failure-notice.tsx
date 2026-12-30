import { useEvidenceSaveFailureStore } from '../features/mission-review/evidence-save-failure-store'

/**
 * Shows, outside Review, each search assignment or pass that could not be
 * recorded after its form left the screen. Each stays until dismissed.
 */
export function EvidenceSaveFailureNotice() {
  const failures = useEvidenceSaveFailureStore((state) => state.failures)
  const dismissFailure = useEvidenceSaveFailureStore((state) => state.dismissFailure)
  if (failures.length === 0) {
    return null
  }

  return (
    <div
      className="fixed bottom-6 left-1/2 z-[60] max-h-[50vh] w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 space-y-3 overflow-y-auto border border-rose-400/60 bg-rose-950/95 p-4 text-sm text-rose-50 shadow-2xl"
      data-testid="evidence-save-failures"
    >
      {failures.map((failure) => (
        <section data-testid="evidence-save-failure" key={failure.id} role="alert">
          <p className="font-semibold">
            {failure.kind === 'pass' ? 'Search pass' : 'Search assignment'} not recorded for {failure.missionName}
          </p>
          <p className="mt-1 leading-relaxed">{failure.reason}</p>
          <ul className="mt-2 text-xs leading-relaxed">
            {failure.details.map((detail) => <li className="break-words" key={detail}>{detail}</li>)}
          </ul>
          <p className="mt-2 text-xs leading-relaxed">
            Keep a note of these details. Check Search Passes for that mission before entering them again.
          </p>
          <button
            className="sar-button mt-3 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider"
            data-testid="evidence-save-failure-dismiss"
            onClick={() => dismissFailure(failure.id)}
            type="button"
          >
            Dismiss
          </button>
        </section>
      ))}
    </div>
  )
}
