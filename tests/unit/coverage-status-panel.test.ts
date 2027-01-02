// @vitest-environment jsdom

import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CoverageStatusPanel } from '../../src/components/coverage-status-panel'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import type { CoverageState } from '../../src/features/tracking/coverage-controller'
import type { ParticipantHistoryRetryOutcome } from '../../src/features/tracking/participant-history-retry'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  useParticipantStore.setState({ activeMissionId: 'mission-1', boundariesLoaded: true, historyExclusions: { missionId: 'mission-1', devices: [] } })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useParticipantStore.setState(useParticipantStore.getInitialState())
})

describe('coverage status panel [DON-275]', () => {
  it.each(['complete', 'partial', 'error'] as const)('never claims hidden history is shown in dots mode (%s)', (status) => {
    render(state(status), { dotsOnly: true })
    expect(host.textContent).toContain('History lines are hidden')
    expect(host.textContent).not.toMatch(/shown|showing loaded/u)
    expect(host.querySelector('[data-testid="coverage-complete"]')).toBeNull()
  })
  it('never calls the map complete while breadcrumbs are removed from it', () => {
    render(state('complete'))
    expect(host.textContent).toContain('All mission history shown')
    render(state('complete'), { removedBreadcrumbCount: 2 })
    expect(host.textContent).not.toContain('All mission history shown')
    expect(host.textContent).toContain('2 breadcrumbs removed from the map.')
  })
  it('keeps a failure, its reason and Retry on screen while the retry is still running [DON-389]', () => {
    render({ ...state('loading', { lastErrorClass: 'timeout', updating: true }), failedSinceComplete: true })
    expect(host.querySelector('[data-testid="coverage-error"]')?.textContent).toContain('Reason:')
    expect(host.querySelector('[data-testid="coverage-retry"]')).not.toBeNull()
    expect(host.textContent).not.toContain('Loading complete mission history')
  })
  it('names a participant download that is overdue and offers to fetch it, not to rebuild [DON-389]', () => {
    const onFetchParticipantHistory = vi.fn(async () => ({ kind: 'started', unfetchableDeviceCount: 0 }) as const)
    render({
      ...state('partial', { backfillIncomplete: true, updating: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['backfill_incomplete'],
    }, { onFetchParticipantHistory })
    const text = host.querySelector('[data-testid="coverage-overdue"]')?.textContent ?? ''
    expect(text).toContain('3 minutes')
    expect(text).toContain('participant history has not finished downloading')
    expect(text).not.toContain('missing that stretch')
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
    const fetch = host.querySelector<HTMLButtonElement>('[data-testid="coverage-fetch-participant-history"]')
    expect(fetch).not.toBeNull()
    act(() => fetch!.click())
    expect(onFetchParticipantHistory).toHaveBeenCalledTimes(1)
  })
  it('says why an unreconciled history is overdue without claiming a stretch is missing [DON-389]', () => {
    render({
      ...state('partial', { blockers: ['history_reconciliation_incomplete'], updating: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['history_reconciliation_incomplete'],
    })
    expect(host.querySelector('[data-testid="coverage-retrieval-warning"]')?.textContent).toContain('Completeness is not verified')
    expect(host.textContent).not.toContain('rebuild')
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
  })
  it('keeps Fetch participant history beside a stall when trackers are stationary [DON-389]', () => {
    render({
      ...state('partial', { backfillIncomplete: true, updating: false, stalled: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['backfill_incomplete'],
    }, { onFetchParticipantHistory: async () => ({ kind: 'complete' }) })
    expect(host.querySelector('[data-testid="coverage-stalled"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="coverage-fetch-participant-history"]')).not.toBeNull()
  })
  it.each([
    ['finished when nothing was left out', [], 'Participant history has finished loading.'],
    ['finished with positions left out when some were', [{
      traccar_device_id: '1', device_name: null, rejected_count: 3, has_period_without_usable_fix: 0,
      window_from: '2026-09-01T08:00:00.000Z', window_to: '2026-09-01T09:00:00.000Z',
    }], 'Participant history has finished loading, but some positions were left out (see the Tracking panel).'],
  ] as const)('calls fetched participant history %s [audit S1]', async (_name, devices, words) => {
    useParticipantStore.setState({ historyExclusions: { missionId: 'mission-1', devices } })
    render({
      ...state('partial', { backfillIncomplete: true, updating: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['backfill_incomplete'],
    }, { onFetchParticipantHistory: async () => ({ kind: 'complete' }) })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="coverage-fetch-participant-history"]')!.click())
    expect(host.querySelector('[data-testid="coverage-fetch-outcome"]')?.textContent).toBe(words)
    // The line follows the check rather than keeping the words from the press.
    act(() => useParticipantStore.setState({ historyExclusions: null }))
    expect(host.querySelector('[data-testid="coverage-fetch-outcome"]')?.textContent).toContain('has not yet checked')
  })
  it('gives storage guidance, not rebuild advice, when saving evidence is what is overdue [DON-389]', () => {
    render({
      ...state('partial', { blockers: ['ingest_outbox_pending', 'ingest_health_degraded'], updating: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['ingest_outbox_pending', 'ingest_health_degraded'],
    })
    expect(host.querySelector('[data-testid="coverage-degraded"]')).not.toBeNull()
    expect(host.textContent).not.toContain('rebuild')
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
  })
  it('offers Fetch participant history beside a storage warning when both hold history up [DON-389]', () => {
    render({
      ...state('partial', { backfillIncomplete: true, blockers: ['backfill_incomplete', 'ingest_health_degraded'], updating: true, drawnFixCount: 100, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['backfill_incomplete', 'ingest_health_degraded'],
    }, { onFetchParticipantHistory: async () => ({ kind: 'complete' }) })
    expect(host.querySelector('[data-testid="coverage-degraded"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="coverage-fetch-participant-history"]')).not.toBeNull()
  })
  it('offers Retry when the saved line itself is overdue to rebuild [DON-389]', () => {
    render({
      ...state('partial', { pendingInvalidation: true, updating: true, drawnFixCount: 90, totalFixCount: 100 }),
      overdue: true, overdueBlockers: ['pending_invalidation'],
    })
    expect(host.querySelector('[data-testid="coverage-overdue"]')?.textContent).toContain('rebuild')
    expect(host.querySelector('[data-testid="coverage-retry"]')).not.toBeNull()
  })
  it('never calls current positions live while tracking is not live [DON-375]', () => {
    render(state('partial', { backfillIncomplete: true }))
    expect(host.textContent).toContain('Current positions remain live')
    render(state('partial', { backfillIncomplete: true }), { trackingLive: false })
    expect(host.textContent).not.toContain('remain live')
    expect(host.textContent).toContain('Current positions are not live')
    render(state('complete'), { omittedOutingCount: 1, trackingLive: false })
    expect(host.querySelector('[data-testid="coverage-omission-summary"]')?.textContent).toContain('Current positions are not live')
  })
  it('AUD-14 does not claim all history when retrieval has failed despite saved evidence being delivered', () => {
    act(() => root.render(React.createElement(CoverageStatusPanel, {
      state: state('complete', { blockers: ['history_reconciliation_incomplete'] }), omittedDeviceCount: 0, omittedOutingCount: 0, unassignedOmitted: false,
      onRetry: vi.fn(), onInspectExactFixes: vi.fn(),
    })))
    expect(host.textContent).not.toContain('All mission history shown')
    expect(host.textContent).toContain('Saved history has not been reconciled through the mission window')
  })
  it('shows database-backed loading progress and permits an honest decrease', () => {
    render(state('loading', { deliveredFixCount: 80, totalFixCount: 100 }))
    expect(host.textContent).toContain('80 of 100 fixes')
    expect(progress()).toMatchObject({ value: 80, max: 100 })

    render(state('loading', { deliveredFixCount: 80, totalFixCount: 120 }))
    expect(host.textContent).toContain('80 of 120 fixes')
    expect(progress()).toMatchObject({ value: 80, max: 120 })
  })

  it('never renders 100% before the final completeness claim succeeds', () => {
    render(state('loading', { deliveredFixCount: 7, totalFixCount: 7 }))
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
    expect(host.textContent).toContain('completeness is not yet verified')

    render(state('error', {
      deliveredFixCount: 7,
      totalFixCount: 7,
      lastErrorClass: 'timeout',
    }))
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
    expect(host.textContent).toContain('completeness is not yet verified')
    expect(host.textContent).toContain('Reason: loading took too long')
  })

  it('uses whole-mission wording only when no history is omitted', () => {
    render(state('complete'), { omittedDeviceCount: 0, omittedOutingCount: 0 })
    expect(host.textContent).toContain('All mission history shown')

    render(state('complete'), { omittedDeviceCount: 2, omittedOutingCount: 1 })
    expect(host.textContent).toContain('All selected history shown')
    expect(host.textContent).toContain('2 devices, 1 outing omitted')
    expect(host.textContent).not.toContain('All mission history shown')
  })

  it.each([
    ['left out', [{
      traccar_device_id: '1', device_name: null, rejected_count: 3, has_period_without_usable_fix: 0,
      window_from: '2026-09-01T08:00:00.000Z', window_to: '2026-09-01T09:00:00.000Z',
    }], 'some positions were left out (see the Tracking panel)'],
    ['that could not be checked', null, 'the app could not check whether any positions were left out'],
  ] as const)('never says all history is shown with positions %s [audit S1]', (_name, devices, words) => {
    useParticipantStore.setState({ historyExclusions: { missionId: 'mission-1', devices } })
    render(state('complete'))
    expect(host.querySelector('[data-testid="coverage-complete"]')?.textContent)
      .toContain(`Mission history has finished loading, but ${words}.`)
    render(state('complete'), { omittedDeviceCount: 1 })
    expect(host.querySelector('[data-testid="coverage-complete"]')?.textContent)
      .toContain(`Selected history has finished loading, but ${words}.`)
    expect(host.textContent).not.toMatch(/All (mission|selected) history shown/u)
  })

  it('does not say all history is shown before what was left out has been checked [audit S1]', () => {
    useParticipantStore.setState({ historyExclusions: null })
    render(state('complete'))
    expect(host.textContent).not.toContain('All mission history shown')
    expect(host.textContent).toContain('the app has not yet checked whether any positions were left out')
  })

  it('never describes the Outside outings period as an outing', () => {
    render(state('complete'), { unassignedOmitted: true })

    expect(host.textContent).toContain('Outside outings omitted')
    expect(host.textContent).not.toContain('1 outing omitted')
  })

  it('distinguishes partial, degraded, backfill, and reorganizing states', () => {
    const onRetry = vi.fn()
    render(state('partial'), { onRetry })
    expect(host.textContent).toContain('History incomplete — showing loaded coverage')
    click('coverage-retry')
    expect(onRetry).toHaveBeenCalledOnce()

    render(state('partial', { blockers: ['ingest_health_degraded'] }))
    expect(host.textContent).toContain('Evidence health is degraded')

    render(state('partial', { blockers: ['backfill_incomplete'] }))
    expect(host.textContent).toContain('Participant history is still being added')
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()

    render(state('loading', { pendingInvalidation: true }))
    expect(host.textContent).toContain('Updating outing assignment')
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
  })

  it('shows renderer-held evidence as an evidence wait without fake progress or retry', () => {
    const onRetry = vi.fn()
    render(state('partial', {
      blockers: ['renderer_evidence_pending'],
      deliveredFixCount: 10,
      totalFixCount: 10,
    }), { onRetry })

    expect(host.textContent).toContain('Anomaly evidence is waiting to be saved')
    expect(host.textContent).toContain('Current positions remain live')
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('does not claim coverage is shown while the renderer style is detached', () => {
    render(state('partial', {
      blockers: ['renderer_detached'],
      deliveredFixCount: 10,
      totalFixCount: 10,
    }))

    expect(host.textContent).toContain('Coverage is being reattached to the map')
    expect(host.textContent).toContain('Current positions remain live')
    expect(host.textContent).not.toContain('showing loaded coverage')
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
  })

  it('withholds progress and retry until the map has applied the selected history filter', () => {
    render(state('partial', {
      blockers: ['renderer_filter_pending'],
      deliveredFixCount: 10,
      totalFixCount: 10,
    }))

    expect(host.textContent).toContain('Applying the selected history filter to the map')
    expect(host.textContent).toContain('Current positions remain live')
    expect(host.querySelector('[data-testid="coverage-progress"]')).toBeNull()
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
  })

  it('keeps failures explicit, ahead of backfill or reorganization context', () => {
    render(state('error', {
      blockers: ['backfill_incomplete'],
      lastErrorClass: 'timeout',
    }))

    expect(host.textContent).not.toContain('Participant history is still being added')
    expect(host.textContent).toContain('History incomplete — showing loaded coverage')
    expect(host.textContent).toContain('Reason: loading took too long')

    render(state('error', {
      pendingInvalidation: true,
      lastErrorClass: 'worker',
    }))

    expect(host.textContent).not.toContain('Updating outing assignment')
    expect(host.textContent).toContain('History incomplete — showing loaded coverage')
    expect(host.textContent).toContain('Reason: the history builder stopped')
  })

  it('DON-338 REN-2: a moving device reads as updating with the drawn count, not as incomplete', () => {
    const onRetry = vi.fn()
    render(state('partial', {
      deliveredFixCount: 0, drawnFixCount: 37_000, totalFixCount: 37_010, updating: true,
    }), { onRetry })

    expect(host.querySelector('[data-testid="coverage-updating"]')?.textContent)
      .toContain('Updating — the newest positions are being added to the history line')
    expect(host.textContent).not.toContain('History incomplete')
    expect(host.querySelector('[data-testid="coverage-progress-text"]')?.textContent)
      .toBe('37,000 of 37,010 fixes')
    expect(host.querySelector('[data-testid="coverage-retry"]')).toBeNull()
  })

  it('DON-338 REN-2: a line that stopped catching up says so plainly and offers Retry', () => {
    render(state('partial', {
      drawnFixCount: 900, totalFixCount: 1_000, updating: true, stalled: true,
    }))

    expect(host.querySelector('[data-testid="coverage-stalled"]')?.textContent).toBe(
      'History line stalled — it has not updated for over 2 minutes. ' +
      'The line may be missing recent positions or be out of date. Current positions remain live. Press Retry.',
    )
    expect(host.querySelector('[data-testid="coverage-retry"]')).not.toBeNull()
    expect(host.textContent).toContain('900 of 1,000 fixes')
  })

  it('DON-338 REN-2: a partial line that nothing is working on is incomplete, never "updating"', () => {
    render(state('partial', { drawnFixCount: 900, totalFixCount: 1_000, updating: false }))

    expect(host.querySelector('[data-testid="coverage-updating"]')).toBeNull()
    expect(host.textContent).toContain('History incomplete — showing loaded coverage. Press Retry to load the rest.')
    expect(host.querySelector('[data-testid="coverage-retry"]')).not.toBeNull()
  })

  it('DON-338 REN-4: a failure that retries itself says so', () => {
    render(state('error', { lastErrorClass: 'timeout', updating: true }))
    expect(host.textContent).toContain('Retrying automatically; press Retry to try now.')

    render(state('error', { lastErrorClass: 'timeout', updating: false }))
    expect(host.textContent).not.toContain('Retrying automatically')
    expect(host.textContent).toContain('Press Retry.')
  })

  it('DON-338: explains an out-of-memory history builder in words a volunteer can act on', () => {
    render(state('error', { lastErrorClass: 'worker_out_of_memory', updating: true }))
    expect(host.querySelector('[data-testid="coverage-error"]')?.textContent).toBe(
      'History incomplete — showing loaded coverage. Reason: the history builder ran out of memory. ' +
      'Retrying automatically; press Retry to try now.',
    )
    expect(host.querySelector('[data-testid="coverage-out-of-memory"]')?.textContent).toBe(
      'This mission\'s history is too large for the history builder, so the whole-history line may stay missing. ' +
      'Saved positions are safe. Current positions remain live. Use Inspect exact fixes to check saved positions.',
    )

    render(state('error', { lastErrorClass: 'worker', updating: true }))
    expect(host.querySelector('[data-testid="coverage-out-of-memory"]')).toBeNull()
    expect(host.textContent).toContain('Reason: the history builder stopped.')
  })

  it('never describes a plain coverage failure as still loading', () => {
    render(state('error', { lastErrorClass: 'timeout' }))

    expect(host.querySelector('[data-testid="coverage-loading"]')).toBeNull()
    expect(host.textContent).toContain('History incomplete — showing loaded coverage')
    expect(host.textContent).toContain('Reason: loading took too long')
  })
})

/** Every temporary waiting reason and the message it shows while it is still expected to clear. */
const WAITING_REASONS: readonly {
  readonly name: string
  readonly options: { readonly blockers?: readonly string[]; readonly pendingInvalidation?: boolean; readonly backfillIncomplete?: boolean }
  readonly waitingTestId: string
  readonly clause: string
}[] = [
  { name: 'renderer_detached', options: { blockers: ['renderer_detached'] }, waitingTestId: 'coverage-renderer-detached', clause: 'while reattaching to the map' },
  { name: 'renderer_filter_pending', options: { blockers: ['renderer_filter_pending'] }, waitingTestId: 'coverage-filter-pending', clause: 'while applying the selected history filter' },
  { name: 'pending_invalidation blocker', options: { blockers: ['pending_invalidation'] }, waitingTestId: 'coverage-reorganizing', clause: 'while updating outing assignment' },
  { name: 'manifest pendingInvalidation', options: { pendingInvalidation: true }, waitingTestId: 'coverage-reorganizing', clause: 'while updating outing assignment' },
  { name: 'backfill_incomplete blocker', options: { blockers: ['backfill_incomplete'] }, waitingTestId: 'coverage-backfill', clause: 'while adding participant history' },
  { name: 'manifest backfillIncomplete', options: { backfillIncomplete: true }, waitingTestId: 'coverage-backfill', clause: 'while adding participant history' },
  { name: 'renderer_evidence_pending', options: { blockers: ['renderer_evidence_pending'] }, waitingTestId: 'coverage-evidence-pending', clause: 'while waiting for anomaly evidence to be saved' },
  { name: 'ingest_outbox_pending', options: { blockers: ['ingest_outbox_pending'] }, waitingTestId: 'coverage-degraded', clause: 'while waiting for new positions to be saved' },
]

describe('DON-338 REN-3: a stall or failure outranks every temporary waiting message', () => {
  for (const reason of WAITING_REASONS) {
    it(`says a stalled line plainly while waiting on ${reason.name}`, () => {
      const onRetry = vi.fn()
      render(state('partial', { ...reason.options, updating: true, stalled: true }), { onRetry })

      expect(host.querySelector(`[data-testid="${reason.waitingTestId}"]`)).toBeNull()
      const stalled = host.querySelector('[data-testid="coverage-stalled"]')?.textContent ?? ''
      expect(stalled).toContain(`History line stalled — it has not updated for over 2 minutes ${reason.clause}.`)
      expect(stalled).toContain('The line may be missing recent positions or be out of date.')
      expect(stalled).toContain('Current positions remain live.')
      // Retry re-reads saved history and, for a stalled map, re-stages the
      // catalog so the map reattaches and re-applies the filter
      // (don-338-coverage-recovery.test.ts proves both recover).
      expect(stalled).toContain('Press Retry.')
      expect(stalled).not.toContain('Retry cannot fix this')
      click('coverage-retry')
      expect(onRetry).toHaveBeenCalledOnce()
    })

    it(`shows a failure, not the waiting message, while waiting on ${reason.name}`, () => {
      const onRetry = vi.fn()
      render(state('error', { ...reason.options, lastErrorClass: 'timeout', updating: false }), { onRetry })

      expect(host.querySelector(`[data-testid="${reason.waitingTestId}"]`)).toBeNull()
      expect(host.querySelector('[data-testid="coverage-error"]')?.textContent).toContain('Reason: loading took too long.')
      click('coverage-retry')
      expect(onRetry).toHaveBeenCalledOnce()
    })
  }

  it('keeps the plain waiting message while the line is not stalled', () => {
    render(state('partial', { blockers: ['renderer_detached'], updating: true }))
    expect(host.querySelector('[data-testid="coverage-renderer-detached"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="coverage-stalled"]')).toBeNull()
  })
})

function render(
  coverageState: CoverageState,
  props: {
    readonly dotsOnly?: boolean
    readonly omittedDeviceCount?: number
    readonly omittedOutingCount?: number
    readonly unassignedOmitted?: boolean
    readonly removedBreadcrumbCount?: number
    readonly onRetry?: () => void
    readonly trackingLive?: boolean
    readonly onFetchParticipantHistory?: () => Promise<ParticipantHistoryRetryOutcome>
  } = {},
): void {
  act(() => {
    root.render(React.createElement(CoverageStatusPanel, {
      state: coverageState,
      dotsOnly: props.dotsOnly === true,
      omittedDeviceCount: props.omittedDeviceCount ?? 0,
      omittedOutingCount: props.omittedOutingCount ?? 0,
      unassignedOmitted: props.unassignedOmitted ?? false,
      onRetry: props.onRetry ?? (() => undefined),
      ...(props.removedBreadcrumbCount === undefined ? {} : { removedBreadcrumbCount: props.removedBreadcrumbCount }),
      onInspectExactFixes: () => undefined,
      ...(props.trackingLive === undefined ? {} : { trackingLive: props.trackingLive }),
      ...(props.onFetchParticipantHistory === undefined ? {} : { onFetchParticipantHistory: props.onFetchParticipantHistory }),
    }))
  })
}

function state(
  status: 'loading' | 'partial' | 'complete' | 'error',
  options: {
    readonly deliveredFixCount?: number
    readonly totalFixCount?: number
    readonly blockers?: readonly string[]
    readonly pendingInvalidation?: boolean
    readonly backfillIncomplete?: boolean
    readonly lastErrorClass?: 'timeout' | 'worker' | 'worker_out_of_memory'
    readonly drawnFixCount?: number
    readonly updating?: boolean
    readonly stalled?: boolean
  } = {},
): CoverageState {
  return {
    status,
    missionId: 'mission-1', rendererGeneration: 'r1',
    changeSeq: 1, latestObservedChangeSeq: 1,
    manifest: {
      changeSeq: 1, enumerated: true,
      pendingInvalidation: options.pendingInvalidation ?? false,
      backfillIncomplete: options.backfillIncomplete ?? false, outings: [], chunks: [],
    },
    tileCatalog: null, delivered: {},
    deliveredFixCount: options.deliveredFixCount ?? 10,
    totalFixCount: options.totalFixCount ?? 10,
    lastErrorClass: options.lastErrorClass,
    blockers: options.blockers ?? [],
    updatedAt: '2026-08-24T12:00:00.000Z',
    ...(options.drawnFixCount === undefined ? {} : { drawnFixCount: options.drawnFixCount }),
    ...(options.updating === undefined ? {} : { updating: options.updating }),
    ...(options.stalled === undefined ? {} : { stalled: options.stalled }),
  }
}

function progress(): HTMLProgressElement {
  return host.querySelector('[role="progressbar"]') as HTMLProgressElement
}

function click(testId: string): void {
  act(() => {
    ;(host.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click()
  })
}
