'use strict'

/**
 * Lookup indexes that exist only in the live store. They hold no evidence and
 * are not part of archive format 13, so archive creation omits them, but only
 * when a stored definition matches exactly. The live store runs these same
 * definitions, which keeps the two from drifting apart. An older build cannot
 * archive a store holding an index it does not know, so adding one here needs a
 * new store schema version.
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
  // Every map read asks whether breadcrumbs were removed. Without this it
  // would read the whole audit history each time.
  idx_mission_events_breadcrumb_removals:
    "CREATE INDEX idx_mission_events_breadcrumb_removals ON mission_events(mission_id, event_type) WHERE event_type >= 'breadcrumbs_' AND event_type < 'breadcrumbs`'",
})

const AUDIT_EVENT_INDEX_TABLES = Object.freeze({
  idx_gpx_revisions_audit_event: 'gpx_import_revisions',
  idx_mission_object_versions_audit_event: 'mission_object_versions',
})
const AUDIT_EVENT_WARM_ROWS = 16

/**
 * Installs live-only indexes during the startup migration. Only a new store
 * gets the audit-event indexes here. Building them on an existing store reads
 * every stored GPX file, which must not count against the startup deadline, so
 * cleanup builds them when it first needs them.
 */
function installLiveOnlyIndexes(db, isNewStore) {
  for (const [name, sql] of Object.entries(LIVE_ONLY_INDEX_SQL)) {
    if (!isNewStore && Object.hasOwn(AUDIT_EVENT_INDEX_TABLES, name)) continue
    createIndexIfMissing(db, sql)
  }
}

/** Lists the audit-event indexes that this store does not have yet. */
function listMissingAuditEventIndexes(db) {
  const find = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
  return Object.keys(AUDIT_EVENT_INDEX_TABLES).filter((name) => find.get(name) === undefined)
}

/**
 * Reads the indexed column a few rows at a time without the write lock. The
 * column sits behind each stored GPX file, so this brings those pages into the
 * file cache and the index build holds the lock for less time.
 */
async function warmAuditEventColumn(db, indexName, betweenPages) {
  const page = db.prepare(`SELECT rowid AS position, audit_event_id
    FROM ${AUDIT_EVENT_INDEX_TABLES[indexName]} WHERE rowid > ? ORDER BY rowid LIMIT ${AUDIT_EVENT_WARM_ROWS}`)
  let cursor = 0
  while (true) {
    await betweenPages()
    const next = page.all(cursor).at(-1)?.position
    // This read is only an optimisation; stop at any rowid it cannot page past.
    if (!Number.isSafeInteger(next) || next <= cursor) return
    cursor = next
  }
}

/** Builds one audit-event index in its own write transaction. */
function createAuditEventIndex(db, indexName) {
  createIndexIfMissing(db, LIVE_ONLY_INDEX_SQL[indexName])
}

/** Runs one exact definition unless an index of that name already exists. */
function createIndexIfMissing(db, sql) {
  db.prepare(sql.replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS ')).run()
}

module.exports = {
  LIVE_ONLY_INDEX_SQL,
  createAuditEventIndex,
  installLiveOnlyIndexes,
  listMissingAuditEventIndexes,
  warmAuditEventColumn,
}
