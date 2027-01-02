import { useMemo } from 'react'
import type { TrackingConnectionStatus, TrackingSnapshot } from '../features/tracking/tracking-types'
import { describeCurrentPositionsFreshness } from '../features/tracking/current-positions-freshness'
import { POSITION_CONFLICT_GUIDANCE } from '../features/tracking/store-write-outcome'
import { useTrackingStore } from '../features/tracking/tracking-store'
import { gpsJumpDevices } from '../features/tracking/gps-jump'
import { resolveMissionHistoryOmissions } from '../features/layers/breadcrumb-coverage-visibility'
import { isCriticalTrackingTrustWarning } from '../features/tracking/tracking-trust-warning'
import { describeTrackingFeed, describeTrackingFreshness } from '../features/tracking/persistent-tracking-health'
import { useDeviceWorkspaceStore } from '../features/tracking/device-workspace-store'
import { useExactBreadcrumbDotStore } from '../features/tracking/exact-breadcrumb-dot-store'
import type { ExactBreadcrumbDotState } from '../features/tracking/exact-breadcrumb-dot-controller'
import { useTrackingStyleStore } from '../features/tracking/tracking-style-store'
import { ExactBreadcrumbDotStatus } from './exact-breadcrumb-dot-status'
import {
  collectTrailDeviceIds,
  describeTrailLineNotDrawn,
  summarizeTrailDrawing,
} from '../features/tracking/trail-line-visibility'
import { useEnrolledRoster } from '../features/participants/use-enrolled-roster'
import { useIngestHealthStore } from '../features/tracking/ingest-health-store'
import { useStationaryAttentionStore } from '../features/tracking/stationary-attention-store'
import { useCoverageStore } from '../features/tracking/coverage-store'
import { useCoverageFilterStore } from '../features/tracking/coverage-filter-store'
import { useLayerVisibilityStore } from '../features/layers/layer-visibility-store'
import { getEffectiveTrackingVisible } from '../features/layers/effective-overlay-visibility'
import { CoverageStatusPanel } from './coverage-status-panel'
import { LiveBreadcrumbRemovals } from './live-breadcrumb-removals'
import { useBreadcrumbRemovalStore } from '../features/breadcrumb-removals/breadcrumb-removal-runtime'
import { getAppRuntimeController } from '../features/runtime/app-runtime-controller'
import { PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED } from '../features/tracking/participant-history-retry'
import { useMissionStore } from '../features/mission/mission-store'
import { useTrackingHeadline, withTopBarAlarm } from '../features/workspace/tracking-headline'
import { selectCoverageStateForMission } from '../features/tracking/mission-coverage-scope'
import type { NormalizedTrackingPosition } from '../features/tracking/tracking-types'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'
import { FIX_TIME_AHEAD_TOLERANCE_MS } from '../features/tracking/tracking-snapshot-health'

type TrackingStatusPanelProps = {
  readonly exactBreadcrumbDotState?: ExactBreadcrumbDotState
  readonly onExactBreadcrumbDotsEarlier?: () => void
  readonly onExactBreadcrumbDotsLater?: () => void
  /** Simplified workspace: only the warnings and history status; the plain summary sits above it. */
  readonly variant?: 'standard' | 'simplified'
}

/** Full panel, with the original simplified option for callers choosing at runtime. */
export function TrackingStatusPanel(props: TrackingStatusPanelProps = {}) {
  return props.variant === 'simplified'
    ? <SimplifiedTrackingStatusPanel {...props} />
    : <StandardTrackingStatusPanel {...props} />
}

/** Keep the header and safety messages on the same connection and fix-time checks. */
function useTrackingReadout(snapshot: TrackingSnapshot) {
  const status = useTrackingStore((state) => state.status)
  const criticalTrustWarning = isCriticalTrackingTrustWarning(status.warning)
  const unverifiedFixTimePositions = snapshot.positions.filter(
    (position) => position.fix_time_unverified === true,
  )
  return { snapshot, status, criticalTrustWarning, unverifiedFixTimePositions }
}

