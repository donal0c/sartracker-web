/**
 * Checks durable reconciliation against the retained mission window using only
 * bounded mission, checkpoint and coverage-ledger metadata. Roster selection
 * cannot erase a checkpoint or a device already represented in saved coverage.
 *
 * Returns null when all of it was read; 'before_finish' when every device was
 * read through everything the app asked for or holds, and only the stretch from
 * there to Finish, however long, was not; 'interrupted' for a pending reread
 * after renderer loss, and 'incomplete' for anything else [DON-472].
 */
function findCoverageHistoryGap(database, missionId, inventoryDeviceIds) {
  const mission = database.prepare('SELECT start_time, pause_time, finish_time FROM missions WHERE id = ?').get(missionId)
  if (mission === undefined) return 'incomplete'
  const checkpoints = database.prepare(`SELECT device_id, history_from, reconciled_until, requested_from, requested_until, recheck_until
    FROM tracking_history_checkpoints WHERE mission_id = ?`).all(missionId)
  if (checkpoints.some(row => row.recheck_until !== null)) return 'interrupted'
  const chunks = database.prepare(`SELECT device_id, min_ts, max_ts FROM coverage_chunks
    WHERE mission_id = ?`).all(missionId)
  const byDevice = new Map(checkpoints.map((checkpoint) => [checkpoint.device_id, checkpoint]))
  const deviceIds = new Set([...inventoryDeviceIds, ...byDevice.keys(), ...chunks.map((chunk) => chunk.device_id)])
  const windowStart = Date.parse(mission.start_time)
  const windowEnd = mission.finish_time ?? mission.pause_time
  if (!Number.isFinite(windowStart)) return 'incomplete'
  let gap = null
  for (const deviceId of deviceIds) {
    const checkpoint = byDevice.get(deviceId)
    if (checkpoint === undefined) return 'incomplete'
    const from = Date.parse(checkpoint.history_from)
    const until = Date.parse(checkpoint.reconciled_until)
    const requestedUntil = Date.parse(checkpoint.requested_until)
    const requiredFrom = Date.parse(checkpoint.requested_from)
    const latestRetained = chunks.filter((chunk) => chunk.device_id === deviceId)
      .reduce((latest, chunk) => chunk.max_ts === null ? latest : Math.max(latest, Date.parse(chunk.max_ts)), requestedUntil)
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

/** Checks only the frozen ranges from an interrupted session, never the moving live edge. */
function needsHistoryRecheck(database, missionId) {
  return database.prepare(`SELECT 1 FROM tracking_history_checkpoints
    WHERE mission_id = ? AND recheck_until IS NOT NULL LIMIT 1`).get(missionId) !== undefined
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
  // Even a first request without an answer may have had a reply in memory.
  // Freeze the pre-loss target so subsequent live requests cannot move it.
  const start = 'MIN(history_from, COALESCE(requested_from, history_from))'
  const target = 'MAX(reconciled_until, COALESCE(requested_until, reconciled_until), COALESCE(recheck_until, reconciled_until))'
  const changed = `(${target} > ${start} AND
    (reconciled_until > ${start} OR recheck_until IS NULL OR recheck_until < ${target}))`
  const affected = database.prepare(`SELECT checkpoint.mission_id, COUNT(*) AS device_count
    FROM tracking_history_checkpoints AS checkpoint
    JOIN missions ON missions.id = checkpoint.mission_id
    WHERE missions.status IN ('active', 'paused') AND ${changed}
    GROUP BY checkpoint.mission_id`).all()
  const withdraw = database.prepare(`UPDATE tracking_history_checkpoints
    SET recheck_until = ${target}, history_from = ${start}, reconciled_until = ${start}, updated_at = ?
    WHERE mission_id = ? AND ${changed}`)
  for (const { mission_id: missionId } of affected) withdraw.run(updatedAt, missionId)
  return affected.map((row) => ({ missionId: row.mission_id, deviceCount: row.device_count }))
}

module.exports = { findCoverageHistoryGap, hasUnreconciledCoverageHistory, needsHistoryRecheck, withdrawOpenMissionHistoryClaims }
