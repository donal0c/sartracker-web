/**
 * Choose stored tracker breadcrumbs for an operator to review. Shared by the
 * desktop worker and the browser harness. Selecting never changes a fix.
 */

export const MAX_REMOVAL_POSITIONS = 200_000
export const MAX_SELECTION_AREAS = 100
export const MAX_SHAPE_POINTS = 200
export const MAX_PICKED_POINTS = 50
const MODES = ['outside_areas', 'inside_areas', 'inside_shape', 'points']
const METRES_PER_DEGREE = 111_320
// About a centimetre: a fix on the drawn line counts as inside the area.
const EDGE_TOLERANCE_DEGREES = 1e-7

/** Reject anything ambiguous before reading a mission. Returns only known fields. */
export function normalizeBreadcrumbSelection(input) {
  const missionId = input?.missionId
  if (typeof missionId !== 'string' || missionId === '' || missionId.length > 200) {
    throw new Error('Choose a mission before selecting breadcrumbs.')
  }
  const { mode } = input
  if (!MODES.includes(mode)) throw new Error('Choose how to select breadcrumbs.')
  const selection = { missionId, mode, deviceIds: null, from: readTime(input.from, 'start'), to: readTime(input.to, 'end') }
  if (selection.from !== null && selection.to !== null && selection.from >= selection.to) {
    throw new Error('The start time must be before the end time.')
  }
  if (input.deviceIds !== undefined && input.deviceIds !== null) {
    if (!Array.isArray(input.deviceIds) || input.deviceIds.length === 0 || input.deviceIds.length > 10_000 ||
      input.deviceIds.some(id => typeof id !== 'string' || id === '' || id.length > 500)) {
      throw new Error('Choose at least one person.')
    }
    selection.deviceIds = [...new Set(input.deviceIds)]
  }
  if (mode === 'outside_areas' || mode === 'inside_areas') {
    const ids = input.areaIds
    if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string' || id === '' || id.length > 200)) {
      throw new Error('Choose at least one search area.')
    }
    selection.areaIds = [...new Set(ids)]
    if (selection.areaIds.length > MAX_SELECTION_AREAS) {
      throw new Error(`Choose up to ${MAX_SELECTION_AREAS} search areas at a time.`)
    }
  } else if (mode === 'inside_shape') {
    if (!Array.isArray(input.shape) || input.shape.length < 3) throw new Error('Click at least three corners around the breadcrumbs.')
    if (input.shape.length > MAX_SHAPE_POINTS) throw new Error(`Use up to ${MAX_SHAPE_POINTS} corners.`)
    input.shape.forEach(assertPoint)
    selection.shape = input.shape.map(([lon, lat]) => [lon, lat])
  } else {
    if (!Array.isArray(input.points) || input.points.length === 0) throw new Error('Click at least one breadcrumb.')
    if (input.points.length > MAX_PICKED_POINTS) throw new Error(`Click up to ${MAX_PICKED_POINTS} breadcrumbs at a time.`)
    selection.points = input.points.map(({ lon, lat, radiusMetres }) => {
      assertPoint([lon, lat])
      if (!Number.isFinite(radiusMetres) || radiusMetres <= 0) throw new Error('The clicked breadcrumb could not be read. Click it again.')
      return { lon, lat, radiusMetres: Math.min(radiusMetres, 50_000) }
    })
  }
  return selection
}

/** Accept only exact instants, never a local wall time. */
function readTime(value, name) {
  if (value === undefined || value === null) return null
  const time = typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/u.test(value) ? Date.parse(value) : NaN
  if (!Number.isFinite(time)) throw new Error(`The ${name} time is not valid.`)
  return time
}

/** Reject unusable coordinates. */
function assertPoint(point) {
  if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
    Math.abs(point[0]) > 180 || Math.abs(point[1]) > 85) throw new Error('A selected map position is not valid.')
}

/** Read one saved area's polygons, refusing anything that could select the wrong side. */
export function readAreaPolygons(geometryJson, name) {
  let geometry
  try { geometry = JSON.parse(geometryJson) } catch { geometry = null }
  const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates]
    : geometry?.type === 'MultiPolygon' ? geometry.coordinates : null
  try {
    if (!Array.isArray(polygons) || polygons.length === 0) throw new Error()
    for (const rings of polygons) {
      if (!Array.isArray(rings) || rings.length === 0) throw new Error()
      for (const ring of rings) {
        if (!Array.isArray(ring) || ring.length < 3) throw new Error()
        ring.forEach(assertPoint)
      }
    }
  } catch { throw new Error(`The outline of ${name} could not be read. Choose another area.`) }
  return polygons
}

/** Screen height at a latitude, in degrees, so edges match the lines drawn on the map. */
function screenY(lat) {
  return Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI
}

/** Build one fast test over every polygon. Edges are inside. Holes are outside. */
function createInsideTest(polygons) {
  const shapes = polygons.map(rings => {
    const projected = rings.map(ring => ring.map(([lon, lat]) => [lon, screenY(lat)]))
    const xs = projected[0].map(p => p[0])
    const ys = projected[0].map(p => p[1])
    return { rings: projected, west: Math.min(...xs) - EDGE_TOLERANCE_DEGREES, east: Math.max(...xs) + EDGE_TOLERANCE_DEGREES,
      south: Math.min(...ys) - EDGE_TOLERANCE_DEGREES, north: Math.max(...ys) + EDGE_TOLERANCE_DEGREES }
  })
  return (lon, lat) => {
    const y = screenY(lat)
    return shapes.some(({ rings, west, east, south, north }) => {
      if (lon < west || lon > east || y < south || y > north) return false
      let inside = false
      for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [ax, ay] = ring[j]
          const [bx, by] = ring[i]
          const length2 = (bx - ax) ** 2 + (by - ay) ** 2
          const t = length2 ? Math.max(0, Math.min(1, ((lon - ax) * (bx - ax) + (y - ay) * (by - ay)) / length2)) : 0
          if (Math.hypot(lon - ax - t * (bx - ax), y - ay - t * (by - ay)) <= EDGE_TOLERANCE_DEGREES) return true
          if ((ay > y) !== (by > y) && lon < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside
        }
      }
      return inside
    })
  }
}

/** Snap each click to its nearest dot, then take every fix on that exact spot. */
function createPointTest(points, rows) {
  const nearest = points.map(point => ({ ...point, scale: Math.cos(point.lat * Math.PI / 180), best: point.radiusMetres, spot: null }))
  for (const { lat, lon } of rows()) {
    for (const point of nearest) {
      const metres = Math.hypot((lon - point.lon) * point.scale, lat - point.lat) * METRES_PER_DEGREE
      if (metres <= point.best && (point.spot === null || metres < point.best)) {
        point.best = metres
        point.spot = `${lon},${lat}`
      }
    }
  }
  const spots = new Set(nearest.map(point => point.spot))
  return (lon, lat) => spots.has(`${lon},${lat}`)
}

/**
 * Yield the selected fixes. `rows` is read twice for clicked dots, so it must
 * return a new pass over the same fixes, already narrowed to people and times.
 */
export function* selectBreadcrumbs(selection, polygons, rows) {
  const matches = selection.mode === 'points' ? createPointTest(selection.points, rows)
    : createInsideTest(selection.mode === 'inside_shape' ? [[selection.shape]] : polygons)
  const wanted = selection.mode !== 'outside_areas'
  for (const row of rows()) if (matches(row.lon, row.lat) === wanted) yield row
}