/** Static entry for the workspace so its initial bundle needs no standard controls. */
export function SimplifiedTrackingStatusPanel(props: Omit<TrackingStatusPanelProps, 'variant'> = {}) {
  const snapshot = useTrackingStore((state) => state.snapshot)
  const readout = useTrackingReadout(snapshot)
  return (
    <div className="text-sm" data-testid="tracking-status">
      <TrackingDetails {...props} readout={readout} variant="simplified" />
    </div>
  )
}

const warningClass = 'mb-4 border-l-4 border-l-amber-400 bg-amber-400/15 px-3 py-2 text-xs font-medium leading-relaxed text-amber-100'

function TrackingCounter({ label, count, color = 'text-stone-100', last = false }: {
  label: string
  count: number
  color?: string
  last?: boolean
}) {
  return (
    <div className={last ? 'px-3 py-3' : 'border-r border-[var(--sar-line)] px-3 py-3'}>
      <span className="block text-[10px] font-bold uppercase tracking-[0.12em] text-stone-300">{label}</span>
      <span className={`mt-1 block text-lg font-black ${color}`}>{count}</span>
    </div>
  )
}

/** Standard controls, roster summary and counters surround the same safety details. */
function StandardTrackingStatusPanel(props: TrackingStatusPanelProps) {
  const { snapshot, unlisted } = useEnrolledRoster()
  const readout = useTrackingReadout(snapshot)
  const { status: feed, criticalTrustWarning, unverifiedFixTimePositions } = readout
  const openWorkspace = useDeviceWorkspaceStore((state) => state.openWorkspace)
  const stationaryAttentionCount = useStationaryAttentionStore((state) =>
    Object.values(state.byDevice).filter((attention) => attention.state === 'attention').length,
  )
  const staleDeviceCount = snapshot.positions.filter((position) => position.device_cache_stale).length
  const unverifiedFixTimeCount = unverifiedFixTimePositions.length
  const cachedDeviceCount = snapshot.positions.filter((position) => position.data_origin === 'cache').length
  // Compose the local jump warning with connectivity and freshness. Leave
  // the raw feed in the shared readout alone for diagnostics.
  const status = gpsJumpDevices(snapshot).size > 0
    ? { ...feed, warning: describeTrackingFeed(feed, staleDeviceCount, unverifiedFixTimeCount, '', false, false, true).headline }
    : feed
  const modeLabel = getTrackingModeLabel(status)
  // Online with old or unverified positions is not healthy: same rule as the
  // Devices header and the top bar [M-20].
  const freshnessWarning = describeTrackingFreshness(staleDeviceCount, unverifiedFixTimeCount)
  // An alarm in the top bar is never contradicted here [DON-471].
  const topBar = useTrackingHeadline()
  const alarmed = topBar.tone === 'alert'
  const feedHealthy = !alarmed && !unlisted.size && status.mode === 'online' && !criticalTrustWarning && status.warning === null && freshnessWarning === null
  // Connection-aware words for old positions: never "Feed connected" while
  // tracking is offline or not connected [DON-358].
  const feedMessage = !alarmed && !unlisted.size && freshnessWarning === null && status.warning === null
    ? null
    : withTopBarAlarm(describeTrackingFeed(status, staleDeviceCount, unverifiedFixTimeCount, '', false, unlisted.size > 0), topBar)
  const modeChipClassName =
    feedHealthy
      ? 'sar-status-chip-success'
      : status.mode === 'online' && !criticalTrustWarning && !alarmed
        ? 'sar-status-chip-warning'
      : status.mode === 'offline' || criticalTrustWarning || alarmed
        ? 'sar-status-chip-alert'
        : 'sar-status-chip-neutral'

  return (
    <div className="sar-panel p-4 text-sm" data-testid="tracking-status">
      <div className="mb-4 flex items-center justify-between border-b border-[var(--sar-line)] pb-3">
        <div>
          <span className="sar-section-label text-amber-300">Tracking System</span>
          <p className="mt-1 text-[11px] uppercase tracking-[0.12em] text-stone-300">
            telemetry stream
          </p>
        </div>
        <div
          className={`flex items-center gap-2 px-2 py-1 ${modeChipClassName}`}
          data-testid="tracking-mode-chip"
        >
          <div
            className={`h-2 w-2 rounded-full ${
              feedHealthy
                ? 'bg-emerald-300'
                : status.mode === 'online' && !criticalTrustWarning && !alarmed
                  ? 'bg-amber-300'
                : status.mode === 'offline' || criticalTrustWarning || alarmed
                  ? 'bg-red-200 animate-pulse shadow-[0_0_10px_rgba(248,113,113,0.85)]'
                  : 'bg-stone-300'
            }`}
          />
          <span className="font-bold uppercase text-[11px]">{modeLabel}</span>
        </div>
      </div>

      <div className="mb-4 flex">
        <button
          className="sar-button w-full px-3 py-2 text-xs font-bold uppercase tracking-[0.1em]"
          aria-describedby={feedMessage === null ? undefined : 'tracking-status-message'}
          data-testid="open-devices-workspace"
          onClick={() => openWorkspace()}
          type="button"
        >
          Open Devices
        </button>
      </div>

      {feedMessage === null ? null : (
        <TrackingStatusMessage tone={feedMessage.tone === 'alert' ? 'critical' : 'warning'}>
          {feedMessage.headline}
        </TrackingStatusMessage>
      )}

      <TrackingDetails {...props} readout={readout}>
        {stationaryAttentionCount === 0 ? null : (
          <p
            className={warningClass}
            data-testid="stationary-attention-summary"
          >
            STATIONARY ATTENTION — {stationaryAttentionCount}{' '}
            {stationaryAttentionCount === 1 ? 'device needs' : 'devices need'} stationary attention. Open Devices to review or acknowledge the presentation; movement clears the underlying state.
          </p>
        )}
      </TrackingDetails>

      <div
        className="grid grid-cols-4 border border-[var(--sar-line)] bg-[var(--sar-panel-sunken)] font-mono text-[13px] tracking-tight text-stone-100"
        data-testid="tracking-counters"
      >
        <TrackingCounter label="Devices" count={snapshot.devices.length} />
        <TrackingCounter label="Fixes" count={snapshot.positions.length} />
        <TrackingCounter label="Cache" count={cachedDeviceCount} color="text-amber-400" />
        <TrackingCounter label="Stale" count={staleDeviceCount} color={staleDeviceCount > 0 ? 'text-rose-300' : 'text-stone-200'} last />
      </div>

      <div className="mt-4 space-y-3 border-t border-[var(--sar-line)] pt-4">
        <div className="sar-readout px-3 py-2 text-[11px] font-medium text-stone-300">
          <span className="block">Last success</span>
          <span className="mt-1 block text-right font-mono font-bold text-stone-300">
            {formatOperatorLocalTimestamp(status.lastSuccessAt)}
          </span>
        </div>
        {feedHealthy ? (
          <TrackingStatusMessage tone="healthy">
            Telemetry stream healthy
          </TrackingStatusMessage>
        ) : null}
      </div>
    </div>
  )
}

