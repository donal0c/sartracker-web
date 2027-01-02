import { useRef, useState } from 'react'
import { checkHistoryLeftOut, describeHistoryLeftOut } from '../features/participants/participant-history-exclusions'
import { describeLastHistoryFailure, describeMissionHadNone, isHistoryListFinished, joinHistoryNotes } from '../features/participants/participant-history-none'
import { useParticipantStore } from '../features/participants/participant-store'
import type { CoverageState } from '../features/tracking/coverage-controller'
import type { ParticipantHistoryRetryOutcome } from '../features/tracking/participant-history-retry'
import type { CoverageErrorClass } from '../features/tracking/coverage-diagnostics'
import { describeCurrentPositionsFreshness } from '../features/tracking/current-positions-freshness'
import {
  COVERAGE_CATCH_UP_STALL_MS,
  COVERAGE_INCOMPLETE_ATTENTION_MS,
  summarizeCoverageStatus,
} from '../features/tracking/coverage-progress'

type CoverageStatusPanelProps = {
  readonly state: CoverageState
  readonly omittedDeviceCount: number
  readonly daysFiltered?: boolean
  /** Breadcrumbs an operator has taken off the map. */
  readonly removedBreadcrumbCount?: number
  readonly omittedOutingCount: number
  readonly unassignedOmitted: boolean
  readonly onRetry: () => void
  readonly onInspectExactFixes: () => void
  readonly inspectLabel?: string
  readonly dotsOnly?: boolean
  /** Whether the tracking feed is online; when false no message calls positions live [DON-375]. Defaults to true. */
  readonly trackingLive?: boolean
  /** Asks tracking to fetch unfinished participant history now; offered when that download is overdue [DON-389]. */
  readonly onFetchParticipantHistory?: () => Promise<ParticipantHistoryRetryOutcome>
}

