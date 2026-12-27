import proj4 from 'proj4'
import type { CoordinateDisplayMode } from '../features/settings/settings-types'

const ITM_PROJ =
  '+proj=tmerc +lat_0=53.5 +lon_0=-8 +k=0.99982 ' +
  '+x_0=600000 +y_0=750000 +ellps=GRS80 ' +
  '+towgs84=0,0,0,0,0,0,0 +units=m +no_defs'

const TM65_PROJ =
  '+proj=tmerc +lat_0=53.5 +lon_0=-8 +k=1.000035 ' +
  '+x_0=200000 +y_0=250000 +a=6377340.189 +b=6356034.447 ' +
  // EPSG:1641 uses a negative Y translation. Some historical spike/legacy
  // references used +130.596 and are intentionally documented as stale.
  '+towgs84=482.530,-130.596,564.557,-1.042,-0.214,-0.631,8.15 ' +
  '+units=m +no_defs'

proj4.defs('EPSG:2157', ITM_PROJ)
proj4.defs('TM65', TM65_PROJ)
proj4.defs('EPSG:4326', '+proj=longlat +datum=WGS84 +no_defs')

const TM65_EASTING_MIN = 0
const TM65_EASTING_MAX = 500_000
const TM65_NORTHING_MIN = 0
const TM65_NORTHING_MAX = 500_000
const WGS84_LAT_MIN = -90
const WGS84_LAT_MAX = 90
const WGS84_LON_MIN = -180
const WGS84_LON_MAX = 180

// Irish geographic envelope (WGS84), sized to contain the whole island of Ireland
// including its outlying inhabited/rescue-relevant islands, with a small margin.
// Southern extreme: Fastnet/Mizen area (~51.4°N). Northern extreme: Inishtrahull /
// Malin Head (~55.5°N). Western extreme: Tearaght / Blasket Islands (~-10.7°W).
// Burr Point, Co. Down (~-5.433° longitude), needs a wider eastern limit only in
// the Co. Down latitude band. Extending it island-wide would include Wales near
// 51.9°N/-5.3° and Kintyre/Arran east of -5.8° north of 55°N. The Rhins of
// Galloway lie at or east of -5.18°, beyond even the Co. Down limit. The envelope
// still admits some near-coast sea; it is not a coastline polygon.
const IRELAND_LAT_MIN = 51.3
const IRELAND_LAT_MAX = 55.6
const IRELAND_LON_MIN = -10.8
const IRELAND_LON_MAX = -5.8
const CO_DOWN_LON_MAX = -5.3
const CO_DOWN_LAT_MIN = 54.0
const CO_DOWN_LAT_MAX = 54.95

/** Rectangles for clipping display overlays to the same bounds as coordinate entry. */
export const IRISH_DISPLAY_BOUNDS = [
  { west: IRELAND_LON_MIN, east: IRELAND_LON_MAX, south: IRELAND_LAT_MIN, north: IRELAND_LAT_MAX },
  { west: IRELAND_LON_MAX, east: CO_DOWN_LON_MAX, south: CO_DOWN_LAT_MIN, north: CO_DOWN_LAT_MAX },
] as const
// TM65 forward/inverse datum math can drift by about 1e-8 degrees at an edge.
// Inverse acceptance tolerates 2e-8 degrees (under 2.3 mm) at an edge; outputs are not moved.
const INVERSE_BOUNDARY_ROUNDOFF_DEGREES = 2e-8

// ITM (EPSG:2157) easting/northing envelope for the same Irish extent. These bounds
// must fully CONTAIN the proj4 image of the WGS84 envelope above (sampled densely:
// main extent E≈404768..753402, N≈505239..987279; Co. Down extension
// E≤777003, N≈807881..914706), so that any point accepted by
// `isWithinIreland` / `validateIrishWGS84Range` can never subsequently fail ITM
// validation — otherwise a genuine Irish coordinate could convert but fail to format.
// The northern edge in particular must clear Inishtrahull (N≈965951), Ireland's
// northernmost island, and the east must clear Burr Point (E≈766322). Only the
// Co. Down northing band gets the wider easting limit; 778000 stays below the
// Rhins of Galloway coast (E≥779632). Inverse transforms also validate WGS84.
// GPS zero-fill (ITM 0,0 → mid-Atlantic ~46.5°N) sits far below E_MIN and is rejected.
const ITM_EASTING_MIN = 400_000
const ITM_EASTING_MAX = 760_000
const CO_DOWN_ITM_EASTING_MAX = 778_000
const CO_DOWN_ITM_NORTHING_MIN = 805_000
const CO_DOWN_ITM_NORTHING_MAX = 916_000
const ITM_NORTHING_MIN = 500_000
const ITM_NORTHING_MAX = 990_000
const IRISH_GRID_ROWS = ['ABCDE', 'FGHJK', 'LMNOP', 'QRSTU', 'VWXYZ']
const IRISH_GRID_SIZE = 100_000
const IRISH_GRID_DIM = 5