/** Shared tracking warnings and history, with standard-only stationary attention in place. */
function TrackingDetails(props: TrackingStatusPanelProps & {
  readonly readout: ReturnType<typeof useTrackingReadout>
  readonly children?: React.ReactNode
}) {
  const { snapshot, status, criticalTrustWarning, unverifiedFixTimePositions } = props.readout
  const breadcrumbTrailMode = useTrackingStyleStore((state) => state.breadcrumbTrailMode)
  const setBreadcrumbTrailMode = useTrackingStyleStore((state) => state.setBreadcrumbTrailMode)
  const coverageState = useCoverageStore((state) => state.state)
  const missionId = useMissionStore((state) => state.currentMission?.id ?? null)
  const recoverableMissionId = useMissionStore(
    (state) => state.recoverableMission?.id ?? null,
  )
  const governanceEvidenceHealth = useMissionStore(
    (state) => state.governanceEvidenceHealth,
  )
  const missionCoverageState = selectCoverageStateForMission(coverageState, missionId)
  const coverageController = useCoverageStore((state) => state.controller)
  const omittedDeviceIds = useCoverageFilterStore((state) => state.omittedDeviceIds)
  const daysFiltered = useCoverageFilterStore(s => s.missionId === missionId && s.dayOmissions.length > 0)
  const omittedCoverageDeviceCount = resolveMissionHistoryOmissions(
    [...new Set(missionCoverageState.status === 'inactive' ? [] : missionCoverageState.manifest?.chunks.map((chunk) => chunk.key.device_id) ?? [])], omittedDeviceIds).length
  const omittedCoverageOutingCount = useCoverageFilterStore(
    (state) => state.omittedPeriodKeys.filter((key) => key.startsWith('outing\u0000')).length,
  )
  const unassignedCoverageOmitted = useCoverageFilterStore(
    (state) => state.omittedPeriodKeys.includes('unassigned\u0000'),
  )
  const storedExactBreadcrumbDotState = useExactBreadcrumbDotStore((state) => state.state)
  const hiddenBreadcrumbDeviceIds = useLayerVisibilityStore(
    (state) => state.hiddenBreadcrumbDeviceIds,
  )
  // Same rule the maps use: the Tracking group and the Trails switch must both be on [DON-338].
  const trailsVisible = useLayerVisibilityStore(
    (state) => getEffectiveTrackingVisible(state.groupVisibility) && state.breadcrumbsVisible,
  )
  const exactBreadcrumbDotController = useExactBreadcrumbDotStore((state) => state.controller)
  const historyPending = useExactBreadcrumbDotStore((state) => state.historyPending)
  const ingestHealth = useIngestHealthStore((state) => state.summary)
  const activeEvidenceHealth = useIngestHealthStore((state) => state.evidenceHealth)
  const evidenceHealth = missionId === null &&
    recoverableMissionId === null &&
    governanceEvidenceHealth !== null
    ? governanceEvidenceHealth
    : activeEvidenceHealth
  const exactBreadcrumbDotState = props.exactBreadcrumbDotState ?? storedExactBreadcrumbDotState
  // Judge what is drawn from the renderers' own geometry inputs, never the roster:
  // the line comes from the live trail, dots from inspection and its history.
  // Until exact fixes arrive use known live trails for the hidden-device
  // reminder only. Once ready, count only devices in the exact data.
  const useLiveTrailIds = breadcrumbTrailMode === 'line' || exactBreadcrumbDotState.status !== 'ready'
  const lineDeviceIds = useMemo(
    () => collectTrailDeviceIds(useLiveTrailIds ? snapshot.breadcrumbs : []),
    [useLiveTrailIds, snapshot.breadcrumbs],
  )
  const { dotDeviceIds, hasRemovedFixes } = useMemo(
    () => {
      if (exactBreadcrumbDotState.status !== 'ready' || !('positions' in exactBreadcrumbDotState)) {
        return { dotDeviceIds: new Set<string>(), hasRemovedFixes: false }
      }
      const ids = new Set(collectTrailDeviceIds(exactBreadcrumbDotState.positions))
      for (const block of exactBreadcrumbDotState.history?.blocks ?? []) ids.add(block.device)
      // Removed people are not hidden by a Layers switch. Only mention
      // their saved fixes if the inspection count actually includes them.
      const recorded = ids.size
      for (const id of exactBreadcrumbDotState.removedDeviceIds ?? []) ids.delete(id)
      return { dotDeviceIds: ids, hasRemovedFixes: recorded > ids.size }
    },
    [exactBreadcrumbDotState],
  )
  const trailDrawing = useMemo(
    () => summarizeTrailDrawing({ trailsVisible, hiddenBreadcrumbDeviceIds, lineDeviceIds, dotDeviceIds }),
    [trailsVisible, hiddenBreadcrumbDeviceIds, lineDeviceIds, dotDeviceIds],
  )
  const trailLineNotDrawnSentence = describeTrailLineNotDrawn(trailDrawing.line)
  const unverifiedFixTimeCount = unverifiedFixTimePositions.length
  const aheadOfClockCount = snapshot.positions.filter(
    (position) => position.fix_time_ahead_of_clock === true,
  ).length
  const boundedBreadcrumbDeviceCount =
    snapshot.breadcrumbMetadata?.deviceBudgets.filter((budget) => budget.truncated).length ?? 0
  const degradedBreadcrumbBudgets =
    snapshot.breadcrumbMetadata?.deviceBudgets.filter(
      (budget) =>
        budget.truncated && budget.targetGeometryErrorSatisfied !== true,
    ) ?? []
  const hasUnknownBreadcrumbErrorBound = degradedBreadcrumbBudgets.some(
    (budget) =>
      typeof budget.geometryErrorBoundMetres !== 'number' ||
      !Number.isFinite(budget.geometryErrorBoundMetres),
  )
  const maximumBreadcrumbErrorBoundMetres = degradedBreadcrumbBudgets.reduce<number | null>(
    (maximum, budget) =>
      typeof budget.geometryErrorBoundMetres !== 'number' ||
      !Number.isFinite(budget.geometryErrorBoundMetres)
        ? maximum
        : Math.max(maximum ?? 0, budget.geometryErrorBoundMetres),
    null,
  )
  // History and evidence warnings must not call positions live while the top bar says they are not [DON-375].
  const trackingLive = status.mode === 'online' && !criticalTrustWarning
  const historyTransfer = status.savedHistoryTransfer?.missionId === missionId ? status.savedHistoryTransfer : undefined
  const simplified = props.variant === 'simplified'
  const removedBreadcrumbCount = useBreadcrumbRemovalStore(state => state.missionId === missionId ? state.record?.hiddenCount ?? 0 : 0)

  return (
    <>
      {historyTransfer === undefined ? null : (
        <div className="mb-3 text-xs" role="status" data-testid="saved-history-transfer-status">
          <p className="mb-2">
            {historyTransfer.state === 'complete' ? 'Saved history transfer complete.'
              : historyTransfer.state === 'failed' ? 'Saved history could not be loaded. History remains incomplete; retry the history load.'
                : historyTransfer.totalPositions === 0 ? 'Reading saved breadcrumb history; history is not yet complete.'
                  : `${historyTransfer.receivedPositions.toLocaleString()} of ${historyTransfer.totalPositions.toLocaleString()} selected fixes transferred; history is not yet complete.`}
          </p>
          {historyTransfer.state !== 'loading' ? null : <progress
          aria-label="Saved breadcrumb history transfer"
          className="mb-3 h-2 w-full accent-cyan-400"
          value={historyTransfer.receivedPositions}
          max={Math.max(1, historyTransfer.totalPositions)}
        />}
        </div>
      )}

      {ingestHealth.totalRejected === 0 ? null : (
        <p
          className={warningClass}
          data-testid="current-position-ingest-warning"
        >
          POSITION DATA WARNING — {ingestHealth.totalRejected}{' '}
          {ingestHealth.totalRejected === 1 ? 'row was' : 'rows were'} rejected in the latest
          poll across {ingestHealth.affectedDeviceCount}{' '}
          {ingestHealth.affectedDeviceCount === 1 ? 'identified device' : 'identified devices'}
          {ingestHealth.unidentifiedRejected === 0
            ? ''
            : `; ${ingestHealth.unidentifiedRejected} ${ingestHealth.unidentifiedRejected === 1 ? 'row had' : 'rows had'} no valid device identity`}
          . Valid current fixes remain visible.
        </p>
      )}

      {evidenceHealth.state === 'healthy' ? null : (
        <p
          className="sar-status-alert-panel mb-4 border-l-4 px-3 py-2 text-xs font-medium leading-relaxed"
          data-testid="ingest-evidence-health-warning"
        >
          EVIDENCE HEALTH {evidenceHealth.state.toUpperCase()} — {formatEvidenceFailure(evidenceHealth.reason)}.
          {evidenceHealth.acknowledgedLoss === undefined ? (
            <> {describeCurrentPositionsFreshness(trackingLive)} Anomaly evidence is not fully saved; mission finalization and archive export are blocked {formatEvidenceRecovery(evidenceHealth.reason)}.</>
          ) : (
            <> Evidence loss was acknowledged by {evidenceHealth.acknowledgedLoss.adminName}. Complete and 100% remain blocked permanently; archive and lock may proceed with this warning retained.</>
          )}
        </p>
      )}

      {evidenceHealth.conflictCount === 0 ? null : (
        <p
          className={warningClass}
          data-testid="position-conflict-warning"
        >
          POSITION SOURCE CONFLICT — {evidenceHealth.conflictCount}{' '}
          {evidenceHealth.conflictCount === 1 ? 'conflicting fix was' : 'conflicting fixes were'} recorded separately.
          {' '}{POSITION_CONFLICT_GUIDANCE}
        </p>
      )}

      {unverifiedFixTimeCount === 0 ? null : (
        <p
          className={warningClass}
          data-testid="fix-time-unverified-warning"
        >
          FIX TIME UNVERIFIED — {unverifiedFixTimeCount}{' '}
          {unverifiedFixTimeCount === 1 ? 'position uses' : 'positions use'}{' '}
          {describeUnverifiedFixTimeSources(unverifiedFixTimePositions)}, not verified Traccar fixTime.
          {' '}{unverifiedFixTimeCount === 1 ? 'It remains' : 'They remain'} visible for immediate
          safety but {unverifiedFixTimeCount === 1 ? 'is' : 'are'} excluded from exact breadcrumb evidence.
        </p>
      )}

      {aheadOfClockCount === 0 ? null : (
        <p
          className={warningClass}
          data-testid="fix-time-ahead-warning"
        >
          FIX TIME AHEAD OF THIS LAPTOP — {aheadOfClockCount}{' '}
          {aheadOfClockCount === 1 ? 'device reports a fix time' : 'devices report fix times'} more than
          {' '}{FIX_TIME_AHEAD_TOLERANCE_MS / 60_000} minutes in the future.
          {' '}{aheadOfClockCount === 1 ? 'It is' : 'They are'} shown as stale. Check the laptop clock and the tracker time zone.
        </p>
      )}

      {props.children}
      {daysFiltered && <p className={warningClass} data-testid="search-days-filtered">
        Search day filters are on. Some trails may be hidden. Check Layers → Search days.
      </p>}

      <LiveBreadcrumbRemovals />

      <CoverageStatusPanel
        removedBreadcrumbCount={removedBreadcrumbCount}
        daysFiltered={daysFiltered}
        state={missionCoverageState}
        omittedDeviceCount={omittedCoverageDeviceCount}
        omittedOutingCount={omittedCoverageOutingCount}
        unassignedOmitted={unassignedCoverageOmitted}
        dotsOnly={breadcrumbTrailMode === 'dots'}
        onInspectExactFixes={() => setBreadcrumbTrailMode('dots')}
        {...(simplified ? { inspectLabel: 'Show recorded positions' } : {})}
        onRetry={() => void coverageController?.resume()}
        onFetchParticipantHistory={async () => {
          const runtime = getAppRuntimeController()
          return runtime === null ? PARTICIPANT_HISTORY_RETRY_NOT_CONNECTED : runtime.retryParticipantHistory()
        }}
        trackingLive={trackingLive}
      />

      {breadcrumbTrailMode === 'dots' && (
        <button
          className="sar-button mb-3 px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em]"
          data-testid="coverage-show-line"
          onClick={() => setBreadcrumbTrailMode('line')}
          type="button"
        >
          Show solid line
        </button>
      )}
      {breadcrumbTrailMode === 'dots' ? (
        <ExactBreadcrumbDotStatus
          daysFiltered={daysFiltered}
          historyPending={historyPending}
          hasRemovedFixes={hasRemovedFixes}
          {...(exactBreadcrumbDotController ? { onRetry: exactBreadcrumbDotController.retry } : {})}
          state={exactBreadcrumbDotState}
          trailDrawing={trailDrawing}
          onEarlier={
            props.onExactBreadcrumbDotsEarlier ??
            (() => exactBreadcrumbDotController?.showEarlier())
          }
          onLater={
            props.onExactBreadcrumbDotsLater ??
            (() => exactBreadcrumbDotController?.showLater())
          }
        />
      ) : null}

      {breadcrumbTrailMode === 'line' && boundedBreadcrumbDeviceCount > 0 &&
      snapshot.breadcrumbMetadata !== undefined ? (
        <p
          className={`mb-4 border-l-4 px-3 py-2 text-xs font-medium leading-relaxed ${
            degradedBreadcrumbBudgets.length > 0
              ? 'border-l-amber-400 bg-amber-400/10 text-amber-100'
              : 'border-l-sky-400 bg-sky-400/10 text-sky-100'
          }`}
          data-testid="breadcrumb-display-summary"
        >
          {daysFiltered ? 'Trail display simplified before day filters. Retained ' : 'Trail display simplified: showing '}
          {snapshot.breadcrumbMetadata.totalRetained.toLocaleString()} of at least{' '}
          {snapshot.breadcrumbMetadata.totalObserved.toLocaleString()} known fixes across the
          full route.{' '}
          {degradedBreadcrumbBudgets.length === 0
            ? 'Displayed route error is bounded to 25 metres.'
            : hasUnknownBreadcrumbErrorBound || maximumBreadcrumbErrorBoundMetres === null
              ? 'This route is too complex for a guaranteed display-error bound.'
              : `Displayed route error may be up to ${Math.ceil(maximumBreadcrumbErrorBoundMetres)} metres for this route.`}{' '}
          Full mission history remains stored.
          {trailLineNotDrawnSentence === null ? null : ` ${trailLineNotDrawnSentence}`}
        </p>
      ) : null}
    </>
  )
}

