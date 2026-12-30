import { create } from 'zustand'

/** One coordinator evidence entry that could not be recorded. */
export type EvidenceSaveFailure = {
  readonly id: string
  readonly kind: 'assignment' | 'pass'
  readonly missionId: string
  readonly missionName: string
  /** What the coordinator entered, one line each, because the form itself is gone. */
  readonly details: readonly string[]
  readonly reason: string
}

type EvidenceSaveFailureStoreState = {
  readonly failures: readonly EvidenceSaveFailure[]
  readonly reportFailure: (failure: EvidenceSaveFailure) => void
  readonly dismissFailure: (id: string) => void
}

/**
 * Holds failed search-assignment and search-pass saves whose form is no longer
 * on screen. A save can outlive its form when Review closes, the tab changes or
 * another mission starts, so each failure stays here until it is dismissed.
 */
export const useEvidenceSaveFailureStore = create<EvidenceSaveFailureStoreState>((set) => ({
  failures: [],
  reportFailure: (failure) => set((state) => ({ failures: [...state.failures, failure] })),
  dismissFailure: (id) => set((state) => ({
    failures: state.failures.filter((failure) => failure.id !== id),
  })),
}))
