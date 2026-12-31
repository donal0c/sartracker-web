const { isStrictTrackingTimestamp } = require('./tracking-timestamp.cjs')
const { selectTrailShape } = require('../shared/trail-shape.mjs')
const { LONG_SILENCE_MS, MAX_THINNED_SPACING_MS } = require('../shared/trail-path.mjs')
const {
  compareStringsByCodeUnit,
} = require('./deterministic-string-order.cjs')

const TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES = 25
const METRES_PER_DEGREE_AT_EQUATOR = 111_320
const BASE_SPATIAL_BUCKET_WIDTH_DEGREES =
  TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES /
  Math.SQRT2 /
  METRES_PER_DEGREE_AT_EQUATOR
const MAX_SELECTOR_ITERATIONS = 2_048
// The live line's break rule: src/features/tracking/breadcrumb-accumulator.ts
// BREADCRUMB_LINE_GAP_THRESHOLD_MS. A unit test keeps the two equal.
const BREADCRUMB_LINE_GAP_THRESHOLD_MS = LONG_SILENCE_MS
const SQLITE_ROW_ID_PARAMETER_CHUNK = 500
const ROW_ID_INDEX = 0
const SOURCE_POSITION_ID_INDEX = 1
const TIMESTAMP_INDEX = 2
const LATITUDE_INDEX = 3
const LONGITUDE_INDEX = 4
const ACCURACY_INDEX = 5

/** Returns a deterministic, bounded, whole-route breadcrumb representation. */
function listBreadcrumbPositions(db, missionId, perDeviceLimit) {
  validatePerDevicePositionLimit(perDeviceLimit)
  return db.transaction(() =>
    listBreadcrumbPositionsFromReadSnapshot(db, missionId, perDeviceLimit),
  )()
}

/** Reads counts, selector inputs, and selected rows from one SQLite snapshot. */
function listBreadcrumbPositionsFromReadSnapshot(db, missionId, perDeviceLimit) {
  const deviceTotals = db
    .prepare(
      `SELECT device_id, COUNT(*) AS total
       FROM positions
       WHERE mission_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
       GROUP BY device_id
       ORDER BY device_id ASC`,
    )
    .all(missionId)
  const selectDevicePositions = db.prepare(
    `SELECT rowid, source_position_id, timestamp, lat, lon, accuracy FROM positions
     WHERE mission_id = ? AND device_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
     ORDER BY timestamp ASC, rowid ASC`,
  )
  const positions = []
  const deviceSelections = []
  let droppedPositionCount = 0

  for (const total of deviceTotals) {
    const compactRows = []
    const fallbackRowsByRowId = new Map()
    const rawStatement =
      typeof selectDevicePositions.raw === 'function'
        ? selectDevicePositions.raw(true)
        : null
    const rows = rawStatement === null
      ? selectDevicePositions.iterate(missionId, total.device_id)
      : rawStatement.iterate(missionId, total.device_id)
    let fallbackRowId = 0
    for (const position of rows) {
      const compact = Array.isArray(position)
        ? position
        : [
            ++fallbackRowId,
            position.source_position_id,
            position.timestamp,
            position.lat,
            position.lon,
            position.accuracy,
          ]
      if (!isValidCompactPosition(compact)) {
        droppedPositionCount += 1
        continue
      }
      compactRows.push(compact)
      if (!Array.isArray(position)) {
        fallbackRowsByRowId.set(compact[ROW_ID_INDEX], position)
      }
    }
    const selection = retainCompactPositionRowsAcrossWindow(
      compactRows,
      total.device_id,
      perDeviceLimit,
    )
    const selectedRows = fallbackRowsByRowId.size > 0
      ? selection.rowIds.map((rowId) => fallbackRowsByRowId.get(rowId))
      : fetchPositionRowsByRowId(db, missionId, selection.rowIds)
    // A loop, not push(...rows): every mandatory point is kept, so the
    // selection can exceed the engine's argument limit [DON-338].
    for (const [index, row] of selectedRows.entries()) {
      const cut = selection.cuts?.get(index)
      if (row) positions.push(cut ? { ...row, trail_jump_before: cut } : row)
    }
    deviceSelections.push({
      device_id: total.device_id,
      geometryErrorBoundMetres: selection.geometryErrorBoundMetres,
      timeBucketWidthMs: selection.timeBucketWidthMs,
      spatialBucketWidthDegrees: selection.spatialBucketWidthDegrees,
      targetGeometryErrorSatisfied:
        selection.geometryErrorBoundMetres !== null &&
        selection.geometryErrorBoundMetres <= TARGET_BREADCRUMB_GEOMETRY_ERROR_METRES,
    })
  }

  positions.sort(comparePositionRows)
  return { positions, deviceTotals, deviceSelections, droppedPositionCount }
}

