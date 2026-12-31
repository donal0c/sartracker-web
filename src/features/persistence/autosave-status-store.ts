import { create } from 'zustand'

import { DEFAULT_AUTOSAVE_INTERVAL_MS } from './autosave-config'

export type AutosaveSyncReason =
  | 'interval'
  | 'visibilitychange'
  | 'pagehide'
  | 'mission-start'
  | 'mission-pause'
  | 'mission-resume'
  | 'mission-finish'
  | 'mission-recover-resume'
  | 'mission-start-fresh'
  | 'mission-finalize'
  | 'mission-cleanup'
  | 'mission-evidence-loss-acknowledgement'
  | 'mission-unlock'

export type AutosavePhase = 'disabled' | 'idle' | 'syncing' | 'synced' | 'failed'

type AutosaveFailure = {
  readonly message: string
  readonly reason: AutosaveSyncReason
  readonly at: string
}

export type LifecycleBackupFailureAlert = {
  readonly reason: AutosaveSyncReason
  readonly reasonLabel: string
  readonly message: string
}

type AutosaveConfigureInput = {
  readonly enabled: boolean
  readonly intervalMs: number
  readonly now?: Date
}

type AutosaveSyncStartedInput = {
  readonly reason: AutosaveSyncReason
  readonly now?: Date
}

type AutosaveSyncSucceededInput = {
  readonly reason: AutosaveSyncReason
  readonly backupPath: string
  readonly now?: Date
}

type AutosaveSyncFailedInput = {
  readonly reason: AutosaveSyncReason
  readonly message: string
  readonly now?: Date
}

type AutosaveObservedElapsedInput = {
  readonly elapsedMs: number
}

const LIFECYCLE_SYNC_REASONS = new Set<AutosaveSyncReason>([
  'mission-start',
  'mission-pause',
  'mission-resume',
  'mission-finish',
  'mission-recover-resume',
  'mission-start-fresh',
  'mission-finalize',
  'mission-cleanup',
  'mission-unlock',
])

export type AutosaveStatusState = {
  readonly phase: AutosavePhase
  readonly enabled: boolean
  readonly intervalMs: number
  readonly staleAfterMs: number
  readonly lastAttemptAt: string | null
  readonly lastSuccessAt: string | null
  readonly lastSuccessReason: AutosaveSyncReason | null
  readonly lastBackupPath: string | null
  /** The newest unresolved failure of any kind. */
  readonly lastFailure: AutosaveFailure | null
  /** Unresolved lifecycle failures, one per reason, newest last [DON-466]. */
  readonly lifecycleFailures: readonly AutosaveFailure[]
  readonly observedMsSinceLastSuccess: number
  readonly configure: (input: AutosaveConfigureInput) => void
  readonly markDisabled: () => void
  readonly markSyncStarted: (input: AutosaveSyncStartedInput) => void
  readonly markSyncSucceeded: (input: AutosaveSyncSucceededInput) => void
  readonly markSyncFailed: (input: AutosaveSyncFailedInput) => void
  readonly markObservedElapsed: (input: AutosaveObservedElapsedInput) => void
  readonly reset: () => void
}

const STALE_INTERVAL_MULTIPLIER = 2

const INITIAL_STATE = {
  phase: 'disabled' as const,
  enabled: false,
  intervalMs: DEFAULT_AUTOSAVE_INTERVAL_MS,
  staleAfterMs: DEFAULT_AUTOSAVE_INTERVAL_MS * STALE_INTERVAL_MULTIPLIER,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastSuccessReason: null,
  lastBackupPath: null,
  lastFailure: null,
  lifecycleFailures: [],
  observedMsSinceLastSuccess: 0,
}

