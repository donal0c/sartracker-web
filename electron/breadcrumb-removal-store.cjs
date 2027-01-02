'use strict'

const { randomUUID } = require('node:crypto')

const { normalizeBreadcrumbSelection } = require('../shared/breadcrumb-selection.mjs')
const { createBreadcrumbRemovalRunner } = require('./breadcrumb-removal-runner.cjs')
const { REMOVAL_EVENTS, REMOVED, REMOVED_PART, RESTORED, parseDetails, readRemovalRevision } = require('./breadcrumb-removals.cjs')

const MAX_REASON_BYTES = 4_000
const MAX_HEADER_BYTES = 60 * 1024
const STALE_PREVIEW = 'This preview is out of date. Nothing was removed. Preview the breadcrumbs again.'
const CHANGED_AREA = 'A chosen search area was changed or taken off the map after this preview. Nothing was removed. Preview the breadcrumbs again.'
// The live mission and one in Mission Review. Each holds up to 200,000 identities.
const MAX_HELD_PREVIEWS = 2

/**
 * Owns breadcrumb removals. Reads run in workers; each change is one short
 * transaction behind the store's own mission and correction checks.
 */
function createBreadcrumbRemovalStore({ db, databasePath, workerPath, write, assertWritable, insertEvent, readTimestamp, recordCoverageChange, trackRead }) {
  const runner = createBreadcrumbRemovalRunner({ databasePath, workerPath })
  // The newest preview of each mission. Anything that could change its meaning drops it.
  const held = new Map()
  const previewing = new Map()

  /** Refuses a removal if any outline it was worked out from is no longer the saved one. */
  function assertSameAreas(missionId, outlines) {
    const read = db.prepare(`SELECT geometry_json FROM drawings
      WHERE id = ? AND mission_id = ? AND type IN ('search_area', 'search_sector') AND retired_at IS NULL`).pluck()
    for (const { id, outline } of outlines) if (read.get(id, missionId) !== outline) throw new Error(CHANGED_AREA)
  }

  /** Redraws every stored line for these people, whatever span the last build covered. */
  function refreshCoverage(missionId, timestamp, deviceIds) {
    const bump = db.prepare(`UPDATE coverage_chunks SET content_rev = content_rev + 1, updated_at = ?
      WHERE mission_id = ? AND device_id = ?`)
    for (const deviceId of deviceIds) bump.run(timestamp, missionId, deviceId)
    recordCoverageChange(missionId, timestamp)
  }

  return {
    readBreadcrumbRemovals: async id => {
      const missionId = requireId(id)
      // A read still waiting to start will see everything saved by now, so share it.
      return trackRead(missionId, () => (runner.findQueued('state', missionId) ?? runner.run('state', { missionId })).promise)
    },
    /** Returns what would go. Only a mission's newest preview can be confirmed. */
    previewBreadcrumbRemoval: async input => {
      const { missionId } = normalizeBreadcrumbSelection(input)
      assertWritable(missionId)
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
      const current = held.get(missionId)
      if (current === undefined || current.token !== input.token) throw new Error(STALE_PREVIEW)
      const { preview, record } = current
      if (preview.positionCount === 0) throw new Error('There are no breadcrumbs to remove in this selection.')
      const removalId = randomUUID()
      const header = {
        removal_id: removalId, version: 1, reason, position_count: preview.positionCount, device_count: preview.devices.length,
        // Names the people while that stays small. Otherwise putting them back redraws everybody.
        device_ids: preview.devices.length <= 100 ? preview.devices.map(device => device.deviceId) : null,
        part_count: record.parts.length, from: preview.from, to: preview.to, digest: record.digest, selection: record.selection,
      }
      if (Buffer.byteLength(JSON.stringify(header), 'utf8') > MAX_HEADER_BYTES) {
        throw new Error('This selection is too detailed to record. Choose fewer areas at a time.')
      }
      const result = await write(missionId, () => {
        assertWritable(missionId)
        if (held.get(missionId) !== current || readRemovalRevision(db, missionId) !== preview.revision) throw new Error(STALE_PREVIEW)
        assertSameAreas(missionId, record.outlines)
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
      return write(missionId, () => {
        assertWritable(missionId)
        let header = null
        for (const event of db.prepare(`SELECT event_type, details_json FROM mission_events
          WHERE mission_id = ? AND ${REMOVAL_EVENTS} AND event_type IN ('${REMOVED}', '${RESTORED}') ORDER BY rowid`).all(missionId)) {
          const details = parseDetails(event.details_json)
          if (details?.removal_id !== removalId) continue
          if (event.event_type === RESTORED) throw new Error('These breadcrumbs are already back on the map.')
          header = details
        }
        // The summary can be lost while its pieces remain. Putting it back clears that damage.
        if (header === null && db.prepare(`SELECT 1 FROM mission_events WHERE mission_id = ? AND ${REMOVAL_EVENTS}
          AND event_type = '${REMOVED_PART}' AND json_valid(details_json) AND json_extract(details_json, '$.removal_id') = ? LIMIT 1`)
          .get(missionId, removalId) !== undefined) header = { position_count: null, device_ids: null }
        if (header === null) throw new Error('This removal is not in the mission record.')
        const timestamp = readTimestamp(missionId)
        insertEvent(missionId, RESTORED, timestamp, { removal_id: removalId, position_count: header.position_count })
        refreshCoverage(missionId, timestamp, Array.isArray(header.device_ids) ? header.device_ids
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