/**
 * Validates a numeric input before it enters coordinate math.
 */
function validateNumeric(value: unknown, name: string, context: string): number {
  if (typeof value !== 'number') {
    throw new TypeError(
      `Invalid ${name} during ${context}: expected numeric, got ${typeof value}`,
    )
  }
  if (Number.isNaN(value)) {
    throw new RangeError(`Invalid ${name} during ${context}: value is NaN`)
  }
  if (!Number.isFinite(value)) {
    throw new RangeError(`Invalid ${name} during ${context}: value is Infinity`)
  }

  return value
}

/**
 * Validates WGS84 latitude and longitude ranges.
 */
function validateWGS84Range(lat: number, lon: number, context: string): void {
  if (lat < WGS84_LAT_MIN || lat > WGS84_LAT_MAX) {
    throw new RangeError(`Invalid latitude during ${context}: ${lat.toFixed(6)}`)
  }
  if (lon < WGS84_LON_MIN || lon > WGS84_LON_MAX) {
    throw new RangeError(`Invalid longitude during ${context}: ${lon.toFixed(6)}`)
  }
}

/**
 * Reports whether a WGS84 coordinate falls inside Ireland's geographic envelope.
 *
 * This is a non-throwing predicate intended for hot paths such as the live coordinate
 * readout, which tracks the mouse cursor over the map (frequently out to sea) and must
 * never raise. It is deliberately inclusive at the coast: a `true` result guarantees
 * the point is within the Irish envelope, but does not guarantee it is on land.
 * Non-finite inputs return `false`.
 */
export function isWithinIreland(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return false
  }

  const longitudeMax =
    lat >= CO_DOWN_LAT_MIN && lat <= CO_DOWN_LAT_MAX ? CO_DOWN_LON_MAX : IRELAND_LON_MAX

  return (
    lat >= IRELAND_LAT_MIN &&
    lat <= IRELAND_LAT_MAX &&
    lon >= IRELAND_LON_MIN &&
    lon <= longitudeMax
  )
}

/**
 * Throws when a WGS84 coordinate falls outside Ireland's geographic envelope.
 *
 * Used on authoritative/commit paths (deriving an Irish grid reference or ITM
 * coordinate that an operator will act on) so a grossly out-of-area input cannot be
 * silently transformed into a plausible-looking Irish reference.
 */
function validateIrishWGS84Range(lat: number, lon: number, context: string): void {
  if (!isWithinIreland(lat, lon)) {
    throw new RangeError(
      `Coordinate outside Ireland during ${context}: lat=${lat.toFixed(4)}, lon=${lon.toFixed(4)}`,
    )
  }
}

/**
 * Validates an inverse-projected point against Ireland's envelope and returns it unchanged.
 *
 * Forward/inverse datum math can land a point that is exactly on an envelope edge about
 * 1e-8 degrees outside it. Only the acceptance check snaps values within
 * INVERSE_BOUNDARY_ROUNDOFF_DEGREES (under 2.3 mm) to that edge; the returned position is
 * the raw projection, never a moved one.
 */
function validateInverseIrishCoordinate(lat: number, lon: number, context: string): [number, number] {
  const checkedLat = [IRELAND_LAT_MIN, CO_DOWN_LAT_MIN, CO_DOWN_LAT_MAX, IRELAND_LAT_MAX]
    .find((boundary) => Math.abs(lat - boundary) <= INVERSE_BOUNDARY_ROUNDOFF_DEGREES) ?? lat
  const checkedLon = [IRELAND_LON_MIN, IRELAND_LON_MAX, CO_DOWN_LON_MAX]
    .find((boundary) => Math.abs(lon - boundary) <= INVERSE_BOUNDARY_ROUNDOFF_DEGREES) ?? lon

  validateWGS84Range(lat, lon, context)
  validateIrishWGS84Range(checkedLat, checkedLon, context)

  return [lat, lon]
}

