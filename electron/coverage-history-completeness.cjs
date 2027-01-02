const { readRemovalRevision } = require('./breadcrumb-removals.cjs')

/**
 * Checks durable reconciliation against the retained mission window using only
 * bounded mission, checkpoint and coverage-ledger metadata. Roster selection
 * cannot erase a checkpoint or a device already represented in saved coverage.
 *
 * Returns null when all of it was read; 'before_finish' when every device was
 * read through everything the app asked for or holds, and only the stretch from
 * there to Finish, however long, was not; and 'incomplete' for anything else [DON-472].
 */
function findCoverageHistoryGap(database, missionId, inventoryDeviceIds) {
  const mission = database.prepare('SELECT start_time, pause_time, finish_time FROM missions WHERE id = ?').get(missionId)
  if (mission === undefined) return 'incomplete'
  const checkpoints = database.prepare(`SELECT device_id, history_from, reconciled_until, requested_from, requested_until
    FROM tracking_history_checkpoints WHERE mission_id = ?`).all(missionId)
  const chunks = database.prepare(`SELECT device_id, min_ts, max_ts FROM coverage_chunks
    WHERE mission_id = ?`).all(missionId)
  const byDevice = new Map(checkpoints.map((checkpoint) => [checkpoint.device_id, checkpoint]))
  const deviceIds = new Set([...inventoryDeviceIds, ...byDevice.keys(), ...chunks.map((chunk) => chunk.device_id)])
  const windowStart = Date.parse(mission.start_time)
  const windowEnd = mission.finish_time ?? mission.pause_time
  if (!Number.isFinite(windowStart)) return 'incomplete'
  // Coverage bounds leave out removed breadcrumbs. Those fixes were still
  // received, so they still count towards how much history had to be read.
  const readNewest = readRemovalRevision(database, missionId) === 0 ? null
    : database.prepare(`SELECT timestamp FROM positions WHERE mission_id = ? AND device_id = ?
      AND timestamp_source = 'fix' AND (lat <> 0 OR lon <> 0) ORDER BY timestamp DESC LIMIT 1`)
  let gap = null
  for (const deviceId of deviceIds) {
    const checkpoint = byDevice.get(deviceId)
    if (checkpoint === undefined) return 'incomplete'
    const from = Date.parse(checkpoint.history_from)
    const until = Date.parse(checkpoint.reconciled_until)
    const requestedUntil = Date.parse(checkpoint.requested_until)
    const requiredFrom = Date.parse(checkpoint.requested_from)
    const latestRetained = chunks.filter((chunk) => chunk.device_id === deviceId)
      .reduce((latest, chunk) => chunk.max_ts === null ? latest : Math.max(latest, Date.parse(chunk.max_ts)),
        Math.max(requestedUntil, Date.parse(readNewest?.get(missionId, deviceId)?.timestamp ?? checkpoint.requested_until)))
    const requiredUntil = windowEnd === null ? latestRetained : Math.max(latestRetained, Date.parse(windowEnd))
    if (!Number.isFinite(requiredUntil) || !Number.isFinite(requiredFrom)) return 'incomplete'
    if (!Number.isFinite(from) || !Number.isFinite(until) || from > requiredFrom) return 'incomplete'
    if (until >= requiredUntil) continue
    if (mission.finish_time === null || until < latestRetained) return 'incomplete'
    gap = 'before_finish'
  }
  return gap
}

/** Whether any of the mission's history is not known to have been read. */
function hasUnreconciledCoverageHistory(database, missionId, inventoryDeviceIds) {
  return findCoverageHistoryGap(database, missionId, inventoryDeviceIds) !== null
}

/**
 * Withdraws the claim that open missions' saved history is complete, after a
 * window or app was lost. A reply it had received but not saved may be missing
 * from a range already marked complete, and nothing on disk says which. Each
 * device's history reads as unreconciled until tracking has read it again from
 * its start, which also saves anything lost [DON-462]. Must run in a transaction.
 * Returns the number of devices affected, per mission.
 */
function withdrawOpenMissionHistoryClaims(database, updatedAt) {
  const affected = database.prepare(`SELECT checkpoint.mission_id, COUNT(*) AS device_count
    FROM tracking_history_checkpoints AS checkpoint
    JOIN missions ON missions.id = checkpoint.mission_id
    WHERE missions.status IN ('active', 'paused') AND checkpoint.reconciled_until > checkpoint.history_from
    GROUP BY checkpoint.mission_id`).all()
  const withdraw = database.prepare(`UPDATE tracking_history_checkpoints
    SET reconciled_until = history_from, updated_at = ?
    WHERE mission_id = ? AND reconciled_until > history_from`)
  for (const { mission_id: missionId } of affected) withdraw.run(updatedAt, missionId)
  return affected.map((row) => ({ missionId: row.mission_id, deviceCount: row.device_count }))
}

module.exports = { findCoverageHistoryGap, hasUnreconciledCoverageHistory, withdrawOpenMissionHistoryClaims }
