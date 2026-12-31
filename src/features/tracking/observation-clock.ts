import { FIX_TIME_AHEAD_TOLERANCE_MS } from './tracking-snapshot-health'
import type { NormalizedTrackingPosition as Fix } from './tracking-types'

/** Remember impossible times for this mission, including copies from later history.
 * The cache is display metadata. Never change the upstream time or its provenance. */
export function createObservationClock() {
  // Source ids can be corrected. A changed timestamp is a different observation.
  const suspect = new Map<string, Set<string>>()
  let history: { input: readonly Fix[], output: readonly Fix[], checkedAt: number } | undefined

  /** Traccar ids and normalized timestamps contain no NUL. */
  function key(fix: Fix): string {
    return fix.id + '\0' + fix.timestamp
  }

  /** A delayed report is different from the first bad report after a good one. */
  function known(fix: Fix): boolean {
    return suspect.get(fix.device_id)?.has(key(fix)) === true
  }

  /** Remember the earliest proof, even when a later poll arrives without it. */
  function observe(fix: Fix, now: number): void {
    if (fix.fix_time_suspect || Date.parse(fix.timestamp) - now > FIX_TIME_AHEAD_TOLERANCE_MS) {
      const entries = suspect.get(fix.device_id) ?? new Set<string>()
      // A late server receipt can discredit an otherwise ordinary row in
      // unchanged history. A new point beyond its checked window cannot.
      if (history && Date.parse(fix.timestamp) <= history.checkedAt + FIX_TIME_AHEAD_TOLERANCE_MS &&
        !entries.has(key(fix))) history = undefined
      entries.add(key(fix))
      suspect.set(fix.device_id, entries)
    }
  }

  /** Project only affected observations and keep ordinary objects shared. */
  function mark(fix: Fix): Fix {
    return !fix.fix_time_suspect && known(fix)
      ? { ...fix, fix_time_suspect: true } : fix
  }

  /** Reuse unchanged history on routine polls, even when a device is missing. */
  function breadcrumbs(input: readonly Fix[], now: number): readonly Fix[] {
    if (history?.input === input && now >= history.checkedAt) return history.output
    let output: Fix[] | undefined
    for (let i = 0; i < input.length; i++) {
      const fix = input[i]!
      observe(fix, now)
      const marked = mark(fix)
      if (marked !== fix) (output ??= input.slice())[i] = marked
    }
    history = { input, output: output ?? input, checkedAt: now }
    return history.output
  }
  return { observe, known, mark, breadcrumbs }
}
