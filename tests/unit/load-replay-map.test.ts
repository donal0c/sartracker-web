import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import { loadReplayMap } from '../../src/features/mission-review/load-replay-map'
import type { MissionReplayReadResult } from '../../src/infrastructure/mission-store/tauri-mission-store'

afterEach(() => vi.unstubAllGlobals())

const projection = { blob: new Blob(), bounds: null, limitations: [] }

/** Records the exact evidence handed off by the loader, in page order. */
function recordingProjector() {
  const tracks: MissionReplayReadResult['tracks'][number][] = []
  const finish = vi.fn(async () => projection)
  return { tracks, finish, createProjector: () => ({
    addTracks: async (batch: MissionReplayReadResult['tracks']) => { tracks.push(...batch) },
    finish, checkActive: vi.fn(), dispose: vi.fn(),
  }) }
}
/** Builds one real-shaped track for pagination and cancellation tests. */
function track(id: string): MissionReplayReadResult['tracks'][number] {
  return { evidence_id: id, source_type: 'traccar_fix', track_id: 'alpha', effective_at: '2026-09-09T09:00:00.000Z',
    recorded_at: '2026-09-09T09:00:00.000Z', lat: 52, lon: -9, elevation: null, accuracy: null,
    time_authority: 'fixTime', completeness: 'complete' }
}

/** Creates a complete empty evidence snapshot for loader boundary tests. */
function emptyReplay(): MissionReplayReadResult {
  return { missionId: 'm', selectedTime: '2026-09-09T10:00:00.000Z', replayGeneration: 0, timezone: 'Europe/Dublin',
    tracks: [], objects: [], totalTrackCount: 0, totalObjectCount: 0, objectTypeCounts: {},
    trackCursor: '0', objectCursor: '0', nextCursor: null, previousCursor: null, nextObjectCursor: null,
    availableDeviceIds: [], availableOutingIds: [], deviceFilterIds: [], outingFilterIds: [], staticGpxEvidence: [],
    staticGpxPointCount: 0, progress: 1, limitations: [] }
}

