const CLOCK = 'Check the computer clock against the recorded mission times. If the clock is correct, wait until those times have passed before retrying. Never advance the clock to force a seal. If the times look wrong, contact support.'
const SPACE = 'Free up disk space without deleting mission or archive files, then retry.'
const CLEANUP = 'Temporary mission files may remain. Keep this computer secure and contact support before retrying.'
const PRESERVE = 'Leave all files in place and contact support.'

const verificationAdvice = {
  credentials: 'Check both original credentials for this archive. Enter the original passphrase and recovery code together when you retry.',
  'archive-damaged': `The archive may be damaged or changed. ${PRESERVE}`,
  storage: SPACE,
  cleanup: CLEANUP,
  clock: CLOCK,
  unavailable: 'The archive or mission data is unavailable. Check that the storage drive is connected and accessible before retrying.',
  unsupported: 'This version cannot check the archive format. Contact support for a compatible version.',
  cancelled: 'Verification was cancelled. Retry when ready.',
  other: `The check could not finish. ${PRESERVE}`,
}

export type VerificationReason = keyof typeof verificationAdvice

/** Never reveal which credential, if any, was accepted. */
export function verificationReason(code: string | null): VerificationReason {
  switch (code) {
    case 'ARCHIVE_VERIFY_WRONG_KEY':
    case 'ARCHIVE_VERIFY_AUTHENTICATION_FAILED':
    case 'ARCHIVE_VERIFY_SLOT_MISMATCH':
      return 'credentials'
    case 'ARCHIVE_VERIFY_ARCHIVE_CHANGED':
    case 'ARCHIVE_VERIFY_ATTACHMENT_MISMATCH':
    case 'ARCHIVE_VERIFY_CIPHERTEXT_MISMATCH':
    case 'ARCHIVE_VERIFY_ENTRY_MISMATCH':
    case 'ARCHIVE_VERIFY_FORMAT_INVALID':
    case 'ARCHIVE_VERIFY_GPX_MISMATCH':
    case 'ARCHIVE_VERIFY_IDENTITY_MISMATCH':
    case 'ARCHIVE_VERIFY_INVENTORY_MISMATCH':
    case 'ARCHIVE_VERIFY_MANIFEST_INVALID':
    case 'ARCHIVE_VERIFY_REPLAY_MISMATCH':
    case 'ARCHIVE_VERIFY_SCHEMA_MISMATCH':
    case 'ARCHIVE_VERIFY_SCOPE_MISMATCH':
    case 'ARCHIVE_VERIFY_SQLITE_INVALID':
    case 'ARCHIVE_VERIFY_TABLE_MISMATCH':
      return 'archive-damaged'
    case 'ARCHIVE_VERIFY_DISK_FULL': return 'storage'
    case 'ARCHIVE_VERIFY_PLAINTEXT_CLEANUP_FAILED': return 'cleanup'
    case 'ARCHIVE_VERIFY_CLOCK_CONFLICT': return 'clock'
    case 'ARCHIVE_VERIFY_ARCHIVE_UNAVAILABLE':
    case 'ARCHIVE_VERIFY_LIVE_STORE_UNAVAILABLE':
      return 'unavailable'
    case 'ARCHIVE_VERIFY_UNSUPPORTED_FORMAT': return 'unsupported'
    case 'ARCHIVE_CANCELLED':
    case 'ARCHIVE_VERIFY_CANCELLED':
      return 'cancelled'
    default: return 'other'
  }
}

/** Only accept the runtime's closed reason after authoritative sealed reconciliation. */
export function retryReason(error: unknown): VerificationReason {
  try {
    const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : null
    if (typeof reason === 'string' && Object.hasOwn(verificationAdvice, reason)) {
      return reason as VerificationReason
    }
  } catch {
    // A throwing property must not defeat the safe fallback.
  }
  return 'other'
}

/** Shares the same guidance on first check and on subsequent retries. */
export function verificationGuidance(reason: VerificationReason): string {
  return verificationAdvice[reason]
}

/** Match only known post-seal errors. A malformed terminal result needs a fresh status read. */
export function finalizationStage(code: string | null): 'unknown' | 'sealed' | 'creation' {
  if (code === 'ARCHIVE_IPC_INVALID_RESULT') return 'unknown'
  if (!code?.startsWith('ARCHIVE_VERIFY_')) return 'creation'
  return verificationReason(code) !== 'other' || code === 'ARCHIVE_VERIFY_FAILED'
    || code === 'ARCHIVE_VERIFY_AUDIT_FAILED' || code === 'ARCHIVE_VERIFY_EPOCH_CHANGED'
    ? 'sealed' : 'unknown'
}

