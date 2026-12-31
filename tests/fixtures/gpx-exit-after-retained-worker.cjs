const store = require('../../electron/mission-store.cjs')

// Only this worker isolate exits once the file's bytes are kept but before any
// evidence is written. The app then settles the batch as it does in the field.
store.upsertGpxEvidenceChunked = () => process.exit(17)

require('../../electron/gpx-evidence-import-worker.cjs')
