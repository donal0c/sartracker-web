import { lazy, Suspense, useLayoutEffect, useState, type ReactNode } from 'react'

import { ResumeMissionChoice } from './workspace/resume-mission-choice'
import { useMissionStore } from '../features/mission/mission-store'
import { isMissionModelEnabled } from '../features/runtime/mission-model-flag'
import { LazyScreenBoundary } from './lazy-screen-boundary'

import { hasAdminAccess } from '../features/admin-sign-off/admin-approval'
import { useMissionControlViewModel, type HistoryRetryState } from '../features/mission/use-mission-control-view-model'
import { formatMissionDuration } from '../features/mission/mission-timers'
import { PHOTO_RECORDS_CONFLICT_GUIDANCE, archiveRecoveryGuidance, missionStorageLabel } from '../features/mission/mission-archive-error'
import { selectMissionPhasePresentation } from '../features/mission/mission-phase-presentation'
import {
  OpenOutingFinishOffer,
  OutingControlsSection,
} from './outing-controls-section'
import { ParticipantControlsSection } from './participant-controls-section'
import { MissionSectionDisclosure } from './mission-section-disclosure'
import {
  useOutingSectionSummary,
  useParticipantSectionSummary,
} from '../features/mission/use-mission-section-summaries'
import { InlineDecisionDialog } from './inline-decision-dialog'
import { LostHistoryWarning } from './lost-history-warning'
import { MAX_MISSION_NAME_BYTES } from '../lib/mission-name'

const MISSION_NAME_INPUT_ID = 'mission-name-input'
const MISSION_OFFSET_INPUT_ID = 'mission-offset-input'
const MISSION_FINISH_TITLE_ID = 'mission-finish-dialog-title'
const MISSION_FINISH_DESCRIPTION_ID = 'mission-finish-dialog-description'
const MAX_START_OFFSET_HOURS = 48
const NewSearchDay = lazy(() => import('./new-search-day'))
const MissionUnlockDialog = lazy(async () => {
  const module = await import('./mission-unlock-dialog')
  return { default: module.MissionUnlockDialog }
})
const MissionEvidenceLossDialog = lazy(async () => {
  const module = await import('./mission-evidence-loss-dialog')
  return { default: module.MissionEvidenceLossDialog }
})
const MissionLostHistoryDialog = lazy(async () => ({
  default: (await import('./mission-lost-history-dialog')).MissionLostHistoryDialog,
}))
const MissionArchiveCustodyDialog = lazy(async () => {
  const module = await import('../features/mission/mission-archive-custody-dialog')
  return { default: module.MissionArchiveCustodyDialog }
})
const MissionArchiveCleanupDialog = lazy(async () => {
  const module = await import('../features/mission/mission-archive-cleanup-dialog')
  return { default: module.MissionArchiveCleanupDialog }
})

type MissionControlPanelProps = {
  readonly minimized?: boolean
  readonly onMinimizedChange?: (minimized: boolean) => void
  readonly onActionErrorChange?: (error: string | null) => void
  readonly onDecisionOpenChange?: (open: boolean) => void
  /**
   * Simplified workspace only: true while something in Mission needs the
   * operator (a failed Start, a participant or outing warning, an archive that
   * needs recovery), so the workspace opens Mission and badges its button.
   */
  readonly onAttentionChange?: (needed: boolean) => void
  /** Simplified workspace: plain words, clocks live in the top bar, Outings tucked away. */
  readonly variant?: 'standard' | 'simplified'
}

/**
 * Renders mission lifecycle controls and timer state for operators.
 */
