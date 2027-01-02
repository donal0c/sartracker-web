import type { BreadcrumbSelectionInput, BreadcrumbSelectionMode } from '../../../shared/breadcrumb-selection.mjs'
import type {
  BreadcrumbRemovalPreview,
  BreadcrumbRemovalState,
  MissionStore,
} from '../../infrastructure/mission-store/tauri-mission-store'

export type BreadcrumbRemovalStoreBoundary = Required<Pick<
  MissionStore,
  | 'readBreadcrumbRemovals'
  | 'previewBreadcrumbRemoval'
  | 'cancelBreadcrumbRemovalPreview'
  | 'confirmBreadcrumbRemoval'
  | 'restoreBreadcrumbRemoval'
>>

export type PickedSpot = { readonly lon: number; readonly lat: number; readonly radiusMetres: number }

/** What the operator has entered. Kept here so closing the panel loses nothing. */
export type BreadcrumbRemovalDraft = {
  readonly mode: BreadcrumbSelectionMode
  readonly areaIds: readonly string[]
  readonly spots: readonly PickedSpot[]
  /** Null means everybody. */
  readonly deviceIds: readonly string[] | null
  readonly from: string
  readonly to: string
  readonly reason: string
}

export type BreadcrumbRemovalRuntimeState = {
  readonly missionId: string | null
  /** Null until the list has been read. Never treat that as nothing removed. */
  readonly record: BreadcrumbRemovalState | null
  readonly loading: boolean
  readonly readError: string | null
  readonly draft: BreadcrumbRemovalDraft
  readonly preview: BreadcrumbRemovalPreview | null
  readonly working: 'preview' | 'save' | null
  readonly problem: string | null
  /** The map is waiting for clicks. */
  readonly picking: boolean
  /** Draw the removed breadcrumbs in grey, for checking. */
  readonly showRemoved: boolean
}

export type BreadcrumbRemovalController = {
  readonly setMission: (missionId: string | null) => Promise<void>
  readonly retry: () => Promise<void>
  /** Takes newly saved fixes into the stored lines. The list itself has not changed, so nothing is hidden meanwhile. */
  readonly refresh: () => Promise<void>
  readonly setDraft: (patch: Partial<BreadcrumbRemovalDraft>) => void
  readonly setPicking: (picking: boolean) => void
  readonly addSpot: (spot: PickedSpot) => void
  readonly setShowRemoved: (showRemoved: boolean) => void
  readonly preview: (selection: BreadcrumbSelectionInput) => Promise<void>
  readonly cancelPreview: () => void
  readonly confirm: () => Promise<boolean>
  readonly restore: (removalId: string) => Promise<void>
  readonly refuse: (problem: string) => void
  readonly dismissProblem: () => void
}

const EMPTY_DRAFT: BreadcrumbRemovalDraft = {
  mode: 'outside_areas', areaIds: [], spots: [], deviceIds: null, from: '', to: '', reason: '',
}

export const EMPTY_BREADCRUMB_REMOVALS: BreadcrumbRemovalRuntimeState = {
  missionId: null, record: null, loading: false, readError: null, draft: EMPTY_DRAFT, preview: null,
  working: null, problem: null, picking: false, showRemoved: false,
}

/**
 * Runs one mission's breadcrumb removals. A late answer for an earlier mission
 * or an earlier request never replaces what is on screen.
 */
