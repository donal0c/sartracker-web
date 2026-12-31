// @vitest-environment jsdom

import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MissionReviewWorkspace } from '../../src/components/mission-review-workspace'
import { useMissionArchiveReviewStore } from '../../src/features/mission-review/mission-archive-review-store'
import {
  applyMissionReviewController,
  applyMissionReviewRuntime,
  useMissionReviewStore,
} from '../../src/features/mission-review/mission-review-store'
import { useMissionReviewWorkspaceStore } from '../../src/features/mission-review/mission-review-workspace-store'
import { useReviewFailureStore } from '../../src/features/mission-review/review-failure-store'
import { startMissionReviewRuntime } from '../../src/features/mission-review/start-mission-review-runtime'
import {
  applyMissionGovernanceController,
  applyMissionGovernanceRuntime,
  useMissionStore,
} from '../../src/features/mission/mission-store'
import { startMissionGovernanceRuntime } from '../../src/features/mission/start-mission-governance-runtime'
import type { ArchiveReviewPublicSession } from '../../src/infrastructure/archive-review/archive-review-types'
import type { Mission, MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const { createElectronMissionStore } = createRequire(import.meta.url)(
  '../../electron/mission-store.cjs',
) as {
  readonly createElectronMissionStore: (input: {
    readonly userDataPath: string
    readonly readAdminRoster: () => Promise<readonly string[]>
  }) => MissionStore & { readonly close: () => void }
}

const NAME = 'Archived search'

/**
 * The archive session is a stand-in. The finalized mission, its unlock for
 * correction and the Mission panel's re-read all go through the real store.
 */
describe('Mission panel after Restore for correction [DON-467]', { timeout: 60_000 }, () => {
  let host: HTMLDivElement
  let root: Root
  let userDataPath: string
  let store: ReturnType<typeof createElectronMissionStore>
  let mission: Mission
  /** Overrides only the Mission panel's list read. */
  let listGovernanceMissions: () => Promise<readonly Mission[]>
  let failAfterCommit: boolean

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    await import('../../src/features/mission-review/mission-archive-review-operator-ui')
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-restore-governance-'))
    store = createElectronMissionStore({ userDataPath, readAdminRoster: async () => ['Duty Admin'] })
    failAfterCommit = false
    mission = await store.createMission({ name: NAME })
    await store.finishMission(mission.id)
    const { archive } = await store.finalizeMission(mission.id, {
      passphrase: 'Four calm words 2026!',
      recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
    })
    listGovernanceMissions = () => store.listMissions()
    applyMissionGovernanceController(await startMissionGovernanceRuntime({
      missionStore: { ...store, listMissions: () => listGovernanceMissions() },
      applyRuntime: applyMissionGovernanceRuntime,
    }))
    applyMissionReviewController(await startMissionReviewRuntime({
      missionStore: store,
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: applyMissionReviewRuntime,
    }))
    const session = {
      sessionId: 'session-1', archiveId: archive.id, missionId: mission.id,
      containerVersion: 2, encrypted: true, verified: true, immutable: true,
      ciphertextSha256: archive.ciphertext_sha256, previousArchiveId: null,
      openedAt: '2026-08-30T09:00:00.000Z', plaintextResidual: 'permission_restricted_session_open',
    } as ArchiveReviewPublicSession
    useMissionArchiveReviewStore.setState({
      phase: 'open',
      activeSession: session,
      activeArchiveId: archive.id,
      timeline: [{
        mission: await store.getMission(mission.id) as Mission,
        archives: await store.listMissionArchives(mission.id),
      }],
      controller: {
        refreshTimeline: vi.fn().mockResolvedValue(true),
        closeArchiveReview: vi.fn().mockResolvedValue(undefined),
        restoreForCorrection: async (input: { readonly admin_name: string, readonly reason: string }) => {
          await store.unlockFinalizedMission({ mission_id: mission.id, ...input })
          useMissionArchiveReviewStore.setState({ phase: 'idle', activeSession: null, activeArchiveId: null })
          if (failAfterCommit) throw new Error('Archive correction committed; recovery is required.')
        },
      } as never,
    })
    useMissionReviewWorkspaceStore.setState({ open: true })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root.render(createElement(MissionReviewWorkspace)))
    await waitUntil(() => expect(field('archive-review-restore-correction')).not.toBeNull())
    await waitUntil(() => expect(useMissionReviewStore.getState().snapshot?.mission.id).toBe(mission.id))
    expect(useMissionStore.getState().governanceMission?.status).toBe('finalized')
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useMissionReviewWorkspaceStore.setState({ open: false })
    useMissionReviewStore.setState(useMissionReviewStore.getInitialState())
    useMissionArchiveReviewStore.setState(useMissionArchiveReviewStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
    useReviewFailureStore.setState({ failures: [] })
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it.each([
    ['succeeds', false],
    ['is saved but then reports recovery trouble', true],
  ])('shows the restored status when the restore %s', async (_name, trouble) => {
    failAfterCommit = trouble
    await restore()
    await waitUntil(() => expect(useMissionStore.getState().governanceMission).toMatchObject({
      id: mission.id, status: 'finished',
    }))
    expect(notices()).toEqual([])
  })

  it('says the Mission panel is out of date, not that the restore failed, until Refresh re-reads it', async () => {
    listGovernanceMissions = async () => { throw new Error('Mission list unavailable.') }
    await restore()
    await waitUntil(() => expect(notices()).toHaveLength(1))
    expect(notices()[0]).toContain(`Mission panel not updated for ${NAME}`)
    expect(notices()[0]).toContain('Mission list unavailable.')
    expect(notices()[0]).toMatch(/press Refresh in Review/iu)
    expect(host.textContent).not.toContain('restore failed')
    // Dismissing would hide a panel that is still wrong.
    expect(field('review-failure-dismiss')).toBeNull()

    await press('mission-review-refresh')
    await waitUntil(() => expect(useMissionReviewStore.getState().refreshing).toBe(false))
    expect(notices()).toHaveLength(1)

    listGovernanceMissions = () => store.listMissions()
    await press('mission-review-refresh')
    await waitUntil(() => expect(notices()).toEqual([]))
    expect(useMissionStore.getState().governanceMission?.status).toBe('finished')
  })

  it('clears the notice when the Mission panel re-reads itself without Review\'s Refresh', async () => {
    listGovernanceMissions = async () => { throw new Error('Mission list unavailable.') }
    await restore()
    await waitUntil(() => expect(notices()).toHaveLength(1))

    listGovernanceMissions = () => store.listMissions()
    await act(async () => useMissionStore.getState().governanceController!.refreshGovernanceMission())
    expect(useMissionStore.getState().governanceMission?.status).toBe('finished')
    expect(notices()).toEqual([])
  })

  /** Fills the correction form and presses Restore for correction. */
  async function restore(): Promise<void> {
    fill('archive-review-correction-admin', 'Duty Admin')
    fill('archive-review-correction-reason', 'Correct the clue description.')
    await press('archive-review-restore-correction')
    await waitUntil(() => expect(useMissionArchiveReviewStore.getState().phase).toBe('idle'))
  }

  function notices(): readonly string[] {
    return [...host.querySelectorAll('[data-testid="review-failure"]')].map((notice) => notice.textContent ?? '')
  }

  function field(testId: string): HTMLElement | null {
    return host.querySelector(`[data-testid="${testId}"]`)
  }

  function fill(testId: string, value: string): void {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(testId), value)
      field(testId)!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  async function press(testId: string): Promise<void> {
    await act(async () => field(testId)!.click())
  }

  /** Waits for real store reads, flushing React between attempts. */
  async function waitUntil(assertion: () => void): Promise<void> {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
      assertion()
    }, { timeout: 10_000 })
  }
})
