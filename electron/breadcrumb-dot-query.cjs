const { createHash } = require('node:crypto')
const { isStrictTrackingTimestamp } = require('./tracking-timestamp.cjs')
const { prepareBreadcrumbFilter } = require('./breadcrumb-removals.cjs')
const {
  compareStringsByCodeUnit,
} = require('./deterministic-string-order.cjs')

const CURSOR_VERSION = 2
const MAX_PAGE_SIZE = 10_000
const MAX_CURSOR_LENGTH = 4_096
const POSITION_IDENTITY_SQL = `CASE
  WHEN source_position_id IS NOT NULL AND TRIM(source_position_id) <> ''
    THEN 'source:' || TRIM(source_position_id)
  ELSE 'local:' || id
END`

/**
 * Returns one exact, chronological page of persisted breadcrumb fixes.
 *
 * This query is intentionally independent from the bounded line projection.
 * Every returned row is a durable source fix; no representative or geometric
 * substitution is permitted on this path. Only fixes an operator removed from
 * the map are left out, and the removal revision says which set was used.
 */
function listExactBreadcrumbDotPage(db, input) {
  const query = normalizeQuery(input)
  throwIfAborted(query.signal)

  return db.transaction(() => listExactBreadcrumbDotPageSnapshot(db, query))()
}

/** Reads count, page rows, and navigation flags from one SQLite snapshot. */
function listExactBreadcrumbDotPageSnapshot(db, query) {
  throwIfAborted(query.signal)

  const missionStart = resolveMissionStart(db, query.missionId)
  const deviceIds = resolveDeviceIds(
    db,
    query.missionId,
    query.activeDeviceIds,
  )
  const filter = prepareBreadcrumbFilter(db, query.missionId)
  const prepareCount = (removedSql) => db.prepare(
    `SELECT COUNT(*) AS total
     FROM positions
     WHERE mission_id = ? AND device_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
       AND timestamp >= ?${removedSql}`,
  )
  const countDevicePositions = prepareCount('')
  const totalPositionCount = deviceIds.reduce(
    (total, deviceId) =>
      total + Number(
        (filter.hasRemoved(deviceId) ? prepareCount(filter.sql(deviceId)) : countDevicePositions)
          .get(query.missionId, deviceId, missionStart).total,
      ),
    0,
  )
  throwIfAborted(query.signal)

  const cursor = query.cursor === null
    ? null
    : decodeCursor(
        query.cursor,
        query.missionId,
        query.activeDeviceIds,
        deviceIds,
      )
  const order = query.direction === 'later' ? 'ASC' : 'DESC'
  const entries = mergeDeviceIterators(
    deviceIds.map((deviceId) => {
      const pageSelection = createDevicePageSelection(query.direction, cursor, deviceId)
      // better-sqlite3 intentionally permits one active iterator per prepared
      // statement, so each lazy device stream owns its statement instance.
      const selectDevicePage = db.prepare(
        `SELECT id, source_position_id, device_id, lat, lon, timestamp, data_origin,
                ${POSITION_IDENTITY_SQL} AS position_identity
         FROM positions
         WHERE mission_id = ? AND device_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
           AND timestamp >= ?${pageSelection.whereSql}${filter.sql(deviceId)}
         ORDER BY timestamp ${pageSelection.order},
                  position_identity ${pageSelection.order}
         LIMIT ?`,
      )
      return selectDevicePage.iterate(
          query.missionId,
          deviceId,
          missionStart,
          ...pageSelection.parameters,
          query.limit,
        )
    }),
    query.limit,
    order,
    query.signal,
  )
  throwIfAborted(query.signal)

  if (query.direction !== 'later') {
    entries.reverse()
  }
  const positions = entries.map((entry) => entry.position)
  const first = entries[0] ?? null
  const last = entries.at(-1) ?? null
  const hasEarlier = first === null
    ? false
    : hasPositionBeyond(
        db,
        filter,
        query.missionId,
        missionStart,
        deviceIds,
        first.key,
        'earlier',
      )
  const hasLater = last === null
    ? false
    : hasPositionBeyond(
        db,
        filter,
        query.missionId,
        missionStart,
        deviceIds,
        last.key,
        'later',
      )
  throwIfAborted(query.signal)

  return {
    ...(query.history === undefined ? {} : {
      history: readOutsidePage(db, filter, query, missionStart, deviceIds, positions, totalPositionCount),
    }),
    positions,
    totalPositionCount,
    pagePositionCount: positions.length,
    fromTimestamp: first?.position.timestamp ?? null,
    toTimestamp: last?.position.timestamp ?? null,
    hasEarlier,
    hasLater,
    earlierCursor: hasEarlier
      ? encodeCursor(query.missionId, query.activeDeviceIds, first.key)
      : null,
    laterCursor: hasLater
      ? encodeCursor(query.missionId, query.activeDeviceIds, last.key)
      : null,
  }
}

