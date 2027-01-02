// @vitest-environment jsdom

import { createRequire } from 'node:module'

import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  APPROVABLE_METHODS, AdminApprovalRefused, NOT_APPROVED, collectAdminApproval, requestAdminAccess, setBrowserAdminAccess,
  useAdminApprovalStore, withAdminApproval,
} from '../../src/features/admin-sign-off/admin-approval'

const { CLOSED_EDITS } = createRequire(import.meta.url)('../../electron/closed-edit-description.cjs') as { CLOSED_EDITS: object }
const ID = '11111111-1111-4111-8111-111111111111'
const ASK = new Error(`Error invoking remote method 'x': Error: This search is closed. Two admins must approve this change. [admin-approval:${ID}]`)
const INPUT = { mission_id: 'm', label: 'Day one' }

/** Answers the next approval that opens. */
function answer(approved: boolean) {
  const stop = useAdminApprovalStore.subscribe(({ open }) => {
    if (open === null) return
    stop()
    open.settle(approved ? null : NOT_APPROVED)
  })
}

describe('asking two admins from the window [DON-220]', () => {
  afterEach(() => {
    useAdminApprovalStore.setState({ open: null })
    setBrowserAdminAccess(null)
  })

  it('knows the same requests as the desktop app', () => {
    expect([...APPROVABLE_METHODS].sort()).toEqual(Object.keys(CLOSED_EDITS).sort())
  })

  it('sends exactly the same request again once both approve', async () => {
    const renameOuting = vi.fn().mockRejectedValueOnce(ASK).mockResolvedValue('saved')
    answer(true)
    await expect(withAdminApproval({ renameOuting }).renameOuting(INPUT)).resolves.toBe('saved')
    expect(renameOuting.mock.calls).toEqual([[INPUT], [INPUT]])
    expect(renameOuting.mock.calls[1]?.[0]).toBe(INPUT)
  })

  it('does not send it again, and says so, when they do not approve', async () => {
    const renameOuting = vi.fn().mockRejectedValue(ASK)
    answer(false)
    const attempt = withAdminApproval({ renameOuting }).renameOuting(INPUT)
    await expect(attempt).rejects.toBeInstanceOf(AdminApprovalRefused)
    await expect(attempt).rejects.toThrow('Not changed. Two admins did not approve it.')
    expect(renameOuting).toHaveBeenCalledOnce()
  })

  it('passes on where to set admins up, without the technical prefix', async () => {
    const text = 'This search is closed. Two admins must approve changes, and two are not set up on this computer.'
    const renameOuting = vi.fn().mockRejectedValue(new Error(`Error invoking remote method 'x': Error: ${text}`))
    const attempt = withAdminApproval({ renameOuting }).renameOuting(INPUT)
    await expect(attempt).rejects.toBeInstanceOf(AdminApprovalRefused)
    await expect(attempt).rejects.toThrow(new RegExp(`^${text}$`, 'u'))
  })

  it('recognises both ways the desktop app says a search is closed', async () => {
    const text = 'This search is closed, so this was not saved.'
    const renameOuting = vi.fn().mockRejectedValue(new Error(`Error invoking remote method 'x': Error: ${text}`))
    await expect(withAdminApproval({ renameOuting }).renameOuting(INPUT)).rejects.toThrow(new RegExp(`^${text}$`, 'u'))
  })

  it('leaves every other failure and every other request alone', async () => {
    const failure = new Error('disk full')
    const other = vi.fn().mockRejectedValue(ASK)
    const store = withAdminApproval({ renameOuting: vi.fn().mockRejectedValue(failure), addPositionsBulk: other })
    await expect(store.renameOuting(INPUT)).rejects.toBe(failure)
    await expect(store.addPositionsBulk(INPUT)).rejects.toBe(ASK)
    expect(useAdminApprovalStore.getState().open).toBeNull()
  })

  it('shows one approval at a time', async () => {
    const first = collectAdminApproval('one')
    const second = collectAdminApproval('two')
    await vi.waitFor(() => expect(useAdminApprovalStore.getState().open?.approvalId).toBe('one'))
    useAdminApprovalStore.getState().open?.settle('No.')
    await expect(first).resolves.toBe('No.')
    await vi.waitFor(() => expect(useAdminApprovalStore.getState().open?.approvalId).toBe('two'))
    useAdminApprovalStore.getState().open?.settle(null)
    await expect(second).resolves.toBeNull()
  })

  it('ends the change with a reason when the approval window cannot be loaded', async () => {
    vi.doMock('../../src/components/admin-approval-dialog', () => { throw new Error('damaged install') })
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    const { AdminApprovalHost } = await import('../../src/components/admin-approval-host')
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(createElement(AdminApprovalHost)))
    const renameOuting = vi.fn().mockRejectedValue(ASK)
    let attempt: Promise<unknown> = Promise.resolve()
    await act(async () => { attempt = withAdminApproval({ renameOuting }).renameOuting(INPUT).catch((error: Error) => error.message) })
    await expect(attempt).resolves.toMatch(/approval window could not be loaded/u)
    expect(renameOuting).toHaveBeenCalledOnce()
    await act(async () => root.unmount())
    vi.doUnmock('../../src/components/admin-approval-dialog')
  })

  it('never treats no answer as permission', async () => {
    setBrowserAdminAccess(() => Promise.reject(new Error('gone')))
    await expect(requestAdminAccess({ action: 'status' })).resolves.toMatchObject({ code: 'failed', state: 'error', ready: false })
  })
})
