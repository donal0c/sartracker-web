import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CoverageStatusPanel } from '../../src/components/coverage-status-panel'
import { describeParticipantSection } from '../../src/features/mission/mission-section-summary'
import { runParticipantBackfillPass } from '../../src/features/participants/participant-backfill-runtime'
import { describeParticipantHistoryFailure } from '../../src/features/participants/participant-history-failures'
import { describeServerHadNone } from '../../src/features/participants/participant-history-none'
import { applyParticipantRuntime, useParticipantStore } from '../../src/features/participants/participant-store'
import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import { createCoverageController, type CoverageState } from '../../src/features/tracking/coverage-controller'
import type { ParticipantHistoryRetryOutcome } from '../../src/features/tracking/participant-history-retry'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const DatabaseConstructor = require('better-sqlite3') as new (file: string, options: { readonly readonly: boolean }) => {
  readonly prepare: (sql: string) => { readonly all: (missionId: string) => readonly { readonly detail: string }[] }
  readonly close: () => void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => MissionStore & { readonly close: () => void }
}
const { LIST_BACKFILL_CHECKPOINTS_SQL } = require('../../electron/participant-store.cjs') as { readonly LIST_BACKFILL_CHECKPOINTS_SQL: string }
const { findCoverageHistoryGap } = require('../../electron/coverage-history-completeness.cjs') as {
  readonly findCoverageHistoryGap: (database: unknown, missionId: string, devices: readonly string[]) => 'incomplete' | 'before_finish' | null
}

const HOUR_MS = 60 * 60 * 1_000
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  useParticipantStore.setState(useParticipantStore.getInitialState())
})

/** A real mission with one late-added radio per id, each with earlier history to fetch. */
async function missionWithHistoryToFetch(deviceIds: readonly string[], hours = 1) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-don-472-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const open = () => {
    const store = createElectronMissionStore({ userDataPath })
    cleanups.push(() => store.close())
    return store
  }
  const store = open()
  const mission = await store.createMission({ name: 'Search', start_time: new Date(Date.now() - hours * HOUR_MS).toISOString() })
  for (const deviceId of deviceIds) {
    await store.upsertDevice({ mission_id: mission.id, device_id: deviceId, name: `Radio ${deviceId}`, color: '#ff0000', status: 'online' })
  }
  await store.selectMissionParticipants!({
    mission_id: mission.id, groups: [], selected_by: 'Coordinator',
    devices: deviceIds.map((traccar_device_id) => ({ traccar_device_id })),
  })
  return { store, mission, open, userDataPath }
}

/** One good position from the tracking server. */
function fix(deviceId: string, id: string, timestamp: string, lat = 52) {
  return {
    id, source_position_id: id, device_id: deviceId, lat, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
    source: 'osmand', timestamp, timestamp_source: 'fix' as const, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
  }
}

/** Runs every history download of a mission to its end against the real store. */
async function download(store: MissionStore, missionId: string, answer: (deviceId: string, from: string) => readonly unknown[]) {
  for (;;) {
    const checkpoint = (await store.listParticipantBackfillCheckpoints!(missionId)).find((row) => row.completed !== 1)
    if (checkpoint === undefined) return
    await runParticipantBackfillPass({
      checkpoint,
      getBreadcrumbsWithReport: async (deviceId, from) => ({ accepted: answer(deviceId, from.toISOString()), rejected: [] }) as never,
      persistChunk: (input) => store.persistTrackingPositionsBulk!(input as never),
      updateCheckpoint: (input) => store.upsertParticipantBackfillCheckpoint!(input),
    })
  }
}

