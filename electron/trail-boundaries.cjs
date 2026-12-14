const { createTrailBoundaries } = require('../shared/trail-path.mjs')

/** Recovery holds are automatic, not a coordinator stopping and restarting a search. */
function readTrailPauses(db, missionId) {
  const events = db.prepare(`SELECT timestamp, details_json FROM mission_events
    WHERE mission_id = ? AND event_type IN ('mission_paused', 'mission_resumed')
    ORDER BY timestamp`).all(missionId)
  return events.filter(event => {
    try {
      const reason = event.details_json ? JSON.parse(event.details_json)?.reason : null
      return reason !== 'recovery_hold' && reason !== 'recovery_resume'
    } catch {
      // Like isOnRecoveryHold, count an unrecognised pause as an operator break.
      return true
    }
  }).map(event => event.timestamp)
}

/** Read pauses and membership once per worker build, never once per fix. */
function readTrailBoundaries(db, missionId) {
  const memberCuts = createTrailBoundaries(
    readTrailPauses(db, missionId), [],
    db.prepare(`SELECT traccar_device_id, mission_team_id, effective_from, removed_at
      FROM mission_participants WHERE mission_id = ?`).all(missionId),
    db.prepare(`SELECT traccar_device_id, mission_team_id, observed_at, change, COALESCE(sequence, rowid) AS sequence
      FROM mission_group_membership_events WHERE mission_id = ?`).all(missionId),
    db.prepare(`SELECT traccar_device_id, window_from, window_to
      FROM participant_backfill_checkpoints WHERE mission_id = ?`).all(missionId),
  )
  // An outing edit can move a boundary between two unassigned fixes
  // without moving either fix. Read it in the same transaction as the rows.
  const outings = db.prepare('SELECT started_at, ended_at FROM outings WHERE mission_id = ?')
  return (deviceId, period) => {
    const cuts = memberCuts(deviceId)
    if (period === 'outing') return cuts
    const times = [...cuts]
    for (const outing of outings.all(missionId)) {
      times.push(Date.parse(outing.started_at))
      if (outing.ended_at !== null) times.push(Date.parse(outing.ended_at))
    }
    return times.sort((a, b) => a - b)
  }
}

/** Invalidate a built or in-flight line if a new boundary can change its shape. */
function invalidateTrailGeometry(db, missionId, updatedAt, from, devices) {
  const statement = db.prepare(`UPDATE coverage_chunks SET content_rev = content_rev + 1, updated_at = ?
    WHERE mission_id = ? AND (built_rev IS NULL OR built_rev <> content_rev OR max_ts >= ?)
    ${devices === undefined ? '' : 'AND device_id = ?'}`)
  if (devices === undefined) return statement.run(updatedAt, missionId, from).changes
  let affected = 0
  for (const id of new Set(devices)) affected += statement.run(updatedAt, missionId, from, id).changes
  return affected
}

module.exports = { readTrailPauses, readTrailBoundaries, invalidateTrailGeometry }
