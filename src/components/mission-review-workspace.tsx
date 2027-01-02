import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { openExternalPath, openReviewedMarkerAttachment } from '../infrastructure/file-launcher/tauri-file-launcher'
import { LostHistoryWarning } from './lost-history-warning'
import { ReviewFailureNotice } from './review-failure-notice'
import { WorkspaceOverlay, WorkspaceHeader } from './workspace-overlay'
import { useWorkspaceBlockerCount } from '../lib/modal-workspace-registry'
import { useMapTargetStore } from '../features/map/map-target-store'
import {
  filterMissionReviewMarkers,
  type MissionReviewMarkerRow,
  type MissionReviewSummary,
  type MissionReviewEventRow,
  type MissionReviewSnapshot,
} from '../features/mission-review/mission-review-model'
import { getMissionReviewSelectionClassName } from '../features/mission-review/mission-review-selection-style'
import { MISSION_PANEL_FAILURE_KEY, useReviewFailureStore } from '../features/mission-review/review-failure-store'
import { useMissionReviewStore } from '../features/mission-review/mission-review-store'
import type { MissionReviewController } from '../features/mission-review/start-mission-review-runtime'
import { useMissionReviewWorkspaceStore } from '../features/mission-review/mission-review-workspace-store'
import { useMissionArchiveReviewStore } from '../features/mission-review/mission-archive-review-store'
import { hasActiveMissionCorrectionAuthorization } from '../features/mission-review/mission-correction-authorization'
import { useMissionStore } from '../features/mission/mission-store'
import type {
  ArchiveReviewAttachmentReference,
} from '../infrastructure/archive-review/electron-archive-review-source'
import type {
  Mission,
  MissionArchiveInfo,
  ResumeMissionCleanupInput,
  MissionCleanupResult,
} from '../infrastructure/mission-store/tauri-mission-store'

type ReviewTab = 'mission-details' | 'replay' | 'search-operations' | 'marker-log' | 'layer-console'

const MISSION_REVIEW_WORKSPACE_TITLE_ID = 'mission-review-workspace-title'
const reviewSectionClass = 'rounded-2xl border border-stone-800 bg-stone-900/30 p-5'
const reviewLabelClass = 'text-[10px] font-bold uppercase tracking-wider text-stone-400'
const reviewHeadingClass = 'text-[11px] font-bold uppercase tracking-wider text-stone-400'
const reviewActionClass = 'rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200 disabled:opacity-50'
const reviewHeaderClass = 'flex items-start justify-between gap-3'
const reviewDescriptionClass = 'mt-2 text-sm leading-relaxed text-stone-300'

const MissionArchiveReviewBanner = lazy(async () => ({
  default: (await import('../features/mission-review/mission-archive-review-operator-ui'))
    .MissionArchiveReviewBanner,
}))
const MissionArchiveReviewControl = lazy(async () => ({
  default: (await import('../features/mission-review/mission-archive-review-operator-ui'))
    .MissionArchiveReviewControl,
}))
const MissionReplayTab = lazy(async () => ({
  default: (await import('./mission-evidence-replay-tabs')).MissionReplayTab,
}))
const SearchOperationsTab = lazy(async () => ({
  default: (await import('./mission-evidence-replay-tabs')).SearchOperationsTab,
}))
const MissionArchiveCleanupDialog = lazy(async () => ({
  default: (await import('../features/mission/mission-archive-cleanup-dialog'))
    .MissionArchiveCleanupDialog,
}))
const MissionArchiveVerificationDialog = lazy(async () => ({
  default: (await import('../features/mission/mission-archive-verification-dialog'))
    .MissionArchiveVerificationDialog,
}))

const ReviewBreadcrumbRemovals = lazy(async () => ({
  default: (await import('./review-breadcrumb-removals')).ReviewBreadcrumbRemovals,
}))

/**
 * Renders the mission review workspace for audit, marker review, and mission details.
 */
