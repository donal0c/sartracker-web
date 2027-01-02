import { useEffect, useState } from 'react'

import { requestAdminAccess, useAdminApprovalStore } from '../features/admin-sign-off/admin-approval'

type Dialog = typeof import('./admin-approval-dialog').AdminApprovalDialog

/**
 * Shows the approval waiting for two admins, over whatever asked for it. If its
 * window cannot be loaded, the change ends with a reason instead of waiting for ever.
 */
export function AdminApprovalHost() {
  const open = useAdminApprovalStore((state) => state.open)
  const [Dialog, setDialog] = useState<Dialog | null>(null)

  useEffect(() => {
    if (open === null || Dialog !== null) return
    import('./admin-approval-dialog').then((module) => setDialog(() => module.AdminApprovalDialog), () => {
      void requestAdminAccess({ action: 'cancelApproval', approvalId: open.approvalId })
      open.settle('Not changed. The approval window could not be loaded. Restart SAR Tracker. If it happens again, reinstall it.')
    })
  }, [open, Dialog])

  return open === null || Dialog === null ? null : <Dialog approvalId={open.approvalId} key={open.approvalId} settle={open.settle} />
}