describe('replay map loading [DON-215]', () => {
  it('names unverified GPX positions beside the Replay map [DON-527]', async () => {
    const publish = vi.fn()
    const message = 'Older GPX positions could not be verified.'
    const first = { ...emptyReplay(), limitations: [{ code: 'gpx_position_unverified', message }] }
    await loadReplayMap({ first, store: {}, requestId: () => 'request', isCurrent: () => true,
      publish, createProjector: recordingProjector().createProjector })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'partial', message: expect.stringContaining(message) }))
  })
  it.each([false, true])('reports a worker failure during a page read, after a track batch=%s [DON-428]', async (hasTracks) => {
    const first = { ...emptyReplay(), tracks: hasTracks ? [track('first')] : [], totalTrackCount: hasTracks ? 1 : 0,
      totalObjectCount: 2, nextObjectCursor: 'next' }
    const publish = vi.fn()
    const terminate = vi.fn()
    let fail!: () => void
    const post = vi.fn()
    vi.stubGlobal('Worker', class {
      terminate = terminate
      onerror?: () => void
      onmessage?: (event: MessageEvent) => void
      constructor() { fail = () => this.onerror?.() }
      postMessage(message: { finish?: boolean }) {
        post(message)
        this.onmessage?.(new MessageEvent('message', { data: message.finish ? projection : { ready: true } }))
      }
    })
    const read = vi.fn(async () => {
      fail()
      return { ...first, nextObjectCursor: 'last', summarizedObjectCount: 0, objects: [{ object_type: 'marker',
        object_id: 'marker', version_sequence: 1, operation: 'created', effective_at: first.selectedTime,
        recorded_at: first.selectedTime, completeness: 'complete' as const, state: { lat: 52, lon: -9, type: 'clue' } }] }
    })
    await loadReplayMap({ first, store: { readMissionReplayObjectChunk: read }, requestId: () => 'r', isCurrent: () => true, publish })
    expect(read).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', data: null, message: expect.stringContaining('worker failed') }))
    expect(post).toHaveBeenCalledTimes(hasTracks ? 1 : 0)
    expect(terminate).toHaveBeenCalledOnce()
  })

  it('terminates the worker when superseded before a batch acknowledgement [DON-428]', async () => {
    vi.useFakeTimers()
    try {
      const terminate = vi.fn()
      vi.stubGlobal('Worker', class { postMessage() {} terminate = terminate })
      const read = vi.fn()
      const publish = vi.fn()
      let current = true
      const loading = loadReplayMap({ first: { ...emptyReplay(), tracks: [track('first')], totalTrackCount: 2, nextCursor: 'next' },
        store: { readMissionReplayTrackChunk: read }, requestId: () => 'r', isCurrent: () => current, publish })
      current = false
      await vi.advanceTimersByTimeAsync(100)
      await loading
      expect(read).not.toHaveBeenCalled()
      expect(terminate).toHaveBeenCalledOnce()
      expect(publish).toHaveBeenCalledOnce()
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'loading' }))
    } finally { vi.useRealTimers() }
  })

  it('waits for each projected batch before requesting more and discards all output on a snapshot change [DON-428]', async () => {
    const first = { ...emptyReplay(), tracks: [track('first')], totalTrackCount: 960_000, nextCursor: 'one',
      replayGeneration: 27, deviceFilterIds: ['alpha'], outingFilterIds: ['outing'] }
    const terminate = vi.fn()
    const messages: { tracks?: unknown[]; finish?: boolean }[] = []
    let acknowledge!: () => void
    vi.stubGlobal('Worker', class {
      terminate = terminate
      onmessage?: (event: MessageEvent) => void
      postMessage(message: typeof messages[number]) {
        messages.push(message)
        acknowledge = () => this.onmessage?.(new MessageEvent('message', { data: { ready: true } }))
      }
    })
    const read = vi.fn()
      .mockImplementationOnce(async () => ({ ...first, tracks: Array.from({ length: 1_000 }, (_, i) => track(String(i))), nextCursor: 'two' }))
      .mockRejectedValueOnce(new Error('Mission replay evidence changed while paging. Re-seek the selected time.'))
    const publish = vi.fn()
    const loading = loadReplayMap({ first, store: { readMissionReplayTrackChunk: read }, requestId: () => 'r',
      isCurrent: () => true, publish })
    expect(read).not.toHaveBeenCalled()
    expect(messages).toEqual([{ tracks: first.tracks }])
    acknowledge()
    await vi.waitFor(() => expect(messages).toHaveLength(2))
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ replayGeneration: 27, deviceIds: ['alpha'], outingIds: ['outing'], cursor: 'one' }), 'r')
    acknowledge()
    await vi.waitFor(() => expect(messages).toHaveLength(3))
    expect(read).toHaveBeenCalledTimes(1)
    acknowledge()
    await loading
    expect(messages.map(message => message.tracks?.length)).toEqual([1, 500, 500])
    expect(terminate).toHaveBeenCalledOnce()
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', data: null, loaded: 1001, message: expect.stringContaining('Re-seek') }))
  })
  it('publishes ready only after every track and object page reaches the projector', async () => {
    const object = { object_type: 'marker', object_id: 'clue', version_sequence: 1, operation: 'created',
      effective_at: emptyReplay().selectedTime, recorded_at: emptyReplay().selectedTime, completeness: 'complete' as const,
      state: { type: 'clue', lat: 52, lon: -9 } }
    const first = { ...emptyReplay(), tracks: [track('first')], totalTrackCount: 2, nextCursor: 'next-track',
      totalObjectCount: 1, nextObjectCursor: 'next-object' }
    const project = recordingProjector()
    const publish = vi.fn()
    await loadReplayMap({ first, store: {
      readMissionReplayTrackChunk: async () => ({ ...first, tracks: [track('second')], nextCursor: null }),
      readMissionReplayObjectChunk: async () => ({ ...first, objects: [object], nextObjectCursor: null, summarizedObjectCount: 0 }),
    }, requestId: () => 'r', isCurrent: () => true, publish, createProjector: project.createProjector })
    expect(project.tracks).toEqual([track('first'), track('second')])
    expect(project.finish).toHaveBeenCalledWith([object])
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ready', data: projection, loaded: 3, total: 3 }))
  })

  it.each([true, false])('verifies the whole reconstructed state hash (matching=%s), including split surrogate pairs', async (matching) => {
    vi.stubGlobal('crypto', webcrypto)
    const state = { type: 'clue', name: 'Evidence 🧭', lat: 52, lon: -9 }
    const serialized = JSON.stringify(state)
    const split = serialized.indexOf('🧭') + 1
    const object = { object_type: 'marker', object_id: 'clue', version_sequence: 2, operation: 'created',
      effective_at: emptyReplay().selectedTime, recorded_at: emptyReplay().selectedTime, completeness: 'complete' as const,
      state: { _state_details_omitted: true, _state_sha256: matching ? createHash('sha256').update(serialized).digest('hex') : '0'.repeat(64) } }
    const first = { ...emptyReplay(), objects: [object], totalObjectCount: 1 }
    const project = recordingProjector()
    const publish = vi.fn()
    await loadReplayMap({ first, store: { readMissionReplayObjectChunk: async (query) => {
      const offset = query.objectDetails!.offset
      const nextOffset = offset === 0 ? split : null
      return { ...first, summarizedObjectCount: 0, objectDetails: { objectType: 'marker', objectId: 'clue', versionSequence: 2,
        offset, fragment: serialized.slice(offset, nextOffset ?? undefined), totalCharacters: serialized.length, nextOffset } }
    } }, requestId: () => 'r', isCurrent: () => true, publish, createProjector: project.createProjector })
    if (matching) {
      expect(project.finish).toHaveBeenCalledWith([expect.objectContaining({ state })])
      expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ready' }))
    } else {
      expect(project.finish).not.toHaveBeenCalled()
      expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', message: expect.stringContaining('integrity') }))
    }
  })

  it('does not project or publish a successful page that arrives after its seek is superseded', async () => {
    let resolvePage!: (page: MissionReplayReadResult) => void
    const pending = new Promise<MissionReplayReadResult>((resolve) => { resolvePage = resolve })
    const first = { ...emptyReplay(), nextCursor: 'next', totalTrackCount: 1 }
    let current = true
    const publish = vi.fn()
    const project = recordingProjector()
    const loading = loadReplayMap({ first, store: { readMissionReplayTrackChunk: () => pending },
      requestId: () => 'r', isCurrent: () => current, publish, createProjector: project.createProjector })
    const beforeSuperseding = publish.mock.calls.length
    current = false
    resolvePage({ ...first, tracks: [track('late')], nextCursor: null })
    await loading
    expect(publish).toHaveBeenCalledTimes(beforeSuperseding)
    expect(project.tracks).toEqual([])
    expect(project.finish).not.toHaveBeenCalled()
  })

  it('does not publish a finished projection after its seek is superseded', async () => {
    let resolveProjection!: (result: typeof projection) => void
    const pending = new Promise<typeof projection>((resolve) => { resolveProjection = resolve })
    let current = true
    const publish = vi.fn()
    const loading = loadReplayMap({ first: emptyReplay(), store: {}, requestId: () => 'r',
      isCurrent: () => current, publish, createProjector: () => ({ ...recordingProjector().createProjector(), finish: () => pending }) })
    const beforeSuperseding = publish.mock.calls.length
    current = false
    resolveProjection(projection)
    await loading
    expect(publish).toHaveBeenCalledTimes(beforeSuperseding)
  })
  it('rejects prematurely terminated geometry instead of accepting truncated retained state', async () => {
    const object = { object_type: 'drawing', object_id: 'd', version_sequence: 1, operation: 'created', recorded_at: '2026-09-09T09:00:00Z', effective_at: '2026-09-09T09:00:00Z', state: { _state_details_omitted: true } } as MissionReplayReadResult['objects'][number]
    const publish = vi.fn()
    const first = { ...emptyReplay(), objects: [object], totalObjectCount: 1 }
    await loadReplayMap({ first, store: { readMissionReplayObjectChunk: async () => ({ ...first, objectDetails: {
      objectType: 'drawing', objectId: 'd', versionSequence: 1, offset: 0, fragment: '{}', totalCharacters: 100, nextOffset: null,
    } }) }, requestId: () => 'r', isCurrent: () => true, publish, createProjector: recordingProjector().createProjector })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }))
  })
  it('does not show a map whose final evidence check failed [audit P3]', async () => {
    const first = { ...emptyReplay(), totalTrackCount: 1, nextCursor: 'next' }
    const publish = vi.fn()
    const project = recordingProjector()
    const finishMissionReplayMapLoad = vi.fn().mockRejectedValue(new Error('Mission replay worker timed out.'))
    await loadReplayMap({ first, store: {
      readMissionReplayTrackChunk: async () => ({ ...first, tracks: [track('only')], nextCursor: null }),
      finishMissionReplayMapLoad,
    }, mapSession: 'seek', requestId: () => 'r', isCurrent: () => true, publish, createProjector: project.createProjector })
    expect(finishMissionReplayMapLoad).toHaveBeenCalledWith(expect.objectContaining({ totalTrackCount: 1, replayGeneration: 0 }), 'r')
    expect(project.finish).not.toHaveBeenCalled()
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', data: null, message: 'Mission replay worker timed out.' }))
  })
  it.each([false, true])('does not show a drawn map whose last evidence check failed when the first reported changed=%s [audit P3]', async (evidenceChanged) => {
    const first = emptyReplay()
    const publish = vi.fn()
    const project = recordingProjector()
    const finishMissionReplayMapLoad = vi.fn()
      .mockResolvedValueOnce({ missionId: 'm', selectedTime: first.selectedTime, evidenceChanged })
      .mockRejectedValueOnce(new Error('Mission live-store cleanup is starting; ordinary Review is unavailable.'))
    await loadReplayMap({ first, store: { finishMissionReplayMapLoad }, mapSession: 'seek', requestId: () => 'r', isCurrent: () => true,
      publish, createProjector: project.createProjector })
    expect(project.finish).toHaveBeenCalledOnce()
    expect(finishMissionReplayMapLoad).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', data: null,
      message: 'Mission live-store cleanup is starting; ordinary Review is unavailable.' }))
    expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.anything() }))
  })
  it('does not claim ready when a page chain omits required evidence', async () => {
    const publish = vi.fn()
    await loadReplayMap({ first: { ...emptyReplay(), totalObjectCount: 1 }, store: {}, requestId: () => 'request', isCurrent: () => true, publish, createProjector: recordingProjector().createProjector })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error', data: null }))
  })
  it('retains evidence limitations even after all available pages load', async () => {
    const publish = vi.fn()
    await loadReplayMap({ first: { ...emptyReplay(), limitations: [{ code: 'legacy', message: 'History unknown' }] }, store: {}, requestId: () => 'request', isCurrent: () => true, publish,
      createProjector: recordingProjector().createProjector })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'partial' }))
  })
  it('rejects cross-mission continuation and releases superseded loading', async () => {
    const first = { ...emptyReplay(), nextCursor: 'next', totalTrackCount: 1 }
    const publish = vi.fn()
    await loadReplayMap({ first, store: { readMissionReplayTrackChunk: async () => ({ ...emptyReplay(), missionId: 'other' }) }, requestId: () => 'request', isCurrent: () => true, publish, createProjector: recordingProjector().createProjector })
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }))
    publish.mockClear()
    await loadReplayMap({ first, store: {}, requestId: () => 'request', isCurrent: () => false, publish })
    expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'ready' }))
  })
})
