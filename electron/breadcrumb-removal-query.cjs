'use strict'

const {
  MAX_REMOVAL_POSITIONS, normalizeBreadcrumbSelection, readAreaPolygons, selectBreadcrumbs,
} = require('../shared/breadcrumb-selection.mjs')
const { hashFix, hashSourceId } = require('../shared/fix-identity.mjs')
const { MAX_THINNED_SPACING_MS } = require('../shared/trail-path.mjs')
const { thinAroundRemoved } = require('../shared/trail-shape.mjs')
const {
  createRemovalDigest, readBreadcrumbRemovals, readRemovalContext, readRemovalRevision, splitRemovalParts, visitRemovedFixes,
} = require('./breadcrumb-removals.cjs')
const { isStrictTrackingTimestamp } = require('./tracking-timestamp.cjs')

/** As many fixes as the live line draws for one person, and as a restart loads. */
const MAX_DRAWN_FIXES = 5_000
/** A longer line leaves this much room, so the live map can add new fixes without thinning it again at every poll. */
const ROOM_FOR_NEW_FIXES = 500
/** How a drawn trail says that fixes left out before this one include a suspected GPS jump. */
const TRAIL_JUMPS = [null, 'endpoint', 'span']

const FIX = "timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)"

/** Resolves the saved outlines, so the preview uses exactly what is stored. */
function readAreas(db, selection) {
  if (selection.areaIds === undefined) return []
  const read = db.prepare(`SELECT id, name, geometry_json FROM drawings
    WHERE id = ? AND mission_id = ? AND type IN ('search_area', 'search_sector') AND retired_at IS NULL`)
  return selection.areaIds.map(id => {
    const area = read.get(id, selection.missionId)
    if (area === undefined) throw new Error('A chosen search area is no longer on the map. Choose the areas again.')
    return { id, name: area.name, outline: area.geometry_json, polygons: readAreaPolygons(area.geometry_json, area.name) }
  })
}

// Saved times may carry an offset or fewer digits, so text order can differ from
// real order by up to 14 hours. Widen the index search; the exact time decides.
const TEXT_ORDER_SLACK_MS = 15 * 3_600_000
const searchFrom = time => time === null ? '' : toStoredText(time - TEXT_ORDER_SLACK_MS)
const searchBefore = time => time === null ? '~' : toStoredText(time + TEXT_ORDER_SLACK_MS)

/** One instant as stored text, without leaving the years a date can hold. */
function toStoredText(time) {
  return new Date(Math.min(253_402_300_799_999, Math.max(-62_167_219_200_000, time))).toISOString()
}

