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

/** One GPX action, and the mission it was started in. */
export type GpxActionRequest = {
  readonly id: number
  readonly missionId: string | null
  readonly missionName: string | null
}

/** What an action says when it ends: done, or a problem to act on. */
export type GpxActionOutcome = { readonly tone: 'done' | 'problem'; readonly message: string }

/** The newest action result of one mission [DON-473]. */
export type GpxActionResult = GpxActionOutcome & {
  readonly missionId: string | null
  readonly missionName: string | null
  /** A problem that arrived after another mission was opened, and that nobody has dismissed there. */
  readonly late: boolean
}

type GpxStoreState = GpxRuntimeState & {
  /** One per mission. Kept here, not in the panel, because changing mission closes the panel [DON-473]. */
  readonly actionResults: readonly GpxActionResult[]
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
  actionResults: [],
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

let lastActionId = 0
const latestActionByMission = new Map<string | null, number>()

/** Starts one action; only the newest in each mission may set that mission's result. */
export function beginGpxAction(missionId: string | null, missionName: string | null): GpxActionRequest {
  const id = ++lastActionId
  latestActionByMission.set(missionId, id)
  return { id, missionId, missionName }
}

/** Records a result for the mission it was for, never in another mission's place [DON-473]. */
export function recordGpxActionResult(request: GpxActionRequest, outcome: GpxActionOutcome): void {
  if (request.id === latestActionByMission.get(request.missionId)) showGpxActionResult(request, outcome)
}

/** Shows a result at once, leaving any action still running free to report its own later [DON-473]. */
export function showGpxActionResult(
  { missionId, missionName }: Omit<GpxActionRequest, 'id'>, outcome: GpxActionOutcome,
): void {
  useGpxStore.setState((state) => ({
    actionResults: [...state.actionResults.filter((entry) => entry.missionId !== missionId),
      { ...outcome, missionId, missionName, late: outcome.tone === 'problem' && state.activeMissionId !== missionId }],
  }))
}

/** Removes one mission's result. */
export function clearGpxActionResult(missionId: string | null): void {
  useGpxStore.setState((state) => ({ actionResults: state.actionResults.filter((entry) => entry.missionId !== missionId) }))
}

/** Hides another mission's late problem here; that mission still shows it when opened. */
export function dismissLateGpxProblem(missionId: string | null): void {
  useGpxStore.setState((state) => ({
    actionResults: state.actionResults.map((entry) => entry.missionId === missionId ? { ...entry, late: false } : entry),
  }))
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
