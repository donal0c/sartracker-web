import { IRISH_DISPLAY_BOUNDS, tm65ToWgs84, wgs84ToTM65 } from '../../lib/coordinates'
import type { OfflineMapCoverageBounds } from './offline-map-coverage'

type Point = [number, number]
export type GridLine = { axis: 'E' | 'N'; km: number; label: string; points: Point[] }

/** Build only the visible kilometre lattice. Each vertex is a real TM65 intersection, never an ITM offset. */
export function gridLines(view: OfflineMapCoverageBounds): GridLine[] {
  const { west, east, north, south } = view
  if (![west, east, north, south].every(Number.isFinite) || west < -180 || east > 180
    || south < -90 || north > 90 || west >= east || south >= north) throw new RangeError('Invalid Irish Grid map bounds')
  const corners: Point[] = []
  for (const bounds of IRISH_DISPLAY_BOUNDS) {
    const left = Math.max(bounds.west, west), right = Math.min(bounds.east, east)
    const bottom = Math.max(bounds.south, south), top = Math.min(bounds.north, north)
    if (left > right || bottom > top) continue
    for (const lon of [left, right]) {
      for (const lat of [bottom, top]) corners.push(wgs84ToTM65(lat, lon))
    }
  }
  if (!corners.length) return []
  const eastings = corners.map(([e]) => e / 1000)
  const northings = corners.map(([, n]) => n / 1000)
  // Pad for curvature between corners. Limit work for extremely pitched or oversized windows.
  const e0 = Math.floor(Math.min(...eastings)) - 1, e1 = Math.ceil(Math.max(...eastings)) + 1
  const n0 = Math.floor(Math.min(...northings)) - 1, n1 = Math.ceil(Math.max(...northings)) + 1
  if ((e1 - e0) * (n1 - n0) > 12000) throw new RangeError('Zoom in or reduce tilt for the Irish Grid.')
  const rows: (Point | null)[][] = []
  for (let n = n0; n <= n1; n++) {
    const row: (Point | null)[] = []
    for (let e = e0; e <= e1; e++) {
      try {
        const [lat, lon] = tm65ToWgs84(e * 1000, n * 1000)
        row.push([lon, lat])
      } catch (error) {
        // Padding can extend outside the validated envelope. Do not join across it.
        if (!(error instanceof RangeError && /outside Ireland/.test(error.message))) throw error
        row.push(null)
      }
    }
    rows.push(row)
  }
  const lines: GridLine[] = []
  /** Split at clipped nodes so even a line through the Down extension cannot cross an invalid region. */
  function append(axis: GridLine['axis'], km: number, nodes: (Point | null)[]) {
    let points: Point[] = []
    for (const point of [...nodes, null]) {
      if (point) points.push(point)
      else {
        if (points.length > 1) lines.push({axis, km, label: axis + ' ' + String(km).padStart(3, '0'), points})
        points = []
      }
    }
  }
  rows.forEach((row, i) => append('N', n0 + i, row))
  for (let i = 0; i <= e1 - e0; i++) append('E', e0 + i, rows.map(row => row[i]!))
  return lines
}
