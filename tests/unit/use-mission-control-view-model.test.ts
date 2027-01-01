import React, { useEffect } from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_APP_SETTINGS } from '../../src/features/settings/settings-types'
import type { Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { useFocusModeStore } from '../../src/features/focus-mode/focus-mode-store'
import { useMissionStore } from '../../src/features/mission/mission-store'
import type { MissionControlViewModel } from '../../src/features/mission/use-mission-control-view-model'
import { useMissionControlViewModel } from '../../src/features/mission/use-mission-control-view-model'
import { useMissionReviewWorkspaceStore } from '../../src/features/mission-review/mission-review-workspace-store'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { useSettingsWorkspaceStore } from '../../src/features/settings/settings-workspace-store'
import { useIngestHealthStore } from '../../src/features/tracking/ingest-health-store'
import { markTrackingStopped, useTrackingStore } from '../../src/features/tracking/tracking-store'

const mocks = vi.hoisted(() => ({
  loadAppSettings: vi.fn(),
  getAppRuntimeController: vi.fn(),
}))

const ARCHIVE_CUSTODY = {
  operationId: '8b8fe5e4-1f0f-4b1b-87b2-36f7ff5c33a1',
  passphrase: 'Archive-Custody-2026',
  recoveryCode: '0123-4567-89AB-CDEF',
} as const

vi.mock('../../src/infrastructure/settings-store/tauri-settings-store', () => ({
  loadAppSettings: mocks.loadAppSettings,
}))

vi.mock('../../src/features/runtime/app-runtime-controller', () => ({
  getAppRuntimeController: mocks.getAppRuntimeController,
}))

const HISTORY_REFUSAL =
  'Mission cannot be finished while 3 participant history backfill checkpoint(s) are incomplete. Keep the mission active and retry history backfill before finishing.'

describe('useMissionControlViewModel', () => {
  let root: Root | null = null
  let host: HTMLDivElement | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-17T10:00:00.000Z'))
    mocks.loadAppSettings.mockResolvedValue({
      ...DEFAULT_APP_SETTINGS,
      missionDefaults: {
        ...DEFAULT_APP_SETTINGS.missionDefaults,
        adminRoster: ['Incident Controller', 'Ops Lead'],
      },
    })
    resetStores()
  })

  afterEach(() => {
    if (root !== null) {
      act(() => root?.unmount())
    }
    host?.remove()
    root = null
    host = null
    vi.useRealTimers()
    vi.clearAllMocks()
    resetStores()
  })

  it('keeps roster failure separate and clears it on successful retry', async () => {
    mocks.loadAppSettings.mockRejectedValueOnce(new Error('Roster unavailable'))
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowUnlockDialog(true) })
    expect(getModel().rosterError).toBe('Roster unavailable')
    expect(getModel().actionError).toBeNull()
    await act(async () => { getModel().retryAdminRoster() })
    expect(getModel().rosterError).toBeNull()
    expect(getModel().adminRoster).toContain('Ops Lead')
  })

  it('successful roster loading does not erase an unrelated mission action failure', async () => {
    useMissionStore.setState({ phase: 'active', currentMission: createMission({ status: 'active' }), controller: createController({ pauseMission: vi.fn().mockRejectedValue(new Error('Pause failed')) }) })
    const { getModel } = renderHook()
    await act(async () => { await getModel().pauseOrResume() })
    expect(getModel().actionError).toBe('Pause failed')
    await act(async () => { getModel().setShowUnlockDialog(true) })
    expect(getModel().adminRoster).toContain('Ops Lead')
    expect(getModel().actionError).toBe('Pause failed')
  })

  it('retries roster loading when a failed dialog is closed and reopened', async () => {
    mocks.loadAppSettings.mockRejectedValueOnce(new Error('Roster unavailable'))
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowUnlockDialog(true) })
    expect(getModel().rosterError).toBe('Roster unavailable')
    act(() => { getModel().setShowUnlockDialog(false) })
    await act(async () => { getModel().setShowUnlockDialog(true) })
    expect(getModel().rosterError).toBeNull()
    expect(getModel().actionError).toBeNull()
  })

  it('distinguishes a loading, failed and empty roster so failure is never shown as "no admins" [DON-281]', async () => {
    let resolveSettings: (value: unknown) => void = () => undefined
    mocks.loadAppSettings.mockReturnValueOnce(new Promise((resolve) => { resolveSettings = resolve }))
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowUnlockDialog(true) })
    expect(getModel().rosterStatus).toBe('loading')

    await act(async () => { resolveSettings(settingsWithAdminRoster([])) })
    expect(getModel().rosterStatus).toBe('ready')
    expect(getModel().adminRoster).toEqual([])

    mocks.loadAppSettings.mockRejectedValueOnce(new Error('Roster unavailable'))
    await act(async () => { getModel().retryAdminRoster() })
    expect(getModel().rosterStatus).toBe('error')
  })

  it('routes an empty roster through Settings and back to the same acknowledgement draft [DON-281]', async () => {
    mocks.loadAppSettings.mockResolvedValueOnce(settingsWithAdminRoster([]))
    const governanceController = createEvidenceLossGovernanceController()
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
    })
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowEvidenceLossDialog(true) })
    expect(getModel().adminRoster).toEqual([])
    act(() => getModel().setEvidenceLossReason('Crash logged at 22:14.'))

    act(() => getModel().openAdminRosterSettings())
    expect(getModel().showEvidenceLossDialog).toBe(false)
    expect(useSettingsWorkspaceStore.getState()).toMatchObject({ open: true, focusTarget: 'admin-roster' })

    mocks.loadAppSettings.mockResolvedValueOnce(settingsWithAdminRoster(['Ops Lead']))
    await act(async () => { useSettingsWorkspaceStore.getState().closeWorkspace() })
    expect(getModel().showEvidenceLossDialog).toBe(true)
    expect(getModel().adminRoster).toEqual(['Ops Lead'])
    expect(getModel().selectedAdmin).toBe('Ops Lead')
    expect(getModel().evidenceLossReason).toBe('Crash logged at 22:14.')
    expect(governanceController.acknowledgeGovernanceEvidenceLoss).not.toHaveBeenCalled()

    await act(async () => getModel().confirmEvidenceLossAcknowledgement())
    expect(governanceController.acknowledgeGovernanceEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-finished',
      admin_name: 'Ops Lead',
      reason: 'Crash logged at 22:14.',
    })
  })

  it('returns to the unlock dialog after an Admin Roster detour [DON-281]', async () => {
    mocks.loadAppSettings.mockResolvedValueOnce(settingsWithAdminRoster([]))
    useMissionStore.setState({
      governanceController: createEvidenceLossGovernanceController(),
      governanceMission: createMission({ id: 'mission-finalized', status: 'finalized' }),
    })
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowUnlockDialog(true) })
    act(() => getModel().setUnlockReason('Add follow-up notes'))
    act(() => getModel().openAdminRosterSettings())
    expect(getModel().showUnlockDialog).toBe(false)

    await act(async () => { useSettingsWorkspaceStore.getState().closeWorkspace() })
    expect(getModel().showUnlockDialog).toBe(true)
    expect(getModel().showEvidenceLossDialog).toBe(false)
    expect(getModel().unlockReason).toBe('Add follow-up notes')
  })

  it('does not reopen a governance decision for a mission that changed while Settings was open [DON-281]', async () => {
    mocks.loadAppSettings.mockResolvedValueOnce(settingsWithAdminRoster([]))
    useMissionStore.setState({
      governanceController: createEvidenceLossGovernanceController(),
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
    })
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowEvidenceLossDialog(true) })
    act(() => getModel().openAdminRosterSettings())

    act(() => useMissionStore.setState({
      governanceMission: createMission({ id: 'another-mission', status: 'finished' }),
    }))
    await act(async () => { useSettingsWorkspaceStore.getState().closeWorkspace() })
    expect(getModel().showEvidenceLossDialog).toBe(false)

    // A later unrelated Settings visit must not resurrect the stale return.
    await act(async () => { useSettingsWorkspaceStore.getState().openWorkspace() })
    await act(async () => { useSettingsWorkspaceStore.getState().closeWorkspace() })
    expect(getModel().showEvidenceLossDialog).toBe(false)
  })

  it('ignores the roster detour while a governance action is in flight [DON-281]', async () => {
    let rejectAcknowledgement: (error: Error) => void = () => undefined
    const governanceController = {
      ...createEvidenceLossGovernanceController(),
      acknowledgeGovernanceEvidenceLoss: vi.fn().mockReturnValue(
        new Promise((_resolve, reject) => { rejectAcknowledgement = reject }),
      ),
    }
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
    })
    const { getModel } = renderHook()
    await act(async () => { getModel().setShowEvidenceLossDialog(true) })
    act(() => getModel().setEvidenceLossReason('Crash logged.'))
    act(() => { void getModel().confirmEvidenceLossAcknowledgement() })
    expect(getModel().governanceBusy).toBe(true)

    act(() => getModel().openAdminRosterSettings())
    expect(getModel().showEvidenceLossDialog).toBe(true)
    expect(useSettingsWorkspaceStore.getState().open).toBe(false)

    await act(async () => { rejectAcknowledgement(new Error('Selected admin is not authorized.')) })
    expect(getModel().actionError).toMatch(/not authorized/i)
  })

  it('requires duplicate mission-name acknowledgement before starting a conflicting mission', async () => {
    const controller = createController({
      hasMissionNameConflict: vi.fn().mockResolvedValue(true),
    })
    useMissionStore.setState({
      controller,
      phase: 'idle',
      currentMission: null,
      recoverableMission: null,
    })
    const { getModel } = renderHook()

    act(() => {
      getModel().setMissionName('  Duplicate Mission  ')
      getModel().setStartOffsetHours('2')
    })

    await act(async () => {
      await getModel().startMission()
    })

    expect(controller.startMission).not.toHaveBeenCalled()
    expect(getModel().duplicateWarning).toContain('Mission name already exists')

    await act(async () => {
      await getModel().startMission()
    })

    expect(controller.startMission).toHaveBeenCalledWith({
      name: 'Duplicate Mission',
      startTime: '2026-05-17T08:00:00.000Z',
    })
    expect(getModel().missionName).toBe('')
    expect(getModel().startOffsetHours).toBe('0')
    expect(getModel().duplicateWarning).toBeNull()
  })

  it('turns off Start and Resume, but not Pause or Finish, once tracking has stopped [audit B1]', () => {
    useMissionStore.setState({ controller: createController() })
    const { getModel } = renderHook()
    expect(getModel().canStart).toBe(true)
    expect(getModel().trackingStoppedNote).toBeNull()

    act(() => markTrackingStopped())
    expect(getModel().canStart).toBe(false)
    expect(getModel().trackingStoppedNote).toMatch(/cannot be started or resumed in this window/u)

    act(() => useMissionStore.setState({ phase: 'active', currentMission: createMission() }))
    expect(getModel().canPauseOrResume).toBe(true)
    expect(getModel().canFinish).toBe(true)
    expect(getModel().trackingStoppedNote).toBeNull()

    act(() => useMissionStore.setState({ phase: 'paused', currentMission: createMission({ status: 'paused' }) }))
    expect(getModel().canPauseOrResume).toBe(false)
    expect(getModel().canFinish).toBe(true)
    expect(getModel().trackingStoppedNote).toMatch(/start it again/u)
  })

  it('keeps lifecycle control enablement tied to mission phase', () => {
    useMissionStore.setState({
      controller: createController(),
      phase: 'idle',
      currentMission: null,
      recoverableMission: null,
    })
    const { getModel } = renderHook()

    expect(getModel().canStart).toBe(true)
    expect(getModel().canPauseOrResume).toBe(false)
    expect(getModel().canFinish).toBe(false)

    act(() => {
      useMissionStore.setState({
        phase: 'active',
        currentMission: createMission({ status: 'active' }),
        recoverableMission: null,
      })
    })

    expect(getModel().canStart).toBe(false)
    expect(getModel().canPauseOrResume).toBe(true)
    expect(getModel().canFinish).toBe(true)
    expect(getModel().pauseResumeLabel).toBe('Pause')
  })

  it('stops before creation if the tracking account changes during the name check [DON-412]', async () => {
    const { startParticipantRuntime } = await import('../../src/features/participants/start-participant-runtime')
    const runtime = await startParticipantRuntime({ participantStore: {} as never, applyRuntime: vi.fn() })
    runtime.applyGroups([{ group_id: '10', name: 'Hill Team', parent_group_id: null }])
    await runtime.applyRoster([])
    runtime.toggleDraftGroup('10')
    const controller = createController({ hasMissionNameConflict: vi.fn(async () => {
      runtime.supersedeCatalogue()
      return false
    }) })
    useMissionStore.setState({ controller, phase: 'idle' })
    useParticipantStore.setState({ controller: runtime })
    const { getModel } = renderHook()
    act(() => getModel().setMissionName('Account changed'))
    await act(async () => getModel().startMission())
    expect(controller.startMission).not.toHaveBeenCalled()
    expect(getModel().startError).toMatch(/server.*Hill Team.*again/iu)
  })

  it('commits the draft captured before mission creation [DON-271] [DON-292]', async () => {
    const controller = createController()
    const draft = { groupIds: ['group-1'], deviceIds: ['device-2'] }
    const calls: string[] = []
    const takeDraftSnapshot = vi.fn(() => {
      calls.push('snapshot')
      return draft
    })
    const startMission = controller.startMission
    controller.startMission = vi.fn(async (input) => {
      calls.push('create')
      return startMission(input)
    })
    const selectInitialParticipants = vi.fn().mockResolvedValue([])
    useMissionStore.setState({ controller, phase: 'idle' })
    useParticipantStore.setState({
      controller: {
        takeDraftSnapshot,
        beginStart: () => vi.fn(),
        selectInitialParticipants,
      } as never,
    })
    const { getModel } = renderHook()
    act(() => getModel().setMissionName('Explicit Selection Mission'))

    await act(async () => getModel().startMission())

    expect(calls).toEqual(['snapshot', 'create'])
    expect(selectInitialParticipants).toHaveBeenCalledWith('mission-1', 'Mission coordinator', draft)
  })

  it('points governance at the mission just finished, not an earlier choice [DON-294]', async () => {
    const controller = createController({
      finishMission: vi.fn().mockResolvedValue(createMission({ id: 'mission-just-finished', status: 'finished' })),
    })
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      selectGovernanceMission: vi.fn().mockResolvedValue(undefined),
    }
    useMissionStore.setState({ controller, governanceController: governanceController as never, phase: 'active' })
    const { getModel } = renderHook()

    await act(async () => getModel().confirmFinish())

    expect(governanceController.selectGovernanceMission).toHaveBeenCalledWith('mission-just-finished')
  })

  it('clears the Start form but keeps the warning when adding people fails after the mission was created [DON-496]', async () => {
    const controller = createController({
      hasMissionNameConflict: vi.fn(async (name: string) => name === 'Recoverable Selection Mission'),
      startMission: vi.fn(async () => {
        const currentMission = createMission()
        useMissionStore.setState({ phase: 'active', currentMission })
        return currentMission
      }),
    })
    const selectInitialParticipants = vi.fn().mockRejectedValue(
      new Error('Participant selection could not be saved.'),
    )
    useMissionStore.setState({ controller, phase: 'idle' })
    useParticipantStore.setState({
      controller: { selectInitialParticipants, beginStart: () => vi.fn(), takeDraftSnapshot: () => ({ names: 'Hill Team' }) } as never,
    })
    const { getModel } = renderHook()
    act(() => {
      getModel().setMissionName('Recoverable Selection Mission')
      getModel().setStartOffsetHours('2')
    })

    await act(async () => getModel().startMission())
    expect(getModel().duplicateWarning).not.toBeNull()
    await act(async () => getModel().startMission())

    expect(getModel().startError).toMatch(/participant selection could not be saved/i)
    expect(getModel().startError).toMatch(/mission started.*Hill Team.*People.*Mission start/iu)
    act(() => useMissionStore.setState({ phase: 'idle', currentMission: null }))
    expect(getModel().startError).toBeNull()
    act(() => useMissionStore.setState({ phase: 'active', currentMission: createMission() }))
    expect(getModel().startError).toContain('Hill Team')
    act(() => getModel().acknowledgeStartWarning())
    expect(getModel().startError).toBeNull()
    expect(getModel().missionName).toBe('')
    expect(getModel().startOffsetHours).toBe('0')
    expect(getModel().duplicateWarning).toBeNull()

    // The next mission, with the roll back field untouched, starts now.
    act(() => useMissionStore.setState({ phase: 'idle', currentMission: null }))
    act(() => getModel().setMissionName('Next Mission'))
    await act(async () => getModel().startMission())
    expect(controller.startMission).toHaveBeenLastCalledWith({ name: 'Next Mission' })
  })

  it('keeps what the operator typed when the mission itself could not be created [DON-496]', async () => {
    const controller = createController({ startMission: vi.fn().mockRejectedValue(new Error('Disk is full.')) })
    useMissionStore.setState({ controller, phase: 'idle' })
    const { getModel } = renderHook()
    act(() => {
      getModel().setMissionName('Not created')
      getModel().setStartOffsetHours('2')
    })

    await act(async () => getModel().startMission())

    expect(getModel().startError).toBe('Disk is full.')
    expect(getModel().missionName).toBe('Not created')
    expect(getModel().startOffsetHours).toBe('2')
  })

  it('loads admin roster when unlock is opened and sends selected unlock details', async () => {
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      finalizeGovernanceMission: vi.fn(),
      acknowledgeGovernanceEvidenceLoss: vi.fn(),
      unlockGovernanceMission: vi.fn().mockResolvedValue(createMission({ status: 'finished' })),
    }
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finalized', status: 'finalized' }),
    })
    const { getModel } = renderHook()

    await act(async () => {
      getModel().setShowUnlockDialog(true)
      await Promise.resolve()
    })

    expect(mocks.loadAppSettings).toHaveBeenCalledOnce()
    expect(getModel().adminRoster).toEqual(['Incident Controller', 'Ops Lead'])
    expect(getModel().selectedAdmin).toBe('Incident Controller')

    act(() => {
      getModel().setUnlockReason('Correcting post-incident metadata.')
    })
    await act(async () => {
      await getModel().confirmUnlock()
    })

    expect(governanceController.unlockGovernanceMission).toHaveBeenCalledWith({
      mission_id: 'mission-finalized',
      admin_name: 'Incident Controller',
      reason: 'Correcting post-incident metadata.',
    })
    expect(getModel().showUnlockDialog).toBe(false)
    expect(getModel().unlockReason).toBe('')
  })

  it('binds recovery issuance, cancellation, and finalization custody to governance', async () => {
    const issuance = {
      operationId: ARCHIVE_CUSTODY.operationId,
      recoveryCode: ARCHIVE_CUSTODY.recoveryCode,
      expiresAt: '2026-05-17T10:10:00.000Z',
    }
    const finalizedMission = createMission({ id: 'mission-finished', status: 'finalized' })
    const finalizationResult = {
      mission: finalizedMission,
      archive: {
        id: 'archive-1',
        mission_id: finalizedMission.id,
        protected_finalization_epoch: 1,
        archive_kind: 'finalized' as const,
        container_version: 2 as const,
        archive_path: '/archives/mission-finished.sararch',
        ciphertext_sha256: 'a'.repeat(64),
        size_bytes: 1024,
        created_at: '2026-05-17T10:00:00.000Z',
        verified_at: '2026-05-17T10:01:00.000Z',
        previous_archive_id: null,
        status: 'verified' as const,
        availability: 'present' as const,
        availability_reason: null,
        slots: [
          { slotId: 'passphrase', slotType: 'passphrase' as const },
          { slotId: 'recovery', slotType: 'recovery' as const },
        ],
        last_non_machine_unwrap_at: '2026-05-17T10:01:00.000Z',
      },
    }
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      issueGovernanceArchiveRecoveryCode: vi.fn().mockResolvedValue(issuance),
      cancelGovernanceArchiveOperation: vi.fn().mockResolvedValue(true),
      finalizeGovernanceMission: vi.fn().mockResolvedValue(finalizationResult),
      acknowledgeGovernanceEvidenceLoss: vi.fn(),
      unlockGovernanceMission: vi.fn(),
    }
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
    })
    const { getModel } = renderHook()

    await act(async () => {
      await expect(getModel().issueArchiveRecoveryCode('mission-finished')).resolves.toBe(issuance)
      await expect(getModel().cancelArchiveOperation(ARCHIVE_CUSTODY.operationId)).resolves.toBe(true)
      await expect(getModel().confirmFinalize(ARCHIVE_CUSTODY)).resolves.toBe(finalizationResult)
    })

    expect(governanceController.issueGovernanceArchiveRecoveryCode)
      .toHaveBeenCalledWith('mission-finished')
    expect(governanceController.cancelGovernanceArchiveOperation)
      .toHaveBeenCalledWith(ARCHIVE_CUSTODY.operationId)
    expect(governanceController.finalizeGovernanceMission)
      .toHaveBeenCalledWith('mission-finished', ARCHIVE_CUSTODY)
    expect(getModel().governanceFeedback).toContain('/archives/mission-finished.sararch')
  })

  it('binds cleanup checklist and completion to finalized mission governance', async () => {
    const cleanupState = {
      archive: { id: 'archive-1' },
      eligibility: {
        eligible: false,
        blockers: ['fresh_non_machine_unlock_required'],
        storageState: 'live',
      },
    }
    const cleanupResult = {
      missionId: 'mission-finalized',
      archiveId: 'archive-1',
      state: 'completed',
      storageState: 'archived',
      movedRows: 31,
    }
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      readGovernanceCleanupState: vi.fn().mockResolvedValue(cleanupState),
      startGovernanceCleanup: vi.fn().mockResolvedValue(cleanupResult),
    }
    useMissionStore.setState({
      governanceController: governanceController as never,
      governanceMission: createMission({
        id: 'mission-finalized',
        name: 'Cleanup Mission',
        status: 'finalized',
        storage_state: 'live',
      }),
    })
    const { getModel } = renderHook()

    act(() => getModel().setShowCleanupDialog(true))
    expect(getModel().showCleanupDialog).toBe(true)
    await act(async () => {
      await expect(getModel().loadCleanupState('mission-finalized')).resolves.toBe(cleanupState)
      await expect(getModel().startCleanup({
        missionId: 'mission-finalized',
        archiveId: 'archive-1',
        operationId: '11111111-1111-4111-8111-111111111111',
        slotType: 'passphrase',
        secret: 'Four calm words 2026!',
        confirmation: 'Cleanup Mission',
      })).resolves.toBe(cleanupResult)
    })
    expect(getModel().governanceFeedback).toMatch(/remains listed.*archive review/iu)
  })

  it('turns a known evidence-health finalization block into an audited admin flow [DON-276]', async () => {
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      finalizeGovernanceMission: vi.fn().mockRejectedValue(
        new Error(
          'Error invoking remote method: Mission archive operation failed safely '
          + '(ARCHIVE_EVIDENCE_HEALTH_BLOCKED).',
        ),
      ),
      acknowledgeGovernanceEvidenceLoss: vi.fn().mockResolvedValue({
        state: 'critical',
        reason: 'renderer_pending_evidence_lost',
        pendingCount: 0,
        corruptCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        affectedDeviceCount: 0,
        conflictDeviceIds: [],
        acknowledgedLoss: {
          adminName: 'Incident Controller',
          reason: 'Known runtime loss reviewed.',
          acknowledgedAt: '2026-08-26T17:00:00.000Z',
        },
      }),
      unlockGovernanceMission: vi.fn(),
    }
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
      governanceEvidenceHealth: {
        state: 'critical',
        reason: 'renderer_pending_evidence_lost',
        pendingCount: 0,
        corruptCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        affectedDeviceCount: 0,
        conflictDeviceIds: [],
      },
    })
    useIngestHealthStore.setState({
      evidenceHealth: {
        state: 'critical',
        reason: 'renderer_pending_evidence_lost',
        pendingCount: 0,
        corruptCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        affectedDeviceCount: 0,
        conflictDeviceIds: [],
      },
    })
    const { getModel } = renderHook()

    await act(async () => {
      await expect(getModel().confirmFinalize(ARCHIVE_CUSTODY)).rejects.toThrow(
        /ARCHIVE_EVIDENCE_HEALTH_BLOCKED/i,
      )
      await Promise.resolve()
    })

    expect(getModel().showFinalizeDialog).toBe(false)
    expect(getModel().showEvidenceLossDialog).toBe(true)
    expect(getModel().actionError).toBeNull()
    expect(getModel().selectedAdmin).toBe('Incident Controller')

    act(() => getModel().setEvidenceLossReason('Known runtime loss reviewed.'))
    await act(async () => getModel().confirmEvidenceLossAcknowledgement())

    expect(governanceController.acknowledgeGovernanceEvidenceLoss).toHaveBeenCalledWith({
      mission_id: 'mission-finished',
      admin_name: 'Incident Controller',
      reason: 'Known runtime loss reviewed.',
    })
    expect(getModel().showEvidenceLossDialog).toBe(false)
    expect(getModel().governanceFeedback).toMatch(/complete remains unavailable/i)
  })

  it('keeps archive guidance safe after closing the dialog [DON-446]', async () => {
    const governanceController = createEvidenceLossGovernanceController()
    governanceController.finalizeGovernanceMission.mockRejectedValue(
      new Error('untrusted detail (ARCHIVE_REPLAY_CLOCK_CONFLICT).'),
    )
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
    })
    const { getModel } = renderHook()
    await act(async () => {
      await expect(getModel().confirmFinalize(ARCHIVE_CUSTODY)).rejects.toThrow(/untrusted detail/)
    })
    expect(getModel().actionError).toMatch(/computer clock/iu)
    expect(getModel().actionError).not.toContain('untrusted detail')
  })

  it('does not offer evidence-loss acknowledgement for other degraded evidence', async () => {
    const governanceController = {
      refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
      finalizeGovernanceMission: vi.fn().mockRejectedValue(
        new Error('Degraded evidence health blocks finalization.'),
      ),
      acknowledgeGovernanceEvidenceLoss: vi.fn(),
      unlockGovernanceMission: vi.fn(),
    }
    useMissionStore.setState({
      governanceController,
      governanceMission: createMission({ id: 'mission-finished', status: 'finished' }),
      governanceEvidenceHealth: {
        state: 'critical',
        reason: 'outbox_corrupt_record',
        pendingCount: 0,
        corruptCount: 1,
        conflictCount: 0,
        rejectedCount: 0,
        affectedDeviceCount: 0,
        conflictDeviceIds: [],
      },
    })
    useIngestHealthStore.setState({
      evidenceHealth: {
        state: 'critical',
        reason: 'outbox_corrupt_record',
        pendingCount: 0,
        corruptCount: 1,
        conflictCount: 0,
        rejectedCount: 0,
        affectedDeviceCount: 0,
        conflictDeviceIds: [],
      },
    })
    const { getModel } = renderHook()

    await act(async () => {
      await expect(getModel().confirmFinalize(ARCHIVE_CUSTODY)).rejects.toThrow(
        /degraded evidence health blocks finalization/i,
      )
    })

    expect(getModel().showEvidenceLossDialog).toBe(false)
    expect(getModel().actionError).toMatch(/degraded evidence health blocks finalization/i)
  })


  describe('Finish refused while earlier tracks are still being fetched [DON-376]', () => {
    const PLAIN_TWO =
      "Can't finish yet. SAR Tracker is still fetching earlier tracks for 2 people. Check the internet connection, then press Try again."

    function setUpRefusedFinish() {
      const finishMission = vi.fn().mockRejectedValue(new Error(HISTORY_REFUSAL))
      const refreshMission = vi.fn().mockResolvedValue(undefined)
      useMissionStore.setState({ phase: 'active', currentMission: createMission({ status: 'active' }), controller: createController({ finishMission }) })
      useParticipantStore.setState({
        activeMissionId: 'mission-1',
        boundariesLoaded: true,
        error: null,
        historyExclusions: { missionId: 'mission-1', devices: [] },
        controller: { refreshMission } as never,
        backfillCheckpoints: [
          historyCheckpoint('1', '2026-05-17T08:00:00.000Z'),
          historyCheckpoint('1', '2026-05-17T08:30:00.000Z'),
          historyCheckpoint('2', '2026-05-17T08:00:00.000Z'),
        ],
      })
      return { finishMission, refreshMission }
    }

    it('says in plain words how many people are still loading and offers Try again', async () => {
      const { refreshMission } = setUpRefusedFinish()
      const { getModel } = renderHook()

      await act(async () => getModel().confirmFinish())

      expect(getModel().actionError).toBe(PLAIN_TWO)
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
      expect(useMissionStore.getState().phase).toBe('active')
      // Counting never reloads the participant scope live evidence depends on.
      expect(refreshMission).not.toHaveBeenCalled()
    })

    it('keeps the count current as earlier tracks finish loading', async () => {
      setUpRefusedFinish()
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      act(() => useParticipantStore.setState({
        backfillCheckpoints: [
          { ...historyCheckpoint('1', '2026-05-17T08:00:00.000Z'), completed: 1 },
          { ...historyCheckpoint('1', '2026-05-17T08:30:00.000Z'), completed: 1 },
          historyCheckpoint('2', '2026-05-17T08:00:00.000Z'),
        ],
      }))
      expect(getModel().actionError).toContain('for 1 person.')

      act(() => useParticipantStore.setState({
        backfillCheckpoints: [{ ...historyCheckpoint('2', '2026-05-17T08:00:00.000Z'), completed: 1 }],
      }))
      // The published list may predate a newer checkpoint, so it never claims "loaded".
      expect(getModel().actionError).toBe('Earlier tracks may have finished loading. Press Confirm Finish again; if it is still refused, press Try again.')
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('Try again asks tracking to fetch the history now, keeps the live count and Try again, and never finishes', async () => {
      const { finishMission } = setUpRefusedFinish()
      const retryParticipantHistory = vi.fn().mockResolvedValue({ kind: 'started', unfetchableDeviceCount: 0 })
      const reloadSettings = vi.fn()
      mocks.getAppRuntimeController.mockReturnValue({ retryParticipantHistory, reloadSettings })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(retryParticipantHistory).toHaveBeenCalledOnce()
      expect(reloadSettings).not.toHaveBeenCalled()
      expect(finishMission).toHaveBeenCalledTimes(1)
      expect(getModel().actionError).toBe(PLAIN_TWO)
      expect(getModel().historyRetry).toEqual({
        busy: false,
        note: 'Fetching earlier tracks again. Press Confirm Finish once they have loaded.',
      })

      // Once the list shows nothing left, the fetching note goes; Try again stays.
      act(() => useParticipantStore.setState({
        backfillCheckpoints: [
          { ...historyCheckpoint('1', '2026-05-17T08:00:00.000Z'), completed: 1 },
          { ...historyCheckpoint('2', '2026-05-17T08:00:00.000Z'), completed: 1 },
        ],
      }))
      expect(getModel().actionError).toBe('Earlier tracks may have finished loading. Press Confirm Finish again; if it is still refused, press Try again.')
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('names devices whose earlier tracks cannot be fetched when Try again starts', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({
        retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'started', unfetchableDeviceCount: 1 }),
      })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().historyRetry?.note).toBe(
        'Fetching earlier tracks again. Press Confirm Finish once they have loaded. Earlier tracks for 1 device cannot be fetched; see the PARTICIPANT HISTORY UNAVAILABLE warning.',
      )
    })

    it('says the tracks have finished loading when tracking finds nothing left to fetch', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({ retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'complete' }) })
      act(() => useParticipantStore.setState({ boundariesLoaded: false, error: 'Participant refresh failed.', backfillCheckpoints: [] }))
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toBe('Earlier tracks have finished loading; the app has not yet confirmed that the tracking server had positions for everyone. Press Confirm Finish again.')
      expect(getModel().historyRetry).toBeNull()
    })

    it('says positions were left out, not that the tracks have loaded, when they were [audit S1]', async () => {
      setUpRefusedFinish()
      useParticipantStore.setState({ historyExclusions: { missionId: 'mission-1', devices: [{
        traccar_device_id: '1', device_name: null, rejected_count: 3, has_period_without_usable_fix: 0,
        window_from: '2026-05-17T08:00:00.000Z', window_to: '2026-05-17T09:00:00.000Z',
      }] }, backfillCheckpoints: [
        { ...historyCheckpoint('1', '2026-05-17T08:00:00.000Z'), completed: 1 },
        { ...historyCheckpoint('2', '2026-05-17T08:00:00.000Z'), completed: 1, server_had_none: 'all' as const },
      ] })
      mocks.getAppRuntimeController.mockReturnValue({ retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'complete' }) })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toBe('Earlier tracks have finished loading, but some positions were left out '
        + '(see the Tracking panel); the tracking server had none for 1 person. Press Confirm Finish again.')
      expect(getModel().historyRetry).toBeNull()
    })

    it('says the server had none, not that the tracks have loaded, when nothing came back [DON-472]', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({ retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'complete' }) })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())
      act(() => useParticipantStore.setState({
        backfillCheckpoints: [{ ...historyCheckpoint('1', '2026-05-17T08:00:00.000Z'), completed: 1, server_had_none: 'all' as const }],
      }))
      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toBe(
        'Earlier tracks have finished loading; the tracking server had none for 1 person. Press Confirm Finish again.')
    })

    it('never reads a failed participant refresh as history that has loaded', async () => {
      setUpRefusedFinish()
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      // A failed refresh empties the checkpoint list for the same mission.
      act(() => useParticipantStore.setState({ error: 'Participant refresh failed.', backfillCheckpoints: [] }))
      expect(getModel().actionError).toBe(
        "Can't finish yet. SAR Tracker is still fetching earlier tracks for some people. Check the internet connection, then press Try again.",
      )
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })

      // An empty list without an error is not proof either.
      act(() => useParticipantStore.setState({ error: null, backfillCheckpoints: [] }))
      expect(getModel().actionError).toContain('for some people.')
      expect(getModel().historyRetry).not.toBeNull()
    })

    it('keeps the refusal on screen and gives the reason when Try again cannot start', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({
        retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'unavailable', reason: 'Tracking is not connected. Check the tracking server in Settings.' }),
      })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toBe(
        `${PLAIN_TWO} Try again did not work: Tracking is not connected. Check the tracking server in Settings.`,
      )
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('gives the reason when Try again itself fails', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({
        retryParticipantHistory: vi.fn().mockRejectedValue(new Error('IPC closed')),
      })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toBe(`${PLAIN_TWO} Try again did not work: IPC closed`)
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('says Try again is unavailable when the app runtime is not running', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue(null)
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      await act(async () => getModel().retryHistoryFetch())

      expect(getModel().actionError).toContain('Try again did not work: Tracking is not running. Restart SAR Tracker.')
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('ignores a second Confirm Finish while the first is still checking, so the real refusal shows', async () => {
      let rejectFirst: (error: Error) => void = () => undefined
      const finishMission = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
        .mockRejectedValue(new Error('Mission finish is already checking participant membership changes.'))
      setUpRefusedFinish()
      useMissionStore.setState({ controller: createController({ finishMission }) })
      const { getModel } = renderHook()

      let first: Promise<void> = Promise.resolve()
      act(() => { first = getModel().confirmFinish() })
      expect(getModel().finishBusy).toBe(true)
      await act(async () => getModel().confirmFinish())
      expect(finishMission).toHaveBeenCalledTimes(1)

      await act(async () => {
        rejectFirst(new Error(HISTORY_REFUSAL))
        await first
      })
      expect(getModel().finishBusy).toBe(false)
      expect(getModel().actionError).toBe(PLAIN_TWO)
      expect(getModel().historyRetry).toEqual({ busy: false, note: null })
    })

    it('a Finish pressed during Try again owns the message, and nothing outlives its mission', async () => {
      const { finishMission } = setUpRefusedFinish()
      let resolveRetry: (outcome: unknown) => void = () => undefined
      mocks.getAppRuntimeController.mockReturnValue({
        retryParticipantHistory: vi.fn().mockImplementation(() => new Promise((resolve) => { resolveRetry = resolve })),
      })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      let retry: Promise<void> = Promise.resolve()
      act(() => { retry = getModel().retryHistoryFetch() })
      finishMission.mockRejectedValueOnce(new Error('Mission cannot be finished while a GPX import is unsettled.'))
      await act(async () => getModel().confirmFinish())
      await act(async () => {
        resolveRetry({ kind: 'started', unfetchableDeviceCount: 0 })
        await retry
      })
      expect(getModel().actionError).toBe('Mission cannot be finished while a GPX import is unsettled.')
      expect(getModel().historyRetry).toBeNull()

      await act(async () => getModel().confirmFinish())
      act(() => useMissionStore.setState({ currentMission: createMission({ id: 'mission-2' }) }))
      expect(getModel().actionError).toBeNull()
      expect(getModel().historyRetry).toBeNull()
    })

    it('a Pause failure after Try again was pressed is never replaced by the older retry result', async () => {
      setUpRefusedFinish()
      let resolveRetry: (outcome: unknown) => void = () => undefined
      mocks.getAppRuntimeController.mockReturnValue({
        retryParticipantHistory: vi.fn().mockImplementation(() => new Promise((resolve) => { resolveRetry = resolve })),
      })
      useMissionStore.setState({
        controller: createController({
          finishMission: vi.fn().mockRejectedValue(new Error(HISTORY_REFUSAL)),
          pauseMission: vi.fn().mockRejectedValue(new Error('Pause failed')),
        }),
      })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())

      let retry: Promise<void> = Promise.resolve()
      act(() => { retry = getModel().retryHistoryFetch() })
      act(() => getModel().setShowFinishDialog(false))
      await act(async () => getModel().pauseOrResume())
      expect(getModel().actionError).toBe('Pause failed')

      await act(async () => {
        resolveRetry({ kind: 'unavailable', reason: 'Tracking is not connected.' })
        await retry
      })
      expect(getModel().actionError).toBe('Pause failed')
      expect(getModel().historyRetry).toBeNull()
    })

    it('does not trust an older published list that shows everything loaded when SQLite refused', async () => {
      setUpRefusedFinish()
      const allLoaded = [{ ...historyCheckpoint('1', '2026-05-17T08:00:00.000Z'), completed: 1 }]
      act(() => useParticipantStore.setState({ backfillCheckpoints: allLoaded }))
      const { getModel } = renderHook()

      await act(async () => getModel().confirmFinish())
      expect(getModel().actionError).toContain('for some people.')
      expect(getModel().historyRetry).not.toBeNull()

      // A newer list is trusted again.
      act(() => useParticipantStore.setState({ backfillCheckpoints: [historyCheckpoint('2', '2026-05-17T08:00:00.000Z')] }))
      expect(getModel().actionError).toContain('for 1 person.')
    })

    it('trusts tracking when it finds everything loaded, until a newer list is published', async () => {
      setUpRefusedFinish()
      mocks.getAppRuntimeController.mockReturnValue({ retryParticipantHistory: vi.fn().mockResolvedValue({ kind: 'complete' }) })
      const { getModel } = renderHook()
      await act(async () => getModel().confirmFinish())
      expect(getModel().actionError).toBe(PLAIN_TWO)

      await act(async () => getModel().retryHistoryFetch())
      expect(getModel().actionError).toBe('Earlier tracks have finished loading; the app has not yet confirmed that the tracking server had positions for everyone. Press Confirm Finish again.')
      expect(getModel().historyRetry).toBeNull()

      act(() => useParticipantStore.setState({ backfillCheckpoints: [historyCheckpoint('2', '2026-05-17T08:00:00.000Z')] }))
      expect(getModel().actionError).toContain('for 1 person.')
    })

    it('leaves other Finish failures as they were, without Try again', async () => {
      useMissionStore.setState({ phase: 'active', currentMission: createMission({ status: 'active' }), controller: createController({ finishMission: vi.fn().mockRejectedValue(new Error('Mission is already finished.')) }) })
      const { getModel } = renderHook()

      await act(async () => getModel().confirmFinish())

      expect(getModel().actionError).toBe('Mission is already finished.')
      expect(getModel().historyRetry).toBeNull()
    })

    it('explains a refused Start Fresh in plain words: resume the mission so its tracks can load', async () => {
      useMissionStore.setState({ phase: 'recovery', recoverableMission: createMission(), controller: createController({ startFresh: vi.fn().mockRejectedValue(new Error(HISTORY_REFUSAL)) }) })
      const { getModel } = renderHook()

      await act(async () => getModel().startFresh())

      expect(getModel().actionError).toBe(
        "Can't start a new mission yet. SAR Tracker still has earlier tracks to fetch for the unfinished mission. Press Resume, check the internet connection, and finish it once they have loaded.",
      )
    })
  })

  function renderHook(): { readonly getModel: () => MissionControlViewModel } {
    let currentModel: MissionControlViewModel | null = null

    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => {
      root?.render(
        React.createElement(ModelProbe, {
          onModel: (model) => {
            currentModel = model
          },
        }),
      )
    })

    return {
      getModel: () => {
        if (currentModel === null) {
          throw new Error('Mission control model was not rendered.')
        }
        return currentModel
      },
    }
  }
})

