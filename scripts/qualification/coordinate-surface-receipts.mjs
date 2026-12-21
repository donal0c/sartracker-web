import { canonicalJson } from './control-plane.mjs'

// Standard WMM2025 from the BGS calculator and NOAA's offline reference code.
export const BEARING_FIXTURE = { origin: [-9.5044, 52.0599], observationDate: '2026-12-04', degreesEast: -2.162 }

/** Independent Vincenty inverse for the local probe lines. Fail closed if convergence fails. */
function lineFacts(geometry) {
  if (geometry?.type !== 'LineString' || geometry.coordinates?.length !== 2) throw new Error('Coordinate probe must retain one exact two-point bearing line.')
  for (const point of geometry.coordinates) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)
        || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 90) throw new Error('Coordinate probe retained an unsafe coordinate.')
  }
  const [[lon1, lat1], [lon2, lat2]] = geometry.coordinates.map(point => point.map(value => value * Math.PI / 180))
  const f = 1 / 298.257223563
  const b = 6378137 * (1 - f)
  const u1 = Math.atan((1 - f) * Math.tan(lat1))
  const u2 = Math.atan((1 - f) * Math.tan(lat2))
  const [s1, s2, c1, c2] = [Math.sin(u1), Math.sin(u2), Math.cos(u1), Math.cos(u2)]
  const delta = lon2 - lon1
  let lambda = delta
  for (let iteration = 0; iteration < 32; iteration++) {
    const east = c2 * Math.sin(lambda)
    const north = c1 * s2 - s1 * c2 * Math.cos(lambda)
    const sinSigma = Math.hypot(east, north)
    if (sinSigma === 0) throw new Error('Coordinate probe requires distinct points.')
    const cosSigma = s1 * s2 + c1 * c2 * Math.cos(lambda)
    const sigma = Math.atan2(sinSigma, cosSigma)
    const sinAlpha = c1 * east / sinSigma
    const cosSqAlpha = Math.max(0, 1 - sinAlpha ** 2)
    const mid = cosSqAlpha === 0 ? 0 : cosSigma - 2 * s1 * s2 / cosSqAlpha
    const C = f / 16 * cosSqAlpha * (4 + f * (4 - 3 * cosSqAlpha))
    const next = delta + (1 - C) * f * sinAlpha * (sigma + C * sinSigma
      * (mid + C * cosSigma * (2 * mid ** 2 - 1)))
    if (Math.abs(next - lambda) < 1e-13) {
      const uSq = cosSqAlpha * (6378137 ** 2 - b ** 2) / b ** 2
      const A = 1 + uSq / 16384 * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)))
      const B = uSq / 1024 * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)))
      const correction = B * sinSigma * (mid + B / 4 * (cosSigma * (2 * mid ** 2 - 1)
        - B / 6 * mid * (4 * sinSigma ** 2 - 3) * (4 * mid ** 2 - 3)))
      return { metres: b * A * (sigma - correction), degrees: (Math.atan2(east, north) * 180 / Math.PI + 360) % 360 }
    }
    lambda = next
  }
  throw new Error('Independent WGS84 inverse did not converge.')
}