/**
 * Throws when an ITM easting/northing pair falls outside Ireland's projected extent.
 */
function validateITMRange(easting: number, northing: number, context: string): void {
  const eastingMax =
    northing >= CO_DOWN_ITM_NORTHING_MIN && northing < CO_DOWN_ITM_NORTHING_MAX
      ? CO_DOWN_ITM_EASTING_MAX
      : ITM_EASTING_MAX
  if (easting < ITM_EASTING_MIN || easting >= eastingMax) {
    throw new RangeError(`ITM easting outside valid range during ${context}`)
  }
  if (northing < ITM_NORTHING_MIN || northing >= ITM_NORTHING_MAX) {
    throw new RangeError(`ITM northing outside valid range during ${context}`)
  }
}

/**
 * Converts WGS84 latitude/longitude coordinates into ITM easting/northing.
 *
 * Rejects coordinates outside Ireland: ITM is only meaningful for Irish territory, and
 * an offshore input would otherwise produce a plausible-looking but wrong ITM value.
 */
export function wgs84ToITM(lat: number, lon: number): [number, number] {
  const context = 'wgs84_to_itm'
  const safeLat = validateNumeric(lat, 'latitude', context)
  const safeLon = validateNumeric(lon, 'longitude', context)

  validateWGS84Range(safeLat, safeLon, context)
  validateIrishWGS84Range(safeLat, safeLon, context)

  return proj4('EPSG:4326', 'EPSG:2157', [safeLon, safeLat]) as [number, number]
}

/**
 * Converts WGS84 latitude/longitude coordinates into TM65 easting/northing.
 *
 * Rejects coordinates outside Ireland: an offshore input would otherwise be formatted
 * into an authentic-looking Irish grid reference with no indication it is wrong.
 */
export function wgs84ToTM65(lat: number, lon: number): [number, number] {
  const context = 'wgs84_to_tm65'
  const safeLat = validateNumeric(lat, 'latitude', context)
  const safeLon = validateNumeric(lon, 'longitude', context)

  validateWGS84Range(safeLat, safeLon, context)
  validateIrishWGS84Range(safeLat, safeLon, context)

  return proj4('EPSG:4326', 'TM65', [safeLon, safeLat]) as [number, number]
}

/**
 * Converts ITM easting/northing coordinates into WGS84 latitude/longitude.
 *
 * Guards the ITM input against Ireland's projected extent, mirroring `tm65ToWgs84`.
 * This rejects GPS zero-fill faults: `itmToWgs84(0, 0)` would otherwise back-project to
 * a globally valid WGS84 point ~700 km out in the Atlantic and pass silently.
 * Also rejects inverse-projected points outside Ireland's geographic envelope.
 */
export function itmToWgs84(easting: number, northing: number): [number, number] {
  const context = 'itm_to_wgs84'
  const safeEasting = validateNumeric(easting, 'easting', context)
  const safeNorthing = validateNumeric(northing, 'northing', context)

  validateITMRange(safeEasting, safeNorthing, context)

  const [lon, lat] = proj4('EPSG:2157', 'EPSG:4326', [safeEasting, safeNorthing]) as [
    number,
    number,
  ]

  return validateInverseIrishCoordinate(lat, lon, context)
}

/**
 * Converts TM65 easting/northing coordinates into WGS84 latitude/longitude.
 * Rejects points outside Ireland even when the pair fits the TM65 grid domain.
 */
export function tm65ToWgs84(easting: number, northing: number): [number, number] {
  const context = 'tm65_to_wgs84'
  const safeEasting = validateNumeric(easting, 'easting', context)
  const safeNorthing = validateNumeric(northing, 'northing', context)

  if (safeEasting < TM65_EASTING_MIN || safeEasting >= TM65_EASTING_MAX) {
    throw new RangeError(`TM65 easting outside valid range during ${context}`)
  }
  if (safeNorthing < TM65_NORTHING_MIN || safeNorthing >= TM65_NORTHING_MAX) {
    throw new RangeError(`TM65 northing outside valid range during ${context}`)
  }

  const [lon, lat] = proj4('TM65', 'EPSG:4326', [safeEasting, safeNorthing]) as [number, number]

  return validateInverseIrishCoordinate(lat, lon, context)
}