function ModelProbe(props: { readonly onModel: (model: MissionControlViewModel) => void }) {
  const model = useMissionControlViewModel()

  useEffect(() => {
    props.onModel(model)
  }, [model, props])

  return null
}

function resetStores(): void {
  useTrackingStore.setState(useTrackingStore.getInitialState(), true)
  useMissionStore.setState({
    phase: 'idle',
    currentMission: null,
    recoverableMission: null,
    governanceMission: null,
    governanceEvidenceHealth: null,
    controller: null,
    governanceController: null,
  })
  useMissionReviewWorkspaceStore.setState({ open: false })
  useFocusModeStore.setState({ active: false })
  useSettingsWorkspaceStore.setState({ open: false, focusTarget: null })
  useParticipantStore.setState(useParticipantStore.getInitialState())
  useIngestHealthStore.setState(useIngestHealthStore.getInitialState())
}

function settingsWithAdminRoster(adminRoster: readonly string[]) {
  return {
    ...DEFAULT_APP_SETTINGS,
    missionDefaults: { ...DEFAULT_APP_SETTINGS.missionDefaults, adminRoster },
  }
}

function createEvidenceLossGovernanceController() {
  return {
    refreshGovernanceMission: vi.fn().mockResolvedValue(undefined),
    finalizeGovernanceMission: vi.fn(),
    acknowledgeGovernanceEvidenceLoss: vi.fn().mockResolvedValue({
      state: 'critical',
      reason: 'renderer_pending_evidence_lost',
      pendingCount: 0,
      corruptCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      affectedDeviceCount: 0,
      conflictDeviceIds: [],
    }),
    unlockGovernanceMission: vi.fn(),
  }
}

