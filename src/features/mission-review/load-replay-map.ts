import type { MissionReplayReadInput, MissionReplayReadResult, MissionStore } from '../../infrastructure/mission-store/tauri-mission-store'
import { createReplayMapProjector, type ReplayMapProjection } from './project-replay-map-async'

export type ReplayMapState = {
  readonly status: 'loading' | 'ready' | 'partial' | 'error'
  readonly data: ReplayMapProjection | null
  readonly loaded: number
  readonly total: number
  readonly message: string
}

const EVIDENCE_CHANGED_MESSAGE = 'The mission record changed while this map was loading. The map shows the record as it was when loading started. Press Replay data known at this time again to include any changes.'

type ReplayMapStore = Pick<MissionStore, 'readMissionReplayTrackChunk' | 'readMissionReplayObjectChunk'
  | 'finishMissionReplayMapLoad'>

/**
 * Reports whether a store can serve one map load from one pinned snapshot. The
 * archive source refuses and audits any access to a method it does not define,
 * so presence must be tested before the method is read.
 */
export function supportsReplayMapSession(store: object): boolean {
  return 'finishMissionReplayMapLoad' in store && store.finishMissionReplayMapLoad !== undefined
}

/** Loads every selected-time page through existing read-only, generation-bound ports. */
export async function loadReplayMap(input: {
  readonly first: MissionReplayReadResult
  readonly store: ReplayMapStore
  /** The seek's request ID when that seek pinned the evidence this load continues. */
  readonly mapSession?: string
  readonly requestId: () => string
  readonly isCurrent: () => boolean
  readonly signal?: AbortSignal
  readonly publish: (state: ReplayMapState) => void
  readonly createProjector?: typeof createReplayMapProjector
}): Promise<void> {
  const first = input.first
  const isCurrent = () => !input.signal?.aborted && input.isCurrent()
  let trackCount = first.tracks.length
  let projector: ReturnType<typeof createReplayMapProjector> | undefined
  const objects = [...first.objects]
  const total = first.totalTrackCount + first.totalObjectCount
  const mapSession = first.replayGeneration === undefined ? undefined : input.mapSession
  const query: MissionReplayReadInput = {
    missionId: first.missionId, selectedTime: first.selectedTime,
    trackLimit: 1_000, objectLimit: 100,
    ...(first.replayGeneration === undefined ? {} : { replayGeneration: first.replayGeneration }),
    ...(mapSession === undefined ? {} : { mapSession }),
    ...(first.deviceFilterIds.length ? { deviceIds: first.deviceFilterIds } : {}),
    ...(first.outingFilterIds.length ? { outingIds: first.outingFilterIds } : {}),
  }
  /**
   * Live stores serve every page from one snapshot, which hides later changes.
   * This releases that snapshot and reports whether the stored evidence has moved.
   */
  const hasEvidenceChanged = async (): Promise<boolean> => {
    if (mapSession === undefined) return false
    const finished = await input.store.finishMissionReplayMapLoad!(
      { ...query, mapSession, totalTrackCount: first.totalTrackCount }, input.requestId())
    if (finished.missionId !== first.missionId || finished.selectedTime !== first.selectedTime
      || typeof finished.evidenceChanged !== 'boolean') throw new Error('Replay map could not confirm its evidence is current. Re-seek the selected time.')
    return finished.evidenceChanged
  }
  const publishProgress = () => input.publish({ status: 'loading', data: null,
    loaded: trackCount + objects.length, total, message: 'Loading selected-time map evidence…' })
  try {
    if (!isCurrent()) return
    publishProgress()
    if (!isCurrent()) return
    projector = (input.createProjector ?? createReplayMapProjector)(isCurrent)
    // Release encoded map bytes immediately, even if a cancelled store read has not settled.
    input.signal?.addEventListener('abort', projector.dispose, { once: true })
    if (trackCount) await projector.addTracks(first.tracks)
    let cursor = first.nextCursor
    const seen = new Set<string>()
    while (cursor !== null && isCurrent()) {
      if (seen.has(cursor)) throw new Error('Replay track continuation repeated. Re-seek the selected time.')
      seen.add(cursor)
      if (!input.store.readMissionReplayTrackChunk) throw new Error('Track continuation is unavailable.')
      const page = await input.store.readMissionReplayTrackChunk({ ...query, cursor }, input.requestId())
      if (!isCurrent()) return
      if (page.missionId !== first.missionId || page.selectedTime !== first.selectedTime || page.totalTrackCount !== first.totalTrackCount) throw new Error('Replay map snapshot changed. Re-seek the selected time.')
      trackCount += page.tracks.length
      await projector.addTracks(page.tracks)
      if (!isCurrent()) return
      cursor = page.nextCursor
      publishProgress()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    let objectCursor = first.nextObjectCursor
    seen.clear()
    while (objectCursor !== null && isCurrent()) {
      if (seen.has(objectCursor)) throw new Error('Replay object continuation repeated. Re-seek the selected time.')
      seen.add(objectCursor)
      if (!input.store.readMissionReplayObjectChunk) throw new Error('Object continuation is unavailable.')
      const page = await input.store.readMissionReplayObjectChunk({ ...query, objectCursor }, input.requestId())
      projector.checkActive()
      if (page.missionId !== first.missionId || page.selectedTime !== first.selectedTime || page.totalObjectCount !== first.totalObjectCount) throw new Error('Replay object snapshot changed. Re-seek the selected time.')
      objects.push(...page.objects)
      objectCursor = page.nextObjectCursor
      publishProgress()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    for (let index = 0; index < objects.length && isCurrent(); index += 1) {
      const object = objects[index]!
      if (object.state._state_details_omitted !== true || (object.object_type !== 'marker'
        && object.object_type !== 'drawing' && object.object_type !== 'search_area')) continue
      if (!input.store.readMissionReplayObjectChunk) throw new Error('Full map geometry is unavailable.')
      let offset: number | null = 0
      let totalCharacters: number | undefined
      const fragments: string[] = []
      while (offset !== null && isCurrent()) {
        const page = await input.store.readMissionReplayObjectChunk({ ...query,
          objectDetails: { objectType: object.object_type, objectId: object.object_id, offset },
        }, input.requestId())
        projector.checkActive()
        const detail = page.objectDetails
        if (page.missionId !== first.missionId || page.selectedTime !== first.selectedTime || !detail || detail.objectId !== object.object_id || detail.objectType !== object.object_type
          || detail.versionSequence !== object.version_sequence || detail.offset !== offset
          || !Number.isSafeInteger(detail.totalCharacters) || detail.totalCharacters <= 0
          || (totalCharacters !== undefined && detail.totalCharacters !== totalCharacters)
          || detail.fragment.length === 0 || offset + detail.fragment.length > detail.totalCharacters
          || (detail.nextOffset === null && offset + detail.fragment.length !== detail.totalCharacters)
          || (detail.nextOffset !== null && detail.nextOffset !== offset + detail.fragment.length)) throw new Error('Replay geometry continuation is inconsistent.')
        totalCharacters = detail.totalCharacters
        fragments.push(detail.fragment)
        offset = detail.nextOffset
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      if (!isCurrent()) return
      const serialized = fragments.join('')
      if (typeof object.state._state_sha256 === 'string') {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))
        const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
        if (hex !== object.state._state_sha256) throw new Error('Replay object integrity check failed.')
      }
      const state: unknown = JSON.parse(serialized)
      if (state === null || typeof state !== 'object' || Array.isArray(state)) throw new Error('Replay object geometry is invalid.')
      objects[index] = { ...object, state: state as Readonly<Record<string, unknown>> }
    }
    if (!isCurrent()) return
    if (trackCount !== first.totalTrackCount || objects.length !== first.totalObjectCount) throw new Error('Required map evidence is missing from the page chain.')
    const changedBeforeDrawing = await hasEvidenceChanged()
    if (!isCurrent()) return
    const limitations = first.limitations.filter((entry) => !['large_object_details_summarized', 'undated_gpx_static', 'outing_filter_choices_paged', 'static_gpx_summary_truncated'].includes(entry.code))
    const data = await projector.finish(objects)
    if (!isCurrent()) return
    // Always compare again before showing the map: this read also refuses a mission
    // that became unavailable during drawing, even if a change was already found.
    const changedWhileDrawing = await hasEvidenceChanged()
    if (!isCurrent()) return
    const evidenceChanged = changedBeforeDrawing || changedWhileDrawing
    const hasLimitations = limitations.length > 0 || data.limitations.length > 0
    // The full limitation list is below the filters, out of view while inspecting the map.
    const positionWarnings = limitations.filter(entry => entry.code.startsWith('gpx_position_') || entry.code === 'history_recheck_required')
    const showOtherWarnings = limitations.length > positionWarnings.length || data.limitations.length > 0
    const message = hasLimitations
      ? [...positionWarnings.map(entry => entry.message), ...(showOtherWarnings ? ['Map loaded with evidence limitations; see the warnings below.'] : [])].join(' ')
      : 'Selected-time dated evidence loaded. Undated GPX is excluded from this timeline.'
    input.publish({ status: hasLimitations || evidenceChanged ? 'partial' : 'ready', data, loaded: total, total,
      message: evidenceChanged ? `${message} ${EVIDENCE_CHANGED_MESSAGE}` : message })
  } catch (error) {
    if (isCurrent()) input.publish({ status: 'error', data: null, loaded: trackCount + objects.length, total,
      message: error instanceof Error ? error.message : 'Replay map could not be loaded.' })
  } finally {
    if (projector) {
      input.signal?.removeEventListener('abort', projector.dispose)
      projector.dispose()
    }
  }
}