/**
 * Same read transaction as inspection. Ship only coordinates outside that
 * page, in small grouped buffers, never all the mission's position objects.
 * Fixes are immutable and can be added (including by provenance promotion).
 * Reuse only the strict prefix before the previous latest page. Re-read all
 * ties, and rebuild if the count reveals an older insertion. Inspection
 * navigation can have fixes on BOTH sides. While inspecting the same page
 * reuse both sides only if every inspected row still matches, the tail has
 * advanced strictly beyond the last timestamp and the count reconciles.
 * A removal and a restore can cancel out in number, so any change to either
 * also ends reuse.
 */
function readOutsidePage(db, filter, query, start, devices, page, total) {
  const expected = total - page.length
  const first = page[0]?.timestamp ?? null
  const last = page.at(-1)?.timestamp ?? null
  const ids = new Set(page.map((row) => row.id))
  const previous = (query.history?.removalRevision ?? 0) === filter.revision ? query.history : undefined
  const pageKey = query.direction === 'latest' ? null : createHash('sha256')
    .update(JSON.stringify([query.missionId, query.activeDeviceIds, start, [...ids]])).digest('hex')
  const pinned = pageKey !== null && last !== null && previous?.pageKey === pageKey &&
    isStrictTrackingTimestamp(previous.through) && previous.through >= last &&
    Number.isSafeInteger(previous.outside) && previous.outside > 0 && previous.outside <= expected &&
    Number.isSafeInteger(previous.count) && previous.count >= 0 && previous.count <= previous.outside
  const reuse = pinned || (query.direction === 'latest' && first !== null &&
    isStrictTrackingTimestamp(previous?.before) && previous.before >= start && previous.before <= first &&
    Number.isSafeInteger(previous.count) && previous.count > 0 && previous.count <= expected)
  const read = (incremental) => {
    const reuseBoth = incremental && pinned
    const reused = reuseBoth ? previous.outside : incremental ? previous.count : 0
    let through = reuseBoth ? previous.through : last
    let count = reused
    let beforeCount = incremental ? previous.count : 0
    const blocks = []
    // Include tied rows at either end and subtract page membership by stored
    // primary key. Avoid relying on source IDs, which may be assigned later.
    const ranges = reuseBoth ? [[previous.through, null]] : first === null ? [[start, null]] :
      [[incremental ? previous.before : start, first],
        ...(query.direction === 'latest' ? [] : [[last, null]])]
    for (const [lower, upper] of ranges) {
      const after = upper === null && first !== null
      const strict = reuseBoth || (after && first === last)
      const prepareSelect = (removedSql) => db.prepare(`SELECT id, lon, lat, timestamp FROM positions
        WHERE mission_id = ? AND device_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
        AND timestamp ${strict ? '>' : '>='} ? ${upper === null ? '' : 'AND timestamp <= ?'}${removedSql}
        ORDER BY timestamp`)
      const selectAll = prepareSelect('')
      for (const device of devices) {
        const select = filter.hasRemoved(device) ? prepareSelect(filter.sql(device)) : selectAll
        let xy = []
        let times = []
        let before = true
        const flush = () => {
          if (xy.length) blocks.push({ device, before, xy: Float64Array.from(xy), times: Float64Array.from(times) })
          xy = []
          times = []
        }
        for (const row of select.iterate(query.missionId, device, lower, ...(upper === null ? [] : [upper]))) {
          throwIfAborted(query.signal)
          if (ids.has(row.id)) continue
          if (!Number.isFinite(row.lon) || Math.abs(row.lon) > 180 ||
              !Number.isFinite(row.lat) || Math.abs(row.lat) > 90 || !isStrictTrackingTimestamp(row.timestamp)) {
            throw new Error('Persisted exact breadcrumb-dot position is invalid.')
          }
          const isBefore = first !== null && row.timestamp < first
          if (through === null || through < row.timestamp) through = row.timestamp
          if (isBefore !== before || xy.length === 4096) flush()
          before = isBefore
          xy.push(row.lon, row.lat)
          times.push(Date.parse(row.timestamp))
          count++
          if (before) beforeCount++
        }
        flush()
      }
    }
    return { reused, count, beforeCount, blocks, reuseBoth,
      ...(filter.revision === 0 ? {} : { removalRevision: filter.revision }),
      ...(pageKey && through ? { resume: { pageKey, through, outside: count } } : {}) }
  }
  let result = read(reuse)
  if (reuse && result.count !== expected) result = read(false)
  if (result.count !== expected) throw new Error('Exact breadcrumb history is incomplete.')
  return result
}