/** Describes only clock provenance categories, never position or device identity. */
function describeUnverifiedFixTimeSources(
  positions: readonly NormalizedTrackingPosition[],
): string {
  const counts = positions.reduce(
    (result, position) => {
      if (position.timestamp_source === 'device') result.device += 1
      else if (position.timestamp_source === 'server') result.server += 1
      else result.legacy += 1
      return result
    },
    { device: 0, server: 0, legacy: 0 },
  )
  return [
    counts.device === 0 ? null : `${counts.device === 1 ? '' : `${counts.device} × `}device clock`,
    counts.server === 0 ? null : `${counts.server === 1 ? '' : `${counts.server} × `}server receipt clock`,
    counts.legacy === 0
      ? null
      : `${counts.legacy === 1 ? '' : `${counts.legacy} × `}legacy cache provenance unavailable`,
  ].filter((label): label is string => label !== null).join('; ')
}

function formatEvidenceFailure(reason: string | null): string {
  switch (reason) {
    case 'projection_failed':
    case 'ledger_projection_failed':
      return 'mission evidence projection failed'
    case 'outbox_storage_unavailable':
      return 'local evidence storage is unavailable'
    case 'outbox_capacity_exceeded':
    case 'outbox_capacity_exhausted':
    case 'renderer_pending_capacity_exhausted':
      return 'local evidence storage capacity was exceeded'
    case 'outbox_corrupt':
    case 'outbox_corrupt_record':
      return 'stored evidence requires repair'
    case 'evidence_delivery_unavailable':
    case 'evidence_health_unavailable':
      return 'the evidence persistence service is unavailable'
    case 'renderer_pending_evidence_lost':
      return 'rejected-position evidence may have been lost when the app closed unexpectedly'
    case 'renderer_evidence_pending':
      return 'rejected-position evidence is waiting to be saved'
    default:
      return 'mission evidence persistence requires repair'
  }
}

