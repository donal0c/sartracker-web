import { create } from 'zustand'

import type {
  CoverageManifest,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { coveragePeriodKey } from './coverage-filter-selection'
import type { DayOmission } from '../outings/search-day-filter'

export { coveragePeriodKey, selectCoverageChunkKeys } from './coverage-filter-selection'

export type CoverageFilterState = {
  readonly hiddenDayItems: readonly string[]
  readonly setHiddenDayItems: (missionId: string, value: readonly string[]) => void
  readonly dayOmissions: readonly DayOmission[]
  readonly setDayOmissions: (missionId: string, value: readonly DayOmission[]) => void
  readonly missionId: string | null
  readonly omittedDeviceIds: readonly string[]
  readonly omittedPeriodKeys: readonly string[]
  readonly reconcile: (missionId: string, manifest: CoverageManifest) => void
  readonly resetMission: (missionId: string | null) => void
  readonly setDeviceVisibility: (deviceId: string, visible: boolean) => void
  readonly setPeriodVisibility: (periodKey: string, visible: boolean) => void
}

const EMPTY_FILTERS = {
  hiddenDayItems: [] as readonly string[],
  dayOmissions: [] as readonly DayOmission[],
  missionId: null,
  omittedDeviceIds: [] as readonly string[],
  omittedPeriodKeys: [] as readonly string[],
}

/** Stores mission-keyed renderer omissions; it has no persistence adapter. */
export const useCoverageFilterStore = create<CoverageFilterState>((set) => ({
  ...EMPTY_FILTERS,
  setHiddenDayItems: (missionId, hiddenDayItems) => set(s => s.missionId === missionId ? { hiddenDayItems } : s),
  setDayOmissions: (missionId, dayOmissions) => set(state => state.missionId === missionId ? { dayOmissions } : state),
  reconcile: (missionId, manifest) => set((state) => {
    if (state.missionId !== missionId) {
      return { ...EMPTY_FILTERS, missionId }
    }
    const deviceIds = new Set(manifest.chunks.map((chunk) => chunk.key.device_id))
    const periodKeys = new Set(manifest.chunks.map((chunk) => coveragePeriodKey(chunk.key)))
    const omittedDeviceIds = state.omittedDeviceIds.filter((id) => deviceIds.has(id))
    const omittedPeriodKeys = state.omittedPeriodKeys.filter((key) => periodKeys.has(key))
    return arraysEqual(omittedDeviceIds, state.omittedDeviceIds) &&
      arraysEqual(omittedPeriodKeys, state.omittedPeriodKeys)
      ? state
      : { omittedDeviceIds, omittedPeriodKeys }
  }),
  resetMission: (missionId) => set((state) => state.missionId === missionId
    ? state
    : { ...EMPTY_FILTERS, missionId }),
  setDeviceVisibility: (deviceId, visible) => set((state) => ({
    omittedDeviceIds: updateOmission(state.omittedDeviceIds, deviceId, visible),
  })),
  setPeriodVisibility: (periodKey, visible) => set((state) => ({
    omittedPeriodKeys: updateOmission(state.omittedPeriodKeys, periodKey, visible),
  })),
}))

function updateOmission(
  current: readonly string[],
  identity: string,
  visible: boolean,
): readonly string[] {
  const omitted = current.includes(identity)
  if (visible) return omitted ? current.filter((entry) => entry !== identity) : current
  return omitted ? current : [...current, identity]
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
