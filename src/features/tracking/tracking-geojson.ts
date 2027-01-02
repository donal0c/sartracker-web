import type { Feature, FeatureCollection, Geometry, LineString, Point } from 'geojson'

import { BREADCRUMB_LINE_GAP_THRESHOLD_MS } from './breadcrumb-accumulator'
import { selectNewestKnownFixes } from './newest-known-fix'
import { gpsJumpDevices } from './gps-jump'
import { createTrailPath } from '../../../shared/trail-path.mjs'
import { createDeviceColor } from './tracking-color'
import {
  DEFAULT_BREADCRUMB_TRAIL_MODE,
  type TrackingStylePreferences,
} from './tracking-style-store'
import type { NormalizedTrackingPosition, TrackingSnapshot } from './tracking-types'
import type { DeviceStationaryAttention } from './stationary-attention-store'

/** The live line's 30-minute break rule; owned by the accumulator so thinning preserves it. */
export const DEFAULT_BREADCRUMB_LINE_GAP_THRESHOLD_MS = BREADCRUMB_LINE_GAP_THRESHOLD_MS

type GeoJsonPointFeature = Feature<
  Point,
  {
    readonly deviceId: string
    readonly featureKind: 'device'
    readonly name: string
    readonly color: string
    readonly stale: boolean
    readonly dataOrigin: string
    readonly sourcePositionId: string
    readonly timestamp: string
    readonly attention: boolean
    readonly attentionAcknowledged: boolean
  }
>

type GeoJsonLineFeature = Feature<
  LineString,
  {
    readonly deviceId: string
    readonly featureKind: 'breadcrumbLine' | 'breadcrumbGap'
    readonly color: string
  }
>

/**
 * A one-point trail segment (a fix between two silences longer than the
 * break rule, a device's only fix, or a segment whose fixes share one spot).
 * A line layer cannot draw it, so it is its own trail point. It is never a
 * current-position marker and carries no name, so it never gets a label
 * [DON-338] [LIV-5].
 */
type GeoJsonLoneFixFeature = Feature<
  Point,
  {
    readonly deviceId: string
    readonly featureKind: 'breadcrumbLoneFix'
    readonly color: string
  }
>

/** One live trail feature: a line segment, or a lone fix the line cannot draw. */
export type GeoJsonTrailFeature = GeoJsonLineFeature | GeoJsonLoneFixFeature

type GeoJsonBreadcrumbPointFeature = Feature<
  Point,
  {
    readonly deviceId: string
    readonly featureKind: 'breadcrumb'
    readonly color: string
  }
>

type GeoJsonExactBreadcrumbPointFeature = Feature<
  Point,
  {
    readonly deviceId: string
    readonly featureKind: 'breadcrumb'
    readonly color: string
    readonly sourcePositionId: string | null
    readonly timestamp: string
  }
>

const breadcrumbLineFeaturesByInput = new WeakMap<
  readonly NormalizedTrackingPosition[],
  Map<string, readonly GeoJsonTrailFeature[]>
>()
const breadcrumbPointFeaturesByInput = new WeakMap<
  readonly NormalizedTrackingPosition[],
  Map<string, readonly GeoJsonBreadcrumbPointFeature[]>
>()
const objectIdentityTokens = new WeakMap<object, number>()
let nextObjectIdentityToken = 1

export function createTrackingFeatureCollection(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: TrackingStylePreferences = {
    deviceColors: {},
    breadcrumbSize: 8,
    breadcrumbTrailMode: DEFAULT_BREADCRUMB_TRAIL_MODE,
  },
  attentionByDevice: Readonly<Record<string, DeviceStationaryAttention>> = {},
): FeatureCollection<Geometry> {
  const breadcrumbFeatures =
    style.breadcrumbTrailMode === 'dots'
      ? createBreadcrumbPointFeatureCollection(snapshot, style).features
      : createMapTrailFeatures(snapshot, gapThresholdMs, style)

  return {
    type: 'FeatureCollection',
    features: [
      ...breadcrumbFeatures,
      ...createDeviceFeatureCollection(snapshot, style, attentionByDevice).features,
    ],
  }
}

/**
 * Returns a cheap identity key for the current tracking source payload.
 */
export function createTrackingFeatureCollectionDataKey(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: TrackingStylePreferences = {
    deviceColors: {},
    breadcrumbSize: 8,
    breadcrumbTrailMode: DEFAULT_BREADCRUMB_TRAIL_MODE,
  },
  attentionByDevice: Readonly<Record<string, DeviceStationaryAttention>> = {},
): string {
  return [
    getObjectIdentityToken(snapshot.devices),
    getObjectIdentityToken(snapshot.positions),
    getObjectIdentityToken(snapshot.breadcrumbs),
    JSON.stringify(snapshot.gpsJumpDeviceIds),
    snapshot.trailBoundaries?.key,
    snapshot.removedTrails ? getObjectIdentityToken(snapshot.removedTrails) : '',
    snapshot.trailDayFilter ? getObjectIdentityToken(snapshot.trailDayFilter) : '',
    !!snapshot.trailBoundariesPending,
    gapThresholdMs,
    createTrackingStyleFeatureKey(style),
    getObjectIdentityToken(attentionByDevice),
  ].join(':')
}

