'use strict'

const { createHash, randomUUID } = require('node:crypto')

const { readEarlierClocks } = require('./breadcrumb-removal-clock.cjs')
const { IDENTITY_WORDS, createIdentityFlags, encodeIdentity } = require('./identity-flags.cjs')

/**
 * Removing breadcrumbs only changes what maps draw. The fixes stay in
 * `positions` exactly as received. Each removal is a set of audit events that
 * names every fix, so archives, backups and Replay carry it with no new table.
 *
 * The lists of fixes stay in the live store after archive cleanup, as every
 * audit event does, because an authorised correction needs them again. Each
 * removal is at most MAX_REMOVAL_POSITIONS fixes, about 8 MB.
 */
const REMOVED = 'breadcrumbs_removed'
const REMOVED_PART = 'breadcrumbs_removed_part'
const RESTORED = 'breadcrumbs_restored'
const MAX_PART_IDS = 1_000
/** A removal's summary names its people up to this many. */
const MAX_SUMMARY_PEOPLE = 100
const MAX_PART_BYTES = 48 * 1024
/** Flags held for each removed fix. */
const REMOVED_NOW = 1
const REMOVED_THEN = 2
/**
 * Selects one mission's removal events through the identity index that every
 * store and sealed archive already has. Most missions have none, and every map
 * and Replay read asks, so this must never read the whole audit log. An index of
 * its own would do that once at startup, and a sealed archive would not have it.
 * The plus signs here and in ORDER BY keep SQLite from choosing another route.
 */
const REMOVAL_EVENTS = `id >= 'breadcrumbs:' || @missionId || ':' AND id < 'breadcrumbs:' || @missionId || ';'
  AND +mission_id = @missionId`

/** Names a removal event so that REMOVAL_EVENTS finds it. Every removal event must use this. */
function createRemovalEventId(missionId) {
  return `breadcrumbs:${missionId}:${randomUUID()}`
}

