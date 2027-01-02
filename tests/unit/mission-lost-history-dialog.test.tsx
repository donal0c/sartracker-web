import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAdminApprovalStore } from '../../src/features/admin-sign-off/admin-approval'
import { LostHistoryWarning } from '../../src/components/lost-history-warning'
import { MissionLostHistoryDialog } from '../../src/components/mission-lost-history-dialog'

const GAP = { deviceId: '5', deviceName: 'Synthetic tracker', missingFrom: '2027-01-01T10:00:00.000Z', missingTo: '2027-01-01T12:00:00.000Z' }
const reply = (extra: object) => ({ code: 'ok', state: 'ready', ready: true, copyWarning: false, admins: [], ...extra })
const READY = reply({ lostHistory: { ready: true, blocked: null, gaps: [GAP] } })

describe('lost-history dialog when things go wrong [DON-220]', () => {
  let root: Root
  let host: HTMLDivElement
  const adminAccess = vi.fn()
  const onSigned = vi.fn()
  const find = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="mission-lost-history-${id}"]`)
  const open = () => act(async () => root.render(<MissionLostHistoryDialog missionId="mission-1" onCancel={vi.fn()} onSigned={onSigned} />))
  const fill = (id: string, value: string) => act(() => {
    const field = find<HTMLTextAreaElement>(id)!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('sartrackerElectron', { adminAccess })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('offers no signature when the check fails, says so, and can check again', async () => {
    adminAccess.mockRejectedValueOnce(new Error('synthetic fault')).mockResolvedValueOnce(READY)
    await open()
    expect(find('message')?.textContent).toContain('Could not check what is missing')
    expect(find('sign')).toBeNull()
    await act(async () => find('check')!.click())
    expect(find('message')).toBeNull()
    expect(find('sign')).not.toBeNull()
  })

  it('lists two periods of one tracker that start missing at the same time', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const gaps = [GAP, { ...GAP, missingTo: '2027-01-01T13:00:00.000Z' }]
    adminAccess.mockResolvedValueOnce(reply({ lostHistory: { ready: true, blocked: null, gaps } }))
    await open()
    expect(find('gaps')?.querySelectorAll('li')).toHaveLength(2)
    const lostHistory = { recordedAt: GAP.missingTo, unreadable: false, adminName: 'Admin One', confirmation: 'Rang.', reason: 'Deleted.',
      gaps: gaps.map((gap) => ({ ...gap, savedPositions: 0 })) }
    await act(async () => root.render(<LostHistoryWarning lostHistory={lostHistory} />))
    expect(host.querySelectorAll('[data-testid="lost-history-gaps"] li')).toHaveLength(2)
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()
  })

  it('keeps what was typed and never finishes when the desktop app refuses at the last moment', async () => {
    adminAccess.mockResolvedValueOnce(READY)
      .mockResolvedValueOnce(reply({ code: 'not_lost', lostHistory: { ready: false, blocked: 'The server now answers.', gaps: [GAP] } }))
      .mockResolvedValueOnce(READY)
    await open()
    fill('confirmation', 'Rang the host.')
    fill('reason', 'Deleted.')
    await act(async () => find('sign')!.click())
    expect(adminAccess).toHaveBeenLastCalledWith({ action: 'askLostHistory', missionId: 'mission-1', confirmation: 'Rang the host.', reason: 'Deleted.' })
    expect(find('blocked')?.textContent).toContain('The server now answers.')
    expect(find('sign')).toBeNull()
    expect(onSigned).not.toHaveBeenCalled()
    await act(async () => find('check')!.click())
    expect(find<HTMLTextAreaElement>('confirmation')?.value).toBe('Rang the host.')
  })

  describe('can be stopped while the server is asked', () => {
    const never = () => new Promise(() => undefined)
    const press = () => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

    it.each(['check again', 'sign'])('after %s', async (step) => {
      const onCancel = vi.fn()
      adminAccess.mockResolvedValueOnce(step === 'sign' ? READY : reply({ lostHistory: { ready: false, blocked: 'Wait.', gaps: [GAP] } })).mockImplementation(never)
      await act(async () => root.render(<MissionLostHistoryDialog missionId="mission-1" onCancel={onCancel} onSigned={onSigned} />))
      if (step === 'sign') {
        fill('confirmation', 'Rang the host.')
        fill('reason', 'Deleted.')
      }
      await act(async () => find(step === 'sign' ? 'sign' : 'check')!.click())
      expect(find<HTMLButtonElement>('cancel')!.disabled).toBe(false)
      // The pressed button is off now, so the question itself keeps the keyboard.
      expect(host.contains(document.activeElement)).toBe(true)
      press()
      expect(onCancel).toHaveBeenCalledOnce()
      await act(async () => find('cancel')!.click())
      expect(onCancel).toHaveBeenCalledTimes(2)
    })

    it('ends an approval that arrives after it was stopped', async () => {
      let answer: (value: object) => void
      adminAccess.mockResolvedValueOnce(READY).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve })).mockResolvedValue(reply({}))
      await open()
      fill('confirmation', 'Rang the host.')
      fill('reason', 'Deleted.')
      await act(async () => find('sign')!.click())
      await act(async () => root.render(null))
      await act(async () => answer(reply({ code: 'approval', approval: { approvalId: 'late-1' } })))
      expect(adminAccess).toHaveBeenLastCalledWith({ action: 'cancelApproval', approvalId: 'late-1' })
      expect(useAdminApprovalStore.getState().open).toBeNull()
    })

    it('leaves Escape to the sign-off window while that is open', async () => {
      const onCancel = vi.fn()
      adminAccess.mockResolvedValueOnce(READY)
        .mockResolvedValueOnce(reply({ code: 'approval', approval: { approvalId: 'lost-2', title: '', lines: [], reason: 'Deleted.', approvedBy: [], needed: 1 } }))
        .mockResolvedValue(reply({}))
      await act(async () => root.render(<MissionLostHistoryDialog missionId="mission-1" onCancel={onCancel} onSigned={onSigned} />))
      fill('confirmation', 'Rang the host.')
      fill('reason', 'Deleted.')
      await act(async () => find('sign')!.click())
      press()
      expect(onCancel).not.toHaveBeenCalled()
      await act(async () => useAdminApprovalStore.getState().open!.settle('Not signed.'))
      expect(find('message')?.textContent).toContain('Not signed.')
      press()
      expect(onCancel).toHaveBeenCalledOnce()
    })
  })

  describe('after the admin signs', () => {
    const APPROVED = reply({ code: 'approval', approval: { approvalId: 'lost-1', title: '', lines: [], reason: 'Deleted.', approvedBy: [], needed: 1 } })
    let answer: (value: object) => void
    const onCancel = vi.fn()
    async function sign() {
      adminAccess.mockImplementation(async (input: { action: string }) => input.action === 'checkLostHistory' ? READY : input.action === 'askLostHistory' ? APPROVED
        : input.action === 'confirmLostHistory' ? new Promise((resolve) => { answer = resolve }) : reply({}))
      await act(async () => root.render(<MissionLostHistoryDialog missionId="mission-1" onCancel={onCancel} onSigned={onSigned} />))
      fill('confirmation', 'Rang the host.')
      fill('reason', 'Deleted.')
      await act(async () => find('sign')!.click())
      await act(async () => useAdminApprovalStore.getState().open!.settle(null))
    }
    const cancelled = () => adminAccess.mock.calls.filter(([input]) => input.action === 'cancelApproval')

    it('asks the server again before it lets Finish stop recording', async () => {
      await sign()
      expect(adminAccess).toHaveBeenLastCalledWith({ action: 'confirmLostHistory', missionId: 'mission-1', confirmation: 'Rang the host.', reason: 'Deleted.' })
      expect(find('asking')?.textContent).toContain('still recording')
      expect(onSigned).not.toHaveBeenCalled()
      await act(async () => answer(reply({ code: 'done' })))
      expect(onSigned).toHaveBeenCalledExactlyOnceWith({ confirmation: 'Rang the host.', reason: 'Deleted.' }, 'lost-1')
      expect(cancelled()).toHaveLength(0)
    })

    it('never starts Finish when that fails, and says why', async () => {
      await sign()
      await act(async () => answer(reply({ code: 'not_lost', lostHistory: { ready: false, blocked: 'The login was refused.', gaps: [GAP] } })))
      expect(onSigned).not.toHaveBeenCalled()
      expect(find('blocked')?.textContent).toContain('The login was refused.')
      expect(find('message')?.textContent).toContain('signed off again')
      expect(cancelled()).toHaveLength(1)
      expect(find<HTMLTextAreaElement>('confirmation')).toBeNull()
    })

    it('can be stopped while the server is asked, which ends the signature', async () => {
      await sign()
      const cancel = find<HTMLButtonElement>('cancel')!
      expect(cancel.disabled).toBe(false)
      await act(async () => cancel.click())
      expect(onCancel).toHaveBeenCalledOnce()
      await act(async () => root.render(null))
      await act(async () => answer(reply({ code: 'done' })))
      expect(cancelled()).toHaveLength(1)
      expect(onSigned).not.toHaveBeenCalled()
    })
  })
})
