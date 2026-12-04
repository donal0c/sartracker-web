import type { Drawing } from '../../infrastructure/mission-store/tauri-mission-store'
import { calculateDrawingDeclination, type DrawingDeclination } from '../../lib/geomagnetism/world-magnetic-model'
import { formatBearingDegrees, formatDistance, magneticToTrue, trueToMagnetic, type LonLat } from './drawing-math'
import type { BearingInputType, DrawingMetadata } from './drawing-types'

const unavailableReasons = {
  'missing-date': 'Enter the observation date.',
  'unsupported-date': 'WMM2025 starts on 1 January 2025.',
  expired: 'WMM2025 expires on 31 December 2029.',
  unavailable: 'Magnetic declination cannot be calculated at this origin.',
}

/** Resolves the values shared by the conversion readout and saved geometry. */
export function resolveDrawingBearings(
  origin: LonLat,
  observationDate: string,
  inputBearingType: BearingInputType,
  inputBearing: number,
) {
  const declination = calculateDrawingDeclination(origin, observationDate)
  const degreesEast = declination.degreesEast
  return {
    declination,
    trueBearing: inputBearingType === 'true' ? inputBearing
      : degreesEast === null ? null : magneticToTrue(inputBearing, degreesEast),
    magneticBearing: degreesEast === null ? null
      : inputBearingType === 'magnetic' ? inputBearing : trueToMagnetic(inputBearing, degreesEast),
  }
}

/** Presents the applied model or the reason magnetic conversion is unavailable. */
export function describeDeclination(declination: DrawingDeclination): string {
  if (declination.degreesEast === null) {
    return `Magnetic conversion unavailable. ${unavailableReasons[declination.reason]}`
  }
  const direction = declination.degreesEast < 0 ? 'west' : declination.degreesEast > 0 ? 'east' : ''
  return `${declination.model}, ${declination.observationDate}, ${Math.abs(declination.degreesEast).toFixed(3)}° ${direction}`.trim()
}

/** Formats bearings for the map and persisted label, omitting unavailable magnetic bearings. */
export function formatDrawingBearingLabel(distance: number, trueBearing: number, magneticBearing: number | null): string {
  const label = `${formatDistance(distance)} @ ${formatBearingDegrees(trueBearing)}°T`
  return magneticBearing === null ? label : `${label} / ${formatBearingDegrees(magneticBearing)}°M`
}

/** Reads old bearing metadata as evidence only when its input fields are usable. */
export function readBearingLineInput(metadata: DrawingMetadata | null) {
  if (metadata?.kind !== 'bearing_line' || !isBearing(metadata.inputBearing)
    || (metadata.inputBearingType !== 'magnetic' && metadata.inputBearingType !== 'true')
    || !Array.isArray(metadata.origin) || metadata.origin.length !== 2
    || !Number.isFinite(metadata.origin[0]) || Math.abs(metadata.origin[0]) > 180
    || !Number.isFinite(metadata.origin[1]) || Math.abs(metadata.origin[1]) > 90) return null
  return metadata
}

/** Reads persisted model evidence without recomputing it or assigning a date to old records. */
export function readRecordedDeclination(type: Drawing['type'], metadata: DrawingMetadata | null): DrawingDeclination | null {
  if (metadata?.kind !== type || (metadata.kind !== 'line' && metadata.kind !== 'bearing_line')) return null
  if (metadata.kind === 'bearing_line' && readBearingLineInput(metadata) === null) return null
  const declination = metadata.declination
  if (declination == null || typeof declination.model !== 'string' || !/^WMM\d{4}$/u.test(declination.model)) return null
  if (declination.degreesEast === null) {
    return Object.hasOwn(unavailableReasons, declination.reason) ? declination : null
  }
  return Number.isFinite(declination.degreesEast) && Math.abs(declination.degreesEast) <= 180
    && typeof declination.observationDate === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(declination.observationDate)
    ? declination : null
}

/** Reads bearing metadata separately so a malformed legacy value cannot hide the retained line. */
export function readLineMetadata(drawing: Pick<Drawing, 'metadata_json'>): DrawingMetadata | null {
  try {
    return drawing.metadata_json === null ? null : JSON.parse(drawing.metadata_json) as DrawingMetadata
  } catch {
    return null
  }
}

/** Describes risks in retained drawings without changing their evidence. */
export function getDrawingBearingNotice(
  drawing: Pick<Drawing, 'type' | 'label' | 'metadata_json'>,
  parsedMetadata?: DrawingMetadata | null,
) {
  if (drawing.type !== 'bearing_line' && drawing.type !== 'line') return null
  const metadata = parsedMetadata === undefined ? readLineMetadata(drawing) : parsedMetadata
  const bearingInput = drawing.type === 'bearing_line' ? readBearingLineInput(metadata) : null
  if (drawing.type === 'bearing_line' && bearingInput === null) {
    return { badge: 'Bearing source unknown', detail: 'The original bearing input is unavailable. Check this line before using it.' }
  }
  const recorded = readRecordedDeclination(drawing.type, metadata)
  if (recorded !== null) {
    return recorded.degreesEast === null
      ? { badge: 'Magnetic unavailable', detail: describeDeclination(recorded) }
      : null
  }
  if (bearingInput?.inputBearingType === 'magnetic') {
    return { badge: 'Review plotted line', detail: 'This saved line used a magnetic bearing without a verified correction. Check its position before using it.' }
  }
  if (bearingInput?.inputBearingType === 'true'
    || metadata?.kind === 'line' && isBearing(metadata.trueBearing) && isBearing(metadata.magneticBearing)) {
    return { badge: 'Review magnetic label', detail: 'The saved magnetic label predates a verified correction. The recorded geometry still uses its true bearing.' }
  }
  if (/°\s*M\b/iu.test(drawing.label ?? '')) {
    return { badge: 'Bearing source unknown', detail: 'The saved magnetic label has no usable source. Check this line before using it.' }
  }
  return null
}

/** Checks a recorded clockwise bearing without turning missing values into north. */
function isBearing(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 360
}
