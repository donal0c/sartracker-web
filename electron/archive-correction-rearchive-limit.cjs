'use strict'

const {
  projectAttachmentEntryProofs,
  projectAttachmentManifest,
  readArchiveAttachmentReferenceLedger,
} = require('./archive-attachments.cjs')
const { canonicalJson } = require('./archive-container.cjs')
const { MAX_GPX_PROOF_BYTES, computeArchiveGpxContentProof } = require('./archive-gpx-proof.cjs')
const { MAX_ARCHIVE_MANIFEST_BYTES } = require('./archive-manifest-limits.cjs')

// Room for the manifest fields which neither photos nor GPX evidence can enlarge:
// identities, the fixed table and schema proofs, and at most five Replay samples.
const MANIFEST_RESERVE_BYTES = 128 * 1024

/**
 * Refuses, before commit, a restore whose rewritten photo references Archive & Lock would
 * later reject. Restored photo names can be longer than the archived ones, so a mission
 * that was archived just within the reference or manifest limit can exceed it here.
 */
function assertCorrectionCanBeArchivedAgain(db, plan) {
  try {
    const proofs = new Map(plan.entries.map((entry) => [entry.targetName, entry]))
    const ledger = readArchiveAttachmentReferenceLedger({ db, missionId: plan.missionId, restored: true })
    const descriptors = ledger.map((record, index) => {
      const proof = proofs.get(record.sourceRelativePath)
      if (proof === undefined) throw new Error('A photo reference was not restored by this correction.')
      return {
        attachmentId: record.custody?.attachmentId ?? `legacy-${'0'.repeat(32)}`,
        custodyClass: record.custody === null ? 'legacy_path_only' : 'v2_digest',
        entryName: `attachments/${String(index + 1).padStart(8, '0')}-${record.sourceRelativePath}`,
        references: record.references,
        sha256: proof.sha256,
        sizeBytes: proof.sizeBytes,
        sourceRelativePath: record.sourceRelativePath,
      }
    })
    const photoBytes = Buffer.byteLength(JSON.stringify([
      projectAttachmentManifest(descriptors), projectAttachmentEntryProofs(descriptors),
    ]), 'utf8')
    const room = MAX_ARCHIVE_MANIFEST_BYTES - MANIFEST_RESERVE_BYTES - photoBytes
    // The GPX proof has its own limit, so it is measured only when it might not fit.
    if (room < 0 || (room < MAX_GPX_PROOF_BYTES && measureGpxProof(db, plan.missionId) > room)) {
      throw new Error('The restored photo list and GPX proof would exceed the archive manifest limit.')
    }
  } catch (cause) {
    const error = new Error('Restored photo references could not be archived again.')
    error.code = 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID'
    error.cause = cause
    throw error
  }
}

/** Measures the GPX proof exactly as Archive & Lock writes it into the manifest. */
function measureGpxProof(db, missionId) {
  return Buffer.byteLength(canonicalJson(computeArchiveGpxContentProof(db, { missionId })), 'utf8')
}

module.exports = { assertCorrectionCanBeArchivedAgain }