/** Finds the exact fixes a removal would hide, from one snapshot. Writes nothing. */
function previewBreadcrumbRemoval(db, input) {
  const selection = normalizeBreadcrumbSelection(input)
  const { missionId } = selection
  return db.transaction(() => {
    const revision = readRemovalRevision(db, missionId)
    const removed = revision === 0 ? null : readBreadcrumbRemovals(db, missionId).flags
    const isRemoved = id => removed !== null && removed.read(id) !== 0
    const areas = readAreas(db, selection)
    const deviceIds = selection.deviceIds ?? db.prepare(
      'SELECT device_id FROM devices WHERE mission_id = ? ORDER BY device_id').all(missionId).map(row => row.device_id)
    const readDevice = db.prepare(`SELECT id, lat, lon, timestamp FROM positions
      WHERE mission_id = ? AND device_id = ? AND ${FIX} AND timestamp >= ? AND timestamp < ? ORDER BY timestamp, id`)
    const window = [searchFrom(selection.from), searchBefore(selection.to)]
    /** One new pass over the chosen people and times. */
    function* rows() {
      for (const deviceId of deviceIds) {
        for (const row of readDevice.iterate(missionId, deviceId, ...window)) {
          const time = Date.parse(row.timestamp)
          if ((selection.from !== null && !(time >= selection.from)) || (selection.to !== null && !(time < selection.to))) continue
          // A click must land on a dot that is still on the map.
          if (selection.mode === 'points' && isRemoved(row.id)) continue
          row.deviceId = deviceId
          yield row
        }
      }
    }
    const chosen = new Map()
    const xy = []
    let positionCount = 0
    let alreadyRemovedCount = 0
    for (const row of selectBreadcrumbs(selection, areas.flatMap(area => area.polygons), rows)) {
      if (isRemoved(row.id)) { alreadyRemovedCount += 1; continue }
      if (positionCount === MAX_REMOVAL_POSITIONS) {
        throw new Error(`This would remove more than ${MAX_REMOVAL_POSITIONS.toLocaleString('en-IE')} breadcrumbs. Choose fewer people or a shorter time.`)
      }
      let device = chosen.get(row.deviceId)
      if (device === undefined) chosen.set(row.deviceId, device = { ids: [], from: row.timestamp, to: row.timestamp })
      device.ids.push(row.id)
      device.to = row.timestamp
      xy.push(row.lon, row.lat)
      positionCount += 1
    }
    const newest = db.prepare(`SELECT id FROM positions WHERE mission_id = ? AND device_id = ? AND ${FIX}
      ORDER BY timestamp DESC, id DESC LIMIT 1`)
    const digest = createRemovalDigest()
    const parts = []
    const devices = []
    for (const [deviceId, { ids, from, to }] of chosen) {
      const deviceParts = splitRemovalParts(deviceId, ids)
      for (const part of deviceParts) digest.add(deviceId, part.position_ids)
      parts.push(...deviceParts)
      devices.push({ deviceId, count: ids.length, from, to, includesNewest: ids.at(-1) === newest.get(missionId, deviceId)?.id })
    }
    return {
      missionId, revision, positionCount, alreadyRemovedCount, devices,
      from: devices.reduce((first, row) => first === null || row.from < first ? row.from : first, null),
      to: devices.reduce((last, row) => last === null || row.to > last ? row.to : last, null),
      searchPassCount: countSearchPasses(db, missionId, chosen),
      xy: Float64Array.from(xy),
      record: {
        // Checked again when the removal is confirmed.
        outlines: areas.map(({ id, name, outline }) => ({ id, name, outline })),
        ...readRemovalContext(db, missionId, devices.map(({ deviceId }) => deviceId)),
        digest: digest.finish(), parts,
        selection: {
          mode: selection.mode,
          ...(areas.length ? { areas: areas.map(({ id, name }) => ({ id, name })) } : {}),
          ...(selection.shape ? { shape: selection.shape } : {}),
          ...(selection.points ? { points: selection.points } : {}),
          device_count: selection.deviceIds?.length ?? null,
          from: selection.from === null ? null : new Date(selection.from).toISOString(),
          to: selection.to === null ? null : new Date(selection.to).toISOString(),
        },
      },
    }
  })()
}

/** Counts current search passes that cite a chosen fix, so the operator can think twice. */
function countSearchPasses(db, missionId, chosen) {
  const ids = new Set()
  for (const device of chosen.values()) for (const id of device.ids) ids.add(id)
  const passes = new Set()
  for (const row of db.prepare(`SELECT links.pass_id, links.target_id FROM search_passes AS pass
    JOIN search_pass_evidence_links AS links ON links.pass_id = pass.id
      AND links.version_sequence = pass.version_sequence AND links.link_kind = 'track'
    WHERE pass.mission_id = ?`).iterate(missionId)) if (ids.has(row.target_id)) passes.add(row.pass_id)
  return passes.size
}

