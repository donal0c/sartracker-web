const path = require('node:path')

/** Project by explicit per-folder sequence, independent of clock or archive row order. */
function readLinks(db, missionId) {
  const links = new Map()
  for (const event of db.prepare(`SELECT id, details_json FROM mission_events
    WHERE mission_id=? AND event_type='gpx_area_link_changed'`).iterate(missionId)) {
    const { folder, drawingId, sequence } = JSON.parse(event.details_json)
    if (!Number.isSafeInteger(sequence) || sequence < 1 || typeof folder !== 'string' ||
      (drawingId !== null && typeof drawingId !== 'string')) throw new Error('Cannot verify GPX area links.')
    const prior = links.get(folder)
    if (prior?.sequence === sequence) throw new Error('Conflicting GPX area links.')
    if (!prior || sequence > prior.sequence) links.set(folder, { folder, drawingId, revision: event.id, sequence })
  }
  const result = [...links.values()]
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw new Error('Too many GPX area links to display safely.')
  return result
}

/** A folder is a grouping identity only. Never open it or grant disk permissions here. */
function saveLink(db, { missionId, folder, drawingId, expected }, appendEvent) {
  if (typeof folder !== 'string' || Buffer.byteLength(folder) > 4096 || folder.includes('\0') ||
    !path.isAbsolute(folder) || path.normalize(folder) !== folder) throw new Error('Invalid GPX folder.')
  const prior = readLinks(db, missionId).find(row => row.folder === folder)
  if ((prior?.revision ?? null) !== expected) throw new Error('Folder link changed. Reopen GPX groups.')
  if (drawingId !== null) {
    const prefix = folder + path.sep
    const evidence = db.prepare(`SELECT source_path FROM gpx_track_imports
      WHERE mission_id=? AND retired_at IS NULL AND import_state='complete' AND instr(source_path, ?) = 1
      UNION ALL SELECT a.source_path FROM gpx_import_aliases a JOIN gpx_track_imports t
      ON a.import_id=t.id AND t.mission_id=a.mission_id WHERE a.mission_id=? AND t.retired_at IS NULL
      AND t.import_state='complete' AND instr(a.source_path, ?) = 1`)
    let recorded = false
    for (const row of evidence.iterate(missionId, prefix, missionId, prefix)) {
      if (path.dirname(row.source_path) === folder) { recorded = true; break }
    }
    if (!recorded) throw new Error('No current GPX track recorded in this folder. Refresh the selection.')
  }
  if (drawingId !== null && (typeof drawingId !== 'string' || !db.prepare(`SELECT 1 FROM drawings
    WHERE mission_id=? AND id=? AND type='search_area' AND retired_at IS NULL`).get(missionId, drawingId))) {
    throw new Error('Select a current search area in this mission.')
  }
  if ((prior?.drawingId ?? null) === drawingId) throw new Error('Choose a different GPX area link.')
  appendEvent(db, missionId, 'gpx_area_link_changed', { folder, drawingId, sequence: (prior?.sequence ?? 0) + 1 })
  return readLinks(db, missionId)
}

module.exports = { readLinks, saveLink }
