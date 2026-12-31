import {
  evaluateStationaryAttention,
  prepareStationaryAttention,
  type StationaryAttentionConfig,
  type StationaryAttentionEvaluation,
} from './stationary-attention'
import { createTrackingPositionIdentityKey } from './tracking-position-identity'
import type { NormalizedTrackingPosition, TrackingSnapshot } from './tracking-types'

type StationaryAttentionEvaluator = (
  fixes: readonly NormalizedTrackingPosition[],
  config: StationaryAttentionConfig,
) => StationaryAttentionEvaluation

type AcceptedFixHistory = {
  readonly fixes: readonly NormalizedTrackingPosition[]
  readonly identityKeys: ReadonlySet<string>
  readonly fixesByIdentity: ReadonlyMap<string, NormalizedTrackingPosition>
  /** Time of the newest kept position, or null when none has a usable time. */
  readonly newestFixMs: number | null
}

type CachedDeviceEvaluation = {
  readonly history: AcceptedFixHistory
  readonly currentIdentityKey: string
  readonly configKey: string
  readonly evaluation: StationaryAttentionEvaluation
}

export type StationaryAttentionProjector = {
  readonly project: (
    snapshot: TrackingSnapshot,
    config: StationaryAttentionConfig,
    activeDeviceIds?: readonly string[],
  ) => ReadonlyMap<string, StationaryAttentionEvaluation>
  /** Distinct trail positions kept for a person in the last projected snapshot [DON-384]. */
  readonly keptFixCount: (deviceId: string) => number
  /** Time of a person's newest kept trail position in the last projected snapshot [DON-500]. */
  readonly newestKeptFixMs: (deviceId: string) => number | null
  readonly reset: () => void
}

const EMPTY_HISTORY: AcceptedFixHistory = {
  fixes: [],
  identityKeys: new Set(),
  fixesByIdentity: new Map(),
  newestFixMs: null,
}

/**
 * Caches immutable breadcrumb grouping and unchanged per-device evaluations so
 * repeated runtime publications do not rescan every retained fix on renderer.
 */
