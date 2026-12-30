'use strict'

/**
 * Lookup indexes that exist only in the live store. They hold no evidence and
 * are not part of archive format 13, so archive creation omits them, but only
 * when a stored definition matches exactly. The live migration runs these same
 * definitions, which keeps the two from drifting apart.
 */
const LIVE_ONLY_INDEX_SQL = Object.freeze({
  // Keeps recovery and tile rebuilds proportional to suspect rows [DON-400].
  idx_positions_zero_pair:
    'CREATE INDEX idx_positions_zero_pair ON positions(mission_id, device_id, timestamp) WHERE lat = 0 AND lon = 0',
  // SQLite checks both tables for every deleted audit event. Without these,
  // cleanup reads all stored GPX and object history per event [audit P5].
  idx_gpx_revisions_audit_event:
    'CREATE INDEX idx_gpx_revisions_audit_event ON gpx_import_revisions(audit_event_id)',
  idx_mission_object_versions_audit_event:
    'CREATE INDEX idx_mission_object_versions_audit_event ON mission_object_versions(audit_event_id)',
})

/** Creates any missing live-only index inside the caller's migration transaction. */
function installLiveOnlyIndexes(db) {
  for (const sql of Object.values(LIVE_ONLY_INDEX_SQL)) {
    db.exec(sql.replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS '))
  }
}

module.exports = { LIVE_ONLY_INDEX_SQL, installLiveOnlyIndexes }
