import { FIX_TIME_AHEAD_TOLERANCE_MS } from './tracking-snapshot-health'
import type { NormalizedTrackingPosition as Fix } from './tracking-types'

/** Remember impossible times for this mission, including copies from later history.
 * The cache is display metadata. Never change the upstream time or its provenance. */
export function createObservationClock() {
  // Source ids can be corrected. A changed timestamp is a different observation.
  const suspect = new Map<string, Map<string, string | undefined>>()
  let batchReceipt: { now: number, iso: string } | undefined
  const conflicts = new Map<string, { time: number, baseline: number }>()
  const aheadAtReceipt = new Map<string, string>()
  const soundThrough = new Map<string, number>()
  let history: { input: readonly Fix[] | null, output: readonly Fix[], sound: Map<string, Map<string, string>> } | undefined

  /** Traccar ids and normalized timestamps contain no NUL. */
  function key(fix: Fix): string {
    return fix.id + '\0' + fix.timestamp
  }

  /** A delayed report is different from the first bad report after a good one. */
  function known(fix: Fix): boolean {
    return suspect.get(fix.device_id)?.has(key(fix)) === true
  }

  /** Remember the earliest proof, even when a later poll arrives without it. */
  function observe(fix: Fix, now: number, previous?: Fix): void {
    const time = Date.parse(fix.timestamp)
    const through = soundThrough.get(fix.device_id) ?? -Infinity
    // After rollback, already superseded history can look ahead solely due
    // to the laptop. Show the temporary warning without persisting it.
    const alreadySound = (previous?.id === fix.id && previous.timestamp === fix.timestamp) ||
      time <= through || history?.sound.get(fix.device_id)?.get(fix.id) === fix.timestamp
    if (fix.fix_time_suspect || (!alreadySound && time - now > FIX_TIME_AHEAD_TOLERANCE_MS)) {
      const entries = suspect.get(fix.device_id) ?? new Map<string, string | undefined>()
      // Only a late receipt for a row actually in the displayed history
      // invalidates its projection. A new report need not rescan the trail.
      if (history?.sound.get(fix.device_id)?.get(fix.id) === fix.timestamp) history.input = null
      if (!entries.has(key(fix)) || (!entries.get(key(fix)) && fix.clock_conflict_received_at)) {
        if (batchReceipt?.now !== now) batchReceipt = { now, iso: new Date(now).toISOString() }
        // A cache read is not a new local receipt for an already flagged row.
        entries.set(key(fix), fix.fix_time_suspect ? fix.clock_conflict_received_at : batchReceipt.iso)
      }
      suspect.set(fix.device_id, entries)
    } else if (time > through && !known(fix) && fix.timestamp_source === 'fix') {
      soundThrough.set(fix.device_id, time)
    }
  }

  /** A smaller time after an initially fast report could be a correction
   * or a delayed transmission. Neither arrival order nor the id proves it. */
  function conflict(previous: Fix, incoming: Fix, repeated: boolean): void {
    if ((!repeated && incoming.fix_time_suspect) || aheadAtReceipt.get(previous.device_id) === key(previous)) {
      conflicts.set(previous.device_id, { time: Date.parse(incoming.timestamp), baseline: Date.parse(previous.timestamp) })
    }
  }

  /** Retain only the most recent sound current observation for this purpose. */
  function remember(fix: Fix, now: number): void {
    if (Date.parse(fix.timestamp) > now && !fix.fix_time_suspect) aheadAtReceipt.set(fix.device_id, key(fix))
    else if (aheadAtReceipt.get(fix.device_id) !== key(fix)) aheadAtReceipt.delete(fix.device_id)
  }

  /** Project only affected observations and keep ordinary objects shared. */
  function mark(fix: Fix): Fix {
    const entries = suspect.get(fix.device_id)
    if (!entries?.has(key(fix))) return fix
    const receipt = entries.get(key(fix))
    if (fix.fix_time_suspect && receipt === fix.clock_conflict_received_at) return fix
    return { ...fix, fix_time_suspect: true, ...(receipt ? { clock_conflict_received_at: receipt } : {}) }
  }

  /** Reuse unchanged history on routine polls, even when a device is missing. */
  function breadcrumbs(input: readonly Fix[], now: number, current: ReadonlyMap<string, Fix>): readonly Fix[] {
    if (history?.input === input) return history.output
    const sound = new Map<string, Map<string, string>>()
    let output: Fix[] | undefined
    for (let i = 0; i < input.length; i++) {
      const fix = input[i]!
      const previous = current.get(fix.device_id)
      const repeated = known(fix)
      observe(fix, now, previous)
      const marked = mark(fix)
      if (!marked.fix_time_suspect) {
        const ids = sound.get(fix.device_id) ?? new Map<string, string>()
        ids.set(fix.id, fix.timestamp)
        sound.set(fix.device_id, ids)
      } else if (!repeated) {
        const time = Date.parse(fix.timestamp)
        const baseline = previous && !known(previous) ? Date.parse(previous.timestamp) : -Infinity
        const receipt = Date.parse(fix.clock_conflict_received_at ?? '')
        if (time > baseline && !(receipt < baseline)) {
          conflicts.set(fix.device_id, { time, baseline })
        }
      }
      if (marked !== fix) (output ??= input.slice())[i] = marked
    }
    history = { input, output: output ?? input, sound }
    return history.output
  }

  /** Warn about contradictory history on the sound grid until a later
   * credible observation arrives. Never attach the bad clock to that grid. */
  function warn(fix: Fix, now: number): Fix {
    const conflict = conflicts.get(fix.device_id)
    // A suspect current can arrive before its copy in history. Keep its
    // warning after the marker expires, without retaining the marker itself.
    if (fix.fix_time_suspect) {
      if (!conflict) conflicts.set(fix.device_id, { time: Date.parse(fix.timestamp), baseline: -Infinity })
      return fix
    }
    if (!conflict) return fix
    if (fix.timestamp_source === 'fix' && !fix.fix_time_unverified &&
      Date.parse(fix.timestamp) > conflict.baseline && Date.parse(fix.timestamp) - now <= FIX_TIME_AHEAD_TOLERANCE_MS) {
      conflicts.delete(fix.device_id)
      return fix
    }
    return { ...fix, device_cache_stale: true, ...(conflict.time - now > FIX_TIME_AHEAD_TOLERANCE_MS
      ? { fix_time_ahead_of_clock: true } : { fix_time_unverified: true }) }
  }
  return { observe, known, mark, breadcrumbs, warn, conflict, remember,
    unresolved: (id: string) => conflicts.has(id) }
}