function normalizeQuery(input) {
  if (typeof input !== 'object' || input === null) {
    throw new Error('Exact breadcrumb-dot query input is required.')
  }
  if (typeof input.missionId !== 'string' || input.missionId.trim() === '') {
    throw new Error('Exact breadcrumb-dot mission ID is required.')
  }
  if (!Array.isArray(input.activeDeviceIds)) {
    throw new Error('Exact breadcrumb-dot active device IDs must be an array.')
  }
  const activeDeviceIds = [...new Set(input.activeDeviceIds.map((deviceId) => {
    if (typeof deviceId !== 'string' || deviceId.trim() === '') {
      throw new Error('Exact breadcrumb-dot device ID is invalid.')
    }
    return deviceId
  }))].sort(compareStringsByCodeUnit)
  if (
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > MAX_PAGE_SIZE
  ) {
    throw new Error(`Exact breadcrumb-dot page limit must be between 1 and ${MAX_PAGE_SIZE}.`)
  }
  if (!['earlier', 'later', 'latest'].includes(input.direction)) {
    throw new Error('Exact breadcrumb-dot page direction is invalid.')
  }
  const cursor = input.cursor ?? null
  if (cursor !== null && typeof cursor !== 'string') {
    throw new Error('Exact breadcrumb-dot cursor is invalid.')
  }
  if (input.direction === 'latest' && cursor !== null) {
    throw new Error('The latest exact breadcrumb-dot page does not accept a cursor.')
  }
  if (input.direction !== 'latest' && cursor === null) {
    throw new Error('Earlier and later exact breadcrumb-dot pages require a cursor.')
  }
  return {
    missionId: input.missionId,
    activeDeviceIds,
    limit: input.limit,
    cursor,
    direction: input.direction,
    signal: input.signal,
    history: input.history,
  }
}

function resolveMissionStart(db, missionId) {
  const row = db.prepare(
    'SELECT start_time FROM missions WHERE id = ?',
  ).get(missionId)
  if (row === undefined || !isStrictTrackingTimestamp(row.start_time)) {
    throw new Error('Exact breadcrumb-dot mission start is unavailable or invalid.')
  }
  return row.start_time
}

function resolveDeviceIds(db, missionId, activeDeviceIds) {
  if (activeDeviceIds.length > 0) {
    return activeDeviceIds
  }
  return db.prepare(
    `SELECT device_id
     FROM devices
     WHERE mission_id = ?
     ORDER BY device_id ASC`,
  ).all(missionId).map((row) => row.device_id)
}

function createDevicePageSelection(direction, cursor, deviceId) {
  if (direction === 'latest') {
    return {
      whereSql: '',
      parameters: [],
      order: 'DESC',
      reverseResult: true,
    }
  }
  const boundary = createDeviceCursorBoundary(direction, cursor, deviceId)
  return {
    whereSql: ` AND ${boundary.sql}`,
    parameters: boundary.parameters,
    order: direction === 'earlier' ? 'DESC' : 'ASC',
    reverseResult: direction === 'earlier',
  }
}

function createDeviceCursorBoundary(direction, cursor, deviceId) {
  const deviceComparison = compareStringsByCodeUnit(deviceId, cursor.deviceId)
  if (direction === 'earlier') {
    if (deviceComparison < 0) {
      return { sql: 'timestamp <= ?', parameters: [cursor.timestamp] }
    }
    if (deviceComparison > 0) {
      return { sql: 'timestamp < ?', parameters: [cursor.timestamp] }
    }
    return {
      sql: `(timestamp, ${POSITION_IDENTITY_SQL}) < (?, ?)`,
      parameters: [cursor.timestamp, cursor.stableIdentity],
    }
  }
  if (deviceComparison > 0) {
    return { sql: 'timestamp >= ?', parameters: [cursor.timestamp] }
  }
  if (deviceComparison < 0) {
    return { sql: 'timestamp > ?', parameters: [cursor.timestamp] }
  }
  return {
    sql: `(timestamp, ${POSITION_IDENTITY_SQL}) > (?, ?)`,
    parameters: [cursor.timestamp, cursor.stableIdentity],
  }
}

function hasPositionBeyond(db, filter, missionId, missionStart, deviceIds, key, direction) {
  return deviceIds.some((deviceId) => {
    const boundary = createDeviceCursorBoundary(direction, key, deviceId)
    return db.prepare(
      `SELECT 1 AS found
       FROM positions
       WHERE mission_id = ? AND device_id = ? AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0)
         AND timestamp >= ? AND ${boundary.sql}${filter.sql(deviceId)}
       LIMIT 1`,
    ).get(missionId, deviceId, missionStart, ...boundary.parameters) !== undefined
  })
}

