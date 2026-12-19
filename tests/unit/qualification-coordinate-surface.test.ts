import { describe, expect, it } from 'vitest'
import { BEARING_FIXTURE, validateCoordinateSurface } from '../../scripts/qualification/coordinate-surface-receipts.mjs'
import { measurementReadoutText } from '../../scripts/qualification/coordinate-surface-probe.mjs'

/** Independent local-radius endpoint at 2 km on the BGS-derived true bearing. */
function facts(degreesEast = BEARING_FIXTURE.degreesEast) {
  const rad = Math.PI / 180; const start = [...BEARING_FIXTURE.origin]; const theta = (90 + degreesEast) * rad
  const equatorial = 6378137; const polar = 6356752.314245179
  const radius = Math.sqrt(((equatorial ** 2 * Math.cos(start[1] * rad)) ** 2 + (polar ** 2 * Math.sin(start[1] * rad)) ** 2)
    / ((equatorial * Math.cos(start[1] * rad)) ** 2 + (polar * Math.sin(start[1] * rad)) ** 2))
  const delta = 2000 / radius
  const lat = Math.asin(Math.sin(start[1] * rad) * Math.cos(delta) + Math.cos(start[1] * rad) * Math.sin(delta) * Math.cos(theta))
  const lon = start[0] * rad + Math.atan2(Math.sin(theta) * Math.sin(delta) * Math.cos(start[1] * rad), Math.cos(delta) - Math.sin(start[1] * rad) * Math.sin(lat))
  return { conversions: [
    { mode: 'dd', input: ['52.179337', '-9.464944'], grid: 'Q 99842 04015' },
    { mode: 'ig', input: ['Q 99842 04015'], dd: '52.179336, -9.464945' },
    { mode: 'dms', input: ['52°10\'45.613"N', '9°27\'53.798"W'], grid: 'Q 99842 04015' },
  ], rejected: ['NaN', 'Infinity', '91', '-91'].map(input => ({ input, goToDisabled: true, error: 'Latitude must be valid.' })),
  conversionLabel: 'True 87.8° / Magnetic 90.0° (WMM2025, 2026-12-04, 2.162° west)', geometry: { type: 'LineString', coordinates: [start, [lon / rad, lat / rad]] },
  bearingMetadata: { inputBearing: 90, inputBearingType: 'magnetic',
    declination: { model: 'WMM2025', observationDate: '2026-12-04', degreesEast } },
  renderedGeometry: { type: 'LineString', coordinates: [start, [lon / rad, lat / rad]] },
  sourceId: 'drawings', drawingId: 'bearing-id', persistedDrawingId: 'bearing-id', measurement: { count: '1', text: '2.00 km True 88°', coordinates: [start, [lon / rad, lat / rad]] } }
}
describe('packaged coordinate operator surface oracle', () => {
  it('checks golden grid vectors, magnetic sign and independent geometry math', () => {
    expect(validateCoordinateSurface(facts()).status).toBe('PASS')
  })
  it('allows the visible correction to round differently within the independent model tolerance', () => {
    const value = facts(-2.1626)
    value.conversionLabel = 'True 87.8° / Magnetic 90.0° (WMM2025, 2026-12-04, 2.163° west)'
    expect(validateCoordinateSurface(value).status).toBe('PASS')
  })
  it('rejects wrong datum output, declination sign, geometry, rendered identity and unsafe input acceptance', () => {
    const mutations = [
      (value) => { value.conversions[0].grid = 'Q 00000 00000' },
      (value) => { value.conversionLabel = 'True 94.5° / Magnetic 90.0°' },
      (value) => { value.conversionLabel = 'True 87.8° / Magnetic 90.0° (WMM2025, 2026-12-04, 2.162° east)' },
      (value) => { value.conversionLabel = 'True 87.9° / Magnetic 90.0° (WMM2025, 2026-12-04, 2.162° west)' },
      (value) => { value.conversionLabel = 'True 87.8° / Magnetic 90.0° (WMM2025, 2026-12-04, 2.161° west)' },
      (value) => { value.conversionLabel = 'True 87.8° / Magnetic 90.1° (WMM2025, 2026-12-04, 2.162° west)' },
      (value) => { value.conversionLabel = 'True 87.8° / Magnetic 90.0° (WMM2025, 2026-12-05, 2.162° west)' },
      (value) => { value.bearingMetadata.declination.degreesEast = 2.162 },
      (value) => { value.geometry.coordinates[1] = [-8, 51] },
      (value) => { value.renderedGeometry.coordinates[1] = [-8, 51] },
      (value) => { value.rejected[0].goToDisabled = false },
      (value) => { value.drawingId = 'another' },
      (value) => { value.measurement.text = '3.00 km True 88°' },
      (value) => { value.measurement.text = '2.00 km 88°' },
      (value) => { value.measurement.text = '2.00 km Magnetic 88°' },
      (value) => { value.measurement.text = '2.00 km True 90°' },
      (value) => { value.measurement.text = '2.00 km True 448°' },
    ]
    for (const mutate of mutations) { const value = facts(); mutate(value); expect(() => validateCoordinateSurface(value)).toThrow() }
  })
  it('reads the single #1 measurement readout from the numbered Measure list, not its Remove control [DON-407]', () => {
    expect(() => validateCoordinateSurface({ ...facts(), measurement: { ...facts().measurement, text: '#1 2.00 km True 88°\n\nRemove' } })).toThrow()
    expect(measurementReadoutText(['#1 2.00 km True 88°'])).toBe('2.00 km True 88°')
    expect(validateCoordinateSurface({ ...facts(), measurement: { ...facts().measurement, text: measurementReadoutText(['#1 2.00 km True 88°']) } }).status).toBe('PASS')
  })
  it('passes anything other than exactly one #1 readout through unchanged, so the oracle still rejects it [DON-407]', () => {
    for (const rows of [['#2 2.00 km True 88°'], ['#1 2.00 km True 88°', '#2 1.00 km True 10°'], [], ['2.00 km True 88° Remove']]) {
      const text = measurementReadoutText(rows)
      expect(() => validateCoordinateSurface({ ...facts(), measurement: { ...facts().measurement, text } })).toThrow()
    }
  })
})