/** Renders calm, database-backed mission-history progress and recovery controls. */
export function CoverageStatusPanel(props: CoverageStatusPanelProps) {
  const historyExclusions = useParticipantStore((store) => store.historyExclusions)
  const historyFailures = useParticipantStore((store) => store.historyFailures)
  const noneNote = useParticipantStore((store) => describeMissionHadNone(
    store, props.state.status === 'inactive' ? null : props.state.missionId, (count) => formatCount(count, 'device')))
  if (props.state.status === 'inactive') return null

  // Why finished history may not be called complete, or '' when nothing was left out or missing [audit S1].
  const leftOutNote = describeHistoryLeftOut(checkHistoryLeftOut(historyExclusions, props.state.missionId))
  const historyNote = joinHistoryNotes(leftOutNote, noneNote)
  const summary = summarizeCoverageStatus(props.state)
  const freshness = describeCurrentPositionsFreshness(props.trackingLive !== false)
  const blockers = new Set(props.state.blockers ?? [])
  const historyUnreconciled = blockers.has('history_reconciliation_incomplete')
  const reorganizing = props.state.manifest?.pendingInvalidation === true ||
    blockers.has('pending_invalidation')
  const backfill = props.state.manifest?.backfillIncomplete === true ||
    blockers.has('backfill_incomplete')
  const outboxPending = blockers.has('ingest_outbox_pending')
  const degraded = blockers.has('ingest_health_degraded') || outboxPending
  const rendererEvidencePending = blockers.has('renderer_evidence_pending')
  const rendererEvidenceDegraded = blockers.has('renderer_evidence_degraded')
  const rendererDetached = blockers.has('renderer_detached')
  const rendererFilterPending = blockers.has('renderer_filter_pending')
  const evidenceBlocked = degraded || rendererEvidencePending || rendererEvidenceDegraded
  const progressUntrusted = historyUnreconciled || evidenceBlocked || rendererDetached || rendererFilterPending ||
    reorganizing || backfill
  const completenessUnverified = props.state.status !== 'complete' &&
    summary.drawnFixCount >= summary.totalFixCount
  const omissions = props.omittedDeviceCount + props.omittedOutingCount +
    (props.daysFiltered ? 1 : 0) + (props.removedBreadcrumbCount ? 1 : 0) +
    (props.unassignedOmitted ? 1 : 0)
  // A failure or a stall outranks every temporary waiting message: the
  // operator must not read "still working" when the line has stopped
  // [DON-338 REN-3].
  // A failure stays shown while its retry runs, until a complete line is drawn [DON-389].
  const failed = summary.kind === 'failed'
  const stalled = !failed && summary.stalled
  const overdue = !failed && !stalled && props.state.overdue === true && !degraded
  // Evidence storage that is overdue keeps its own warning and guidance; a
  // rebuild cannot fix it, so no overdue rebuild advice is given [DON-389].
  const overdueReason = describeOverdue(
    props.state.overdueBlockers ?? [], describeLastHistoryFailure(historyFailures, props.state.missionId),
  )
  const fetchParticipantHistory = props.onFetchParticipantHistory
  // A participant download stays fetchable beside a stall or failure:
  // stationary trackers stall the line without fixing the download [DON-389].
  const offerFetch = (props.state.overdueBlockers ?? []).includes('backfill_incomplete') &&
    fetchParticipantHistory !== undefined
  // Retry re-reads saved history and, for a stalled map, re-stages the
  // catalog so the map reattaches and re-applies the filter.
  // Attention notices stand beside any failure, waiting or stall message,
  // never behind one: they say why history cannot be called complete, and
  // rebuilding the line does not fix them [DON-338]. Positions waiting to be
  // saved are already covered by a stall or failure, so that alone is not repeated.
  const degradedShown = blockers.has('ingest_health_degraded') || (outboxPending && !stalled && !failed)
  const attentionShown = rendererEvidenceDegraded || degradedShown || historyUnreconciled
  const showRetry = failed || stalled || (overdue && overdueReason?.rebuild === true) ||
    (summary.kind === 'behind' && !stalled && !overdue &&
      !evidenceBlocked && !rendererDetached && !rendererFilterPending)

  return (
    <section
      aria-live="polite"
      className="mb-4 border-l-4 border-l-violet-400 bg-violet-400/10 px-3 py-3 text-xs leading-relaxed text-violet-50"
      data-testid="coverage-status-panel"
    >
      <div className="flex flex-col items-start gap-3">
        <div>
          <p className="font-bold uppercase tracking-[0.08em]">Mission history coverage</p>
          {props.dotsOnly && (
            <p className="mt-1">History lines are hidden. Outing filters affect lines only. Use the trail switches to hide a person’s dots. Search days applies to both.</p>
          )}
          {failed ? null : stalled ? (
            <p className="mt-1 font-bold" data-testid="coverage-stalled">
              History line stalled — it has not updated for over {formatStallMinutes()}
              {describeStallContext({
                rendererDetached, rendererFilterPending, reorganizing, backfill,
                rendererEvidencePending, outboxPending,
              })}.
              {' '}The line may be missing recent positions or be out of date.
              {' '}{freshness} Press Retry.
            </p>
          ) : overdue && overdueReason !== null ? (
            <p className="mt-1 font-bold" data-testid="coverage-overdue">
              History held up — {overdueReason.what} for over
              {' '}{Math.round(COVERAGE_INCOMPLETE_ATTENTION_MS / 60_000)} minutes. {overdueReason.effect}
              {' '}{freshness} {overdueReason.instruction}
            </p>
          ) : rendererDetached ? (
            <p className="mt-1" data-testid="coverage-renderer-detached">
              Coverage is being reattached to the map. {freshness}
            </p>
          ) : rendererFilterPending ? (
            <p className="mt-1" data-testid="coverage-filter-pending">
              Applying the selected history filter to the map. Completion is paused.
              {' '}{freshness}
            </p>
          ) : reorganizing ? (
            <p className="mt-1" data-testid="coverage-reorganizing">
              Updating outing assignment{props.dotsOnly ? '.' : ' — loaded coverage remains shown.'}
            </p>
          ) : backfill ? (
            <p className="mt-1" data-testid="coverage-backfill">
              Participant history is still being added. {freshness}
            </p>
          ) : rendererEvidencePending ? (
            <p className="mt-1" data-testid="coverage-evidence-pending">
              Anomaly evidence is waiting to be saved. History cannot be called complete yet.
              {' '}{freshness}
            </p>
          ) : attentionShown || (props.dotsOnly && props.state.status === 'complete') ? null : props.state.status === 'complete' ? (
            <CompleteSummary
              daysFiltered={props.daysFiltered === true}
              removedBreadcrumbCount={props.removedBreadcrumbCount ?? 0}
              historyNote={historyNote}
              omittedDeviceCount={props.omittedDeviceCount}
              omittedOutingCount={props.omittedOutingCount}
              unassignedOmitted={props.unassignedOmitted}
              updatedAt={props.state.updatedAt}
              freshness={freshness}
            />
          ) : summary.kind === 'loading' ? (
            <p className="mt-1" data-testid="coverage-loading">
              Loading complete mission history from saved evidence.
            </p>
          ) : summary.kind === 'catching_up' ? (
            <p className="mt-1" data-testid="coverage-updating">
              Updating — the newest positions are being added to the history line.
              {!props.dotsOnly && ' Earlier history is shown.'}
            </p>
          ) : summary.kind === 'behind' ? (
            <p className="mt-1" data-testid="coverage-partial">
              History incomplete{props.dotsOnly ? '.' : ' — showing loaded coverage.'} Press Retry to load the rest.
            </p>
          ) : null}
          {attentionShown ? (
            <>
              {rendererEvidenceDegraded ? (
                <p className="mt-1" data-testid="coverage-evidence-degraded">
                  Anomaly evidence may not have been fully saved. History cannot be called complete.
                  {' '}{freshness} Resolve the evidence warning in Tracking.
                </p>
              ) : null}
              {degradedShown ? (
                <p className="mt-1" data-testid="coverage-degraded">
                  Evidence health is degraded. History cannot be called complete until storage recovers.
                </p>
              ) : null}
              {historyUnreconciled ? (
                <p className="mt-1" data-testid="coverage-retrieval-warning">
                  {blockers.has('history_gap_before_finish')
                    ? 'The last part before Finish was not read from the tracking server, so positions from then until Finish may be missing.'
                    : 'Saved history has not been reconciled through the mission window. Completeness is not verified.'}
                  {!props.dotsOnly && ' Loaded saved evidence remains shown.'} A connection recovery or visibility change does not fill this gap.
                </p>
              ) : null}
            </>
          ) : null}
          {failed ? (
            <p className="mt-1" data-testid="coverage-error">
              History incomplete — {rendererDetached
                ? 'coverage is not currently attached to the map.'
                : props.dotsOnly ? 'the history line is hidden.' : 'showing loaded coverage.'}
              {props.state.lastErrorClass === undefined || props.state.lastErrorClass === null
                ? ''
                : ` Reason: ${describeErrorClass(props.state.lastErrorClass)}.`}
              {summary.automaticRetry
                ? ' Retrying automatically; press Retry to try now.'
                : ' Press Retry.'}
            </p>
          ) : null}
          {failed && props.state.lastErrorClass === 'worker_out_of_memory' ? (
            <p className="mt-1" data-testid="coverage-out-of-memory">
              This mission&apos;s history is too large for the history builder, so the whole-history
              line may stay missing. Saved positions are safe. {freshness}{' '}
              {!props.dotsOnly && 'Use Inspect exact fixes to check saved positions.'}
            </p>
          ) : null}
          {completenessUnverified && !progressUntrusted ? (
            <p className="mt-1" data-testid="coverage-completeness-unverified">
              {props.dotsOnly ? 'History completeness is not yet verified.' : 'Loaded history is shown, but completeness is not yet verified.'}
            </p>
          ) : null}
        </div>
        {offerFetch ? (
          <FetchParticipantHistory
            key={props.state.missionId}
            historyNote={historyNote}
            missionId={props.state.missionId}
            onFetch={fetchParticipantHistory}
          />
        ) : null}
        {showRetry ? (
          <button
            className="sar-button px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em]"
            data-testid="coverage-retry"
            onClick={props.onRetry}
            type="button"
          >
            Retry
          </button>
        ) : null}
      </div>

      {props.state.status === 'loading' || props.state.status === 'partial' ||
      props.state.status === 'error' ? (
        progressUntrusted || completenessUnverified ? null :
        <div className="mt-3">
          <progress
            aria-label="Mission history loading progress"
            aria-valuetext={`${summary.drawnFixCount} of ${summary.totalFixCount} fixes ${props.dotsOnly ? 'loaded' : 'drawn'}`}
            className="h-2 w-full accent-violet-400"
            data-testid="coverage-progress"
            max={Math.max(1, summary.totalFixCount)}
            role="progressbar"
            value={Math.min(summary.drawnFixCount, Math.max(1, summary.totalFixCount))}
          />
          <p className="mt-1 font-mono text-[11px]" data-testid="coverage-progress-text">
            {summary.drawnFixCount.toLocaleString()} of{' '}
            {summary.totalFixCount.toLocaleString()} fixes
          </p>
        </div>
      ) : null}

      {!props.dotsOnly && (
        <button
          className="sar-button mt-3 px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em]"
          data-testid="coverage-inspect-exact-fixes"
          onClick={props.onInspectExactFixes}
          type="button"
        >
          {props.inspectLabel ?? 'Inspect exact fixes'}
        </button>
      )}
      {omissions > 0 && props.state.status !== 'complete' ? (
        <p className="mt-2 text-[11px] text-violet-100">
          Progress is for selected history; omitted history remains saved.
        </p>
      ) : null}
    </section>
  )
}