/** Counts removals and restores. Events are append-only, so any change moves it. */
function readRemovalRevision(db, missionId) {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM mission_events
    WHERE ${REMOVAL_EVENTS} AND event_type IN ('${REMOVED}', '${RESTORED}')`).get({ missionId }).count)
}

/**
 * What a preview says about a removal besides its fixes and areas. A preview
 * is out of date once either changes: the names of its people, or any search
 * pass, since each save of one may cite other fixes.
 */
function readRemovalContext(db, missionId, deviceIds) {
  const readName = db.prepare('SELECT name FROM devices WHERE mission_id = ? AND device_id = ?').pluck()
  return {
    names: deviceIds.map(deviceId => readName.get(missionId, deviceId) ?? null),
    passes: db.prepare(`SELECT COALESCE(json_group_array(json_array(id, version_sequence, (SELECT COUNT(*) FROM search_pass_evidence_links AS link
        WHERE link.pass_id = pass.id AND link.version_sequence = pass.version_sequence AND link.link_kind = 'track'))), '[]')
      FROM (SELECT id, version_sequence FROM search_passes WHERE mission_id = ? ORDER BY id) AS pass`).pluck().get(missionId),
  }
}

/** Hashes the exact fixes in order, so a lost or altered part cannot pass as complete. */
function createRemovalDigest() {
  const hash = createHash('sha256')
  return {
    add: (deviceId, ids) => { hash.update(`${JSON.stringify([deviceId, ids])}\n`) },
    finish: () => hash.digest('hex'),
  }
}

/** Parses one audit record, or returns null if it is not readable. */
function parseDetails(json) {
  try {
    const details = JSON.parse(json)
    return details !== null && typeof details === 'object' && !Array.isArray(details) ? details : null
  } catch { return null }
}

/** Groups one person's fixes into parts that fit comfortably in an audit event. */
function splitRemovalParts(deviceId, ids) {
  const parts = []
  let current = []
  let bytes = 0
  for (const id of ids) {
    const size = Buffer.byteLength(JSON.stringify(id), 'utf8') + 1
    if (current.length === MAX_PART_IDS || (current.length > 0 && bytes + size > MAX_PART_BYTES)) {
      parts.push({ device_id: deviceId, position_ids: current })
      current = []
      bytes = 0
    }
    current.push(id)
    bytes += size
  }
  if (current.length) parts.push({ device_id: deviceId, position_ids: current })
  return parts
}

/**
 * Reads the summary of every removal and put-back, in the order they were
 * saved. The lists of fixes are only located here: together they can be far
 * larger than a worker's memory, so they are read one piece at a time.
 */
function loadRemovalRecords(db, missionId) {
  const records = { headers: new Map(), pieces: new Map(), restores: new Map(), brokenHeaders: [], brokenRestores: [], reversals: [] }
  for (const event of db.prepare(`SELECT rowid AS position, id, event_type, timestamp, details_json FROM mission_events
    WHERE ${REMOVAL_EVENTS} AND event_type IN ('${REMOVED}', '${RESTORED}') ORDER BY event_type, +rowid`).iterate({ missionId })) {
    const details = parseDetails(event.details_json)
    const id = typeof details?.removal_id === 'string' ? details.removal_id : null
    const { position, timestamp, id: eventId } = event
    if (event.event_type === REMOVED) {
      if (id === null) records.brokenHeaders.push(timestamp)
      else records.headers.set(id, { ...summarise(details), timestamp, position, eventId })
    } else if (id === null) records.brokenRestores.push(timestamp)
    else records.restores.set(id, { timestamp, position, eventId, certainAfter: null })
  }
  for (const piece of db.prepare(`SELECT rowid AS position, timestamp,
      CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.removal_id') END AS id,
      CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.part') END AS part,
      CASE WHEN json_valid(details_json) THEN json_array_length(details_json, '$.position_ids') END AS count
    FROM mission_events WHERE ${REMOVAL_EVENTS} AND event_type = '${REMOVED_PART}' ORDER BY +rowid`).iterate({ missionId })) {
    // A piece with no readable identity leaves its removal a piece short.
    if (typeof piece.id !== 'string') continue
    const pieces = records.pieces.get(piece.id) ?? []
    pieces.push({ position: piece.position, part: piece.part, timestamp: piece.timestamp, count: piece.count ?? 0 })
    records.pieces.set(piece.id, pieces)
  }
  // A restored archive may have stored them in another order.
  for (const pieces of records.pieces.values()) pieces.sort((a, b) => a.part - b.part)
  return records
}

/** Keeps what the list shows and the checks need. A drawn outline can be large and is never listed. */
function summarise(details) {
  const text = value => typeof value === 'string' ? value : null
  return {
    complete: details.version === 1 && typeof details.reason === 'string' &&
      Number.isSafeInteger(details.position_count) && Number.isSafeInteger(details.part_count),
    reason: text(details.reason) ?? '',
    positionCount: Number.isSafeInteger(details.position_count) ? details.position_count : 0,
    partCount: details.part_count,
    digest: details.digest,
    mode: text(details.selection?.mode),
    areaNames: Array.isArray(details.selection?.areas)
      ? details.selection.areas.map(area => area?.name).filter(name => typeof name === 'string') : [],
    from: text(details.from),
    to: text(details.to),
  }
}

/** A removal whose summary is lost is still listed, so the operator can clear it. */
function orphanSummary(pieces) {
  return { ...summarise({}), timestamp: pieces[0].timestamp, positionCount: pieces.reduce((total, piece) => total + piece.count, 0) }
}

/**
 * Finds changes saved while the laptop clock read earlier than it already had.
 * A mission start can be typed, so it is not a clock reading. Until the clock
 * passes its highest earlier reading, a put-back saved late cannot be placed
 * before or after a repeated time, so it must not cancel the removal.
 */
function findRemovalClockReversals(db, missionId, records, clock) {
  const changes = [...records.headers.values(), ...records.restores.values()]
  const highest = readEarlierClocks(db, missionId, changes, clock)
  for (const event of changes) {
    const before = highest.get(event.position)
    if (before === null || before <= event.timestamp) continue
    records.reversals.push(before)
    if ('certainAfter' in event) event.certainAfter = before
  }
}

/** Reads one piece of a removal, or null if it is damaged. */
function readPiece(db, position) {
  const piece = parseDetails(db.prepare('SELECT details_json FROM mission_events WHERE rowid = ?').pluck().get(position))
  return piece !== null && typeof piece.device_id === 'string' && Array.isArray(piece.position_ids) &&
    piece.position_ids.every(id => typeof id === 'string') ? piece : null
}

/**
 * Checks that a removal names every piece and nothing else, holding one piece
 * at a time. Returns the person each piece belongs to and the encoded fixes,
 * or null if anything is missing or altered.
 */
function readVerifiedRemoval(db, header, pieces) {
  if (!header.complete || pieces.length !== header.partCount ||
    pieces.reduce((total, piece) => total + piece.count, 0) !== header.positionCount) return null
  const digest = createRemovalDigest()
  const words = new Uint32Array(header.positionCount * IDENTITY_WORDS)
  const owners = []
  let count = 0
  for (const [index, { position }] of pieces.entries()) {
    const piece = readPiece(db, position)
    if (piece === null || piece.part !== index) return null
    digest.add(piece.device_id, piece.position_ids)
    for (const id of piece.position_ids) {
      encodeIdentity(id, words, count * IDENTITY_WORDS)
      count += 1
    }
    owners.push({ deviceId: piece.device_id, position })
  }
  return digest.finish() === header.digest ? { words, count, owners } : null
}

/**
 * What undoing one removal would return to the map, or null if the removal
 * cannot be read in full, by the same check that decides whether maps apply
 * it. Who, when and how many come from the positions it names. The summary is
 * not covered by that check, so it is only compared with them.
 */
function readRemovalUndo(db, { missionId, removalId }) {
  return db.transaction(() => {
    const records = loadRemovalRecords(db, missionId)
    const header = records.headers.get(removalId)
    const pieces = records.pieces.get(removalId) ?? []
    const found = header === undefined ? null : readVerifiedRemoval(db, header, pieces)
    if (found === null) return null
    const readOwners = db.prepare(`SELECT positions.device_id, COUNT(*), MIN(positions.timestamp), MAX(positions.timestamp)
      FROM (SELECT DISTINCT value FROM json_each(?)) AS wanted CROSS JOIN positions ON positions.id = wanted.value
      WHERE +positions.mission_id = ? GROUP BY positions.device_id ORDER BY positions.device_id`).raw()
    const counts = new Map()
    let positionCount = 0
    let from = null
    let to = null
    for (const { position } of found.owners) {
      for (const [deviceId, count, first, last] of readOwners.all(JSON.stringify(readPiece(db, position).position_ids), missionId)) {
        counts.set(deviceId, (counts.get(deviceId) ?? 0) + count)
        positionCount += count
        if (from === null || first < from) from = first
        if (to === null || last > to) to = last
      }
    }
    const deviceIds = [...counts.keys()]
    const { names } = readRemovalContext(db, missionId, deviceIds)
    const summary = parseDetails(db.prepare('SELECT details_json FROM mission_events WHERE rowid = ?').pluck().get(header.position))
    const samePeople = ids => ids.every(id => counts.has(id)) && new Set(ids).size === counts.size
    return {
      positionCount, from, to, removedAt: header.timestamp, reasonThen: header.reason,
      selection: { mode: header.mode, ...Array.isArray(summary.selection?.areas) ? { areas: summary.selection.areas.map(area => ({ name: area?.name })) } : {} },
      people: deviceIds.map((deviceId, index) => ({ deviceId, name: names[index] ?? deviceId, count: counts.get(deviceId) })),
      // Lines are cut by the person each piece names, so those are redrawn as well.
      redraw: [...new Set([...deviceIds, ...found.owners.map(owner => owner.deviceId)])],
      summaryMatches: header.positionCount === positionCount && header.from === from && header.to === to
        && summary.device_count === counts.size && samePeople(found.owners.map(owner => owner.deviceId))
        // A large removal is saved without its list of people.
        && (Array.isArray(summary.device_ids) ? samePeople(summary.device_ids) : summary.device_ids === null && counts.size > MAX_SUMMARY_PEOPLE)
        && pieces.every(piece => piece.timestamp === header.timestamp),
    }
  })()
}

/**
 * Counts damaged summaries, less those whose pieces are still listed as a
 * removal of their own. Both were saved at one instant, so only an exact match
 * is the same damage. Putting the pieces back then clears both.
 */
function countLostSummaries(records, orphans, known) {
  const listed = new Map()
  for (const { timestamp } of orphans) if (known(timestamp)) listed.set(timestamp, (listed.get(timestamp) ?? 0) + 1)
  let count = 0
  for (const timestamp of records.brokenHeaders.filter(known)) {
    const left = listed.get(timestamp) ?? 0
    if (left > 0) listed.set(timestamp, left - 1)
    else count += 1
  }
  return count
}

/**
 * Works out what is removed now and, when Replay asks, what had been removed by
 * a past instant. Both share one index, and only removals in force are read.
 * A record that cannot be read in full is not applied: the breadcrumbs show,
 * and the count of unreadable records lets every surface warn about it.
 * `clock` carries what earlier Replay reads learned about the laptop clock.
 */
function readBreadcrumbRemovals(db, missionId, selectedTime = null, clock = new Map()) {
  const records = loadRemovalRecords(db, missionId)
  if (selectedTime !== null) findRemovalClockReversals(db, missionId, records, clock)
  const flags = createIdentityFlags()
  const pieces = new Map()
  const removals = []
  const orphans = [...records.pieces].filter(([id]) => !records.headers.has(id)).map(([id, own]) => ({ id, ...orphanSummary(own) }))
  const ever = () => true
  const byThen = timestamp => selectedTime !== null && timestamp <= selectedTime
  let hiddenCount = 0
  let unreadableCount = records.brokenRestores.length + countLostSummaries(records, orphans, ever)
  let unreadableThenCount = records.brokenRestores.filter(byThen).length + countLostSummaries(records, orphans, byThen)
  // A put-back with nothing to put back means the whole removal was lost, which only matters to the past.
  if (selectedTime !== null) for (const id of records.restores.keys()) if (!records.headers.has(id) && !records.pieces.has(id)) unreadableThenCount += 1
  for (const { id, ...header } of [...[...records.headers].map(([id, header]) => ({ id, ...header })), ...orphans]) {
    const restore = records.restores.get(id)
    const inForce = restore === undefined
    const inForceThen = byThen(header.timestamp) && !(restore !== undefined && byThen(restore.timestamp) &&
      (restore.certainAfter === null || selectedTime > restore.certainAfter))
    const found = inForce || inForceThen ? readVerifiedRemoval(db, header, records.pieces.get(id) ?? []) : null
    const readable = !inForce || found !== null
    if (!readable) unreadableCount += 1
    if (inForceThen && found === null) unreadableThenCount += 1
    if (found !== null) {
      const bits = (inForce ? REMOVED_NOW : 0) | (inForceThen ? REMOVED_THEN : 0)
      for (let index = 0; index < found.count; index += 1) {
        if ((flags.add(found.words, index * IDENTITY_WORDS, bits) & REMOVED_NOW) === 0 && inForce) hiddenCount += 1
      }
      if (inForce) for (const { deviceId, position } of found.owners) {
        const own = pieces.get(deviceId)
        if (own === undefined) pieces.set(deviceId, [position])
        else own.push(position)
      }
    }
    removals.push({
      id, readable, removedAt: header.timestamp, restoredAt: restore?.timestamp ?? null, reason: header.reason,
      positionCount: header.positionCount, mode: header.mode, areaNames: header.areaNames, from: header.from, to: header.to,
    })
  }
  return { removals, flags, pieces, hiddenCount, unreadableCount, unreadableThenCount, reversals: records.reversals }
}

/**
 * Visits this person's removed fixes as [time, lon, lat], by identity and one
 * piece at a time, never by scanning their whole track.
 */
function visitRemovedFixes(db, missionId, pieces, visit) {
  const read = db.prepare(`SELECT positions.timestamp, positions.lon, positions.lat FROM json_each(?) AS wanted
    CROSS JOIN positions ON positions.id = wanted.value WHERE +positions.mission_id = ?`).raw()
  for (const position of pieces) {
    const { position_ids: ids } = readPiece(db, position)
    for (const [timestamp, lon, lat] of read.all(JSON.stringify(ids), missionId)) {
      const time = Date.parse(timestamp)
      if (Number.isFinite(time)) visit(time, lon, lat)
    }
  }
}

const filters = new WeakMap()
const NO_PIECES = Object.freeze([])

/**
 * Prepares this connection to leave removed breadcrumbs out of a read. Call it
 * inside the read's own transaction. Missions and people without removals keep
 * their original query and its speed.
 */
function prepareBreadcrumbFilter(db, missionId) {
  const revision = readRemovalRevision(db, missionId)
  let state = filters.get(db)
  if (state === undefined) {
    state = { missionId: null, revision: 0, pieces: new Map(), flags: null, registered: false }
    filters.set(db, state)
  }
  if (state.missionId !== missionId || state.revision !== revision) {
    const { pieces, flags } = revision === 0 ? { pieces: new Map(), flags: null } : readBreadcrumbRemovals(db, missionId)
    Object.assign(state, { missionId, revision, pieces, flags })
  }
  if (state.pieces.size > 0 && !state.registered) {
    db.function('breadcrumb_removed', { deterministic: false }, id => state.flags?.read(id) ? 1 : 0)
    state.registered = true
  }
  return {
    revision,
    /** SQL that keeps only breadcrumbs still on the map. Omit the person to cover everybody. */
    sql: (deviceId, column = 'id') => (deviceId === undefined ? state.pieces.size > 0 : state.pieces.has(deviceId))
      ? ` AND breadcrumb_removed(${column}) = 0` : '',
    hasRemoved: deviceId => state.pieces.has(deviceId),
  }
}

/** The moments at which this person's removed fixes interrupt a line, in order. */
function readRemovedBreadcrumbTimes(db, missionId, deviceId) {
  prepareBreadcrumbFilter(db, missionId)
  const times = []
  visitRemovedFixes(db, missionId, filters.get(db).pieces.get(deviceId) ?? NO_PIECES, time => { times.push(time) })
  return Float64Array.from(times).sort()
}

const displays = new WeakMap()

/**
 * Only Replay's screen readers opt in. The archive proof never does, so its
 * sealed digest covers exactly the evidence it always has. `clock` is what earlier
 * workers learned, and is updated for the next one.
 */
function enableBreadcrumbRemovalDisplay(db, clock = new Map()) {
  displays.set(db, { key: null, record: null, clock })
}

/** Reads the removals for the selected instant once per connection and evidence generation. */
function readDisplay(db, input) {
  const display = displays.get(db)
  if (display === undefined) return null
  // Counts pieces too: they can outlive a lost summary, and Replay must then say so.
  const count = db.prepare(`SELECT COUNT(*) FROM mission_events WHERE ${REMOVAL_EVENTS}`)
    .pluck().get({ missionId: input.missionId })
  if (count === 0) return null
  const key = JSON.stringify([input.missionId, input.selectedTime, count])
  if (display.key !== key) {
    // Let the last instant go before reading the next, so two are never held.
    display.key = null
    display.record = null
    display.record = readBreadcrumbRemovals(db, input.missionId, input.selectedTime, display.clock)
    display.key = key
  }
  return display.record
}

/** Labels rows taken off the map by the selected time, or only afterwards. Never drops a row. */
function tagReplayTracks(db, input, tracks) {
  const record = readDisplay(db, input)
  if (record === null) return tracks
  return tracks.map(track => {
    const bits = track.source_type === 'traccar_fix' ? record.flags.read(track.evidence_id) : 0
    return bits === 0 ? track : { ...track, map_removal: bits & REMOVED_THEN ? 'removed' : 'later' }
  })
}

/** Warns about anything that stops Replay showing exactly what had been removed by the selected time. */
function replayRemovalLimitations(db, input) {
  const record = readDisplay(db, input)
  if (record === null) return []
  const limitations = []
  // The time shown decides first: a record put back since was still in force then.
  const count = record.unreadableThenCount || record.unreadableCount
  if (count > 0) limitations.push({
    code: 'breadcrumb_removal_unreadable', count,
    message: 'A record of breadcrumbs removed from the map could not be read. Those breadcrumbs are shown.',
  })
  if (record.reversals.length > 0) limitations.push({
    code: 'breadcrumb_removal_clock_put_back', count: record.reversals.length,
    message: 'The laptop clock was put back before breadcrumbs were removed or put back. Some clock times happened twice, so Replay may not show exactly which breadcrumbs were on the map then. Tick Show breadcrumbs already removed to check them.',
  })
  return limitations
}

module.exports = {
  MAX_SUMMARY_PEOPLE, REMOVAL_EVENTS, REMOVED, REMOVED_PART, RESTORED,
  createRemovalDigest, createRemovalEventId, enableBreadcrumbRemovalDisplay, parseDetails, prepareBreadcrumbFilter, readBreadcrumbRemovals,
  readRemovalContext, readRemovalRevision, readRemovalUndo, readRemovedBreadcrumbTimes, replayRemovalLimitations, splitRemovalParts, tagReplayTracks, visitRemovedFixes,
}
