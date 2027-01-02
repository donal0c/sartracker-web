import { create } from 'zustand'

import type { MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
import { useExactBreadcrumbDotStore } from '../tracking/exact-breadcrumb-dot-store'
import {
  createBreadcrumbRemovalController,
  EMPTY_BREADCRUMB_REMOVALS,
  type BreadcrumbRemovalController,
  type BreadcrumbRemovalRuntimeState,
  type BreadcrumbRemovalStoreBoundary,
} from './breadcrumb-removal-controller'

type ReviewBoundary = BreadcrumbRemovalStoreBoundary & Pick<MissionStore, 'listDrawings' | 'listDevices'>

type BreadcrumbRemovalStore = BreadcrumbRemovalRuntimeState & {
  readonly controller: BreadcrumbRemovalController | null
  /** Until the store has been checked, nobody knows whether anything was removed. */
  readonly support: 'unchecked' | 'none' | 'ready'
  /** Lets Mission Review work on a finished mission apart from the live map. */
  readonly boundary: ReviewBoundary | null
}

/** Breadcrumb removals for the mission on the live map. */
export const useBreadcrumbRemovalStore = create<BreadcrumbRemovalStore>(() => ({
  ...EMPTY_BREADCRUMB_REMOVALS, controller: null, support: 'unchecked', boundary: null,
}))

/**
 * Whether the live line can leave out exactly what was removed. A list that is
 * missing, being reread or could not be reread is never good enough to draw by.
 */
export function useBreadcrumbRemovalStatus(missionId: string | null): 'ready' | 'loading' | 'failed' {
  return useBreadcrumbRemovalStore(state => {
    if (missionId === null || state.support === 'none') return 'ready'
    if (state.support === 'unchecked' || state.missionId !== missionId || state.loading) return 'loading'
    if (state.readError !== null) return 'failed'
    return state.record === null ? 'loading' : 'ready'
  })
}

/** Connects removals to the store. An older store without them offers no controls. */
export function startBreadcrumbRemovalRuntime(store: Partial<ReviewBoundary>): void {
  const available = hasBoundary(store)
  useBreadcrumbRemovalStore.setState({
    ...EMPTY_BREADCRUMB_REMOVALS,
    support: available ? 'ready' : 'none',
    boundary: available ? store : null,
    controller: available ? createBreadcrumbRemovalController({
      store,
      publish: state => useBreadcrumbRemovalStore.setState(state),
      // Stored lines refresh through the coverage event. Dots need asking.
      onChanged: () => useExactBreadcrumbDotStore.getState().controller?.notifyDurableChange(1),
    }) : null,
  })
}

/** Checks every method, so a half-connected store cannot offer a removal it cannot undo. */
function hasBoundary(store: Partial<ReviewBoundary>): store is ReviewBoundary {
  return store.readBreadcrumbRemovals !== undefined && store.previewBreadcrumbRemoval !== undefined &&
    store.cancelBreadcrumbRemovalPreview !== undefined && store.confirmBreadcrumbRemoval !== undefined &&
    store.restoreBreadcrumbRemoval !== undefined && store.listDrawings !== undefined && store.listDevices !== undefined
}
