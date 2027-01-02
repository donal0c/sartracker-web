/** A stationary tracker normally sends a check-in every twenty minutes. */
export const CHECK_IN_MS = 20 * 60_000
export const LONG_SILENCE_MS = 30 * 60_000
// Selectors use a strict > comparison. Preserve both sides at exactly 20 min.
export const MAX_THINNED_SPACING_MS = CHECK_IN_MS - 1

/**
 * One boundary list per device, shared by live and stored lines. Intersect
 * group observations with selection windows, then union with direct and
 * backfilled windows. A switch of team without loss of scope is continuous.
 */
export function createTrailBoundaries(pauses, outings, participants, events, checkpoints, suspectFixes = []) {
  const common = pauses.map(Date.parse)
  for (const outing of outings) {
    common.push(Date.parse(outing.started_at))
    if (outing.ended_at !== null) common.push(Date.parse(outing.ended_at))
  }
  common.sort((a, b) => a - b)
  const windows = new Map()
  const groups = new Map()
  const add = (map, key, from, to) => {
    if (from >= to) return
    if (!map.has(key)) map.set(key, [])
    map.get(key).push([from, to])
  }
  for (const p of participants) {
    const direct = p.traccar_device_id !== null
    add(direct ? windows : groups, direct ? p.traccar_device_id : p.mission_team_id,
      Date.parse(p.effective_from), p.removed_at === null ? Infinity : Date.parse(p.removed_at))
  }
  for (const row of checkpoints) {
    add(windows, row.traccar_device_id, Date.parse(row.window_from), Date.parse(row.window_to))
  }
  const next = new Map()
  for (const row of [...events].sort((a, b) =>
    b.observed_at.localeCompare(a.observed_at) || b.sequence - a.sequence)) {
    const team = row.mission_team_id
    const device = row.traccar_device_id
    const start = Date.parse(row.observed_at)
    if (!next.has(team)) next.set(team, new Map())
    const until = next.get(team).get(device) ?? Infinity
    next.get(team).set(device, start)
    if (row.change !== 'member') continue
    for (const [from, to] of groups.get(team) ?? []) {
      add(windows, device, Math.max(start, from), Math.min(until, to))
    }
  }
  const byDevice = new Map()
  for (const [id, intervals] of windows) {
    let end = -Infinity
    const cuts = []
    for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
      if (from > end && Number.isFinite(end)) cuts.push(end, from)
      end = Math.max(end, to)
    }
    if (Number.isFinite(end)) cuts.push(end)
    if (cuts.length) byDevice.set(id, [...common, ...cuts].sort((a, b) => a - b))
  }
  const affected = new Set()
  for (const { deviceId, time } of suspectFixes) {
    if (!byDevice.has(deviceId)) byDevice.set(deviceId, [...common])
    // Break on either side of an exact timestamp tie. Without a usable
    // clock we cannot safely join any two fixes for this device.
    byDevice.get(deviceId).push(time ?? NaN, time === null ? NaN : time + 1)
    affected.add(deviceId)
  }
  for (const id of affected) byDevice.get(id).sort((a, b) => a - b)
  // Checkpoint progress often replaces every input record without moving
  // any actual cuts. Only the resulting geometry should expire the line cache.
  return Object.assign(id => byDevice.get(id) ?? common, {
    key: JSON.stringify([common, [...byDevice]]),
  })
}

/** Read the rejected row's clock only to interrupt lines, never to create a fix. */
export function suspectTime(evidence) {
  const value = evidence?.fix_time ?? evidence?.timestamp ?? evidence?.device_time ?? evidence?.server_time
  const time = typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/iu.test(value.trim()) ? Date.parse(value) : NaN
  return Number.isFinite(time) ? time : null
}

