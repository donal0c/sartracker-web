const { savedPositionGapCount, checkSavedGpx } = require('./gpx-saved-integrity.cjs')

// Only UI workers opt in. Never change the original evidence or the semantic digest sealed in an archive.
const displays = new WeakMap()

/** Register a filter on this read-only connection for source ordinals explicitly rejected in old files. */
function enableGpxDisplay(database, cache = new Map()) {
  const state = { cache, excluded: new Map(), warnings: [], additions: new Map() }
  displays.set(database, state)
  database.function('gpx_position_usable', (id, segment, point) => {
    const omitted = state.excluded.get(id)
    return omitted === 'all' || omitted?.has(`${segment}:${point}`) ? 0 : 1
  })
  return state
}

/** Recheck the same eligible revision as the track query, including the selected outing and retire time. */
function prepareGpxDisplay(database, input, order, visible, filter) {
  const state = displays.get(database)
  if (!state) return
  state.excluded.clear()
  state.warnings = []
  const sources = database.prepare(`WITH eligible AS (
      SELECT revisions.import_id, revisions.source_revision_sequence, revisions.outing_id,
        ROW_NUMBER() OVER (PARTITION BY revisions.import_id ${order}) AS replay_rank
      FROM gpx_import_revisions AS revisions
      JOIN gpx_track_imports AS imports ON imports.id = revisions.import_id
      WHERE revisions.mission_id = ? AND revisions.import_state = 'complete'
        AND revisions.recorded_at <= ? AND ${visible}
    ) SELECT source.import_id, source.revision_sequence, source.content_sha256, source.metadata_json
    FROM eligible JOIN gpx_import_revisions AS source ON source.import_id = eligible.import_id
      AND source.revision_sequence = eligible.source_revision_sequence
    WHERE eligible.replay_rank = 1${filter.sql} ORDER BY source.import_id`)
  let gaps = 0
  let unverified = 0
  let omitted = 0
  // Charge cached and uncached sources identically so a warm page cannot change a cursor.
  let older = 0
  let bytesLeft = 32 * 1024 * 1024
  let pointsLeft = 8192
  for (const row of sources.iterate(input.missionId, input.selectedTime, input.selectedTime, ...filter.params)) {
    const count = savedPositionGapCount(row.metadata_json)
    if (count !== null) {
      gaps += count
      continue
    }
    const { import_id: id, revision_sequence: revision, content_sha256: hash } = row
    if (++older > 512 || bytesLeft <= 0 || !hash) {
      unverified += 1
      continue
    }
    const key = `${id}:${revision}:${hash}`
    let check = state.cache.get(key)
    if (!check || check.requiredPoints <= pointsLeft) {
      check = checkSavedGpx(database, id, revision, hash, false)
      // Do not repeatedly parse a source too large to represent safely across worker messages.
      if (check.exclusions?.length > pointsLeft) {
        check = { omitted: true, requiredPoints: check.exclusions.length, bytes: check.bytes }
      }
      state.cache.set(key, check)
      state.additions.set(key, check)
    }
    bytesLeft -= check.bytes
    if (check.omitted || check.exclusions?.length > pointsLeft) {
      omitted += 1
      state.excluded.set(id, 'all')
    } else if (check.unverified) unverified += 1
    else if (check.exclusions.length) {
      pointsLeft -= check.exclusions.length
      gaps += check.exclusions.length
      state.excluded.set(id, new Set(check.exclusions))
    }
  }
  if (omitted) state.warnings.push({
    code: 'gpx_position_omitted', count: omitted,
    message: 'Older GPX tracks with too many invalid positions to display safely were omitted from Replay. Check the original files.',
  })
  if (gaps) state.warnings.push({
    code: 'gpx_position_gap', count: gaps,
    message: 'GPX gaps. Points with no fix or invalid coordinates were excluded. Do not assume the ground between positions was searched.',
  })
  if (unverified) state.warnings.push({
    code: 'gpx_position_unverified', count: unverified,
    message: 'Some older GPX positions could not be verified and may include points with no fix. Check the original files before relying on them.',
  })
}

/** Keep the indexed fast path when no old points need excluding. */
function displayPredicate(database) {
  return displays.get(database)?.excluded.size
    ? ' AND gpx_position_usable(points.import_id, points.segment_index, points.point_index)' : ''
}

/** Warnings describe the entire selection, even on a short first page. */
function displayWarnings(database) {
  return displays.get(database)?.warnings ?? []
}

module.exports = { enableGpxDisplay, prepareGpxDisplay, displayPredicate, displayWarnings }
