import { describe, expect, it } from 'vitest'

import {
  calculateSectorArcLength,
  formatBearingDegrees,
  formatDistance,
  geodesicBearing,
  geodesicBearingEndpoint,
  geodesicCirclePoints,
  geodesicDistance,
  geodesicPolygonArea,
  geodesicSectorPoints,
  MAX_GEODESIC_DISTANCE_M,
  MAX_GEODESIC_SEGMENTS,
  magneticToTrue,
  trueToMagnetic,
} from '../../src/features/drawings/drawing-math'

describe('drawing geodesic math', () => {
  // Python GeographicLib 2.1, Geodesic.WGS84.Direct(lat, lon, azi, metres).
  // Invert the fixed coordinates, never the product's own endpoint.
  it.each([
    [-9.744, 51.999, 90, 5000, -9.671198145687868, 51.998977503323104],
    [-9.744, 51.999, 90, 20000, -9.452794042437956, 51.998640054788524],
    [-7.5, 53, 0, 5000, -7.5, 53.04492900167662],
    [-7.5, 53, 90, 5000, -7.425525696225213, 52.999976679874834],
    [-7.5, 53, 0, 20000, -7.5, 53.179713959073126],
    [-7.5, 53, 90, 20000, -7.202104389978725, 52.9996268797802],
    [179.99, -34, 121, 20000, -179.82423328949264, -34.09272366901783],
  ] as const)('checks WGS84 at %d, %d on %d° for %d m', (lon, lat, bearing, metres, x, y) => {
    const [east, north] = geodesicBearingEndpoint(lon, lat, bearing, metres)
    expect(east).toBeCloseTo(x, 8)
    expect(north).toBeCloseTo(y, 8)
    expect(geodesicDistance(lon, lat, x, y)).toBeCloseTo(metres, 3)
    expect(geodesicBearing(lon, lat, x, y)).toBeCloseTo(bearing, 7)
  })

  it('uses the WGS84 shortest path near antipodes and recognises equivalent positions', () => {
    // Python GeographicLib 2.1 Inverse(0, 0, 0.001, 179.999).
    expect(geodesicDistance(0, 0, 179.999, 0.001)).toBeCloseTo(20003820.79219665, 3)
    expect(geodesicBearing(0, 0, 179.999, 0.001)).toBeCloseTo(0.09486171375751155, 7)
    expect(geodesicBearing(-180, 51, 180, 51)).toBeNull()
    expect(geodesicBearing(0, 90, 12, 90)).toBeNull()
  })

  it('plots WGS84 ring vertices and a sector crossing north in clockwise order', () => {
    const ring = geodesicCirclePoints(-9.744, 51.999, 5000, 4)
    const sector = geodesicSectorPoints(-9.744, 51.999, 270, 90, 5000, 2)
    const north = [-9.744, expect.closeTo(52.04393664605519, 8)]
    const east = [expect.closeTo(-9.671198145687868, 8), expect.closeTo(51.998977503323104, 8)]
    const west = [expect.closeTo(-9.816801854312132, 8), expect.closeTo(51.998977503323104, 8)]
    expect(ring).toEqual([north, east, expect.any(Array), west, north])
    expect(sector).toEqual([[-9.744, 51.999], west, north, east, [-9.744, 51.999]])
  })

  it('displays north as zero at both drawing and Measure precision', () => {
    expect(formatBearingDegrees(360)).toBe('0.0')
    expect(formatBearingDegrees(359.99)).toBe('0.0')
    expect(formatBearingDegrees(359.9, 0)).toBe('0')
    expect(formatBearingDegrees(359.9)).toBe('359.9')
  })

  it('uses the NOAA east-positive convention and wraps across north', () => {
    expect(magneticToTrue(90, -2.162)).toBeCloseTo(87.838, 5)
    expect(trueToMagnetic(87.838, -2.162)).toBeCloseTo(90, 5)
    expect(magneticToTrue(0, -2.162)).toBeCloseTo(357.838, 5)
    expect(trueToMagnetic(0, -2.162)).toBeCloseTo(2.162, 5)
    expect(magneticToTrue(359, 2)).toBe(1)
    expect(trueToMagnetic(1, 2)).toBe(359)
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.001, 360.001])(
    'rejects unsafe public bearing conversion input: %s',
    (bearing) => {
      expect(() => magneticToTrue(bearing, -2)).toThrow(RangeError)
      expect(() => trueToMagnetic(bearing, -2)).toThrow(RangeError)
    },
  )

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -180.001, 180.001])(
    'rejects invalid declination: %s',
    (declination) => {
      expect(() => magneticToTrue(0, declination)).toThrow(RangeError)
      expect(() => trueToMagnetic(0, declination)).toThrow(RangeError)
    },
  )

  it('computes a near-1km northward endpoint correctly', () => {
    const [lon, lat] = geodesicBearingEndpoint(-9.744, 51.999, 0, 1000)
    expect(lon).toBeCloseTo(-9.744, 2)
    expect(geodesicDistance(-9.744, 51.999, lon, lat)).toBeCloseTo(1000, -1)
  })

  it('computes bearings in the expected quadrant', () => {
    expect(geodesicBearing(-9.744, 51.999, -9.734, 52.009)).toBeGreaterThan(0)
    expect(geodesicBearing(-9.744, 51.999, -9.734, 52.009)).toBeLessThan(90)
  })

  it('creates geodesic circle points at the target radius', () => {
    const points = geodesicCirclePoints(-9.744, 51.999, 1000, 16)
    expect(points).toHaveLength(17)
    expect(geodesicDistance(-9.744, 51.999, points[4][0], points[4][1])).toBeCloseTo(1000, -1)
  })

  it('calculates sector arc length including wrap-around edge cases', () => {
    expect(calculateSectorArcLength(350, 10)).toBe(20)
    expect(calculateSectorArcLength(45, 45)).toBe(0)
    expect(calculateSectorArcLength(0, 360)).toBe(360)
  })

  it('creates sector polygons that start and end at the center', () => {
    const points = geodesicSectorPoints(-9.744, 51.999, 0, 90, 1000, 8)
    expect(points[0]).toEqual([-9.744, 51.999])
    expect(points.at(-1)).toEqual([-9.744, 51.999])
  })

  it('formats distances cleanly for labels', () => {
    expect(formatDistance(250)).toBe('250 m')
    expect(formatDistance(1250)).toBe('1.25 km')
  })

  it('rejects distances beyond the physically meaningful WGS84 half-circumference', () => {
    const oversizedDistance = MAX_GEODESIC_DISTANCE_M + 1

    expect(() => geodesicBearingEndpoint(-9.744, 51.999, 0, oversizedDistance)).toThrow(RangeError)
    expect(() => geodesicCirclePoints(-9.744, 51.999, oversizedDistance)).toThrow(RangeError)
    expect(() => geodesicSectorPoints(-9.744, 51.999, 0, 90, oversizedDistance)).toThrow(RangeError)
    expect(() => formatDistance(oversizedDistance)).toThrow(RangeError)
  })

  it('calculates small polygon areas correctly across the antimeridian', () => {
    const area = geodesicPolygonArea([
      [179.9, 10],
      [-179.9, 10],
      [-179.9, 10.1],
      [179.9, 10.1],
    ])

    expect(area).toBeGreaterThan(0)
    expect(area).toBeLessThan(300_000_000)
  })
})

