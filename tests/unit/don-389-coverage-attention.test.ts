import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CoverageChunkKey, CoverageManifest } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { createCoverageController, type CoverageState } from '../../src/features/tracking/coverage-controller'
import { COVERAGE_INCOMPLETE_ATTENTION_MS, summarizeCoverageStatus } from '../../src/features/tracking/coverage-progress'
import { selectCoverageChunkKeys } from '../../src/features/tracking/coverage-filter-selection'

/**
 * DON-389: drives the real coverage controller as live tracking does (a new-fix
 * notification every 30 s, loads that take about a second) and records every
 * published state the top bar and the map chip would read.
 */

const KEYS: CoverageChunkKey[] = ['a', 'b', 'c'].map((device) => ({
  device_id: `walker-${device}`, period_kind: 'outing', period_id: 'outing-1',
}))
const POLL_MS = 30_000

function manifest(seq: number, overrides: Partial<CoverageManifest> = {}): CoverageManifest {
  return {
    changeSeq: seq, enumerated: true, pendingInvalidation: false, backfillIncomplete: false,
    outings: [{ id: 'outing-1', label: 'Outing 1', started_at: '2026-11-29T10:00:00Z', ended_at: null }],
    chunks: KEYS.map((key) => ({ key, contentRev: seq, builtRev: seq, fixCount: seq, exactCount: seq, fixDigest: 'digest' })),
    ...overrides,
  } as CoverageManifest
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

/** Starts a controller whose reads take `loadMs` in total and records each published state. */
function liveMission(options: {
  loadMs?: number
  manifestFor?: (seq: number) => CoverageManifest
  /** Blockers the store's claim reports for the given claim number. */
  claimBlockers?: (claimNumber: number) => string[]
  /**
   * A fix is saved while the claim is read, as in live tracking: the store
   * reports that chunk as not yet rebuilt and sends a change notification.
   */
  fixLandsDuringClaim?: boolean
  readManifest?: (seq: number) => Promise<CoverageManifest>
  /** Draws through a staged tile catalog the map acknowledges, as the packaged app does. */
  catalog?: boolean
  /** A fix is saved while the catalog is being built. */
  fixLandsDuringCatalog?: boolean
} = {}) {
  const loadMs = options.loadMs ?? 1000
  let seq = 1
  let manifestReads = 0
  let claims = 0
  let catalogs = 0
  let lastAcked: unknown = null
  const published: { atMs: number; state: CoverageState }[] = []
  const controller = createCoverageController({
    monotonicNow: () => Date.now(),
    readManifest: async () => {
      manifestReads += 1
      if (options.readManifest !== undefined) return options.readManifest(seq)
      // Alternating read latency covers the open-outing scheduler race.
      await sleep(manifestReads % 2 === 1 ? 300 : 50)
      return (options.manifestFor ?? manifest)(seq)
    },
    readChunk: async ({ expectedContentRev }) => {
      await sleep(loadMs / 6)
      return { contentRev: expectedContentRev, nextCursor: null, positions: [] } as never
    },
    readClaim: async () => {
      await sleep(loadMs / 4)
      claims += 1
      const blockers = [...(options.claimBlockers?.(claims) ?? [])]
      if (options.fixLandsDuringClaim === true) {
        blockers.push('chunk_not_fresh')
        seq += 1
        void controller.notifyChanged('mission-1', seq)
      }
      return {
        changeSeq: seq, databaseReady: blockers.length === 0, blockers,
        chunkRevisions: KEYS.map((key) => ({ key, contentRev: seq })),
      } as never
    },
    applyChunk: async () => undefined,
    ...(options.catalog === true ? {
      deliverSelection: async (request: { readonly chunks: readonly { readonly key: CoverageChunkKey; readonly contentRev: number }[] }) => {
        await sleep(loadMs / 4)
        catalogs += 1
        if (options.fixLandsDuringCatalog === true) {
          seq += 1
          void controller.notifyChanged('mission-1', seq)
        }
        return {
          missionId: 'mission-1', activationId: `stage-${catalogs}`,
          periods: [{ periodKey: 'outing\u0000outing-1', revisionDigest: `stage-${catalogs}` }],
          delivered: request.chunks.map((chunk) => ({ key: chunk.key, contentRev: chunk.contentRev })),
        } as never
      },
    } : {}),
    publish: (state) => {
      published.push({ atMs: Date.now(), state })
      if (options.catalog !== true || state.status === 'inactive') return
      const catalog = state.tileCatalog
      if (catalog === null || catalog === lastAcked) return
      lastAcked = catalog
      const keys = state.manifest === null ? [] : selectCoverageChunkKeys(state.manifest, { omittedDeviceIds: [], omittedPeriodKeys: [] })
      queueMicrotask(() => {
        void (async () => {
          await controller.notifySelectionApplied(keys)
          await controller.notifyCatalogApplied(catalog)
        })().catch(() => undefined)
      })
    },
  })
  return {
    controller,
    published,
    /** Sends the next poll's new-fix notification. */
    poll: () => {
      seq += 1
      void controller.notifyChanged('mission-1', seq)
    },
  }
}

/** Narrows a published state to an active mission. */
function active(state: CoverageState) {
  if (state.status === 'inactive') throw new Error('Coverage unexpectedly inactive.')
  return state
}

/** Longest stretch in which the operator would be told something is wrong. */
function attentionShown(published: { atMs: number; state: CoverageState }[]) {
  return published.filter(({ state }) => summarizeCoverageStatus(state).needsAttention)
}

afterEach(() => vi.useRealTimers())

describe('history attention during live tracking [DON-389]', () => {
  it('never warns during routine catch-up across 40 polls, including the refresh-cadence wrap', async () => {
    vi.useFakeTimers()
    const mission = liveMission()
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(5_000)
    for (let poll = 1; poll <= 40; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    await vi.advanceTimersByTimeAsync(2 * POLL_MS)

    expect(attentionShown(mission.published)).toEqual([])
    // The line really did fall behind after polls and caught up again.
    expect(mission.published.some(({ state }) => state.status === 'partial')).toBe(true)
    expect(mission.published.at(-1)?.state.status).toBe('complete')
    mission.controller.stop()
  }, 60_000)

  it('stays quiet when fixes keep landing mid-load and the store reports a chunk not yet rebuilt', async () => {
    vi.useFakeTimers()
    const mission = liveMission({ fixLandsDuringClaim: true })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    for (let poll = 1; poll <= 20; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    await vi.advanceTimersByTimeAsync(POLL_MS)

    expect(mission.published.some(({ state }) => state.status === 'partial')).toBe(true)
    expect(attentionShown(mission.published)).toEqual([])
    mission.controller.stop()
  }, 60_000)

  it('clears a recovered store warning at the next check even while live fixes keep the line partial', async () => {
    vi.useFakeTimers()
    const mission = liveMission({
      claimBlockers: (claim) => claim <= 2 ? ['history_reconciliation_incomplete'] : [],
      fixLandsDuringClaim: true,
    })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(startedAt + POLL_MS + 200 - Date.now())
    mission.poll()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mission.published.at(-1)!.state.status === 'inactive' ? [] : mission.published.at(-1)!.state.blockers)
      .toContain('history_reconciliation_incomplete')

    for (let poll = 2; poll <= 5; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    await vi.advanceTimersByTimeAsync(5_000)

    const latest = mission.published.at(-1)!.state
    expect(latest.status).not.toBe('complete')
    expect(latest.status === 'inactive' ? [] : latest.blockers).not.toContain('history_reconciliation_incomplete')
    expect(summarizeCoverageStatus(latest).needsAttention).toBe(false)
    mission.controller.stop()
  }, 60_000)

  it('names a backfill gap that is never filled while live redraws continue', async () => {
    vi.useFakeTimers()
    const mission = liveMission({
      manifestFor: (seq) => manifest(seq, { backfillIncomplete: true }),
      claimBlockers: () => ['backfill_incomplete'],
    })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    let firstWarningAtMs: number | null = null
    for (let poll = 1; poll <= 12 && firstWarningAtMs === null; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
      firstWarningAtMs = attentionShown(mission.published)[0]?.atMs ?? null
    }

    expect(firstWarningAtMs).not.toBeNull()
    expect(firstWarningAtMs! - startedAt).toBeLessThanOrEqual(COVERAGE_INCOMPLETE_ATTENTION_MS + POLL_MS)
    const latest = mission.published.at(-1)!.state
    expect(summarizeCoverageStatus(latest)).toMatchObject({ kind: 'behind', needsAttention: true })
    mission.controller.stop()
  }, 60_000)

  it('keeps a failed load named while its retry is still running', async () => {
    vi.useFakeTimers()
    let failNext = true
    const mission = liveMission({
      readManifest: async (seq) => {
        await sleep(100)
        if (failNext) {
          failNext = false
          throw new Error('Mission store unavailable.')
        }
        // The retry never returns.
        return new Promise<CoverageManifest>(() => { void seq })
      },
    })
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(summarizeCoverageStatus(mission.published.at(-1)!.state).kind).toBe('failed')

    void mission.controller.refresh()
    await vi.advanceTimersByTimeAsync(5_000)

    const latest = mission.published.at(-1)!.state
    expect(latest.status).not.toBe('error')
    expect(summarizeCoverageStatus(latest)).toMatchObject({ kind: 'failed', needsAttention: true })
    mission.controller.stop()
  }, 60_000)
  it('clears a load failure once a later load has drawn and verified the saved line, even while live fixes keep it partial', async () => {
    vi.useFakeTimers()
    let reads = 0
    const mission = liveMission({
      fixLandsDuringClaim: true,
      readManifest: async (seq) => {
        reads += 1
        await sleep(100)
        if (reads === 1) throw new Error('Mission store read timed out.')
        return manifest(seq)
      },
    })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(summarizeCoverageStatus(mission.published.at(-1)!.state).kind).toBe('failed')
    for (let poll = 1; poll <= 6; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    await vi.advanceTimersByTimeAsync(5_000)

    const latest = mission.published.at(-1)!.state
    expect(latest.status).not.toBe('complete')
    expect(summarizeCoverageStatus(latest).kind).not.toBe('failed')
    expect(attentionShown(mission.published.filter(({ atMs }) => atMs > startedAt + 3 * POLL_MS))).toEqual([])
    mission.controller.stop()
  }, 60_000)

  it('clears a load failure when fixes land while the catalog is built, not only during the check', async () => {
    vi.useFakeTimers()
    let reads = 0
    const mission = liveMission({
      fixLandsDuringClaim: true,
      readManifest: async (seq) => {
        reads += 1
        await sleep(100)
        if (reads === 1) throw new Error('Mission store read timed out.')
        return manifest(seq)
      },
      catalog: true,
      fixLandsDuringCatalog: true,
    })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(summarizeCoverageStatus(mission.published.at(-1)!.state).kind).toBe('failed')
    for (let poll = 1; poll <= 6; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    await vi.advanceTimersByTimeAsync(5_000)

    expect(summarizeCoverageStatus(mission.published.at(-1)!.state).kind).not.toBe('failed')
    mission.controller.stop()
  }, 60_000)

  it('keeps the cause of a failure when a retry is overtaken by a new fix', async () => {
    vi.useFakeTimers()
    let reads = 0
    const mission = liveMission({
      readManifest: async (seq) => {
        reads += 1
        await sleep(100)
        if (reads === 1) throw new Error('Mission store read timed out.')
        if (reads === 2) throw new Error('chunk-stale: a newer fix arrived')
        return new Promise<CoverageManifest>(() => { void seq })
      },
    })
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(1_000)
    void mission.controller.refresh()
    await vi.advanceTimersByTimeAsync(1_000)

    const latest = mission.published.at(-1)!.state
    expect(latest.status === 'inactive' ? null : latest.lastErrorClass).toBe('timeout')
    expect(summarizeCoverageStatus(latest).kind).toBe('failed')
    mission.controller.stop()
  }, 60_000)

  it('gives a new store blocker its own age instead of the age of the one before it', async () => {
    vi.useFakeTimers()
    const startedAt = Date.now()
    const switchAtMs = COVERAGE_INCOMPLETE_ATTENTION_MS + 2 * POLL_MS
    const mission = liveMission({
      claimBlockers: () => Date.now() - startedAt < switchAtMs ? ['ingest_health_degraded'] : ['backfill_incomplete'],
    })
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    let poll = 1
    const pollUntil = async (elapsedMs: number) => {
      for (; poll * POLL_MS <= elapsedMs; poll += 1) {
        await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
        mission.poll()
      }
      await vi.advanceTimersByTimeAsync(5_000)
    }
    await pollUntil(switchAtMs - POLL_MS)
    expect(active(mission.published.at(-1)!.state).overdueBlockers).toEqual(['ingest_health_degraded'])

    await pollUntil(switchAtMs + POLL_MS)
    expect(active(mission.published.at(-1)!.state).overdueBlockers ?? []).not.toContain('backfill_incomplete')

    await pollUntil(switchAtMs + COVERAGE_INCOMPLETE_ATTENTION_MS + 2 * POLL_MS)
    expect(active(mission.published.at(-1)!.state).overdueBlockers).toEqual(['backfill_incomplete'])
    mission.controller.stop()
  }, 60_000)

  it('still names a blocker that falls due while a refresh is being published', async () => {
    vi.useFakeTimers()
    let clock = 0
    const lagged: number[] = []
    let manifestReads = 0
    const published: CoverageState[] = []
    const controller = createCoverageController({
      monotonicNow: () => lagged.shift() ?? clock,
      readManifest: async () => {
        manifestReads += 1
        if (manifestReads > 1) return new Promise<CoverageManifest>(() => undefined)
        await sleep(10)
        return manifest(1, { backfillIncomplete: true })
      },
      readChunk: async ({ expectedContentRev }) => ({ contentRev: expectedContentRev, nextCursor: null, positions: [] }) as never,
      readClaim: async () => ({
        changeSeq: 1, databaseReady: false, blockers: ['backfill_incomplete'],
        chunkRevisions: KEYS.map((key) => ({ key, contentRev: 1 })),
      }) as never,
      applyChunk: async () => undefined,
      publish: (state) => { published.push(state) },
    })
    void controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    await vi.advanceTimersByTimeAsync(1_000)
    // The trail stalls first, as with stationary trackers.
    clock = COVERAGE_INCOMPLETE_ATTENTION_MS - 30_000
    await vi.advanceTimersByTimeAsync(COVERAGE_INCOMPLETE_ATTENTION_MS - 60_000)
    expect(active(published.at(-1)!).stalled).toBe(true)
    expect(active(published.at(-1)!).overdue).toBe(false)

    // A refresh is published just before the deadline and armed just after it.
    lagged.push(COVERAGE_INCOMPLETE_ATTENTION_MS - 1)
    clock = COVERAGE_INCOMPLETE_ATTENTION_MS
    void controller.refresh()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(active(published.at(-1)!).overdueBlockers).toEqual(['backfill_incomplete'])
    controller.stop()
  }, 60_000)

  it('says which store check is overdue', async () => {
    vi.useFakeTimers()
    const mission = liveMission({
      manifestFor: (seq) => manifest(seq, { backfillIncomplete: true }),
      claimBlockers: () => ['backfill_incomplete'],
    })
    const startedAt = Date.now()
    void mission.controller.updateContext({ missionId: 'mission-1', rendererGeneration: 'r1' })
    for (let poll = 1; poll <= 10; poll += 1) {
      await vi.advanceTimersByTimeAsync(startedAt + poll * POLL_MS + 200 - Date.now())
      mission.poll()
    }
    const latest = mission.published.at(-1)!.state
    expect(latest.status === 'inactive' ? null : latest.overdue).toBe(true)
    expect(latest.status === 'inactive' ? [] : latest.overdueBlockers).toEqual(['backfill_incomplete'])
    mission.controller.stop()
  }, 60_000)
})
