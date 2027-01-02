import { memo, useState } from 'react'
import { ReplayMapView } from '../features/mission-review/replay-map-view'

import { useReviewFailureStore } from '../features/mission-review/review-failure-store'
import { useSearchRecordSaveStore } from '../features/mission-review/search-record-save-store'
import type {
  MissionReplayRuntimeState,
  MissionReviewController,
  MissionReviewRuntimeState,
} from '../features/mission-review/start-mission-review-runtime'
import type { MissionReplayReadResult } from '../infrastructure/mission-store/tauri-mission-store'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT, SAVED_NOTES_LIMIT } from '../lib/saved-text-limit'
import { formatOperatorLocalTimestamp } from '../features/tracking/operator-time'
import {
  formatDublinDateTimeLocal,
  getDublinLocalTimeChoices,
  parseDublinDateTimeLocal,
  type DublinLocalTimeChoice,
} from '../features/mission-review/dublin-local-time'

/** Keep the same page and its local-time formatting across map progress and live updates. */
const ReplayTrackRows = memo(function ReplayTrackRows(result: Pick<NonNullable<MissionReplayRuntimeState['result']>, 'tracks' | 'timezone'>) {
  return result.tracks.map((track) => <div className="grid gap-1 rounded-xl border border-stone-800 bg-stone-950/40 p-3 text-xs text-stone-300 md:grid-cols-[minmax(9rem,1fr)_minmax(12rem,1.5fr)]" data-testid={`mission-replay-track-${track.evidence_id}`} key={track.evidence_id}>
    <strong className="text-stone-100">{track.source_type === 'traccar_fix' ? 'Traccar fixTime' : 'GPX source time'}{track.map_removal === undefined ? '' : track.map_removal === 'removed' ? ' · removed from the map' : ' · removed from the map later'}</strong>
    <span>{formatReplayTime(track.effective_at, result.timezone)}</span>
    <span className="font-mono">{track.lat.toFixed(6)}, {track.lon.toFixed(6)}</span>
    <span className="font-mono text-stone-500">{track.track_id}</span>
  </div>)
})