/**
 * Asks tracking to fetch participant history now and says what that achieved.
 * It is shown only while that download is overdue and is remade for each
 * mission. An answer that everything has loaded is shown as such only while the
 * saved list agrees, whichever of the two arrived first [DON-472].
 */
function FetchParticipantHistory(props: {
  readonly missionId: string
  readonly historyNote: string
  readonly onFetch: () => Promise<ParticipantHistoryRetryOutcome>
}) {
  const listFinished = useParticipantStore((store) => isHistoryListFinished(store, props.missionId))
  const [outcome, setOutcome] = useState<ParticipantHistoryRetryOutcome | null>(null)
  const latestPress = useRef(0)
  /** Sends the request; only the newest press may show its answer. */
  function fetchNow(): void {
    const press = ++latestPress.current
    const show = (answer: ParticipantHistoryRetryOutcome): void => {
      if (press === latestPress.current) setOutcome(answer)
    }
    setOutcome(null)
    void props.onFetch().then(show, (error: unknown) => show({
      kind: 'unavailable', reason: error instanceof Error ? error.message : String(error),
    }))
  }
  return (
    <>
      <button
        className="sar-button px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.08em]"
        data-testid="coverage-fetch-participant-history"
        onClick={fetchNow}
        type="button"
      >
        Fetch participant history
      </button>
      {outcome === null ? null : (
        <p data-testid="coverage-fetch-outcome">{describeFetchOutcome(outcome, listFinished, props.historyNote)}</p>
      )}
    </>
  )
}

