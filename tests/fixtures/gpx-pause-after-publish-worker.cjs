const { existsSync, writeFileSync } = require('node:fs')
const store = require('../../electron/mission-store.cjs')

// Holds the real worker once its first file is published, as a slow later file
// would, until the test writes `<source>.continue`.
const save = store.upsertGpxEvidenceChunked
let held = false
store.upsertGpxEvidenceChunked = async (db, input, ...rest) => {
  const stored = await save(db, input, ...rest)
  if (held) return stored
  held = true
  writeFileSync(`${input.source_path}.published`, '')
  while (!existsSync(`${input.source_path}.continue`)) await new Promise((resolve) => setTimeout(resolve, 10))
  return stored
}

require('../../electron/gpx-evidence-import-worker.cjs')
