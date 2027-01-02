import type {
  BreadcrumbSnapshotMetadata,
  NormalizedTrackingPosition,
} from './tracking-types'
import {
  createTrackingPositionCoordinateKey,
  createTrackingPositionIdentityKey,
} from './tracking-position-identity'
import {
  createBreadcrumbIdentityIndex,
  type BreadcrumbIdentityIndex,
} from './breadcrumb-identity-index'
import { compareStringsByCodeUnit } from '../../lib/deterministic-string-order'
import { selectTrailShape } from '../../../shared/trail-shape.mjs'
import { LONG_SILENCE_MS, MAX_THINNED_SPACING_MS } from '../../../shared/trail-path.mjs'

// Keep each live device trail bounded independently while preserving the shape
// of the full requested window. A high-frequency tracker must not evict another
// rescuer's route, and its own older route must not disappear just because the
// device keeps reporting later fixes.
export const MAX_BREADCRUMB_POSITIONS_PER_DEVICE = 5_000
/**
 * The live trail line breaks where two consecutive drawn fixes are more than
 * this far apart in time. Thinning must preserve exactly those breaks
 * (LIV-4 [DON-338]); `tracking-geojson.ts` draws with this same value and
 * `electron/breadcrumb-query.cjs` mirrors it for the persisted projection.
 */
export const BREADCRUMB_LINE_GAP_THRESHOLD_MS = LONG_SILENCE_MS
const TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES = 25
const METRES_PER_DEGREE_AT_EQUATOR = 111_320
const BASE_SPATIAL_BUCKET_WIDTH_DEGREES =
  TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES /
  Math.SQRT2 /
  METRES_PER_DEGREE_AT_EQUATOR
const MAX_SELECTOR_ITERATIONS = 2_048
const parsedTimestampByPosition = new WeakMap<NormalizedTrackingPosition, number>()

export { createTrailSegments as createBreadcrumbSegments } from './trail-segmentation'

export type BreadcrumbAccumulationResult = {
  readonly positions: readonly NormalizedTrackingPosition[]
  readonly metadata: BreadcrumbSnapshotMetadata
}

export type BreadcrumbAccumulator = {
  readonly ingest: (
    incoming: readonly NormalizedTrackingPosition[],
    options?: { readonly resolveObservedBaseline?: boolean },
  ) => void
  readonly append: (
    incoming: readonly NormalizedTrackingPosition[],
    options?: { readonly resolveObservedBaseline?: boolean },
  ) => BreadcrumbAccumulationResult
  readonly reset: (
    positions?: readonly NormalizedTrackingPosition[],
    totalObservedByDevice?: Readonly<Record<string, number>>,
    selectionMetadataByDevice?: Readonly<Record<string, BreadcrumbSelectionMetadata>>,
  ) => BreadcrumbAccumulationResult
  readonly compact: () => BreadcrumbAccumulationResult
  readonly snapshot: () => BreadcrumbAccumulationResult
}

export type BreadcrumbSelectionMetadata = {
  readonly geometryErrorBoundMetres: number | null
  readonly targetGeometryErrorSatisfied: boolean
  readonly timeBucketWidthMs?: number | null
  readonly spatialBucketWidthDegrees?: number | null
}

/**
 * Appends new breadcrumb positions while deduplicating by device and timestamp.
 */
export function appendBreadcrumbPositions(
  existing: readonly NormalizedTrackingPosition[],
  incoming: readonly NormalizedTrackingPosition[],
): readonly NormalizedTrackingPosition[] {
  if (incoming.length === 0) {
    return existing
  }

  return accumulateBreadcrumbPositions(existing, incoming).positions
}

/**
 * Appends new breadcrumb positions with per-device render-budget metadata.
 */
export function accumulateBreadcrumbPositions(
  existing: readonly NormalizedTrackingPosition[],
  incoming: readonly NormalizedTrackingPosition[],
): BreadcrumbAccumulationResult {
  const accumulator = createBreadcrumbAccumulator(existing)
  return accumulator.append(incoming)
}

/**
 * Creates a stateful breadcrumb accumulator for steady-state polling.
 *
 * The poller receives small incremental breadcrumb batches after startup. Keeping
 * ordered per-device state means each normal append parses and merges only the
 * incoming fixes instead of rebuilding the whole retained incident history.
 */
