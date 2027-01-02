'use strict'

const { createHash, randomUUID } = require('node:crypto')

const { normalizeBreadcrumbSelection } = require('../shared/breadcrumb-selection.mjs')
const { readReason } = require('./admin-approval.cjs')
const { createBreadcrumbRemovalRunner } = require('./breadcrumb-removal-runner.cjs')
const { MAX_SUMMARY_PEOPLE, REMOVAL_EVENTS, REMOVED, REMOVED_PART, RESTORED, parseDetails, readRemovalContext, readRemovalRevision } = require('./breadcrumb-removals.cjs')

const MAX_REASON_BYTES = 4_000
const MAX_HEADER_BYTES = 60 * 1024
const STALE_PREVIEW = 'This preview is out of date. Nothing was removed. Preview the breadcrumbs again.'
const CHANGED_AREA = 'A chosen search area was changed or taken off the map after this preview. Nothing was removed. Preview the breadcrumbs again.'
const CHANGED_PASS = 'A search pass was changed after this preview. Nothing was removed. Preview the breadcrumbs again.'
const CHANGED_NAME = 'The name of a person in this preview was changed. Nothing was removed. Preview the breadcrumbs again.'
// The live mission and one in Mission Review. Each holds up to 200,000 identities.
const MAX_HELD_PREVIEWS = 2

/**
 * Owns breadcrumb removals. Reads run in workers; each change is one short
 * transaction behind the store's own mission and correction checks.
 */