describe('an empty history answer [DON-472]', () => {
  it('is remembered as "server had none", across a restart, and is not called complete', async () => {
    const { store, mission, open } = await missionWithHistoryToFetch(['1', '2'])
    // Radio 1 has a live position in the same period; the server still sent nothing for it.
    const [window] = await store.listParticipantBackfillCheckpoints!(mission.id)
    await store.persistTrackingPositionsBulk!({ mission_id: mission.id, positions: [fix('1', '10', window!.window_from)], checkpoints: [] } as never)
    await download(store, mission.id, (deviceId, from) => deviceId === '1' ? [] : [fix('2', '20', from)])

    store.close()
    const reopened = open()
    const checkpoints = await reopened.listParticipantBackfillCheckpoints!(mission.id)
    expect(checkpoints.map((row) => [row.traccar_device_id, row.completed, row.server_had_none]))
      .toEqual([['1', 1, 'all'], ['2', 1, null]])
    expect(describeServerHadNone(checkpoints, mission.id)).toBe('the tracking server had none')
    expect(describeServerHadNone(checkpoints, mission.id, ['2'])).toBeNull()
    expect(describeServerHadNone(checkpoints, 'another-mission')).toBeNull()

    expect(describeParticipantSection({
      participants: await reopened.listMissionParticipants!(mission.id),
      historyExclusions: { missionId: mission.id, devices: [] }, backfillCheckpoints: checkpoints,
      membershipNotices: [], envelopeWarning: null, rosterError: null, error: null,
    }).summary).toBe('2 devices · history finished, the tracking server had none for 1 device')
  })

  it.each([
    ['nothing at all', [], 'all', 'the tracking server had none'],
    ['positions only at the start', [0], 'part', 'the tracking server had none for at least part of the time'],
    ['positions only in the middle', [1], 'part', 'the tracking server had none for at least part of the time'],
    ['positions only at the end', [2], 'part', 'the tracking server had none for at least part of the time'],
    ['positions every time', [0, 1, 2], null, null],
  ] as const)('covers a download made in several requests that returned %s', async (_name, answered, none, note) => {
    const { store, mission, open } = await missionWithHistoryToFetch(['1'], 5)
    let request = 0
    await download(store, mission.id, (_deviceId, from) => (answered as readonly number[]).includes(request++) ? [fix('1', '10', from)] : [])
    expect(request).toBe(3)
    store.close()
    const reopened = open()
    const checkpoints = await reopened.listParticipantBackfillCheckpoints!(mission.id)
    expect(checkpoints).toMatchObject([{ completed: 1, server_had_none: none }])
    expect(describeServerHadNone(checkpoints, mission.id)).toBe(note)
    expect(describeParticipantSection({
      participants: await reopened.listMissionParticipants!(mission.id),
      historyExclusions: { missionId: mission.id, devices: [] }, backfillCheckpoints: checkpoints,
      membershipNotices: [], envelopeWarning: null, rosterError: null, error: null,
    }).summary).toBe(`1 device · ${note === null ? 'history complete' : `history finished, ${note} for 1 device`}`)
    // Every empty answer keeps its own period, whatever came before it.
    const periods = (await reopened.listMissionEvents(mission.id)).filter((event) => event.event_type === 'participant_history_none_received')
    expect(periods).toHaveLength(3 - answered.length)
  })

  it('is not hidden by an earlier download for the same radio that did return positions', () => {
    const row = (server_had_none: 'all' | 'part' | null, window_from: string) => ({
      mission_id: 'mission-1', traccar_device_id: '1', window_from, window_to: '', reconciled_until: '', completed: 1, updated_at: '', server_had_none,
    })
    expect(describeServerHadNone([row(null, 'a'), row('all', 'b')], 'mission-1', ['1'])).toBe('the tracking server had none for at least part of the time')
    expect(describeServerHadNone([row('all', 'a'), row('all', 'b')], 'mission-1', ['1'])).toBe('the tracking server had none')
    // Added "from now": a download of no length asked for nothing, so it returned nothing.
    expect(describeServerHadNone([row(null, ''), row('all', 'b')], 'mission-1', ['1'])).toBe('the tracking server had none')
  })

  it('is found with at most two key lookups per download, never by reading positions or every event', async () => {
    const { mission, userDataPath } = await missionWithHistoryToFetch(['1'])
    const database = new DatabaseConstructor(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${LIST_BACKFILL_CHECKPOINTS_SQL}`).all(mission.id).map((step) => step.detail)
      expect(plan.filter((detail) => /positions|events?\b/u.test(detail))).toEqual([
        expect.stringMatching(/^SEARCH event USING (COVERING )?INDEX sqlite_autoindex_mission_events_1 \(id=\?\)$/u),
        expect.stringMatching(/^SEARCH event USING (COVERING )?INDEX sqlite_autoindex_mission_events_1 \(id>\? AND id<\?\)$/u),
      ])
    } finally {
      database.close()
    }
  })

  it('does not claim the server had none before the download has finished', async () => {
    const { store, mission } = await missionWithHistoryToFetch(['1'])
    const checkpoints = await store.listParticipantBackfillCheckpoints!(mission.id)
    expect(checkpoints[0]!.completed).toBe(0)
    expect(describeServerHadNone(checkpoints, mission.id)).toBeNull()
  })
})

describe('positions the database refuses during a history download [DON-472]', () => {
  it('are counted, over every saved piece, with the rows the server sent unusable', async () => {
    const updateCheckpoint = vi.fn(async () => undefined)
    const accepted = Array.from({ length: 700 }, (_, index) => ({
      id: String(index), device_id: '1', timestamp: new Date(Date.UTC(2026, 7, 23, 1) + index * 1_000).toISOString(), timestamp_source: 'fix',
    }))
    const refusals = [2, 1]
    const persistChunk = vi.fn(async () => ({ rejectedPositionCount: refusals.shift() ?? 0 }))
    const leftOut = await runParticipantBackfillPass({
      checkpoint: {
        mission_id: 'mission-1', traccar_device_id: '1', window_from: '2026-08-23T01:00:00.000Z',
        window_to: '2026-08-23T02:00:00.000Z', reconciled_until: '2026-08-23T01:00:00.000Z', completed: 0, updated_at: '',
      },
      getBreadcrumbsWithReport: async () => ({
        accepted, rejected: [{ deviceId: '1', reason: 'invalid_validity', rowIndex: 700, anomalyKey: 'bad' }],
      }) as never,
      recordRejections: async () => undefined, persistChunk, updateCheckpoint,
    })
    expect(persistChunk.mock.calls.length).toBeGreaterThan(1)
    expect(leftOut).toMatchObject({ rejected_count: 4, usable_count: 697 })
    expect(updateCheckpoint).toHaveBeenCalledWith(expect.objectContaining({ left_out: leftOut }))
  })

  it('include a position whose id the store already holds with other coordinates', async () => {
    const { store, mission } = await missionWithHistoryToFetch(['1'])
    const [window] = await store.listParticipantBackfillCheckpoints!(mission.id)
    const at = window!.window_from
    await store.persistTrackingPositionsBulk!({ mission_id: mission.id, positions: [fix('1', '10', at)], checkpoints: [] } as never)
    await download(store, mission.id, () => [fix('1', '10', at, 53)])

    expect(await store.listPositions(mission.id)).toMatchObject([{ source_position_id: '10', lat: 52 }])
    expect(await store.getIngestEvidenceHealth!(mission.id)).toMatchObject({ conflictCount: 1 })
    expect(await store.listParticipantHistoryExclusions!(mission.id)).toMatchObject([{ traccar_device_id: '1', rejected_count: 1 }])
    expect(describeServerHadNone(await store.listParticipantBackfillCheckpoints!(mission.id), mission.id)).toBeNull()
  })

  it('do not include a repeat of positions already saved without an id, because none is missing', async () => {
    const { store, mission } = await missionWithHistoryToFetch(['1'])
    const [window] = await store.listParticipantBackfillCheckpoints!(mission.id)
    const at = window!.window_from
    for (let copy = 0; copy < 2; copy += 1) {
      await store.addPosition({ ...fix('1', '10', at), mission_id: mission.id, source_position_id: null } as never)
    }
    const acknowledgements: unknown[] = []
    await runParticipantBackfillPass({
      checkpoint: window!, getBreadcrumbsWithReport: async () => ({ accepted: [fix('1', '10', at)], rejected: [] }) as never,
      persistChunk: async (input) => {
        const acknowledgement = await store.persistTrackingPositionsBulk!(input as never)
        acknowledgements.push(acknowledgement)
        return acknowledgement
      },
      updateCheckpoint: (input) => store.upsertParticipantBackfillCheckpoint!(input),
    })
    expect(acknowledgements).toMatchObject([{ skippedAmbiguousLegacyAdoptionCount: 1 }])
    expect(await store.listPositions(mission.id)).toMatchObject([{ lat: 52, timestamp: at }, { lat: 52, timestamp: at }])
    expect(await store.listParticipantHistoryExclusions!(mission.id)).toEqual([])
  })
})

describe('the gap before Finish [DON-472]', () => {
  const START = '2026-09-09T08:00:00.000Z'
  const FINISH = '2026-09-09T10:00:00.000Z'
  /** One radio's saved history, read to these times. */
  const database = (times: { from?: string; until: string; finish?: string | null }) => ({
    prepare: (sql: string) => ({
      get: () => ({ start_time: START, pause_time: null, finish_time: times.finish === undefined ? FINISH : times.finish }),
      all: () => sql.includes('tracking_history_checkpoints')
        ? [{ device_id: '1', history_from: times.from ?? START, reconciled_until: times.until, requested_from: START, requested_until: '2026-09-09T09:59:30.000Z' }]
        : [],
    }),
  })

  it('is named when everything up to the last request was read', () => {
    const lastPollBeforeFinish = database({ until: '2026-09-09T09:59:30.000Z' })
    expect(findCoverageHistoryGap(lastPollBeforeFinish, 'mission', [])).toBe('before_finish')
  })

  it.each([
    ['history read through Finish', { until: FINISH }],
    ['a longer gap the app had asked for', { until: '2026-09-09T09:30:00.000Z' }],
    ['a missing beginning', { from: '2026-09-09T08:30:00.000Z', until: '2026-09-09T09:59:30.000Z' }],
    ['a mission still running', { until: '2026-09-09T09:59:30.000Z', finish: null }],
  ])('is not claimed for %s', (_name, times) => {
    expect(findCoverageHistoryGap(database(times), 'mission', [])).not.toBe('before_finish')
  })

  it('is not claimed when a radio has no saved history at all', () => {
    expect(findCoverageHistoryGap(database({ until: '2026-09-09T09:59:30.000Z' }), 'mission', ['2'])).toBe('incomplete')
  })
})

describe('the coverage controller [DON-472]', () => {
  it('keeps naming the gap before Finish while the next check runs and when it fails', async () => {
    const published: CoverageState[] = []
    const gap = ['history_reconciliation_incomplete', 'history_gap_before_finish']
    let failing = false
    const controller = createCoverageController({
      readManifest: async () => {
        if (failing) throw new Error('store unavailable')
        return { changeSeq: 1, enumerated: true, pendingInvalidation: false, backfillIncomplete: false, outings: [], chunks: [] } as never
      },
      readChunk: async () => { throw new Error('nothing to read') },
      readClaim: async () => ({ changeSeq: 1, databaseReady: false, blockers: gap, chunkRevisions: [] }) as never,
      applyChunk: async () => undefined,
      publish: (state) => { published.push(state) },
    })
    await controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    expect(controller.getState()).toMatchObject({ status: 'partial', blockers: gap })
    published.length = 0
    await controller.refresh()
    failing = true
    await controller.refresh()
    expect(controller.getState()).toMatchObject({ status: 'error' })
    for (const state of published) expect(state).toMatchObject({ blockers: expect.arrayContaining(gap) })
    controller.stop()
  })
})

describe('why a history download keeps failing [DON-472]', () => {
  it.each([
    [new Error('Traccar request timed out after 15000 ms.'), 'the tracking server took too long to answer'],
    [new Error('HTTP 503: Service Unavailable'), 'the tracking server reported a fault'],
    [new Error('HTTP 401: Unauthorized'), 'the tracking server refused the login'],
    [new TypeError('Failed to fetch'), 'the tracking server could not be reached'],
    [new Error('database or disk is full'), 'database or disk is full'],
  ])('puts %s in plain words', (error, words) => {
    expect(describeParticipantHistoryFailure(error)).toBe(words)
  })
})

describe('the coverage panel [DON-472]', () => {
  let root: Root
  let host: HTMLDivElement
  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
  })

  /** A mission whose participant history download is overdue, or no longer is. */
  const coverage = (overdue: boolean, missionId = 'mission-1', blockers: readonly string[] = ['backfill_incomplete']) => ({
    status: 'partial', missionId, manifest: null, blockers, overdue, overdueBlockers: overdue ? blockers : [],
    deliveredFixCount: 10, totalFixCount: 10, drawnFixCount: 10, updating: true,
  }) as unknown as CoverageState
  const show = (state: CoverageState, fetch?: () => Promise<ParticipantHistoryRetryOutcome>) => act(() => root.render(
    <CoverageStatusPanel omittedDeviceCount={0} omittedOutingCount={0} onInspectExactFixes={() => undefined} onRetry={() => undefined}
      state={state} unassignedOmitted={false} {...(fetch === undefined ? {} : { onFetchParticipantHistory: fetch })} />,
  ))
  const press = () => act(async () => host.querySelector<HTMLButtonElement>('[data-testid="coverage-fetch-participant-history"]')!.click())
  const outcome = () => host.querySelector('[data-testid="coverage-fetch-outcome"]')?.textContent ?? null
  const complete = async () => ({ kind: 'complete' }) as const

  it('drops an old fetch result when a later download becomes overdue', async () => {
    show(coverage(true), complete)
    await press()
    expect(outcome()).not.toBeNull()
    show(coverage(false), complete)
    show(coverage(true), complete)
    expect(outcome()).toBeNull()
  })

  /** One saved download in the participant list. */
  const row = (window_from: string, completed: number, server_had_none: 'all' | null = null, traccar_device_id = '1') => ({
    mission_id: 'mission-1', traccar_device_id, window_from, window_to: '', reconciled_until: '', completed, updated_at: '', server_had_none,
  })
  /** Publishes a participant list that was read for mission-1. */
  const publish = (backfillCheckpoints: readonly ReturnType<typeof row>[], state = {}) => act(() => useParticipantStore.setState({
    activeMissionId: 'mission-1', boundariesLoaded: true, historyExclusions: { missionId: 'mission-1', devices: [] }, backfillCheckpoints, ...state,
  }))
  const FINISHED = 'Participant history has finished loading.'
  const CHECKING = 'SAR Tracker is still checking whether participant history has finished loading.'

  it('does not let an old fetch result describe a new download while history stays overdue', async () => {
    // The published list can still show the first download unfinished when tracking answers.
    publish([row('a', 0)])
    show(coverage(true), complete)
    await press()
    expect(outcome()).toBe(CHECKING)
    publish([row('a', 1)])
    expect(outcome()).toBe(FINISHED)
    publish([row('a', 1), row('b', 0)])
    expect(outcome()).toBe(CHECKING)
  })

  it('does not call history finished when a new download starts before the earlier answer arrives', async () => {
    let answer: (outcome: ParticipantHistoryRetryOutcome) => void = () => undefined
    publish([row('a', 1)])
    show(coverage(true), () => new Promise((resolve) => { answer = resolve }))
    await press()
    publish([row('a', 1), row('b', 0)])
    await act(async () => answer({ kind: 'complete' }))
    expect(outcome()).toBe(CHECKING)
  })

  const completeText = () => host.querySelector('[data-testid="coverage-complete"]')?.textContent ?? ''
  const finished = () => ({ ...coverage(false, 'mission-1', []), status: 'complete' }) as CoverageState

  it.each([
    ['has not been read', [], { boundariesLoaded: false }],
    ['could not be refreshed', [row('a', 1)], { boundariesLoaded: false, error: 'database is locked' }],
    ['is for another mission', [], { activeMissionId: 'mission-2' }],
    ['is behind the store', [row('a', 0)], {}],
  ])('withholds the all-clear while the participant list %s', (_name, rows, state) => {
    publish(rows, state)
    show(finished())
    expect(completeText()).toContain(
      'Mission history has finished loading; the app has not yet confirmed that the tracking server had positions for everyone.')
    publish([row('a', 1)], { activeMissionId: 'mission-1', error: null })
    expect(completeText()).toContain('All mission history shown')
  })

  it.each([
    ['is behind the store for another radio', [row('a', 1, 'all'), row('a', 0, null, '2')], {}],
    ['could not be refreshed', [row('a', 1, 'all'), row('a', 1, null, '2')], { boundariesLoaded: false }],
  ])('says who the server had none for and that the rest is unconfirmed while the list %s', (_name, rows, state) => {
    publish(rows, state)
    show(finished())
    expect(completeText()).toContain('Mission history has finished loading; the tracking server had none for 1 device; '
      + 'the app has not yet confirmed that the tracking server had positions for everyone.')
  })

  it('withholds the all-clear when the real list cannot be refreshed after an empty download', async () => {
    const { store, mission } = await missionWithHistoryToFetch(['1'])
    let failing = false
    const runtime = await startParticipantRuntime({
      participantStore: {
        ...store,
        listParticipantBackfillCheckpoints: async (missionId: string) => {
          if (failing) throw new Error('database is locked')
          return store.listParticipantBackfillCheckpoints!(missionId)
        },
      } as never,
      applyRuntime: applyParticipantRuntime,
    } as never)
    await act(() => runtime.refreshMission(mission.id))
    act(() => useParticipantStore.setState({ historyExclusions: { missionId: mission.id, devices: [] } }))
    await download(store, mission.id, () => [])
    show({ ...finished(), missionId: mission.id } as CoverageState)
    expect(completeText()).toContain('the app has not yet confirmed')
    failing = true
    await act(() => runtime.refreshBackfillCheckpoints(mission.id).catch(() => undefined))
    expect(completeText()).toContain('the app has not yet confirmed')
    failing = false
    await act(() => runtime.refreshBackfillCheckpoints(mission.id))
    expect(completeText()).toContain('Mission history has finished loading; the tracking server had none for 1 device.')
  })

  it('says both when one radio had positions left out and the server had none for another', () => {
    const leftOut = { traccar_device_id: '1', device_name: null, rejected_count: 1, has_period_without_usable_fix: 0 as const, window_from: '', window_to: '' }
    const historyExclusions = { missionId: 'mission-1', devices: [leftOut] }
    publish([row('a', 1), row('a', 1, 'all', '2')], { historyExclusions })
    show(finished())
    expect(completeText()).toContain('Mission history has finished loading, but some positions were left out (see the Tracking panel); '
      + 'the tracking server had none for 1 device.')
    const person = (id: string) => ({
      id, mission_id: 'mission-1', kind: 'device', traccar_device_id: id, removed_at: null, backfill_completed: 1,
      effective_from: '2026-08-23T01:00:00.000Z', added_at: '2026-08-23T03:00:00.000Z',
    })
    expect(describeParticipantSection({
      participants: [person('1'), person('2')] as never, historyExclusions, backfillCheckpoints: useParticipantStore.getState().backfillCheckpoints,
      membershipNotices: [], envelopeWarning: null, rosterError: null, error: null,
    }).summary).toBe('2 devices · earlier positions left out, the tracking server had none for 1 device')
  })

  it('does not say all history is shown when the server had none for someone', () => {
    publish([row('a', 1, 'all')])
    show(finished())
    expect(completeText()).toContain('Mission history has finished loading; the tracking server had none for 1 device.')
  })

  it('drops a fetch result, and an answer still on its way, when the mission changes', async () => {
    let answer: (outcome: ParticipantHistoryRetryOutcome) => void = () => undefined
    const slow = () => new Promise<ParticipantHistoryRetryOutcome>((resolve) => { answer = resolve })
    show(coverage(true), complete)
    await press()
    show(coverage(true, 'mission-2'), slow)
    expect(outcome()).toBeNull()
    await press()
    show(coverage(true, 'mission-3'), slow)
    await act(async () => answer({ kind: 'complete' }))
    expect(outcome()).toBeNull()
  })

  it('says why the last try failed, for this mission only', () => {
    useParticipantStore.setState({ historyFailures: { missionId: 'mission-1', byDeviceId: { 1: 'the tracking server took too long to answer' } } })
    show(coverage(true))
    expect(host.querySelector('[data-testid="coverage-overdue"]')?.textContent)
      .toContain('Last try failed: the tracking server took too long to answer.')
    show(coverage(true, 'mission-2'))
    expect(host.textContent).not.toContain('Last try failed')
  })

  it('names the gap before Finish instead of the general warning', () => {
    show(coverage(false, 'mission-1', ['history_reconciliation_incomplete', 'history_gap_before_finish']))
    expect(host.querySelector('[data-testid="coverage-retrieval-warning"]')?.textContent)
      .toContain('The last part before Finish was not read from the tracking server, so positions from then until Finish may be missing.')
  })
})
