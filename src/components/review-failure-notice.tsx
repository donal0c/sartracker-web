import { useLayoutEffect, useRef } from 'react'

import { useReviewFailureStore, type ReviewFailure } from '../features/mission-review/review-failure-store'

const TITLES: Readonly<Record<ReviewFailure['kind'], string>> = {
  assignment: 'Search assignment not recorded',
  pass: 'Search pass not recorded',
  file: 'File not opened',
}

/**
 * Shows, outside Review, each search assignment or pass that could not be
 * recorded and each file that could not be opened. Each stays until dismissed
 * or until that same entry succeeds. The newest is first and scrolled into view,
 * under a count that never scrolls away. The notice sits beside a docked panel and
 * above the coordinate bar, and clicks on it never reach the live map.
 */
export function ReviewFailureNotice() {
  const failures = useReviewFailureStore((state) => state.failures)
  const clearFailure = useReviewFailureStore((state) => state.clearFailure)
  const listRef = useRef<HTMLDivElement>(null)
  const newest = failures[0] ?? null
  useLayoutEffect(() => {
    if (listRef.current !== null) listRef.current.scrollTop = 0
  }, [newest])
  if (failures.length === 0) {
    return null
  }

  return (
    <div className="review-failure-notice pointer-events-none fixed inset-x-0 z-[60] flex justify-center px-4">
      <div
        className="pointer-events-auto flex max-h-[50vh] w-full max-w-[36rem] flex-col border border-rose-400/60 bg-rose-950/95 p-4 text-sm text-rose-50 shadow-2xl"
        data-map-interaction-boundary="true"
        data-testid="review-failures"
      >
        {failures.length > 1 ? (
          <p className="mb-3 shrink-0 border-b border-rose-400/60 pb-2 font-bold" data-testid="review-failures-count">
            {failures.length} failures need attention, newest first. Scroll to see them all.
          </p>
        ) : null}
        <div className="min-h-0 space-y-3 overflow-y-auto" data-testid="review-failures-list" ref={listRef}>
          {failures.map((failure) => (
            <section data-testid="review-failure" key={failure.key} role="alert">
              <p className="font-semibold">{TITLES[failure.kind]} for {failure.missionName}</p>
              <p className="mt-1 break-words leading-relaxed">{failure.reason}</p>
              <ul className="mt-2 text-xs leading-relaxed">
                {failure.details.map((detail) => <li className="break-words" key={detail}>{detail}</li>)}
              </ul>
              <p className="mt-2 text-xs leading-relaxed">
                {failure.kind === 'file'
                  ? 'Check that the file is still there, then open it again from that mission in Review.'
                  : 'Keep a note of these details. Check Search Passes for that mission before entering them again.'}
              </p>
              <button
                className="sar-button mt-3 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider"
                data-testid="review-failure-dismiss"
                onClick={(event) => {
                  // The next notice moves under the pointer, so a double-click must not dismiss it unread.
                  if (event.detail <= 1) clearFailure(failure.key)
                }}
                type="button"
              >
                Dismiss
              </button>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
