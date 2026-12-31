import type {
  NormalizedTrackingDevice,
  NormalizedTraccarGroup,
  NormalizedTrackingPosition,
  TrackingDataOrigin,
  TrackingDeviceStatus,
  TrackingTimestampSource,
} from './tracking-types'
import { normalizeTrackingIsoTimestamp } from './tracking-timestamp'
import { FIX_TIME_AHEAD_TOLERANCE_MS } from './tracking-snapshot-health'

type RawTraccarDevice = {
  readonly id?: unknown
  readonly name?: unknown
  readonly status?: unknown
  readonly lastUpdate?: unknown
  readonly uniqueId?: unknown
  readonly category?: unknown
  readonly groupId?: unknown
}

type RawTraccarGroup = {
  readonly id?: unknown
  readonly name?: unknown
  readonly groupId?: unknown
}

type RawTraccarPosition = {
  readonly id?: unknown
  readonly deviceId?: unknown
  readonly latitude?: unknown
  readonly longitude?: unknown
  readonly altitude?: unknown
  readonly speed?: unknown
  readonly accuracy?: unknown
  readonly fixTime?: unknown
  readonly serverTime?: unknown
  readonly deviceTime?: unknown
  readonly valid?: unknown
  readonly protocol?: unknown
  readonly attributes?: unknown
}

/**
 * Normalizes a Traccar device payload into the internal tracking shape.
 */
export function normalizeTraccarDevice(raw: RawTraccarDevice): NormalizedTrackingDevice {
  const deviceId = String(asPositiveInteger(raw.id, 'Traccar device id'))
  const lastSeen = raw.lastUpdate == null ? null : asIsoTimestamp(raw.lastUpdate, 'device lastUpdate')

  return {
    device_id: deviceId,
    name: asOptionalString(raw.name)?.trim() || `Device ${deviceId}`,
    status: normalizeDeviceStatus(raw.status),
    last_seen: lastSeen,
    unique_id: asOptionalString(raw.uniqueId),
    category: asOptionalString(raw.category),
    group_id: normalizeOptionalGroupId(raw.groupId),
  }
}

/** Normalizes a Traccar group without discarding its parent relationship. */
export function normalizeTraccarGroup(raw: RawTraccarGroup): NormalizedTraccarGroup {
  const groupId = String(asPositiveInteger(raw.id, 'Traccar group id'))
  return {
    group_id: groupId,
    name: asOptionalString(raw.name)?.trim() || `Group ${groupId}`,
    parent_group_id: normalizeOptionalGroupId(raw.groupId),
  }
}

function normalizeOptionalGroupId(value: unknown): string | null {
  if (value == null || value === '' || value === 0 || value === '0') return null
  return String(asPositiveInteger(value, 'Traccar group id'))
}

/**
 * Normalizes a Traccar position payload into the internal tracking shape.
 */
export function normalizeTraccarPosition(
  raw: RawTraccarPosition,
  dataOrigin: TrackingDataOrigin,
): NormalizedTrackingPosition {
  return readPosition(raw, dataOrigin, false)
}

/** Preserve an older cache's raw zero pair only until its trail breaks are extracted. */
export function readLegacyCachedPosition(raw: RawTraccarPosition): NormalizedTrackingPosition {
  return readPosition(raw, 'cache', true)
}

/** Apply the same coordinate parsing and clock rules at both input boundaries. */
function readPosition(
  raw: RawTraccarPosition,
  dataOrigin: TrackingDataOrigin,
  legacyCache: boolean,
): NormalizedTrackingPosition {
  const latitude = asFiniteNumber(raw.latitude, 'Traccar position latitude')
  if (latitude < -90 || latitude > 90) {
    throw new Error('Traccar position latitude must be between -90 and 90.')
  }

  const longitude = asFiniteNumber(raw.longitude, 'Traccar position longitude')
  if (longitude < -180 || longitude > 180) {
    throw new Error('Traccar position longitude must be between -180 and 180.')
  }

  const id = String(asPositiveInteger(raw.id, 'Traccar position id'))
  const deviceId = String(asPositiveInteger(raw.deviceId, 'Traccar position deviceId'))
  if (!legacyCache && latitude === 0 && longitude === 0) throw new Error('Suspect Traccar position 0,0.')
  const timestampResolution = resolveTimestamp(raw)
  const attributes = asRecord(raw.attributes)
  const battery = readOptionalBattery(attributes)
  const valid = normalizeValidity(raw.valid)

  if (!valid) {
    throw new Error('Traccar position is marked invalid.')
  }

  return {
    id,
    device_id: deviceId,
    lat: latitude,
    lon: longitude,
    altitude: asOptionalTelemetryNumber(raw.altitude),
    speed: normalizeApiSpeedKmh(raw.speed),
    battery,
    accuracy: asOptionalTelemetryNumber(raw.accuracy),
    timestamp: timestampResolution.timestamp,
    timestamp_source: timestampResolution.source,
    ...(timestampResolution.source === 'fix' && aheadAtServer(timestampResolution.timestamp, raw.serverTime)
      ? { fix_time_suspect: true } : {}),
    fix_time_unverified: timestampResolution.source !== 'fix',
    source: asOptionalTelemetryString(raw.protocol),
    data_origin: dataOrigin,
    cache_age_seconds: null,
    device_cache_stale: false,
  }
}