export function createBreadcrumbAccumulator(
  initialPositions: readonly NormalizedTrackingPosition[] = [],
): BreadcrumbAccumulator {
  const deviceStates = new Map<string, DeviceTrailState>()
  let cachedSnapshot: BreadcrumbAccumulationResult | null = null
  let previousSnapshot: BreadcrumbAccumulationResult | null = null
  const dirtyDeviceIds = new Set<string>()

  const invalidate = (deviceId: string) => {
    if (cachedSnapshot !== null) {
      previousSnapshot = cachedSnapshot
    }
    cachedSnapshot = null
    dirtyDeviceIds.add(deviceId)
  }

  const append = (
    incoming: readonly NormalizedTrackingPosition[],
    options: { readonly resolveObservedBaseline?: boolean } = {},
  ): BreadcrumbAccumulationResult => {
    if (incoming.length === 0) {
      return snapshot()
    }

    if (!ingestPositions(incoming, options)) {
      return snapshot()
    }
    return snapshot()
  }

  const ingest = (
    incoming: readonly NormalizedTrackingPosition[],
    options: { readonly resolveObservedBaseline?: boolean } = {},
  ): void => {
    ingestPositions(incoming, options)
  }

  const ingestPositions = (
    incoming: readonly NormalizedTrackingPosition[],
    options: { readonly resolveObservedBaseline?: boolean },
  ): boolean => {
    let changed = false
    for (const position of incoming) {
      const positionChanged = mergePosition(
        deviceStates,
        decorateWithTimestamp(position),
        options.resolveObservedBaseline === true,
      )
      if (positionChanged) {
        invalidate(position.device_id)
        changed = true
      }
    }
    return changed
  }

  const reset = (
    positions: readonly NormalizedTrackingPosition[] = [],
    totalObservedByDevice: Readonly<Record<string, number>> = {},
    selectionMetadataByDevice: Readonly<Record<string, BreadcrumbSelectionMetadata>> = {},
  ): BreadcrumbAccumulationResult => {
    deviceStates.clear()
    for (const position of positions) {
      mergePosition(deviceStates, decorateWithTimestamp(position))
    }
    for (const deviceState of deviceStates.values()) {
      deviceState.canonicalBaselineLatestTimestampMs =
        deviceState.chronological.at(-1)?.timestampMs ?? null
    }
    for (const [deviceId, totalObserved] of Object.entries(totalObservedByDevice)) {
      const deviceState = deviceStates.get(deviceId)
      if (
        deviceState !== undefined &&
        Number.isSafeInteger(totalObserved) &&
        totalObserved >= deviceState.totalObserved
      ) {
        deviceState.totalObserved = totalObserved
        deviceState.unresolvedObservedCount =
          totalObserved - deviceState.seenIdentities.getStorageStats().identityCount
      }
    }
    for (const [deviceId, selection] of Object.entries(selectionMetadataByDevice)) {
      const deviceState = deviceStates.get(deviceId)
      if (deviceState !== undefined) {
        deviceState.baselineGeometryErrorBoundMetres =
          selection.geometryErrorBoundMetres
        deviceState.baselineTargetGeometryErrorSatisfied =
          selection.targetGeometryErrorSatisfied
        deviceState.selectorTimeBucketWidthMs =
          normalizeSelectorWidth(selection.timeBucketWidthMs)
        deviceState.selectorSpatialBucketWidthDegrees =
          normalizeSelectorWidth(selection.spatialBucketWidthDegrees)
      }
    }
    cachedSnapshot = null
    previousSnapshot = null
    dirtyDeviceIds.clear()
    for (const deviceId of deviceStates.keys()) {
      dirtyDeviceIds.add(deviceId)
    }
    return snapshot()
  }

  const snapshot = (): BreadcrumbAccumulationResult => {
    if (cachedSnapshot !== null) {
      return cachedSnapshot
    }

    const orderedDeviceStates = [...deviceStates.values()]
      .sort((left, right) => compareStringsByCodeUnit(left.deviceId, right.deviceId))
    const deviceBudgets = orderedDeviceStates.map((deviceState) => {
      if (dirtyDeviceIds.has(deviceState.deviceId)) {
        const retention = retainDeviceTrailAcrossWindow(
          deviceState.chronological,
          MAX_BREADCRUMB_POSITIONS_PER_DEVICE,
          undefined,
          hasCompactedShape(deviceState),
        )
        const retained = retention.positions
        deviceState.snapshotSelection = retention
        deviceState.retained = retained
        deviceState.retainedGeometryErrorBoundMetres = combineGeometryErrorBounds(
          deviceState, retention,
        )
      }
      return createDeviceBudget(deviceState)
    })

    const positions = previousSnapshot === null
      ? mergeRetainedDeviceTrails(orderedDeviceStates)
      : mergeDirtyDeviceTrails(
          previousSnapshot.positions,
          orderedDeviceStates,
          dirtyDeviceIds,
        )

    cachedSnapshot = {
      positions,
      metadata: {
        totalRetained: positions.length,
        totalObserved: [...deviceStates.values()].reduce(
          (total, deviceState) => total + deviceState.totalObserved,
          0,
        ),
        deviceBudgets,
      },
    }
    previousSnapshot = cachedSnapshot
    dirtyDeviceIds.clear()
    return cachedSnapshot
  }

  const compact = (): BreadcrumbAccumulationResult => {
    for (const deviceState of deviceStates.values()) {
      // append() already selected this exact source. Only an ingest or
      // a saved grid width requires another pass before compaction.
      const reusable = !dirtyDeviceIds.has(deviceState.deviceId) &&
        deviceState.selectorTimeBucketWidthMs === null
      const retention = (reusable ? deviceState.snapshotSelection : undefined) ?? retainDeviceTrailAcrossWindow(
        deviceState.chronological,
        MAX_BREADCRUMB_POSITIONS_PER_DEVICE,
        deviceState.selectorTimeBucketWidthMs === null ||
          deviceState.selectorSpatialBucketWidthDegrees === null
          ? undefined
          : {
              timeBucketWidthMs: deviceState.selectorTimeBucketWidthMs,
              spatialBucketWidthDegrees:
                deviceState.selectorSpatialBucketWidthDegrees,
            },
        hasCompactedShape(deviceState),
      )
      if (
        retention.positions.length === deviceState.chronological.length &&
        retention.positions.every(
          (entry, index) => entry === deviceState.chronological[index],
        )
      ) {
        continue
      }
      deviceState.baselineGeometryErrorBoundMetres = combineGeometryErrorBounds(
        deviceState, retention,
      )
      deviceState.baselineTargetGeometryErrorSatisfied =
        deviceState.baselineTargetGeometryErrorSatisfied &&
        deviceState.baselineGeometryErrorBoundMetres !== null &&
        deviceState.baselineGeometryErrorBoundMetres <=
          TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES
      deviceState.selectorTimeBucketWidthMs = retention.timeBucketWidthMs
      deviceState.selectorSpatialBucketWidthDegrees =
        retention.spatialBucketWidthDegrees
      rememberOverlapGeometry(deviceState)
      // Replaced by copying, not splice(...positions): every mandatory point
      // is kept, so the set can exceed the engine's argument limit [DON-338].
      deviceState.chronological.length = 0
      for (const entry of retention.positions) deviceState.chronological.push(entry)
      deviceState.byKey.clear()
      for (const entry of retention.positions) {
        deviceState.byKey.set(createPositionKey(entry.position), entry)
      }
      invalidate(deviceState.deviceId)
    }
    return snapshot()
  }

  reset(initialPositions)

  return {
    ingest,
    append,
    compact,
    reset,
    snapshot,
  }
}

