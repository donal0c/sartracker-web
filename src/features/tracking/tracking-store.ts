import { create } from 'zustand'

import type {
  TrackingConnectionStatus,
  TrackingSnapshot,
} from './tracking-types'
import { ageTrackingSnapshot, nextAgeingCheckMs } from './position-ageing'
import { gpsJumpDevices } from './gps-jump'
import { applyStationaryAttentionSnapshot } from './stationary-attention-store'
import {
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
 * Applies a tracking snapshot outside React render code. Its positions keep
 * going out of date until the next one, however long that takes [DON-486].
 */
export function applyTrackingSnapshot(
  snapshot: TrackingSnapshot,
  missionId?: string | null,
  activeDeviceIds?: readonly string[],
): void {
  const previous = useTrackingStore.getState().snapshot
  const jumps = gpsJumpDevices(snapshot, missionId && previousMission === missionId ? previous : undefined)
  previousMission = missionId
  const display = jumps.size ? { ...snapshot, gpsJumpDeviceIds: [...jumps] } : snapshot
  useTrackingStore.setState({ snapshot: ageTrackingSnapshot(display, new Date()) })
  scheduleAgeingCheck()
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
    const stoppedReport = mergeStoppedReport(state.stoppedReport, status)
    return { stoppedReport, status: toStoppedStatus(stoppedReport, status.lastSuccessAt ?? state.status.lastSuccessAt) }
  })
}

let ageingTimer: ReturnType<typeof setInterval> | null = null
let previousMission: string | null | undefined

/**
 * Checks the shown positions again when the next one is due to go out of date.
 * A refresh interval can be up to an hour, and a stopped window has no polls at
 * all, so this never waits for one. Only the shown snapshot changes: nothing is
 * saved or logged, and the not-moving check is not run again. Each check replaces
 * the timer with one for the next position due.
 */
function scheduleAgeingCheck(): void {
  if (ageingTimer !== null) clearInterval(ageingTimer)
  ageingTimer = null
  const wait = nextAgeingCheckMs(useTrackingStore.getState().snapshot, new Date())
  if (wait === null) return
  // Repeating, so an error in a screen listening to the store cannot end the checks.
  ageingTimer = setInterval(() => {
    const { snapshot } = useTrackingStore.getState()
    const aged = ageTrackingSnapshot(snapshot, new Date())
    if (aged !== snapshot) useTrackingStore.setState({ snapshot: aged })
    scheduleAgeingCheck()
  }, wait)
}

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
    const stoppedReport = mergeStoppedReport([], status)
    return {
      stoppedReport,
      status: toStoppedStatus(stoppedReport, status.lastSuccessAt),
      snapshot: ageTrackingSnapshot(snapshot, new Date()),
    }
  })
  scheduleAgeingCheck()
}