/** Read-only data-known-at-T surface that never mutates the operational live map. */
export function MissionReplayTab(props: {
  readonly controller: MissionReviewController | null
  readonly missionEndTime: string
  readonly replay: MissionReplayRuntimeState
}) {
  const result = props.replay.result
  const [liveDefaultTime, setLiveDefaultTime] = useState(props.missionEndTime)
  const acceptedSelectedTime = result?.selectedTime
    ?? props.replay.selectedTime
    ?? liveDefaultTime
  const replayScopeKey = JSON.stringify([
    acceptedSelectedTime,
    result?.deviceFilterIds ?? [],
    result?.outingFilterIds ?? [],
  ])
  const [selectedLocalTime, setSelectedLocalTime] = useAuthoritativeDraft(
    formatDublinDateTimeLocal(acceptedSelectedTime),
    replayScopeKey,
  )
  const [selectedOffsetMinutes, setSelectedOffsetMinutes] = useAuthoritativeDraft<DublinLocalTimeChoice['offsetMinutes'] | null>(
    initialDublinOffsetChoice(acceptedSelectedTime),
    replayScopeKey,
  )
  const [deviceFilterIds, setDeviceFilterIds] = useAuthoritativeDraft<readonly string[]>(
    result?.deviceFilterIds ?? [],
    replayScopeKey,
  )
  const [outingFilterIds, setOutingFilterIds] = useAuthoritativeDraft<readonly string[]>(
    result?.outingFilterIds ?? [],
    replayScopeKey,
  )
  const [outingFilterSearch, setOutingFilterSearch] = useAuthoritativeDraft(
    props.replay.outingFilters.search,
    searchPageDraftKey(props.replay.outingFilters),
  )
  const selectedTime = readDublinSelection(selectedLocalTime, selectedOffsetMinutes)
  const localTimeChoices = readDublinChoices(selectedLocalTime)

  return <div className="space-y-4" data-testid="mission-replay-workspace">
    <section className="rounded-2xl border border-sky-400/40 bg-sky-400/10 p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-sky-200">
            {props.replay.mode === 'live' ? 'Live map context' : 'Replay — data known at selected time'}
          </p>
          <p className="mt-2 text-sm text-stone-200">Replay is read-only and does not change the live map. It does not check whether live positions are arriving: read the tracking status in the top bar for that.</p>
        </div>
        {props.replay.mode === 'replay' ? <button className="rounded-lg border border-sky-300/50 px-3 py-2 text-xs font-semibold text-sky-100" data-testid="mission-replay-return-live" onClick={() => {
          setLiveDefaultTime(props.missionEndTime)
          props.controller?.returnToLive()
        }} type="button">Return to Live / now</button> : null}
      </div>
    </section>
    <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5">
      <label className="text-[11px] font-bold uppercase tracking-wider text-stone-400" htmlFor="mission-replay-time">Selected local time — Europe/Dublin</label>
      <div className="mt-3 flex flex-wrap gap-3">
        <input className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 font-mono text-sm text-stone-100" data-testid="mission-replay-time" id="mission-replay-time" onChange={(event) => { setSelectedLocalTime(event.target.value); setSelectedOffsetMinutes(null) }} step="0.001" type="datetime-local" value={selectedLocalTime} />
        {localTimeChoices.length > 1 ? <label className="text-xs text-stone-300">Repeated clock time
          <select className="ml-2 rounded-lg border border-stone-700 bg-stone-950 px-3 py-2" data-testid="mission-replay-time-offset" onChange={(event) => setSelectedOffsetMinutes(event.target.value === '' ? null : Number(event.target.value) as DublinLocalTimeChoice['offsetMinutes'])} value={selectedOffsetMinutes ?? ''}>
            <option value="">Choose exact occurrence</option>
            <option value="60">First occurrence · Irish Summer Time (UTC+01)</option>
            <option value="0">Second occurrence · Greenwich Mean Time (UTC+00)</option>
          </select>
        </label> : null}
        <button className="rounded-lg bg-amber-500 px-4 py-2 text-xs font-bold text-[#0c0a09] disabled:opacity-40" data-testid="mission-replay-seek" disabled={selectedTime.iso === null || props.controller === null || props.replay.loading} onClick={() => selectedTime.iso === null ? undefined : void props.controller?.seekReplay(selectedTime.iso, {
          ...(deviceFilterIds.length === 0 ? {} : { deviceIds: deviceFilterIds }),
          ...(outingFilterIds.length === 0 ? {} : { outingIds: outingFilterIds }),
        }, true)} type="button">{props.replay.loading ? 'Loading evidence…' : 'Replay data known at this time'}</button>
      </div>
      {selectedTime.error === null ? null : <p className="mt-3 text-sm text-rose-200" data-testid="mission-replay-time-error" role="alert">{selectedTime.error}</p>}
    </section>
    {props.replay.error !== null ? <p className="rounded-xl border border-rose-400/40 bg-rose-400/10 p-4 text-sm text-rose-100" data-testid="mission-replay-error" role="alert">Replay is incomplete: {props.replay.error}. The live map has not been changed.</p> : null}
    {result !== null ? <>
      {props.replay.mapEvidence && <ReplayMapView key={`${result.missionId}:${result.selectedTime}`} evidence={props.replay.mapEvidence} />}
      <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="mission-replay-display-filters">
        <p className="text-[11px] font-bold uppercase tracking-wider text-stone-400">Display-only track filters</p>
        <p className="mt-2 text-xs text-stone-400">These filters narrow exact track and static GPX evidence only. They never alter reconstructed mission state.</p>
        {result.limitations.some((item) => item.code === 'undated_gpx_static') ? <p className="mt-2 text-xs font-medium text-amber-200">Undated GPX remains static and is excluded from precise replay.</p> : null}
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <ReplayFilterGroup
            label="Traccar devices"
            onChange={setDeviceFilterIds}
            options={result.availableDeviceIds}
            selected={deviceFilterIds}
            testIdPrefix="mission-replay-device-filter"
          />
          <ReplayFilterGroup
            label="GPX outings"
            onChange={setOutingFilterIds}
            options={[...new Set([...outingFilterIds, ...result.availableOutingIds])]}
            selected={outingFilterIds}
            testIdPrefix="mission-replay-outing-filter"
          />
        </div>
        <div className="mt-3 rounded-xl border border-stone-800 p-3">
          <p className="text-xs text-stone-400" data-testid="mission-replay-outing-filter-page-status">Showing {props.replay.outingFilters.visibleCount} of {props.replay.outingFilters.totalCount.toLocaleString()} eligible outings · page {props.replay.outingFilters.pageNumber}. Selected outings from other pages remain active above.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <input className="min-w-56 rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-outing-filter-search" maxLength={120} onChange={(event) => setOutingFilterSearch(event.target.value)} placeholder="Search outing identity" value={outingFilterSearch} />
            <button className="rounded-lg border border-stone-600 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-outing-filter-search-apply" disabled={props.replay.outingFilters.loading} onClick={() => void props.controller?.searchReplayOutingFilters(outingFilterSearch)} type="button">Search outings</button>
            {props.replay.outingFilters.pageNumber > 1 ? <button className="rounded-lg border border-stone-600 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-outing-filter-first" disabled={props.replay.outingFilters.loading} onClick={() => void props.controller?.returnToFirstReplayOutingFilters()} type="button">First matching page</button> : null}
            {props.replay.outingFilters.hasMore ? <button className="rounded-lg border border-stone-600 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-outing-filter-next" disabled={props.replay.outingFilters.loading} onClick={() => void props.controller?.loadNextReplayOutingFilters()} type="button">Next matching outings</button> : null}
          </div>
        </div>
        <button className="mt-4 rounded-lg border border-amber-400/50 px-3 py-2 text-xs font-semibold text-amber-100" data-testid="mission-replay-apply-filters" disabled={selectedTime.iso === null || props.controller === null || props.replay.loading} onClick={() => selectedTime.iso === null ? undefined : void props.controller?.seekReplay(selectedTime.iso, {
          ...(deviceFilterIds.length === 0 ? {} : { deviceIds: deviceFilterIds }),
          ...(outingFilterIds.length === 0 ? {} : { outingIds: outingFilterIds }),
        }, true)} type="button">Apply display filters</button>
      </section>
      <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5">
        <div className="flex justify-between gap-4"><p className="font-mono text-sm text-stone-200">{result.tracks.length.toLocaleString()} / {result.totalTrackCount.toLocaleString()} dated points</p><span className="font-mono text-xs text-stone-400">{Math.round(result.progress * 100)}%</span></div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-stone-800" role="progressbar" aria-valuenow={Math.round(result.progress * 100)}><div className="h-full bg-amber-400" style={{ width: `${result.progress * 100}%` }} /></div>
        <p className="mt-2 text-xs text-stone-400">Showing dated points {Number(result.trackCursor) + 1}–{Number(result.trackCursor) + result.tracks.length} of {result.totalTrackCount.toLocaleString()}.</p>
        <div className="mt-4 flex gap-3">
          {result.previousCursor !== null ? <button className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-load-previous" disabled={props.replay.loadingMore} onClick={() => void props.controller?.loadPreviousReplayChunk()} type="button">Earlier exact page</button> : null}
          {result.nextCursor !== null ? <button className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-load-more" disabled={props.replay.loadingMore} onClick={() => void props.controller?.loadNextReplayChunk()} type="button">{props.replay.loadingMore ? 'Loading next exact page…' : 'Later exact page'}</button> : null}
        </div>
      </section>
      {result.limitations.map((item) => <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4 text-sm text-amber-100" data-testid={`mission-replay-limitation-${item.code}`} key={item.code}><strong>Evidence limitation:</strong> {item.message}</p>)}
      <div className="grid gap-4 md:grid-cols-4">
        <Metric label="Versioned objects" value={result.totalObjectCount} />
        <Metric label="Outing states" value={result.objectTypeCounts.outing ?? 0} />
        <Metric label="Dated track points" value={result.totalTrackCount} />
        <Metric label="Static undated GPX" value={result.staticGpxPointCount} />
      </div>
      <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="mission-replay-reconstructed-state">
        <p className="text-[11px] font-bold uppercase tracking-wider text-stone-400">Reconstructed mission evidence</p>
        <p className="mt-2 text-sm text-stone-200">
          Known by {formatExactReplayTime(result.selectedTime, result.timezone)} · {result.participants?.length ?? 0} active participants · lifecycle {formatLifecycle(result.missionLifecycle)}
        </p>
        {result.objects.length === 0 ? <p className="mt-3 text-sm text-stone-400">{result.limitations.some((item) => item.code === 'browser_harness_version_history_unavailable')
          ? 'Versioned mission-object history is unavailable in browser validation; no absence claim is made.'
          : 'No versioned mission objects were known at this time.'}</p> : <div className="mt-3 space-y-2">
          {result.objects.map((item) => <div className="rounded-xl border border-stone-800 bg-stone-950/40 p-3" data-testid={`mission-replay-object-${item.object_type}-${item.object_id}`} key={`${item.object_type}:${item.object_id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm text-stone-100">{humanize(item.object_type)} · {readObjectName(item.state, item.object_id)}</strong><span className="font-mono text-[11px] text-stone-400">revision {item.version_sequence} · {item.operation}</span></div>
            <p className="mt-2 text-xs text-stone-400">Effective {formatReplayTime(item.effective_at, result.timezone)} · recorded {formatReplayTime(item.recorded_at, result.timezone)} · {item.completeness.replace('_', ' ')}</p>
          </div>)}
        </div>}
        <p className="mt-3 text-xs text-stone-400">Showing reconstructed objects {Number(result.objectCursor) + 1}–{Number(result.objectCursor) + result.objects.length} of {result.totalObjectCount.toLocaleString()}.</p>
        <div className="mt-3 flex gap-3">
          {result.objectCursor !== '0' ? <button className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-objects-previous" disabled={props.replay.loadingMore} onClick={() => void props.controller?.loadPreviousReplayObjects()} type="button">Earlier object page</button> : null}
          {result.nextObjectCursor !== null ? <button className="rounded-lg border border-stone-600 bg-stone-800 px-3 py-2 text-xs text-stone-100" data-testid="mission-replay-objects-next" disabled={props.replay.loadingMore} onClick={() => void props.controller?.loadNextReplayObjects()} type="button">Later object page</button> : null}
        </div>
      </section>
      <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="mission-replay-exact-track-evidence">
        <p className="text-[11px] font-bold uppercase tracking-wider text-stone-400">Exact dated track evidence loaded</p>
        {(result.hasSuspectTracking || result.tracks.some(track => track.source_type === 'traccar_fix' && track.lat === 0 && track.lon === 0)) &&
          <p className="mt-2 text-sm text-amber-200">Traccar reports of exactly 0,0 are suspect. They remain in this record and are excluded from the map.</p>}
        {result.tracks.length === 0 ? <p className="mt-3 text-sm text-stone-400">{result.deviceFilterIds.length > 0 || result.outingFilterIds.length > 0
          ? 'No precisely dated track evidence matched the active display filters at this time.'
          : 'No precisely dated track evidence was known and eligible at this time.'}</p> : <div className="mt-3 max-h-80 space-y-2 overflow-y-auto">
          <ReplayTrackRows tracks={result.tracks} timezone={result.timezone} />
        </div>}
      </section>
      <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="mission-replay-static-gpx-evidence">
        <p className="text-[11px] font-bold uppercase tracking-wider text-stone-400">Static / undated GPX evidence</p>
        {result.staticGpxEvidence.length === 0 ? <p className="mt-3 text-sm text-stone-400">No static GPX evidence was eligible at this time.</p> : result.staticGpxEvidence.map((entry) => <div className="mt-3 rounded-xl border border-stone-800 bg-stone-950/40 p-3 text-xs text-stone-300" key={`${entry.import_id}:${entry.revision_sequence}`}>
          <strong className="text-stone-100">{entry.display_name}</strong>
          <p className="mt-1">{entry.static_point_count.toLocaleString()} undated points · outing {entry.outing_id ?? 'Unassigned'} · revision {entry.revision_sequence}</p>
          <p className="mt-1 font-mono text-stone-500">SHA-256 {entry.content_sha256 ?? 'legacy source hash unavailable'} · {entry.rejection_count} retained rejections</p>
        </div>)}
      </section>
    </> : null}
  </div>
}

/** Coordinator entry and revision display for stable areas, assignments, and repeated passes. */
export function SearchOperationsTab(props: {
  readonly controller: MissionReviewController | null
  /** The mission these records belong to, named in the notice if a save fails. */
  readonly mission: { readonly id: string; readonly name: string }
  readonly operations: MissionReviewRuntimeState['searchOperations']
  readonly readOnly: boolean
  readonly hideMutationControls: boolean
  readonly reviewBusy: boolean
  readonly writeBlocked: boolean
}) {
  const [teamId, setTeamId] = useState('')
  const [coordinatorName, setCoordinatorName] = useState('')
  const [outcome, setOutcome] = useState<'full' | 'partial' | 'aborted'>('partial')
  const [selectedAreaId, setSelectedAreaId] = useState('')
  const [selectedOutingId, setSelectedOutingId] = useState('')
  const [selectedAssignmentId, setSelectedAssignmentId] = useState('')
  const [assignmentParticipantIds, setAssignmentParticipantIds] = useState('')
  const [passParticipantIds, setPassParticipantIds] = useState('')
  const [clueIds, setClueIds] = useState('')
  const [trackEvidenceIds, setTrackEvidenceIds] = useState('')
  const [assignmentNotes, setAssignmentNotes] = useState('')
  const [passNotes, setPassNotes] = useState('')
  const [passStartedLocal, setPassStartedLocal] = useState('')
  const [passEndedLocal, setPassEndedLocal] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const saving = useSearchRecordSaveStore((state) => state.saving[props.mission.id] ?? null)
  const entryDisabled = props.readOnly || props.reviewBusy || props.writeBlocked || saving !== null
  const [areaSearch, setAreaSearch] = useAuthoritativeDraft(
    props.operations.pages.areas.search,
    searchPageDraftKey(props.operations.pages.areas),
  )
  const [outingSearch, setOutingSearch] = useAuthoritativeDraft(
    props.operations.pages.outings.search,
    searchPageDraftKey(props.operations.pages.outings),
  )
  const [assignmentSearch, setAssignmentSearch] = useAuthoritativeDraft(
    props.operations.pages.assignments.search,
    searchPageDraftKey(props.operations.pages.assignments),
  )
  const [passSearch, setPassSearch] = useAuthoritativeDraft(
    props.operations.pages.passes.search,
    searchPageDraftKey(props.operations.pages.passes),
  )
  const area = props.operations.areas.find((entry) => entry.id === selectedAreaId) ?? null
  const outing = props.operations.outings.find((entry) => entry.id === selectedOutingId) ?? null
  const eligibleAssignments = props.operations.assignments.filter((entry) =>
    entry.search_area_id === area?.id && entry.outing_id === outing?.id)
  const assignment = eligibleAssignments.find((entry) => entry.id === selectedAssignmentId) ?? null

  const { reportFailure, clearFailure } = useReviewFailureStore.getState()
  // Measured as they are sent: names as typed, notes trimmed, in stored bytes [DON-478].
  const coordinatorTooLong = describeSavedTextOverLimit('Coordinator name', coordinatorName, SAVED_NAME_LIMIT)
  const teamTooLong = describeSavedTextOverLimit('Team / group', teamId, SAVED_NAME_LIMIT)
  const assignmentNotesTooLong = describeSavedTextOverLimit('Assignment notes', assignmentNotes.trim(), SAVED_NOTES_LIMIT)
  const passNotesTooLong = describeSavedTextOverLimit('Pass notes', passNotes.trim(), SAVED_NOTES_LIMIT)
  const { beginSave, endSave } = useSearchRecordSaveStore.getState()

  /** The id of an identical entry whose failure is still outstanding, or a new one for a separate record. */
  const recordIdFor = (failureKey: string): string =>
    useReviewFailureStore.getState().failures.find((failure) => failure.key === failureKey)?.recordId
      ?? crypto.randomUUID()

  const recordAssignment = async () => {
    if (props.readOnly || area === null || outing === null || props.controller === null) return
    setError(null)
    const input = {
      searchAreaId: area.id,
      outingId: outing.id,
      teamId,
      participantIds: parseIdList(assignmentParticipantIds),
      notes: emptyToNull(assignmentNotes),
      coordinatorName,
    }
    const failureKey = JSON.stringify(['assignment', props.mission.id, input])
    // A second click can arrive before the form is redrawn as disabled, so it is refused here too.
    if (!beginSave(props.mission.id, 'assignment')) return
    setMessage(null)
    let recordId: string | undefined
    try {
      // Refused here, but reported like any failed save so the entry can still be recovered.
      const tooLong = coordinatorTooLong ?? teamTooLong ?? assignmentNotesTooLong
      if (tooLong !== null) throw new Error(tooLong)
      recordId = recordIdFor(failureKey)
      await props.controller.recordSearchAssignment({ ...input, id: recordId })
      clearFailure(failureKey)
      setMessage('Assignment recorded as a revision-safe operational record.')
    } catch (nextError) {
      const reason = nextError instanceof Error ? nextError.message : 'Assignment could not be recorded.'
      setError(reason)
      reportFailure({
        key: failureKey,
        recordId,
        kind: 'assignment',
        missionName: props.mission.name,
        reason,
        details: [
          `Search area: ${area.name} (${area.id})`,
          `Outing: ${outing.label}, started ${formatReplayTime(outing.started_at, 'Europe/Dublin')}`,
          `Team: ${teamId}`,
          `Coordinator: ${coordinatorName}`,
          ...detailLine('Participants', assignmentParticipantIds),
          ...detailLine('Notes', assignmentNotes),
        ],
      })
    } finally {
      endSave(props.mission.id)
    }
  }
  const recordPass = async () => {
    if (props.readOnly || area === null || assignment === null || props.controller === null) return
    setError(null)
    let startedAt: string
    let endedAt: string | null
    try {
      startedAt = parseDublinDateTimeLocal(passStartedLocal)
      endedAt = passEndedLocal.trim() === '' ? null : parseDublinDateTimeLocal(passEndedLocal)
    } catch (invalidTime) {
      setError(invalidTime instanceof Error ? invalidTime.message : 'Enter valid Europe/Dublin pass times.')
      return
    }
    const input = {
      searchAreaId: area.id,
      assignmentId: assignment.id,
      startedAt,
      endedAt,
      outcome,
      notes: emptyToNull(passNotes),
      coordinatorName,
      participantIds: parseIdList(passParticipantIds),
      clueIds: parseIdList(clueIds),
      trackEvidenceIds: parseIdList(trackEvidenceIds),
    }
    const failureKey = JSON.stringify(['pass', props.mission.id, input])
    if (!beginSave(props.mission.id, 'pass')) return
    setMessage(null)
    let recordId: string | undefined
    try {
      const tooLong = coordinatorTooLong ?? passNotesTooLong
      if (tooLong !== null) throw new Error(tooLong)
      recordId = recordIdFor(failureKey)
      await props.controller.recordSearchPass({ ...input, id: recordId })
      clearFailure(failureKey)
      setMessage(`Coordinator-declared ${outcome} pass recorded. Geometry did not set the outcome.`)
    } catch (nextError) {
      const reason = nextError instanceof Error ? nextError.message : 'Search pass could not be recorded.'
      setError(reason)
      reportFailure({
        key: failureKey,
        recordId,
        kind: 'pass',
        missionName: props.mission.name,
        reason,
        details: [
          `Search area: ${area.name} (${area.id})`,
          ...(outing === null ? [] : [`Outing: ${outing.label}, started ${formatReplayTime(outing.started_at, 'Europe/Dublin')}`]),
          `Team: ${assignment.team_id}`,
          `Assignment: ${assignment.id}`,
          `Outcome: ${outcome}`,
          `Time: ${formatEnteredTime(startedAt)} to ${endedAt === null ? 'not entered' : formatEnteredTime(endedAt)}`,
          `Coordinator: ${coordinatorName}`,
          ...detailLine('Participants', passParticipantIds),
          ...detailLine('Clues', clueIds),
          ...detailLine('Tracks', trackEvidenceIds),
          ...detailLine('Notes', passNotes),
        ],
      })
    } finally {
      endSave(props.mission.id)
    }
  }

  return <div className="space-y-4" data-testid="search-operations-workspace">
    <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5"><p className="text-[11px] font-bold uppercase tracking-wider text-stone-400">Stable search operations</p><p className="mt-2 text-sm text-stone-300">Areas keep one stable identity across revisions and repeated assignments. Pass outcomes are coordinator-entered declarations; coverage is advisory only.</p></section>
    <section className="grid gap-3 rounded-2xl border border-stone-800 bg-stone-900/30 p-5 md:grid-cols-2" data-testid="search-operation-page-controls">
      <SearchPageNavigator controller={props.controller} disabled={props.reviewBusy} kind="areas" label="Search areas" onSearchChange={setAreaSearch} page={props.operations.pages.areas} search={areaSearch} />
      <SearchPageNavigator controller={props.controller} disabled={props.reviewBusy} kind="outings" label="Outings" onSearchChange={setOutingSearch} page={props.operations.pages.outings} search={outingSearch} />
      <SearchPageNavigator controller={props.controller} disabled={props.reviewBusy} kind="assignments" label="Assignments" onSearchChange={setAssignmentSearch} page={props.operations.pages.assignments} search={assignmentSearch} />
      <SearchPageNavigator controller={props.controller} disabled={props.reviewBusy} kind="passes" label="Recorded passes" onSearchChange={setPassSearch} page={props.operations.pages.passes} search={passSearch} />
    </section>
    {props.reviewBusy ? <p className="text-xs text-stone-400" data-testid="search-operations-refreshing" role="status">Updating retained Search Operations evidence…</p> : null}
    {props.writeBlocked ? <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4 text-sm text-amber-100" data-testid="search-operations-write-blocked">Evidence entry is disabled until failed evidence reads recover. Retry a failed page with First or Search; a Review error requires Review refresh.</p> : null}
    {props.readOnly ? <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4 text-sm text-amber-100" data-testid="search-operations-read-only">This finished or finalized mission is permanently read-only. Retained assignments and passes remain visible for evidence review; new records require an active mission.</p> : null}
    {!props.hideMutationControls && props.operations.areas.length > 0 ? <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="search-operation-entry">
      <p className="mb-3 text-xs font-medium text-amber-200">Pass outcomes are coordinator-declared. Coverage remains advisory only and never declares an area searched.</p>
      <fieldset
        aria-disabled={entryDisabled}
        className={entryDisabled ? 'opacity-50' : undefined}
        disabled={entryDisabled}
      >
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-xs text-stone-300">Search area<select className="mt-1 w-full bg-stone-950 p-2" data-testid="search-operation-area" onChange={(event) => { setSelectedAreaId(event.target.value); setSelectedAssignmentId('') }} value={area?.id ?? ''}><option value="">Select search area</option>{props.operations.areas.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></label>
        <label className="text-xs text-stone-300">Outing<select className="mt-1 w-full bg-stone-950 p-2" data-testid="search-operation-outing" onChange={(event) => { setSelectedOutingId(event.target.value); setSelectedAssignmentId('') }} value={outing?.id ?? ''}><option value="">Select outing</option>{props.operations.outings.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
        <input className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100" data-testid="search-operation-coordinator" maxLength={SAVED_NAME_LIMIT} onChange={(event) => setCoordinatorName(event.target.value)} placeholder="Coordinator name" value={coordinatorName} />
        <SavedTextProblem problem={coordinatorTooLong} />
        <input className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100" data-testid="search-assignment-team" maxLength={SAVED_NAME_LIMIT} onChange={(event) => setTeamId(event.target.value)} placeholder="Team / group identity" value={teamId} />
        <SavedTextProblem problem={teamTooLong} />
        <input className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100" data-testid="search-assignment-participants" maxLength={40_200} onChange={(event) => setAssignmentParticipantIds(event.target.value)} placeholder="Participant IDs, comma separated" value={assignmentParticipantIds} />
        <input className="rounded-lg border border-stone-700 bg-stone-950 px-3 py-2 text-sm text-stone-100" data-testid="search-assignment-notes" maxLength={SAVED_NOTES_LIMIT} onChange={(event) => setAssignmentNotes(event.target.value)} placeholder="Assignment notes" value={assignmentNotes} />
        <SavedTextProblem problem={assignmentNotesTooLong} />
      </div>
      <button className="mt-3 disabled:opacity-40" data-testid="search-assignment-record" disabled={props.readOnly || area === null || outing === null || teamId.trim() === '' || coordinatorName.trim() === ''} onClick={() => void recordAssignment()} type="button">Record assignment for selected area and outing</button>
      <div className="mt-5 grid gap-3 md:grid-cols-2">
        <label className="text-xs text-stone-300">Assignment<select className="mt-1 w-full bg-stone-950 p-2" data-testid="search-pass-assignment" onChange={(event) => setSelectedAssignmentId(event.target.value)} value={assignment?.id ?? ''}><option value="">Select assignment</option>{eligibleAssignments.map((entry) => <option key={entry.id} value={entry.id}>{entry.team_id} · {entry.id}</option>)}</select></label>
        <label className="text-xs text-stone-300">Coordinator-declared outcome<select className="mt-1 w-full bg-stone-950 p-2" data-testid="search-pass-outcome" onChange={(event) => setOutcome(event.target.value as typeof outcome)} value={outcome}><option value="full">Fully searched</option><option value="partial">Partially searched</option><option value="aborted">Aborted</option></select></label>
        <label className="text-xs text-stone-300">Pass start — Europe/Dublin<input className="mt-1 w-full bg-stone-950 p-2" data-testid="search-pass-start" onChange={(event) => setPassStartedLocal(event.target.value)} step="0.001" type="datetime-local" value={passStartedLocal} /></label>
        <label className="text-xs text-stone-300">Pass end — Europe/Dublin (required for a declared outcome)<input className="mt-1 w-full bg-stone-950 p-2" data-testid="search-pass-end" onChange={(event) => setPassEndedLocal(event.target.value)} required step="0.001" type="datetime-local" value={passEndedLocal} /></label>
        <input className="bg-stone-950 p-2" data-testid="search-pass-participants" maxLength={40_200} onChange={(event) => setPassParticipantIds(event.target.value)} placeholder="Participant IDs, comma separated" value={passParticipantIds} />
        <input className="bg-stone-950 p-2" data-testid="search-pass-clues" maxLength={40_200} onChange={(event) => setClueIds(event.target.value)} placeholder="Clue IDs, comma separated" value={clueIds} />
        <input className="bg-stone-950 p-2" data-testid="search-pass-tracks" maxLength={40_200} onChange={(event) => setTrackEvidenceIds(event.target.value)} placeholder="Track evidence IDs, comma separated" value={trackEvidenceIds} />
        <input className="bg-stone-950 p-2" data-testid="search-pass-notes" maxLength={SAVED_NOTES_LIMIT} onChange={(event) => setPassNotes(event.target.value)} placeholder="Pass notes" value={passNotes} />
        <SavedTextProblem problem={passNotesTooLong} />
      </div>
      <button className="mt-3 rounded-lg bg-amber-500 px-3 py-2 text-xs font-bold text-[#0c0a09] disabled:opacity-40" data-testid="search-pass-record" disabled={props.readOnly || assignment === null || coordinatorName.trim() === '' || passStartedLocal.trim() === '' || passEndedLocal.trim() === ''} onClick={() => void recordPass()} type="button">Record coordinator-declared completed pass</button>
      </fieldset>
      {saving !== null ? <p className="mt-3 text-sm text-stone-200" data-testid="search-operation-saving" role="status">Saving the {saving}… Wait for this to finish before recording another.</p> : null}
      {message !== null ? <p className="mt-3 text-sm text-emerald-200" data-testid="search-operation-feedback">{message}</p> : null}
      {error !== null ? <p className="mt-3 text-sm text-rose-200" data-testid="search-operation-error" role="alert">{error}</p> : null}
    </section> : null}
    {props.operations.areas.length === 0 ? <p className="text-sm text-stone-400">No stable search areas match this bounded page.</p> : props.operations.areas.map((entry) => <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid={`search-area-${entry.id}`} key={entry.id}><h3 className="font-semibold text-stone-100">{entry.name}</h3><p className="mt-1 font-mono text-[11px] text-stone-500">Stable area {entry.id} · geometry revision {entry.version_sequence}</p></section>)}
    <section className="rounded-2xl border border-stone-800 bg-stone-900/30 p-5" data-testid="search-pass-page">
      <h3 className="font-semibold text-stone-100">Coordinator-declared pass evidence</h3>
      <p className="mt-1 text-xs text-stone-400">This is the current bounded pass page. Use search or continuation above to reach every retained pass.</p>
      {props.operations.passes.length === 0 ? <p className="mt-3 text-sm text-stone-400">No passes match this page.</p> : props.operations.passes.map((pass) => <div className="mt-3 rounded-xl border border-stone-800 p-3 text-sm" data-testid={`search-pass-${pass.id}`} key={pass.id}><p><strong>Coordinator-declared: {pass.outcome}</strong> · revision {pass.version_sequence}</p><p className="mt-1 text-xs text-stone-400">{formatReplayTime(pass.started_at, 'Europe/Dublin')} → {pass.ended_at === null ? 'active' : formatReplayTime(pass.ended_at, 'Europe/Dublin')}</p><p className="mt-1 font-mono text-[11px] text-stone-500">Area {pass.search_area_id} · assignment {pass.assignment_id}</p><p className="mt-1 text-xs text-stone-500">Links: {pass.participant_count} participants · {pass.clue_count} clues · {pass.track_evidence_count} tracks</p></div>)}
    </section>
  </div>
}

/** Names a field that is too long to save, on its own row so it never sits under another field. */
function SavedTextProblem({ problem }: { readonly problem: string | null }) {
  return problem === null ? null : <p className="text-xs text-rose-300 md:col-span-2" role="alert">{problem}</p>
}

/** A pass time exactly as the form holds it, with any fraction of a second, so it can be entered again. */
function formatEnteredTime(value: string): string {
  return `${formatDublinDateTimeLocal(value).replace('T', ' ')} (Europe/Dublin)`
}

/** One "Label: value" line, or nothing when the coordinator left the field empty. */
function detailLine(label: string, value: string): readonly string[] {
  return value.trim() === '' ? [] : [`${label}: ${value.trim()}`]
}

/** Bounded searchable page controls for one Search Operations evidence class. */
function SearchPageNavigator(props: {
  readonly controller: MissionReviewController | null
  readonly disabled: boolean
  readonly kind: 'areas' | 'assignments' | 'outings' | 'passes'
  readonly label: string
  readonly onSearchChange: (value: string) => void
  readonly page: MissionReviewRuntimeState['searchOperations']['pages']['areas']
  readonly search: string
}) {
  return <div className="rounded-xl border border-stone-800 p-3" data-testid={`search-operation-${props.kind}-page-controls`}>
    <p className="text-xs font-semibold text-stone-200">{props.label}</p>
    <p className="mt-1 text-[11px] text-stone-500">Showing {props.page.visibleCount} of {props.page.totalCount.toLocaleString()} · page {props.page.pageNumber}</p>
    <div className="mt-2 flex flex-wrap gap-2">
      <input className="min-w-44 flex-1 rounded-lg border border-stone-700 bg-stone-950 px-2 py-1 text-xs text-stone-100" data-testid={`search-operation-${props.kind}-search`} disabled={props.disabled} maxLength={120} onChange={(event) => props.onSearchChange(event.target.value)} placeholder={`Search ${props.label.toLowerCase()}`} value={props.search} />
      <button className="rounded-lg border border-stone-600 px-2 py-1 text-xs" data-testid={`search-operation-${props.kind}-search-apply`} disabled={props.disabled || props.page.loading} onClick={() => void props.controller?.searchSearchOperations(props.kind, props.search)} type="button">Search</button>
      {props.page.pageNumber > 1 || props.page.error ? <button className="rounded-lg border border-stone-600 px-2 py-1 text-xs" data-testid={`search-operation-${props.kind}-first`} disabled={props.disabled || props.page.loading} onClick={() => void props.controller?.returnToFirstSearchOperations(props.kind)} type="button">First</button> : null}
      {props.page.hasMore ? <button className="rounded-lg border border-stone-600 px-2 py-1 text-xs" data-testid={`search-operation-${props.kind}-next`} disabled={props.disabled || props.page.loading} onClick={() => void props.controller?.loadNextSearchOperations(props.kind)} type="button">Next</button> : null}
    </div>
    {props.page.error ? <p role="alert" className="mt-2 text-xs text-amber-200">{props.page.error}</p> : null}
  </div>
}

/** Renders one bounded multi-select used only to narrow replay track display. */
function ReplayFilterGroup(props: {
  readonly label: string
  readonly options: readonly string[]
  readonly selected: readonly string[]
  readonly onChange: (selected: readonly string[]) => void
  readonly testIdPrefix: string
}) {
  return <fieldset className="rounded-xl border border-stone-800 p-3">
    <legend className="px-1 text-xs font-semibold text-stone-200">{props.label}</legend>
    {props.options.length === 0 ? <p className="text-xs text-stone-500">No eligible evidence sources at this time.</p> : <div className="mt-1 max-h-32 space-y-2 overflow-y-auto">
      {props.options.map((option) => <label className="flex items-center gap-2 text-xs text-stone-300" key={option}>
        <input
          checked={props.selected.includes(option)}
          data-testid={`${props.testIdPrefix}-${option}`}
          onChange={(event) => props.onChange(event.target.checked
            ? [...props.selected, option]
            : props.selected.filter((entry) => entry !== option))}
          type="checkbox"
        />
        <span className="font-mono">{option}</span>
      </label>)}
    </div>}
  </fieldset>
}

/** Keeps an editable draft only while it still belongs to the authoritative result that created it. */
function useAuthoritativeDraft<T>(authoritativeValue: T, ownerKey: string): readonly [T, (value: T) => void] {
  const [draft, setDraft] = useState(() => ({ ownerKey, value: authoritativeValue }))
  const value = draft.ownerKey === ownerKey ? draft.value : authoritativeValue
  return [value, (nextValue: T) => setDraft({ ownerKey, value: nextValue })]
}

/** Rebinds a search draft only when the backend accepts a different search scope. */
function searchPageDraftKey(page: MissionReviewRuntimeState['searchOperations']['pages']['areas']): string {
  return page.search
}

function Metric(props: { readonly label: string; readonly value: number }) {
  return <div className="rounded-xl border border-stone-800 bg-stone-950/40 p-4"><p className="text-[10px] uppercase text-stone-400">{props.label}</p><p className="mt-2 font-mono text-xl text-stone-100">{props.value.toLocaleString()}</p></div>
}

function readDublinSelection(
  value: string,
  offsetMinutes: DublinLocalTimeChoice['offsetMinutes'] | null = null,
): { readonly iso: string | null; readonly error: string | null } {
  try {
    return { iso: parseDublinDateTimeLocal(value, offsetMinutes ?? undefined), error: null }
  } catch (error) {
    return { iso: null, error: error instanceof Error ? error.message : 'Enter a valid Europe/Dublin time.' }
  }
}

function readDublinChoices(value: string): readonly DublinLocalTimeChoice[] {
  try {
    return getDublinLocalTimeChoices(value)
  } catch {
    return []
  }
}

function initialDublinOffsetChoice(value: string): DublinLocalTimeChoice['offsetMinutes'] | null {
  const canonical = new Date(value).toISOString()
  const local = formatDublinDateTimeLocal(canonical)
  return readDublinChoices(local).find((choice) => choice.iso === canonical)?.offsetMinutes ?? null
}

function parseIdList(value: string): readonly string[] {
  return [...new Set(value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== ''))]
}

function emptyToNull(value: string): string | null {
  return value.trim() === '' ? null : value.trim()
}

function formatReplayTime(value: string, timezone: string): string {
  return formatOperatorLocalTimestamp(value, { timeZone: timezone })
}

/** Shows any fraction of a second, because a change can become known partway through one. */
function formatExactReplayTime(value: string, timezone: string): string {
  const milliseconds = new Date(value).getUTCMilliseconds()
  const formatted = formatReplayTime(value, timezone)
  return milliseconds === 0 ? formatted : formatted.replace(' GMT', `.${String(milliseconds).padStart(3, '0')} GMT`)
}

/** Names every possible state rather than choosing one the evidence cannot prove. */
function formatLifecycle(lifecycle: MissionReplayReadResult['missionLifecycle']): string {
  if (!lifecycle) return 'unknown'
  return lifecycle.possible_states === undefined
    ? humanize(lifecycle.state)
    : `uncertain: ${lifecycle.possible_states.map(humanize).join(' or ')}`
}

function humanize(value: string): string {
  return value.replaceAll('_', ' ')
}

function readObjectName(state: Readonly<Record<string, unknown>>, fallback: string): string {
  for (const key of ['name', 'label', 'title']) {
    const value = state[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return fallback
}
