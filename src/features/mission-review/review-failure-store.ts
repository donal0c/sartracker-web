import { create } from 'zustand'

/** One Review action that did not take effect. */
export type ReviewFailure = {
  /** Identifies the exact entry or file, so only that one can replace or clear it. */
  readonly key: string
  readonly kind: 'assignment' | 'pass' | 'file' | 'mission-panel' | 'breadcrumbs'
  readonly missionName: string
  /** What the coordinator entered or pressed, one line each. */
  readonly details: readonly string[]
  readonly reason: string
  /**
   * The id a search record was sent under. The save may have reached the database, so an
   * identical retry reuses it while this notice stands; once the notice goes, so does the id.
   */
  readonly recordId?: string | undefined
}

/** What did not happen, as the first words of every notice. */
const TITLES: Readonly<Record<ReviewFailure['kind'], string>> = {
  assignment: 'Search assignment not recorded',
  pass: 'Search pass not recorded',
  file: 'File not opened',
  'mission-panel': 'Mission panel not updated',
  breadcrumbs: 'Breadcrumbs not changed',
}

/** One key, because there is one Mission panel. Any successful re-read of it clears the report. */
export const MISSION_PANEL_FAILURE_KEY = 'mission-panel'

/** The main process sends only words, so an evidence refusal is recognised by them. */
const UNTRUSTED_FILE = /been altered or damaged|saved integrity record is damaged/u

/** What to do about a file that would not open. An altered file must never be retried as if it were missing. */
export function fileFailureAdvice(reason: string): string {
  return UNTRUSTED_FILE.test(reason)
    ? 'Do not rely on this file as evidence. Leave it where it is and report it. Trying again will not repair it.'
    : 'Check that the file is still there, then open it again from that mission in Review.'
}

/** What the operator should do next about one failure. */
export function reviewFailureAdvice(failure: ReviewFailure): string {
  if (failure.kind === 'file') return fileFailureAdvice(failure.reason)
  if (failure.kind === 'breadcrumbs') return 'The map still shows them as before. Open that mission in Review and try again.'
  return failure.kind === 'mission-panel'
    ? 'The Mission panel may show an old status for this mission. Press Refresh in Review to read it again.'
    : 'Keep a note of these details. Check Search Passes for that mission before entering them again. If the record is there, dismiss this notice before recording another search with the same details.'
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
 * Holds failed search-assignment and search-pass saves, refused file opens and a
 * Mission panel that could not be re-read after an archive restore.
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
