import { useCallback, useRef, useState } from 'react'

import type {
  FinalizeMissionResult,
  Mission,
  MissionArchiveInfo,
  MissionArchiveCustodyInput,
  MissionArchiveProgress,
  MissionArchiveRecoveryIssuance,
  MissionCleanupEligibility,
  MissionCleanupResult,
  ResumeMissionCleanupInput,
  StartMissionCleanupInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { creationGuidance, finalizationStage, firstFailureNote, verificationGuidance, verificationReason } from './archive-failure-guidance'
import { archiveRecoveryGuidance, isCorrectionRecoveryBlocked, readFirstArchiveFailureCode, readMissionArchiveErrorCode } from './mission-archive-error'
import { useFocusModeStore } from '../focus-mode/focus-mode-store'
import { useMissionReviewWorkspaceStore } from '../mission-review/mission-review-workspace-store'
import { useMissionStore, type MissionRuntimePhase } from './mission-store'
import type { MissionTimerState } from './mission-timers'
import { useMissionTimer } from './use-mission-timer'
import type { LostHistorySignOff } from '../admin-sign-off/admin-access-types'
import { abandonAdminApproval } from '../admin-sign-off/admin-approval'
import { useAdminReadiness, type AdminReadiness } from '../admin-sign-off/use-admin-readiness'
import { checkHistoryLeftOut, describeHistoryLeftOut } from '../participants/participant-history-exclusions'
import { describeMissionHadNone } from '../participants/participant-history-none'
import { useParticipantStore } from '../participants/participant-store'
import { StartSelectionRefused } from '../participants/start-participant-runtime'
import { isMissionModelEnabled } from '../runtime/mission-model-flag'
import { getAppRuntimeController } from '../runtime/app-runtime-controller'
import { TRACKING_STOPPED_MISSION_MESSAGE } from '../tracking/stopped-tracking'
import { useTrackingStore } from '../tracking/tracking-store'
import type { ParticipantHistoryRetryOutcome } from '../tracking/participant-history-retry'
import type { ParticipantBackfillCheckpoint } from '../../infrastructure/mission-store/tauri-mission-store'
import {
  HISTORY_MAY_HAVE_LOADED_NOTE,
  HISTORY_START_FRESH_REFUSAL,
  countPeopleStillFetchingHistoryIfKnown,
  describeHistoryIncompleteFinishRefusal,
  describeHistoryNowLoaded,
  describeHistoryRetryStarted,
  isHistoryIncompleteFinishRefusal,
} from './finish-refusal'

const MAX_START_OFFSET_HOURS = 48

/** Try again beside a Finish refused for incomplete history (DON-376). */
export type HistoryRetryState = {
  readonly busy: boolean
  /** Says a fetch really started; null until one has. */
  readonly note: string | null
}

export type MissionControlViewModel = {
  readonly phase: MissionRuntimePhase
  readonly currentMission: Mission | null
  readonly recoverableMission: Mission | null
  readonly governanceMission: Mission | null
  /** Finished and archived missions the governance card can act on, most recent first. */
  readonly governanceCandidates: readonly Mission[]
  /** Points Archive & Lock and unlock at the chosen mission (DON-294). */
  readonly selectGovernanceMission: (missionId: string) => Promise<void>
  readonly focusModeActive: boolean
  readonly timerState: MissionTimerState | null
  readonly missionName: string
  readonly setMissionName: (name: string) => void
  readonly startOffsetHours: string
  readonly firstDay: string
  readonly setFirstDay: (name: string) => void
  readonly setStartOffsetHours: (hours: string) => void
  readonly startError: string | null
  readonly acknowledgeStartWarning: () => void
  readonly actionError: string | null
  /** Whether an admin can sign the open evidence-loss question. */
  readonly adminReadiness: AdminReadiness
  readonly recheckAdmins: () => void
  /** Leaves the open question for Settings → Admin sign-off, returning on close. */
  readonly openAdminSettings: () => void
  readonly duplicateWarning: string | null
  readonly showFinishDialog: boolean
  readonly setShowFinishDialog: (show: boolean) => void
  readonly showFinalizeDialog: boolean
  readonly setShowFinalizeDialog: (show: boolean) => void
  readonly showUnlockDialog: boolean
  readonly setShowUnlockDialog: (show: boolean) => void
  readonly showCleanupDialog: boolean
  readonly setShowCleanupDialog: (show: boolean) => void
  readonly showEvidenceLossDialog: boolean
  readonly setShowEvidenceLossDialog: (show: boolean) => void
  readonly governanceBusy: boolean
  readonly governanceFeedback: string | null
  readonly unlockReason: string
  readonly setUnlockReason: (reason: string) => void
  readonly evidenceLossReason: string
  readonly setEvidenceLossReason: (reason: string) => void
  readonly canOpenReview: boolean
  readonly openReviewWorkspace: () => void
  readonly canStart: boolean
  readonly canPauseOrResume: boolean
  readonly pauseResumeLabel: 'Pause' | 'Resume'
  /** Why Start and Resume are off, when this window's tracking has stopped for good. */
  readonly trackingStoppedNote: string | null
  readonly canFinish: boolean
  readonly startMission: () => Promise<void>
  readonly pauseOrResume: () => Promise<void>
  readonly confirmFinish: (signOff?: LostHistorySignOff, approvalId?: string) => Promise<void>
  /** The running search whose lost history is being signed off, while that question is open. */
  readonly lostHistoryMissionId: string | null
  readonly setLostHistoryOpen: (open: boolean) => void
  /**
   * Present while Finish is refused because earlier tracks are still being
   * fetched; the panel then offers Try again (DON-376).
   */
  readonly historyRetry: HistoryRetryState | null
  /** Asks tracking to fetch the missing earlier tracks now. Never finishes. */
  readonly retryHistoryFetch: () => Promise<void>
  /** True while Finish is running; it cannot be stopped, so its question stays open. */
  readonly finishBusy: boolean
  readonly resumeRecoverable: () => Promise<void>
  readonly startFresh: () => Promise<void>
  readonly issueArchiveRecoveryCode: (
    missionId: string,
  ) => Promise<MissionArchiveRecoveryIssuance>
  readonly cancelArchiveOperation: (operationId: string) => Promise<boolean>
  readonly subscribeArchiveProgress: (
    listener: (progress: MissionArchiveProgress) => void,
  ) => () => void
  readonly confirmFinalize: (
    custody: MissionArchiveCustodyInput,
  ) => Promise<FinalizeMissionResult>
  readonly loadCleanupState: (missionId: string) => Promise<{
    readonly archive: MissionArchiveInfo
    readonly eligibility: MissionCleanupEligibility
  }>
  readonly startCleanup: (input: StartMissionCleanupInput) => Promise<MissionCleanupResult>
  readonly resumeCleanup: (input: ResumeMissionCleanupInput) => Promise<MissionCleanupResult>
  readonly confirmEvidenceLossAcknowledgement: () => Promise<void>
  readonly confirmUnlock: () => Promise<void>
}

/**
 * Owns Mission Control state and lifecycle actions so the component can stay
 * focused on rendering the operator surface.
 */
export function useMissionControlViewModel(): MissionControlViewModel {
  const phase = useMissionStore((state) => state.phase)
  const currentMission = useMissionStore((state) => state.currentMission)
  const recoverableMission = useMissionStore((state) => state.recoverableMission)
  const controller = useMissionStore((state) => state.controller)
  const governanceMission = useMissionStore((state) => state.governanceMission)
  const governanceCandidates = useMissionStore((state) => state.governanceCandidates)
  const governanceEvidenceHealth = useMissionStore((state) => state.governanceEvidenceHealth)
  const governanceController = useMissionStore((state) => state.governanceController)
  const trackingStopped = useTrackingStore((state) => state.stoppedReport !== null)
  const participantController = useParticipantStore((state) => state.controller)
  const startWarning = useParticipantStore((state) => state.startWarning)
  const openReviewWorkspace = useMissionReviewWorkspaceStore((state) => state.openWorkspace)
  const focusModeActive = useFocusModeStore((state) => state.active)
  const timerState = useMissionTimer(currentMission)
  const [missionName, setMissionNameState] = useState('')
  const [startOffsetHours, setStartOffsetHours] = useState('0')
  const [firstDay, setFirstDay] = useState('')
  const [startError, setStartError] = useState<string | null>(null)
  const [actionErrorState, setActionErrorState] = useState<string | null>(null)
  // Finish refused while earlier tracks load (DON-376). Its words are derived
  // live from the participant checkpoints, so the count never goes stale.
  const [finishBlock, setFinishBlock] = useState<FinishHistoryBlock | null>(null)
  const [historyRetryBusy, setHistoryRetryBusy] = useState(false)
  const [finishBusy, setFinishBusy] = useState(false)
  // Only one Finish check runs at a time, so a second press cannot replace
  // the real refusal with a transient guard message.
  const finishInFlight = useRef(false)
  const startInFlight = useRef(false)
  // Any newer mission message (a Finish attempt, a Pause or Resume failure)
  // supersedes a Try again result still on its way.
  const messageGeneration = useRef(0)
  const participantMissionId = useParticipantStore((state) => state.activeMissionId)
  const historyExclusions = useParticipantStore((state) => state.historyExclusions)
  const participantError = useParticipantStore((state) => state.error)
  const backfillCheckpoints = useParticipantStore((state) => state.backfillCheckpoints)
  const noneNote = useParticipantStore((state) => describeMissionHadNone(
    state, currentMission?.id ?? null, (count) => `${count} ${count === 1 ? 'person' : 'people'}`))
  /** Shows a mission action failure; any history refusal it replaces goes. */
  const setActionError = useCallback((message: string | null) => {
    messageGeneration.current += 1
    setFinishBlock(null)
    setActionErrorState(message)
  }, [])
  const finishBlockActive = finishBlock !== null && currentMission?.id === finishBlock.missionId
  const peopleStillLoading = !finishBlockActive
    ? null
    : finishBlock.heldSnapshot !== null && backfillCheckpoints === finishBlock.heldSnapshot.checkpoints
      // SQLite or tracking said otherwise after this list was published; wait for a newer one.
      ? finishBlock.heldSnapshot.people
      : countPeopleStillFetchingHistoryIfKnown(
        { activeMissionId: participantMissionId, error: participantError, checkpoints: backfillCheckpoints },
        finishBlock.missionId,
      )
  // Only tracking's own read of the durable checkpoints may say "loaded"; a
  // published list showing none left may predate a newer checkpoint.
  const historyNowLoaded = finishBlockActive && finishBlock.trackingSaysComplete &&
    backfillCheckpoints === finishBlock.heldSnapshot?.checkpoints
  const historyMayHaveLoaded = finishBlockActive && !historyNowLoaded && peopleStillLoading === 0
  const actionError = !finishBlockActive
    ? actionErrorState
    : historyNowLoaded
      ? describeHistoryNowLoaded(describeHistoryLeftOut(
        checkHistoryLeftOut(historyExclusions, finishBlock.missionId)), noneNote)
      : historyMayHaveLoaded
        ? `${HISTORY_MAY_HAVE_LOADED_NOTE}${
          finishBlock.retryError === null ? '' : ` Try again did not work: ${finishBlock.retryError}`}`
        : `${describeHistoryIncompleteFinishRefusal(peopleStillLoading)}${
        finishBlock.retryError === null ? '' : ` Try again did not work: ${finishBlock.retryError}`}`
  const historyRetry = finishBlockActive && !historyNowLoaded
    ? {
      busy: historyRetryBusy,
      note: finishBlock.retryStarted === null || historyMayHaveLoaded
        ? null
        : describeHistoryRetryStarted(finishBlock.retryStarted.unfetchableDeviceCount),
    }
    : null
  const [duplicateWarning, setDuplicateWarning] = useState<string | null>(null)
  const [duplicateAcknowledged, setDuplicateAcknowledged] = useState(false)
  const [showFinishDialog, setShowFinishDialog] = useState(false)
  const [showFinalizeDialog, setShowFinalizeDialog] = useState(false)
  const [showUnlockDialog, setShowUnlockDialog] = useState(false)
  const [showCleanupDialog, setShowCleanupDialog] = useState(false)
  const [showEvidenceLossDialog, setShowEvidenceLossDialog] = useState(false)
  const [governanceBusy, setGovernanceBusy] = useState(false)
  const [governanceFeedback, setGovernanceFeedback] = useState<string | null>(null)
  const [unlockReason, setUnlockReason] = useState('')
  const [evidenceLossReason, setEvidenceLossReason] = useState('')
  const subscribeArchiveProgress = useCallback((
    listener: (progress: MissionArchiveProgress) => void,
  ): (() => void) => window.sartrackerElectron?.onMissionArchiveProgress?.(listener)
    ?? (() => undefined), [])

  const { adminReadiness, recheckAdmins, openAdminSettings } = useAdminReadiness({
    open: showEvidenceLossDialog,
    busy: governanceBusy,
    setOpen: setShowEvidenceLossDialog,
  })
  const [lostHistoryOpenFor, setLostHistoryOpenFor] = useState<string | null>(null)
  // Only while Finish is refused for missing history, and only for this search.
  const lostHistoryMissionId = finishBlockActive && lostHistoryOpenFor === currentMission?.id ? lostHistoryOpenFor : null

  function setMissionName(name: string): void {
    setMissionNameState(name)
    setDuplicateWarning(null)
    setDuplicateAcknowledged(false)
  }

  async function startMission(): Promise<void> {
    if (controller === null || startInFlight.current || phase !== 'idle') {
      return
    }

    setStartError(null)
    setActionError(null)

    const normalizedName = missionName.trim()
    if (normalizedName === '') {
      setStartError('Mission name is required.')
      return
    }

    const parsedOffset = Number(startOffsetHours)
    if (!Number.isFinite(parsedOffset) || parsedOffset < 0 || parsedOffset > MAX_START_OFFSET_HOURS) {
      setStartError(`Start offset must be between 0 and ${MAX_START_OFFSET_HOURS} hours.`)
      return
    }

    startInFlight.current = true
    let release: (() => void) | undefined
    try {
      // Capture before the first await: even the name lookup can span a poll.
      const participantDraft = isMissionModelEnabled()
        ? participantController?.takeDraftSnapshot()
        : undefined
      const hasConflict = await controller.hasMissionNameConflict(normalizedName)
      if (hasConflict && !duplicateAcknowledged) {
        setDuplicateWarning(
          'Mission name already exists. Starting anyway will create a separate mission record.',
        )
        setDuplicateAcknowledged(true)
        return
      }
      if (participantDraft !== undefined) {
        if (useParticipantStore.getState().controller !== participantController) {
          throw new Error('Tracking changed. Check who is taking part and try again.')
        }
        release = participantController?.beginStart(participantDraft)
      }
      const mission = await controller.startMission({
        name: normalizedName,
        ...(firstDay.trim() ? { firstDay: firstDay.trim() } : {}),
        ...(parsedOffset === 0
          ? {}
          : { startTime: new Date(Date.now() - parsedOffset * 60 * 60 * 1000).toISOString() }),
      })
      // The mission exists now, so this form belongs to the next one: a failure
      // to add people must not carry its roll back time over [DON-496].
      setMissionNameState('')
      setFirstDay('')
      setStartOffsetHours('0')
      setDuplicateWarning(null)
      setDuplicateAcknowledged(false)
      if (participantDraft !== undefined) {
        try {
          await participantController?.selectInitialParticipants(mission.id, 'Mission coordinator', participantDraft)
        } catch (error) {
          const names = participantDraft.names
          useParticipantStore.setState({
            startWarning: {
              missionId: mission.id,
              message: error instanceof StartSelectionRefused
                ? error.message
                : `Mission started. Could not confirm enrolment${names ? ` for ${names}` : ''}. Check People and add anyone missing with history from Mission start. ${toErrorMessage(error)}`,
            },
          })
        }
      }
    } catch (error) {
      setStartError(toErrorMessage(error))
    } finally {
      release?.()
      startInFlight.current = false
    }
  }

  async function pauseOrResume(): Promise<void> {
    if (controller === null) {
      return
    }

    setActionError(null)

    try {
      if (phase === 'paused') {
        await controller.resumeMission()
        return
      }

      await controller.pauseMission()
    } catch (error) {
      setActionError(toErrorMessage(error))
    }
  }

  async function confirmEvidenceLossAcknowledgement(): Promise<void> {
    if (governanceController === null || governanceMission === null) {
      return
    }

    setGovernanceBusy(true)
    setActionError(null)
    setGovernanceFeedback(null)

    try {
      const health = await governanceController.acknowledgeGovernanceEvidenceLoss({
        mission_id: governanceMission.id,
        reason: evidenceLossReason,
      })
      setGovernanceFeedback(
        `Evidence loss acknowledged by ${health.acknowledgedLoss?.adminName ?? 'one admin'}. Complete remains unavailable; Archive & Lock can now retain the mission with this permanent warning.`,
      )
      setShowEvidenceLossDialog(false)
      setEvidenceLossReason('')
    } catch (error) {
      setActionError(toErrorMessage(error))
    } finally {
      setGovernanceBusy(false)
    }
  }

  async function confirmFinish(signOff?: LostHistorySignOff, approvalId?: string): Promise<void> {
    if (controller === null || finishInFlight.current) {
      if (approvalId !== undefined) abandonAdminApproval(approvalId)
      return
    }

    finishInFlight.current = true
    setFinishBusy(true)
    messageGeneration.current += 1
    const missionId = currentMission?.id ?? null
    setActionError(null)
    setLostHistoryOpenFor(null)

    try {
      const finished = await (signOff === undefined ? controller.finishMission() : controller.finishMission(signOff))
      await targetGovernanceAt(finished)
      setShowFinishDialog(false)
    } catch (error) {
      const message = toErrorMessage(error)
      if (missionId === null || !isHistoryIncompleteFinishRefusal(message)) {
        setActionError(message)
        return
      }
      // The store's precise refusal is already in the main-process log; the
      // operator gets plain words and Try again.
      setActionErrorState(null)
      // A published list that already shows everything loaded is older than
      // this refusal: say "some people" until a newer list arrives.
      const scope = useParticipantStore.getState()
      const published = countPeopleStillFetchingHistoryIfKnown(
        { activeMissionId: scope.activeMissionId, error: scope.error, checkpoints: scope.backfillCheckpoints },
        missionId,
      )
      setFinishBlock({
        missionId,
        retryError: null,
        retryStarted: null,
        heldSnapshot: published === 0 ? { checkpoints: scope.backfillCheckpoints, people: null } : null,
        trackingSaysComplete: false,
      })
    } finally {
      // Finish may have stopped before the desktop app used the signature.
      if (approvalId !== undefined) abandonAdminApproval(approvalId)
      finishInFlight.current = false
      setFinishBusy(false)
    }
  }

  /**
   * Try again: asks tracking to fetch the incomplete participant history now,
   * skipping its backoff. It never finishes the mission; Finish stays refused
   * until the history is complete (DON-376). The refusal, its live count and
   * Try again stay on screen; a retry that cannot start shows the reason.
   */
  async function retryHistoryFetch(): Promise<void> {
    if (!finishBlockActive || historyRetryBusy) return
    const block = finishBlock
    const generation = messageGeneration.current
    setHistoryRetryBusy(true)
    let outcome: ParticipantHistoryRetryOutcome
    try {
      const runtime = getAppRuntimeController()
      outcome = runtime === null
        ? { kind: 'unavailable', reason: 'Tracking is not running. Restart SAR Tracker.' }
        : await runtime.retryParticipantHistory()
    } catch (error) {
      outcome = { kind: 'unavailable', reason: toErrorMessage(error) }
    } finally {
      setHistoryRetryBusy(false)
    }
    // A Finish pressed meanwhile owns the message now.
    if (generation !== messageGeneration.current) return
    if (outcome.kind === 'started') {
      setFinishBlock({
        ...block,
        retryError: null,
        retryStarted: { unfetchableDeviceCount: outcome.unfetchableDeviceCount },
        trackingSaysComplete: false,
      })
    } else if (outcome.kind === 'complete') {
      // Tracking read the durable checkpoints just now; the published list
      // may be older until the participant store refreshes.
      setFinishBlock({
        ...block,
        retryError: null,
        retryStarted: null,
        heldSnapshot: { checkpoints: useParticipantStore.getState().backfillCheckpoints, people: 0 },
        trackingSaysComplete: true,
      })
    } else {
      setFinishBlock({ ...block, retryError: outcome.reason, retryStarted: null, trackingSaysComplete: false })
    }
  }

  async function resumeRecoverable(): Promise<void> {
    if (controller === null) {
      return
    }

    setActionError(null)

    try {
      await controller.resumeRecoverableMission()
    } catch (error) {
      setActionError(toErrorMessage(error))
    }
  }

  async function startFresh(): Promise<void> {
    if (controller === null) {
      return
    }

    setActionError(null)

    try {
      const finished = await controller.startFresh()
      await targetGovernanceAt(finished)
    } catch (error) {
      const message = toErrorMessage(error)
      setActionError(isHistoryIncompleteFinishRefusal(message) ? HISTORY_START_FRESH_REFUSAL : message)
    }
  }

  async function issueArchiveRecoveryCode(
    missionId: string,
  ): Promise<MissionArchiveRecoveryIssuance> {
    if (governanceController === null) {
      throw new Error('Mission archive custody is unavailable.')
    }
    return governanceController.issueGovernanceArchiveRecoveryCode(missionId)
  }

  async function cancelArchiveOperation(operationId: string): Promise<boolean> {
    if (governanceController === null) {
      throw new Error('Mission archive cancellation is unavailable.')
    }
    return governanceController.cancelGovernanceArchiveOperation(operationId)
  }

  async function confirmFinalize(
    custody: MissionArchiveCustodyInput,
  ): Promise<FinalizeMissionResult> {
    if (governanceController === null || governanceMission === null) {
      throw new Error('Mission archive finalization is unavailable.')
    }

    setGovernanceBusy(true)
    setActionError(null)
    setGovernanceFeedback(null)

    try {
      const result = await governanceController.finalizeGovernanceMission(
        governanceMission.id,
        custody,
      )
      setGovernanceFeedback(`Mission archived to ${result.archive.archive_path}`)
      return result
    } catch (error) {
      const currentGovernanceHealth =
        useMissionStore.getState().governanceEvidenceHealth
      if (isAcknowledgeableEvidenceHealthFinalizationBlock(
        error,
        currentGovernanceHealth?.reason ?? governanceEvidenceHealth?.reason ?? null,
      )) {
        setActionError(null)
        setShowFinalizeDialog(false)
        setShowEvidenceLossDialog(true)
      } else {
        const code = readMissionArchiveErrorCode(error)
        const stage = finalizationStage(code)
        if (isCorrectionRecoveryBlocked(code)) setActionError(archiveRecoveryGuidance(code))
        else if (code === 'ARCHIVE_CANCELLED') setActionError('Archive operation cancelled.')
        else if (stage === 'unknown') setActionError('Refresh the mission timeline to check the archive status before retrying.')
        else if (stage === 'sealed') {
          setActionError(`Archive sealed but not verified. ${verificationGuidance(verificationReason(code))}`)
        } else if (code === null && currentGovernanceHealth?.state === 'critical') {
          setActionError('Degraded evidence health blocks finalization. Review the mission evidence warning.')
        } else setActionError(`${creationGuidance(code)}${firstFailureNote(readFirstArchiveFailureCode(error))}`)
      }
      throw error
    } finally {
      setGovernanceBusy(false)
    }
  }

  async function confirmUnlock(): Promise<void> {
    if (governanceController === null || governanceMission === null) {
      return
    }

    setGovernanceBusy(true)
    setActionError(null)
    setGovernanceFeedback(null)

    try {
      const mission = await governanceController.unlockGovernanceMission({
        mission_id: governanceMission.id,
        reason: unlockReason,
      })
      setGovernanceFeedback(`Two admins approved. The search is unlocked and its status is now ${mission.status}. Each change still needs two admins.`)
      setShowUnlockDialog(false)
      setUnlockReason('')
    } catch (error) {
      setActionError(toErrorMessage(error))
    } finally {
      setGovernanceBusy(false)
    }
  }

  async function loadCleanupState(missionId: string): Promise<{
    readonly archive: MissionArchiveInfo
    readonly eligibility: MissionCleanupEligibility
  }> {
    if (governanceController === null || governanceMission?.id !== missionId) {
      throw new Error('Mission live-store archival is unavailable.')
    }
    return governanceController.readGovernanceCleanupState(missionId)
  }

  async function startCleanup(input: StartMissionCleanupInput): Promise<MissionCleanupResult> {
    if (governanceController === null || governanceMission?.id !== input.missionId) {
      throw new Error('Mission live-store archival is unavailable.')
    }
    setGovernanceBusy(true)
    setActionError(null)
    setGovernanceFeedback(null)
    try {
      const result = await governanceController.startGovernanceCleanup(input)
      setGovernanceFeedback(
        'Live-store archival completed. The mission remains listed and available through read-only archive review.',
      )
      return result
    } finally {
      setGovernanceBusy(false)
    }
  }

  async function resumeCleanup(input: ResumeMissionCleanupInput): Promise<MissionCleanupResult> {
    if (governanceController === null || governanceMission?.id !== input.missionId) {
      throw new Error('Mission live-store archival recovery is unavailable.')
    }
    setGovernanceBusy(true)
    setActionError(null)
    setGovernanceFeedback(null)
    try {
      const result = await governanceController.resumeGovernanceCleanup(input)
      setGovernanceFeedback(
        'Live-store archival recovery completed. The mission remains listed and available through read-only archive review.',
      )
      return result
    } finally {
      setGovernanceBusy(false)
    }
  }

  /**
   * Points governance at the mission just finished. An earlier explicit choice
   * must not keep Archive & Lock on an older mission (DON-294).
   */
  async function targetGovernanceAt(finished: Mission | null): Promise<void> {
    if (governanceController === null) return
    if (finished === null) {
      await governanceController.refreshGovernanceMission()
      return
    }
    await governanceController.selectGovernanceMission(finished.id)
  }

  /** Switches the governance card to another finished or archived mission. */
  async function selectGovernanceMission(missionId: string): Promise<void> {
    if (governanceController === null) return
    setActionError(null)
    try {
      await governanceController.selectGovernanceMission(missionId)
    } catch (error) {
      setActionError(toErrorMessage(error))
    }
  }

  return {
    phase,
    currentMission,
    recoverableMission,
    governanceMission,
    governanceCandidates,
    selectGovernanceMission,
    focusModeActive,
    timerState,
    missionName,
    setMissionName,
    startOffsetHours,
    firstDay,
    setFirstDay,
    setStartOffsetHours,
    startError: startWarning && startWarning.missionId === currentMission?.id ? startWarning.message : startError,
    acknowledgeStartWarning: () => useParticipantStore.setState({ startWarning: null }),
    actionError,
    duplicateWarning,
    showFinishDialog,
    setShowFinishDialog,
    showFinalizeDialog,
    setShowFinalizeDialog,
    showUnlockDialog,
    setShowUnlockDialog,
    showCleanupDialog,
    setShowCleanupDialog,
    showEvidenceLossDialog,
    setShowEvidenceLossDialog,
    governanceBusy,
    governanceFeedback,
    unlockReason,
    setUnlockReason,
    evidenceLossReason,
    setEvidenceLossReason,
    canOpenReview: currentMission !== null || governanceMission !== null || recoverableMission !== null,
    openReviewWorkspace,
    // Pause and Finish stay: they stop the clock, and the open store still saves them.
    canStart: controller !== null && phase === 'idle' && !trackingStopped,
    canPauseOrResume: controller !== null && (phase === 'active' || (phase === 'paused' && !trackingStopped)),
    trackingStoppedNote: trackingStopped && phase !== 'active' ? TRACKING_STOPPED_MISSION_MESSAGE : null,
    pauseResumeLabel: phase === 'paused' ? 'Resume' : 'Pause',
    canFinish: controller !== null && (phase === 'active' || phase === 'paused'),
    startMission,
    pauseOrResume,
    confirmFinish,
    lostHistoryMissionId,
    setLostHistoryOpen: (open) => setLostHistoryOpenFor(open && finishBlockActive ? currentMission?.id ?? null : null),
    adminReadiness,
    recheckAdmins,
    openAdminSettings,
    historyRetry,
    retryHistoryFetch,
    finishBusy,
    resumeRecoverable,
    startFresh,
    issueArchiveRecoveryCode,
    cancelArchiveOperation,
    subscribeArchiveProgress,
    confirmFinalize,
    loadCleanupState,
    startCleanup,
    resumeCleanup,
    confirmEvidenceLossAcknowledgement,
    confirmUnlock,
  }
}

/** Finish refused while earlier tracks load, for one mission (DON-376). */
type FinishHistoryBlock = {
  readonly missionId: string
  /** Why the last Try again could not start, if it could not. */
  readonly retryError: string | null
  /** Set once Try again really started a fetch. */
  readonly retryStarted: { readonly unfetchableDeviceCount: number } | null
  /**
   * A published checkpoint list known to be older than SQLite or tracking,
   * and what to say while it is still the list on screen.
   */
  /** Tracking read the durable checkpoints and found nothing left. */
  readonly trackingSaysComplete: boolean
  readonly heldSnapshot: {
    readonly checkpoints: readonly ParticipantBackfillCheckpoint[]
    readonly people: number | null
  } | null
}

function toErrorMessage(error: unknown): string {
  const code = readMissionArchiveErrorCode(error)
  if (isCorrectionRecoveryBlocked(code)) return archiveRecoveryGuidance(code)
  return error instanceof Error ? error.message : 'Mission action failed.'
}

function isAcknowledgeableEvidenceHealthFinalizationBlock(
  error: unknown,
  reason: string | null,
): boolean {
  return readMissionArchiveErrorCode(error) === 'ARCHIVE_EVIDENCE_HEALTH_BLOCKED' &&
    (reason === 'mission_persistence_failed' ||
      reason === 'renderer_pending_evidence_lost' ||
      reason === 'renderer_pending_capacity_exhausted')
}
