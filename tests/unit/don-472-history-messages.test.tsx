import { readFileSync } from 'node:fs'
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
import { countServerHadNone } from '../../src/features/participants/participant-history-none'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import type { CoverageState } from '../../src/features/tracking/coverage-controller'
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
const { findCoverageHistoryGap } = require('../../electron/coverage-history-completeness.cjs') as {
  readonly findCoverageHistoryGap: (database: unknown, missionId: string, devices: readonly string[]) => 'incomplete' | 'before_finish' | null
}

const HOUR_MS = 60 * 60 * 1_000
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  useParticipantStore.setState(useParticipantStore.getInitialState())
})

/** A real mission with one late-added radio per id, each with an hour of earlier history to fetch. */
async function missionWithHistoryToFetch(deviceIds: readonly string[]) {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-don-472-'))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const open = () => {
    const store = createElectronMissionStore({ userDataPath })
    cleanups.push(() => store.close())
    return store
  }
  const store = open()
  const mission = await store.createMission({ name: 'Search', start_time: new Date(Date.now() - HOUR_MS).toISOString() })
  for (const deviceId of deviceIds) {
    await store.upsertDevice({ mission_id: mission.id, device_id: deviceId, name: `Radio ${deviceId}`, color: '#ff0000', status: 'online' })
  }
  await store.selectMissionParticipants!({
    mission_id: mission.id, groups: [], selected_by: 'Coordinator',
    devices: deviceIds.map((traccar_device_id) => ({ traccar_device_id })),
  })
  return { store, mission, open, userDataPath }
}

describe('an empty history answer [DON-472]', () => {
  it('is remembered as "server had none", across a restart, and is not called complete', async () => {
    const { store, mission, open } = await missionWithHistoryToFetch(['1', '2'])
    for (const checkpoint of await store.listParticipantBackfillCheckpoints!(mission.id)) {
      const accepted = checkpoint.traccar_device_id === '1' ? [] : [{
        id: '20', device_id: '2', lat: 52, lon: -9.7, altitude: null, speed: null, battery: null, accuracy: null,
        source: 'osmand', timestamp: new Date(Date.parse(checkpoint.window_from) + 60_000).toISOString(),
        timestamp_source: 'fix' as const, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
      }]
      await runParticipantBackfillPass({
        checkpoint,
        getBreadcrumbsWithReport: async () => ({ accepted, rejected: [] }) as never,
        persistChunk: (input) => store.persistTrackingPositionsBulk!(input as never),
        updateCheckpoint: (input) => store.upsertParticipantBackfillCheckpoint!(input),
      })
    }

    store.close()
    const reopened = open()
    const checkpoints = await reopened.listParticipantBackfillCheckpoints!(mission.id)
    expect(checkpoints.map((row) => [row.traccar_device_id, row.completed, row.server_had_none ?? 0]))
      .toEqual([['1', 1, 1], ['2', 1, 0]])
    expect(countServerHadNone(checkpoints, mission.id)).toBe(1)
    expect(countServerHadNone(checkpoints, mission.id, ['2'])).toBe(0)
    expect(countServerHadNone(checkpoints, 'another-mission')).toBe(0)

    expect(describeParticipantSection({
      participants: await reopened.listMissionParticipants!(mission.id),
      historyExclusions: { missionId: mission.id, devices: [] }, backfillCheckpoints: checkpoints,
      membershipNotices: [], envelopeWarning: null, rosterError: null, error: null,
    }).summary).toBe('2 devices · history finished, server had none for 1 device')
  })

  it('is found with one index lookup per download, never by reading the positions', async () => {
    const source = readFileSync('electron/participant-store.cjs', 'utf8')
    const sql = /`(SELECT checkpoint\.\*[^`]+)`/u.exec(source)?.[1] ?? ''
    const { mission, userDataPath } = await missionWithHistoryToFetch(['1'])
    const database = new DatabaseConstructor(path.join(userDataPath, 'mission-store.sqlite'), { readonly: true })
    try {
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(mission.id).map((step) => step.detail)
      expect(plan.filter((detail) => detail.includes('positions'))).toEqual([
        'SEARCH positions USING COVERING INDEX idx_positions_mission_device_timestamp (mission_id=? AND device_id=? AND timestamp>? AND timestamp<?)',
      ])
    } finally {
      database.close()
    }
  })

  it('does not claim the server had none before the download has finished', async () => {
    const { store, mission } = await missionWithHistoryToFetch(['1'])
    const checkpoints = await store.listParticipantBackfillCheckpoints!(mission.id)
    expect(checkpoints[0]!.completed).toBe(0)
    expect(countServerHadNone(checkpoints, mission.id)).toBe(0)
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
})

describe('the gap just before Finish [DON-472]', () => {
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
      .toContain('The last part before Finish was not read from the tracking server')
  })
})