function formatEvidenceRecovery(reason: string | null): string {
  if (reason === 'renderer_evidence_pending') {
    return 'until the queued evidence is saved'
  }
  if (
    reason === 'renderer_pending_evidence_lost' ||
    reason === 'renderer_pending_capacity_exhausted'
  ) {
    return 'until an authorized admin records the permanent known loss'
  }
  return 'until storage is repaired'
}

/** Names the feed's mode; a pause has its own word, but never over tracking that has stopped for good. */
function getTrackingModeLabel({ mode, warning, warningCodes }: TrackingConnectionStatus): string {
  if (warningCodes?.includes('tracking_stopped') === true) return mode
  if (warning !== null && /live refresh suspended/i.test(warning)) {
    return 'paused'
  }
  return mode
}


function TrackingStatusMessage(props: {
  readonly children: string
  readonly tone: 'critical' | 'healthy' | 'warning'
}) {
  const className =
    props.tone === 'critical'
      ? 'sar-status-alert-panel mb-4'
      : props.tone === 'warning'
        ? 'mb-4 border-l-amber-400 bg-amber-400/15 text-amber-100'
        : 'border-l-emerald-400 bg-emerald-400/10 text-emerald-200'

  return (
    <p
      className={`border-l-4 px-3 py-2 text-xs font-medium leading-relaxed ${className}`}
      data-testid="tracking-warning"
      id="tracking-status-message"
    >
      {props.children}
    </p>
  )
}