function validatePerDevicePositionLimit(perDeviceLimit) {
  if (!Number.isInteger(perDeviceLimit) || perDeviceLimit < 1 || perDeviceLimit > 5_000) {
    throw new Error('Breadcrumb position limit must be a positive integer no greater than 5000.')
  }
}

function isValidCompactPosition(position) {
  if (
    !Number.isFinite(position[LATITUDE_INDEX]) ||
    position[LATITUDE_INDEX] < -90 ||
    position[LATITUDE_INDEX] > 90 ||
    !Number.isFinite(position[LONGITUDE_INDEX]) ||
    position[LONGITUDE_INDEX] < -180 ||
    position[LONGITUDE_INDEX] > 180
  ) {
    return false
  }
  if (!isStrictTrackingTimestamp(position[TIMESTAMP_INDEX])) {
    return false
  }
  return true
}

function retainCompactPositionRowsAcrossWindow(
  rows,
  deviceId,
  maxPositions,
  diagnostics = null,
) {
  const chronological = [...rows].sort((left, right) =>
    compareCompactPositionRows(left, right, deviceId),
  )
  if (chronological.length <= maxPositions) {
    return {
      rowIds: chronological.map((position) => position[ROW_ID_INDEX]),
      geometryErrorBoundMetres: 0,
      timeBucketWidthMs: null,
      spatialBucketWidthDegrees: null,
    }
  }
  if (maxPositions === 1) {
    return {
      rowIds: [chronological.at(-1)[ROW_ID_INDEX]],
      geometryErrorBoundMetres: null,
      timeBucketWidthMs: null,
      spatialBucketWidthDegrees: null,
    }
  }

  let bucketWidthMs = 1
  const spatialBucketWidthDegrees = BASE_SPATIAL_BUCKET_WIDTH_DEGREES
  const fullWindowMs = Math.max(
    1,
    Date.parse(chronological.at(-1)[TIMESTAMP_INDEX]) -
      Date.parse(chronological[0][TIMESTAMP_INDEX]) +
      1,
  )

  // Time buckets can only add boundaries. Mirror the live selector and
  // avoid repeated losing passes over a noisy mission.
  const spatialFits = !countCompactCandidateIdentities(
    chronological, deviceId, Infinity, spatialBucketWidthDegrees, maxPositions, diagnostics,
  ).exceeded
  for (let iteration = 0; spatialFits && iteration < MAX_SELECTOR_ITERATIONS; iteration += 1) {
    const candidateCount = countCompactCandidateIdentities(
      chronological,
      deviceId,
      bucketWidthMs,
      spatialBucketWidthDegrees,
      maxPositions,
      diagnostics,
    )
    if (!candidateCount.exceeded) {
      const retainedByKey = collectCompactCandidateRowIds(
        chronological,
        deviceId,
        bucketWidthMs,
        spatialBucketWidthDegrees,
      )
      return {
        rowIds: [...retainedByKey.values()],
        geometryErrorBoundMetres:
          spatialBucketWidthDegrees *
          Math.SQRT2 *
          METRES_PER_DEGREE_AT_EQUATOR,
        timeBucketWidthMs: bucketWidthMs,
        spatialBucketWidthDegrees,
      }
    }
    if (bucketWidthMs >= fullWindowMs) break
    bucketWidthMs *= 2
  }

  // The store enforces unique source IDs per mission. Collapse any
  // same-instant duplicates in legacy reads (including ISO spellings)
  // without allocating a second unbounded identity map.
  const unique = []
  for (const row of chronological) {
    const prior = unique.at(-1)
    if (prior && Date.parse(prior[TIMESTAMP_INDEX]) === Date.parse(row[TIMESTAMP_INDEX]) &&
      createCompactPositionIdentityKey(row, deviceId) === createCompactPositionIdentityKey(prior, deviceId)) {
      if (row[SOURCE_POSITION_ID_INDEX]?.trim()) unique[unique.length - 1] = row
    } else {
      unique.push(row)
    }
  }
  const shape = selectTrailShape(
    unique.map(row => ({
      lat: row[LATITUDE_INDEX], lon: row[LONGITUDE_INDEX], ms: Date.parse(row[TIMESTAMP_INDEX]),
      accuracy: row[ACCURACY_INDEX],
    })),
    maxPositions,
    MAX_THINNED_SPACING_MS,
  )
  return {
    rowIds: shape.indices.map(i => unique[i][ROW_ID_INDEX]),
    cuts: new Map(shape.indices.flatMap((i, index) => shape.cuts.has(i) ? [[index, shape.cuts.get(i)]] : [])),
    geometryErrorBoundMetres: shape.geometryErrorBoundMetres,
    timeBucketWidthMs: null,
    spatialBucketWidthDegrees: null,
  }
}

