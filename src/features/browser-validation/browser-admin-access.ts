import type {
  AdminAccessAction, AdminAccessPort, AdminAccessReply, AdminApproval, EnrolledAdmin, LostHistoryReport,
} from '../admin-sign-off/admin-access-types'

/** Every synthetic admin in the browser harness types this. It protects nothing. */
export const BROWSER_ADMIN_PASSPHRASE = 'synthetic admin phrase'
const RECOVERY_CODE = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-2345-6789'

type Waiting = { readonly digest: string, approval: AdminApproval }

/**
 * Stands in for the desktop app's admin sign-off in browser tests. It follows
 * the same order of steps; the real rules are in, and are tested against, the
 * desktop app [DON-220].
 */
export type BrowserAdminAccess = {
  /** What the synthetic search is missing. Set by the harness store. */
  readLostHistory: (missionId: string) => { readonly missionName: string, readonly gaps: LostHistoryReport['gaps'] }
  /** Why the synthetic server says history may not be given up, or null when it may. */
  readonly setLostHistoryBlocker: (blocked: string | null) => void
  readonly takeApproval: (digest: string) => AdminApproval | null
  readonly port: AdminAccessPort
  readonly setAdmins: (names: readonly string[]) => void
  readonly requireApproval: (title: string, lines: readonly string[], reason: string | null, digest: string, needed: number) => AdminApproval
}

