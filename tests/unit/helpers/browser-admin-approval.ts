import { useAdminApprovalStore } from '../../../src/features/admin-sign-off/admin-approval'
import { BROWSER_ADMIN_PASSPHRASE } from '../../../src/features/browser-validation/browser-admin-access'
import { browserAdminAccess } from '../../../src/features/browser-validation/browser-harness-store'

/**
 * Has two synthetic admins approve whatever the browser harness asks for, each
 * in turn, until the returned function is called.
 */
export function approveInBrowser(...names: readonly [string, string]): () => void {
  browserAdminAccess.setAdmins(names)
  return useAdminApprovalStore.subscribe(({ open }) => {
    if (open === null) return
    void (async () => {
      for (const adminId of ['admin-1', 'admin-2']) {
        await browserAdminAccess.port({
          action: 'approve', approvalId: open.approvalId, adminId, passphrase: BROWSER_ADMIN_PASSPHRASE, reason: 'Synthetic correction.',
        })
      }
      open.settle(null)
    })()
  })
}