/**
 * Creates GeoJSON point features at each device's newest known fix (current position or
 * breadcrumb), so the marker is never behind the end of its trail.
 */
export function createDeviceFeatureCollection(
  snapshot: TrackingSnapshot,
  style: Pick<TrackingStylePreferences, 'deviceColors'> = { deviceColors: {} },
  attentionByDevice: Readonly<Record<string, Pick<DeviceStationaryAttention, 'state' | 'acknowledged'>>> = {},
): FeatureCollection<Point> {
  const deviceNameById = new Map(
    snapshot.devices.map((device) => [device.device_id, device.name] as const),
  )

  const selected = selectNewestKnownFixes(snapshot.positions, snapshot.breadcrumbs)
  const jumps = gpsJumpDevices(snapshot, undefined, selected)
  const features: GeoJsonPointFeature[] = selected.map((position) => ({
    type: 'Feature',
    id: `device:${position.device_id}`,
    geometry: {
      type: 'Point',
      coordinates: [position.lon, position.lat],
    },
    properties: {
      deviceId: position.device_id,
      featureKind: 'device',
      name: (jumps.has(position.device_id) ? 'GPS jump · ' : '') + (deviceNameById.get(position.device_id) ?? position.device_id),
      color: getStyledDeviceColor(position.device_id, style.deviceColors),
      stale: position.device_cache_stale,
      dataOrigin: position.data_origin,
      sourcePositionId: position.id,
      timestamp: position.timestamp,
      attention: jumps.has(position.device_id) || attentionByDevice[position.device_id]?.state === 'attention',
      attentionAcknowledged: !jumps.has(position.device_id) && attentionByDevice[position.device_id]?.acknowledged === true,
    },
  }))

  return {
    type: 'FeatureCollection',
    features,
  }
}

/**
 * MapLibre may simplify an entire short line away or round its vertices
 * onto one tile coordinate. Keep its actual first fix as a round end at all
 * scales. Only the map payload gets caps, never the cached trail or exact
 * fixes. Dashed connectors and isolated fixes have no solid line end.
 */
export function createMapTrailFeatures(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: Pick<TrackingStylePreferences, 'deviceColors'>,
): Feature<LineString | Point>[] {
  const { features } = createBreadcrumbFeatureCollection(snapshot, gapThresholdMs, style)
  const result: Feature<LineString | Point>[] = []
  for (const feature of features) {
    result.push(feature)
    if (feature.properties.featureKind !== 'breadcrumbLine' || feature.geometry.type !== 'LineString') continue
    const first = feature.geometry.coordinates[0]
    if (!first) continue
    result.push({
      type: 'Feature',
      id: `cap:${feature.id}`,
      geometry: { type: 'Point', coordinates: first },
      properties: { ...feature.properties, featureKind: 'breadcrumbCap' },
    })
  }
  return result
}

/**
 * Creates GeoJSON live trail features grouped by device and segmented by time
 * gap: a line for every segment with two or more distinct places, and a
 * `breadcrumbLoneFix` point for every segment a line cannot draw, so every
 * fix in the live projection is drawn [DON-338] [LIV-5].
 */