/** A breadcrumb position paired with its parsed timestamp, parsed once per poll. */
type TimestampedPosition = {
  readonly position: NormalizedTrackingPosition
  readonly timestampMs: number
}

type DeviceTrailState = {
  readonly deviceId: string
  readonly byKey: Map<string, TimestampedPosition>
  readonly seenIdentities: BreadcrumbIdentityIndex
  readonly recentGeometry: Map<string, { ms: number, lat: number, lon: number }>
  readonly chronological: TimestampedPosition[]
  snapshotSelection?: ReturnType<typeof retainDeviceTrailAcrossWindow>
  totalObserved: number
  retained: readonly TimestampedPosition[]
  retainedGeometryErrorBoundMetres: number | null
  baselineGeometryErrorBoundMetres: number | null
  baselineTargetGeometryErrorSatisfied: boolean
  unresolvedObservedCount: number
  canonicalBaselineLatestTimestampMs: number | null
  selectorTimeBucketWidthMs: number | null
  selectorSpatialBucketWidthDegrees: number | null
}

function decorateWithTimestamp(position: NormalizedTrackingPosition): TimestampedPosition {
  return { position, timestampMs: getParsedTimestamp(position) }
}

function getParsedTimestamp(position: NormalizedTrackingPosition): number {
  const cached = parsedTimestampByPosition.get(position)
  if (cached !== undefined) {
    return cached
  }

  const timestampMs = Date.parse(position.timestamp)
  parsedTimestampByPosition.set(position, timestampMs)
  return timestampMs
}

/**
 * Keep only coordinates and times needed to recognise unchanged overlap
 * fixes after compaction. Cap memory for unusually dense devices. A miss
 * always reconsiders the sample, including any correction.
 */
function rememberOverlapGeometry(state: DeviceTrailState): void {
  const end = state.chronological.at(-1)!.timestampMs
  const recent = state.recentGeometry
  for (const [key, fix] of recent) {
    if (end - fix.ms > 300_000) recent.delete(key)
  }
  for (let i = state.chronological.length - 1; i >= 0; i--) {
    const fix = state.chronological[i]!
    if (end - fix.timestampMs > 300_000) break
    const key = createPositionKey(fix.position)
    if (recent.size < 512 || recent.has(key)) {
      recent.set(key, { ms: fix.timestampMs, lat: fix.position.lat, lon: fix.position.lon })
    }
  }
}

