import { create } from 'zustand'

import type { AdminAccessAction, AdminAccessPort, AdminAccessReply } from './admin-access-types'

/** Requests the desktop app can ask admins to approve. The same list as electron/closed-edit-description.cjs. */
export const APPROVABLE_METHODS = [
  'upsertMarker', 'deleteMarker', 'upsertDrawing', 'createDrawingShown', 'deleteDrawing', 'upsertHelicopter',
  'deleteHelicopter', 'upsertSearchArea', 'retireSearchArea', 'upsertSearchAssignment', 'upsertSearchPass',
  'endOuting', 'renameOuting', 'editOutingBoundaries', 'assignGpxImportToOuting', 'updateGpxImportPresentation',
  'deleteGpxImport', 'restoreGpxImport', 'confirmBreadcrumbRemoval', 'restoreBreadcrumbRemoval', 'unlockFinalizedMission', 'restoreMissionForCorrection',
  'acknowledgeIngestEvidenceLoss',
] as const

const APPROVAL_NEEDED = /\[admin-approval:([0-9a-f-]{36})\]/u
const CLOSED = /This search is closed[.,][\s\S]*/u
export const NOT_APPROVED = 'Not changed. Two admins did not approve it.'
export const NOT_SIGNED = 'Not changed. No admin signed it off.'

/** Nothing was changed because two admins did not approve it. The message is safe to show. */
export class AdminApprovalRefused extends Error {
  override readonly name = 'AdminApprovalRefused'
}

/** Null once both admins approved, or else why nothing was changed. */
type Outcome = string | null
type OpenApproval = { readonly approvalId: string, readonly settle: (outcome: Outcome) => void }

/** The approval on screen, if any. Later ones wait their turn. */
export const useAdminApprovalStore = create<{ readonly open: OpenApproval | null }>(() => ({ open: null }))

let browserPort: AdminAccessPort | null = null
let turn: Promise<unknown> = Promise.resolve()

/** Lets the browser test harness stand in for the desktop app. */
export function setBrowserAdminAccess(port: AdminAccessPort | null): void {
  browserPort = port
}

/** Whether this runtime has admin sign-off at all. */
export function hasAdminAccess(): boolean {
  return window.sartrackerElectron?.adminAccess !== undefined || browserPort !== null
}

/** Asks the desktop app. No answer is never treated as permission. */
export async function requestAdminAccess(input: AdminAccessAction): Promise<AdminAccessReply> {
  try {
    const port = window.sartrackerElectron?.adminAccess ?? browserPort
    if (port !== null && port !== undefined) return await port(input)
  } catch {
    // Said below; the error itself could quote what was typed.
  }
  return { code: 'failed', state: 'error', ready: false, copyWarning: false, admins: [] }
}

/** Shows one approval. Answers null once both admins gave it, or else why not. */
export function collectAdminApproval(approvalId: string): Promise<Outcome> {
  const answer = turn.then(() => new Promise<Outcome>((resolve) => {
    useAdminApprovalStore.setState({ open: { approvalId, settle: (outcome) => {
      useAdminApprovalStore.setState({ open: null })
      resolve(outcome)
    } } })
  }))
  turn = answer
  return answer
}

/** Ends one approval whose question is gone, finished or not, and takes its window away. */
export function abandonAdminApproval(approvalId: string): void {
  void requestAdminAccess({ action: 'cancelApproval', approvalId })
  const { open } = useAdminApprovalStore.getState()
  if (open?.approvalId === approvalId) open.settle(NOT_APPROVED)
}

/**
 * Lets a store ask two admins when a search turns out to be closed, then sends
 * exactly the same request again. The desktop app checks that it is the same.
 */
export function withAdminApproval<T extends object>(store: T): T {
  const wrapped: Record<string, unknown> = {}
  for (const name of APPROVABLE_METHODS) {
    const method = (store as Record<string, unknown>)[name]
    if (typeof method !== 'function') continue
    wrapped[name] = async (...input: unknown[]) => {
      for (;;) {
        try {
          return await (method as (...args: unknown[]) => Promise<unknown>).apply(store, input)
        } catch (error) {
          const message = error instanceof Error ? error.message : ''
          const approvalId = APPROVAL_NEEDED.exec(message)?.[1]
          if (approvalId === undefined) {
            const closed = CLOSED.exec(message)?.[0]
            throw closed === undefined ? error : new AdminApprovalRefused(closed, { cause: error })
          }
          const refusal = await collectAdminApproval(approvalId)
          if (refusal !== null) throw new AdminApprovalRefused(refusal, { cause: error })
        }
      }
    }
  }
  return { ...store, ...wrapped }
}
