import { create } from 'zustand'

type UnusedMissionRootsStoreState = {
  /** The warning naming the saved folders, or null when there is nothing to warn about. */
  readonly notice: string | null
  readonly setNotice: (notice: string | null) => void
}

/**
 * Holds the warning that a mission folder saved by an earlier version never had
 * any effect. Every settings read by the running app refreshes it, so a team
 * sees it at startup without opening Settings [audit B10].
 */
export const useUnusedMissionRootsStore = create<UnusedMissionRootsStoreState>((set) => ({
  notice: null,
  setNotice: (notice) => set({ notice }),
}))