describe('drawing-math adversarial safety guards (DON-167 / B2 sweep)', () => {
  // DON-169 — geodesicSectorPoints / geodesicCirclePoints must reject non-positive radius.
  // A negative radiusM mirrors the entire sector across the origin (~10 km displacement)
  // with no visual indication, sending a team in the wrong direction.
  describe('DON-169: non-positive radius guards', () => {
    it('throws when geodesicSectorPoints is given a negative radius', () => {
      expect(() => geodesicSectorPoints(-9.5, 52.0, 30, 60, -5000, 36)).toThrow(RangeError)
    })

    it('throws when geodesicSectorPoints is given a zero radius', () => {
      expect(() => geodesicSectorPoints(-9.5, 52.0, 30, 60, 0, 36)).toThrow(RangeError)
    })

    it('throws when geodesicCirclePoints is given a negative radius', () => {
      expect(() => geodesicCirclePoints(-9.5, 52.0, -1000, 64)).toThrow(RangeError)
    })

    it('throws when geodesicCirclePoints is given a zero radius', () => {
      expect(() => geodesicCirclePoints(-9.5, 52.0, 0, 64)).toThrow(RangeError)
    })

    it('still produces a valid sector for a positive radius after the guard', () => {
      const points = geodesicSectorPoints(-9.5, 52.0, 30, 60, 5000, 36)
      // 36 arc points (index 0..36 = 37) + leading center + trailing center close = 39
      expect(points).toHaveLength(39)
      expect(points[0]).toEqual([-9.5, 52.0])
      expect(points.at(-1)).toEqual([-9.5, 52.0])
      for (const [lon, lat] of points) {
        expect(lon).toBeGreaterThan(-10.7)
        expect(lon).toBeLessThan(-5.9)
        expect(lat).toBeGreaterThan(51.3)
        expect(lat).toBeLessThan(55.5)
      }
    })
  })

  // DON-170 — calculateSectorArcLength(360, 0) must return 360, not 0.
  // 360→0 is a natural way to express a full search circle; returning 0 makes the
  // entire search area silently invisible on the map.
  describe('DON-170: full-circle arc length boundary', () => {
    it('returns 360 for a (360, 0) full circle (regression)', () => {
      expect(calculateSectorArcLength(360, 0)).toBe(360)
    })

    it('returns 360 for a (0, 360) full circle', () => {
      expect(calculateSectorArcLength(0, 360)).toBe(360)
    })

    it('treats (360, 360) as a zero-arc (consistent with (0, 0)), not a full circle', () => {
      // Both normalise to 0 with a raw difference of 0 — a zero-length sweep.
      // A full circle is expressed as 0→360 or 360→0, never 360→360.
      expect(calculateSectorArcLength(360, 360)).toBe(0)
    })

    it('returns 0 for a genuine zero-arc (0, 0)', () => {
      expect(calculateSectorArcLength(0, 0)).toBe(0)
    })

    it('returns 0 for a genuine zero-arc (45, 45)', () => {
      expect(calculateSectorArcLength(45, 45)).toBe(0)
    })

    it('handles the normal half-circle case (90, 270)', () => {
      expect(calculateSectorArcLength(90, 270)).toBe(180)
    })

    it('handles the wrapping half-circle case (270, 90)', () => {
      expect(calculateSectorArcLength(270, 90)).toBe(180)
    })

    it('produces a non-degenerate full-circle polygon when start=360, end=0', () => {
      const points = geodesicSectorPoints(-9.5, 52.0, 360, 0, 5000, 36)
      const area = geodesicPolygonArea(points)
      expect(area).toBeGreaterThan(0)
    })
  })

  // DON-173 — geodesicBearingEndpoint must reject a negative distance.
  // A negative distance reflects the endpoint to the opposite side of the origin.
  describe('DON-173: negative distance guard on geodesicBearingEndpoint', () => {
    it('throws on a clearly negative distance', () => {
      expect(() => geodesicBearingEndpoint(-8.0, 53.0, 0, -1000)).toThrow(RangeError)
    })

    it('throws on a small negative distance', () => {
      expect(() => geodesicBearingEndpoint(-8.0, 53.0, 0, -0.001)).toThrow(RangeError)
    })

    it('returns the origin for a zero distance', () => {
      const [lon, lat] = geodesicBearingEndpoint(-8.0, 53.0, 0, 0)
      expect(lon).toBeCloseTo(-8.0, 9)
      expect(lat).toBeCloseTo(53.0, 9)
    })

    it('places a positive-distance endpoint north of the origin', () => {
      const [, lat] = geodesicBearingEndpoint(-8.0, 53.0, 0, 1000)
      expect(lat).toBeGreaterThan(53.0)
      expect(lat).toBeCloseTo(53.009, 2)
    })
  })

  // DON-174 — geodesicBearing must return null when origin == destination.
  // The bearing is genuinely undefined for a zero-length vector; returning 0 (north)
  // misrepresents a stationary device as heading north.
  describe('DON-174: degenerate bearing returns null', () => {
    it('returns null when origin and destination are identical', () => {
      expect(geodesicBearing(-8.0, 53.0, -8.0, 53.0)).toBeNull()
    })

    it('returns a valid bearing for a nearby distinct point', () => {
      const bearing = geodesicBearing(-8.0, 53.0, -8.0001, 53.0)
      expect(bearing).not.toBeNull()
      expect(bearing).toBeGreaterThanOrEqual(0)
      expect(bearing).toBeLessThan(360)
    })
  })

  describe('GEO-002: public geometry boundaries reject unsafe numeric input', () => {
    it.each([
      ['NaN longitude', Number.NaN, 52],
      ['infinite longitude', Number.POSITIVE_INFINITY, 52],
      ['longitude below WGS84 range', -180.001, 52],
      ['longitude above WGS84 range', 180.001, 52],
      ['NaN latitude', -9.5, Number.NaN],
      ['infinite latitude', -9.5, Number.NEGATIVE_INFINITY],
      ['latitude below WGS84 range', -9.5, -90.001],
      ['latitude above WGS84 range', -9.5, 90.001],
    ])('rejects %s at the geodesic bearing boundary', (_label, lon, lat) => {
      expect(() => geodesicBearing(lon, lat, -9.4, 52.1)).toThrow(RangeError)
      expect(() => geodesicDistance(lon, lat, -9.4, 52.1)).toThrow(RangeError)
      expect(() => geodesicBearingEndpoint(lon, lat, 90, 1_000)).toThrow(RangeError)
      expect(() => geodesicCirclePoints(lon, lat, 1_000)).toThrow(RangeError)
      expect(() => geodesicSectorPoints(lon, lat, 0, 90, 1_000)).toThrow(RangeError)
    })

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.001, 360.001])(
      'rejects invalid destination bearings: %s',
      (bearing) => {
        expect(() => geodesicBearingEndpoint(-9.5, 52, bearing, 1_000)).toThrow(RangeError)
      },
    )

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.001])(
      'rejects invalid endpoint distances: %s',
      (distanceM) => {
        expect(() => geodesicBearingEndpoint(-9.5, 52, 90, distanceM)).toThrow(RangeError)
      },
    )

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1])(
      'rejects invalid circle radii: %s',
      (radiusM) => {
        expect(() => geodesicCirclePoints(-9.5, 52, radiusM)).toThrow(RangeError)
        expect(() => geodesicSectorPoints(-9.5, 52, 0, 90, radiusM)).toThrow(RangeError)
      },
    )

    it.each([
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
      1.5,
      MAX_GEODESIC_SEGMENTS + 1,
    ])('rejects invalid circle segment counts: %s', (segments) => {
      expect(() => geodesicCirclePoints(-9.5, 52, 1_000, segments)).toThrow(RangeError)
      expect(() => geodesicSectorPoints(-9.5, 52, 0, 90, 1_000, segments)).toThrow(RangeError)
    })

    it('retains the documented zero-distance endpoint behavior', () => {
      expect(geodesicBearingEndpoint(-9.5, 52, 90, 0)).toEqual([-9.5, 52])
    })

    it('does not let segments=Infinity hang the main test runner', async () => {
      const result = await runInfinityProbe()

      expect(result.timedOut).toBe(false)
      expect(result.exitCode).toBe(0)
      expect(result.signal).toBeNull()
    })
  })
})

async function runInfinityProbe(): Promise<{
  readonly timedOut: boolean
  readonly exitCode: number | null
  readonly signal: string | null
}> {
  const { spawn } = await import('node:child_process')
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `
        const module = await import('./src/features/drawings/drawing-math.ts')
        try {
          module.geodesicCirclePoints(-9.5, 52, 1_000, Number.POSITIVE_INFINITY)
          process.exitCode = 1
        } catch (error) {
          process.exitCode = error instanceof RangeError ? 0 : 2
        }
      `,
    ],
    { cwd: process.cwd(), stdio: 'ignore' },
  )

  return new Promise((resolve) => {
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, 3_000)

    child.once('exit', (exitCode, signal) => {
      clearTimeout(timeout)
      resolve({ timedOut, exitCode, signal })
    })
  })
}