/**
 * Formats TM65 easting/northing values as an Irish grid reference.
 */
export function formatIrishGridReference(
  easting: number,
  northing: number,
  digits = 5,
): string {
  const context = 'format_irish_grid_reference'
  const safeEasting = validateNumeric(easting, 'easting', context)
  const safeNorthing = validateNumeric(northing, 'northing', context)

  if (!Number.isInteger(digits) || digits < 1 || digits > 5) {
    throw new RangeError(`Invalid digit precision during ${context}: ${digits}`)
  }

  if (safeEasting < TM65_EASTING_MIN || safeEasting >= TM65_EASTING_MAX) {
    throw new RangeError(`TM65 easting outside valid range during ${context}`)
  }
  if (safeNorthing < TM65_NORTHING_MIN || safeNorthing >= TM65_NORTHING_MAX) {
    throw new RangeError(`TM65 northing outside valid range during ${context}`)
  }

  const e100k = (Math.floor(safeEasting) / IRISH_GRID_SIZE) | 0
  const n100k = (Math.floor(safeNorthing) / IRISH_GRID_SIZE) | 0
  const row = (IRISH_GRID_DIM - 1) - n100k
  const col = e100k
  const letter = IRISH_GRID_ROWS[row]?.[col]

  if (!letter) {
    throw new RangeError(`TM65 grid square outside valid range during ${context}`)
  }

  const precisionScale = 10 ** (5 - digits)
  let eRemainder = Math.floor((safeEasting - e100k * IRISH_GRID_SIZE) / precisionScale)
  let nRemainder = Math.floor((safeNorthing - n100k * IRISH_GRID_SIZE) / precisionScale)
  const precisionMax = 10 ** digits
  if (eRemainder >= precisionMax) eRemainder = precisionMax - 1
  if (nRemainder >= precisionMax) nRemainder = precisionMax - 1

  return `${letter} ${eRemainder.toString().padStart(digits, '0')} ${nRemainder
    .toString()
    .padStart(digits, '0')}`
}

/**
 * Parses an Irish grid reference into TM65 easting/northing coordinates.
 */
export function parseIrishGridReference(value: string): [number, number] {
  return resolveIrishGridReference(value).coordinate
}

/** Resolves a typed reference to its canonical spelling and the position it represents. */
export function resolveIrishGridReference(value: string): {
  readonly reference: string
  readonly coordinate: [number, number]
} {
  const context = 'parse_irish_grid_reference'
  const normalized = value.trim().toUpperCase()
  const match = normalized.match(/^([A-HJ-Z])[\s,]+(\d{1,5})[\s,]+(\d{1,5})$/)
  if (match === null) {
    throw new Error('TM65 grid reference must look like "V 80245 84452".')
  }

  const letter = match[1]!
  const rawEasting = match[2]!
  const rawNorthing = match[3]!
  if (rawEasting.length !== rawNorthing.length) {
    throw new Error('TM65 grid reference must use the same precision for easting and northing.')
  }

  const gridPosition = findIrishGridLetterPosition(letter)
  if (gridPosition === null) {
    throw new Error(`TM65 grid square outside valid range during ${context}`)
  }

  const precision = rawEasting.length
  const scale = 10 ** (5 - precision)
  const centreOffset = precision === 5 ? 0 : scale / 2
  const eastingRemainder = Number(rawEasting) * scale + centreOffset
  const northingRemainder = Number(rawNorthing) * scale + centreOffset
  const easting = gridPosition.easting + eastingRemainder
  const northing = gridPosition.northing + northingRemainder

  if (easting < TM65_EASTING_MIN || easting >= TM65_EASTING_MAX) {
    throw new Error(`TM65 easting outside valid range during ${context}`)
  }
  if (northing < TM65_NORTHING_MIN || northing >= TM65_NORTHING_MAX) {
    throw new Error(`TM65 northing outside valid range during ${context}`)
  }

  return {
    reference: `${letter} ${rawEasting} ${rawNorthing}`,
    coordinate: [easting, northing],
  }
}