/** Says in the mission timeline why one past archive attempt failed, from its saved code. */
export function archiveFailureDescription(code: string): string {
  const advice = creationGuidance(code)
  const reason = code === 'ARCHIVE_CANCELLED' ? 'It was cancelled before it finished.'
    : code === 'ARCHIVE_CREATE_INTERRUPTED' ? 'It was interrupted before it finished.'
      // The general advice sends the reader to the timeline, which is where this is shown.
      : advice === creationGuidance(null)
        ? 'No more detail was recorded. If it fails again, contact support with this code.'
        : advice
  return `Archive failed. ${reason} (Code ${code})`
}

/** Says in plain words what went wrong before a recovery that failed too, or nothing if unknown [DON-477]. */
export function firstFailureNote(code: string | null): string {
  if (code === null) return ''
  return ` The first problem was: ${firstFailureReason(code)} (Code ${code})`
}

/** Describes a first problem without advice, because the recovery advice comes first. */
function firstFailureReason(code: string): string {
  switch (code) {
    case 'ARCHIVE_CANCELLED': return 'the work was cancelled.'
    case 'ARCHIVE_DISK_FULL': return 'the disk was full.'
    case 'ARCHIVE_ATTACHMENT_CHANGED':
    case 'ARCHIVE_ATTACHMENT_INVALID':
    case 'ARCHIVE_ATTACHMENT_MISSING': return 'a mission attachment was missing, changed or unreadable.'
    case 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID': return 'the archived photos or their records could not be confirmed.'
    case 'ARCHIVE_PHOTO_RECORDS_CONFLICT': return 'the photo or marker records did not match the mission history.'
    case 'ARCHIVE_REHYDRATE_LIVE_ACTIVITY': return 'another mission was active.'
    case 'ARCHIVE_SOURCE_CHANGED':
    case 'ARCHIVE_REHYDRATE_EPOCH_CHANGED': return 'the mission or its archive changed during the work.'
    default: return 'the work stopped and no more detail was recorded.'
  }
}

/** A failed creation needs a fresh issuance only after the underlying problem is resolved. */
export function creationGuidance(code: string | null): string {
  switch (code) {
    case 'ARCHIVE_CUSTODY_RECOVERY_REQUIRED': return `Archive recovery needs review. ${PRESERVE}`
    case 'ARCHIVE_RECOVERY_ISSUANCE_INVALID': return 'This confirmation is no longer valid. Start again to issue a fresh recovery code.'
    case 'ARCHIVE_REPLAY_CLOCK_CONFLICT': return CLOCK
    case 'ARCHIVE_GPX_CUSTODY_UNSETTLED':
      return 'Wait for GPX imports or recovery to finish before retrying. If this persists, contact support.'
    case 'ARCHIVE_GPX_PROOF_FAILED': return `GPX evidence could not be confirmed. ${PRESERVE}`
    case 'ARCHIVE_INVENTORY_FAILED': return `The mission records could not be confirmed. ${PRESERVE}`
    case 'ARCHIVE_REPLAY_PROOF_FAILED': return `Mission replay could not be confirmed. ${PRESERVE}`
    case 'ARCHIVE_ATTACHMENT_CHANGED':
    case 'ARCHIVE_ATTACHMENT_INVALID':
    case 'ARCHIVE_ATTACHMENT_MISSING': return `A mission attachment is missing, changed or unreadable. ${PRESERVE}`
    case 'ARCHIVE_SOURCE_CHANGED': return 'Mission data changed. Refresh the mission timeline before retrying.'
    case 'ARCHIVE_DISK_FULL': return SPACE
    case 'ARCHIVE_PLAINTEXT_CLEANUP_FAILED': return CLEANUP
    case 'ARCHIVE_EVIDENCE_HEALTH_BLOCKED': return 'Review the mission evidence warning before retrying.'
    case 'ARCHIVE_FINALIZATION_STORAGE_NOT_LIVE': return 'Open Review Archive Cleanup and resolve any recovery warnings before retrying.'
    default: return 'Check the mission timeline before retrying. If this persists, contact support.'
  }
}
