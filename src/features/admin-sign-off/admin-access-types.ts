import type { LostHistoryGap } from '../../../shared/lost-history.mjs'

/** One approval as the desktop app describes it. Nothing here comes from the screen that asked [DON-220]. */
export type AdminApproval = {
  readonly approvalId: string
  readonly title: string
  readonly lines: readonly string[]
  /** Null until the first admin gives one. */
  readonly reason: string | null
  readonly approvedBy: readonly string[]
  readonly needed: number
  /** The admin this is about, who therefore cannot approve it. */
  readonly excludeAdminId?: string | null
}

export type EnrolledAdmin = { readonly adminId: string, readonly adminName: string, readonly enrolledBy: string }

export type AdminAccessStatus = {
  /** `error` is added by the window when the desktop app gives no answer. */
  readonly state: 'unconfigured' | 'configured' | 'damaged' | 'error'
  /** True once two admins can approve changes. */
  readonly ready: boolean
  readonly copyWarning: boolean
  readonly admins: readonly EnrolledAdmin[]
}

/** What tracker history is missing now, and why it may not be given up yet. */
export type LostHistoryReport = {
  readonly ready: boolean
  readonly blocked: string | null
  readonly gaps: readonly LostHistoryGap[]
}

/** The admin's own words, signed and then sent unchanged with Finish. */
export type LostHistorySignOff = { readonly confirmation: string, readonly reason: string }

export type AdminAccessAction =
  | { readonly action: 'status' | 'cancel' }
  | { readonly action: 'checkLostHistory', readonly missionId: string }
  | { readonly action: 'askLostHistory', readonly missionId: string } & LostHistorySignOff
  /** Asks the server again after the sign-off, before Finish stops recording. */
  | { readonly action: 'confirmLostHistory', readonly missionId: string } & LostHistorySignOff
  | { readonly action: 'askToAdd', readonly adminName: string }
  | { readonly action: 'askToReset', readonly adminId: string }
  | { readonly action: 'beginEnrolment', readonly adminName: string, readonly passphrase: string }
  | { readonly action: 'beginReset', readonly adminId: string, readonly passphrase: string }
  | { readonly action: 'beginRecovery', readonly adminId: string, readonly passphrase: string, readonly recoveryCode: string }
  | { readonly action: 'confirm', readonly ticket: string, readonly recoveryCode: string }
  | { readonly action: 'readApproval' | 'cancelApproval', readonly approvalId: string }
  | { readonly action: 'approve', readonly approvalId: string, readonly adminId: string, readonly passphrase: string, readonly reason: string }

export type AdminAccessReply = AdminAccessStatus & {
  readonly code: string
  readonly retryAfterMs?: number
  readonly ticket?: string
  readonly recoveryCode?: string
  readonly approval?: AdminApproval
  readonly lostHistory?: LostHistoryReport
}

export type AdminAccessPort = (input: AdminAccessAction) => Promise<AdminAccessReply>