/**
 * A saved grid projection has no overlap cache on first reload. A point
 * bracketed by fixes in its own 25 m cell cannot worsen that cell's bound.
 */
function insideRetainedCell(state: DeviceTrailState, entry: TimestampedPosition): boolean {
  const width = state.selectorSpatialBucketWidthDegrees
  if (width !== BASE_SPATIAL_BUCKET_WIDTH_DEGREES) return false
  const index = findInsertionIndex(state.chronological, entry)
  const sameCell = (other: TimestampedPosition | undefined) => other !== undefined &&
    Math.floor((other.position.lat + 90) / width) === Math.floor((entry.position.lat + 90) / width) &&
    Math.floor((other.position.lon + 180) / width) === Math.floor((entry.position.lon + 180) / width)
  return sameCell(state.chronological[index - 1]) && sameCell(state.chronological[index])
}

function mergePosition(
  deviceStates: Map<string, DeviceTrailState>,
  entry: TimestampedPosition,
  resolveObservedBaseline = false,
): boolean {
  const key = createPositionKey(entry.position)
  let deviceState = deviceStates.get(entry.position.device_id)
  if (deviceState === undefined) {
    deviceState = {
      deviceId: entry.position.device_id,
      byKey: new Map(),
      seenIdentities: createBreadcrumbIdentityIndex(),
      recentGeometry: new Map(),
      chronological: [],
      totalObserved: 0,
      retained: [],
      retainedGeometryErrorBoundMetres: 0,
      baselineGeometryErrorBoundMetres: 0,
      baselineTargetGeometryErrorSatisfied: true,
      unresolvedObservedCount: 0,
      canonicalBaselineLatestTimestampMs: null,
      selectorTimeBucketWidthMs: null,
      selectorSpatialBucketWidthDegrees: null,
    }
    deviceStates.set(entry.position.device_id, deviceState)
  }

  const existingEntry = deviceState.byKey.get(key)
  const previous = deviceState.recentGeometry.get(key)
  if (previous !== undefined) {
    if (!existingEntry && previous.ms === entry.timestampMs &&
      previous.lat === entry.position.lat && previous.lon === entry.position.lon) return false
    deviceState.recentGeometry.delete(key)
  }
  // A correction or late insertion can redirect a segment whose original
  // fixes are no longer in memory. Until the full history is available
  // again, its former error bound is not evidence about the new segment.
  if (deviceState.totalObserved > deviceState.chronological.length) {
    const changedGeometry = existingEntry === undefined
      ? entry.timestampMs <= deviceState.chronological.at(-1)!.timestampMs &&
        !insideRetainedCell(deviceState, entry)
      : existingEntry.timestampMs !== entry.timestampMs ||
        existingEntry.position.lat !== entry.position.lat ||
        existingEntry.position.lon !== entry.position.lon
    if (changedGeometry) deviceState.baselineGeometryErrorBoundMetres = null
  }
  if (existingEntry !== undefined) {
    // Re-fetching a representative alone cannot corroborate an omitted leg.
    if (existingEntry.position.trail_jump_before && !entry.position.trail_jump_before) {
      entry = { ...entry, position: { ...entry.position, trail_jump_before: existingEntry.position.trail_jump_before } }
    }
    if (positionsEqual(existingEntry.position, entry.position)) {
      return false
    }
    replaceExistingPosition(deviceState, key, entry)
    return true
  }

  if (deviceState.seenIdentities.has(entry.position)) {
    // The source identity was seen before compaction but is not currently a
    // bucket representative. Reconsider it so a corrected timestamp/coordinate
    // can become visible, without counting a reconciliation repeat as new.
    deviceState.byKey.set(key, entry)
    const insertionIndex = findInsertionIndex(deviceState.chronological, entry)
    deviceState.chronological.splice(insertionIndex, 0, entry)
    return true
  }

  const legacyKey =
    entry.position.id.trim() === ''
      ? null
      : createTrackingPositionCoordinateKey(entry.position)
  const legacyEntry = legacyKey === null ? undefined : deviceState.byKey.get(legacyKey)
  if (
    legacyKey !== null &&
    legacyEntry !== undefined &&
    legacyEntry.position.id.trim() === ''
  ) {
    replaceExistingPosition(deviceState, legacyKey, entry, key)
    deviceState.seenIdentities.delete(legacyEntry.position)
    deviceState.seenIdentities.add(entry.position)
    return true
  }

  const legacyIdentityPosition =
    legacyKey === null ? null : { ...entry.position, id: '' }
  if (
    legacyIdentityPosition !== null &&
    deviceState.seenIdentities.has(legacyIdentityPosition)
  ) {
    deviceState.seenIdentities.delete(legacyIdentityPosition)
    deviceState.seenIdentities.add(entry.position)
    deviceState.byKey.set(key, entry)
    const insertionIndex = findInsertionIndex(deviceState.chronological, entry)
    deviceState.chronological.splice(insertionIndex, 0, entry)
    return true
  }

  deviceState.byKey.set(key, entry)
  deviceState.seenIdentities.add(entry.position)
  const baselineResolutionRequested =
    resolveObservedBaseline || deviceState.unresolvedObservedCount > 0
  // A canonical projection may omit authoritative fixes from its <=5k
  // representatives. Only unseen identities inside that canonical time
  // boundary can discharge the unresolved persisted total; an identity after
  // the boundary is genuinely new and must increase the observed total even
  // when it shares a reconciliation batch with omitted baseline fixes.
  if (
    baselineResolutionRequested &&
    deviceState.unresolvedObservedCount > 0 &&
    deviceState.canonicalBaselineLatestTimestampMs !== null &&
    entry.timestampMs <= deviceState.canonicalBaselineLatestTimestampMs
  ) {
    deviceState.unresolvedObservedCount -= 1
  } else {
    deviceState.totalObserved += 1
  }
  const lastEntry = deviceState.chronological.at(-1)
  if (lastEntry === undefined || compareTimestampedPositions(lastEntry, entry) <= 0) {
    deviceState.chronological.push(entry)
    return true
  }

  const insertionIndex = findInsertionIndex(deviceState.chronological, entry)
  deviceState.chronological.splice(insertionIndex, 0, entry)
  return true
}

