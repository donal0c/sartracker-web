import { useLayoutEffect, useRef } from 'react'

import { describeReviewFailure, reviewFailureAdvice, useReviewFailureStore } from '../features/mission-review/review-failure-store'

/**
 * Lists, inside Review and above its tabs, each search assignment or pass that
 * could not be recorded and each file that could not be opened. Each stays until
 * dismissed or until that same entry succeeds. An out-of-date Mission panel stays
 * until it is re-read, because dismissing would hide a panel that is still
 * wrong. The newest is first and scrolled into view, under a count that never
 * scrolls away. While any is outstanding, the strip under the top bar says so
 * whether or not Review is open.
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
    <div className="sar-inline-critical sar-review-failures flex max-h-[40vh] shrink-0 flex-col px-6 py-3 text-sm" data-testid="review-failures">
      {failures.length > 1 ? (
        <p className="mb-3 shrink-0 font-bold" data-testid="review-failures-count">
          {failures.length} failures need attention, newest first. Scroll to see them all.
        </p>
      ) : null}
      <div className="min-h-0 space-y-3 overflow-y-auto" data-testid="review-failures-list" ref={listRef}>
        {failures.map((failure) => (
          <section data-testid="review-failure" key={failure.key} role="alert">
            {/* Dismiss and the advice come before the long details, so a short screen shows both unscrolled [DON-529]. */}
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 break-words font-semibold">{describeReviewFailure(failure)}</p>
              {failure.kind === 'mission-panel' ? null : <button
                className="sar-button shrink-0 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider"
                data-testid="review-failure-dismiss"
                onClick={(event) => {
                  // The next notice moves under the pointer, so a double-click must not dismiss it unread.
                  if (event.detail <= 1) clearFailure(failure.key)
                }}
                type="button"
              >
                Dismiss
              </button>}
            </div>
            <p className="mt-1 break-words leading-relaxed">{failure.reason}</p>
            <p className="mt-2 text-xs leading-relaxed" data-testid="review-failure-advice">
              {reviewFailureAdvice(failure)}
            </p>
            <ul className="mt-2 text-xs leading-relaxed">
              {failure.details.map((detail) => <li className="break-words" key={detail}>{detail}</li>)}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}
