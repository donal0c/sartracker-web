const store = require('../../electron/mission-store.cjs')

// Only this worker isolate exits after the first real chunk commits. Leave
// the app, its receipt and its staged evidence for normal in-session recovery.
const save = store.upsertGpxEvidenceChunked
store.upsertGpxEvidenceChunked = (db, input, chunkSize, receipt, beforeWrite) =>
  save(db, input, chunkSize, receipt, async () => {
    await beforeWrite()
    if (db.prepare(`SELECT 1 FROM gpx_evidence_points AS point
      JOIN gpx_import_revisions AS revision USING (import_id, revision_sequence)
      WHERE revision.import_state = 'staging' LIMIT 1`).get()) process.exit(17)
  })

require('../../electron/gpx-evidence-import-worker.cjs')
