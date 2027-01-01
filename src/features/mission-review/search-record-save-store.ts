import { create } from 'zustand'

export type SearchRecordKind = 'assignment' | 'pass'

type SearchRecordSaveState = {
  /** The one search record being saved for each mission, by mission id. */
  readonly saving: Readonly<Record<string, SearchRecordKind>>
  /** Claims the mission's form at once. False means a save is already running, so send nothing. */
  readonly beginSave: (missionId: string, kind: SearchRecordKind) => boolean
  /** Releases the form, whether the save worked or failed. */
  readonly endSave: (missionId: string) => void
}

/**
 * Allows one search-record save at a time for each mission. It lives outside the form
 * because the form is discarded when the Review tab changes, while its save carries on.
 */
export const useSearchRecordSaveStore = create<SearchRecordSaveState>((set, get) => ({
  saving: {},
  beginSave: (missionId, kind) => {
    if (get().saving[missionId] !== undefined) return false
    set((state) => ({ saving: { ...state.saving, [missionId]: kind } }))
    return true
  },
  endSave: (missionId) => set((state) => ({
    saving: Object.fromEntries(Object.entries(state.saving).filter(([id]) => id !== missionId)),
  })),
}))