function historyCheckpoint(deviceId: string, windowFrom: string) {
  return {
    mission_id: 'mission-1',
    traccar_device_id: deviceId,
    window_from: windowFrom,
    window_to: '2026-05-17T10:00:00.000Z',
    reconciled_until: windowFrom,
    completed: 0,
    updated_at: '2026-05-17T10:00:00.000Z',
  }
}

function createController(overrides: Partial<ReturnType<typeof createController>> = {}) {
  return {
    startMission: vi.fn().mockResolvedValue(createMission()),
    hasMissionNameConflict: vi.fn().mockResolvedValue(false),
    pauseMission: vi.fn().mockResolvedValue(createMission({ status: 'paused' })),
    resumeMission: vi.fn().mockResolvedValue(createMission({ status: 'active' })),
    finishMission: vi.fn().mockResolvedValue(createMission({ status: 'finished' })),
    resumeRecoverableMission: vi.fn().mockResolvedValue(createMission({ status: 'active' })),
    startFresh: vi.fn().mockResolvedValue(createMission({ status: 'finished' })),
    ...overrides,
  }
}

function createMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: 'mission-1',
    name: 'Mission Control Test',
    status: 'active',
    start_time: '2026-05-17T09:00:00.000Z',
    pause_time: null,
    finish_time: null,
    paused_seconds: 0,
    notes: null,
    schema_version: 1,
    ...overrides,
  }
}
