import { create } from 'zustand'

/** One Review action that did not take effect. */
export type ReviewFailure = {
  /** Identifies the exact entry or file, so only that one can replace or clear it. */
  readonly key: string
  readonly kind: 'assignment' | 'pass' | 'file'
  readonly missionName: string
  /** What the coordinator entered or pressed, one line each. */
  readonly details: readonly string[]
  readonly reason: string
}

/** What did not happen, as the first words of every notice. */
const TITLES: Readonly<Record<ReviewFailure['kind'], string>> = {
  assignment: 'Search assignment not recorded',
  pass: 'Search pass not recorded',
  file: 'File not opened',
}

/** Names one failure and the mission it belongs to. */
export function describeReviewFailure(failure: ReviewFailure): string {
  return `${TITLES[failure.kind]} for ${failure.missionName}`
}

/** One line for the strip under the top bar, or null when nothing is outstanding. */
export function summarizeReviewFailures(failures: readonly ReviewFailure[]): string | null {
  const newest = failures[0]
  if (newest === undefined) return null
  const count = failures.length > 1 ? `${failures.length} Review failures need attention. Newest: ` : ''
  return `${count}${describeReviewFailure(newest)}. Open Review and replay for the details.`
}

type ReviewFailureStoreState = {
  /** Newest first, so the latest failure is the one in view. */
  readonly failures: readonly ReviewFailure[]
  /** Puts a failure first, replacing any earlier notice for the same entry. */
  readonly reportFailure: (failure: ReviewFailure) => void
  /** Removes one failure: the operator dismissed it, or that same entry has now succeeded. */
  readonly clearFailure: (key: string) => void
}

/**
 * Holds failed search-assignment and search-pass saves and refused file opens.
 * Each can finish after Review closes, the tab changes or another mission
 * starts, so it lives here rather than in the form or tab that began it.
 */
export const useReviewFailureStore = create<ReviewFailureStoreState>((set) => ({
  failures: [],
  reportFailure: (failure) => set((state) => ({
    failures: [failure, ...state.failures.filter((entry) => entry.key !== failure.key)],
  })),
  clearFailure: (key) => set((state) => ({
    failures: state.failures.filter((failure) => failure.key !== key),
  })),
}))
