import { create } from 'zustand'

import type { GpxTrackImport } from '../../infrastructure/mission-store/tauri-mission-store'
import type { GpxRuntimeController, GpxRuntimeState } from './start-gpx-runtime'

/** One operator change to a listed track that was not made. */
export type RefusedGpxChange = {
  /** The track and kind of change, so a later success clears only its own refusal. */
  readonly key: string
  /** The mission the track belongs to; only that mission shows or dismisses it. */
  readonly missionId: string
  readonly message: string
}

type GpxStoreState = GpxRuntimeState & {
  /** Kept here, not in the panel, so a refusal that arrives after the panel closes is still shown [audit B5]. */
  readonly refusedChanges: readonly RefusedGpxChange[]
  readonly controller: GpxRuntimeController | null
  readonly applyRuntime: (runtime: GpxRuntimeState) => void
  readonly applyController: (controller: GpxRuntimeController) => void
}

const EMPTY_GPX_RUNTIME: GpxRuntimeState = {
  activeMissionId: null,
  imports: [],
  outings: [],
  watchedDirectories: [],
  watchNotice: null,
  watchResumePending: false,
  importIssues: [],
  mapImports: [],
  mapImportTotal: 0,
  mapCoverageNotice: null,
  importPageNumber: 1,
  hasMoreImports: false,
  loadingMoreImports: false,
  hasMoreImportIssues: false,
  loading: false,
  importing: false,
  error: null,
}

export const useGpxStore = create<GpxStoreState>((set) => ({
  ...EMPTY_GPX_RUNTIME,
  controller: null,
  refusedChanges: [],
  applyRuntime: (runtime) => set(runtime),
  applyController: (controller) => set({ controller }),
}))

export function applyGpxRuntime(runtime: GpxRuntimeState): void {
  useGpxStore.setState(runtime)
}

export function applyGpxController(controller: GpxRuntimeController): void {
  useGpxStore.setState({ controller })
}

/** Shows a refused change in its own mission until the same change succeeds or the operator dismisses it. */
export function recordRefusedGpxChange(refused: RefusedGpxChange): void {
  clearRefusedGpxChange(refused.key)
  useGpxStore.setState((state) => ({ refusedChanges: [...state.refusedChanges, refused] }))
}

/** Removes the refusal for one track and kind of change, leaving every other refusal in place. */
export function clearRefusedGpxChange(key: string): void {
  useGpxStore.setState((state) => ({ refusedChanges: state.refusedChanges.filter((entry) => entry.key !== key) }))
}

/** Removes the refusals shown for the open mission, leaving those of any other mission in place. */
export function dismissRefusedGpxChanges(): void {
  useGpxStore.setState((state) => ({
    refusedChanges: state.refusedChanges.filter((entry) => entry.missionId !== state.activeMissionId),
  }))
}

export function getVisibleGpxImports(
  imports: readonly GpxTrackImport[],
  hiddenImportIds: readonly string[],
): readonly GpxTrackImport[] {
  return imports.filter((entry) => !hiddenImportIds.includes(entry.id))
}