/**
 * Formats ITM coordinates for operator display.
 *
 * Guards the ITM range so an offshore-derived pair cannot be presented as a valid Irish
 * ITM coordinate. This restores symmetry with the TM65 (`formatIrishGridReference`)
 * formatter, which already enforces its domain bounds.
 */
export function formatITMCoordinates(easting: number, northing: number): string {
  const context = 'format_itm_coordinates'
  const safeEasting = validateNumeric(easting, 'easting', context)
  const safeNorthing = validateNumeric(northing, 'northing', context)

  validateITMRange(safeEasting, safeNorthing, context)

  return `${Math.round(safeEasting)}, ${Math.round(safeNorthing)}`
}

/**
 * Formats WGS84 latitude/longitude values with directional suffixes.
 */
export function formatWGS84Degrees(lat: number, lon: number, precision = 6): string {
  const context = 'format_wgs84_degrees'
  const safeLat = validateNumeric(lat, 'latitude', context)
  const safeLon = validateNumeric(lon, 'longitude', context)

  if (!Number.isInteger(precision) || precision < 0) {
    throw new RangeError(`Invalid precision during ${context}: ${precision}`)
  }

  validateWGS84Range(safeLat, safeLon, context)

  const latDir = safeLat >= 0 ? 'N' : 'S'
  const lonDir = safeLon >= 0 ? 'E' : 'W'

  return `${Math.abs(safeLat).toFixed(precision)}°${latDir}, ${Math.abs(safeLon).toFixed(
    precision,
  )}°${lonDir}`
}

/**
 * Formats WGS84 latitude/longitude as DMS coordinates with directional suffixes.
 */
export function formatWGS84Dms(lat: number, lon: number): string {
  const context = 'format_wgs84_dms'
  const safeLat = validateNumeric(lat, 'latitude', context)
  const safeLon = validateNumeric(lon, 'longitude', context)

  validateWGS84Range(safeLat, safeLon, context)

  return `${formatDmsCoordinate(safeLat, 'lat')}, ${formatDmsCoordinate(safeLon, 'lon')}`
}

/**
 * Formats the operator coordinate bar with both WGS84 and TM65 values.
 *
 * This is a live-display helper that tracks the cursor, which routinely moves out to
 * sea, so it never throws on an offshore point: the Irish Grid segment falls back to an
 * explicit "Outside Ireland" label rather than a fabricated grid reference.
 */
export function formatMapCoordinateBar(
  lat: number,
  lon: number,
  mode: CoordinateDisplayMode = 'wgs84_first',
): string {
  let wgs84: string
  try {
    wgs84 = formatWGS84Degrees(lat, lon)
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) {
      return '—'
    }
    throw error
  }

  const tm65 = isWithinIreland(lat, lon)
    ? formatIrishGridReference(...wgs84ToTM65(lat, lon))
    : 'Outside Ireland'
  return mode === 'tm65_first' ? `${tm65}  |  ${wgs84}` : `${wgs84}  |  ${tm65}`
}

function formatDmsCoordinate(value: number, axis: 'lat' | 'lon'): string {
  const direction = axis === 'lat'
    ? value >= 0 ? 'N' : 'S'
    : value >= 0 ? 'E' : 'W'
  const totalSeconds = Math.round(Math.abs(value) * 3_600_000) / 1_000
  const degrees = Math.floor(totalSeconds / 3_600)
  const remainingSeconds = totalSeconds - degrees * 3_600
  const minutes = Math.floor(remainingSeconds / 60)
  const seconds = remainingSeconds - minutes * 60

  return `${degrees}°${minutes.toString().padStart(2, '0')}'${seconds
    .toFixed(3)
    .padStart(6, '0')}"${direction}`
}

function findIrishGridLetterPosition(letter: string): { easting: number; northing: number } | null {
  for (let row = 0; row < IRISH_GRID_ROWS.length; row += 1) {
    const letters = IRISH_GRID_ROWS[row]!
    const col = letters.indexOf(letter)
    if (col === -1) {
      continue
    }

    return {
      easting: col * IRISH_GRID_SIZE,
      northing: (IRISH_GRID_DIM - 1 - row) * IRISH_GRID_SIZE,
    }
  }

  return null
}
