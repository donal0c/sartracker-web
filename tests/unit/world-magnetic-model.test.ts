import { describe, expect, it } from 'vitest'
import { calculateDrawingDeclination } from '../../src/lib/geomagnetism/world-magnetic-model'

describe('offline WMM2025', () => {
  // NOAA WMM2025_TEST_VALUES.txt at zero height above the WGS84 ellipsoid.
  it.each([
    ['2025-01-01', 0, 80, 1.28],
    ['2025-01-01', 120, 0, -0.16],
    ['2025-01-01', -120, -80, 68.78],
    ['2027-07-02', 120, 0, -0.24],
    // WMM2025 cross-checks from NOAA's reference program and the BGS calculator.
    ['2026-12-04', -6.2603, 53.3498, -1.120],
    ['2026-12-04', -9.5044, 52.0599, -2.162],
    ['2029-12-04', -6.2603, 53.3498, -0.531],
  ] as const)('matches reference declination on %s at (%s, %s)', (date, lon, lat, reference) => {
    expect(calculateDrawingDeclination([lon, lat], date)).toMatchObject({
      degreesEast: expect.closeTo(reference, 2), observationDate: date, model: 'WMM2025',
    })
  })

  it.each([
    ['2024-12-31', 'unsupported-date'],
    ['2030-01-01', 'expired'],
    ['2026-02-29', 'missing-date'],
    ['', 'missing-date'],
  ])('explicitly refuses an unavailable magnetic calculation for %s', (date, reason) => {
    expect(calculateDrawingDeclination([-9.5044, 52.0599], date)).toMatchObject({ degreesEast: null, reason })
  })

  it('includes the last valid day and reports a geographic pole as unavailable', () => {
    expect(calculateDrawingDeclination([-9.5044, 52.0599], '2029-12-31').degreesEast).toBeTypeOf('number')
    expect(calculateDrawingDeclination([0, 90], '2026-12-04')).toMatchObject({ degreesEast: null, reason: 'unavailable' })
  })

  it('refuses the weak field inside the active blackout threshold but calculates just above it', () => {
    // NOAA's reference program gives H = 1989.6 nT and 2026.2 nT respectively.
    expect(calculateDrawingDeclination([-150, 83], '2025-01-01')).toMatchObject({ degreesEast: null, reason: 'unavailable' })
    expect(calculateDrawingDeclination([90, 83], '2025-01-01').degreesEast).toBeCloseTo(63.86, 2)
  })
})
