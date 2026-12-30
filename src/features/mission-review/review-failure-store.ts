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

type ReviewFailureStoreState = {
  readonly failures: readonly ReviewFailure[]
  /** Adds a failure, or updates it in place when the same entry fails again. */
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
    failures: state.failures.some((entry) => entry.key === failure.key)
      ? state.failures.map((entry) => entry.key === failure.key ? failure : entry)
      : [...state.failures, failure],
  })),
  clearFailure: (key) => set((state) => ({
    failures: state.failures.filter((failure) => failure.key !== key),
  })),
}))