/**
 * Every field of {@link NormalizedTrackingPosition} that {@link positionsEqual} compares to
 * decide whether an incoming fix is a true duplicate. This gates whether a re-fetched
 * (overlap-window) fix is dropped as a no-op, so an omitted field would silently discard a
 * genuine position update from the live trail and from persistence — a life-safety data-loss
 * vector. The `satisfies` guard rejects any key that is not a real position field; the
 * `AllPositionFieldsCompared` guard below rejects any position field that is missing here.
 */
export const COMPARED_POSITION_KEYS = [
  'id',
  'device_id',
  'lat',
  'lon',
  'altitude',
  'speed',
  'battery',
  'accuracy',
  'timestamp',
  'timestamp_source',
  'fix_time_unverified',
  'fix_time_ahead_of_clock',
  'fix_time_suspect',
  'clock_conflict_received_at',
  'source',
  'data_origin',
  'cache_age_seconds',
  'device_cache_stale',
  'trail_spacing_unverified',
  'trail_jump_before',
] as const satisfies readonly (keyof NormalizedTrackingPosition)[]

// Compile-time exhaustiveness: if a field is added to NormalizedTrackingPosition without being
// added to COMPARED_POSITION_KEYS, `UncomparedPositionField` becomes a non-`never` union and
// this assignment fails to type-check, forcing the new field into the comparison.
type UncomparedPositionField = Exclude<
  keyof NormalizedTrackingPosition,
  (typeof COMPARED_POSITION_KEYS)[number]
>
const AllPositionFieldsCompared: UncomparedPositionField extends never ? true : never = true
void AllPositionFieldsCompared

/**
 * Returns true when two normalized positions are identical across every persisted/rendered
 * field. Used to treat overlap-window re-fetches of an unchanged fix as a no-op.
 */
export function positionsEqual(
  left: NormalizedTrackingPosition,
  right: NormalizedTrackingPosition,
): boolean {
  for (const key of COMPARED_POSITION_KEYS) {
    if (left[key] !== right[key]) {
      return false
    }
  }
  return true
}

function replaceExistingPosition(
  deviceState: DeviceTrailState,
  existingKey: string,
  entry: TimestampedPosition,
  replacementKey: string = existingKey,
): void {
  if (replacementKey !== existingKey) {
    deviceState.byKey.delete(existingKey)
  }
  deviceState.byKey.set(replacementKey, entry)
  const existingIndex = deviceState.chronological.findIndex(
    (existing) => createPositionKey(existing.position) === existingKey,
  )
  if (existingIndex === -1) {
    const insertionIndex = findInsertionIndex(deviceState.chronological, entry)
    deviceState.chronological.splice(insertionIndex, 0, entry)
    return
  }

  deviceState.chronological.splice(existingIndex, 1)
  const insertionIndex = findInsertionIndex(deviceState.chronological, entry)
  deviceState.chronological.splice(insertionIndex, 0, entry)
}

