import { create } from 'zustand'

import type {
  TrackingConnectionStatus,
  TrackingSnapshot,
} from './tracking-types'
import { applyStationaryAttentionSnapshot } from './stationary-attention-store'
import {
  INITIAL_STOPPED_REPORT,
  ageStoppedSnapshot,
  hasFreshPosition,
  mergeStoppedReport,
  toStoppedStatus,
  type StoppedReport,
} from './stopped-tracking'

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
  warningCodes: ['tracking_not_configured'],
}

export type TrackingStore = {
  readonly snapshot: TrackingSnapshot
  readonly status: TrackingConnectionStatus
  /** Set once this window has stopped tracking for good: the problems it must keep showing. */
  readonly stoppedReport: StoppedReport | null
  readonly applySnapshot: (snapshot: TrackingSnapshot) => void
  readonly applyStatus: (status: TrackingConnectionStatus) => void
}

export const useTrackingStore = create<TrackingStore>((set) => ({
  snapshot: EMPTY_SNAPSHOT,
  status: IDLE_STATUS,
  stoppedReport: null,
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
  useTrackingStore.setState({ snapshot: isTrackingStopped() ? ageStoppedSnapshot(snapshot, new Date()) : snapshot })
  applyStationaryAttentionSnapshot(snapshot, missionId, activeDeviceIds)
}

/**
 * Applies tracking connection state outside React render code.
 */
export function applyTrackingStatus(status: TrackingConnectionStatus): void {
  useTrackingStore.setState((state) => {
    if (state.stoppedReport === null) return { status }
    // A poll that settles during shutdown must not bring "Tracking OK" back,
    // but a problem it reports, such as a failed save, must still be shown.
    const stoppedReport = mergeStoppedReport(state.stoppedReport, status, 'latest')
    return { stoppedReport, status: toStoppedStatus(stoppedReport, status.lastSuccessAt ?? state.status.lastSuccessAt) }
  })
}

/** How often positions left on a stopped map are checked for having gone out of date. */
const STOPPED_AGING_INTERVAL_MS = 15_000
let agingTimer: ReturnType<typeof setInterval> | null = null

/** True once this window has stopped tracking; only a fresh page can start it again. */
export function isTrackingStopped(): boolean {
  return useTrackingStore.getState().stoppedReport !== null
}

/**
 * Publishes that this window has stopped tracking for good. The runtime is
 * never restarted in the same page, so if the close, reload or quit then fails
 * the last status must not stay on screen as if positions were live, and the
 * positions must still go out of date with no poll left to say so [audit B1].
 */
export function markTrackingStopped(): void {
  if (isTrackingStopped()) return
  useTrackingStore.setState(({ status, snapshot }) => {
    const stoppedReport = mergeStoppedReport(INITIAL_STOPPED_REPORT, status, 'before')
    return {
      stoppedReport,
      status: toStoppedStatus(stoppedReport, status.lastSuccessAt),
      snapshot: ageStoppedSnapshot(snapshot, new Date()),
    }
  })
  if (agingTimer !== null) clearInterval(agingTimer)
  const timer = setInterval(() => {
    const { snapshot, stoppedReport } = useTrackingStore.getState()
    if (stoppedReport === null) {
      clearInterval(timer)
      return
    }
    if (hasFreshPosition(snapshot)) {
      useTrackingStore.setState({ snapshot: ageStoppedSnapshot(snapshot, new Date()) })
    }
  }, STOPPED_AGING_INTERVAL_MS)
  agingTimer = timer
}
