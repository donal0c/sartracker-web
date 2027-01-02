export const CHECK_IN_MS: number
export type SuspectFix = { readonly deviceId: string, readonly time: number | null }
export function suspectTime(evidence?: Readonly<Record<string, unknown>>): number | null
export const LONG_SILENCE_MS: number
export const MAX_THINNED_SPACING_MS: number
export type TrailBoundaries = {
  (deviceId: string): readonly number[]
  readonly key: string
  /** Moments at which a breadcrumb was taken off the map, in order. */
  readonly removedAt?: (deviceId: string) => ArrayLike<number> | undefined
}
export function createTrailBoundaries(
  pauses: readonly string[],
  outings: readonly { started_at: string, ended_at: string | null }[],
  participants: readonly {
    traccar_device_id: string | null, mission_team_id: string | null,
    effective_from: string, removed_at: string | null,
  }[],
  events: readonly {
    traccar_device_id: string, mission_team_id: string,
    observed_at: string, change: string, sequence: number,
  }[],
  checkpoints: readonly { traccar_device_id: string, window_from: string, window_to: string }[],
  suspectFixes?: readonly SuspectFix[],
): TrailBoundaries
type Fix = { readonly timestamp: string, readonly lat: number, readonly lon: number }
export function isGpsJump(a: Fix, b: Fix, elapsedMs: number): boolean
export function createTrailPath(
  rows: Iterable<Fix>,
  boundaries?: readonly number[],
  longSilenceMs?: number,
  removedAt?: ArrayLike<number>,
): { coordinates: [number, number][], gap: boolean }[]
export function toTrailGeometry(coordinates: [number, number][]):
  | { type: 'Point', coordinates: [number, number] }
  | { type: 'LineString', coordinates: [number, number][] }