export function createBreadcrumbRemovalController({ store, publish, onChanged }: {
  readonly store: BreadcrumbRemovalStoreBoundary
  readonly publish: (state: BreadcrumbRemovalRuntimeState) => void
  /** Told once a change is saved, so the dots can be reread. */
  readonly onChanged: (missionId: string) => void
}): BreadcrumbRemovalController {
  let state = EMPTY_BREADCRUMB_REMOVALS
  // Moves on at every mission change, so returning to a mission is a new visit.
  let visit = 0
  let readRequest = 0
  let previewRequest = 0
  let refreshing = false

  const update = (patch: Partial<BreadcrumbRemovalRuntimeState>) => {
    state = { ...state, ...patch }
    publish(state)
  }

  /** Lets the store forget an unused preview, or stop working one out. It also drops it on the next one. */
  const release = (preview: string | { readonly missionId: string }) => {
    void store.cancelBreadcrumbRemovalPreview(preview).catch(error => console.warn('Breadcrumb preview release', error))
  }

  const dropPreview = () => {
    previewRequest += 1
    if (state.preview !== null) release(state.preview.token)
    else if (state.working === 'preview' && state.missionId !== null) release({ missionId: state.missionId })
    return { preview: null, working: state.working === 'preview' ? null : state.working }
  }

  const read = async (missionId: string) => {
    const request = ++readRequest
    update({ loading: true })
    try {
      const record = await store.readBreadcrumbRemovals(missionId)
      if (request === readRequest) update({ record, loading: false, readError: null })
    } catch (error) {
      // Keep the last list that was read. The warning says it may be out of date.
      if (request === readRequest) update({ loading: false, readError: describe(error) })
    }
  }

  /** Saves one change, then rereads. A failure is shown even if the mission has since closed. */
  const save = async (change: (missionId: string) => Promise<unknown>, failed: string, saved: () => Partial<BreadcrumbRemovalRuntimeState>) => {
    const { missionId } = state
    if (missionId === null || state.working !== null) return false
    const started = visit
    update({ working: 'save', problem: null })
    try {
      await change(missionId)
    } catch (error) {
      update(started === visit
        ? { working: null, problem: `${failed} ${describe(error)}` }
        : { problem: `For the earlier mission: ${failed} ${describe(error)}` })
      return false
    }
    onChanged(missionId)
    if (started !== visit) return true
    // The saved change makes the last list out of date at once.
    update({ ...saved(), working: null, loading: true })
    await read(missionId)
    return true
  }

  return {
    setMission: async missionId => {
      if (missionId === state.missionId) return
      visit += 1
      readRequest += 1
      update({ ...EMPTY_BREADCRUMB_REMOVALS, ...dropPreview(), working: null, missionId })
      if (missionId !== null) await read(missionId)
    },
    refresh: async () => {
      const { missionId } = state
      if (missionId === null || refreshing || state.loading || state.working === 'save' || state.readError !== null) return
      // Any later read, change or mission overtakes this one.
      const request = readRequest
      refreshing = true
      try {
        const record = await store.readBreadcrumbRemovals(missionId)
        if (request === readRequest) update({ record })
      } catch (error) {
        console.warn('Breadcrumb removals were not reread. The last list still holds.', error)
      } finally {
        refreshing = false
      }
    },
    retry: async () => { if (state.missionId !== null) await read(state.missionId) },
    setDraft: patch => {
      // The reason is not part of what was previewed.
      const changed = Object.keys(patch).some(key => key !== 'reason')
      update({ ...(changed ? dropPreview() : {}), draft: { ...state.draft, ...patch } })
    },
    setPicking: picking => update({ picking }),
    addSpot: spot => {
      if (!state.picking || state.working === 'save') return
      update({ ...dropPreview(), draft: { ...state.draft, spots: [...state.draft.spots, spot] } })
    },
    setShowRemoved: showRemoved => update({ showRemoved }),
    preview: async selection => {
      if (state.working === 'save' || selection.missionId !== state.missionId) return
      const dropped = dropPreview()
      const request = previewRequest
      update({ ...dropped, working: 'preview', problem: null, picking: false })
      try {
        const preview = await store.previewBreadcrumbRemoval(selection)
        if (request === previewRequest) update({ preview, working: null })
        else release(preview.token)
      } catch (error) {
        if (request === previewRequest) update({ working: null, problem: `Nothing was previewed. ${describe(error)}` })
      }
    },
    cancelPreview: () => update(dropPreview()),
    confirm: async () => {
      const { preview, draft } = state
      if (preview === null) return false
      return save(
        missionId => store.confirmBreadcrumbRemoval({ missionId, token: preview.token, reason: draft.reason }),
        'The breadcrumbs were not removed.',
        () => ({ preview: null, draft: { ...EMPTY_DRAFT, mode: state.draft.mode } }),
      )
    },
    restore: async removalId => {
      await save(
        missionId => store.restoreBreadcrumbRemoval({ missionId, removalId }),
        'The breadcrumbs were not put back.',
        // What is on the map has changed, so the old preview no longer applies.
        dropPreview,
      )
    },
    refuse: problem => update({ problem }),
    dismissProblem: () => update({ problem: null }),
  }
}

/** The store already words its refusals for the operator. */
function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  // Electron wraps errors from the main process with its own prefix.
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, '')
}