/** One person's removed fixes in time order, as compact columns. */
function readRemovedColumns(db, missionId, pieces) {
  let times = new Float64Array(1_024)
  let xy = new Float64Array(2_048)
  let count = 0
  let inOrder = true
  visitRemovedFixes(db, missionId, pieces, (time, lon, lat) => {
    if (count === times.length) {
      const [oldTimes, oldXy] = [times, xy]
      times = new Float64Array(count * 2)
      xy = new Float64Array(count * 4)
      times.set(oldTimes)
      xy.set(oldXy)
    }
    inOrder &&= count === 0 || time >= times[count - 1]
    times[count] = time
    xy[count * 2] = lon
    xy[count * 2 + 1] = lat
    count += 1
  })
  if (inOrder) return { times: times.slice(0, count), xy: xy.slice(0, count * 2) }
  const order = Uint32Array.from({ length: count }, (_, index) => index).sort((a, b) => times[a] - times[b] || a - b)
  const sortedXy = new Float64Array(count * 2)
  for (const [index, from] of order.entries()) {
    sortedXy[index * 2] = xy[from * 2]
    sortedXy[index * 2 + 1] = xy[from * 2 + 1]
  }
  return { times: Float64Array.from(order, index => times[index]), xy: sortedXy }
}

/**
 * The line to draw for one person through every fix still on the map. The live
 * map thins a long trail without regard to removals, and may have only a cached
 * part of it, so it can lack the fixes beside each removal. `known` names every
 * fix considered here, so the live map adds exactly those that came afterwards.
 */
function readDrawnTrail(db, missionId, deviceId, flags, removedTimes) {
  const total = db.prepare(`SELECT COUNT(*) FROM positions WHERE mission_id = ? AND device_id = ? AND ${FIX}`).pluck().get(missionId, deviceId)
  const points = []
  const known = new Float64Array(total)
  let knownCount = 0
  for (const [id, sourceId, timestamp, lon, lat, accuracy] of db.prepare(`SELECT id, source_position_id, timestamp, lon, lat, accuracy FROM positions
    WHERE mission_id = ? AND device_id = ? AND ${FIX} ORDER BY timestamp, rowid`).raw().iterate(missionId, deviceId)) {
    // The restart reader passes over the same unreadable rows, and counts them for its own warning.
    if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90) || !isStrictTrackingTimestamp(timestamp)) continue
    const ms = Date.parse(timestamp)
    known[knownCount] = hashFix(sourceId, ms, lon, lat)
    knownCount += 1
    if (flags.read(id) === 0) points.push({ ms, lon, lat, accuracy, stretch: 0, sourceId })
  }
  // Text order is not time order where clocks were saved with an offset or fewer digits.
  points.sort((a, b) => a.ms - b.ms)
  const { indices, cuts } = thinAroundRemoved(points, removedTimes,
    points.length <= MAX_DRAWN_FIXES ? MAX_DRAWN_FIXES : MAX_DRAWN_FIXES - ROOM_FOR_NEW_FIXES, MAX_THINNED_SPACING_MS)
  const trail = {
    known: known.slice(0, knownCount).sort(), sources: new Float64Array(indices.length), times: new Float64Array(indices.length), xy: new Float64Array(indices.length * 2),
    accuracy: new Float64Array(indices.length), jumps: new Uint8Array(indices.length),
  }
  for (const [at, index] of indices.entries()) {
    const { ms, lon, lat, accuracy, sourceId } = points[index]
    trail.sources[at] = hashSourceId(sourceId)
    trail.times[at] = ms
    trail.xy.set([lon, lat], at * 2)
    trail.accuracy[at] = accuracy ?? NaN
    trail.jumps[at] = TRAIL_JUMPS.indexOf(cuts.get(index) ?? null)
  }
  return trail
}

/** Lists every removal, and what the live map needs to draw lines without the removed breadcrumbs. */
function readBreadcrumbRemovalState(db, { missionId }) {
  return db.transaction(() => {
    const revision = readRemovalRevision(db, missionId)
    const { removals, flags, pieces, hiddenCount, unreadableCount } = readBreadcrumbRemovals(db, missionId)
    const devices = [...pieces.keys()].sort().map(deviceId => {
      const removed = readRemovedColumns(db, missionId, pieces.get(deviceId))
      return { deviceId, ...removed, trail: readDrawnTrail(db, missionId, deviceId, flags, removed.times) }
    })
    return { missionId, revision, removals, hiddenCount, unreadableCount, devices }
  })()
}

module.exports = { previewBreadcrumbRemoval, readBreadcrumbRemovalState }