export function MissionControlPanel({
  minimized = false,
  onMinimizedChange,
  onActionErrorChange,
  onDecisionOpenChange,
  onAttentionChange,
  variant = 'standard',
}: MissionControlPanelProps = {}) {
  const simplified = variant === 'simplified'
  // the team asked for Pause not to be easy to hit by accident.
  const [confirmingPause, setConfirmingPause] = useState(false)
  const {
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
    startError,
    acknowledgeStartWarning,
    actionError,
    adminReadiness,
    recheckAdmins,
    openAdminSettings,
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
    canOpenReview,
    openReviewWorkspace,
    canStart,
    canPauseOrResume,
    pauseResumeLabel,
    trackingStoppedNote,
    canFinish,
    startMission,
    pauseOrResume,
    confirmFinish,
    lostHistoryMissionId,
    setLostHistoryOpen,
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
  } = useMissionControlViewModel()

  const openLostHistory = hasAdminAccess() ? () => setLostHistoryOpen(true) : undefined
  const newDayPause = useMissionStore(s => s.newDayPause)
  const choosingDay = !!newDayPause && currentMission?.pause_event_id === newDayPause
  const cancelDay = () => useMissionStore.setState({ newDayPause: null })
  const decisionOpen = choosingDay || showFinishDialog || showFinalizeDialog || showUnlockDialog || showCleanupDialog || showEvidenceLossDialog || lostHistoryMissionId !== null || governanceBusy
  useLayoutEffect(() => { onActionErrorChange?.(actionError) }, [actionError, onActionErrorChange])
  useLayoutEffect(() => { onDecisionOpenChange?.(decisionOpen) }, [decisionOpen, onDecisionOpenChange])

  const phasePresentation = selectMissionPhasePresentation(phase)
  // Option C (Donal, 1 Oct 2026): fold Participants and Outings to one line
  // while a mission is running or paused [DON-300].
  const sectionsCollapsible = phase === 'active' || phase === 'paused'
  const participantSection = useParticipantSectionSummary()
  const outingSection = useOutingSectionSummary()
  const outingNeedsAttention = outingSection.attention.length > 0
  const archiveNeedsRecovery = phase === 'idle'
    && (governanceMission?.storage_state === 'recovery_required' || governanceMission?.storage_state === 'photo_records_conflict')
  // Participant warnings count only during a mission: on the new-mission screen
  // the card is already open, and an empty roster must not badge anything.
  // Normal progress ("history still loading", and "no participants selected"
  // while Start is still saving them) holds the section open inside Mission
  // but does not pull Mission open or badge it.
  const participantNeedsAttention = sectionsCollapsible &&
    participantSection.attention.some((reason) => !PARTICIPANT_PROGRESS_REASONS.has(reason))
  const attentionNeeded = simplified && (
    startError !== null || participantNeedsAttention || outingNeedsAttention || archiveNeedsRecovery
  )
  useLayoutEffect(() => { onAttentionChange?.(attentionNeeded) }, [attentionNeeded, onAttentionChange])
  const canMinimizeToMast =
    phase === 'active' &&
    currentMission !== null &&
    startError === null &&
    actionError === null &&
    !decisionOpen &&
    onMinimizedChange !== undefined
  const effectiveMinimized = canMinimizeToMast && minimized
  // DON-342: the simplified start screen offers only Resume, or New with name, roll back and Start.
  const resumeChoice = simplified && phase === 'recovery' && recoverableMission !== null
  const startScreen = simplified && (phase === 'idle' || resumeChoice)

  if (effectiveMinimized) {
    return null
  }

  return (
    <section
      className={`sar-panel ${sectionsCollapsible ? 'p-3' : 'p-4'} text-sm ${phasePresentation.paused ? 'ring-2 ring-red-500/80' : ''}`}
      data-mission-phase={phase}
      data-testid="mission-control"
    >
      <div className={`sar-mission-header flex items-center justify-between border-b border-[var(--sar-line)] ${sectionsCollapsible ? 'mb-3 pb-2' : 'mb-4 pb-3'}`}>
        <div>
          <span className="sar-section-label text-amber-300">{simplified ? (phase === 'idle' ? 'New mission' : resumeChoice ? 'Unfinished mission' : 'Mission') : 'Mission Control'}</span>
          {sectionsCollapsible || simplified ? null : (
            <p className="mt-1 text-[11px] uppercase tracking-[0.12em] text-stone-300">
              lifecycle and timing
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {simplified ? null : <button
            className="sar-button px-3 py-1.5 text-[12px] font-semibold uppercase tracking-[0.08em]"
            data-testid="open-mission-review-workspace"
            disabled={!canOpenReview}
            onClick={() => openReviewWorkspace()}
            type="button"
          >
            Review
          </button>}
          {canMinimizeToMast ? (
            <button
              aria-expanded="true"
              className="sar-button px-3 py-1.5 text-[12px] font-semibold uppercase tracking-[0.08em]"
              data-testid="mission-control-collapse-btn"
              onClick={() => onMinimizedChange(true)}
              type="button"
            >
              Minimize
            </button>
          ) : null}
          {phase !== 'idle' && !simplified && (
            <div
              className={`h-2 w-2 rounded-full ${
                phase === 'active'
                  ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]'
                  : phasePresentation.paused
                    ? 'bg-red-500 animate-pulse shadow-[0_0_10px_rgba(239,68,68,0.85)]'
                    : 'bg-amber-500 animate-pulse'
              }`}
            />
          )}
          {phasePresentation.paused ? (
            <span
              className="sar-status-chip-paused px-2 py-0.5 font-mono text-[11px] uppercase tracking-[0.12em]"
              data-testid="mission-phase-chip"
            >
              {phasePresentation.statusLabel}
            </span>
          ) : simplified ? null : (
            <span
              className={`font-semibold uppercase text-[11px] ${
                phase === 'active'
                  ? 'text-emerald-300'
                  : phase === 'recovery'
                    ? 'text-amber-200'
                    : 'text-stone-300'
              }`}
              data-testid="mission-phase-chip"
            >
              {phase}
            </span>
          )}
        </div>
      </div>

      <>
      {/*
        Paused-state recovery banner (DON-64). Rendered immediately under the
        header so the paused state and its recovery action are impossible to
        miss and are never pushed below a scroll fold. The text spells out the
        state and consequence so the cue does not rely on colour/animation
        alone, and the in-banner Resume button guarantees the recovery control
        stays reachable even when the panel is space-constrained.
      */}
      {phasePresentation.banner !== null ? (
        <div
          aria-live="assertive"
          className="sar-status-chip-paused mb-4 flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
          data-testid="mission-paused-banner"
          role="alert"
        >
          <div className="min-w-0">
            <p className="font-mono text-[13px] font-black uppercase tracking-[0.12em]">
              {phasePresentation.banner.heading}
            </p>
            <p className="mt-1 text-[12px] font-semibold leading-snug text-white">
              {trackingStoppedNote ?? phasePresentation.banner.detail}
            </p>
          </div>
          <button
            className="sar-action-resume-paused flex-shrink-0 px-4 py-2 text-[13px] font-black uppercase tracking-[0.1em] transition-all disabled:cursor-not-allowed disabled:opacity-40"
            data-testid="mission-paused-banner-resume-btn"
            disabled={!canPauseOrResume || choosingDay}
            onClick={() => void pauseOrResume()}
            type="button"
          >
            {phasePresentation.banner.resumeLabel}
          </button>
        </div>
      ) : null}

      {choosingDay && currentMission ? <LazyScreenBoundary screen="Search days" onRetry={cancelDay}>
        <Suspense fallback={<button type="button" className="sar-button p-2" onClick={cancelDay}>Loading search days… Cancel</button>}>
          <NewSearchDay mission={currentMission} cancel={cancelDay} />
        </Suspense>
      </LazyScreenBoundary> : phase === 'paused' && isMissionModelEnabled() && currentMission?.pause_event_id ? (
        <button type="button" className="sar-button mb-3 w-full p-2" data-testid="mission-new-day"
          disabled={!canPauseOrResume || decisionOpen}
          onClick={() => useMissionStore.setState({ newDayPause: currentMission.pause_event_id! })}>Start a new day instead…</button>
      ) : null}
      <div inert={choosingDay} className={simplified ? 'flex flex-col gap-2' : sectionsCollapsible ? 'space-y-2' : 'space-y-4'}>
        {/* Primary Telemetry; compact during a mission (also shown in the mast) [DON-300] */}
        {resumeChoice && recoverableMission !== null ? (
          <ResumeMissionChoice
            busy={governanceBusy || Boolean(trackingStoppedNote)}
            mission={recoverableMission}
            onResume={resumeRecoverable}
            onStartNew={startFresh}
          />
        ) : null}

        {/* Simplified: mission time shows once, as Search time in the top bar (rule 3, DON-368).
            The readouts stay in the page, never on screen, as Active Search already did. */}
        <div className={simplified ? 'hidden' : 'grid gap-3 sm:grid-cols-2'} data-testid="mission-clocks">
          <div className={`sar-readout ${sectionsCollapsible ? 'px-3 py-2' : 'p-3'}`}>
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-stone-300">Elapsed</p>
            <p className={`mt-1 font-mono font-black leading-none text-stone-100 ${sectionsCollapsible ? 'text-[20px]' : 'text-[26px]'}`} data-testid="mission-elapsed">
              {formatMissionDuration(timerState?.elapsedSeconds ?? 0)}
            </p>
          </div>
          <div className={`sar-readout ${sectionsCollapsible ? 'px-3 py-2' : 'p-3'}`}>
            <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-stone-300">Active Search</p>
            <p className={`mt-1 font-mono font-black leading-none text-emerald-400 ${sectionsCollapsible ? 'text-[20px]' : 'text-[26px]'}`} data-testid="mission-active-search">
              {formatMissionDuration(timerState?.activeSeconds ?? 0)}
            </p>
          </div>
        </div>

        {/* Setup Inputs - Only visible in Idle */}
        {phase === 'idle' ? (
          <div className="sar-module space-y-4 p-4" data-testid={simplified ? 'start-screen-new' : undefined}>
            <div>
              <label
                className="block text-[11px] font-bold uppercase tracking-[0.1em] text-stone-300"
                htmlFor={MISSION_NAME_INPUT_ID}
              >
                Mission Name
              </label>
              <input
                className="sar-input mt-2 w-full px-3 py-2 text-sm"
                data-testid="mission-name-input"
                disabled={!canStart}
                id={MISSION_NAME_INPUT_ID}
                maxLength={MAX_MISSION_NAME_BYTES}
                onChange={(event) => setMissionName(event.target.value)}
                placeholder={simplified ? 'For example: Coomloughra search' : 'Search Operation Name'}
                value={missionName}
              />
            </div>

            <div>
              <label
                className="block text-[11px] font-bold uppercase tracking-[0.1em] text-stone-300"
                htmlFor={MISSION_OFFSET_INPUT_ID}
              >
                {simplified ? 'Roll back time (hours)' : 'Start Offset (Hours)'}
              </label>
              {simplified ? <p className="mt-1 text-[13px] text-stone-300">If people were out before you opened this. Leave at 0 if not.</p> : null}
              <input
                className="sar-input mt-2 w-full px-3 py-2 text-sm"
                data-testid="mission-offset-input"
                disabled={!canStart}
                id={MISSION_OFFSET_INPUT_ID}
                max={String(MAX_START_OFFSET_HOURS)}
                min="0"
                onChange={(event) => setStartOffsetHours(event.target.value)}
                step="0.5"
                type="number"
                value={startOffsetHours}
              />
            </div>
            {isMissionModelEnabled() && <label className="block text-[13px] font-semibold">
              First search day (optional, from mission start)
              <input className="sar-input mt-1 w-full" data-testid="mission-first-day" value={firstDay}
                maxLength={120} disabled={!canStart} onChange={event => setFirstDay(event.target.value)} />
            </label>}
            <ParticipantControlsSection lookbackRequested={Number(startOffsetHours) > 0} phase={phase} variant={variant} />
          </div>
        ) : focusModeActive ? (
          <div className="sar-readout border-l-4 border-l-emerald-400 px-3 py-3">
             <p className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-stone-300">Current Mission</p>
             <p className="text-[13px] font-bold text-stone-100" data-testid="current-mission-name">
              {currentMission?.name}
            </p>
          </div>
        ) : null}

        {/* Status Messages */}
        <div className="empty:hidden">
          {trackingStoppedNote && (
            <p className="border border-rose-400/24 bg-rose-400/10 p-2 text-xs text-rose-400" data-testid="mission-tracking-stopped-note" role="alert">
              {trackingStoppedNote}
            </p>
          )}
          {startError !== null ? (
            <div role="alert" className="border border-rose-400/24 bg-rose-400/10 p-2 text-xs text-rose-400">
              <p>{startError}</p>
              {currentMission !== null ? (
                <button className="sar-button mt-2 px-2 py-1" data-testid="acknowledge-start-warning" onClick={acknowledgeStartWarning} type="button">
                  I’ve checked People
                </button>
              ) : null}
            </div>
          ) : null}
          {actionError !== null && !showFinishDialog && !showFinalizeDialog &&
            !showUnlockDialog && !showCleanupDialog && !showEvidenceLossDialog && lostHistoryMissionId === null
            ? <MissionActionError historyRetry={historyRetry} message={actionError} onLostHistory={openLostHistory} onRetryHistory={retryHistoryFetch} />
            : null}
          {duplicateWarning !== null ? (
            <p className="sar-inline-alert p-2 text-xs text-amber-300">{duplicateWarning}</p>
          ) : null}
        </div>

        {/* Tactical Actions */}
        <div className={`space-y-2 ${simplified ? 'order-last border-t border-[var(--sar-line)] pt-3' : ''} ${resumeChoice ? 'hidden' : ''}`}>
          {simplified && confirmingPause ? (
            <div className="border border-amber-300 p-3" data-testid="ws-pause-confirm" role="group" aria-label="Confirm pause">
              <p className="text-[14px] font-bold">Pause the mission? Positions stop updating until you resume.</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button className="sar-button-focus px-3 py-2 text-[13px] font-bold" data-testid="ws-pause-confirm-yes" onClick={() => { setConfirmingPause(false); void pauseOrResume() }} type="button">Pause</button>
                <button className="sar-button px-3 py-2 text-[13px] font-bold" data-testid="ws-pause-confirm-no" onClick={() => setConfirmingPause(false)} type="button">Keep going</button>
              </div>
            </div>
          ) : null}
          <button
            className={`${phase === 'idle' ? 'sar-action-primary w-full px-4 py-3 text-[14px] font-black uppercase tracking-[0.12em] transition-all active:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-20 disabled:grayscale' : 'sr-only'}`}
            data-testid="mission-start-btn"
            disabled={!canStart}
            onClick={() => void startMission()}
            type="button"
          >
            Start
          </button>
          <div className={`grid gap-2 sm:grid-cols-2 ${simplified && phase === 'idle' ? 'hidden' : ''}`}>
            <button
              className={`px-3 py-2.5 text-[13px] font-bold uppercase tracking-[0.1em] transition-all disabled:cursor-not-allowed disabled:opacity-20 disabled:grayscale ${
                phasePresentation.paused
                  ? 'sar-action-resume-paused'
                  : 'sar-button-focus'
              }`}
              data-testid="mission-pause-resume-btn"
              disabled={!canPauseOrResume}
              onClick={() => {
                if (simplified && phase === 'active') setConfirmingPause(true)
                else void pauseOrResume()
              }}
              type="button"
            >
              {pauseResumeLabel}
            </button>
            <button
              className="sar-action-danger px-3 py-2.5 text-[13px] font-bold uppercase tracking-[0.1em] transition-all active:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-20 disabled:grayscale"
              data-testid="mission-finish-btn"
              disabled={!canFinish}
              onClick={() => setShowFinishDialog(true)}
              type="button"
            >
              Finish
            </button>
          </div>
        </div>

        {/* During a mission Pause/Finish sit above the sections, so a section
            held open by a warning can never push them out of view [DON-300]. */}
        {phase !== 'idle' && !resumeChoice ? (
          simplified ? (
            // The full admin folds behind one button; warnings stay above it (DON-368).
            <MissionSectionDisclosure
              alwaysShown={<ParticipantControlsSection part="warnings" phase={phase} variant="simplified" />}
              collapsible={sectionsCollapsible}
              foldLabel="Change who's taking part"
              section={participantSection}
              testId="mission-participants-section"
              title="People on this mission"
            >
              <ParticipantControlsSection part="admin" phase={phase} variant="simplified" />
            </MissionSectionDisclosure>
          ) : (
            <MissionSectionDisclosure
              collapsible={sectionsCollapsible}
              section={participantSection}
              testId="mission-participants-section"
              title="Participants"
            >
              <ParticipantControlsSection phase={phase} />
            </MissionSectionDisclosure>
          )
        ) : null}

        {simplified && !startScreen ? (
          <button
            className="sar-button w-full px-3 py-2 text-[13px] font-bold"
            data-testid="open-mission-review-workspace"
            disabled={!canOpenReview}
            onClick={() => openReviewWorkspace()}
            type="button"
          >
            Review and replay
          </button>
        ) : null}

        {/* After Finish the start screen still lists the finished mission's outings, so one left open reads "Open" (DON-270). */}
        {/* Rule 5 is only partly met (DON-368): Outings stay folded in More mission options
            while a mission runs, until DON-100 replaces them with named days. */}
        {(currentMission !== null || governanceMission !== null) && outingSection.enabled && simplified
          && (!startScreen || (phase === 'idle' && governanceMission !== null)) ? (
          <MoreMissionOptions open={outingNeedsAttention}>
            <MissionSectionDisclosure
              collapsible={sectionsCollapsible}
              section={outingSection}
              keepOpenAfterAttention
              testId="mission-outings-section"
              title="Outings"
            >
              <OutingControlsSection />
            </MissionSectionDisclosure>
          </MoreMissionOptions>
        ) : null}

        {(currentMission !== null || governanceMission !== null) && outingSection.enabled && !simplified ? (
          <MissionSectionDisclosure
            collapsible={sectionsCollapsible}
            section={outingSection}
            keepOpenAfterAttention
            testId="mission-outings-section"
            title="Outings"
          >
            <OutingControlsSection />
          </MissionSectionDisclosure>
        ) : null}

        {phase === 'idle' && governanceMission !== null ? (
          <FinishedMissionFold fold={simplified} needsReview={archiveNeedsRecovery}>
          <div
            className="border border-sky-500/20 bg-sky-950/20 p-4"
            data-testid="mission-governance-card"
          >
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-[13px] font-semibold uppercase tracking-wide text-sky-200">
                  Mission Governance
                </p>
                {governanceCandidates.length > 1 ? (
                  <label className="mt-1 block text-[12px] text-stone-300">
                    Mission
                    <select
                      aria-label="Mission for archive and unlock"
                      className="sar-input mt-1 block w-full px-2 py-1 text-sm font-semibold text-stone-100"
                      data-testid="mission-governance-select"
                      onChange={(event) => void selectGovernanceMission(event.target.value)}
                      value={governanceMission.id}
                    >
                      {governanceCandidates.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.name}{candidate.status === 'finalized' ? ' (archived)' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p className="mt-1 text-sm font-semibold text-stone-100">
                    {governanceMission.name}
                  </p>
                )}
                <p className="mt-1 text-[13px] text-stone-300">
                  Status: <span className="font-mono uppercase">{governanceMission.status}</span>
                </p>
                <p
                  className="mt-1 text-[13px] text-stone-300"
                  data-testid="mission-storage-state"
                >
                  Storage:{' '}
                  <span className="font-mono uppercase">
                    {governanceMission.storage_state === undefined
                      ? 'unknown - controls unavailable'
                      : missionStorageLabel(governanceMission.storage_state)}
                  </span>
                </p>
                {governanceMission.finish_time ? (
                  <p className="mt-1 text-[13px] text-stone-300">
                    Finished: {new Date(governanceMission.finish_time).toLocaleString()}
                  </p>
                ) : null}
              </div>
              {governanceMission.status === 'finished'
                && governanceMission.storage_state === 'live' ? (
                <button
                  className="bg-sky-600 px-3 py-2 text-[12px] font-semibold text-white disabled:opacity-40"
                  data-testid="mission-finalize-btn"
                  disabled={governanceBusy}
                  onClick={() => setShowFinalizeDialog(true)}
                  type="button"
                >
                  Archive & Lock
                </button>
              ) : governanceMission.storage_state === 'live' ? (
                <div className="flex flex-col gap-2">
                  <button
                    className="border border-stone-600 bg-stone-800 px-3 py-2 text-[12px] font-semibold text-stone-200 disabled:opacity-40 hover:bg-stone-700"
                    data-testid="mission-unlock-btn"
                    disabled={governanceBusy}
                    onClick={() => setShowUnlockDialog(true)}
                    type="button"
                  >
                    Admin Unlock
                  </button>
                  <button
                    className="border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-[12px] font-semibold text-amber-100 disabled:opacity-40"
                    data-testid="mission-cleanup-btn"
                    disabled={governanceBusy}
                    onClick={() => setShowCleanupDialog(true)}
                    type="button"
                  >
                    Review Archive Cleanup
                  </button>
                </div>
              ) : governanceMission.storage_state === 'cleanup_in_progress' ? (
                <button
                  className="border border-amber-300/60 bg-amber-300/10 px-3 py-2 text-[12px] font-semibold text-amber-100 disabled:opacity-40"
                  data-testid="mission-cleanup-btn"
                  disabled={governanceBusy}
                  onClick={() => setShowCleanupDialog(true)}
                  type="button"
                >
                  Review Archive Cleanup
                </button>
              ) : governanceMission.storage_state === 'recovery_required' ? (
                <p
                  className="max-w-xs text-right text-[12px] leading-relaxed text-amber-200"
                  data-testid="mission-correction-recovery-required"
                >
                  Archive controls are locked. {archiveRecoveryGuidance(governanceMission.archive_recovery_code)}
                </p>
              ) : governanceMission.storage_state === 'photo_records_conflict' ? (
                <p
                  className="max-w-xs text-right text-[12px] leading-relaxed text-amber-200"
                  data-testid="mission-photo-records-conflict"
                >
                  Archive controls are locked. {PHOTO_RECORDS_CONFLICT_GUIDANCE}
                </p>
              ) : null}
            </div>
            {governanceMission.lost_history === undefined ? null : <LostHistoryWarning lostHistory={governanceMission.lost_history} />}
          </div>
          </FinishedMissionFold>
        ) : null}

        {governanceFeedback !== null ? (
          <p className="border border-emerald-500/20 bg-emerald-500/10 p-2 text-xs text-emerald-300">
            {governanceFeedback}
          </p>
        ) : null}
      </div>

      {phase === 'recovery' && recoverableMission !== null && !resumeChoice ? (
        <div className="mt-4 border border-amber-500/30 bg-amber-950/50 p-4 shadow-xl" data-testid="mission-recovery-dialog">
          <p className="font-semibold text-amber-300 uppercase text-[13px] tracking-wide">Resume Mission?</p>
          <div className="mt-2 font-mono text-[13px] leading-relaxed text-stone-300">
            <p>{recoverableMission.name}</p>
            <p>Started: {new Date(recoverableMission.start_time).toLocaleString()}</p>
          </div>
          <p className="mt-3 text-[12px] leading-relaxed text-amber-100">
            A recoverable mission was found after a reload or interrupted session. Resume it
            to continue the same operational record, or start fresh only if this is not the
            current incident.
          </p>
          <p className="mt-2 text-[12px] leading-relaxed text-amber-100">
            A mission that was running carries on. A mission you had paused stays paused
            until you resume it from the mission panel.
          </p>
          <div className="mt-4 flex gap-2">
            <button
              className="flex-1 bg-[#b45309] px-3 py-2 text-[12px] font-semibold text-white hover:bg-[#92400e] disabled:cursor-not-allowed disabled:opacity-40"
              disabled={Boolean(trackingStoppedNote)}
              onClick={() => void resumeRecoverable()}
              type="button"
            >
              Resume
            </button>
            <button
              className="flex-1 bg-stone-800 px-3 py-2 text-[12px] font-semibold text-stone-200 hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-40"
              disabled={Boolean(trackingStoppedNote)}
              onClick={() => void startFresh()}
              type="button"
            >
              Start Fresh
            </button>
          </div>
        </div>
      ) : null}

      {showFinalizeDialog && governanceMission !== null ? (
        <Suspense fallback={<p role="status">Loading archive custody controls…</p>}>
          <MissionArchiveCustodyDialog
            cancelOperation={cancelArchiveOperation}
            finalize={confirmFinalize}
            issueRecoveryCode={issueArchiveRecoveryCode}
            missionId={governanceMission.id}
            onClose={() => setShowFinalizeDialog(false)}
            onVerified={() => setShowFinalizeDialog(false)}
            subscribeProgress={subscribeArchiveProgress}
          />
        </Suspense>
      ) : null}

      {showCleanupDialog && governanceMission !== null ? (
        <Suspense fallback={<p role="status">Loading live-store archival controls…</p>}>
          <MissionArchiveCleanupDialog
            cancelOperation={cancelArchiveOperation}
            loadState={loadCleanupState}
            mission={governanceMission}
            onClose={() => setShowCleanupDialog(false)}
            onCompleted={() => undefined}
            resumeCleanup={resumeCleanup}
            startCleanup={startCleanup}
            subscribeProgress={subscribeArchiveProgress}
          />
        </Suspense>
      ) : null}

      {showUnlockDialog && governanceMission !== null ? (
        <Suspense fallback={<p role="status">Loading unlock controls…</p>}>
          <MissionUnlockDialog
            actionError={actionError}
            governanceBusy={governanceBusy}
            onCancel={() => setShowUnlockDialog(false)}
            onConfirm={() => void confirmUnlock()}
            setUnlockReason={setUnlockReason}
            unlockReason={unlockReason}
          />
        </Suspense>
      ) : null}

      {showEvidenceLossDialog && governanceMission !== null ? (
        <Suspense fallback={<p role="status">Loading evidence controls…</p>}>
          <MissionEvidenceLossDialog
            actionError={actionError}
            adminReadiness={adminReadiness}
            onOpenAdminSettings={openAdminSettings}
            onRecheckAdmins={recheckAdmins}
            evidenceLossReason={evidenceLossReason}
            governanceBusy={governanceBusy}
            onCancel={() => setShowEvidenceLossDialog(false)}
            onConfirm={() => void confirmEvidenceLossAcknowledgement()}
            setEvidenceLossReason={setEvidenceLossReason}
          />
        </Suspense>
      ) : null}

      {lostHistoryMissionId !== null ? (
        <LazyScreenBoundary screen="Lost history sign-off">
          <MissionLostHistoryDialog
            key={lostHistoryMissionId}
            missionId={lostHistoryMissionId}
            onCancel={() => setLostHistoryOpen(false)}
            onSigned={(signOff, approvalId) => void confirmFinish(signOff, approvalId)}
          />
        </LazyScreenBoundary>
      ) : null}

      {showFinishDialog && lostHistoryMissionId === null ? (
        <InlineDecisionDialog
          describedBy={MISSION_FINISH_DESCRIPTION_ID}
          className="mt-4 border border-rose-500/30 bg-rose-950/50 p-4 shadow-xl"
          data-testid="mission-finish-dialog"
          busy={finishBusy}
          labelledBy={MISSION_FINISH_TITLE_ID}
          onCancel={() => setShowFinishDialog(false)}
        >
          <p
            className="font-semibold text-rose-400 uppercase text-[13px] tracking-wide"
            id={MISSION_FINISH_TITLE_ID}
          >
            End Mission?
          </p>
          <p
            className="mt-2 text-[13px] leading-relaxed text-stone-300"
            id={MISSION_FINISH_DESCRIPTION_ID}
          >
            This stops the mission clock and returns to the start screen. Everything recorded stays saved.
          </p>
          <OpenOutingFinishOffer />
          {actionError !== null ? <MissionActionError historyRetry={historyRetry} message={actionError} onLostHistory={openLostHistory} onRetryHistory={retryHistoryFetch} /> : null}
          {finishBusy ? (
            <p className="mt-3 text-[13px] font-semibold text-amber-300" role="status">
              Saving the end of the mission. This can’t be cancelled now.
            </p>
          ) : null}
          <div className="mt-4 flex gap-2">
            <button
              className="flex-1 bg-rose-600 px-3 py-2 text-[12px] font-semibold text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={finishBusy || historyRetry?.busy === true}
              onClick={() => void confirmFinish()}
              type="button"
            >
              {finishBusy ? 'Finishing…' : 'Confirm Finish'}
            </button>
            <button
              className="flex-1 bg-stone-800 px-3 py-2 text-[12px] font-semibold text-stone-200 hover:bg-stone-700 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={finishBusy}
              onClick={() => setShowFinishDialog(false)}
              type="button"
            >
              Cancel
            </button>
          </div>
        </InlineDecisionDialog>
      ) : null}
      </>
    </section>
  )
}

/** Keeps lifecycle failures visible beside the decision the operator can retry or cancel. */
/**
 * A refused or failed mission action in words. When Finish is refused because
 * earlier tracks are still being fetched, it carries Try again (DON-376).
 */
function MissionActionError(props: {
  readonly message: string
  readonly historyRetry?: HistoryRetryState | null
  readonly onRetryHistory?: () => Promise<void>
  /** The exceptional way out when that history is gone for good [DON-220]. */
  readonly onLostHistory?: (() => void) | undefined
}) {
  const { message, historyRetry, onRetryHistory, onLostHistory } = props
  return (
    <div
      className="mt-3 border border-rose-400/30 bg-rose-400/10 p-2 text-xs font-semibold text-rose-300"
      data-testid="mission-action-error"
      role="alert"
    >
      <p>{message}</p>
      {historyRetry !== null && historyRetry !== undefined && onRetryHistory !== undefined ? (
        <button
          className="sar-button mt-2 px-3 py-1.5 text-[12px] font-bold"
          data-testid="mission-history-retry"
          disabled={historyRetry.busy}
          onClick={() => void onRetryHistory()}
          type="button"
        >
          {historyRetry.busy ? 'Trying again…' : 'Try again'}
        </button>
      ) : null}
      {historyRetry !== null && historyRetry !== undefined && onLostHistory !== undefined ? (
        <button
          className="ml-3 text-[12px] font-normal text-stone-200 underline disabled:opacity-40"
          data-testid="mission-history-gone"
          disabled={historyRetry.busy}
          onClick={onLostHistory}
          type="button"
        >
          Is it gone for good?
        </button>
      ) : null}
      {historyRetry?.note !== null && historyRetry?.note !== undefined ? (
        <p className="mt-2 font-normal text-stone-200" data-testid="mission-history-retry-note" role="status">
          {historyRetry.note}
        </p>
      ) : null}
    </div>
  )
}

/** Participant section reasons that are normal progress, not a problem for the operator. */
const PARTICIPANT_PROGRESS_REASONS: ReadonlySet<string> = new Set(['history still loading', 'no participants selected'])

/**
 * The last finished mission's archive and unlock controls on the start screen.
 * They are never folded away: the old screen showed them in full until the
 * mission was archived, and the card cannot be closed while they show (DON-341).
 */
function FinishedMissionFold(props: { readonly fold: boolean; readonly needsReview: boolean; readonly children: ReactNode }) {
  if (!props.fold) return <>{props.children}</>
  return (
    <div className="text-[13px]" data-testid="start-screen-finished-mission">
      <p className={`py-1 font-semibold ${props.needsReview ? 'text-amber-300' : 'text-stone-200'}`}>
        {props.needsReview ? 'Last finished mission needs recovery' : 'Last finished mission: archive and unlock'}
      </p>
      <div className="mt-2">{props.children}</div>
    </div>
  )
}

/**
 * Simplified Mission panel: less-used options under one line. A warning inside
 * (for example outings that failed to load) shows them unfolded.
 */
function MoreMissionOptions(props: { readonly open: boolean; readonly children: ReactNode }) {
  // Keep the editor mounted when a slow count fails or a retry clears its warning.
  const [expanded, setExpanded] = useState(false)
  return (
    <details className="text-[13px]" data-testid="ws-more-mission-options"
      open={props.open || expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary hidden={props.open} className="cursor-pointer select-none py-1 font-semibold text-stone-200">More mission options</summary>
      <div className="mt-2">{props.children}</div>
    </details>
  )
}