/**
 * Visits every fix the thinned projection keeps, in time order: both ends of
 * each spatiotemporal-cell visit, both sides of every real silence longer than
 * MAX_THINNED_SPACING_MS, and inside a long visit (a standstill) the
 * last fix before the spacing would exceed that threshold. Consecutive kept
 * fixes are therefore further apart than the threshold only where the stored
 * fixes are, so thinning never invents or removes a line break
 * (LIV-4 [DON-338]). Mirrors the live accumulator's selector.
 *
 * Returns true as soon as retainPosition asks to stop.
 */
function scanCompactRunBoundaries(
  chronological,
  deviceId,
  bucketWidthMs,
  spatialBucketWidthDegrees,
  retainPosition,
) {
  let runBucket = null
  let runLast = null
  let runLastMs = 0
  let lastRetained = null
  let lastRetainedMs = 0

  const retain = (position, timestampMs) => {
    if (position === lastRetained) return false
    lastRetained = position
    lastRetainedMs = timestampMs
    return retainPosition(position, deviceId)
  }

  for (const position of chronological) {
    const timestampMs = Date.parse(position[TIMESTAMP_INDEX])
    const bucket = createCompactSpatiotemporalBucketKey(
      position,
      timestampMs,
      bucketWidthMs,
      spatialBucketWidthDegrees,
    )
    if (runLast === null || bucket !== runBucket) {
      if (runLast !== null && retain(runLast, runLastMs)) return true
      if (retain(position, timestampMs)) return true
      runBucket = bucket
    } else if (timestampMs - runLastMs > MAX_THINNED_SPACING_MS) {
      if (retain(runLast, runLastMs) || retain(position, timestampMs)) return true
    } else if (timestampMs - lastRetainedMs > MAX_THINNED_SPACING_MS) {
      if (retain(runLast, runLastMs)) return true
    }
    runLast = position
    runLastMs = timestampMs
  }
  return runLast !== null && retain(runLast, runLastMs)
}

function countCompactCandidateIdentities(
  chronological,
  deviceId,
  bucketWidthMs,
  spatialBucketWidthDegrees,
  maxPositions,
  diagnostics,
) {
  const identities = new Set()
  const retainPosition = (position) => {
    identities.add(createCompactPositionIdentityKey(position, deviceId))
    if (diagnostics !== null) {
      diagnostics.maximumCandidateIdentityCount = Math.max(
        diagnostics.maximumCandidateIdentityCount,
        identities.size,
      )
    }
    return identities.size > maxPositions
  }
  if (scanCompactRunBoundaries(
    chronological,
    deviceId,
    bucketWidthMs,
    spatialBucketWidthDegrees,
    retainPosition,
  )) {
    return { exceeded: true }
  }
  if (retainPosition(chronological[0]) || retainPosition(chronological.at(-1))) {
    return { exceeded: true }
  }
  return { exceeded: false }
}

