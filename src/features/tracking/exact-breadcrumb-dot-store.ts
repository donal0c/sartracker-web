import { create } from 'zustand'

import type {
  ExactBreadcrumbDotController,
  ExactBreadcrumbDotState,
} from './exact-breadcrumb-dot-controller'

type ExactBreadcrumbDotStore = {
  readonly historyPending: boolean
  readonly state: ExactBreadcrumbDotState
  readonly controller: ExactBreadcrumbDotController | null
  readonly applyState: (state: ExactBreadcrumbDotState) => void
  readonly applyController: (controller: ExactBreadcrumbDotController | null) => void
}

/** Stores exact-dot query state separately from the bounded line snapshot. */
export const useExactBreadcrumbDotStore = create<ExactBreadcrumbDotStore>((set) => ({
  historyPending: false,
  state: { status: 'inactive' },
  controller: null,
  // A removed source may never send its last content event. Only the same
  // mission's uninterrupted history load can still be drawing.
  applyState: (state) => set((current) => ({
    state,
    historyPending: current.historyPending && state.status === 'ready' &&
      current.state.status === 'ready' && current.state.missionId === state.missionId &&
      !!state.history?.blocks.length && state.history.continuity === current.state.history?.continuity,
  })),
  applyController: (controller) => set({ controller }),
}))

/** Publishes exact-dot state outside React render code. */
export function applyExactBreadcrumbDotState(state: ExactBreadcrumbDotState): void {
  useExactBreadcrumbDotStore.getState().applyState(state)
}

/** Publishes the active exact-dot controller outside React render code. */
export function applyExactBreadcrumbDotController(
  controller: ExactBreadcrumbDotController | null,
): void {
  useExactBreadcrumbDotStore.setState({ controller })
}