function CompleteSummary(props: {
  readonly daysFiltered: boolean
  readonly removedBreadcrumbCount: number
  /** What may be missing from finished history; '' when nothing is known to be. */
  readonly historyNote: string
  readonly omittedDeviceCount: number
  readonly omittedOutingCount: number
  readonly unassignedOmitted: boolean
  readonly updatedAt: string | undefined
  /** The sentence about current positions, which is never "live" while tracking is not [DON-375]. */
  readonly freshness: string
}) {
  const omitted = props.daysFiltered || props.removedBreadcrumbCount > 0 || props.omittedDeviceCount + props.omittedOutingCount > 0 ||
    props.unassignedOmitted
  return (
    <div className="mt-1" data-testid="coverage-complete">
      <p>{props.historyNote === ''
        ? omitted ? 'All selected history shown' : 'All mission history shown'
        : `${omitted ? 'Selected' : 'Mission'} history has finished loading${props.historyNote}.`}</p>
      {omitted ? (
        <p data-testid="coverage-omission-summary">
          {formatOmissionSummary(props)} {props.freshness}
        </p>
      ) : null}
      {props.updatedAt === undefined ? null : (
        <time dateTime={props.updatedAt}>{formatTime(props.updatedAt)}</time>
      )}
    </div>
  )
}

