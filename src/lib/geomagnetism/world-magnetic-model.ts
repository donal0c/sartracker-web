import coefficientFile from './wmm2025.cof?raw'

// This module incorporates U.S. Government WMM2025 coefficients and calculation
// material from NOAA NCEI, which are not subject to U.S. copyright protection.
// Reference: https://www.ncei.noaa.gov/products/world-magnetic-model
export const WMM_MODEL = 'WMM2025'
const START_DATE = '2025-01-01'
const END_DATE = '2029-12-31'
const EPOCH = 2025
const MAX_DEGREE = 12
const DEG_TO_RAD = Math.PI / 180
const EARTH_REFERENCE_RADIUS_KM = 6371.2
const WGS84_SEMI_MAJOR_KM = 6378.137
const WGS84_ECCENTRICITY_SQUARED = 0.0066943799901413165
const BLACKOUT_HORIZONTAL_INTENSITY_NT = 2000

const coefficients = coefficientFile.trim().split(/\r?\n/u).slice(1)
  .map((row) => row.trim().split(/\s+/u).map(Number))
  .filter((row): row is [number, number, number, number, number, number] => row.length === 6 && row.every(Number.isFinite))

type UnavailableReason = 'missing-date' | 'unsupported-date' | 'expired' | 'unavailable'
export type DrawingDeclination =
  | { readonly model: string; readonly observationDate: string; readonly degreesEast: number }
  | { readonly model: string; readonly observationDate: string | null; readonly degreesEast: null; readonly reason: UnavailableReason }

/** Returns the local calendar date at the time the drawing was observed. */
export function localObservationDate(date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Evaluates standard WMM2025 at the WGS84 ellipsoid when no elevation was observed. */
export function calculateDrawingDeclination(
  origin: readonly [lon: number, lat: number],
  observationDate: string,
): DrawingDeclination {
  const date = parseObservationDate(observationDate)
  if (date === null) return unavailable(null, 'missing-date')
  if (observationDate < START_DATE) return unavailable(observationDate, 'unsupported-date')
  if (observationDate > END_DATE) return unavailable(observationDate, 'expired')
  const [lon, lat] = origin
  if (!Number.isFinite(lon) || Math.abs(lon) > 180 || !Number.isFinite(lat) || Math.abs(lat) >= 90) {
    return unavailable(observationDate, 'unavailable')
  }
  const year = date.getUTCFullYear()
  const start = Date.UTC(year, 0, 1)
  const yearsSinceEpoch = year - EPOCH + (date.getTime() - start) / (Date.UTC(year + 1, 0, 1) - start)
  const [north, east] = horizontalField(lon, lat, yearsSinceEpoch)
  const intensity = Math.hypot(north, east)
  if (!Number.isFinite(intensity) || intensity < BLACKOUT_HORIZONTAL_INTENSITY_NT) {
    return unavailable(observationDate, 'unavailable')
  }
  return { model: WMM_MODEL, observationDate, degreesEast: Math.atan2(east, north) / DEG_TO_RAD }
}

/** Parses a calendar day without timezone conversion or date rollover. */
function parseObservationDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null
}

/** Creates an explicit result for a conversion that could not be calculated. */
function unavailable(observationDate: string | null, reason: UnavailableReason): DrawingDeclination {
  return { model: WMM_MODEL, observationDate, degreesEast: null, reason }
}

/** Sums the degree-12 field in geocentric coordinates and rotates it to geodetic north. */
function horizontalField(lon: number, lat: number, yearsSinceEpoch: number): readonly [north: number, east: number] {
  const phi = lat * DEG_TO_RAD
  const lambda = lon * DEG_TO_RAD
  const sinPhi = Math.sin(phi)
  const curvature = WGS84_SEMI_MAJOR_KM / Math.sqrt(1 - WGS84_ECCENTRICITY_SQUARED * sinPhi ** 2)
  const x = curvature * Math.cos(phi)
  const z = curvature * (1 - WGS84_ECCENTRICITY_SQUARED) * sinPhi
  const radius = Math.hypot(x, z)
  const cosLatitude = x / radius
  const sinLatitude = z / radius
  const latitudeDifference = Math.atan2(z, x) - phi
  // The model needs all 90 coefficients. An incomplete bundle must fail visibly.
  if (coefficients.length !== (MAX_DEGREE + 1) * (MAX_DEGREE + 2) / 2 - 1 || cosLatitude < 1e-10) {
    return [NaN, NaN]
  }
  const polynomials: number[] = [1]
  const derivatives: number[] = [0]
  const schmidt: number[] = [1]
  let north = 0
  let east = 0
  let down = 0
  for (const [degree, order, g, h, gRate, hRate] of coefficients) {
    const index = degree * (degree + 1) / 2 + order
    const previous = index - degree
    if (degree === order) {
      polynomials[index] = cosLatitude * polynomials[previous - 1]!
      derivatives[index] = cosLatitude * derivatives[previous - 1]! + sinLatitude * polynomials[previous - 1]!
    } else {
      const factor = order <= degree - 2
        ? ((degree - 1) ** 2 - order ** 2) / ((2 * degree - 1) * (2 * degree - 3))
        : 0
      const older = previous - degree + 1
      polynomials[index] = sinLatitude * polynomials[previous]! - factor * (polynomials[older] ?? 0)
      derivatives[index] = sinLatitude * derivatives[previous]! - cosLatitude * polynomials[previous]!
        - factor * (derivatives[older] ?? 0)
    }
    // The recurrence above uses Gauss normalization and derivatives in colatitude.
    schmidt[index] = order === 0
      ? schmidt[previous]! * (2 * degree - 1) / degree
      : schmidt[index - 1]! * Math.sqrt((degree - order + 1) * (order === 1 ? 2 : 1) / (degree + order))
    const radialScale = (EARTH_REFERENCE_RADIUS_KM / radius) ** (degree + 2) * schmidt[index]!
    const gTimed = g + yearsSinceEpoch * gRate
    const hTimed = h + yearsSinceEpoch * hRate
    const cosOrder = Math.cos(order * lambda)
    const sinOrder = Math.sin(order * lambda)
    const harmonic = radialScale * (gTimed * cosOrder + hTimed * sinOrder)
    north += harmonic * derivatives[index]!
    east += radialScale * (gTimed * sinOrder - hTimed * cosOrder) * order * polynomials[index]!
    down -= harmonic * (degree + 1) * polynomials[index]!
  }
  return [north * Math.cos(latitudeDifference) - down * Math.sin(latitudeDifference), east / cosLatitude]
}