/** Compare validated WGS84 fixes without rounding distance or elapsed time. */
function fartherThan(a, b, metres) {
  // The axis sum bounds the shortest route, even across the date line.
  if ((Math.abs(b.lat - a.lat) + Math.abs(b.lon - a.lon)) * 111700 <= metres) return false
  if (metres >= Math.PI * 6_371_008.8) return false
  const radians = Math.PI / 180
  const h = Math.sin((b.lat - a.lat) * radians / 2) ** 2 +
    Math.cos(a.lat * radians) * Math.cos(b.lat * radians) *
    Math.sin((b.lon - a.lon) * radians / 2) ** 2
  return h > Math.sin(metres / (2 * 6_371_008.8)) ** 2
}

/** Missing or invalid accuracy cannot establish that two reports overlap. */
function radius(fix) {
  return Number.isFinite(fix.accuracy) && fix.accuracy > 0 ? fix.accuracy : 0
}

/**
 * Presentation guard, never a rejection or an inferred travel mode [DON-524].
 * Only flag gross excursions (the existing 500 m outlier scale) that would
 * exceed even roughly sonic travel after allowing both reported radii.
 * The floor also protects aircraft and GPS scatter at tied/rounded seconds.
 * Never infer a speed from a server contact or device clock.
 */
export function isGpsJump(a, b, elapsedMs) {
  if (!(elapsedMs >= 0) || a.fix_time_unverified || b.fix_time_unverified ||
      (a.timestamp_source && a.timestamp_source !== 'fix') ||
      (b.timestamp_source && b.timestamp_source !== 'fix')) return false
  return fartherThan(a, b, Math.max(500, 340 * (elapsedMs / 1000) + radius(a) + radius(b)))
}

/**
 * Stream one device in timestamp order. Keep a gap separate from both real
 * runs, including their end points. Never bridge a deliberate boundary.
 * The worker can release every SQLite row as soon as its successor arrives.
 * `removedAt` lists in order the moments at which a fix was taken off the map.
 * Nothing is joined across one, nor to another fix at that same moment, whose
 * order is arbitrary.
 */
export function createTrailPath(rows, boundaries = [], longSilenceMs = LONG_SILENCE_MS, removedAt = []) {
  const parts = []
  const invalidBoundaries = boundaries.some(time => !Number.isFinite(time))
  let previous
  let previousTime
  let boundary = 0
  let removal = 0
  let coordinates
  for (const row of rows) {
    if (row.lat === 0 && row.lon === 0) {
      previousTime = undefined
      continue
    }
    const time = Date.parse(row.timestamp)
    const elapsed = time - previousTime
    // Restart the search after corrupt or out-of-order cache rows.
    const ordered = Number.isFinite(elapsed) && elapsed >= 0
    if (!ordered) {
      boundary = 0
      removal = 0
    } else {
      while (boundary < boundaries.length && boundaries[boundary] <= previousTime) boundary++
      while (removal < removedAt.length && removedAt[removal] < previousTime) removal++
    }
    const interrupted = invalidBoundaries || !ordered || boundaries[boundary] <= time ||
      removedAt[removal] <= time || row.trail_jump_before || isGpsJump(previous, row, elapsed) ||
      (elapsed >= CHECK_IN_MS && (row.trail_spacing_unverified || previous.trail_spacing_unverified))
    const gap = !interrupted && elapsed >= CHECK_IN_MS && fartherThan(previous, row, 25)
    const point = [row.lon, row.lat]
    if (interrupted || gap || elapsed > longSilenceMs) {
      if (gap) parts.push({ coordinates: [coordinates.at(-1), point], gap: true })
      coordinates = []
      parts.push({ coordinates, gap: false })
    }
    coordinates.push(point)
    previousTime = time
    previous = row
  }
  return parts
}

/**
 * Draw a stretch whose positions are all identical as one point. The map draws
 * nothing for a line with no length, which would hide a parked tracker.
 * @param {[number, number][]} coordinates one non-empty [lon, lat] stretch
 */
export function toTrailGeometry(coordinates) {
  const [first] = coordinates
  return coordinates.every(([lon, lat]) => lon === first[0] && lat === first[1])
    ? { type: 'Point', coordinates: first }
    : { type: 'LineString', coordinates }
}