function formatOmissionSummary(props: {
  readonly daysFiltered?: boolean
  readonly removedBreadcrumbCount: number
  readonly omittedDeviceCount: number
  readonly omittedOutingCount: number
  readonly unassignedOmitted: boolean
}): string {
  const scopes = [
    ...(props.daysFiltered ? ['Trails excluded in Search days'] : []),
    ...(props.omittedDeviceCount === 0
      ? []
      : [formatCount(props.omittedDeviceCount, 'device')]),
    ...(props.omittedOutingCount === 0
      ? []
      : [formatCount(props.omittedOutingCount, 'outing')]),
    ...(props.unassignedOmitted ? ['Outside outings'] : []),
  ]
  return [
    ...(scopes.length > 0 ? [`${scopes.join(', ')} omitted.`] : []),
    ...(props.removedBreadcrumbCount > 0
      ? [`${props.removedBreadcrumbCount.toLocaleString('en-IE')} ${props.removedBreadcrumbCount === 1 ? 'breadcrumb' : 'breadcrumbs'} removed from the map.`] : []),
  ].join(' ')
}

function formatCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

function formatTime(value: string): string {
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime())
    ? `Updated ${parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'Updated'
}

/** Describes a coverage failure class in words a volunteer can act on. */
function describeErrorClass(value: CoverageErrorClass): string {
  switch (value) {
    case 'timeout': return 'loading took too long'
    case 'worker': return 'the history builder stopped'
    case 'worker_out_of_memory': return 'the history builder ran out of memory'
    case 'chunk_stale': return 'new positions kept arriving while it loaded'
    case 'runtime_unavailable': return 'the history service is not available'
    case 'malformed_sequence': return 'saved history returned an invalid update'
    case 'cancelled': return 'loading was stopped'
    case 'unknown': return 'an unexpected error'
  }
}

/** Names what a stalled line was waiting for, as a clause after "for over N minutes". */
function describeStallContext(waiting: {
  readonly rendererDetached: boolean
  readonly rendererFilterPending: boolean
  readonly reorganizing: boolean
  readonly backfill: boolean
  readonly rendererEvidencePending: boolean
  readonly outboxPending: boolean
}): string {
  if (waiting.rendererDetached) return ' while reattaching to the map'
  if (waiting.rendererFilterPending) return ' while applying the selected history filter'
  if (waiting.reorganizing) return ' while updating outing assignment'
  if (waiting.backfill) return ' while adding participant history'
  if (waiting.rendererEvidencePending) return ' while waiting for anomaly evidence to be saved'
  if (waiting.outboxPending) return ' while waiting for new positions to be saved'
  return ''
}

/** Formats the stall interval for the operator, for example "2 minutes". */
function formatStallMinutes(): string {
  const minutes = Math.round(COVERAGE_CATCH_UP_STALL_MS / 60_000)
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

type OverdueReason = {
  readonly what: string
  readonly effect: string
  readonly instruction: string
  /** True when rebuilding from saved positions addresses it; a participant download is fetched instead. */
  readonly rebuild?: true
}

/** Says which store check has held history up, and what the operator can do about it [DON-389]. */
function describeOverdue(blockers: readonly string[], lastFailure: string | null): OverdueReason | null {
  const has = (blocker: string) => blockers.includes(blocker)
  // Storage and reconciliation keep their own notices; a rebuild fixes neither.
  if (has('ingest_health_degraded') || has('ingest_outbox_pending') || has('history_reconciliation_incomplete')) return null
  if (has('backfill_incomplete')) {
    return {
      what: 'participant history has not finished downloading',
      effect: 'Earlier positions may be missing.',
      instruction: `${lastFailure === null ? '' : `${lastFailure} `}Tracking keeps retrying.`,
    }
  }
  return {
    what: 'the line has not finished rebuilding',
    effect: 'Part of it may be out of date.',
    instruction: 'Press Retry to rebuild it.',
    rebuild: true,
  }
}

/** Words for what asking tracking to fetch participant history achieved. */
function describeFetchOutcome(outcome: ParticipantHistoryRetryOutcome, listFinished: boolean, historyNote: string): string {
  if (outcome.kind === 'unavailable') return outcome.reason
  // Nothing left to fetch is not the same as nothing missing [audit S1].
  if (outcome.kind === 'complete') {
    return listFinished ? `Participant history has finished loading${historyNote}.`
      : 'SAR Tracker is still checking whether participant history has finished loading.'
  }
  const unfetchable = outcome.unfetchableDeviceCount
  return `Fetching participant history.${unfetchable > 0 ? ` ${unfetchable} device(s) cannot be fetched.` : ''}`
}
