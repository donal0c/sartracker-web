import { StrictMode, act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AdminApprovalDialog } from '../../src/components/admin-approval-dialog'
import { MissionLostHistoryDialog } from '../../src/components/mission-lost-history-dialog'
import { AdminSignOffPanel } from '../../src/components/settings/admin-sign-off-panel'
import type { AdminAccessAction } from '../../src/features/admin-sign-off/admin-access-types'
import { collectAdminApproval, useAdminApprovalStore } from '../../src/features/admin-sign-off/admin-approval'

const ADMINS = ['One', 'Two', 'Three'].map((name, index) => ({ adminId: `id-${index + 1}`, adminName: `Admin ${name}`, enrolledBy: 'two_admins' }))
const APPROVAL = { approvalId: 'reset-1', title: 'Replace', lines: [], reason: 'Reset', approvedBy: [], needed: 2, excludeAdminId: 'id-3' }

describe('leaving an admin sign-off screen [DON-220]', () => {
  let root: Root
  let host: HTMLDivElement
  let answers: Partial<Record<AdminAccessAction['action'], object>>
  const adminAccess = vi.fn(async (input: AdminAccessAction) => ({
    code: 'done', state: 'configured', ready: true, copyWarning: false, admins: ADMINS, ...answers[input.action],
  }))
  const sent = (action: string) => adminAccess.mock.calls.filter(([input]) => input.action === action)
  const show = (node: ReactNode) => act(async () => root.render(<StrictMode>{node}</StrictMode>))
  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const press = (element: Element | null) => act(async () => (element as HTMLElement).click())
  const settle = (outcome: string | null) => act(async () => useAdminApprovalStore.getState().open!.settle(outcome))
  /** Gets two admins' approval for resetting the third. */
  async function startReset() {
    await show(<AdminSignOffPanel settingsState="unlocked" />)
    await press(host.querySelector('[aria-label="Lost both for Admin Three"]'))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('sartrackerElectron', { adminAccess })
    answers = { askToReset: { code: 'approval', approval: APPROVAL }, readApproval: { approval: APPROVAL } }
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useAdminApprovalStore.setState({ open: null })
    vi.unstubAllGlobals()
    adminAccess.mockClear()
  })

  it('ends the approval when the new passphrase is cancelled', async () => {
    await startReset()
    await settle(null)
    expect(find('admin-sign-off-new')).not.toBeNull()
    adminAccess.mockClear()
    await press(find('admin-sign-off-cancel'))
    expect(sent('cancel')).toHaveLength(1)
  })

  it('ends the approval when Settings closes at the new passphrase, or while two admins are being asked', async () => {
    await startReset()
    await settle(null)
    adminAccess.mockClear()
    await show(null)
    expect(sent('cancel')).toHaveLength(1)

    await startReset()
    expect(useAdminApprovalStore.getState().open).not.toBeNull()
    adminAccess.mockClear()
    await show(null)
    expect(sent('cancel').length + sent('cancelApproval').length).toBeGreaterThan(0)
    expect(useAdminApprovalStore.getState().open).toBeNull()
  })

  it('goes back to the list, and says why, when the change can no longer be made', async () => {
    await startReset()
    await settle(null)
    answers.beginReset = { code: 'not_allowed' }
    for (const id of ['admin-sign-off-new', 'admin-sign-off-repeat']) (find(id) as HTMLInputElement).value = 'synthetic new passphrase'
    await press(find('admin-sign-off-submit'))
    expect(find('admin-sign-off-list')).not.toBeNull()
    expect(find('admin-sign-off-message')?.textContent).toMatch(/not allowed/u)
  })

  it('does not offer the person being reset as an approver', async () => {
    await show(<AdminApprovalDialog approvalId="reset-1" settle={vi.fn()} />)
    expect([...find('admin-approval-admin')!.querySelectorAll('option')].map((option) => option.textContent))
      .toEqual(['Choose your name', 'Admin One', 'Admin Two'])
  })

  it('ends one approval, and lets the next open, when its window disappears', async () => {
    const first = collectAdminApproval('first')
    const second = collectAdminApproval('second')
    await vi.waitFor(() => expect(useAdminApprovalStore.getState().open?.approvalId).toBe('first'))
    await show(<AdminApprovalDialog approvalId="first" settle={useAdminApprovalStore.getState().open!.settle} />)
    // Strict mode mounts twice; that must not end an approval that is on screen.
    expect(sent('cancelApproval')).toHaveLength(0)
    await show(null)
    await expect(first).resolves.toMatch(/Not changed/u)
    expect(sent('cancelApproval')).toEqual([[{ action: 'cancelApproval', approvalId: 'first' }]])
    await vi.waitFor(() => expect(useAdminApprovalStore.getState().open?.approvalId).toBe('second'))
    useAdminApprovalStore.getState().open!.settle(null)
    await expect(second).resolves.toBeNull()
  })

  it('does not take the keyboard listener off and on for each letter', async () => {
    await show(<AdminApprovalDialog approvalId="reset-1" settle={vi.fn()} />)
    const listen = vi.spyOn(window, 'addEventListener')
    await act(async () => {
      const select = find('admin-approval-admin') as HTMLSelectElement
      select.value = 'id-1'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(listen.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(0)
    listen.mockRestore()
  })

  it('ends the one-admin sign-off for lost history when its question disappears', async () => {
    const gap = { deviceId: '5', deviceName: 'Synthetic', missingFrom: '2027-01-01T10:00:00.000Z', missingTo: '2027-01-01T12:00:00.000Z', savedPositions: 0 }
    answers = {
      checkLostHistory: { lostHistory: { ready: true, blocked: null, gaps: [gap] } },
      askLostHistory: { code: 'approval', approval: { ...APPROVAL, approvalId: 'lost-1', needed: 1, excludeAdminId: null } },
    }
    const onSigned = vi.fn()
    await show(<MissionLostHistoryDialog missionId="m" onCancel={vi.fn()} onSigned={onSigned} />)
    for (const id of ['confirmation', 'reason']) {
      await act(async () => {
        const field = find(`mission-lost-history-${id}`) as HTMLTextAreaElement
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Synthetic.')
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await press(find('mission-lost-history-sign'))
    expect(useAdminApprovalStore.getState().open?.approvalId).toBe('lost-1')
    await show(null)
    expect(sent('cancelApproval')).toEqual([[{ action: 'cancelApproval', approvalId: 'lost-1' }]])
    expect(useAdminApprovalStore.getState().open).toBeNull()
    expect(onSigned).not.toHaveBeenCalled()
  })
})
