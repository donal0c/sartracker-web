export type ReplayLifecycleEvent = {
  readonly event_type: string
  readonly timestamp: string
  readonly recorded_at: string | null
  readonly recording_completeness: string | null
}
export type ReplayLifecycleState = 'active' | 'paused' | 'finished' | 'finalized' | 'unknown'
export type ClockReversal<T extends ReplayLifecycleEvent> = { readonly before: T, readonly after: T }
export const REPLAY_LIFECYCLE_EVENT_TYPES: readonly string[]
export function missionLifecycleStateFromEventType(eventType: string | null | undefined): ReplayLifecycleState
export function reconstructReplayLifecycle<T extends ReplayLifecycleEvent>(
  events: readonly T[], selectedTime: string,
): { readonly event: T | null, readonly states: readonly ReplayLifecycleState[], readonly reversals: readonly ClockReversal<T>[] }
export function createClockReversalLimitation<T extends ReplayLifecycleEvent>(
  events: readonly T[], reversals: readonly ClockReversal<T>[],
): { readonly code: string, readonly message: string, readonly count: number }
