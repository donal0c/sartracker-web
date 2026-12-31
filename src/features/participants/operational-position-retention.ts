import { getNewestBreadcrumbMsByDevice } from '../tracking/newest-known-fix'
import { createObservationClock } from '../tracking/observation-clock'
import {
  annotatePositionHealth,
  DEFAULT_CACHE_STALE_TTL_MS,
  DEFAULT_DEVICE_STALE_THRESHOLD_MS,
  FIX_TIME_AHEAD_TOLERANCE_MS,
  isPositionExpired,
} from '../tracking/tracking-snapshot-health'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
  TrackingSnapshot,
} from '../tracking/tracking-types'
import type { ParticipationScope } from './participation-scope'

export type OperationalPositionRetention = {
  readonly markForCache: (position: NormalizedTrackingPosition) => NormalizedTrackingPosition
  readonly apply: (
    snapshot: TrackingSnapshot,
    scope: ParticipationScope,
    observedAt: Date,
    contextKey: string,
  ) => TrackingSnapshot
  readonly reset: () => void
}

/**
 * Retains the last accepted current marker across incomplete later polls.
 * Historical evidence stays outside this boundary and must use the unmodified
 * incoming snapshot with the participation evidence filter.
 */
export function createOperationalPositionRetention(): OperationalPositionRetention {
  const positionsByDevice = new Map<string, NormalizedTrackingPosition>()
  let clock = createObservationClock()
  const devicesById = new Map<string, NormalizedTrackingDevice>()
  const cacheWrittenAtByDevice = new Map<string, number>()
  let activeContextKey: string | null = null

  /** Clears all current-position state at a mission/runtime boundary. */
  function reset(): void {
    clock = createObservationClock()
    positionsByDevice.clear()
    devicesById.clear()
    cacheWrittenAtByDevice.clear()
    activeContextKey = null
  }

  return {
    get markForCache() { return clock.mark },
    apply: (snapshot, scope, observedAt, contextKey) => {
      if (activeContextKey !== contextKey) {
        reset()
        activeContextKey = contextKey
      }

      const scoped = scope.filterSnapshot(snapshot, observedAt.toISOString())
      const now = observedAt.getTime()
      // Remember which rows were already known before this batch. The first
      // bad current report must still warn if history contains the same row.
      const repeated = scoped.positions.map(clock.known)
      const current = new Map(positionsByDevice)
      // Resolve the baseline before assessing history. A rejected older
      // position must not make the retained grid look like a new correction.
      const retained = scoped.positions.map((incoming) => {
        const previous = positionsByDevice.get(incoming.device_id)
        clock.observe(incoming, now, previous)
        const suspect = clock.known(incoming)
        const cacheAge = Math.max(0, now - (cacheWrittenAtByDevice.get(incoming.device_id) ?? now))
        // A corrected tracker can send a smaller time. Never use a suspect
        // time as a high-water mark, or let its delayed copy undo recovery.
        if (previous && !clock.known(previous) && !previous.fix_time_suspect && previous.timestamp_source === 'fix' &&
          Date.parse(previous.timestamp) - now <= FIX_TIME_AHEAD_TOLERANCE_MS &&
          cacheAge <= DEFAULT_CACHE_STALE_TTL_MS &&
          (suspect || (incoming.timestamp_source === 'fix' &&
            Date.parse(incoming.timestamp) < Date.parse(previous.timestamp)))) return cacheAge
        if (!suspect) current.set(incoming.device_id, incoming)
        return undefined
      })
      const breadcrumbs = clock.breadcrumbs(scoped.breadcrumbs, now, current)
      const newest = getNewestBreadcrumbMsByDevice(breadcrumbs)
      const positions = scoped.positions.map((incoming, index) => {
        const previous = positionsByDevice.get(incoming.device_id)
        const candidate = clock.mark(incoming)
        const cacheAge = retained[index]
        if (previous && cacheAge !== undefined) {
          clock.conflict(previous, candidate, repeated[index] === true)
          return annotatePositionHealth(previous, newest.get(previous.device_id), observedAt,
            DEFAULT_DEVICE_STALE_THRESHOLD_MS, cacheAge,
            DEFAULT_CACHE_STALE_TTL_MS)
        }
        if (previous?.id !== candidate.id || previous.timestamp !== candidate.timestamp) clock.remember(candidate, now)
        return candidate.fix_time_suspect || candidate.fix_time_ahead_of_clock ||
          Date.parse(candidate.timestamp) - now > FIX_TIME_AHEAD_TOLERANCE_MS
          ? annotatePositionHealth(candidate, newest.get(candidate.device_id), observedAt,
            DEFAULT_DEVICE_STALE_THRESHOLD_MS, candidate.cache_age_seconds === null ? null : candidate.cache_age_seconds * 1000,
            DEFAULT_CACHE_STALE_TTL_MS)
          : candidate
      })
      const filtered = { ...scoped, positions, breadcrumbs }
      for (const device of filtered.devices) {
        devicesById.set(device.device_id, device)
      }
      for (const position of filtered.positions) {
        positionsByDevice.set(position.device_id, position)
        if (position.data_origin === 'cache' && position.cache_age_seconds !== null) {
          cacheWrittenAtByDevice.set(position.device_id,
            observedAt.getTime() - position.cache_age_seconds * 1000)
        } else {
          cacheWrittenAtByDevice.delete(position.device_id)
        }
      }

      const refreshedPositions = [...positionsByDevice.values()].map((position) => annotatePositionHealth(
        position,
        newest.get(position.device_id),
        observedAt,
        DEFAULT_DEVICE_STALE_THRESHOLD_MS,
        // Per-device provenance survives omitted rows; it must not be reset to
        // unknown age merely because a later provider poll is partial.
        cacheWrittenAtByDevice.has(position.device_id)
          ? Math.max(0, observedAt.getTime() - cacheWrittenAtByDevice.get(position.device_id)!) : null,
        DEFAULT_CACHE_STALE_TTL_MS,
      ))
      const incomingDeviceIds = new Set(
        filtered.positions.map((position) => position.device_id),
      )
      const operationalDeviceIds = new Set(
        typeof scope.operationalDeviceIdsAt === 'function'
          ? scope.operationalDeviceIdsAt(observedAt.toISOString())
          : filtered.devices.map((device) => device.device_id),
      )
      const retainedPositions: NormalizedTrackingPosition[] = []
      for (const position of refreshedPositions) {
        // A fix ahead of the clock is kept and stays labelled [DON-349 M-06].
        if (!incomingDeviceIds.has(position.device_id) && isPositionExpired(clock.warn(position, now))) {
          positionsByDevice.delete(position.device_id)
          devicesById.delete(position.device_id)
          cacheWrittenAtByDevice.delete(position.device_id)
          continue
        }
        positionsByDevice.set(position.device_id, position)
        // Only someone still taking part keeps a marker across an omitted
        // poll; a removed person leaves the live map at once [DON-374].
        if (!incomingDeviceIds.has(position.device_id) && operationalDeviceIds.has(position.device_id)) {
          retainedPositions.push(position)
        }
      }
      const warned = filtered.positions.map(fix => clock.warn(fix, now))
      const missing = [...operationalDeviceIds].some(id => clock.unresolved(id) &&
        !incomingDeviceIds.has(id) && !positionsByDevice.has(id))
      const displayed = missing ? { ...filtered, historyClockWarning: true as const } : filtered
      if (retainedPositions.length === 0) return { ...displayed, positions: warned }

      const visibleDeviceIds = new Set([
        ...filtered.devices.map((device) => device.device_id),
        ...retainedPositions.map((position) => position.device_id),
      ])
      return {
        ...displayed,
        devices: [...new Map([
          ...filtered.devices.map((device) => [device.device_id, device] as const),
          ...[...devicesById.values()]
            .filter((device) => visibleDeviceIds.has(device.device_id))
            .map((device) => [device.device_id, device] as const),
        ]).values()],
        positions: [...warned, ...retainedPositions.map(fix => clock.warn(fix, now))],
      }
    },
    reset,
  }
}