function findInsertionIndex(
  chronological: readonly TimestampedPosition[],
  entry: TimestampedPosition,
): number {
  let low = 0
  let high = chronological.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (compareTimestampedPositions(chronological[mid]!, entry) <= 0) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

/** Creates bounded live-render metadata from one device's retained trail. */
function createDeviceBudget(deviceState: DeviceTrailState) {
  const retained = deviceState.retained
  const geometryErrorBoundMetres = deviceState.retainedGeometryErrorBoundMetres
  return {
    deviceId: deviceState.deviceId,
    retained: retained.length,
    sourceRetained: deviceState.chronological.length,
    total: deviceState.totalObserved,
    firstTimestamp: retained[0]?.position.timestamp ?? null,
    lastTimestamp: retained.at(-1)?.position.timestamp ?? null,
    truncated: deviceState.totalObserved > retained.length,
    geometryErrorBoundMetres,
    targetGeometryErrorSatisfied:
      deviceState.baselineTargetGeometryErrorSatisfied &&
      geometryErrorBoundMetres !== null &&
      geometryErrorBoundMetres <= TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES,
  }
}

/**
 * Replaces only changed devices in the prior globally ordered snapshot.
 * This keeps an ordinary one-device heartbeat linear in retained evidence
 * instead of repeatedly selecting across every device for every output row.
 */
function mergeDirtyDeviceTrails(
  previousPositions: readonly NormalizedTrackingPosition[],
  deviceStates: readonly DeviceTrailState[],
  dirtyDeviceIds: ReadonlySet<string>,
): readonly NormalizedTrackingPosition[] {
  if (dirtyDeviceIds.size === 0) {
    return previousPositions
  }
  if (dirtyDeviceIds.size === deviceStates.length) return mergeRetainedDeviceTrails(deviceStates)

  const dirtyPositions = mergeRetainedDeviceTrails(
    deviceStates.filter((deviceState) => dirtyDeviceIds.has(deviceState.deviceId)),
  )
  const merged: NormalizedTrackingPosition[] = []
  let previousIndex = 0
  let dirtyIndex = 0
  while (
    previousIndex < previousPositions.length ||
    dirtyIndex < dirtyPositions.length
  ) {
    while (
      previousIndex < previousPositions.length &&
      dirtyDeviceIds.has(previousPositions[previousIndex]!.device_id)
    ) {
      previousIndex += 1
    }
    const unchanged = previousPositions[previousIndex]
    const dirty = dirtyPositions[dirtyIndex]
    if (unchanged === undefined) {
      if (dirty === undefined) break
      merged.push(dirty)
      dirtyIndex += 1
      continue
    }
    if (dirty === undefined) {
      merged.push(unchanged)
      previousIndex += 1
      continue
    }
    if (compareGlobalPositions(unchanged, dirty) <= 0) {
      merged.push(unchanged)
      previousIndex += 1
    } else {
      merged.push(dirty)
      dirtyIndex += 1
    }
  }
  return merged
}

/** Matches the cross-device order used by the complete merge. */
function compareGlobalPositions(
  left: NormalizedTrackingPosition,
  right: NormalizedTrackingPosition,
): number {
  return getParsedTimestamp(left) - getParsedTimestamp(right) ||
    compareStringsByCodeUnit(left.device_id, right.device_id)
}

function compareTimestampedPositions(
  left: TimestampedPosition,
  right: TimestampedPosition,
): number {
  return (
    left.timestampMs - right.timestampMs ||
    compareStringsByCodeUnit(
      createPositionKey(left.position),
      createPositionKey(right.position),
    )
  )
}

/**
 * Merge sorted devices in balanced pairs. On simultaneous updates this
 * visits each fix logarithmically in team size. Equal times take the left
 * device first because callers already order devices by code unit.
 */
function mergeRetainedDeviceTrails(
  deviceStates: readonly DeviceTrailState[],
): readonly NormalizedTrackingPosition[] {
  let runs = deviceStates.map(state => state.retained)
  while (runs.length > 1) {
    const next: (readonly TimestampedPosition[])[] = []
    for (let i = 0; i < runs.length; i += 2) {
      const left = runs[i]!
      const right = runs[i + 1]
      if (!right) {
        next.push(left)
        continue
      }
      const merged = new Array<TimestampedPosition>(left.length + right.length)
      let a = 0
      let b = 0
      for (let j = 0; j < merged.length; j++) {
        merged[j] = b === right.length ||
          (a < left.length && left[a]!.timestampMs <= right[b]!.timestampMs)
          ? left[a++]! : right[b++]!
      }
      next.push(merged)
    }
    runs = next
  }
  return runs[0]?.map(entry => entry.position) ?? []
}

/** A second spatial-grid pass can erase shape anchors retained on the first. */
function hasCompactedShape(state: DeviceTrailState): boolean {
  return state.totalObserved > state.chronological.length &&
    state.selectorSpatialBucketWidthDegrees === null
}

function retainDeviceTrailAcrossWindow(
  chronological: readonly TimestampedPosition[],
  maxPositions: number,
  selector?: {
    readonly timeBucketWidthMs: number
    readonly spatialBucketWidthDegrees: number
  },
  preserveShape = false,
  replacements?: Map<NormalizedTrackingPosition, NormalizedTrackingPosition>,
): {
  readonly positions: readonly TimestampedPosition[]
  readonly geometryErrorBoundMetres: number | null
  readonly timeBucketWidthMs: number | null
  readonly spatialBucketWidthDegrees: number | null
} {
  if (chronological.length <= maxPositions && selector === undefined) {
    return {
      positions: chronological,
      geometryErrorBoundMetres: 0,
      timeBucketWidthMs: null,
      spatialBucketWidthDegrees: null,
    }
  }
  if (maxPositions <= 0) {
    return {
      positions: [],
      geometryErrorBoundMetres: null,
      timeBucketWidthMs: null,
      spatialBucketWidthDegrees: null,
    }
  }
  if (maxPositions === 1) {
    return {
      positions: [chronological[chronological.length - 1]!],
      geometryErrorBoundMetres: null,
      timeBucketWidthMs: null,
      spatialBucketWidthDegrees: null,
    }
  }

  const fullWindowMs = Math.max(
    1,
    chronological.at(-1)!.timestampMs - chronological[0]!.timestampMs + 1,
  )
  let bucketWidthMs = selector?.timeBucketWidthMs ?? 1
  const spatialBucketWidthDegrees = BASE_SPATIAL_BUCKET_WIDTH_DEGREES
  // Preserve the cheap 25 m selector where it fits. Never double spatial
  // cell size to force noisy tracks into the budget [SAR-FIELD-007].
  // Time buckets can only add boundaries. If the spatial runs alone
  // overflow, skip every time-bucket trial on the live polling path.
  const spatialFits = !preserveShape && selectSpatiotemporalRunBoundaries(
    chronological, Infinity, spatialBucketWidthDegrees, maxPositions,
  ).length <= maxPositions
  for (let iteration = 0; spatialFits && iteration < MAX_SELECTOR_ITERATIONS; iteration += 1) {
    const retained = selectSpatiotemporalRunBoundaries(
      chronological,
      bucketWidthMs,
      spatialBucketWidthDegrees,
      maxPositions,
    )
    if (retained.length <= maxPositions) {
      return {
        positions: retained,
        geometryErrorBoundMetres:
          spatialBucketWidthDegrees *
          Math.SQRT2 *
          METRES_PER_DEGREE_AT_EQUATOR,
        timeBucketWidthMs: bucketWidthMs,
        spatialBucketWidthDegrees,
      }
    }

    if (bucketWidthMs >= fullWindowMs) break
    bucketWidthMs *= 2
  }

  const shape = selectTrailShape(
    chronological.map(({ position, timestampMs }) => ({
      lat: position.lat, lon: position.lon, ms: timestampMs,
      accuracy: position.accuracy, trail_jump_before: position.trail_jump_before,
      timestamp_source: position.timestamp_source, fix_time_unverified: position.fix_time_unverified,
    })),
    maxPositions,
    MAX_THINNED_SPACING_MS,
  )
  return {
    positions: shape.indices.map(i => {
      const entry = chronological[i]!
      const cut = shape.cuts.get(i)
      if (!cut || entry.position.trail_jump_before) return entry
      const position = { ...entry.position, trail_jump_before: cut }
      replacements?.set(entry.position, position)
      return { ...entry, position }
    }),
    geometryErrorBoundMetres: shape.geometryErrorBoundMetres,
    timeBucketWidthMs: null,
    spatialBucketWidthDegrees: null,
  }
}

/** One device trail thinned to a budget by the live line's selector. */
export type ThinnedDeviceTrail = {
  readonly positions: readonly NormalizedTrackingPosition[]
  /** 0 when nothing was dropped; null when no geometry bound is promised. */
  readonly geometryErrorBoundMetres: number | null
}

/**
 * Thins one device's trail to about `maxPositions` with the same selector the
 * live line uses, so other boundaries (the restart cache) cannot invent or
 * hide a break [DON-338]. The first and last fix, both sides of every silence
 * over {@link MAX_THINNED_SPACING_MS} and the continuity anchors are
 * always kept, even when they exceed the budget. Input may be in any order;
 * output is chronological.
 */
export function thinDeviceTrailToBudget(
  positions: readonly NormalizedTrackingPosition[],
  maxPositions: number,
  replacements?: Map<NormalizedTrackingPosition, NormalizedTrackingPosition>,
): ThinnedDeviceTrail {
  const chronological = positions.map(decorateWithTimestamp)
    .sort(compareTimestampedPositions)
  // A budget below two would keep only the last fix and hide the route's start.
  const retention = retainDeviceTrailAcrossWindow(
    chronological,
    Math.max(2, Math.floor(maxPositions)),
    undefined, false, replacements,
  )
  return {
    positions: retention.positions.map((entry) => entry.position),
    geometryErrorBoundMetres: retention.positions.length === chronological.length
      ? 0 : retention.geometryErrorBoundMetres,
  }
}

function normalizeSelectorWidth(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

/**
 * Retains both ends of every contiguous spatiotemporal-cell visit in time order,
 * plus enough points inside a long visit that thinning never invents a line
 * break (LIV-4 [DON-338]).
 *
 * The live line checks for gaps wherever consecutive drawn points are more than
 * {@link MAX_THINNED_SPACING_MS} apart. A long standstill is
 * one cell visit, so keeping only its two ends would draw a break where the
 * tracker never went silent. Inside a visit this keeps the last fix before the
 * spacing would exceed the threshold, and both sides of every real silence.
 * The result: consecutive retained points are more than the threshold apart
 * only where the stored fixes themselves are, so the line breaks exactly where
 * the full trail does.
 */
function selectSpatiotemporalRunBoundaries(
  chronological: readonly TimestampedPosition[],
  bucketWidthMs: number,
  spatialBucketWidthDegrees: number,
  maxPositions: number,
): readonly TimestampedPosition[] {
  const retained: TimestampedPosition[] = []
  let runTimeBucket: number | null = null
  let runLatitudeBucket: number | null = null
  let runLongitudeBucket: number | null = null
  let runLast: TimestampedPosition | null = null

  const retain = (entry: TimestampedPosition) => {
    if (retained.at(-1) !== entry) retained.push(entry)
  }

  for (const entry of chronological) {
    const timeBucket = Math.floor(entry.timestampMs / bucketWidthMs)
    const latitudeBucket = Math.floor(
      (entry.position.lat + 90) / spatialBucketWidthDegrees,
    )
    const longitudeBucket = Math.floor(
      (entry.position.lon + 180) / spatialBucketWidthDegrees,
    )
    if (
      runLast === null ||
      entry.position.trail_jump_before ||
      timeBucket !== runTimeBucket ||
      latitudeBucket !== runLatitudeBucket ||
      longitudeBucket !== runLongitudeBucket
    ) {
      if (runLast !== null) retain(runLast)
      retain(entry)
      runTimeBucket = timeBucket
      runLatitudeBucket = latitudeBucket
      runLongitudeBucket = longitudeBucket
    } else if (
      entry.timestampMs - runLast.timestampMs > MAX_THINNED_SPACING_MS
    ) {
      // A real silence inside one cell visit: keep both sides so the line
      // breaks here, exactly once.
      retain(runLast)
      retain(entry)
    } else if (
      entry.timestampMs - (retained.at(-1)?.timestampMs ?? entry.timestampMs) >
        MAX_THINNED_SPACING_MS
    ) {
      // Not a silence: keep the previous fix so the drawn spacing stays within
      // the break threshold and no break is invented.
      retain(runLast)
    }
    runLast = entry
    if (retained.length > maxPositions) return retained
  }
  if (runLast !== null) retain(runLast)
  return retained
}

/**
 * Repeating the same 25 m cells retains their outer endpoints. A second
 * shape reduction, however, can compound the first error. Once the source
 * is gone, withhold the promise until SQLite refreshes the full projection.
 */
function combineGeometryErrorBounds(
  state: DeviceTrailState,
  retention: ReturnType<typeof retainDeviceTrailAcrossWindow>,
): number | null {
  const baseline = state.baselineGeometryErrorBoundMetres
  if (state.totalObserved === state.chronological.length) return retention.geometryErrorBoundMetres
  if (retention.positions.length === state.chronological.length) return baseline
  if (baseline === null || retention.geometryErrorBoundMetres === null) return null
  if (retention.spatialBucketWidthDegrees !== BASE_SPATIAL_BUCKET_WIDTH_DEGREES ||
    state.selectorSpatialBucketWidthDegrees !== BASE_SPATIAL_BUCKET_WIDTH_DEGREES) return null
  return Math.max(baseline, retention.geometryErrorBoundMetres)
}

function createPositionKey(position: NormalizedTrackingPosition): string {
  return createTrackingPositionIdentityKey(position)
}