function mergeDeviceIterators(iterators, limit, order, signal) {
  const heap = []
  try {
    for (const iterator of iterators) {
      const next = iterator.next()
      if (!next.done) {
        pushHeap(heap, { iterator, ...normalizeExactPositionEntry(next.value) }, order)
      }
    }
    const entries = []
    while (heap.length > 0 && entries.length < limit) {
      throwIfAborted(signal)
      const entry = popHeap(heap, order)
      entries.push(entry)
      const next = entry.iterator.next()
      if (!next.done) {
        pushHeap(
          heap,
          { iterator: entry.iterator, ...normalizeExactPositionEntry(next.value) },
          order,
        )
      }
    }
    return entries
  } finally {
    for (const iterator of iterators) {
      iterator.return?.()
    }
  }
}

function pushHeap(heap, value, order) {
  heap.push(value)
  let index = heap.length - 1
  while (index > 0) {
    const parentIndex = Math.floor((index - 1) / 2)
    if (compareHeapEntries(heap[parentIndex], value, order) <= 0) break
    heap[index] = heap[parentIndex]
    index = parentIndex
  }
  heap[index] = value
}

function popHeap(heap, order) {
  const root = heap[0]
  const last = heap.pop()
  if (heap.length === 0) return root
  let index = 0
  while (true) {
    const left = index * 2 + 1
    if (left >= heap.length) break
    const right = left + 1
    const smallest =
      right < heap.length && compareHeapEntries(heap[right], heap[left], order) < 0
        ? right
        : left
    if (compareHeapEntries(last, heap[smallest], order) <= 0) break
    heap[index] = heap[smallest]
    index = smallest
  }
  heap[index] = last
  return root
}

function compareHeapEntries(left, right, order) {
  const comparison = comparePositionKeys(left.key, right.key)
  return order === 'ASC' ? comparison : -comparison
}

function comparePositionKeys(left, right) {
  return (
    compareStringsByCodeUnit(left.timestamp, right.timestamp) ||
    compareStringsByCodeUnit(left.deviceId, right.deviceId) ||
    compareStringsByCodeUnit(left.stableIdentity, right.stableIdentity)
  )
}

function normalizeExactPositionEntry(row) {
  if (
    typeof row.position_identity !== 'string' ||
    row.position_identity.length < 1 ||
    typeof row.id !== 'string' ||
    typeof row.device_id !== 'string' ||
    (row.source_position_id !== null && typeof row.source_position_id !== 'string') ||
    !Number.isFinite(row.lat) ||
    row.lat < -90 ||
    row.lat > 90 ||
    !Number.isFinite(row.lon) ||
    row.lon < -180 ||
    row.lon > 180 ||
    !isStrictTrackingTimestamp(row.timestamp) ||
    (row.data_origin !== 'live' && row.data_origin !== 'cache')
  ) {
    throw new Error('Persisted exact breadcrumb-dot position is invalid.')
  }
  return {
    position: {
      id: row.id,
      source_position_id: row.source_position_id,
      device_id: row.device_id,
      lat: row.lat,
      lon: row.lon,
      timestamp: row.timestamp,
      data_origin: row.data_origin,
    },
    key: {
      timestamp: row.timestamp,
      deviceId: row.device_id,
      stableIdentity: row.position_identity,
    },
  }
}

function encodeCursor(missionId, activeDeviceIds, key) {
  return Buffer.from(JSON.stringify({
    v: CURSOR_VERSION,
    missionId,
    activeDeviceIds,
    ...key,
  }), 'utf8').toString('base64url')
}

function decodeCursor(value, missionId, activeDeviceIds, resolvedDeviceIds) {
  if (
    value.length < 1 ||
    value.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw new Error('Exact breadcrumb-dot cursor is malformed.')
  }
  let decoded
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw new Error('Exact breadcrumb-dot cursor is malformed.')
  }
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    decoded.v !== CURSOR_VERSION ||
    decoded.missionId !== missionId ||
    !Array.isArray(decoded.activeDeviceIds) ||
    decoded.activeDeviceIds.length !== activeDeviceIds.length ||
    decoded.activeDeviceIds.some((deviceId, index) => deviceId !== activeDeviceIds[index])
  ) {
    throw new Error('Exact breadcrumb-dot cursor does not match the mission or device context.')
  }
  if (
    !isStrictTrackingTimestamp(decoded.timestamp) ||
    typeof decoded.deviceId !== 'string' ||
    !resolvedDeviceIds.includes(decoded.deviceId) ||
    typeof decoded.stableIdentity !== 'string' ||
    decoded.stableIdentity.length < 1 ||
    decoded.stableIdentity.length > 2_048
  ) {
    throw new Error('Exact breadcrumb-dot cursor is malformed.')
  }
  return {
    timestamp: decoded.timestamp,
    deviceId: decoded.deviceId,
    stableIdentity: decoded.stableIdentity,
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted !== true) {
    return
  }
  const error = new Error('Exact breadcrumb-dot query was cancelled.')
  error.name = 'AbortError'
  throw error
}

module.exports = {
  listExactBreadcrumbDotPage,
}
