'use strict'

/**
 * Works out the latest time the laptop clock had already shown before each
 * removal and put-back, in save order. Replay needs it to tell when the clock
 * was put back.
 *
 * No index covers this on a store upgraded from an earlier release, or on its
 * archives, so it takes one walk of the audit log however many changes there
 * are. Each Replay read has its own short-lived worker, so what one learned is
 * handed to the next (createRemovalClockMemory) and only newer events are read.
 *
 * What was learned is exact, not assumed, while two things hold. Events are only
 * ever added at the end and never change their time, so an earlier reading can
 * only be lost by cleanup: the event that gave it must still be there. And the
 * log must not be shorter than it was, which would mean an earlier copy of the
 * mission is now open under the same path. Otherwise the log is read again.
 */
const MAX_REMEMBERED_MISSIONS = 4

/**
 * Returns the highest earlier clock reading for each change, by its position in
 * the log, or null if there is none. A typed mission start is not a reading.
 * `memory` holds what earlier reads learned, by mission, and is brought up to date.
 *
 * @param {object} db
 * @param {string} missionId
 * @param {readonly { eventId: string, position: number }[]} changes
 * @param {Map<string, { tail: number, readings: Map<string, object> }>} memory
 */
function readEarlierClocks(db, missionId, changes, memory) {
  const highest = new Map()
  if (changes.length === 0) return highest
  const tail = db.prepare('SELECT MAX(rowid) FROM mission_events').pluck().get()
  const known = memory.get(missionId)
  const trusted = known !== undefined && known.tail <= tail ? known.readings : new Map()
  const timeOf = db.prepare('SELECT timestamp FROM mission_events WHERE rowid = ?').pluck()
  // SQLite takes the bare rowid from the row that holds the maximum.
  const walk = db.prepare(`SELECT MAX(timestamp) AS time, rowid AS source FROM mission_events NOT INDEXED
    WHERE rowid >= ? AND rowid < ? AND mission_id = ? AND event_type <> 'mission_created'`)
  const readings = new Map()
  let learned = false
  let from = Number.MIN_SAFE_INTEGER
  let latest = { time: null, source: null }
  for (const { eventId, position } of [...changes].sort((a, b) => a.position - b.position)) {
    const reading = trusted.get(eventId)
    if (reading?.position === position && (reading.source === null || timeOf.get(reading.source) === reading.time)) latest = reading
    else {
      const next = walk.get(from, position, missionId)
      if (next.time !== null && (latest.time === null || next.time > latest.time)) latest = next
      learned = true
    }
    from = position
    highest.set(position, latest.time)
    readings.set(eventId, { position, time: latest.time, source: latest.source })
  }
  if (learned) memory.set(missionId, { tail, readings })
  return highest
}

/** Keeps what Replay workers learned for the last few missions opened, each by its own store or archive. */
function createRemovalClockMemory() {
  const missions = new Map()
  const keyOf = (databasePath, missionId) => JSON.stringify([databasePath, missionId])
  return {
    /** Worker options that hand over what is known, or nothing. */
    give(databasePath, missionId) {
      const known = missions.get(keyOf(databasePath, missionId))
      return known === undefined ? {} : { removalClock: new Map([[missionId, known]]) }
    },
    /** Keeps what a worker reported. */
    keep(databasePath, missionId, learned) {
      const known = learned instanceof Map ? learned.get(missionId) : undefined
      if (known === undefined) return
      const key = keyOf(databasePath, missionId)
      missions.delete(key)
      missions.set(key, known)
      if (missions.size > MAX_REMEMBERED_MISSIONS) missions.delete(missions.keys().next().value)
    },
  }
}

module.exports = { createRemovalClockMemory, readEarlierClocks }