function collectCompactCandidateRowIds(
  chronological,
  deviceId,
  bucketWidthMs,
  spatialBucketWidthDegrees,
) {
  const retainedByKey = new Map()
  const retainPosition = (position) => {
    retainedByKey.set(
      createCompactPositionIdentityKey(position, deviceId),
      position[ROW_ID_INDEX],
    )
    return false
  }
  scanCompactRunBoundaries(
    chronological,
    deviceId,
    bucketWidthMs,
    spatialBucketWidthDegrees,
    retainPosition,
  )
  retainPosition(chronological[0])
  retainPosition(chronological.at(-1))
  return retainedByKey
}

function createCompactSpatiotemporalBucketKey(
  position,
  timestampMs,
  bucketWidthMs,
  spatialBucketWidthDegrees,
) {
  const timeBucket = Math.floor(timestampMs / bucketWidthMs)
  const latitudeBucket = Math.floor(
    (position[LATITUDE_INDEX] + 90) / spatialBucketWidthDegrees,
  )
  const longitudeBucket = Math.floor(
    (position[LONGITUDE_INDEX] + 180) / spatialBucketWidthDegrees,
  )
  return `${timeBucket}:${latitudeBucket}:${longitudeBucket}`
}

function fetchPositionRowsByRowId(db, missionId, rowIds) {
  const positionsByRowId = new Map()
  for (
    let offset = 0;
    offset < rowIds.length;
    offset += SQLITE_ROW_ID_PARAMETER_CHUNK
  ) {
    const chunk = rowIds.slice(offset, offset + SQLITE_ROW_ID_PARAMETER_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db.prepare(
      `SELECT rowid AS __sartracker_breadcrumb_rowid, positions.* FROM positions NOT INDEXED
       WHERE mission_id = ? AND rowid IN (${placeholders})`,
    ).all(missionId, ...chunk)
    for (const row of rows) {
      const { __sartracker_breadcrumb_rowid: rowId, ...position } = row
      positionsByRowId.set(rowId, position)
    }
  }
  return rowIds.flatMap((rowId) => {
    const position = positionsByRowId.get(rowId)
    return position === undefined ? [] : [position]
  })
}

function compareCompactPositionRows(left, right, deviceId) {
  return (
    Date.parse(left[TIMESTAMP_INDEX]) - Date.parse(right[TIMESTAMP_INDEX]) ||
    compareStringsByCodeUnit(
      createCompactPositionIdentityKey(left, deviceId),
      createCompactPositionIdentityKey(right, deviceId),
    )
  )
}

function createCompactPositionIdentityKey(position, deviceId) {
  const sourcePositionId = position[SOURCE_POSITION_ID_INDEX]?.trim()
  if (sourcePositionId) {
    return `${deviceId}:id:${sourcePositionId}`
  }
  return [
    deviceId,
    'fix',
    position[TIMESTAMP_INDEX],
    Number(position[LATITUDE_INDEX]).toFixed(7),
    Number(position[LONGITUDE_INDEX]).toFixed(7),
  ].join(':')
}

function comparePositionRows(left, right) {
  return (
    Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
    compareStringsByCodeUnit(left.device_id, right.device_id) ||
    compareStringsByCodeUnit(
      createStoredPositionIdentityKey(left),
      createStoredPositionIdentityKey(right),
    )
  )
}

function createStoredPositionIdentityKey(position) {
  const sourcePositionId = position.source_position_id?.trim()
  if (sourcePositionId) {
    return `${position.device_id}:id:${sourcePositionId}`
  }
  return [
    position.device_id,
    'fix',
    position.timestamp,
    Number(position.lat).toFixed(7),
    Number(position.lon).toFixed(7),
  ].join(':')
}

module.exports = {
  BREADCRUMB_LINE_GAP_THRESHOLD_MS,
  listBreadcrumbPositions,
  retainCompactPositionRowsAcrossWindow,
}