/**
 * Normalizes exact breadcrumb evidence only when Traccar supplied position fixTime.
 * Device and server clocks may support live location visibility, but they are
 * never substitutes for the source fix instant in mission evidence.
 */
export function normalizeTraccarBreadcrumbPosition(
  raw: RawTraccarPosition,
  dataOrigin: TrackingDataOrigin,
): NormalizedTrackingPosition {
  const position = normalizeTraccarPosition(raw, dataOrigin)
  if (position.timestamp_source !== 'fix' || position.fix_time_unverified === true) {
    throw new Error('Traccar breadcrumb position fixTime is required for exact history evidence.')
  }
  return position
}

/** A server receipt can establish a clock conflict before local history loads.
 * A missing or malformed optional receipt cannot disprove a valid GPS time. */
function aheadAtServer(timestamp: string, receipt: unknown): boolean {
  if (typeof receipt !== 'string') return false
  try {
    return Date.parse(timestamp) - Date.parse(asIsoTimestamp(receipt, 'serverTime')) > FIX_TIME_AHEAD_TOLERANCE_MS
  } catch {
    return false
  }
}

function resolveTimestamp(raw: RawTraccarPosition): {
  readonly timestamp: string
  readonly source: TrackingTimestampSource
} {
  if (raw.fixTime != null) {
    return {
      timestamp: asIsoTimestamp(raw.fixTime, 'position fixTime'),
      source: 'fix',
    }
  }

  if (raw.deviceTime != null) {
    return {
      timestamp: asIsoTimestamp(raw.deviceTime, 'position deviceTime'),
      source: 'device',
    }
  }

  if (raw.serverTime != null) {
    return {
      timestamp: asIsoTimestamp(raw.serverTime, 'position serverTime'),
      source: 'server',
    }
  }

  throw new Error('Traccar position must provide fixTime, deviceTime, or serverTime.')
}

function normalizeDeviceStatus(value: unknown): TrackingDeviceStatus {
  const status = asOptionalString(value)?.toLowerCase()

  if (status === 'online' || status === 'offline' || status === 'unknown') {
    return status
  }

  return 'unknown'
}

function asFiniteNumber(value: unknown, label: string): number {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && value.trim().length === 0)
  ) {
    throw new Error(`${label} must be a finite number.`)
  }

  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    throw new Error(`${label} must be a finite number.`)
  }

  return parsed
}

function asPositiveInteger(value: unknown, label: string): number {
  const parsed = asFiniteNumber(value, label)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive safe integer.`)
  }

  return parsed
}

function asOptionalString(value: unknown): string | null {
  if (value == null || value === '') {
    return null
  }

  if (typeof value !== 'string') {
    throw new Error('Text field must be a string.')
  }
  return value
}

function asIsoTimestamp(value: unknown, label: string): string {
  return normalizeTrackingIsoTimestamp(value, label)
}

function normalizeValidity(value: unknown): boolean {
  if (value == null) {
    return true
  }
  if (typeof value !== 'boolean') {
    throw new Error('Traccar position validity flag is invalid; expected a boolean.')
  }

  return value
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  return value as Record<string, unknown>
}

function readOptionalBattery(attributes: Record<string, unknown>): number | null {
  if (!('batteryLevel' in attributes)) {
    return null
  }

  return asOptionalTelemetryNumber(attributes.batteryLevel)
}

function normalizeApiSpeedKmh(value: unknown): number | null {
  const speedKnots = asOptionalTelemetryNumber(value)
  if (speedKnots === null) {
    return null
  }

  return speedKnots * 1.852
}

/** Treats malformed ancillary numeric telemetry as unavailable, not as fix failure. */
function asOptionalTelemetryNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  try {
    return asFiniteNumber(value, 'Ancillary numeric field')
  } catch {
    return null
  }
}

/** Treats malformed ancillary text telemetry as unavailable, not as fix failure. */
function asOptionalTelemetryString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}