export function createStationaryAttentionProjector(
  evaluate: StationaryAttentionEvaluator = evaluateStationaryAttention,
): StationaryAttentionProjector {
  let cachedBreadcrumbs: TrackingSnapshot['breadcrumbs'] | null = null
  let cachedHistoryByDevice = new Map<string, AcceptedFixHistory>()
  const cachedEvaluationByDevice = new Map<string, CachedDeviceEvaluation>()
  const preparedByDevice = new Map<string, {
    history: AcceptedFixHistory; configKey: string;
    evaluate: ReturnType<typeof prepareStationaryAttention>;
  }>()

  function project(
    snapshot: TrackingSnapshot,
    config: StationaryAttentionConfig,
    activeDeviceIds?: readonly string[],
  ): ReadonlyMap<string, StationaryAttentionEvaluation> {
    const historyByDevice = historiesFor(snapshot.breadcrumbs)
    const currentByDevice = groupCurrentFixes(snapshot.positions)
    const activeDeviceIdSet = activeDeviceIds === undefined || activeDeviceIds.length === 0
      ? null
      : new Set(activeDeviceIds)
    const configKey = createConfigKey(config)
    const projected = new Map<string, StationaryAttentionEvaluation>()

    for (const device of snapshot.devices) {
      if (activeDeviceIdSet !== null && !activeDeviceIdSet.has(device.device_id)) continue
      const history = historyByDevice.get(device.device_id) ?? EMPTY_HISTORY
      const current = currentByDevice.get(device.device_id) ?? new Map()
      const currentIdentityKey = JSON.stringify([...current].map(([identity, fix]) =>
        [identity, fix.lat, fix.lon, fix.accuracy, fix.timestamp]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
      const cached = cachedEvaluationByDevice.get(device.device_id)
      if (
        cached?.history === history &&
        cached.currentIdentityKey === currentIdentityKey &&
        cached.configKey === configKey
      ) {
        projected.set(device.device_id, cached.evaluation)
        continue
      }

      const currentOnly = [...current].filter(
        ([identityKey]) => !history.identityKeys.has(identityKey),
      ).map(([, fix]) => fix)
      let prepared = preparedByDevice.get(device.device_id)
      if (evaluate === evaluateStationaryAttention &&
          (prepared?.history !== history || prepared.configKey !== configKey)) {
        prepared = { history, configKey, evaluate: prepareStationaryAttention(history.fixes, config) }
        preparedByDevice.set(device.device_id, prepared)
      }
      const evaluation = evaluate === evaluateStationaryAttention && prepared !== undefined
        ? prepared.evaluate(currentOnly)
        : evaluate(currentOnly.length === 0 ? history.fixes : [...history.fixes, ...currentOnly], config)
      cachedEvaluationByDevice.set(device.device_id, {
        history,
        currentIdentityKey,
        configKey,
        evaluation,
      })
      projected.set(device.device_id, evaluation)
    }
    return projected
  }

  /** Groups a changed immutable breadcrumb array once across publications. */
  function historiesFor(
    breadcrumbs: TrackingSnapshot['breadcrumbs'],
  ): ReadonlyMap<string, AcceptedFixHistory> {
    if (cachedBreadcrumbs === breadcrumbs) return cachedHistoryByDevice
    if (cachedBreadcrumbs === null) {
      cachedBreadcrumbs = breadcrumbs
      cachedHistoryByDevice = buildHistories(breadcrumbs)
      return cachedHistoryByDevice
    }

    const previous = cachedBreadcrumbs
    let sharedPrefixLength = 0
    const shortestLength = Math.min(previous.length, breadcrumbs.length)
    while (
      sharedPrefixLength < shortestLength &&
      previous[sharedPrefixLength] === breadcrumbs[sharedPrefixLength]
    ) {
      sharedPrefixLength += 1
    }
    let sharedSuffixLength = 0
    while (
      sharedSuffixLength < shortestLength - sharedPrefixLength &&
      previous[previous.length - 1 - sharedSuffixLength] ===
        breadcrumbs[breadcrumbs.length - 1 - sharedSuffixLength]
    ) {
      sharedSuffixLength += 1
    }

    const removed = new Set(previous.slice(
      sharedPrefixLength,
      previous.length - sharedSuffixLength,
    ))
    // Cancel unchanged references once before copying any per-device maps.
    const addedByDevice = new Map<string, NormalizedTrackingPosition[]>()
    for (let index = sharedPrefixLength; index < breadcrumbs.length - sharedSuffixLength; index++) {
      const fix = breadcrumbs[index]!
      if (removed.delete(fix)) continue
      const group = addedByDevice.get(fix.device_id) ?? []
      group.push(fix)
      addedByDevice.set(fix.device_id, group)
    }
    const removedByDevice = new Map<string, NormalizedTrackingPosition[]>()
    for (const fix of removed) {
      const group = removedByDevice.get(fix.device_id) ?? []
      group.push(fix)
      removedByDevice.set(fix.device_id, group)
    }
    const changedDeviceIds = new Set([...removedByDevice.keys(), ...addedByDevice.keys()])
    const nextHistoryByDevice = new Map(cachedHistoryByDevice)
    for (const deviceId of changedDeviceIds) {
      const fixes = new Map(
        cachedHistoryByDevice.get(deviceId)?.fixesByIdentity ?? [],
      )
      for (const fix of removedByDevice.get(deviceId) ?? []) {
        fixes.delete(createTrackingPositionIdentityKey(fix))
      }
      for (const fix of addedByDevice.get(deviceId) ?? []) {
        fixes.set(createTrackingPositionIdentityKey(fix), fix)
      }
      if (fixes.size === 0) {
        nextHistoryByDevice.delete(deviceId)
        continue
      }
      const previousHistory = cachedHistoryByDevice.get(deviceId)
      nextHistoryByDevice.set(
        deviceId,
        previousHistory !== undefined && hasSameIdentitySet(previousHistory, fixes)
          ? previousHistory
          : createAcceptedFixHistory(fixes),
      )
    }
    cachedBreadcrumbs = breadcrumbs
    cachedHistoryByDevice = nextHistoryByDevice
    return cachedHistoryByDevice
  }

  /** Clears projection caches after a settings generation changes. */
  function reset(): void {
    cachedBreadcrumbs = null
    cachedHistoryByDevice = new Map()
    cachedEvaluationByDevice.clear()
    preparedByDevice.clear()
  }

  /** Reads the kept-position count from the history grouped by the last projection. */
  function keptFixCount(deviceId: string): number {
    return cachedHistoryByDevice.get(deviceId)?.identityKeys.size ?? 0
  }

  /** Reads the newest kept time from the history grouped by the last projection. */
  function newestKeptFixMs(deviceId: string): number | null {
    return cachedHistoryByDevice.get(deviceId)?.newestFixMs ?? null
  }

  return { project, keptFixCount, newestKeptFixMs, reset }
}

/** Builds the initial immutable per-device histories. */
function buildHistories(
  breadcrumbs: TrackingSnapshot['breadcrumbs'],
): Map<string, AcceptedFixHistory> {
  const grouped = new Map<string, Map<string, NormalizedTrackingPosition>>()
  for (const fix of breadcrumbs) {
    const fixes = grouped.get(fix.device_id) ?? new Map()
    fixes.set(createTrackingPositionIdentityKey(fix), fix)
    grouped.set(fix.device_id, fixes)
  }
  return new Map([...grouped].map(([deviceId, fixes]) => [
    deviceId,
    createAcceptedFixHistory(fixes),
  ]))
}

/** Creates one immutable history identity for evaluator caching. */
function createAcceptedFixHistory(
  fixes: ReadonlyMap<string, NormalizedTrackingPosition>,
): AcceptedFixHistory {
  let newestFixMs: number | null = null
  for (const fix of fixes.values()) {
    const fixMs = Date.parse(fix.timestamp)
    if (Number.isFinite(fixMs) && (newestFixMs === null || fixMs > newestFixMs)) newestFixMs = fixMs
  }
  return {
    fixes: [...fixes.values()],
    identityKeys: new Set(fixes.keys()),
    fixesByIdentity: new Map(fixes),
    newestFixMs,
  }
}

/** Reuses a device history when a rebuilt snapshot contains the same accepted fixes. */
function hasSameIdentitySet(
  previous: AcceptedFixHistory,
  fixes: ReadonlyMap<string, NormalizedTrackingPosition>,
): boolean {
  return previous.identityKeys.size === fixes.size &&
    [...fixes].every(([identityKey, fix]) => {
      const existing = previous.fixesByIdentity.get(identityKey)
      return existing !== undefined && hasSameStationaryInputs(existing, fix)
    })
}

/** Compares every accepted-fix value consumed by the stationary policy. */
function hasSameStationaryInputs(
  first: NormalizedTrackingPosition,
  second: NormalizedTrackingPosition,
): boolean {
  return first.device_id === second.device_id &&
    first.lat === second.lat &&
    first.lon === second.lon &&
    first.accuracy === second.accuracy &&
    first.timestamp === second.timestamp
}

/** Groups the small current-position set without touching retained history. */
function groupCurrentFixes(
  positions: TrackingSnapshot['positions'],
): ReadonlyMap<string, ReadonlyMap<string, NormalizedTrackingPosition>> {
  const grouped = new Map<string, Map<string, NormalizedTrackingPosition>>()
  for (const fix of positions) {
    const fixes = grouped.get(fix.device_id) ?? new Map()
    fixes.set(createTrackingPositionIdentityKey(fix), fix)
    grouped.set(fix.device_id, fixes)
  }
  return grouped
}

/** Creates an exact stable cache key for the sanitized policy hypotheses. */
function createConfigKey(config: StationaryAttentionConfig): string {
  return [
    config.heartbeatWindowMs,
    config.heartbeatToleranceMs,
    config.movementFloorM,
    config.accuracyFactor,
    config.outlierRejectM,
  ].join(':')
}