function createBreadcrumbRemovalStore({ db, databasePath, workerPath, write, assertWritable, assertPreviewable, insertEvent, readTimestamp, recordCoverageChange, trackRead }) {
  const runner = createBreadcrumbRemovalRunner({ databasePath, workerPath })
  // The newest preview of each mission. Anything that could change its meaning drops it.
  const held = new Map()
  const previewing = new Map()

  /** Refuses a preview once anything it was worked out from, or says, is no longer what is saved. */
  function assertCurrent(missionId, current) {
    const { preview, record } = current
    if (held.get(missionId) !== current || readRemovalRevision(db, missionId) !== preview.revision) throw new Error(STALE_PREVIEW)
    const readArea = db.prepare(`SELECT name, geometry_json FROM drawings
      WHERE id = ? AND mission_id = ? AND type IN ('search_area', 'search_sector') AND retired_at IS NULL`)
    for (const { id, name, outline } of record.outlines) {
      const area = readArea.get(id, missionId)
      if (area?.geometry_json !== outline || area.name !== name) throw new Error(CHANGED_AREA)
    }
    const { names, passes } = readRemovalContext(db, missionId, preview.devices.map(({ deviceId }) => deviceId))
    if (passes !== record.passes) throw new Error(CHANGED_PASS)
    if (names.some((name, index) => name !== record.names[index])) throw new Error(CHANGED_NAME)
  }

  /** Works out from the recorded positions what an undo returns, away from the main thread: a removal can hold 8 MB. Null if damaged. */
  const readUndo = (missionId, removalId) => trackRead(missionId, () => runner.run('undo', { missionId, removalId }).promise)

  /** Redraws every stored line for these people, whatever span the last build covered. */
  function refreshCoverage(missionId, timestamp, deviceIds) {
    const bump = db.prepare(`UPDATE coverage_chunks SET content_rev = content_rev + 1, updated_at = ?
      WHERE mission_id = ? AND device_id = ?`)
    for (const deviceId of deviceIds) bump.run(timestamp, missionId, deviceId)
    recordCoverageChange(missionId, timestamp)
  }

  /** Refuses an undo unless the removal is recorded and still in force. Its summary may be lost. */
  function assertRemovalInForce(missionId, removalId) {
    let found = false
    for (const event of db.prepare(`SELECT event_type, details_json FROM mission_events
      WHERE ${REMOVAL_EVENTS} AND event_type IN ('${REMOVED}', '${RESTORED}') ORDER BY +rowid`).all({ missionId })) {
      if (parseDetails(event.details_json)?.removal_id !== removalId) continue
      if (event.event_type === RESTORED) throw new Error('These breadcrumbs are already back on the map.')
      found = true
    }
    // The summary can be lost while its pieces remain. Putting it back clears that damage.
    if (!found && db.prepare(`SELECT 1 FROM mission_events WHERE ${REMOVAL_EVENTS}
      AND event_type = '${REMOVED_PART}' AND json_valid(details_json) AND json_extract(details_json, '$.removal_id') = @removalId LIMIT 1`)
      .get({ missionId, removalId }) !== undefined) found = true
    if (!found) throw new Error('This removal is not in the mission record.')
  }

  return {
    /** What two admins need to see about a removal, read from the held preview and never from the request. */
    describeRemoval({ missionId, token }) {
      const current = held.get(missionId)
      if (current === undefined || current.token !== token) throw new Error(STALE_PREVIEW)
      assertCurrent(missionId, current)
      const { preview, record } = current
      return {
        positionCount: preview.positionCount, selection: record.selection, from: preview.from, to: preview.to,
        searchPassCount: preview.searchPassCount,
        people: preview.devices.map(({ deviceId, count }, index) => ({ name: record.names[index] ?? deviceId, count })),
      }
    },
    /** What two admins need to see about putting breadcrumbs back, or null if the removal is damaged. */
    async describeRestore({ missionId, removalId }) {
      assertRemovalInForce(missionId, removalId)
      return readUndo(missionId, removalId)
    },
    readBreadcrumbRemovals: async id => {
      const missionId = requireId(id)
      // A read still waiting to start will see everything saved by now, so share it.
      return trackRead(missionId, () => (runner.findQueued('state', missionId) ?? runner.run('state', { missionId })).promise)
    },
    /** Returns what would go. Only a mission's newest preview can be confirmed. */
    previewBreadcrumbRemoval: async input => {
      const { missionId } = normalizeBreadcrumbSelection(input)
      assertPreviewable(missionId)
      held.delete(missionId)
      const earlier = previewing.get(missionId)
      if (earlier !== undefined) runner.cancel(earlier, new Error('A newer preview replaced this one.'))
      let task
      try {
        const { record, ...preview } = await trackRead(missionId, () => {
          task = runner.run('preview', input)
          previewing.set(missionId, task)
          return task.promise
        })
        const token = randomUUID()
        if (previewing.get(missionId) === task) {
          held.set(missionId, { token, preview, record })
          if (held.size > MAX_HELD_PREVIEWS) held.delete(held.keys().next().value)
        }
        return { ...preview, token }
      } finally {
        if (previewing.get(missionId) === task) previewing.delete(missionId)
      }
    },
    /** Forgets a finished preview by its token, or stops the one still being worked out for a mission. */
    cancelBreadcrumbRemovalPreview: async preview => {
      if (typeof preview === 'object' && preview !== null) {
        const task = previewing.get(requireId(preview.missionId))
        if (task === undefined) return false
        previewing.delete(preview.missionId)
        runner.cancel(task, new Error('This preview was cancelled. Nothing was removed.'))
        return true
      }
      for (const [missionId, entry] of held) if (entry.token === preview) return held.delete(missionId)
      return false
    },
    confirmBreadcrumbRemoval: async input => {
      const missionId = requireId(input?.missionId)
      const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
      if (reason === '') throw new Error('Enter a reason for removing these breadcrumbs.')
      if (Buffer.byteLength(reason, 'utf8') > MAX_REASON_BYTES) throw new Error('The reason is too long. Shorten it and try again.')
      // The same rule as for admins, so that a removal saved now can still be described and put back after Finish.
      if (readReason(reason, MAX_REASON_BYTES) === null) throw new Error('The reason has characters that cannot be saved. Nothing was removed. Type it again.')
      const current = held.get(missionId)
      if (current === undefined || current.token !== input.token) throw new Error(STALE_PREVIEW)
      const { preview, record } = current
      if (preview.positionCount === 0) throw new Error('There are no breadcrumbs to remove in this selection.')
      const removalId = randomUUID()
      const header = {
        removal_id: removalId, version: 1, reason, position_count: preview.positionCount, device_count: preview.devices.length,
        // Names the people while that stays small. Otherwise putting them back redraws everybody.
        device_ids: preview.devices.length <= MAX_SUMMARY_PEOPLE ? preview.devices.map(device => device.deviceId) : null,
        part_count: record.parts.length, from: preview.from, to: preview.to, digest: record.digest, selection: record.selection,
      }
      if (Buffer.byteLength(JSON.stringify(header), 'utf8') > MAX_HEADER_BYTES) {
        throw new Error('This selection is too detailed to record. Choose fewer areas at a time.')
      }
      const result = await write(missionId, () => {
        assertCurrent(missionId, current)
        // Last, so that admins are never asked for a change that could not be saved.
        assertWritable(missionId)
        const timestamp = readTimestamp(missionId)
        insertEvent(missionId, REMOVED, timestamp, header)
        for (const [part, entry] of record.parts.entries()) {
          insertEvent(missionId, REMOVED_PART, timestamp, { removal_id: removalId, part, ...entry })
        }
        refreshCoverage(missionId, timestamp, preview.devices.map(device => device.deviceId))
        return { removalId, positionCount: preview.positionCount }
      })
      if (held.get(missionId) === current) held.delete(missionId)
      return result
    },
    restoreBreadcrumbRemoval: async input => {
      const missionId = requireId(input?.missionId)
      const removalId = requireId(input.removalId)
      assertPreviewable(missionId)
      assertRemovalInForce(missionId, removalId)
      const undo = await readUndo(missionId, removalId)
      // Everything the admins are shown, so that an approval of anything else is not used.
      const shown = createHash('sha256').update(JSON.stringify(undo)).digest('hex')
      return write(missionId, () => {
        assertRemovalInForce(missionId, removalId)
        assertWritable(missionId, shown)
        const timestamp = readTimestamp(missionId)
        insertEvent(missionId, RESTORED, timestamp, undo !== null
          ? { removal_id: removalId, position_count: undo.positionCount }
          // Maps never applied a damaged removal, so nothing comes back.
          : { removal_id: removalId, position_count: null, damaged: true })
        refreshCoverage(missionId, timestamp, undo !== null ? undo.redraw
          // A damaged summary cannot say whose lines changed.
          : db.prepare('SELECT DISTINCT device_id FROM coverage_chunks WHERE mission_id = ?').all(missionId).map(row => row.device_id))
        return { removalId }
      })
    },
    /** Refuses new reads and stops the rest. The store waits for them through its tracked reads. */
    close() {
      held.clear()
      runner.close()
    },
  }
}

/** Requires one plain record identity. */
function requireId(value) {
  if (typeof value !== 'string' || value === '' || value.length > 200) throw new Error('The mission record is not valid.')
  return value
}

module.exports = { createBreadcrumbRemovalStore }
