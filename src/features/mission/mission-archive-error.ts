const ARCHIVE_ERROR_CODE = /^ARCHIVE_[A-Z0-9_]{1,80}$/u
const ARCHIVE_ERROR_MESSAGE_SUFFIX = /\((ARCHIVE_[A-Z0-9_]{1,80})\)\.?$/u
export const ARCHIVE_RECOVERY_GUIDANCE = 'Wait for archive recovery. If still blocked, restart SAR Tracker when safe. If the warning persists, export a support bundle and contact support.'
export type ArchiveRecoveryCode = 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED' | 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'

/** A restart can retry attachment checks but cannot prove an uncertain correction. */
export function archiveRecoveryGuidance(code?: ArchiveRecoveryCode): string {
  return code === 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'
    ? 'SAR Tracker cannot confirm whether an archive correction was saved. Leave the mission files untouched. Export a support bundle and contact support.'
    : ARCHIVE_RECOVERY_GUIDANCE
}

/** Match only durable correction blockers, never ordinary cancellation or a bad credential. */
export function isCorrectionRecoveryBlocked(code: string | null): code is ArchiveRecoveryCode {
  return code === 'ARCHIVE_CORRECTION_ATTACHMENT_RECOVERY_REQUIRED'
    || code === 'ARCHIVE_REHYDRATE_COMMIT_UNVERIFIED'
}

/** Cleanup stops with these when the archive file is missing, damaged or not the registered one. */
const ARCHIVE_UNCONFIRMED_CODES: ReadonlySet<string> = new Set([
  'ARCHIVE_REGISTRY_REVIEW_UNAVAILABLE',
  'ARCHIVE_CLEANUP_CUSTODY_MISMATCH',
  'ARCHIVE_CLEANUP_IDENTITY_MISMATCH',
  'ARCHIVE_CLEANUP_IDENTITY_CHANGED',
  'ARCHIVE_CUSTODY_IDENTITY_CHANGED',
])

/** True when the archive check itself failed, so nothing may call the archive safe [DON-495]. */
export function isArchiveUnconfirmed(code: string | null): boolean {
  return code !== null && ARCHIVE_UNCONFIRMED_CODES.has(code)
}

/** Reads only a stable archive error code from direct or Electron-serialized failures. */
export function readMissionArchiveErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null
  try {
    const code = 'code' in error ? error.code : null
    if (typeof code === 'string' && ARCHIVE_ERROR_CODE.test(code)) return code
    const message = 'message' in error ? error.message : null
    return typeof message === 'string' ? ARCHIVE_ERROR_MESSAGE_SUFFIX.exec(message)?.[1] ?? null : null
  } catch {
    // An untrusted error object must never interrupt the session cleanup path.
    return null
  }
}
