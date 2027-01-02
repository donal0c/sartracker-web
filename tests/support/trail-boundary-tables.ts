/** Minimal real tables used by the tile worker in isolated SQLite fixtures. */
export const TRAIL_BOUNDARY_TABLES = `
  CREATE TABLE ingest_anomalies (mission_id TEXT, device_id TEXT, kind TEXT, reason_class TEXT, canonical_payload_json TEXT);
  CREATE TABLE mission_events (id TEXT PRIMARY KEY, mission_id TEXT, event_type TEXT, timestamp TEXT, details_json TEXT);
  CREATE TABLE mission_participants (mission_id TEXT, traccar_device_id TEXT, mission_team_id TEXT,
    effective_from TEXT, removed_at TEXT);
  CREATE TABLE mission_group_membership_events (mission_id TEXT, traccar_device_id TEXT, mission_team_id TEXT,
    observed_at TEXT, change TEXT, sequence INTEGER);
  CREATE TABLE participant_backfill_checkpoints (mission_id TEXT, traccar_device_id TEXT,
    window_from TEXT, window_to TEXT);
`
