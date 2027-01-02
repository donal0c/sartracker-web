import { describe, expect, it, vi } from 'vitest'

import {
  createBreadcrumbRemovalController,
  EMPTY_BREADCRUMB_REMOVALS,
  type BreadcrumbRemovalController,
  type BreadcrumbRemovalRuntimeState,
  type BreadcrumbRemovalStoreBoundary,
} from '../../src/features/breadcrumb-removals/breadcrumb-removal-controller'
import type { BreadcrumbRemovalState } from '../../src/infrastructure/mission-store/tauri-mission-store'

/** A promise settled by the test. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** Lets every already-settled promise run its callbacks. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function record(missionId: string, hiddenCount = 0): BreadcrumbRemovalState {
  return { missionId, revision: hiddenCount ? 1 : 0, removals: [], hiddenCount, unreadableCount: 0, devices: [] }
}

function preview(missionId: string, token: string) {
  return {
    missionId, token, revision: 0, positionCount: 2, alreadyRemovedCount: 0, searchPassCount: 0, from: null, to: null,
    devices: [], xy: Float64Array.of(-9, 52, -9.1, 52),
  }
}

function start() {
  let state: BreadcrumbRemovalRuntimeState = EMPTY_BREADCRUMB_REMOVALS
  const store = {
    readBreadcrumbRemovals: vi.fn(async (missionId: string) => record(missionId)),
    previewBreadcrumbRemoval: vi.fn(async (input: { missionId: string }) => preview(input.missionId, 't1')),
    cancelBreadcrumbRemovalPreview: vi.fn<BreadcrumbRemovalStoreBoundary['cancelBreadcrumbRemovalPreview']>(async () => true),
    confirmBreadcrumbRemoval: vi.fn(async () => ({ removalId: 'r1', positionCount: 2 })),
    restoreBreadcrumbRemoval: vi.fn(async () => ({ removalId: 'r1' })),
  }
  const onChanged = vi.fn()
  const controller = createBreadcrumbRemovalController({ store, publish: next => { state = next }, onChanged })
  return { controller, store, onChanged, state: () => state }
}

const choice = (missionId: string) => ({ missionId, mode: 'outside_areas' as const, areaIds: ['area'] })

describe('breadcrumb removal controller', () => {
  it('previews, removes, then rereads what is now hidden', async () => {
    const { controller, store, state, onChanged } = start()
    await controller.setMission('m1')
    await controller.preview(choice('m1'))
    expect(state().preview?.positionCount).toBe(2)
    expect(onChanged).not.toHaveBeenCalled()
    store.readBreadcrumbRemovals.mockResolvedValueOnce(record('m1', 2))
    controller.setDraft({ reason: 'Driving to the site' })
    expect(await controller.confirm()).toBe(true)
    expect(store.confirmBreadcrumbRemoval).toHaveBeenCalledWith({ missionId: 'm1', token: 't1', reason: 'Driving to the site' })
    expect(state()).toMatchObject({ preview: null, working: null, problem: null, record: { hiddenCount: 2 }, draft: { reason: '' } })
    expect(onChanged).toHaveBeenCalledWith('m1')
  })

  it('keeps the preview and the reason when saving fails, so it can be tried again', async () => {
    const { controller, store, state, onChanged } = start()
    await controller.setMission('m1')
    await controller.preview(choice('m1'))
    controller.setDraft({ reason: 'Wrong tracker' })
    store.confirmBreadcrumbRemoval.mockRejectedValueOnce(new Error('disk full'))
    expect(await controller.confirm()).toBe(false)
    expect(state()).toMatchObject({ working: null, draft: { reason: 'Wrong tracker' } })
    expect(state().preview).not.toBeNull()
    expect(state().problem).toMatch(/not removed.*disk full/iu)
    expect(onChanged).not.toHaveBeenCalled()
    expect(await controller.confirm()).toBe(true)
  })

  it('says the removal was saved when only the reread fails', async () => {
    const { controller, store, state, onChanged } = start()
    await controller.setMission('m1')
    await controller.preview(choice('m1'))
    store.readBreadcrumbRemovals.mockRejectedValueOnce(new Error('busy'))
    expect(await controller.confirm()).toBe(true)
    expect(state().problem).toBeNull()
    expect(state().readError).toMatch(/busy/u)
    expect(onChanged).toHaveBeenCalledWith('m1')
    await controller.retry()
    expect(state().readError).toBeNull()
  })

  it('ignores a superseded preview and releases it', async () => {
    const { controller, store, state } = start()
    await controller.setMission('m1')
    const slow = deferred<ReturnType<typeof preview>>()
    store.previewBreadcrumbRemoval.mockReturnValueOnce(slow.promise)
    const first = controller.preview(choice('m1'))
    store.previewBreadcrumbRemoval.mockResolvedValueOnce(preview('m1', 'new'))
    await controller.preview(choice('m1'))
    slow.resolve(preview('m1', 'old'))
    await first
    expect(state().preview?.token).toBe('new')
    expect(store.cancelBreadcrumbRemovalPreview).toHaveBeenCalledWith('old')
  })

  it('never shows one mission its neighbour, even after going back to it', async () => {
    const { controller, store, state } = start()
    const slow = deferred<BreadcrumbRemovalState>()
    store.readBreadcrumbRemovals.mockReturnValueOnce(slow.promise)
    const first = controller.setMission('m1')
    await controller.setMission('m2')
    store.readBreadcrumbRemovals.mockResolvedValueOnce(record('m1', 7))
    await controller.setMission('m1')
    slow.resolve(record('m1', 99))
    await first
    expect(state()).toMatchObject({ missionId: 'm1', record: { hiddenCount: 7 } })
  })

  it('reports a save that failed after its mission closed', async () => {
    const { controller, store, state } = start()
    await controller.setMission('m1')
    await controller.preview(choice('m1'))
    const slow = deferred<{ removalId: string; positionCount: number }>()
    store.confirmBreadcrumbRemoval.mockReturnValueOnce(slow.promise)
    const saving = controller.confirm()
    await controller.setMission('m2')
    slow.reject(new Error('disk full'))
    await saving
    await settle()
    expect(state().missionId).toBe('m2')
    expect(state().problem).toMatch(/earlier mission.*disk full/iu)
    controller.dismissProblem()
    expect(state().problem).toBeNull()
  })

  it('drops the preview when the choice changes, but not the typed reason', async () => {
    const { controller, store, state } = start()
    await controller.setMission('m1')
    controller.setDraft({ reason: 'Keep me' })
    await controller.preview(choice('m1'))
    controller.setDraft({ areaIds: ['other'] })
    expect(state().preview).toBeNull()
    expect(state().draft.reason).toBe('Keep me')
    expect(store.cancelBreadcrumbRemovalPreview).toHaveBeenCalledWith('t1')
  })

  it('puts a removal back once, and reports a refusal', async () => {
    const { controller, store, state, onChanged } = start()
    await controller.setMission('m1')
    await Promise.all([controller.restore('r1'), controller.restore('r1')])
    expect(store.restoreBreadcrumbRemoval).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledWith('m1')
    store.restoreBreadcrumbRemoval.mockRejectedValueOnce(new Error('already back'))
    await controller.restore('r1')
    expect(state().problem).toMatch(/already back/u)
  })

  it('treats an unreadable list as unknown, never as nothing removed', async () => {
    const { controller, store, state } = start()
    store.readBreadcrumbRemovals.mockRejectedValueOnce(new Error('locked'))
    await controller.setMission('m1')
    expect(state()).toMatchObject({ record: null, loading: false })
    expect(state().readError).toMatch(/locked/u)
  })

  it.each([
    ['cancelling', (controller: BreadcrumbRemovalController) => controller.cancelPreview()],
    ['changing the choice', (controller: BreadcrumbRemovalController) => controller.setDraft({ from: '2026-12-01T08:00' })],
    ['closing the mission', (controller: BreadcrumbRemovalController) => void controller.setMission(null)],
    ['opening another mission', (controller: BreadcrumbRemovalController) => void controller.setMission('m2')],
  ])('stops a preview still being worked out when %s', async (_name, leave) => {
    const { controller, store, state } = start()
    await controller.setMission('m1')
    const running = deferred<ReturnType<typeof preview>>()
    store.previewBreadcrumbRemoval.mockReturnValueOnce(running.promise)
    const asked = controller.preview(choice('m1'))
    leave(controller)
    expect(store.cancelBreadcrumbRemovalPreview.mock.calls).toEqual([[{ missionId: 'm1' }]])
    running.reject(new Error('This preview was cancelled.'))
    await asked
    // The operator asked for this, so it is not a problem to report.
    expect(state()).toMatchObject({ preview: null, working: null, problem: null })
  })

  it('does not stop a preview when only the reason changes', async () => {
    const { controller, store, state } = start()
    await controller.setMission('m1')
    const running = deferred<ReturnType<typeof preview>>()
    store.previewBreadcrumbRemoval.mockReturnValueOnce(running.promise)
    const asked = controller.preview(choice('m1'))
    controller.setDraft({ reason: 'Drive home' })
    expect(store.cancelBreadcrumbRemovalPreview).not.toHaveBeenCalled()
    running.resolve(preview('m1', 't9'))
    await asked
    expect(state().preview?.token).toBe('t9')
  })

  it('rereads quietly to take in saved fixes, without hiding the line or reporting a failure as damage', async () => {
    const { controller, store, state } = start()
    store.readBreadcrumbRemovals.mockResolvedValueOnce(record('m1', 2))
    await controller.setMission('m1')
    const reread = deferred<BreadcrumbRemovalState>()
    store.readBreadcrumbRemovals.mockReturnValueOnce(reread.promise)
    const asked = controller.refresh()
    void controller.refresh()
    expect(store.readBreadcrumbRemovals).toHaveBeenCalledTimes(2)
    expect(state()).toMatchObject({ loading: false, record: { hiddenCount: 2 } })
    reread.reject(new Error('Busy'))
    await asked
    // The list itself has not changed, so the last one is still right.
    expect(state()).toMatchObject({ loading: false, readError: null, record: { hiddenCount: 2 } })
    const fresh = record('m1', 2)
    store.readBreadcrumbRemovals.mockResolvedValueOnce(fresh)
    await controller.refresh()
    expect(state().record).toBe(fresh)
  })

  it('never lets a quiet reread replace a newer list, or clear a failed one', async () => {
    const { controller, store, state } = start()
    store.readBreadcrumbRemovals.mockResolvedValueOnce(record('m1', 2))
    await controller.setMission('m1')
    const slow = deferred<BreadcrumbRemovalState>()
    store.readBreadcrumbRemovals.mockReturnValueOnce(slow.promise)
    const asked = controller.refresh()
    await controller.restore('r1')
    expect(state().record?.hiddenCount).toBe(0)
    slow.resolve(record('m1', 2))
    await asked
    expect(state().record?.hiddenCount).toBe(0)
    store.readBreadcrumbRemovals.mockRejectedValueOnce(new Error('Synthetic'))
    await controller.retry()
    const calls = store.readBreadcrumbRemovals.mock.calls.length
    await controller.refresh()
    // A failed list stays failed until the operator's own Retry.
    expect(store.readBreadcrumbRemovals).toHaveBeenCalledTimes(calls)
    expect(state().readError).toMatch(/Synthetic/u)
  })
})
