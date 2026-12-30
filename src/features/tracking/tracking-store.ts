import { create } from 'zustand'

import type {
  TrackingConnectionStatus,
  TrackingSnapshot,
} from './tracking-types'
import { applyStationaryAttentionSnapshot } from './stationary-attention-store'

const EMPTY_SNAPSHOT: TrackingSnapshot = {
  devices: [],
  positions: [],
  breadcrumbs: [],
}

const IDLE_STATUS: TrackingConnectionStatus = {
  mode: 'idle',
  consecutiveFailures: 0,
  recovered: false,
  lastSuccessAt: null,
  warning: 'Tracking is not configured.',
}

export type TrackingStore = {
  readonly snapshot: TrackingSnapshot
  readonly status: TrackingConnectionStatus
  readonly applySnapshot: (snapshot: TrackingSnapshot) => void
  readonly applyStatus: (status: TrackingConnectionStatus) => void
}

export const useTrackingStore = create<TrackingStore>((set) => ({
  snapshot: EMPTY_SNAPSHOT,
  status: IDLE_STATUS,
  applySnapshot: (snapshot) => set({ snapshot }),
  applyStatus: (status) => set({ status }),
}))

/**
 * Applies a tracking snapshot outside React render code.
 */
export function applyTrackingSnapshot(
  snapshot: TrackingSnapshot,
  missionId?: string | null,
  activeDeviceIds?: readonly string[],
): void {
  useTrackingStore.setState({ snapshot })
  applyStationaryAttentionSnapshot(snapshot, missionId, activeDeviceIds)
}

/**
 * Applies tracking connection state outside React render code.
 */
export function applyTrackingStatus(status: TrackingConnectionStatus): void {
  // A poll that settles during shutdown must not bring "Tracking OK" back.
  if (useTrackingStore.getState().status.warningCodes?.includes('tracking_stopped') === true) return
  useTrackingStore.setState({ status })
}

/**
 * Publishes that this window has stopped tracking for good. The runtime is
 * never restarted in the same page, so if the close, reload or quit then fails
 * the last status must not stay on screen as if positions were live [audit B1].
 */
export function markTrackingStopped(): void {
  useTrackingStore.setState(({ status }) => ({
    status: {
      mode: 'offline',
      consecutiveFailures: 0,
      recovered: false,
      lastSuccessAt: status.lastSuccessAt,
      warning: 'Tracking has stopped because SAR Tracker was asked to close or reload.',
      warningCodes: ['tracking_stopped'],
    },
  }))
}