/** Verify actual UI text and persisted/rendered line against fixed production golden vectors and independent math. */
export function validateCoordinateSurface(facts) {
  if (!Array.isArray(facts?.conversions) || facts.conversions.length !== 3) throw new Error('Coordinate conversion inventory is incomplete.')
  const [dd, grid, dms] = facts.conversions
  if (dd.mode !== 'dd' || canonicalJson(dd.input) !== canonicalJson(['52.179337', '-9.464944']) || dd.grid !== 'Q 99842 04015'
      || grid.mode !== 'ig' || canonicalJson(grid.input) !== canonicalJson(['Q 99842 04015'])
      || dms.mode !== 'dms' || canonicalJson(dms.input) !== canonicalJson(['52°10\'45.613"N', '9°27\'53.798"W']) || dms.grid !== dd.grid) throw new Error('Coordinate golden vector differs.')
  const reverse = grid.dd?.split(',').map(value => Number(value.trim()))
  if (reverse?.length !== 2 || !reverse.every(Number.isFinite)
      || Math.abs(reverse[0] - 52.179337) > 0.00001 || Math.abs(reverse[1] + 9.464944) > 0.00001) throw new Error('Reverse grid conversion differs from the golden reference.')
  if (!Array.isArray(facts.rejected) || canonicalJson(facts.rejected.map(row => row.input)) !== canonicalJson(['NaN', 'Infinity', '91', '-91'])
      || facts.rejected.some(row => row.goToDisabled !== true || typeof row.error !== 'string' || row.error.length === 0)) throw new Error('Unsafe coordinate rejection was not visibly established.')
  const line = lineFacts(facts.geometry)
  if (facts.geometry.coordinates[0].some((value, index) => Math.abs(value - BEARING_FIXTURE.origin[index]) > 0.0001)
    || Math.abs(line.metres - 2000) > 0.1 || Math.abs(line.degrees - (90 + BEARING_FIXTURE.degreesEast)) > 0.001) {
    throw new Error('Persisted bearing geometry differs from independent distance/bearing oracle.')
  }
  const { declination, inputBearing, inputBearingType } = facts.bearingMetadata ?? {}
  if (inputBearing !== 90 || inputBearingType !== 'magnetic' || declination?.model !== 'WMM2025'
    || declination.observationDate !== BEARING_FIXTURE.observationDate || !Number.isFinite(declination.degreesEast)
    || Math.abs(declination.degreesEast - BEARING_FIXTURE.degreesEast) > 0.001) {
    throw new Error('Persisted bearing input or model evidence differs.')
  }
  const conversion = /^True (\d{1,3}\.\d)° \/ Magnetic (\d{1,3}\.\d)° \((WMM\d{4}), (\d{4}-\d{2}-\d{2}), (\d{1,3}\.\d{3})° (east|west)\)$/u
    .exec(facts.conversionLabel)
  const displayedCorrection = conversion ? Number(conversion[5]) * (conversion[6] === 'west' ? -1 : 1) : NaN
  // Compare the displayed values at their printed precision. The checks above
  // independently constrain the persisted model and the plotted true bearing.
  if (!conversion || Math.abs(Number(conversion[1]) - line.degrees) > 0.0500000001
    || Number(conversion[2]) !== inputBearing || conversion[3] !== declination.model
    || conversion[4] !== declination.observationDate
    || Math.abs(displayedCorrection - declination.degreesEast) > 0.0005000001) {
    throw new Error('Displayed bearing or model evidence differs from the saved conversion.')
  }
  if (typeof facts.drawingId !== 'string' || !facts.drawingId || facts.persistedDrawingId !== facts.drawingId
      || typeof facts.sourceId !== 'string' || !facts.sourceId
      || canonicalJson(facts.renderedGeometry) !== canonicalJson(facts.geometry)) throw new Error('Rendered bearing feature differs from persisted identity or geometry.')
  const measurement = lineFacts({ type: 'LineString', coordinates: facts.measurement?.coordinates })
  const display = /^(\d+(?:\.\d+)?)\s*(km|m)\s+True\s+(\d+(?:\.\d+)?)°$/u.exec(facts.measurement?.text?.trim() ?? '')
  if (facts.measurement?.count !== '1' || !display
      || Math.abs(Number(display[1]) * (display[2] === 'km' ? 1000 : 1) - measurement.metres) > (display[2] === 'km' ? 5.1 : 0.6)
      || Number(display[3]) >= 360
      || Math.abs(((Number(display[3]) - measurement.degrees + 540) % 360) - 180) > 0.51) throw new Error('Measurement distance/bearing differs from retained map coordinates and display rounding.')
  return Object.freeze({ status: 'PASS', line, releaseEligible: false,
    scope: 'packaged golden converter, invalid input, bearing persistence/render and measurement; exhaustive numerical corpus remains source-tier' })
}