/** Creates the stand-in. */
export function createBrowserAdminAccess(): BrowserAdminAccess {
  let admins: readonly EnrolledAdmin[] = []
  let adding: string | null = null
  let lostHistoryBlocker: string | null = null
  const waiting = new Map<string, Waiting>()

  function add(adminName: string, enrolledBy: string): void {
    admins = [...admins, { adminId: `admin-${admins.length + 1}`, adminName, enrolledBy }]
  }

  function open(title: string, lines: readonly string[], reason: string | null, digest: string, needed = 2): AdminApproval {
    const same = [...waiting.values()].find((entry) => entry.digest === digest)
    if (same !== undefined && same.approval.approvedBy.length < needed) return same.approval
    if (same !== undefined) waiting.delete(same.approval.approvalId)
    const approval = { approvalId: crypto.randomUUID(), title, lines, reason, approvedBy: [], needed }
    waiting.set(approval.approvalId, { digest, approval })
    return approval
  }

  function act(input: AdminAccessAction): Pick<AdminAccessReply, 'code' | 'approval' | 'ticket' | 'recoveryCode' | 'lostHistory'> {
    switch (input.action) {
      case 'status': return { code: 'done' }
      case 'cancel':
        adding = null
        for (const [id, entry] of waiting) if (entry.digest.startsWith('add:')) waiting.delete(id)
        return { code: 'done' }
      case 'cancelApproval':
        waiting.delete(input.approvalId)
        return { code: 'done' }
      case 'readApproval': {
        const approval = waiting.get(input.approvalId)?.approval
        return approval === undefined ? { code: 'expired' } : { code: 'done', approval }
      }
      case 'approve': {
        const entry = waiting.get(input.approvalId)
        const admin = admins.find((candidate) => candidate.adminId === input.adminId)
        if (entry === undefined || admin === undefined) return { code: 'expired' }
        if (entry.approval.approvedBy.includes(admin.adminName)) return { code: 'same' }
        const reason = entry.approval.reason ?? input.reason.trim()
        if (reason === '') return { code: 'reason' }
        if (input.passphrase !== BROWSER_ADMIN_PASSPHRASE) return { code: 'wrong' }
        entry.approval = { ...entry.approval, reason, approvedBy: [...entry.approval.approvedBy, admin.adminName] }
        return { code: 'done', approval: entry.approval }
      }
      case 'checkLostHistory': case 'askLostHistory': {
        const { missionName, gaps } = access.readLostHistory(input.missionId)
        const blocked = gaps.length === 0 ? 'Nothing is missing. Finish this search in the normal way.' : lostHistoryBlocker
        const lostHistory = { ready: blocked === null, blocked, gaps }
        if (input.action === 'checkLostHistory') return { code: 'done', lostHistory }
        if (admins.length === 0) return { code: 'no_admin' }
        if (blocked !== null) return { code: 'not_lost', lostHistory }
        const { confirmation, reason } = input
        return { code: 'approval', approval: open('Finish this search without its missing tracker history',
          [`Search: ${missionName}`, `Confirmed by: ${confirmation}`], reason, JSON.stringify(['finishMission', input.missionId, { confirmation, reason }]), 1) }
      }
      case 'confirmLostHistory': {
        const { missionId, confirmation, reason } = input
        const digest = JSON.stringify(['finishMission', missionId, { confirmation, reason }])
        const signed = [...waiting.values()].some((entry) => entry.digest === digest && entry.approval.approvedBy.length === entry.approval.needed)
        if (!signed) return { code: 'expired' }
        if (lostHistoryBlocker === null) return { code: 'done' }
        take(digest)
        return { code: 'not_lost', lostHistory: { ready: false, blocked: lostHistoryBlocker, gaps: access.readLostHistory(missionId).gaps } }
      }
      case 'askToAdd':
        if (admins.some(({ adminName }) => adminName.toLowerCase() === input.adminName.toLowerCase())) return { code: 'exists' }
        return { code: 'approval', approval: open('Add an admin', [`Admin: ${input.adminName}`], 'Add', `add:${input.adminName}`) }
      case 'beginEnrolment': {
        const approved = [...waiting.values()].some((entry) => entry.digest === `add:${input.adminName}` && entry.approval.approvedBy.length === 2)
        if (admins.length >= 2 && !approved) return { code: 'not_allowed' }
        adding = input.adminName
        return { code: 'confirm', ticket: 'synthetic', recoveryCode: RECOVERY_CODE }
      }
      case 'confirm':
        if (adding === null) return { code: 'expired' }
        if (input.recoveryCode !== RECOVERY_CODE) return { code: 'mismatch' }
        add(adding, admins.length < 2 ? 'first_setup' : 'two_admins')
        adding = null
        waiting.clear()
        return { code: 'done' }
      default: return { code: 'failed' }
    }
  }

  /** Uses a finished approval once. */
  function take(digest: string): AdminApproval | null {
    const ready = [...waiting.values()].find((entry) => entry.digest === digest && entry.approval.approvedBy.length === entry.approval.needed)
    if (ready === undefined) return null
    waiting.delete(ready.approval.approvalId)
    return ready.approval
  }

  const access: BrowserAdminAccess = {
    readLostHistory: () => ({ missionName: '', gaps: [] }),
    setLostHistoryBlocker: (blocked) => { lostHistoryBlocker = blocked },
    takeApproval: take,
    port: async (input) => ({
      ...act(input), copyWarning: false, admins, ready: admins.length >= 2,
      state: admins.length === 0 ? 'unconfigured' : 'configured',
    }),
    setAdmins(names) {
      admins = []
      waiting.clear()
      for (const name of names) add(name, 'first_setup')
    },
    requireApproval(title, lines, reason, digest, needed) {
      const ready = take(digest)
      if (ready !== null) return ready
      if (admins.length < needed) {
        throw new Error(needed === 1
          ? 'This search is closed. One admin must sign this off, and none is set up on this computer. Open Settings, Mission defaults, Admin sign-off.'
          : 'This search is closed. Two admins must approve changes, and two are not set up on this computer. Open Settings, Mission defaults, Admin sign-off.')
      }
      const { approvalId } = open(title, lines, reason, digest, needed)
      throw new Error(`This search is closed. ${needed === 1 ? 'One admin must sign this off' : 'Two admins must approve this change'}. [admin-approval:${approvalId}]`)
    },
  }
  return access
}