export function createBreadcrumbFeatureCollection(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: Pick<TrackingStylePreferences, 'deviceColors'> = { deviceColors: {} },
): FeatureCollection<LineString | Point, GeoJsonTrailFeature['properties']> {
  // Missing mission lists can hide a deliberate break even between nearby
  // fixes. Current markers and exact dots are independent of these lines.
  if (snapshot.trailBoundariesPending) return { type: 'FeatureCollection', features: [] }
  const removed = snapshot.removedTrails
  if (removed) {
    // The matching line breaks are already part of the trail boundaries.
    const breadcrumbs = removed.draw(snapshot.breadcrumbs)
    return createBreadcrumbFeatureCollection({ ...snapshot, breadcrumbs, removedTrails: null }, gapThresholdMs, style)
  }
  const filter = snapshot.trailDayFilter
  if (filter) {
    // Keep the input identity for the geometry cache across unchanged polls.
    // Every change to the outing windows or selection owns a fresh filter.
    let breadcrumbs = filter.lines.get(snapshot.breadcrumbs)
    if (!breadcrumbs) {
      breadcrumbs = snapshot.breadcrumbs.filter(p => filter.allows(p.device_id, Date.parse(p.timestamp)))
      filter.lines.set(snapshot.breadcrumbs, breadcrumbs)
    }
    return createBreadcrumbFeatureCollection({ ...snapshot, breadcrumbs, trailDayFilter: null }, gapThresholdMs, style)
  }
  const cachedFeatures = getCachedBreadcrumbLineFeatures(
    snapshot,
    gapThresholdMs,
    style,
  )
  if (cachedFeatures !== null) {
    return {
      type: 'FeatureCollection',
      features: [...cachedFeatures],
    }
  }

  const breadcrumbsByDevice = new Map<string, TrackingSnapshot['breadcrumbs'][number][]>()
  for (const breadcrumb of snapshot.breadcrumbs) {
    const existing = breadcrumbsByDevice.get(breadcrumb.device_id)
    if (existing === undefined) {
      breadcrumbsByDevice.set(breadcrumb.device_id, [breadcrumb])
      continue
    }

    existing.push(breadcrumb)
  }

  const features: GeoJsonTrailFeature[] = []

  for (const [deviceId, breadcrumbs] of breadcrumbsByDevice.entries()) {
    const segments = createTrailPath(breadcrumbs, snapshot.trailBoundaries?.(deviceId), gapThresholdMs,
      snapshot.trailBoundaries?.removedAt?.(deviceId))
    for (const [segmentIndex, { coordinates, gap }] of segments.entries()) {
      const first = coordinates[0]
      if (first === undefined) {
        continue
      }
      if (!coordinates.some(([lon, lat]) => lon !== first[0] || lat !== first[1])) {
        // A zero-length line draws nothing, so the segment is a lone trail point.
        features.push({
          type: 'Feature',
          id: `breadcrumb-lone-fix:${deviceId}:${segmentIndex}`,
          geometry: { type: 'Point', coordinates: first },
          properties: {
            deviceId,
            featureKind: 'breadcrumbLoneFix',
            color: getStyledDeviceColor(deviceId, style.deviceColors),
          },
        })
        continue
      }

      features.push({
        type: 'Feature',
        id: `breadcrumb-${gap ? 'gap' : 'line'}:${deviceId}:${segmentIndex}`,
        geometry: {
          type: 'LineString',
          coordinates,
        },
        properties: {
          deviceId,
          featureKind: gap ? 'breadcrumbGap' : 'breadcrumbLine',
          color: getStyledDeviceColor(deviceId, style.deviceColors),
        },
      })
    }
  }

  setCachedBreadcrumbLineFeatures(snapshot, gapThresholdMs, style, features)

  return {
    type: 'FeatureCollection',
    features,
  }
}

/**
 * Creates one breadcrumb point feature for every position in the bounded live snapshot.
 *
 * Mission storage remains the complete source of truth, while the accumulator enforces
 * the separate per-device live-render budget before this boundary. Dot rendering must not
 * silently omit additional accepted fixes or choose session-dependent representatives.
 */
export function createBreadcrumbPointFeatureCollection(
  snapshot: TrackingSnapshot,
  style: Pick<TrackingStylePreferences, 'deviceColors' | 'breadcrumbSize'> = {
    deviceColors: {},
    breadcrumbSize: 8,
  },
): FeatureCollection<Point> {
  const cachedFeatures = getCachedBreadcrumbPointFeatures(snapshot.breadcrumbs, style)
  if (cachedFeatures !== null) {
    return {
      type: 'FeatureCollection',
      features: [...cachedFeatures],
    }
  }

  const features: GeoJsonBreadcrumbPointFeature[] = snapshot.breadcrumbs.filter(p => p.lat !== 0 || p.lon !== 0).map((breadcrumb) => ({
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: [breadcrumb.lon, breadcrumb.lat],
    },
    properties: {
      deviceId: breadcrumb.device_id,
      featureKind: 'breadcrumb',
      color: getStyledDeviceColor(breadcrumb.device_id, style.deviceColors),
    },
  }))

  setCachedBreadcrumbPointFeatures(snapshot.breadcrumbs, style, features)

  return {
    type: 'FeatureCollection',
    features,
  }
}

/**
 * Creates one identifiable GeoJSON point for every authoritative fix in an
 * exact SQLite-backed dot page.
 */
