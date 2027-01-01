/** Mission events that change the state Replay reconstructs. */
export const REPLAY_LIFECYCLE_EVENT_TYPES = Object.freeze([
  'mission_created', 'mission_paused', 'mission_resumed',
  'mission_finished', 'mission_finalized', 'mission_unlocked',
])

const EVENT_LABELS = Object.freeze({
  mission_created: 'Start', mission_paused: 'Pause', mission_resumed: 'Resume',
  mission_finished: 'Finish', mission_finalized: 'Lock', mission_unlocked: 'Unlock',
})
const MAX_LISTED_REVERSALS = 3

/** Converts lifecycle transition provenance into the mission state established by that event. */
export function missionLifecycleStateFromEventType(eventType) {
  switch (eventType) {
    case 'mission_created':
    case 'mission_resumed':
      return 'active'
    case 'mission_paused':
      return 'paused'
    case 'mission_finished':
    case 'mission_unlocked':
      return 'finished'
    case 'mission_finalized':
      return 'finalized'
    default:
      return 'unknown'
  }
}

/** Reports whether an event was both effective and saved by the selected time. */
function isKnownAt(event, selectedTime) {
  return event.timestamp <= selectedTime && event.recorded_at !== null && event.recorded_at <= selectedTime
}

/**
 * The laptop clock in milliseconds when an event was saved, or null when it was
 * not recorded. A mission start can be typed, so only its save time is a clock
 * reading. A migrated event's recorded time is the migration, not its save.
 */
function readClock(event) {
  const recordedAt = event.recording_completeness === 'legacy_baseline' ? NaN : Date.parse(event.recorded_at ?? '')
  const effectiveAt = event.event_type === 'mission_created' ? NaN : Date.parse(event.timestamp)
  if (Number.isNaN(recordedAt)) return Number.isNaN(effectiveAt) ? null : effectiveAt
  return effectiveAt > recordedAt ? effectiveAt : recordedAt
}

/**
 * Reconstructs the mission state known at the selected time from lifecycle
 * events in the order they were saved. Save order decides, because a laptop
 * clock can be put back and give a later change an earlier time. Times and
 * events are never altered. Where the recorded events prove that the selected
 * clock time happened more than once in different states, every state is named.
 *
 * The events cannot show when between two saves the clock changed, or how far
 * it ran first, so a single state is not proof that the time was unique. The
 * caller must show the reversals whenever there are any.
 */
export function reconstructReplayLifecycle(events, selectedTime) {
  const selected = Date.parse(selectedTime)
  const known = events.filter((event) => isKnownAt(event, selectedTime))
  const last = known.at(-1) ?? null
  const readings = events.map((event) => ({ event, clock: readClock(event) })).filter(({ clock }) => clock !== null)
  const reversals = []
  const states = new Set()
  // A start with no clock reading of its own still held from when it was known until the next reading.
  const start = events[0]
  if (start !== undefined && readClock(start) === null && isKnownAt(start, selectedTime)
    && readings.length > 0 && selected < readings[0].clock) {
    states.add(missionLifecycleStateFromEventType(start.event_type))
  }
  readings.forEach(({ event, clock }, index) => {
    const next = readings[index + 1]
    const putBack = next !== undefined && next.clock < clock
    if (putBack) reversals.push({ before: event, after: next.event })
    // Across a reversal the only proved instant is the one before the clock changed.
    const covered = next === undefined ? selected >= clock
      : putBack ? selected === clock : selected >= clock && selected < next.clock
    if (covered && isKnownAt(event, selectedTime)) states.add(missionLifecycleStateFromEventType(event.event_type))
  })
  if (last === null) return { event: null, states: [], reversals }
  const lastState = missionLifecycleStateFromEventType(last.event_type)
  return { event: last, states: reversals.length === 0 ? [lastState] : [...states.add(lastState)], reversals }
}

/**
 * Explains recorded clock reversals in Irish time, with a cutoff after which only the
 * last saved state is shown: later than every reading, and than when that state became
 * known to Replay, which for a migrated event is the migration. Milliseconds are kept,
 * because two readings can share a second.
 */
export function createClockReversalLimitation(events, reversals) {
  const format = (value) => {
    const parts = new Intl.DateTimeFormat('en-IE', {
      timeZone: 'Europe/Dublin', day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'longOffset',
    }).formatToParts(new Date(value))
    const read = (type) => parts.find((part) => part.type === type)?.value ?? ''
    return `${read('day')}/${read('month')}/${read('year')}, ${read('hour')}:${read('minute')}:${read('second')}.${read('fractionalSecond')} ${read('timeZoneName')}`
  }
  const describe = (event) => `${format(readClock(event))} at ${EVENT_LABELS[event.event_type]}`
  const last = events.at(-1)
  const cutoff = [...events.map(readClock), Date.parse(last.timestamp), Date.parse(last.recorded_at ?? '')]
    .filter((time) => time !== null && !Number.isNaN(time)).reduce((left, right) => Math.max(left, right))
  const listed = reversals.slice(0, MAX_LISTED_REVERSALS)
    .map(({ before, after }) => `It read ${describe(before)}, then ${describe(after)}.`)
  const more = reversals.length - listed.length
  return {
    code: 'mission_clock_put_back',
    message: `The laptop clock was put back during this mission. ${listed.join(' ')}${more > 0
      ? ` This happened ${more} more ${more === 1 ? 'time' : 'times'}.` : ''} Some clock times may have happened twice, so the mission state shown for them may be only one of two. To see the last saved state, choose a time later than ${format(cutoff)}.`,
    count: reversals.length,
  }
}