export function MissionReviewWorkspace() {
  const open = useMissionReviewWorkspaceStore((state) => state.open)
  const closeWorkspace = useMissionReviewWorkspaceStore((state) => state.closeWorkspace)
  const missionPhase = useMissionStore((state) => state.phase)
  const currentMission = useMissionStore((state) => state.currentMission)
  const governanceController = useMissionStore((state) => state.governanceController)
  // While a mission is live, Review must not block the mission-control rail or
  // map (DON-176): render it as a non-blocking docked, read-only panel. When
  // there is no live mission (idle/recovery review), there are no live controls
  // to protect, so it stays a full-screen modal review surface.
  // When the mission ends while another workspace (Settings, say) or a question
  // (the Finish confirmation) is open, Review stays docked until it closes,
  // rather than cover it or be refused and close.
  const liveDocked = missionPhase === 'active' || missionPhase === 'paused'
  const blockerCount = useWorkspaceBlockerCount()
  const [docked, setDocked] = useState(liveDocked)
  const nextDocked = liveDocked || (docked && open && blockerCount > 0)
  if (nextDocked !== docked) setDocked(nextDocked)
  const controller = useMissionReviewStore((state) => state.controller)
  const reviewSource = useMissionReviewStore((state) => state.source)
  const archiveSession = useMissionReviewStore((state) => state.archiveSession)
  const archiveReviewController = useMissionArchiveReviewStore((state) => state.controller)
  const archiveReviewPhase = useMissionArchiveReviewStore((state) => state.phase)
  const archiveReviewOperationId = useMissionArchiveReviewStore(
    (state) => state.activeOperationId,
  )
  const archiveReviewError = useMissionArchiveReviewStore((state) => state.error)
  const archiveTimeline = useMissionArchiveReviewStore((state) => state.timeline)
  const archiveReviewSession = useMissionArchiveReviewStore((state) => state.activeSession)
  const archiveReviewProgress = useMissionArchiveReviewStore((state) => state.progress)
  const archiveReviewRecoveryRequired = useMissionArchiveReviewStore(
    (state) => state.recoveryRequired,
  )
  const retainedArchiveSession = archiveReviewSession ?? archiveSession
  const archiveReadOnlyBoundaryActive = reviewSource === 'archive'
    || retainedArchiveSession !== null
    || archiveReviewRecoveryRequired !== 'none'
  const missions = useMissionReviewStore((state) => state.missions)
  const selectedMissionId = useMissionReviewStore((state) => state.selectedMissionId)
  const loadedSnapshot = useMissionReviewStore((state) => state.snapshot)
  // Docked Review has no mission selector, so ordinary live Review belongs to
  // the running mission. Evidence retained from an earlier mission is never
  // shown beside the live map, even while the running mission loads or fails to.
  // An open archive session keeps its own mission, named by its banner.
  const runningMission = liveDocked ? currentMission : null
  const runningMissionId = runningMission?.id ?? null
  const boundMission = reviewSource === 'live' ? runningMission : null
  const snapshot = boundMission !== null && loadedSnapshot?.mission.id !== boundMission.id
    ? null
    : loadedSnapshot
  const correctionAuthorizationActive = snapshot !== null
    && hasActiveMissionCorrectionAuthorization(snapshot)
  const loading = useMissionReviewStore((state) => state.loading)
  const refreshing = useMissionReviewStore((state) => state.refreshing)
  const error = useMissionReviewStore((state) => state.error)
  const includeTelemetry = useMissionReviewStore((state) => state.includeTelemetry)
  const auditLogTruncated = useMissionReviewStore((state) => state.auditLogTruncated)
  const gpxImports = useMissionReviewStore((state) => state.gpxImports)
  const replay = useMissionReviewStore((state) => state.replay)
  const searchOperations = useMissionReviewStore((state) => state.searchOperations)
  const queueTarget = useMapTargetStore((state) => state.queueTarget)
  const [activeTab, setActiveTab] = useState<ReviewTab>('mission-details')
  const [missionQuery, setMissionQuery] = useState('')
  const [markerQuery, setMarkerQuery] = useState('')
  const [markerType, setMarkerType] = useState<'all' | 'ipp_lkp' | 'clue' | 'hazard' | 'casualty'>('all')
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null)
  const [pathStatuses, setPathStatuses] = useState<Readonly<Record<string, PathOpenResult>>>({})
  const [archiveAttachments, setArchiveAttachments] = useState<
    readonly ArchiveReviewAttachmentReference[]
  >([])
  const [archiveAttachmentCursor, setArchiveAttachmentCursor] = useState<string | null>(null)
  const [archiveAttachmentTotal, setArchiveAttachmentTotal] = useState(0)
  const [archiveAttachmentLoading, setArchiveAttachmentLoading] = useState(false)
  const [archiveAttachmentError, setArchiveAttachmentError] = useState<string | null>(null)
  const [cleanupMission, setCleanupMission] = useState<Mission | null>(null)
  const [verificationArchive, setVerificationArchive] = useState<MissionArchiveInfo | null>(null)
  const preferredMissionIdRef = useRef<string | null>(selectedMissionId)
  const lastAutomaticLoadRef = useRef<{
    readonly controller: MissionReviewController
    readonly missionPhase: typeof missionPhase
    readonly runningMissionId: string | null
  } | null>(null)

  if (selectedMissionId !== null) {
    preferredMissionIdRef.current = selectedMissionId
  }

  const filteredMissions = useMemo(() => {
    const normalizedQuery = missionQuery.trim().toLowerCase()
    if (normalizedQuery === '') {
      return missions
    }

    return missions.filter((mission) =>
      `${mission.name} ${mission.status}`.toLowerCase().includes(normalizedQuery),
    )
  }, [missionQuery, missions])

  const filteredMarkers = useMemo(
    () =>
      snapshot === null
        ? []
        : filterMissionReviewMarkers(snapshot.markerRows, { query: markerQuery, type: markerType }),
    [markerQuery, markerType, snapshot],
  )

  const selectedMarker =
    filteredMarkers.find((marker) => marker.id === selectedMarkerId) ?? filteredMarkers[0] ?? null
  // An open result belongs to what was on screen when it was requested, so a
  // late reply never appears beside, or clears, that of another marker or tab.
  const pathView = JSON.stringify([
    reviewSource, activeTab,
    activeTab === 'marker-log' ? [selectedMarker?.id, selectedMarker?.attachmentPath] : null,
  ])
  const pathFeedback = pathStatuses[pathView]?.feedback ?? null
  const pathError = pathStatuses[pathView]?.error ?? null

  // Before paint, so an earlier mission's error or a "not loaded" line never flashes.
  useLayoutEffect(() => {
    if (!open || controller === null) {
      lastAutomaticLoadRef.current = null
      return
    }

    const lastAutomaticLoad = lastAutomaticLoadRef.current
    if (lastAutomaticLoad?.controller === controller
      && lastAutomaticLoad.missionPhase === missionPhase
      && lastAutomaticLoad.runningMissionId === runningMissionId) {
      return
    }
    lastAutomaticLoadRef.current = { controller, missionPhase, runningMissionId }
    if (reviewSource === 'live' && runningMissionId !== null) {
      void controller.load(runningMissionId, { only: true })
    } else {
      void controller.load(preferredMissionIdRef.current)
    }
  }, [controller, missionPhase, open, reviewSource, runningMissionId])

  // Leaving Review stops Replay work nobody is watching. Changing tab does not leave.
  useEffect(() => {
    if (!open || controller === null) return
    return () => controller.cancelRunningReplay()
  }, [controller, open])

  // Open results belong to the mission they were pressed on.
  const shownMissionId = snapshot?.mission.id ?? null
  const shownMissionIdRef = useRef(shownMissionId)
  useLayoutEffect(() => {
    shownMissionIdRef.current = shownMissionId
    setPathStatuses({})
  }, [shownMissionId])

  // Marker filters belong to the mission they were set for. Left on, they hide the
  // next mission's markers. Reloading or reopening the same mission keeps them.
  const filteredMissionIdRef = useRef(shownMissionId)
  useLayoutEffect(() => {
    if (shownMissionId === null || shownMissionId === filteredMissionIdRef.current) return
    filteredMissionIdRef.current = shownMissionId
    setMarkerQuery('')
    setMarkerType('all')
  }, [shownMissionId])

  useEffect(() => {
    if (!open || archiveReviewController === null || docked) {
      return
    }

    void archiveReviewController.refreshTimeline()
  }, [archiveReviewController, docked, open])

  useEffect(() => {
    setSelectedMarkerId((current) =>
      current !== null && filteredMarkers.some((marker) => marker.id === current)
        ? current
        : (filteredMarkers[0]?.id ?? null),
    )
  }, [filteredMarkers])

  useEffect(() => {
    if (!open || reviewSource !== 'archive' || controller === null) {
      setArchiveAttachments([])
      setArchiveAttachmentCursor(null)
      setArchiveAttachmentTotal(0)
      setArchiveAttachmentError(null)
      return
    }
    let cancelled = false
    setArchiveAttachmentLoading(true)
    setArchiveAttachmentError(null)
    void controller.listArchiveAttachmentPage({ cursor: null, limit: 25 })
      .then((page) => {
        if (cancelled) return
        setArchiveAttachments(page.entries)
        setArchiveAttachmentCursor(page.nextCursor)
        setArchiveAttachmentTotal(page.totalCount)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setArchiveAttachmentError(toErrorMessage(cause))
      })
      .finally(() => {
        if (!cancelled) setArchiveAttachmentLoading(false)
      })
    return () => { cancelled = true }
  }, [archiveSession?.sessionId, controller, open, reviewSource])

  return (
    <>
    <WorkspaceOverlay
      labelledBy={MISSION_REVIEW_WORKSPACE_TITLE_ID}
      open={open}
      onClose={() => void handleWorkspaceClose()}
      maxWidth={docked ? 'max-w-xl' : 'max-w-7xl'}
      docked={docked}
    >
      <WorkspaceHeader
        subtitle="Mission Review"
        titleId={MISSION_REVIEW_WORKSPACE_TITLE_ID}
        title="Review and replay"
        onClose={() => void handleWorkspaceClose()}
        actions={
          <button
            className={reviewActionClass}
            data-testid="mission-review-refresh"
            disabled={controller === null || refreshing}
            onClick={() => {
              if (controller === null) return
              void Promise.all([
                controller.refreshSelectedMission(),
                archiveReviewController?.refreshTimeline() ?? Promise.resolve(),
                ...useReviewFailureStore.getState().failures
                  .filter((failure) => failure.kind === 'mission-panel')
                  .map((failure) => refreshMissionPanel(failure.missionName)),
              ])
            }}
            type="button"
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />

      {retainedArchiveSession !== null || archiveReviewRecoveryRequired !== 'none' ? (
        <Suspense fallback={<p role="status">Read-only archive session retained. Loading archive status…</p>}>
        <MissionArchiveReviewBanner
          closing={archiveReviewPhase === 'closing'}
          error={archiveReviewError}
          onCloseArchiveReview={closeArchiveReview}
          recoveryRequired={archiveReviewRecoveryRequired}
          session={retainedArchiveSession}
        />
        </Suspense>
      ) : null}

      <ReviewFailureNotice />

      <div
        className={`grid flex-1 overflow-hidden ${
          docked ? '' : 'lg:grid-cols-[minmax(18rem,0.8fr)_minmax(0,2fr)]'
        }`}
      >
          {/*
            Docked Review is scoped to the live mission, so the mission selector
            is hidden to keep the narrow panel usable (DON-176). Loading and
            Refresh are bound to the running mission above. Full-screen modal Review
            (no live mission) keeps the selector for cross-mission audit.
          */}
          {/* Scrolls by itself: a grid that hides its overflow cut the archive advice off on a short screen [DON-529]. */}
          <aside className={`min-h-0 overflow-y-auto border-r border-stone-800 px-5 py-5 ${docked ? 'hidden' : ''}`}>
            <div className="rounded-2xl border border-stone-800 bg-stone-900/30 p-4">
              <p className={reviewHeadingClass}>
                Mission Selector
              </p>
              <input
                className="mt-3 w-full rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100 placeholder:text-stone-700 outline-none focus:border-amber-500/50"
                data-testid="mission-review-mission-search"
                onChange={(event) => setMissionQuery(event.target.value)}
                placeholder="Search missions..."
                value={missionQuery}
              />
              <div className="mt-3 max-h-[42rem] space-y-2 overflow-y-auto" data-testid="mission-review-mission-list">
                {filteredMissions.map((mission) => {
                  const selected = mission.id === selectedMissionId
                  return (
                    <button
                      className={`block w-full rounded-xl border px-3 py-3 text-left ${
                        selected
                          ? getMissionReviewSelectionClassName(true)
                          : 'border-stone-800 bg-stone-950/40 hover:border-stone-700'
                      }`}
                      data-testid={`mission-review-select-${mission.id}`}
                      key={mission.id}
                      onClick={() => void controller?.selectMission(mission.id)}
                      type="button"
                    >
                      <p className="truncate font-semibold text-stone-100">{mission.name}</p>
                      <p className="mt-1 text-[10px] font-bold uppercase tracking-wider text-stone-400">
                        {mission.status}
                      </p>
                      <p className="mt-1 font-mono text-[11px] text-stone-400">
                        {new Date(mission.start_time).toLocaleString('en-IE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}
                      </p>
                    </button>
                  )
                })}
                {filteredMissions.length === 0 ? (
                  <EmptyState message="No missions match the current filter." />
                ) : null}
              </div>
            </div>
            <div className="mt-4">
              <Suspense fallback={<p role="status">Loading Saved Archives…</p>}>
              <MissionArchiveReviewControl
                supported={window.sartrackerElectron?.archiveReview.supported !== false}
                activeSession={archiveReviewSession ?? archiveSession}
                error={archiveReviewError}
                onCloseArchiveReview={closeArchiveReview}
                onOpenArchive={async (input) => {
                  if (archiveReviewController === null) {
                    throw new Error('Archive Review is unavailable in this runtime.')
                  }
                  await archiveReviewController.openArchive(input)
                }}
                onRequestVerification={setVerificationArchive}
                onRequestCleanup={setCleanupMission}
                onRestoreForCorrection={async (input) => {
                  if (archiveReviewController === null) {
                    throw new Error('Archive correction restore is unavailable.')
                  }
                  const restoredMissionName = archiveTimeline
                    .find((entry) => entry.mission.id === retainedArchiveSession?.missionId)?.mission.name
                    ?? 'the archived mission'
                  try {
                    await archiveReviewController.restoreForCorrection(input)
                  } finally {
                    // Refresh both even when the correction committed but
                    // leaves a durable custody-recovery blocker visible.
                    await refreshMissionPanel(restoredMissionName)
                    if (controller !== null) {
                      await controller.refreshSelectedMission().catch(() => undefined)
                    }
                  }
                }}
                phase={archiveReviewPhase}
                progress={archiveReviewProgress}
                recoveryRequired={archiveReviewRecoveryRequired}
                timeline={archiveTimeline}
              />
              </Suspense>
            </div>
          </aside>

          {/* On a small screen the docked section scrolls as one, so a failure notice cannot squeeze the form out [DON-529]. */}
          <section className={`flex min-h-0 min-w-0 flex-col px-6 py-5 ${docked ? 'sar-review-docked-content' : ''}`}>
            {docked ? (
              <p
                className="-mx-6 -mt-5 mb-5 shrink-0 border-b border-amber-400/40 bg-amber-400/10 px-6 py-2 text-[12px] font-semibold text-amber-100"
                data-testid="mission-review-docked-readonly-note"
                role="status"
              >
                Replay is read-only and does not change the live map. Search Operations records only
                explicit coordinator evidence — close Review or press Esc to return full width.
              </p>
            ) : null}
            {/* Wraps, so a docked Review narrowed for the map keeps every tab reachable (DON-368). */}
            <div className="flex flex-wrap items-center gap-2 border-b border-stone-800 pb-3">
              <TabButton
                active={activeTab === 'mission-details'}
                label="Mission Details"
                onClick={() => setActiveTab('mission-details')}
              />
              <TabButton
                active={activeTab === 'replay'}
                label="Replay"
                onClick={() => setActiveTab('replay')}
              />
              <TabButton
                active={activeTab === 'search-operations'}
                label="Search Passes"
                onClick={() => setActiveTab('search-operations')}
              />
              <TabButton
                active={activeTab === 'marker-log'}
                label="Marker Log"
                onClick={() => setActiveTab('marker-log')}
              />
              <TabButton
                active={activeTab === 'layer-console'}
                label="Layer Console"
                onClick={() => setActiveTab('layer-console')}
              />
            </div>

            {snapshot?.lostHistory === undefined ? null : <LostHistoryWarning lostHistory={snapshot.lostHistory} />}
            <div className="min-h-0 flex-1 overflow-y-auto pt-5" data-testid="mission-review-workspace">
              {(loading || refreshing) && snapshot === null ? <EmptyState message="Loading mission review…" /> : null}
              {error !== null && snapshot === null ? <EmptyState message={error} testId="mission-review-error" /> : null}
              {!loading && !refreshing && error === null && snapshot === null ? (
                boundMission === null
                  ? <EmptyState message="No missions are available for review." />
                  : (
                    <EmptyState
                      message={`Review has not loaded the running mission, ${boundMission.name}. No other mission is shown here. Press Refresh to try again.`}
                      testId="mission-review-running-mission-missing"
                    />
                  )
              ) : null}

              {snapshot !== null ? (
                <>
                  {error !== null ? (
                    <p className="mb-4 rounded-xl border border-amber-400/40 bg-amber-400/10 p-4 text-sm text-amber-100" data-testid="mission-review-stale-warning" role="alert">
                      Review update failed: {error}. Showing retained evidence. Evidence entry is disabled until Refresh succeeds; bounded search and paging remain available.
                    </p>
                  ) : null}
                  {gpxImports.hasMore || gpxImports.pageNumber > 1 ? (
                    <section
                      className="mb-4 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3"
                      data-testid="mission-review-gpx-pagination"
                    >
                      <p className="text-xs font-semibold text-amber-100">
                        Layer Console and GPX totals show bounded page {gpxImports.pageNumber} ({gpxImports.visibleCount} track{gpxImports.visibleCount === 1 ? '' : 's'}).
                        {gpxImports.hasMore ? ' More imported evidence is available.' : ' This is the final page.'}
                      </p>
                      <div className="mt-2 flex gap-2">
                        {gpxImports.pageNumber > 1 ? (
                          <button
                            className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-100 disabled:opacity-50"
                            disabled={controller === null || gpxImports.loading}
                            onClick={() => void controller?.returnToFirstGpxImports()}
                            type="button"
                          >
                            Return to First Page
                          </button>
                        ) : null}
                        {gpxImports.hasMore ? (
                          <button
                            className="rounded-lg border border-amber-300/60 bg-amber-300/10 px-3 py-2 text-xs font-semibold text-amber-100 disabled:opacity-50"
                            data-testid="mission-review-gpx-next-page"
                            disabled={controller === null || gpxImports.loading}
                            onClick={() => void controller?.loadNextGpxImports()}
                            type="button"
                          >
                            {gpxImports.loading ? 'Loading…' : 'Show Next GPX Page'}
                          </button>
                        ) : null}
                      </div>
                    </section>
                  ) : null}
                  {activeTab === 'mission-details' && reviewSource === 'live' && snapshot.mission.status === 'finished'
                    && !archiveReadOnlyBoundaryActive ? (
                    <Suspense fallback={<p role="status">Loading breadcrumb corrections…</p>}>
                      <ReviewBreadcrumbRemovals
                        key={`breadcrumbs:${snapshot.mission.id}`}
                        mission={snapshot.mission}
                        onChanged={() => void controller?.refreshSelectedMission()}
                      />
                    </Suspense>
                  ) : null}
                  {activeTab === 'mission-details' ? (
                  <MissionDetailsTab
                    auditLogTruncated={auditLogTruncated}
                    compact={docked}
                    events={snapshot.eventRows}
                    includeTelemetry={includeTelemetry}
                    allowOpenPaths={!archiveReadOnlyBoundaryActive}
                    onOpenPath={(path) => void handleOpenPath(path)}
                    onToggleTelemetry={(next) => void controller?.setIncludeTelemetry(next)}
                    pathError={pathError}
                    pathFeedback={pathFeedback}
                    summary={snapshot.summary}
                    gpxPage={gpxImports}
                  />
                ) : activeTab === 'replay' ? (
                  <Suspense fallback={<EmptyState message="Loading Replay workspace…" />}>
                    <MissionReplayTab
                      controller={controller}
                      key={snapshot.mission.id}
                      missionEndTime={snapshot.finishKnownAt ?? snapshot.mission.finish_time ?? new Date().toISOString()}
                      replay={replay}
                    />
                  </Suspense>
                ) : activeTab === 'search-operations' ? (
                  <Suspense fallback={<EmptyState message="Loading search operations…" />}>
                    <SearchOperationsTab
                      controller={controller}
                      hideMutationControls={archiveReadOnlyBoundaryActive}
                      key={snapshot.mission.id}
                      mission={snapshot.mission}
                      operations={searchOperations}
                      readOnly={archiveReadOnlyBoundaryActive
                        || (snapshot.mission.status === 'finished' && !correctionAuthorizationActive)
                        || snapshot.mission.status === 'finalized'}
                      reviewBusy={loading || refreshing}
                      writeBlocked={error !== null || Object.values(searchOperations.pages).some((page) => Boolean(page.error))}
                    />
                  </Suspense>
                ) : activeTab === 'marker-log' ? (
                  <>
                    <MarkerLogTab
                      compact={docked}
                      markerQuery={markerQuery}
                      markerType={markerType}
                      markers={filteredMarkers}
                      onMarkerQueryChange={setMarkerQuery}
                      onMarkerTypeChange={setMarkerType}
                      onOpenPath={(path) => void handleOpenPath(path, selectedMarker === null ? null : {
                        referenceKind: 'marker',
                        referenceId: selectedMarker.id,
                      })}
                      onSelectMarker={setSelectedMarkerId}
                      pathError={pathError}
                      pathFeedback={pathFeedback}
                      zoomBlockedReason={boundMission === null
                        ? `Zoom is off. ${snapshot.mission.name} is not the mission running now, and Zoom moves the live map.`
                        : null}
                      onZoomMarker={() => {
                        if (
                          boundMission === null ||
                          selectedMarker === null ||
                          !isValidWgs84(selectedMarker.lat, selectedMarker.lon)
                        ) {
                          return
                        }
                        queueTarget(selectedMarker.lat, selectedMarker.lon, selectedMarker.name)
                      }}
                      selectedMarker={selectedMarker}
                    />
                    {reviewSource === 'archive' ? (
                      <ArchivedAttachmentLedger
                        entries={archiveAttachments}
                        error={archiveAttachmentError}
                        hasMore={archiveAttachmentCursor !== null}
                        loading={archiveAttachmentLoading}
                        onLoadMore={() => void loadNextArchiveAttachments()}
                        onOpen={(entry) => void handleOpenPath(entry.attachmentPath, entry, archivedAttachmentView(entry))}
                        resultFor={(entry) => pathStatuses[archivedAttachmentView(entry)]}
                        totalCount={archiveAttachmentTotal}
                      />
                    ) : null}
                  </>
                ) : (
                  <LayerConsoleTab layerRoot={snapshot.layerRoot} />
                )}
                </>
              ) : null}
            </div>
          </section>
        </div>
    </WorkspaceOverlay>
    {cleanupMission !== null ? (
      <Suspense fallback={<p role="status">Loading live-store archival controls…</p>}>
        <MissionArchiveCleanupDialog
          key={cleanupMission.id}
          cancelOperation={async (operationId) => {
            if (governanceController === null) {
              throw new Error('Mission live-store archival cancellation is unavailable.')
            }
            return governanceController.cancelGovernanceArchiveOperation(operationId)
          }}
          loadState={async (missionId) => {
            if (governanceController === null) {
              throw new Error('Mission live-store archival is unavailable.')
            }
            return governanceController.readGovernanceCleanupState(missionId)
          }}
          mission={cleanupMission}
          onClose={() => setCleanupMission(null)}
          onCompleted={async () => {
            if (archiveReviewController === null || controller === null) {
              throw new Error('Saved-mission Review refresh is unavailable.')
            }
            await Promise.all([
              archiveReviewController.refreshTimeline(),
              controller.refreshSelectedMission(),
            ])
          }}
          resumeCleanup={async (input: ResumeMissionCleanupInput) => {
            if (governanceController === null) {
              throw new Error('Mission live-store archival recovery is unavailable.')
            }
            const result: MissionCleanupResult = await governanceController.resumeGovernanceCleanup(input)
            return result
          }}
          startCleanup={async (input) => {
            if (governanceController === null) {
              throw new Error('Mission live-store archival is unavailable.')
            }
            return governanceController.startGovernanceCleanup(input)
          }}
          subscribeProgress={(listener) =>
            window.sartrackerElectron?.onMissionArchiveProgress?.(listener)
              ?? (() => undefined)}
        />
      </Suspense>
    ) : null}
    {verificationArchive !== null ? (
      <Suspense fallback={<p role="status">Loading archive verification controls…</p>}>
        <MissionArchiveVerificationDialog
          archive={verificationArchive}
          cancelOperation={async (operationId) => {
            if (archiveReviewController === null) {
              throw new Error('Archive verification cancellation is unavailable.')
            }
            return archiveReviewController.cancelArchiveVerification(operationId)
          }}
          onClose={async (requiresTimelineRefresh) => {
            if (requiresTimelineRefresh) {
              if (archiveReviewController === null) {
                throw new Error('Saved-mission archive refresh is unavailable.')
              }
              const published = await archiveReviewController.refreshTimeline()
              if (!published) {
                throw new Error('Saved-mission archive refresh was superseded.')
              }
            }
            setVerificationArchive(null)
          }}
          onVerified={async () => {
            if (archiveReviewController === null || controller === null) {
              throw new Error('Saved-mission Review refresh is unavailable.')
            }
            await Promise.all([
              archiveReviewController.refreshTimeline(),
              controller.refreshSelectedMission(),
            ])
          }}
          subscribeProgress={(listener) =>
            window.sartrackerElectron?.onMissionArchiveProgress?.(listener)
              ?? (() => undefined)}
          verify={async (input) => {
            if (archiveReviewController === null) {
              throw new Error('Archive verification is unavailable.')
            }
            return archiveReviewController.verifyArchive(input)
          }}
        />
      </Suspense>
    ) : null}
    </>
  )

  /**
   * Re-reads the Mission panel's status after an archive restore. A failure is
   * reported as its own problem, because the restore itself may have been saved. The
   * governance runtime clears that report on its next successful read.
   */
  async function refreshMissionPanel(missionName: string): Promise<void> {
    try {
      if (governanceController === null) throw new Error('Mission controls are unavailable.')
      await governanceController.refreshGovernanceMission()
    } catch (error) {
      useReviewFailureStore.getState().reportFailure({
        key: MISSION_PANEL_FAILURE_KEY,
        kind: 'mission-panel',
        missionName,
        reason: error instanceof Error ? error.message : 'The mission status could not be read.',
        details: [],
      })
    }
  }

  /** Ties an archived opening to its own evidence reference, whichever marker is selected. */
  function archivedAttachmentView(entry: ArchiveReviewAttachmentReference): string {
    return JSON.stringify([
      'archived-attachment', archiveSession?.sessionId,
      entry.attachmentPath, entry.referenceKind, entry.referenceId,
    ])
  }

  async function handleOpenPath(path: string | null, reference: {
    readonly referenceKind: string
    readonly referenceId: string
  } | null = null, view = pathView): Promise<void> {
    const openedFromMissionId = shownMissionId
    /** Records this attempt's result against the view that requested it, while its mission is still shown. */
    const showResult = (result: PathOpenResult): void => {
      if (shownMissionIdRef.current !== openedFromMissionId) return
      setPathStatuses((statuses) => ({ ...statuses, [view]: result }))
    }
    if (path === null) {
      showResult({ feedback: null, error: 'No path is available for this item yet.' })
      return
    }
    const openedFromMissionName = snapshot?.mission.name ?? 'an unnamed mission'
    // Different attachments can share a file name, so the evidence reference tells them apart.
    const evidenceReference = reference === null ? null : `${reference.referenceKind} ${reference.referenceId}`
    const failureKey = JSON.stringify(['file', reviewSource, openedFromMissionId, path, evidenceReference])

    let feedback: string
    try {
      if (retainedArchiveSession !== null && reviewSource !== 'archive') {
        throw new Error('Archive Review cleanup must complete before opening evidence paths.')
      }
      if (reviewSource === 'archive') {
        if (controller === null || reference === null) {
          throw new Error('Archived attachments open only through retained marker evidence.')
        }
        await controller.openAttachment({
          attachmentPath: path,
          referenceKind: reference.referenceKind,
          referenceId: reference.referenceId,
        })
        feedback = 'Archived attachment sent.'
      } else if (reference !== null) {
        if (snapshot === null) throw new Error('Refresh Review and try again.')
        const viewingCopy = await openReviewedMarkerAttachment({
          missionId: snapshot.mission.id,
          markerId: reference.referenceId,
          attachmentPath: path,
        })
        feedback = viewingCopy === null
          ? `Opened ${path}`
          : 'Viewing copy sent to your default app. Changes made there are not saved to the mission.'
        if (viewingCopy !== null && viewingCopy.retainedFolder !== null) {
          feedback += ` Files left from earlier viewing are still on this laptop in ${viewingCopy.retainedFolder}. Close the other app, move anything you need out of that folder, then delete the rest.`
        }
      } else {
        await openExternalPath(path)
        feedback = `Opened ${path}`
      }
      useReviewFailureStore.getState().clearFailure(failureKey)
      showResult({ feedback, error: null })
    } catch (error) {
      const reason = toErrorMessage(error)
      // The line beside the button shows only while this view does; the notice always shows.
      useReviewFailureStore.getState().reportFailure({
        key: failureKey,
        kind: 'file',
        missionName: openedFromMissionName,
        reason,
        details: [`File: ${path}`, ...(evidenceReference === null ? [] : [`Attached to: ${evidenceReference}`])],
      })
      showResult({ feedback: null, error: reason })
    }
  }

  async function loadNextArchiveAttachments(): Promise<void> {
    if (controller === null || reviewSource !== 'archive'
      || archiveAttachmentCursor === null || archiveAttachmentLoading) return
    setArchiveAttachmentLoading(true)
    setArchiveAttachmentError(null)
    try {
      const page = await controller.listArchiveAttachmentPage({
        cursor: archiveAttachmentCursor,
        limit: 25,
      })
      setArchiveAttachments((current) => [...current, ...page.entries])
      setArchiveAttachmentCursor(page.nextCursor)
      setArchiveAttachmentTotal(page.totalCount)
    } catch (cause) {
      setArchiveAttachmentError(toErrorMessage(cause))
    } finally {
      setArchiveAttachmentLoading(false)
    }
  }

  async function closeArchiveReview(): Promise<void> {
    if (archiveReviewController === null) {
      throw new Error('Archive Review close is unavailable.')
    }
    await archiveReviewController.closeArchiveReview()
  }

  async function handleWorkspaceClose(): Promise<void> {
    if ((reviewSource === 'archive' && archiveSession !== null)
      || archiveReviewSession !== null
      || archiveReviewOperationId !== null
      || archiveReviewRecoveryRequired !== 'none') {
      try {
        await closeArchiveReview()
      } catch {
        return
      }
    }
    closeWorkspace()
  }
}

function MissionDetailsTab(props: {
  readonly summary: MissionReviewSummary
  readonly gpxPage: { readonly visibleCount: number; readonly hasMore: boolean; readonly pageNumber: number }
  readonly events: readonly MissionReviewEventRow[]
  readonly includeTelemetry: boolean
  readonly auditLogTruncated: boolean
  readonly compact: boolean
  readonly allowOpenPaths: boolean
  readonly onToggleTelemetry: (includeTelemetry: boolean) => void
  readonly onOpenPath: (path: string | null) => void
  readonly pathFeedback: string | null
  readonly pathError: string | null
}) {
  return (
    <div className="space-y-5">
      <div className={`grid gap-3 ${props.compact ? 'grid-cols-2' : 'sm:grid-cols-2 xl:grid-cols-4'}`}>
        <SummaryCard label="Status" value={props.summary.missionStatus} />
        <SummaryCard label="Markers" value={String(props.summary.markerCount)} />
        <SummaryCard label="Devices" value={String(props.summary.trackingDeviceCount)} />
        <SummaryCard label="Breadcrumbs" value={String(props.summary.breadcrumbCount)} />
        <SummaryCard
          label="GPX Imports"
          value={`${props.gpxPage.visibleCount}${props.gpxPage.hasMore ? '+' : ''} shown`}
        />
      </div>

      <div className={`grid gap-5 ${props.compact ? '' : 'lg:grid-cols-[minmax(0,1.2fr)_minmax(22rem,0.8fr)]'}`}>
        <section className={reviewSectionClass}>
          <h3 className={reviewHeadingClass}>
            Mission Details
          </h3>
          <dl className="mt-4 grid gap-3 text-sm text-stone-300 sm:grid-cols-2">
            <DetailRow label="Mission Name" value={props.summary.missionName} />
            <DetailRow label="Started" value={props.summary.startedAtDisplay} />
            <DetailRow label="Finished" value={props.summary.finishedAtDisplay} />
            <DetailRow label="Paused Time" value={props.summary.pausedDurationDisplay} />
            {props.allowOpenPaths ? (
              <>
                <DetailRow label="Database Path" value={props.summary.databasePath} />
                <DetailRow label="Backup Path" value={props.summary.backupPath} />
              </>
            ) : null}
            <DetailRow label="Layer Count" value={String(props.summary.layerCount)} />
            <DetailRow label="Feature Count" value={String(props.summary.featureCount)} />
            <DetailRow label="Drawing Count" value={String(props.summary.drawingCount)} />
            <DetailRow
              label="GPX Imports"
              value={`${props.gpxPage.visibleCount}${props.gpxPage.hasMore ? '+' : ''} on page ${props.gpxPage.pageNumber}`}
            />
            <DetailRow label="Event Count" value={String(props.summary.eventCount)} />
          </dl>
          <div className="mt-4 rounded-xl border border-stone-800 bg-stone-950/40 p-4">
            <p className={reviewLabelClass}>Notes</p>
            <p className={reviewDescriptionClass}>{props.summary.noteSummary}</p>
          </div>
        </section>

        <section className={reviewSectionClass}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className={reviewHeadingClass}>
              Audit Log
            </h3>
            <label
              className="flex cursor-pointer items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-stone-400"
              data-testid="mission-review-telemetry-toggle"
            >
              <input
                checked={props.includeTelemetry}
                className="h-3.5 w-3.5 accent-amber-500"
                onChange={(event) => props.onToggleTelemetry(event.target.checked)}
                type="checkbox"
              />
              Show every position update
            </label>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-stone-400">
            {props.includeTelemetry
              ? 'Showing everything, including every position update from each device.'
              : 'Showing what people did only. Individual position updates are hidden.'}
          </p>
          {props.auditLogTruncated ? (
            <p
              className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200"
              data-testid="mission-review-audit-truncated"
            >
              Showing the most recent events only. Older events are not displayed.
            </p>
          ) : null}
          <div className="mt-4 max-h-[38rem] space-y-3 overflow-y-auto" data-testid="mission-review-event-log">
            {props.events.map((event) => (
              <div className="rounded-xl border border-stone-800 bg-stone-950/30 p-4" key={event.id}>
                <div className={reviewHeaderClass}>
                  <div>
                    <p className="font-semibold text-stone-100">{event.title}</p>
                    <p className="mt-1 text-xs text-stone-400">{event.timestampDisplay}</p>
                  </div>
                  <span className="rounded-full border border-stone-700 px-2 py-1 text-[10px] uppercase tracking-wider text-stone-400">
                    {event.eventType}
                  </span>
                </div>
                <p className={reviewDescriptionClass}>{event.description}</p>
                <div className="mt-3 flex gap-2">
                  {props.allowOpenPaths && resolveEventPath(event) !== null ? (
                    <button
                      className="rounded-lg border border-stone-700 bg-stone-900 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-stone-300"
                      data-testid={`mission-review-open-path-${event.id}`}
                      onClick={() => props.onOpenPath(resolveEventPath(event))}
                      type="button"
                    >
                      Open Path
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          <PathStatus error={props.pathError} feedback={props.pathFeedback} />
        </section>
      </div>
    </div>
  )
}

function MarkerLogTab(props: {
  readonly markers: readonly MissionReviewMarkerRow[]
  readonly selectedMarker: MissionReviewMarkerRow | null
  readonly markerQuery: string
  readonly markerType: 'all' | 'ipp_lkp' | 'clue' | 'hazard' | 'casualty'
  readonly compact: boolean
  readonly onMarkerQueryChange: (value: string) => void
  readonly onMarkerTypeChange: (value: 'all' | 'ipp_lkp' | 'clue' | 'hazard' | 'casualty') => void
  readonly onSelectMarker: (markerId: string) => void
  readonly onZoomMarker: () => void
  /** Why Zoom is off, or null when this is the running mission. */
  readonly zoomBlockedReason: string | null
  readonly onOpenPath: (path: string | null) => void
  readonly pathFeedback: string | null
  readonly pathError: string | null
}) {
  const selectedMarker = props.selectedMarker

  return (
    <div className={`grid grid-cols-1 gap-5 ${props.compact ? '' : 'lg:grid-cols-[minmax(0,1.2fr)_minmax(22rem,0.8fr)]'}`}>
      <section className={reviewSectionClass}>
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_10rem]">
          <input
            className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100 placeholder:text-stone-700 outline-none focus:border-amber-500/50"
            data-testid="mission-review-marker-search"
            onChange={(event) => props.onMarkerQueryChange(event.target.value)}
            placeholder="Search marker log..."
            value={props.markerQuery}
          />
          <select
            className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100 outline-none focus:border-amber-500/50"
            data-testid="mission-review-marker-type-filter"
            onChange={(event) =>
              props.onMarkerTypeChange(
                event.target.value as 'all' | 'ipp_lkp' | 'clue' | 'hazard' | 'casualty',
              )
            }
            value={props.markerType}
          >
            <option value="all">All types</option>
            <option value="ipp_lkp">IPP / LKP</option>
            <option value="clue">Clues</option>
            <option value="hazard">Hazards</option>
            <option value="casualty">Casualties</option>
          </select>
        </div>

        <div className="mt-4 overflow-x-auto rounded-2xl border border-stone-800 bg-stone-950/20">
          <div className="grid min-w-[32rem] grid-cols-[6rem_minmax(0,1fr)_9rem_9rem] border-b border-stone-800 px-4 py-3 text-[11px] font-bold uppercase tracking-wider text-stone-400">
            <span>Type</span>
            <span>Name</span>
            <span>Created</span>
            <span>Updated</span>
          </div>
          <div className="max-h-[34rem] min-w-[32rem] overflow-y-auto" data-testid="mission-review-marker-log">
            {props.markers.map((marker) => (
              <button
                className={`grid w-full grid-cols-[6rem_minmax(0,1fr)_9rem_9rem] border-b border-stone-800/70 px-4 py-3 text-left text-sm ${
                  props.selectedMarker?.id === marker.id
                    ? getMissionReviewSelectionClassName(true)
                    : 'bg-transparent'
                }`}
                data-testid={`mission-review-marker-${marker.id}`}
                key={marker.id}
                onClick={() => props.onSelectMarker(marker.id)}
                type="button"
              >
                <span className="font-semibold uppercase text-stone-300">{marker.type}</span>
                <span className="truncate text-stone-100">{marker.name}</span>
                <span className="font-mono text-xs text-stone-400">{marker.createdAtDisplay}</span>
                <span className="font-mono text-xs text-stone-400">{marker.updatedAtDisplay}</span>
              </button>
            ))}
            {props.markers.length === 0 ? <EmptyState message="No markers match the current filter." /> : null}
          </div>
        </div>
      </section>

      <aside className={reviewSectionClass} data-testid="mission-review-marker-detail">
        {selectedMarker === null ? (
          <EmptyState message="Select a marker to inspect it." />
        ) : (
          <>
            <div className={reviewHeaderClass}>
              <div>
                <p className={reviewLabelClass}>
                  Selected Marker
                </p>
                <h3 className="mt-1 text-xl font-semibold text-stone-100">
                  {selectedMarker.name}
                </h3>
                <p className="mt-1 text-xs uppercase tracking-wider text-stone-400">
                  {selectedMarker.type}
                </p>
              </div>
              <button
                aria-describedby={props.zoomBlockedReason === null ? undefined : 'mission-review-zoom-blocked'}
                className={reviewActionClass}
                data-testid="mission-review-marker-zoom"
                disabled={props.zoomBlockedReason !== null}
                onClick={props.onZoomMarker}
                type="button"
              >
                Zoom
              </button>
            </div>
            {props.zoomBlockedReason === null ? null : (
              <p className="mt-2 text-xs text-stone-300" data-testid="mission-review-zoom-blocked" id="mission-review-zoom-blocked">
                {props.zoomBlockedReason}
              </p>
            )}

            <p className="mt-4 text-sm leading-relaxed text-stone-300">
              {selectedMarker.description}
            </p>

            <dl className="mt-4 space-y-2 text-sm text-stone-300">
              {selectedMarker.detailRows.map((row) => (
                <div className="flex items-start justify-between gap-4" key={row.label}>
                  <dt className="text-stone-400">{row.label}</dt>
                  <dd className="text-right font-mono text-stone-200">{row.value}</dd>
                </div>
              ))}
            </dl>

            <div className="mt-4 flex gap-3">
              <button
                className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs font-semibold text-stone-200"
                data-testid="mission-review-marker-open-attachment"
                disabled={selectedMarker.attachmentPath === null}
                onClick={() => props.onOpenPath(selectedMarker.attachmentPath)}
                type="button"
              >
                Open Attachment
              </button>
            </div>
            <PathStatus error={props.pathError} feedback={props.pathFeedback} />

            <div className="mt-5 rounded-2xl border border-stone-800 bg-stone-950/30 p-4">
              <p className={reviewLabelClass}>
                Marker History
              </p>
              <div className="mt-3 space-y-3" data-testid="mission-review-marker-history">
                {selectedMarker.historyRows.length === 0 ? (
                  <p className="text-sm text-stone-400">No marker history recorded.</p>
                ) : (
                  selectedMarker.historyRows.map((event) => (
                    <div className="rounded-xl border border-stone-800 bg-stone-950/40 p-3" key={event.id}>
                      <div className={reviewHeaderClass}>
                        <p className="font-semibold text-stone-100">{event.title}</p>
                        <span className="font-mono text-[11px] text-stone-400">
                          {event.timestampDisplay}
                        </span>
                      </div>
                      <p className={reviewDescriptionClass}>
                        {event.description}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  )
}

/** Lists every paged archive attachment reference, including retired and prior versions. */
function ArchivedAttachmentLedger(props: {
  readonly entries: readonly ArchiveReviewAttachmentReference[]
  readonly error: string | null
  readonly hasMore: boolean
  readonly loading: boolean
  readonly onLoadMore: () => void
  readonly onOpen: (entry: ArchiveReviewAttachmentReference) => void
  readonly resultFor: (entry: ArchiveReviewAttachmentReference) => PathOpenResult | undefined
  readonly totalCount: number
}) {
  return (
    <section
      className="mt-4 rounded-2xl border border-sky-400/30 bg-sky-400/5 p-4"
      data-testid="mission-review-archived-attachment-ledger"
    >
      <div className={reviewHeaderClass}>
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-sky-200">
            Archived Attachment History
          </p>
          <p className="mt-1 text-sm text-stone-300">
            Current, retired, replaced and audit-linked files remain available by their exact evidence reference.
          </p>
        </div>
        <span className="font-mono text-xs text-stone-400">{props.totalCount}</span>
      </div>
      {props.error !== null ? (
        <p className="mt-3 text-sm text-amber-200" role="alert">{props.error}</p>
      ) : null}
      {props.entries.length === 0 && !props.loading ? (
        <p className="mt-3 text-sm text-stone-400">No archived attachments were recorded.</p>
      ) : (
        <div className="mt-3 space-y-2">
          {props.entries.map((entry) => (
            <div key={`${entry.attachmentPath}\u0000${entry.referenceKind}\u0000${entry.referenceId}`}>
              <button
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-stone-700 bg-stone-900/60 px-3 py-3 text-left text-sm text-stone-100 disabled:opacity-50"
                data-testid={`mission-review-archived-attachment-${entry.referenceId.replace(/[^A-Za-z0-9_-]/gu, '-')}`}
                disabled={props.loading}
                onClick={() => props.onOpen(entry)}
                type="button"
              >
                <span className="break-all font-medium">{entry.attachmentPath}</span>
                <span className="shrink-0 font-mono text-[11px] text-stone-400">
                  {entry.referenceKind.replaceAll('_', ' ')}
                </span>
              </button>
              <PathStatus
                error={props.resultFor(entry)?.error ?? null}
                feedback={props.resultFor(entry)?.feedback ?? null}
              />
            </div>
          ))}
        </div>
      )}
      {props.hasMore ? (
        <button
          className="mt-3 rounded-lg border border-sky-300/50 bg-sky-300/10 px-3 py-2 text-xs font-semibold text-sky-100 disabled:opacity-50"
          data-testid="mission-review-archived-attachment-next-page"
          disabled={props.loading}
          onClick={props.onLoadMore}
          type="button"
        >
          {props.loading ? 'Loading…' : 'Show More Archived Attachments'}
        </button>
      ) : null}
    </section>
  )
}

function LayerConsoleTab(props: {
  readonly layerRoot: MissionReviewSnapshot['layerRoot']
}) {
  return (
    <div className="space-y-4">
      <div className={reviewSectionClass}>
        <p className={reviewHeadingClass}>
          Layer Console Summary
        </p>
        <p className="mt-2 text-sm leading-relaxed text-stone-400">
          Layer visibility and ordering remain single-sourced through the live Layer Workspace in the
          main shell. This review tab mirrors the current grouped catalog for audit and count review.
        </p>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        {props.layerRoot.children.map((group) => (
          <section className={reviewSectionClass} key={group.id}>
            <div className="flex items-center justify-between gap-3">
              <h3 className="font-semibold text-stone-100">{group.displayLabel}</h3>
              <span className="rounded-full border border-stone-700 px-2 py-1 text-[10px] uppercase tracking-wider text-stone-400">
                {group.children.length} layers
              </span>
            </div>
            <div className="mt-4 space-y-3">
              {group.children.map((layer) => (
                <div className="rounded-xl border border-stone-800 bg-stone-950/30 p-4" key={layer.id}>
                  <div className="flex items-center justify-between gap-3">
                    <p className="font-medium text-stone-200">{layer.displayLabel}</p>
                    <span className="font-mono text-xs text-stone-400">
                      {layer.summary.visibleCount}/{layer.summary.totalCount}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}

function TabButton(props: {
  readonly active: boolean
  readonly label: string
  readonly onClick: () => void
}) {
  return (
    <button
      className={`rounded-lg px-3 py-2 text-[11px] font-bold uppercase tracking-wider ${
        props.active
          ? 'bg-amber-500/15 text-amber-100'
          : 'border border-stone-700 bg-stone-900 text-stone-300'
      }`}
      onClick={props.onClick}
      type="button"
    >
      {props.label}
    </button>
  )
}

function SummaryCard(props: { readonly label: string; readonly value: string }) {
  return (
    <div className="rounded-xl border border-stone-800 bg-stone-950/40 p-4">
      <p className={reviewLabelClass}>{props.label}</p>
      <p className="mt-2 font-mono text-xl font-bold text-stone-100">{props.value}</p>
    </div>
  )
}

function DetailRow(props: { readonly label: string; readonly value: string }) {
  return (
    <div className="rounded-xl border border-stone-800 bg-stone-950/20 p-3">
      <dt className={reviewLabelClass}>{props.label}</dt>
      <dd className="mt-1 break-all font-mono text-sm text-stone-200">{props.value}</dd>
    </div>
  )
}

function EmptyState(props: { readonly message: string; readonly testId?: string }) {
  return (
    <div
      className="rounded-xl border border-dashed border-stone-800 bg-stone-900/20 p-5 text-sm italic text-stone-400"
      data-testid={props.testId}
    >
      {props.message}
    </div>
  )
}

/** The outcome of one attempt to hand a file or attachment to another app. */
type PathOpenResult = { readonly feedback: string | null; readonly error: string | null }

/** Shows whether the last file or attachment was handed to another app. */
function PathStatus(props: PathOpenResult) {
  return (
    <>
      {props.feedback !== null ? (
        <p className="mt-3 text-sm text-emerald-300" data-testid="mission-review-path-feedback" role="status">
          {props.feedback}
        </p>
      ) : null}
      {props.error !== null ? (
        <p className="mt-3 text-sm text-rose-300" data-testid="mission-review-path-error" role="alert">
          {props.error}
        </p>
      ) : null}
    </>
  )
}

function resolveEventPath(event: MissionReviewEventRow): string | null {
  const archivePath = event.rawDetails?.archive_path
  if (typeof archivePath === 'string' && archivePath.trim() !== '') {
    return archivePath
  }

  const backupPath = event.rawDetails?.backup_path
  if (typeof backupPath === 'string' && backupPath.trim() !== '') {
    return backupPath
  }

  return null
}

function isValidWgs84(lat: number, lon: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  )
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Path could not be opened.'
}