export function createExactBreadcrumbDotFeatureCollection(
  positions: readonly (NormalizedTrackingPosition & {
    readonly source_position_id?: string | null
  })[],
  style: Pick<TrackingStylePreferences, 'deviceColors'> = { deviceColors: {} },
): FeatureCollection<Point> {
  const features: GeoJsonExactBreadcrumbPointFeature[] = positions.filter(p => p.lat !== 0 || p.lon !== 0).map((position) => {
    const sourcePositionId = position.source_position_id?.trim() || null
    return {
      type: 'Feature',
      id: sourcePositionId === null
        ? `${position.device_id}:stored:${position.id.trim()}`
        : `${position.device_id}:id:${sourcePositionId}`,
      geometry: {
        type: 'Point',
        coordinates: [position.lon, position.lat],
      },
      properties: {
        deviceId: position.device_id,
        featureKind: 'breadcrumb',
        color: getStyledDeviceColor(position.device_id, style.deviceColors),
        sourcePositionId,
        timestamp: position.timestamp,
      },
    }
  })

  return { type: 'FeatureCollection', features }
}

function getStyledDeviceColor(
  deviceId: string,
  deviceColors: Readonly<Record<string, string>>,
): string {
  return deviceColors[deviceId] ?? createDeviceColor(deviceId)
}

function getCachedBreadcrumbLineFeatures(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: Pick<TrackingStylePreferences, 'deviceColors'>,
): readonly GeoJsonTrailFeature[] | null {
  return getBreadcrumbFeatureCache(breadcrumbLineFeaturesByInput, snapshot.breadcrumbs).get(
    createLineFeatureCacheKey(gapThresholdMs, style, snapshot),
  ) ?? null
}

function setCachedBreadcrumbLineFeatures(
  snapshot: TrackingSnapshot,
  gapThresholdMs: number,
  style: Pick<TrackingStylePreferences, 'deviceColors'>,
  features: readonly GeoJsonTrailFeature[],
): void {
  getBreadcrumbFeatureCache(breadcrumbLineFeaturesByInput, snapshot.breadcrumbs).set(
    createLineFeatureCacheKey(gapThresholdMs, style, snapshot),
    features,
  )
}

function getCachedBreadcrumbPointFeatures(
  breadcrumbs: readonly NormalizedTrackingPosition[],
  style: Pick<TrackingStylePreferences, 'deviceColors' | 'breadcrumbSize'>,
): readonly GeoJsonBreadcrumbPointFeature[] | null {
  return getBreadcrumbFeatureCache(breadcrumbPointFeaturesByInput, breadcrumbs).get(
    createPointFeatureCacheKey(style),
  ) ?? null
}

function setCachedBreadcrumbPointFeatures(
  breadcrumbs: readonly NormalizedTrackingPosition[],
  style: Pick<TrackingStylePreferences, 'deviceColors' | 'breadcrumbSize'>,
  features: readonly GeoJsonBreadcrumbPointFeature[],
): void {
  getBreadcrumbFeatureCache(breadcrumbPointFeaturesByInput, breadcrumbs).set(
    createPointFeatureCacheKey(style),
    features,
  )
}

function getBreadcrumbFeatureCache<TFeature>(
  cache: WeakMap<readonly NormalizedTrackingPosition[], Map<string, readonly TFeature[]>>,
  breadcrumbs: readonly NormalizedTrackingPosition[],
): Map<string, readonly TFeature[]> {
  const existing = cache.get(breadcrumbs)
  if (existing !== undefined) {
    return existing
  }

  const nextCache = new Map<string, readonly TFeature[]>()
  cache.set(breadcrumbs, nextCache)
  return nextCache
}

function createLineFeatureCacheKey(
  gapThresholdMs: number,
  style: Pick<TrackingStylePreferences, 'deviceColors'>,
  snapshot: TrackingSnapshot,
): string {
  const breaks = snapshot.trailBoundaries?.key ?? ''
  return `line:${breaks}:${gapThresholdMs}:${createDeviceColorsKey(style.deviceColors)}`
}

function createPointFeatureCacheKey(
  style: Pick<TrackingStylePreferences, 'deviceColors' | 'breadcrumbSize'>,
): string {
  return `dots:${style.breadcrumbSize ?? 8}:${createDeviceColorsKey(style.deviceColors)}`
}

/** Returns a deterministic key for style fields embedded in tracking features. */
export function createTrackingStyleFeatureKey(style: TrackingStylePreferences): string {
  return [
    style.breadcrumbTrailMode,
    style.breadcrumbSize,
    createDeviceColorsKey(style.deviceColors),
  ].join(':')
}

function createDeviceColorsKey(deviceColors: Readonly<Record<string, string>>): string {
  return Object.entries(deviceColors)
    .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))
    .map(([deviceId, color]) => `${deviceId}=${color}`)
    .join(',')
}

function getObjectIdentityToken(value: object): number {
  const existing = objectIdentityTokens.get(value)
  if (existing !== undefined) {
    return existing
  }

  const nextToken = nextObjectIdentityToken
  nextObjectIdentityToken += 1
  objectIdentityTokens.set(value, nextToken)
  return nextToken
}
