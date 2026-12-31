import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { readArchiveAttachmentReferenceLedger } = require('../../electron/archive-attachments.cjs') as {
  readonly readArchiveAttachmentReferenceLedger: (input: Readonly<Record<string, unknown>>) => readonly unknown[]
}
const { assertCorrectionCanBeArchivedAgain } = require('../../electron/archive-correction-rearchive-limit.cjs') as {
  readonly assertCorrectionCanBeArchivedAgain: (database: unknown, plan: unknown) => void
}

const REFUSED = expect.objectContaining({ code: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID' })

/** Builds restored markers with the given number of edits each, and the plan which restored them. */
function restoredMission(photoCount: number, versionsPerPhoto: number) {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE markers (id TEXT, mission_id TEXT, attachment_path TEXT);
    CREATE TABLE mission_object_versions (id TEXT, mission_id TEXT, object_type TEXT, object_id TEXT,
      version_sequence INTEGER, state_json TEXT);
    CREATE TABLE mission_events (id TEXT, mission_id TEXT, event_type TEXT, timestamp TEXT, details_json TEXT);`)
  const marker = db.prepare("INSERT INTO markers VALUES (?, 'mission', ?)")
  const version = db.prepare("INSERT INTO mission_object_versions VALUES (?, 'mission', 'marker', ?, ?, ?)")
  const entries = Array.from({ length: photoCount }, (_, index) => ({
    targetName: `correction-${'a'.repeat(16)}-${index.toString(16).padStart(4, '0')}-${'p'.repeat(48)}-${'b'.repeat(16)}.jpeg`,
    sha256: 'b'.repeat(64), sizeBytes: 5_000_000,
  }))
  db.transaction(() => entries.forEach(({ targetName }, index) => {
    const attachmentPath = `/d/missions/mission/attachments/${targetName}`
    const id = `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`
    marker.run(id, attachmentPath)
    for (let sequence = 0; sequence < versionsPerPhoto; sequence += 1) {
      version.run(`${id.slice(0, 24)}${String(sequence).padStart(12, '0')}`, id, sequence,
        JSON.stringify({ attachment_path: attachmentPath }))
    }
  }))()
  return { db, plan: { missionId: 'mission', entries } }
}

describe('restored photo references which must be archived again [audit B8]', () => {
  it('accepts an ordinary restored mission', () => {
    const { db, plan } = restoredMission(60, 3)
    try { expect(() => assertCorrectionCanBeArchivedAgain(db, plan)).not.toThrow() } finally { db.close() }
  })

  it('refuses a photo list above the manifest limit although its references are within theirs', () => {
    const { db, plan } = restoredMission(4_096, 4)
    try {
      expect(readArchiveAttachmentReferenceLedger({ db, missionId: 'mission', restored: true })).toHaveLength(4_096)
      expect(() => assertCorrectionCanBeArchivedAgain(db, plan)).toThrow(REFUSED)
    } finally { db.close() }
  })

  it('refuses a reference which this correction did not restore', () => {
    const { db, plan } = restoredMission(2, 1)
    try {
      expect(() => assertCorrectionCanBeArchivedAgain(db, { ...plan, entries: plan.entries.slice(1) })).toThrow(REFUSED)
    } finally { db.close() }
  })
})