export const useAutosaveStatusStore = create<AutosaveStatusState>((set) => ({
  ...INITIAL_STATE,
  // A settings reload calls configure() again. It changes the schedule only:
  // a standing failure and the time since the last good backup stay until a
  // backup actually succeeds [DON-352, audit M-63].
  configure: (input) =>
    set((state) => ({
      phase: input.enabled ? (state.lastFailure === null ? 'idle' : 'failed') : 'disabled',
      enabled: input.enabled,
      intervalMs: input.intervalMs,
      staleAfterMs: input.intervalMs * STALE_INTERVAL_MULTIPLIER,
      lastAttemptAt: state.lastAttemptAt ?? toIso(input.now),
    })),
  // Switching autosave off changes the schedule only. A standing failure and
  // the last good backup are kept, so switching it back on shows "Autosave
  // failing" or "Autosave stale" again instead of a clean slate
  // [DON-352, audit M-63].
  markDisabled: () =>
    set({
      phase: 'disabled',
      enabled: false,
    }),
  markSyncStarted: (input) =>
    set({
      phase: 'syncing',
      enabled: true,
      lastAttemptAt: toIso(input.now),
    }),
  markSyncSucceeded: (input) =>
    set((state) => {
      // A good backup resolves routine failures and its own lifecycle reason.
      const lifecycleFailures = withoutReason(state.lifecycleFailures, input.reason)
      const lastFailure = lifecycleFailures.at(-1) ?? null
      return {
        phase: lastFailure === null ? 'synced' : 'failed',
        enabled: true,
        lastAttemptAt: toIso(input.now),
        lastSuccessAt: toIso(input.now),
        lastSuccessReason: input.reason,
        lastBackupPath: input.backupPath,
        lastFailure,
        lifecycleFailures,
        observedMsSinceLastSuccess: 0,
      }
    }),
  markSyncFailed: (input) =>
    set((state) => {
      const lastFailure = {
        message: input.message,
        reason: input.reason,
        at: toIso(input.now),
      }
      return {
        phase: 'failed',
        enabled: true,
        lastAttemptAt: toIso(input.now),
        lastFailure,
        // A newer failure must not hide an older one that still matters.
        lifecycleFailures: LIFECYCLE_SYNC_REASONS.has(input.reason)
          ? [...withoutReason(state.lifecycleFailures, input.reason), lastFailure]
          : state.lifecycleFailures,
      }
    }),
  markObservedElapsed: (input) =>
    set((state) => {
      if (
        !state.enabled ||
        state.phase === 'disabled' ||
        state.lastSuccessAt === null ||
        input.elapsedMs <= 0
      ) {
        return state
      }

      return {
        observedMsSinceLastSuccess: state.observedMsSinceLastSuccess + input.elapsedMs,
      }
    }),
  reset: () =>
    set({
      ...INITIAL_STATE,
    }),
}))

/**
 * Returns the operator-facing autosave warning for the current status snapshot.
 */
export function selectAutosaveWarning(state: AutosaveStatusState): string | null {
  if (!state.enabled || state.phase === 'disabled') {
    return null
  }

  if (state.lastFailure !== null) {
    return `Autosave failing: ${state.lastFailure.message}`
  }

  if (state.lastSuccessAt === null) {
    return null
  }

  if (state.observedMsSinceLastSuccess <= state.staleAfterMs) {
    return null
  }

  return `Autosave stale: last backup ${formatTime(state.lastSuccessAt)}`
}

/**
 * Returns a high-prominence alert only for lifecycle-forced backup failures,
 * naming every unresolved one with the newest failure's message.
 */
export function selectLifecycleBackupFailureAlert(
  state: AutosaveStatusState,
): LifecycleBackupFailureAlert | null {
  const failure = state.lifecycleFailures.at(-1)
  if (failure === undefined) {
    return null
  }

  return {
    reason: failure.reason,
    reasonLabel: state.lifecycleFailures.map(({ reason }) => formatReasonLabel(reason)).join(', '),
    message: failure.message,
  }
}

/** Returns the provided time, or the current wall-clock time, as an ISO timestamp. */
function toIso(now?: Date): string {
  return (now ?? new Date()).toISOString()
}

/** Drops the failure resolved or replaced by a newer attempt for the same reason. */
function withoutReason(
  failures: readonly AutosaveFailure[],
  reason: AutosaveSyncReason,
): readonly AutosaveFailure[] {
  return failures.filter((failure) => failure.reason !== reason)
}

/** Converts sync reason ids into readable operator-facing words. */
function formatReasonLabel(reason: AutosaveSyncReason): string {
  return reason.replace(/^mission-/, 'mission ').replaceAll('-', ' ')
}

/** Formats an ISO timestamp for compact mast and warning copy. */
function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
